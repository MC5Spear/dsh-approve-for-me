/**
 * dsh-approve-for-me — 审批应答者的时序与竞速。
 *
 * 审批是 waterfall：接管请求不再下传（design §12.5 人工通道改型）——人工应答由插件自持：
 * gate 把「等待人工」登记进 `humanAnswer` 通道，客户端接管卡经 `answerPending` RPC 兑现，
 * 结果进入与审查、取消、时限的竞速；宿主客户端不产生 `PendingApproval`，输入条全程可见
 * （requirements H7）。跳过路径照旧 `next()` 透传（design §2.1）。弹卡时机按配置：主会话
 * 默认在审查开始即登记待决条目；关闭「审查期间显示人工审批卡片」时推迟到确定交给人工才
 * 登记这一次；无头会话全程不登记（requirements §2.2）。不变量：
 *   I1 `next()` 至多调用一次（现仅跳过路径使用）；
 *   I2 接管路径 try 起点之后不抛（结算路径自含）；跳过透传路径（预设未命中与 screen
 *       skip，见 `ApprovalPassthroughError`）例外——next 的异常以受控封套上抛、由 index.js
 *       拆封还原为原值，不进入插件故障拒绝路径。接管路径 try 之前语句（id/sessionId 现取
 *       等）的逃逸仍由 index.js 应答者的最外层 catch 最终保障——统一 fail-closed 为拒绝
 *       （抛 = 服务归一化为 `unavailable`，与「无通道」不可区分）；
 *   I3 返回前释放全部计时器与监听器；
 *   I4 审查请求不带 `sessionId`、不注册工具，因此不递归、不写主会话；
 *   I8 注入按 `ui.inject` 判定：`all` 放行与拒绝都注入、`reject` 仅拒绝注入、`off` 都不注入。
 * 卡片由插件客户端自持渲染：本模块经 `pending` 通道写条目（`reviewing`／`waiting-human` 及
 * 应答寻址字段，design §7.4/§12.5；无头会话不写），结算收尾清理条目并释放应答登记
 * （requirements §6.3＋design §7.4）。
 * @module dsh-approve-for-me/gate
 */

/** 超时环节的四种来源（design §4.4 的超时模板：装配／排队／审查／人工）；文案键走 agent-texts。 */
import { agentLangOf, agentT } from './agent-texts.js';
import { classifyAction } from './action-classify.js';
import { BUDGET_ITEMS } from './budget.mjs';
import { REVIEWER_TIMEOUT_DEFAULT_MS } from './config.js';
import { finalizeRedact, redactionPlaceholder } from './isolation.mjs';
import { DEFAULT_REDACT_PATTERNS } from './policy.js';
import { clipKeepEnds, subjectText } from './record-fields.js';

// Agent 文案语言解析的单源在 lib/agent-texts.js（agentLangOf）；此处再导出保持既有导入路径不变。
export { agentLangOf } from './agent-texts.js';

/**
 * 审查计时器中止在飞审查流时的 abort reason 文本（design §5.3 计数口径）。
 *
 * 慢通道也是不可信通道：审查超时引发的 abort 型 error **计入**冷却。reviewer 按「中止 reason 是本标记」
 * 与他路先结算的中止（`REVIEW_SUPERSEDED`，不计入）区分。两处必须同源，文本改动即口径漂移。
 */
export const REVIEW_TIMEOUT_ABORT_MESSAGE = 'approve-for-me: review timeout';

/**
 * gate 他路先结算（人工先答/卡片关闭/请求取消/人工超时竞速获胜，以及人工时限环节与中止侧的回调抛错）
 * 中止在飞审查流的标记 reason（design §5.3 计数口径）。这类 abort 型 error 不是通道故障——
 * 审查没得出结论是因为结论已不再需要——reviewer 据此给 verdict 打 `superseded: true`，index 层的冷却计数跳过。
 * 审查环节的计时回调抛错不在此列：它与真实超时同权计数，走超时标记（见 `settleCallbackError`）。用 Symbol 防伪造。
 */
export const REVIEW_SUPERSEDED = Symbol('approve-for-me: review superseded');

/**
 * 跳过透传封套（requirements §4.1「不接管不注入不记录」）：skip/预设未命中分支下传后
 * next() 抛出的任何值（含冻结 Error、字符串、null 等非对象拒绝理由）都不属于本插件决策
 * 过程。gate 以本封套携带原始值上抛（对原值零改动、零属性写入）；index.js 逃逸出口识别
 * 封套后拆封还原原值上抛，宿主瀑布接收原始异常；该路径跳过插件的故障拒绝与通知。
 */
export class ApprovalPassthroughError extends Error {
  /** @param {unknown} cause - next() 抛出的原始值，原样携带。 */
  constructor(cause) {
    super('approve-for-me: approval passthrough');
    this.cause = cause;
  }
}

/**
 * 组装注入给主模型的**超时**文本。
 *
 * 超时不是安全判定：必须点明「没等到结论 + 可重试」，否则主模型会把超时当成「判定为危险」而放弃或绕路
 * （design §4.4）。仅当 `timeoutMs` 是正数时把毫秒数写进文案。
 * 超时文案不含「绕过拒绝」末句；zh/en 两档正文均来自 agent-texts（design §7.5）。
 * @param {'assembly' | 'review' | 'human' | 'queue' | 'queueBudget'} stage - 超时环节；queueBudget＝排队段
 *   预算耗尽的专用环节行（装配归类开头＋排队等待期间耗尽说明，design §4.3）。
 * @param {number | undefined} timeoutMs - 该环节的时限；非正数或缺失时不写毫秒数。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function timeoutText(stage, timeoutMs, lang = 'zh') {
  const label = agentT(lang, `gate.timeout.${stage in { assembly: 1, review: 1, human: 1, queue: 1, queueBudget: 1 } ? stage : 'review'}`);
  return agentT(lang, 'gate.timeout.body').replaceAll('{stage}', label).replaceAll('{suffix}', timeoutSuffixOf(timeoutMs));
}

/**
 * 超时环节行的毫秒后缀（design §4.4）：该环节时限为正的有限数才写毫秒，非正数或缺失为空串。
 * 普通超时模板与人工超时复合模板共用，后缀规则不两处抄写。
 * @param {number | undefined} timeoutMs - 该环节的时限。
 * @returns {string} 后缀（含前导空格）或空串。
 */
function timeoutSuffixOf(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? ` ${timeoutMs} ms` : '';
}

/**
 * 组装注入给主模型的**通道故障**文本。
 *
 * `error` 判定不是安全判定：审查器或其模型侧故障、没得出结论。沿用拒绝模板会让主模型把故障读成
 * 「判定为危险、不许绕过」，把可放行的操作当成终局拒绝——拒绝是结算终态，重新审查须由主模型
 * 再次发起请求，不存在自动恢复。本模板与超时文案同一口径：
 * 点明非安全判定、可直接重试（重试重新发起一次自动审查），末行是防风暴指引，不含 `REJECTION_INSTRUCTIONS`。
 * @param {string | undefined} reason - 故障原因（审计 reason 原文，可带 `attempt N/M:` 前缀）。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function errorText(reason, lang = 'zh') {
  return agentT(lang, 'gate.error.body').replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'));
}

/**
 * 组装注入给主模型的**冷却未执行**文本（breaker-open 专用处置，需求 §4.3：冷却期间应等待
 * 或报告，不能反复立即重试）。
 *
 * 与 `errorText` 同族——保持非危险／非超时分类（仍是 error 判定与通道故障模板结构），
 * 但处置行不建议冷却期直接重试：冷却中的重试不会启动新的自动审查，等待冷却结束或报告
 * 用户由其决定（冷却语义由 `sched.breakerOpen` 渲染的 reason 随行携带）。
 * @param {string | undefined} reason - 故障原因（审计 reason 原文；breaker 形态为 `sched.breakerOpen` 的语言渲染值）。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function breakerErrorText(reason, lang = 'zh') {
  return agentT(lang, 'gate.error.breakerBody').replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'));
}

/**
 * 组装注入给主模型的**指定再核未通过**文本（external-condition-unverified 专用处置，
 * design §4.5：允许出口终检否决 allow 时不是通道故障，不指引原样重试）。
 *
 * 与 `errorText` 同族——保持非安全判定分类（仍是 error 判定的通知结构），但不冒称通道
 * 故障、不建议原样重试：指定对象在结算点再核未通过（改写、替换、登记失效或再核面不可用），
 * 核验结果不因重试而改变；指引先核实并恢复外部对象与授权登记再重新送审，无法恢复时停止
 * 并报告用户（design §4.5「不是通道故障，不指引原样重试」）。
 * @param {string | undefined} reason - 否决原因（审计 reason 原文，`gate.designatedVeto.reason` 渲染值）。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function externalUnverifiedErrorText(reason, lang = 'zh') {
  return agentT(lang, 'gate.error.externalUnverifiedBody').replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'));
}

/**
 * 判定一份审查结论是否为**指定再核未通过**（external-condition-unverified）形态：通知
 * 分选的共用谓词——拒绝分支的通道故障模板选择与人工超时复合通知的专用变体选择同源
 * （design §4.5：该形态不是通道故障，不指引原样重试）。判定依据＝失败包络的 degraded
 * 标记（gate 允许出口终检否决 allow 时固定落 external-condition-unverified；多值串按
 * 分隔符拆开核对）。
 * @param {{fields?: {degraded?: unknown}} | undefined} verdict - 审查结论。
 * @returns {boolean} 是否 external-condition-unverified 形态。
 */
function externalUnverifiedOf(verdict) {
  return String(verdict?.fields?.degraded ?? '').split(/[,+]/u).includes('external-condition-unverified');
}

/**
 * 判定一份审查结论是否为**冷却未执行**（breaker-open）形态：通知分选的共用谓词——
 * 拒绝分支的通道故障模板选择与人工超时复合通知的 breaker 变体选择同源（需求 §4.3：
 * 冷却未执行的处置不建议冷却期直接重试）。判定依据＝失败包络的 degraded 标记
 * （index 侧冷却未执行路径固定落 breaker-open；多值串按分隔符拆开核对）。
 * @param {{fields?: {degraded?: unknown}} | undefined} verdict - 审查结论。
 * @returns {boolean} 是否 breaker-open 形态。
 */
function breakerOpenOf(verdict) {
  return String(verdict?.fields?.degraded ?? '').split(/[,+]/u).includes('breaker-open');
}

/**
 * 组装注入给主模型的**规则命中的直接拒绝**文本（需求 §4.3：规则强制检查与硬性危险拦截命中）。
 *
 * 与 `rejectText` 的差异：说明命中规则形态与位置（`reason` 原文承载）＋告知合规重送路径
 * （仅移除被命中字样或改用实质更安全形态后重送不算规避）；**不**带 `REJECTION_INSTRUCTIONS`
 * 禁止绕过尾句——该尾句只用于安全拒绝类（LLM 拒绝与升权超上限）。
 * @param {string | undefined} reason - 命中的规则形态与位置（审计 reason 原文）。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function ruleRejectText(reason, lang = 'zh') {
  return agentT(lang, 'gate.ruleReject.body').replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'));
}

/**
 * 组装注入给主模型的拒绝文本。末句＝codex `REJECTION_INSTRUCTIONS`（en 原文／zh 现行译文与 en 保持一致，design §7.5）。
 * 仅用于 `deny` 判定（LLM 给出 `outcome:'deny'`、升权超上限、无证据直拒）；规则命中与硬性危险拦截走
 * `ruleRejectText`（需求 §4.3 的独立通知类型）；`error` 判定走通道故障模板。
 * @param {string | undefined} reason - 拒绝原因。
 * @param {{risk?: string, auth?: string} | undefined} fields - 风险与授权证据。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @param {{sections: Array<object>} | undefined} [authGap] - 授权上下文缺口说明段形态
 *   （`authInsufficiencyOf` 的返回值）：每分类一段、按分类序渲染，分类不成立不渲染；省略时不加段。
 * @returns {string} 注入文本。
 */
export function rejectText(reason, fields, lang = 'zh', authGap) {
  const risk = fields?.risk ?? '-';
  const authorization = fields?.auth ?? '-';
  const text = agentT(lang, 'gate.reject.body')
    .replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'))
    .replaceAll('{risk}', risk)
    .replaceAll('{auth}', authorization);
  return appendAuthGapSections(text, authGap, lang);
}

/**
 * 拼接「授权上下文不足」说明段（design §4.4）：每分类一段、按 `authInsufficiencyOf`
 * 给出的分类序渲染，分类不成立不渲染对应键。安全拒绝通知与「安全拒绝后人工超时」复合通知共用
 * 本函数——形态映射由 `authInsufficiencyOf` 完成，拼接侧不重新推断；两个消费点共用同一实现，
 * 段序不漂移。collection 明细逐项经 `gate.gap.mark.*` 两语键渲染——中文通知不内嵌
 * 英文明细；seq 范围／类型码／预算项名／结局码等协议值原样保留。
 * @param {string} text - 正文。
 * @param {{sections?: Array<object>} | undefined} authGap - 缺口说明段形态（`authInsufficiencyOf` 的返回形状）。
 * @param {'zh' | 'en'} lang - 文案语言。
 * @returns {string} 拼接后的文本。
 */
function appendAuthGapSections(text, authGap, lang) {
  let out = text;
  // 省略／非形态输入（含 undefined/null）不加段；sections 非数组同样视为缺形态。
  if (authGap === null || authGap === undefined || typeof authGap !== 'object' || Array.isArray(authGap.sections) !== true) return out;
  for (const section of authGap.sections) {
    if (section === null || typeof section !== 'object') continue;
    if (section.key === 'collection' && Array.isArray(section.marks) && section.marks.length > 0) {
      const detail = section.marks.map((mark) => authGapMarkText(mark, lang)).join('; ');
      out += `\n${agentT(lang, 'gate.gap.collection').replaceAll('{detail}', detail)}`;
    } else if (section.key === 'crossTurn') {
      out += `\n${agentT(lang, 'gate.gap.crossTurn')}`;
    } else if (section.key === 'fixedVersion') {
      out += `\n${agentT(lang, 'gate.gap.fixedVersion')}`;
    }
  }
  return out;
}

/**
 * 渲染 collection 分类的一个明细项（design §7.5 `gate.gap.mark.*` 两语键族）：参数占位符
 * 按名替换；未知键抛错（agentT 缺键语义）——键集与 `authInsufficiencyOf` 的产出闭集同源。
 * @param {{key: string, params?: object}} mark - 明细项。
 * @param {'zh' | 'en'} lang - 文案语言。
 * @returns {string} 明细文本。
 */
function authGapMarkText(mark, lang) {
  let text = agentT(lang, `gate.gap.mark.${mark.key}`);
  for (const [name, value] of Object.entries(mark.params ?? {})) text = text.split(`{${name}}`).join(String(value));
  return text;
}

/**
 * 组装注入给主模型的**安全拒绝后人工超时**复合文本（design §4.4）。
 *
 * 审查已收束为 `deny` 并转人工、人工未在时限内作答时使用：人工超时与此前的安全拒绝两个事实
 * 并述，保留拒绝理由与风险授权读数；指引与拒绝结论相容（不原样重送、不改换写法达到同一
 * 结果；实质更安全方案或告知风险后取得明确批准，否则停止并报告）。不使用
 * `REJECTION_INSTRUCTIONS` 整句——超时类通知不用该句（requirements §4.3）。模型拒绝且
 * 授权分级低/未知时，「授权上下文不足」说明段与安全拒绝通知同一机械映射、同一段序。
 * @param {{reason?: string, fields?: {risk?: string, auth?: string}}} verdict - 转人工前的审查结论。
 * @param {number | undefined} timeoutMs - 人工时限；非正数或缺失时环节行不带毫秒后缀。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @param {{sections: Array<object>} | undefined} [authGap] - 授权上下文缺口说明段形态（`authInsufficiencyOf`
 *   的返回形状，与安全拒绝通知同一机械映射、同一段序）。
 * @returns {string} 注入文本。
 */
export function humanTimeoutAfterDenyText(verdict, timeoutMs, lang = 'zh', authGap) {
  const text = agentT(lang, 'gate.humanTimeoutAfterDeny.body')
    .replaceAll('{stage}', agentT(lang, 'gate.timeout.human'))
    .replaceAll('{suffix}', timeoutSuffixOf(timeoutMs))
    .replaceAll('{reason}', verdict?.reason ?? agentT(lang, 'gate.noReason'))
    .replaceAll('{risk}', verdict?.fields?.risk ?? '-')
    .replaceAll('{auth}', verdict?.fields?.auth ?? '-');
  return appendAuthGapSections(text, authGap, lang);
}

/**
 * 组装注入给主模型的**审查未取得结论后人工超时**复合文本（design §4.4）。
 *
 * 审查以 `error` 判定（审查超时、队列已满、冷却未执行、空输出、内部错误等）转人工、人工
 * 未在时限内作答时使用：人工超时与此前审查未取得结论两个事实并述，原因原文保留（不伪译，
 * requirements §5.4）；口径与通道故障模板一致——非危险判定、可直接重试、防连续重试。
 * 此前结论为 breaker-open（冷却未执行）时用专用变体（需求 §4.3）：保持非危险判定，但
 * 处置行不建议冷却期直接重试——冷却中的重试不会启动新的自动审查，等待冷却结束或报告
 * 用户由其决定（与 `gate.error.breakerBody` 同口径）。
 * 此前结论为 external-condition-unverified（指定再核未通过，design §4.5）时用专用变体：
 * 保持非危险判定，但不冒称通道故障——重试不改变核验结果，指引先恢复外部对象与授权
 * 登记再重新送审（与 `gate.error.externalUnverifiedBody` 同口径）。
 * @param {string | undefined} reason - 此前结论的原因（审计 reason 原文）。
 * @param {number | undefined} timeoutMs - 人工时限；非正数或缺失时环节行不带毫秒后缀。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @param {boolean} [breakerOpen=false] - 此前结论是否为冷却未执行（失败包络 degraded 含
 *   breaker-open）；true 时选 breaker 专用变体键。
 * @param {boolean} [externalUnverified=false] - 此前结论是否为指定再核未通过（失败包络
 *   degraded 含 external-condition-unverified）；true 时选专用变体键，优先于 breaker 变体
 *   （终检否决形态下冷却未执行不可能并存——冷却期不运行审查、无 allow 可否决）。
 * @returns {string} 注入文本。
 */
export function humanTimeoutAfterErrorText(reason, timeoutMs, lang = 'zh', breakerOpen = false, externalUnverified = false) {
  const key = externalUnverified === true
    ? 'gate.humanTimeoutAfterError.externalUnverifiedBody'
    : breakerOpen === true
      ? 'gate.humanTimeoutAfterError.breakerBody'
      : 'gate.humanTimeoutAfterError.body';
  return agentT(lang, key)
    .replaceAll('{stage}', agentT(lang, 'gate.timeout.human'))
    .replaceAll('{suffix}', timeoutSuffixOf(timeoutMs))
    .replaceAll('{reason}', reason ?? agentT(lang, 'gate.noReason'));
}

/**
 * 组装「授权上下文不足」说明段的形态（design §4.4）：模型拒绝且授权
 * 分级为低或未知时调用。各分类**只在可核对结论在场时显示**，不从授权分数推导——
 * low／unknown 只是考虑缺口段的触发条件；「明确撤销／禁止」的拒绝按安全拒绝说明
 * 撤销／禁止本身，不追加任何缺口段（无采集缺证标记时各分类均不成立，缺口段自然缺席）。
 * 分类与载体：
 *  - collection（取证不足无法确认）：采集状态可证不完整——读取失败、捕获被拒（预算拒绝
 *    缺证）、可信条数省略、可信单条裁剪（`trusted-entry:*`）、可信字节淘汰或超预算、可信
 *    主动关闭、补取 failed／exhausted／disabled、执行块条数省略、待处理输入省略、审查侧
 *    `budget-exhausted:*` 到界标记（到界停止采集同样是缺证）。
 *  - crossTurn（跨轮允许因开关关闭而不适用）：跨轮开关关闭且已采集到较早轮次的可信行
 *    （资格 `history-only`）——旧材料在场但模式开关使其不能为本次操作确立允许。
 *  - fixedVersion（固定范围／版本或必要外部条件不可核验）：审查侧 `material-scope-incomplete`
 *    缺证标记（封存捕获不完整，固定范围未能核验）。
 *  - coverage（已取得原文未覆盖）：需「已取得原文确实不含目标」的可核对结论载体，当前
 *    判定面不产生该结构化结论——分类不成立不渲染对应键（design §4.4「只在可核对结论
 *    在场时显示」；旧「可信行在场即推导覆盖缺口」的口径已移除）。
 * 明细值（seq 范围、裁剪类型码、预算项名、结局码）是协议值，在两语正文内原样保留。
 * @param {{fields?: {auth?: string}}} verdict - 模型判定（授权分级；可携带封存证据 `evidence`）。
 * @param {object | undefined} evidence - 审查实际消费的封存证据（trusted／backfill／degraded／readFailed／captureRefused，
 *   随判定携带——装配段不再采集）。
 * @param {object} [cfg] - 生效配置（跨轮授权开关＝crossTurn 分类的模式状态载体）。
 * @returns {{sections: Array<{key: 'collection', marks: Array<{key: string, params?: object}>}
 *   | {key: 'crossTurn'} | {key: 'fixedVersion'}>} | undefined} 说明段形态（段序即渲染序）；
 *   不适用（分级足够或无任何分类成立）时省略。
 */
export function authInsufficiencyOf(verdict, evidence, cfg) {
  const auth = verdict?.fields?.auth;
  if (auth !== 'low' && auth !== 'unknown') return undefined;
  const trusted = evidence?.trusted;
  const degraded = Array.isArray(evidence?.degraded) ? evidence.degraded : [];
  const backfill = evidence?.backfill;
  const marks = [];
  if (evidence?.readFailed === true) marks.push({ key: 'readFailed' });
  // 捕获被拒缺证（§3.2.5 步骤4）：封存捕获被预算拒绝——形态可证不完整，与读取失败分列。
  if (evidence?.captureRefused === true) marks.push({ key: 'captureRefused' });
  if (trusted !== undefined && trusted.omitted !== undefined) {
    marks.push(trusted.omitted.known === true && Number.isFinite(trusted.omitted.oldestSeq) && Number.isFinite(trusted.omitted.newestSeq)
      ? { key: 'trustedOmitted', params: { oldest: trusted.omitted.oldestSeq, newest: trusted.omitted.newestSeq } }
      : { key: 'trustedOmittedUnknownRange' });
  }
  const truncatedTypes = [...new Set(degraded
    .filter((token) => typeof token === 'string' && token.startsWith('trusted-entry:'))
    .map((token) => token.slice('trusted-entry:'.length)))];
  if (truncatedTypes.length > 0) marks.push({ key: 'trustedTruncated', params: { types: truncatedTypes.join('/') } });
  if (trusted !== undefined && trusted.evicted !== undefined) {
    marks.push(trusted.evicted.known === true && Number.isFinite(trusted.evicted.oldestSeq) && Number.isFinite(trusted.evicted.newestSeq)
      ? { key: 'trustedEvicted', params: { oldest: trusted.evicted.oldestSeq, newest: trusted.evicted.newestSeq } }
      : { key: 'trustedEvictedUnknownRange' });
  } else if (trusted !== undefined && trusted.overBudget === true) {
    marks.push({ key: 'trustedOverBudget' });
  }
  if (trusted !== undefined && trusted.disabled === true) marks.push({ key: 'trustedDisabled' });
  if (backfill?.outcome === 'failed' || backfill?.outcome === 'exhausted') {
    marks.push({ key: 'backfillOutcome', params: { outcome: backfill.outcome } });
  }
  if (backfill?.outcome === 'disabled') marks.push({ key: 'backfillDisabled' });
  if (degraded.includes('entries-omitted')) marks.push({ key: 'entriesOmitted' });
  // 待处理输入省略（design §3.2.2 queue 行）：待处理的撤销／限制可能恰在被省略的行里，
  // 采集面不完整须与可信侧省略同样可观测。
  if (degraded.includes('pending-entries-omitted')) marks.push({ key: 'pendingOmitted' });
  // 审查侧到界标记（fields.degraded 的 budget-exhausted:*）：到界停止采集＝取证不足的
  // 可核对结论，逐项入 collection 明细（预算项名是协议值）。
  const verdictMarkers = typeof verdict?.fields?.degraded === 'string' && verdict.fields.degraded.length > 0 && verdict.fields.degraded !== 'none'
    ? verdict.fields.degraded.split(/[,+]/u).filter((token) => token.length > 0)
    : [];
  for (const item of [...new Set(verdictMarkers
    .filter((token) => token.startsWith('budget-exhausted:'))
    .map((token) => token.slice('budget-exhausted:'.length)))]) {
    marks.push({ key: 'budgetStopped', params: { item } });
  }
  const sections = [];
  if (marks.length > 0) sections.push({ key: 'collection', marks });
  // crossTurn 分类（§4.4「跨轮开关关闭使旧允许无资格」）：开关关闭＋较早轮次可信行在场
  //（资格 history-only）两个可核对事实齐备才成立。
  if (cfg?.authorization?.allowCrossTurn !== true
    && Array.isArray(trusted?.rows) && trusted.rows.some((row) => row?.eligibility === 'history-only')) {
    sections.push({ key: 'crossTurn' });
  }
  // fixedVersion 分类（§4.4「固定范围／版本或必要外部条件不可核验」）：封存捕获不完整
  // 标记在场＝对应核验失败结论。
  if (verdictMarkers.includes('material-scope-incomplete')) sections.push({ key: 'fixedVersion' });
  return sections.length > 0 ? { sections } : undefined;
}

/**
 * 组装注入给主模型的放行文本；仅在 `ui.inject='all'` 时使用（design §4.4）。
 * @param {{tool?: string, command?: string, reason?: string}} [fields] - 放行信息。
 * @param {string} [lang='zh'] - 文案语言（缺省 zh＝内部直调契约，运行时调用均显式传 agentLangOf 的返回值）。
 * @returns {string} 注入文本。
 */
export function allowText(fields, lang = 'zh') {
  const body = agentT(lang, 'gate.allow.body');
  const parts = body.split('\n');
  const head = parts[0];
  const tail = parts[parts.length - 1];
  const lines = [head];
  if (fields?.tool !== undefined && fields.tool !== '') lines.push(parts[1].replaceAll('{tool}', fields.tool));
  if (fields?.command !== undefined && fields.command !== '') lines.push(parts[2].replaceAll('{command}', fields.command));
  if (fields?.reason !== undefined && fields.reason !== '') lines.push(parts[3].replaceAll('{reason}', fields.reason));
  lines.push(tail);
  return lines.join('\n');
}

/**
 * @param {unknown} error - 捕获值。
 * @returns {string} 单行文本（Error 取 message，其余取 String，均不含堆栈）。
 */
export function describeError(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * 逃逸出口的生效配置读取（design §4.1）：读取抛错按未取得配置处理，默认值由各消费方自带
 * （语言 `en`、注入上限 2048、注入开关 `all`；脱敏与审计的回退在装配层）。
 * @param {(() => object) | undefined} fn - 配置读取函数（`rt.cfg`）。
 * @returns {object | undefined} 生效配置；读取抛错或函数缺失时 `undefined`。
 */
function tryConfig(fn) {
  try {
    return fn?.();
  } catch {
    return undefined;
  }
}

/**
 * 取升权申请理由（design §12.5，与宿主面板同序）：请求带 `displayReason` 时优先、否则取
 * `reason`，都缺席给空串（客户端按「工具 {toolName} 请求越权执行」模板回落）。理由字段是
 * `string | LocalizedText` union：宿主协议的 `displayReason` 是 LocalizedText 对象
 * （`{en, [locale]}`；rc.5 的 `dsh-sandbox` 升权主场景必带 `{en, zh}`）——**保留完整语言分支
 * 透传**，服务端不按 `language.ui` 解析、也不把对象压成字符串（auto 档的界面语言只有各
 * 客户端页面知道，强制档的分支选择同样发生在显示侧）。对象形态 validation 收紧：只认字符串
 * 键 en/zh，`en`（协议必填回退键）须非空，`zh` 允许空串原样保留——空分支是合法值，键缺席
 * 才回退 en（design §12.5）；其余形态按「缺席」的既有语义处理——回落原始 `reason`，不抛错
 * 外泄。字符串理由与原始 `reason` 是数据，不翻译不改写。
 * @param {object | undefined} request - 审批请求。
 * @returns {string | {en: string, zh?: string}} 理由（字符串或语言分支对象；可为空串）。
 */
function escalationReasonOf(request) {
  const display = request?.displayReason;
  if (typeof display === 'string') return display;
  if (display !== null && typeof display === 'object' && !Array.isArray(display)) {
    if (typeof display.en === 'string' && display.en.length > 0) {
      const branches = { en: display.en };
      if (typeof display.zh === 'string') branches.zh = display.zh;
      return branches;
    }
  }
  return typeof request?.reason === 'string' ? request.reason : '';
}

/**
 * 升权理由的送客户端安全形态（design §12.5）：union 的字符串形态与对象各分支在进
 * pendingState 前**分别**过收尾界脱敏——与结算通知／摘要同一清单口径（同一请求装配快照
 * `cfg` 的 `context.redactPatterns`，热改不换走在飞请求的清单），失败换固定占位、不回原文。
 * @param {string | {en: string, zh?: string}} reason - 原始理由（`escalationReasonOf` 产物）。
 * @param {object} cfg - 本请求装配快照配置。
 * @param {(text: string, cfg: object, tag: string) => Promise<{text: string, failed: boolean}>} finalize
 *   收尾界脱敏入口（gate 内 `finalizeNotice`；注入参数便于单测）。
 * @returns {Promise<string | {en: string, zh?: string}>} 脱敏后的理由（形态不变）。
 */
async function redactEscalationReason(reason, cfg, finalize) {
  if (typeof reason === 'string') return (await finalize(reason, cfg, 'escalation')).text;
  const safe = { en: (await finalize(reason.en, cfg, 'escalation-en')).text };
  if (typeof reason.zh === 'string') safe.zh = (await finalize(reason.zh, cfg, 'escalation-zh')).text;
  return safe;
}

/**
 * 按字节上限裁剪注入文本；超出时保留头部并追加截断标记（design §4.4）。
 * @param {string} text - 原始文本（调用方已完成脱敏）。
 * @param {number | undefined} maxBytes - `ui.injectMaxBytes`。
 * @returns {{text: string, bytes: number, truncated: boolean}} 结果与原始字节数。
 */
export function clipInject(text, maxBytes) {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || bytes <= maxBytes) {
    return { text, bytes, truncated: false };
  }
  const marker = `\n<truncated bytes="${bytes}" />`;
  const budget = Math.max(1, Math.floor(maxBytes) - Buffer.byteLength(marker, 'utf8'));
  let head = text;
  while (head.length > 0 && Buffer.byteLength(head, 'utf8') > budget) {
    head = head.slice(0, -1);
  }
  return { text: `${head}${marker}`, bytes, truncated: true };
}

/**
 * 把 `next()` 包成单次调用守护：第二次调用抛错——审批 waterfall 里一个请求只应消费一次人工通道。
 * 提取为导出工厂以便直测；`onApprovalRequest` 内部即用它。
 * @param {() => Promise<string>} next - 下一个应答者。
 * @returns {() => Promise<string>} 守护后的调用。
 */
export function guardNext(next) {
  let called = false;
  return () => {
    if (called) throw new Error('approve-for-me: next() called twice');
    called = true;
    return Promise.resolve().then(() => next());
  };
}

/**
 * 结算检查投影（design §4.5 五步机械结果的记录面／§8.2 settlementChecks）：依据（无
 * authorization-basis-missing 标记且在场依据 status=ok）、预算（任一账本项无越界——
 * 全预算口径，requirements 3.1.5；verdict.budgetExceeded 与 `budget-exhausted:<item>`
 * 标记双源合并，项名过滤到 BUDGET_ITEMS 已知键）、取消（outcome）、
 * 身份（唯一结算守卫：settleRecord 单写——重复到达不落第二条，恒过）、固定版本（无
 * material-scope-incomplete 标记——封存缺证；fixed-version-unavailable 在全量快照封存
 * 架构下结构性不可达，消费分支已删）。designated 再核（步骤 4）
 * 单独衔接：extra.designatedRecheck 在场且形态合法时按同形拷贝（逐 token 规格
 * 化，缺 token 的条目落占位不丢条目）；结果缺席或形态非法时按实态记稳定码——再核是允许
 * 出口检查，适用面＝依据引用 designated、或终检已按未核验降级（external-condition-unverified
 * 标记在场）：适用面记 `external-condition-unverified`（§8.2 词汇，与终检降级同词——缺结果
 * 或结果不可信都不得冒充通过），其余结算（无 designated 引用的 deny/error/规则直拒/早结算）
 * 记 `not-applicable`（不适用，非未执行）；任何输入形态异常都不抛出（观测投影故障绝不改变
 * 结算本身）。
 * @param {{outcome?: string, extra?: object, degraded?: string, budgetExceeded?: string[],
 *   cancelAborted?: boolean}} input - 结算要素（degraded＝审查侧 fields.degraded 多值串；
 *   cancelAborted＝结算时原请求中止信号的真实观测（已中止为真）——取消步记录原始信号
 *   本身的结论，不用 outcome 投影）。
 * @returns {object} settlementChecks 投影（随结算记录落盘）。
 */
export function settlementChecksOf({ outcome, extra = {}, degraded, budgetExceeded, cancelAborted } = {}) {
  const markers = typeof degraded === 'string' && degraded.length > 0 && degraded !== 'none'
    ? degraded.split(/[,+]/u).filter((token) => token.length > 0)
    : [];
  const basisMissing = markers.includes('authorization-basis-missing');
  const basisFieldOk = extra.authorizationBasis === undefined || extra.authorizationBasis?.status === 'ok';
  const basisPassed = basisFieldOk === true && basisMissing !== true;
  // 预算步（§4.5 步骤 2，全预算口径——requirements 3.1.5）：任一账本项实际越界（判定携带的
  // budgetExceeded 与降级标记两源合并）即预算已耗尽——「预算未耗尽」条件不成立；不按项类别
  // 过滤，项名过滤到 BUDGET_ITEMS 已知键（防御外源串注入记录 token）。
  const exceededItems = BUDGET_ITEMS === undefined
    ? [...(Array.isArray(budgetExceeded) ? budgetExceeded : [])]
    : [...new Set([
      ...(Array.isArray(budgetExceeded) ? budgetExceeded : []),
      ...markers
        .filter((token) => token.startsWith('budget-exhausted:'))
        .map((token) => token.slice('budget-exhausted:'.length)),
    ])].filter((item) => Object.prototype.hasOwnProperty.call(BUDGET_ITEMS, item));
  // 固定版本步（§4.5 步骤5/§3.2.5）：全量快照封存架构下不存在「租约失效后未物化范围」——
  // 封存在审查开始时一次物化全部获准来源，此后读取不再触碰宿主，预算拒绝的来源按缺证
  // （material-scope-incomplete）处理、不进入固定版本词汇；fixed-version-unavailable 在该
  // 架构下结构性不可达，消费分支已删（§10.2 的行表述由设计文档同步处理）。
  const fixedVersionReason = markers.find((marker) => marker === 'material-scope-incomplete');
  const recheck = extra.designatedRecheck;
  const recheckValid = recheck !== null && typeof recheck === 'object' && !Array.isArray(recheck)
    && typeof recheck.allPassed === 'boolean'
    && Array.isArray(recheck.perToken);
  // designated 再核适用面（§4.5 步骤 4 是允许出口检查）：依据引用 designated，或终检已按
  // 未核验降级（标记在场——含降级后交人工的结算）。适用面缺结果/结果形态不可信一律记
  // external-condition-unverified（不冒充通过），非适用面记 not-applicable（实态是不适用，
  // 不是未执行）。
  const citedRefs = Array.isArray(extra.authorizationBasis?.refs) ? extra.authorizationBasis.refs : [];
  const designatedApplies = markers.includes('external-condition-unverified') === true
    || citedRefs.some((row) => row?.designated !== undefined && row?.designated !== null);
  const designated = recheckValid === true
    ? {
      allPassed: recheck.allPassed,
      perToken: recheck.perToken.map((item) => ({
        token: typeof item?.token === 'string' && item.token.length > 0 ? item.token : '-',
        passed: item?.passed === true,
        ...(typeof item?.reason === 'string' && item.reason.length > 0 ? { reason: item.reason } : {}),
        // 关联来源（§8.2 与 refs 绑定同口径）：缺席（旧记录）按 model 兼容解释。
        anchoredBy: item?.anchoredBy === 'program' ? 'program' : 'model',
      })),
    }
    : recheck !== undefined || designatedApplies === true
      ? { status: 'external-condition-unverified' }
      : { status: 'not-applicable' };
  return {
    basis: {
      passed: basisPassed,
      ...(basisPassed !== true ? { reason: basisMissing ? 'authorization-basis-missing' : 'basis-status-not-ok' } : {}),
    },
    budget: {
      passed: exceededItems.length === 0,
      ...(exceededItems.length > 0 ? { items: exceededItems } : {}),
    },
    cancel: { passed: cancelAborted === true ? false : outcome !== 'cancelled' },
    identity: { passed: true },
    fixedVersion: {
      passed: fixedVersionReason === undefined,
      ...(fixedVersionReason !== undefined ? { reason: fixedVersionReason } : {}),
    },
    designated,
  };
}

/**
 * `approval/request` 应答者（prepend）。
 * @param {{agent?: object, toolName?: string, callId?: string, reason?: string, signal?: AbortSignal}} request
 *   - 审批请求。
 * @param {() => Promise<string>} next - 下一个应答者。
 * @param {object} rt - 运行时契约（design §1.2）。
 * @returns {Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>} 闭集结果。
 */
export async function onApprovalRequest(request, next, rt) {
  const id = rt.nextId();
  // 卡片状态表的键：在 `try` 之外声明，`finally` 才能清理（`finally` 与 `try` 不同作用域）。
  const sessionId = request?.agent?.session?.id;
  const callId = typeof request?.callId === 'string' ? request.callId : id;
  // 是否真的把卡片要过来了（关闭审查期间弹卡时 `next()` 可能永远不被调用）。
  // 与 `sessionId` 同理：catch 分支也要读它，必须声明在 `try` 之外。
  let cardRaised = false;
  // 跳过透传标记（requirements §4.1「不接管不注入不记录」）：skip 分支把请求原样交给后继
  // 应答者后，next() 的任何异常（含宿主「Remote event was cancelled」）都不属于本插件的
  // 决策过程——外层 catch 见此标记时以 ApprovalPassthroughError 封套携带原值上抛（对原值
  // 零写入），由 index.js 拆封还原，不按「审查器内部错误」结算、不注入、不落记录。
  let passthroughSkip = false;
  const originalSignal = request?.signal;
  // 注入口径：配置未取到时（`configFor` 自身抛错）按默认 `all` 保守留痕；catch 分支要读它们，
  // 因此声明在 try 之外（design §4.1／§4.4 边界）。
  let injectAllow = true;
  let injectReject = true;
  const timers = [];
  const cancels = [];
  /** 结算记录（design §8.4）是否已落：每审批恰一条结算，竞速分支的重复到达只落第一条。 */
  let settled = false;
  /** 结算是否已开始（§3.5.1 结算收尾含异步通知；§4.4 记录次序——结算记录先行落盘且结果
   * 不可变，通知投递在结算之后以追加审计条目记录）。第一竞速的非审查胜者（人工时限到点、
   * 取消、装配耗尽等）一产生就置位——迟到的审查开始回调（onReviewStart）据此连同
   * `settled` 一起被拒，不在结算与通知收尾窗口内补写卡片截止或武装审查计时器
   * （design §7.4「以结算为界」；同步置位防的是结算收尾期间的微任务间隙）。 */
  let settling = false;
  /** 审批跨度起点：恒为请求进入时刻（design §8.5 装配差值口径——结算起点即装配起点：读取配置、解析模型、回查与证据采集全部计入审批跨度，不塞进执行侧）；主流程不在 screen 后覆盖。请求入口真起点由 requestEntryAt 单独持有——`timeoutFrom=request` 的人工预算从它起算。 */
  const requestEntryAt = Date.now();
  let approvalStartedAt = requestEntryAt;
  /** 确实交人工的时刻（design §8.5 `humanWaitMs` 的起点）：未交人工的路径保持 `undefined`。 */
  let handoffAt;
  /** 生效配置与 screen 结果的引用：逃逸路径（configFor/screen 抛错）取不到时保持 `undefined`。 */
  let activeCfg;
  let activePre;
  // 第一竞速结果（审查或他路胜者）：声明提升到 settleRecord 之前——早结算路径（人工回答、
  // 超时、取消、装配失败）在该赋值点之前落结算记录，settlementChecks 要读它的审查侧观测
  //（未赋值＝无审查结论，按缺省面记录）；赋值点在竞速汇合处（`await Promise.race`）。
  let first;
  // 装配前置运行时句柄（rt.beginAssembly 产物：请求租约＋共享账本＋停止中止桥）：装配段创建、
  // rt.review 复用。收尾分工（design §5.1.1 双点收尾）：收尾登记到达（settleRegistered——任务体
  // 存在）时，租约由「请求终态点（settle）＋任务退出点（workExited）」双点汇合收尾，最终
  // finally 不再强制 finish——提前结算（人工先答／超时／取消）后模型流未退净前，占位不释放、
  // 三窗计数不越界；登记未到达（装配取消／超时／异常早退，或 review 同步前置段抛错）时没有
  // 任务体会调 workExited，finally 的 finish 是租约唯一收尾入口（幂等）。
  let assemblyHandle;
  let reviewInvoked = false;
  // 收尾登记到达标记（review 同步前置段收尾承接）：onRequestSettle 注册点到达＝任务体即将建立
  //（注册点先于任务体任何 await）；review 调用后同步前置段抛错（注册未到达）时没有任务体
  // 会调 workExited——最终 finally 对该形态照旧 finish 承接，租约不悬挂。
  let settleRegistered = false;
  // gate 终态标记（迟到收尾）：finally 执行即置位——装配竞速已由超时／取消／异常
  // 结算后，configFor 迟到 resolve 仍会执行 beginAssembly（迟到句柄）；该形态 rt.review
  // 不会被调、finally 已过，迟到句柄就地自 finish（幂等），防租约泄漏。
  let gateFinalized = false;
  /**
   * 落一条结算记录（design §8.4）：按词汇表携带可取得字段；身份与背景字段、起止时间与在场的
   * `queueMs` 可取得时必带，取不到的字段明确缺失。`rt.onSettle` 缺省或抛错都不影响结算本身。
   * @param {'allowed-once' | 'rejected' | 'cancelled'} outcome - 最终结算。
   * @param {'rule' | 'hard' | 'llm' | 'human' | 'timeout' | 'gateway' | 'signal' | 'error'} source - 结算来源。
   * @param {object} [extra] - 其余在场字段（`stage`、`reason`、`queueMs`、`subject`、`escalation`、`preset`）。
   * @returns {void}
   */
  const settleRecord = (outcome, source, extra = {}) => {
    if (settled) return;
    settled = true;
    const endedAt = Date.now();
    try {
      rt.onSettle?.({
        kind: 'settle',
        sessionId,
        callId,
        toolName: typeof request?.toolName === 'string' ? request.toolName : undefined,
        approvalId: id,
        origin: rt.isHeadless?.(request) === true ? 'subagent' : 'main',
        startedAt: approvalStartedAt ?? endedAt,
        endedAt,
        humanWaitMs: handoffAt === undefined ? undefined : Math.max(0, endedAt - handoffAt),
        outcome,
        source,
        escalation: activePre?.fields?.mode,
        // preset 读取自身防抛（design §4.1）：取不到时该字段明确缺失，记录照常落盘。
        preset: (() => {
          try {
            return rt.preset?.(request);
          } catch {
            return undefined;
          }
        })(),
        ...extra,
        // 结算检查投影（design §4.5 五步机械结果／§8.2 settlementChecks）：置于 extra 之后
        //（观测字段不他路覆盖）；素材只读自本结算的 outcome/extra 与第一竞速的审查侧观测
        //（first 未赋值＝无审查结论的早结算路径，各步按缺省面记录）；投影故障也不改变
        // 结算（settleRecord 整体吞错）。
        settlementChecks: settlementChecksOf({
          outcome,
          extra,
          degraded: first?.verdict?.fields?.degraded,
          budgetExceeded: first?.verdict?.budgetExceeded,
          // 取消步（§8.2）：结算时原请求中止信号的真实观测——记录原始信号本身的结论，
          // 不用 outcome 投影（允许结算点的步骤 5 复核在结算前刚读过同一信号）。
          cancelAborted: originalSignal?.aborted === true,
        }),
      });
    } catch {
      // 记录通道故障＝观测范围故障：吞掉，绝不改变结算结果。
    }
  };
  /**
   * 结算通知与摘要的收尾界脱敏（design §3.5.1）：配置清单在统一隔离收尾执行器内编译与替换
   * （每项 1 秒、每关联 id 16 KiB——独立于请求预算，保证超时结算的通知仍能发出），失败换固定
   * 占位并落 `redaction-failed`——占位是字面量拼稳定码，失败文本的生成不再运行可能故障的
   * 配置正则（防递归）。相关 id 按字段分桶（reason／subject／notice／escape），互不挤占。
   */
  const finalizeNotice = async (text, cfg, tag) => {
    const patterns = Array.isArray(cfg?.context?.redactPatterns) ? cfg.context.redactPatterns : DEFAULT_REDACT_PATTERNS;
    const finished = await finalizeRedact(text, patterns, `${id}:${tag}`);
    if (finished.ok === true) return { text: finished.text, failed: false };
    return { text: redactionPlaceholder(finished.code), failed: true };
  };
  /** 摘要文本字段的统一口径（design §8.2）：先收尾界脱敏，再按 `context.maxEntryBytes` 保留首尾；配置取不到时不裁剪语义。 */
  const reasonSummary = async (reason) => {
    if (typeof reason !== 'string' || reason.length === 0) return undefined;
    const finished = await finalizeNotice(reason, activeCfg, 'reason');
    return clipKeepEnds(finished.text, activeCfg?.context?.maxEntryBytes).text;
  };
  /** `subject` 字段的同款口径（design §8.2）：取材（命令／描述／参数 JSON）→ 收尾界脱敏 → 首尾保留。 */
  const subjectSummaryFor = async (located, cfg) => {
    const text = subjectText(located);
    if (text === undefined) return undefined;
    const finished = await finalizeNotice(text, cfg, 'subject');
    return clipKeepEnds(finished.text, cfg?.context?.maxEntryBytes).text;
  };
  // label 透传给 rt.timer/rt.onAbort：回调抛错时结算形状带 label，本层据此选超时环节。
  const armTimer = (ms, onFire, label) => {
    const timer = rt.timer(ms, onFire, label);
    timers.push(timer);
    return timer;
  };
  const armAbort = (signal, onFire, label) => {
    const cancel = rt.onAbort(signal, onFire, label);
    cancels.push(cancel);
    return cancel;
  };
  /**
   * 装配守卫（取消监听＋装配计时器，design §3.5.1）：筛选竞速与装配竞速复用同一对、只武装
   * 一次——扫描路径在隔离作业派发前武装（排队／启动／编译／匹配全部计入审批预算），同步
   * 筛选路径在进入装配竞速时武装；同步 skip／deny 分支不经过武装点，保持零足迹。
   */
  let assemblyGuards;
  const armAssemblyGuards = (ms) => {
    if (assemblyGuards === undefined) {
      assemblyGuards = {
        cancelled: armAbort(originalSignal, () => ({ kind: 'cancelled' }), 'request'),
        assemblyTimer: armTimer(ms, () => ({ kind: 'assembly-timeout', timeoutMs: ms }), 'assembly'),
      };
    }
    return assemblyGuards;
  };
  /** 筛选竞速：隔离扫描与装配守卫赛跑；结算对象带 `kind`，扫描判定是普通对象（无 `kind`）。 */
  const raceScreen = async (screenPromise, ms) => {
    const { cancelled, assemblyTimer } = armAssemblyGuards(ms);
    return Promise.race([screenPromise, assemblyTimer.promise, cancelled.promise]);
  };
  const callNext = guardNext(next);
  // 人工通道（design §12.5）：登记进插件自持应答通道。拒绝二分——真实关闭（服务端显式
  // 撤销／关闭等待中的人工应答，错误 `code` 携带关闭标记）折 human-closed，结算
  // cancelled/source=gateway（4.1 枚举保留给该形态）；其余任何登记／处理拒绝折
  // human-error（普通内部异常），按插件故障拒绝并保留真实原因。
  const humanOf = () =>
    Promise.resolve()
      .then(() => rt.humanAnswer(sessionId, id))
      .then(
        (outcome) => ({ kind: 'human', outcome }),
        (error) =>
          // 先查标记在场再比对 code（design §12.5 防误判）：无 code 的普通错误其
          // `error?.code` 为 undefined，缺省装配（rt 无 humanClosedCode）时不得因
          // undefined === undefined 把全部普通错误误判为关闭。
          typeof rt.humanClosedCode === 'string' && error?.code === rt.humanClosedCode
            ? { kind: 'human-closed', error }
            : { kind: 'human-error', error },
      );
  /**
   * 请求级收尾通知的登记位（index 的请求租约据此收尾）：审查承诺先返回不等于请求结算——
   * `fallback=ask` 交人工的请求要等人工通道收尾（人工超时／答复／截止）后才释放占位与执行
   * 清理。rt.review 建立竞速时经 opts 回调登记，最终 finally 恰调用一次；未登记时保持空函数。
   */
  let requestLeaseNotify = () => {};
  /**
   * 结算后投递通知（design §4.4 记录次序：结算记录先行落盘且不可变，通知
   * 投递在其后）：收尾界脱敏＋字节上限＋注入通道统一在这里施加；投递成败以返回值携带，
   * 由调用方落追加审计条目（noticeAudit）——不写回结算记录、不改变结果。脱敏失败换有界
   * 占位后照常投递（`failed: 'redaction'` 如实留痕）；注入通道抛错（替身或宿主 inject 异常）
   * 不得中断收尾（`failed: 'inject'` 留痕）。
   * @param {string} text - 通知正文。
   * @param {object} cfg - 生效配置。
   * @returns {Promise<{delivered: boolean, bytes: number, failed?: 'redaction' | 'inject'}>} 投递结果。
   */
  const deliver = async (text, cfg) => {
    const finished = await finalizeNotice(text, cfg, 'notice');
    const clipped = clipInject(finished.text, cfg?.ui?.injectMaxBytes);
    let failed;
    if (finished.failed === true) failed = 'redaction';
    try {
      rt.inject(request?.agent, clipped.text);
    } catch {
      failed = failed === undefined ? 'inject' : failed;
    }
    return { delivered: failed === undefined, bytes: clipped.bytes, ...(failed !== undefined ? { failed } : {}) };
  };
  /**
   * 通知投递的追加审计条目（design §4.4：投递成败在结算之后以追加条目记录，decide 行不再
   * 回写投递结果）：仅在确有投递发生时追加；失败时 reason 取两语「通知未送达」解释键——
   * 结果不受影响、通知未送达、可查审查与结算记录，不指引原样重试同一动作。
   * @param {'allowed-once' | 'rejected' | string} decision - 已结算结果。
   * @param {string} source - 结算来源（与 decide 行同口径）。
   * @param {{delivered?: boolean, bytes?: number, failed?: string} | undefined} outcome - deliver 返回值。
   * @param {object} cfg - 生效配置（语言档）。
   * @returns {void}
   */
  const noticeAudit = (decision, source, outcome, cfg) => {
    const marks = [];
    if (outcome?.failed === 'redaction') marks.push('redaction-failed');
    if (outcome?.failed === 'inject') marks.push('inject-fail');
    try {
      rt.audit({
        id,
        phase: 'notice',
        decision,
        source,
        inject: outcome?.delivered === true ? 'yes' : 'no',
        injectBytes: Number.isFinite(outcome?.bytes) ? outcome.bytes : 0,
        ...(marks.length > 0
          ? { degraded: marks.join('+'), reason: agentT(agentLangOf(cfg), 'gate.noticeFail.body') }
          : {}),
      });
    } catch {
      // 审计通道故障不改变已完成的结算与投递。
    }
  };
  /**
   * 装配超时的统一结算出口（requirements §4.3／design §3.5.1）：筛选竞速到点与装配竞速到点
   * 同路——计数、通知与记录共用，环节恒记装配、不写成审查超时。审批期限到点时规则检查的
   * 「合法但超时」也经此结算（§3.5.1 表）。取消与到界同拍时取消优先（design §4.3/§5.1）：
   * 入口先复核原请求中止信号——已中止按取消结算（不计数），先到者不被到界改判。
   */
  const settleAssemblyTimeout = async (timeoutMs, callbackError, fallbackCfg) => {
    // 同拍取消优先：计时器触发的同刻信号已中止（或更早中止、竞速胜者恰为计时器）时按
    // 取消口径收敛——卡片未弹或随收尾清理，取消不计数（design §5.3）。
    if (originalSignal?.aborted === true) {
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
      settleRecord('cancelled', 'signal');
      return 'cancelled';
    }
    // 配置取筛选段快照（与 configFor 同源的同一份；直连承接路径再防抛一次）。
    const safeCfg = fallbackCfg ?? tryConfig(rt.cfg);
    const text = timeoutText('assembly', timeoutMs, agentLangOf(safeCfg));
    const doInject = safeCfg?.ui?.inject !== 'off';
    const why = callbackError === undefined
      ? '装配超时：配置读取、审查模型解析或操作回查未在时限内完成'
      : `计时回调抛错（assembly）：${describeError(callbackError)}`;
    // 结算先行（design §4.4 记录次序）：审计与结算记录不依赖投递结果，通知在结算后投递、
    // 成败以追加条目（phase=notice）记录。
    try { rt.countTimeout?.(); } catch { /* 计数通道故障不改变结算 */ }
    rt.audit({
      id,
      phase: 'decide',
      decision: 'rejected',
      source: 'timeout',
      inject: doInject ? 'yes' : 'no',
      reason: callbackError === undefined ? undefined : why,
    });
    settleRecord('rejected', 'timeout', { stage: 'assembly', reason: await reasonSummary(why) });
    if (doInject) noticeAudit('rejected', 'timeout', await deliver(text, safeCfg), safeCfg);
    return 'rejected';
  };

  try {
    // 预设未命中「自动审批」时完全不介入：不解析模型、不调 LLM、不注入（design §2.1）。
    // 与 skip 分支同为透传：next 的异常不属于本插件（ApprovalPassthroughError 封套，见声明处注释）。
    if (rt.mode(request) !== 'auto') {
      passthroughSkip = true;
      return await callNext();
    }

    // 同步筛选前置（design §4.1）：接管判定的规则部分不依赖审查模型——请求进入时同步读取一次
    // 配置快照（单请求单配置快照，筛选与后续模型解析共用同一份，热改自下一请求生效），
    // 同步完成回查与 screen；skip／deny 在任何计时器与取消监听建立之前返回，模型解析的
    // 可用性与耗时都不改变未接管请求的结果。同步读取、回查或 screen 抛错＝无法判定接管
    // 范围，经外层 catch fail-closed 拒绝（本段同步执行，无在飞计时器需要清理）。
    // 直连替身可省略 settingsSnapshot，按 rt.cfg 现读承接（生产装配恒在场，快照与 configFor
    // 同源——单快照语义不因承接路径分叉）。
    const snapshot = typeof rt.settingsSnapshot === 'function' ? rt.settingsSnapshot() : undefined;
    const cfgSync = snapshot?.value ?? tryConfig(rt.cfg);
    const located = await rt.locate(request);
    // —— 筛选竞速（design §3.5.1）——
    // denyPatterns 扫描是隔离作业：screen 在需要扫描时返回 Promise。取消监听与装配计时器在
    // 派发前武装、与扫描竞速——排队等待、工作者启动、编译与匹配全部计入审批预算：到点按装配
    // 超时结算、中止按取消结算（§3.5.1 表）。竞速被审批侧（取消／装配到点／回调抛错）赢走后，
    // 经 rt.screen 第 4 参透传的中止信号停止该隔离作业（§3.5.1「停止全部相关隔离作业」）；
    // 生产装配需转发第 4 参信号才生效——不转发时行为同现状，作业自行按预算到点。
    // 无扫描路径（mode=off／名单过滤／非升权／硬性拦截／空清单或无值可扫）screen 同步返回：
    // 不建任何计时器与取消监听，零足迹跳过语义保留。
    const syncTimeoutMs = Number.isFinite(cfgSync?.reviewer?.timeoutMs) && cfgSync.reviewer.timeoutMs >= 0
      ? cfgSync.reviewer.timeoutMs
      : REVIEWER_TIMEOUT_DEFAULT_MS;
    let assemblyMs = Math.max(0, requestEntryAt + syncTimeoutMs - Date.now());
    const stopScan = new AbortController();
    const screenOrPromise = rt.screen(request, located, cfgSync, { signal: stopScan.signal });
    let pre;
    if (screenOrPromise instanceof Promise) {
      const raced = await raceScreen(screenOrPromise, assemblyMs);
      if (raced.kind !== undefined) {
        // 竞速被审批侧赢走：screen 结果弃置（迟到值不改判），扫描作业经信号停止。挂起的
        // screen Promise 吞掉结局，不让迟到的隔离失败变成未处理拒绝。
        stopScan.abort();
        screenOrPromise.then(() => {}, () => {});
        if (raced.kind === 'cancelled') {
          rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
          settleRecord('cancelled', 'signal');
          return 'cancelled';
        }
        if (raced.kind === 'callback-error' && raced.side === 'abort') {
          // 取消监听回调抛错：保持取消语义（requirements §4.2「取消处理自身出错时保持取消语义」）。
          rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
          settleRecord('cancelled', 'signal');
          return 'cancelled';
        }
        // 装配超时（或装配计时器回调抛错）：合法检查未在审批期限内取得结论，按装配超时同路结算。
        return await settleAssemblyTimeout(
          raced.timeoutMs ?? assemblyMs,
          raced.kind === 'callback-error' ? raced.error : undefined,
          cfgSync ?? tryConfig(rt.cfg),
        );
      }
      pre = raced;
    } else {
      pre = screenOrPromise;
    }
    activePre = pre;
    activeCfg = cfgSync;
    injectAllow = cfgSync?.ui?.inject === 'all';
    injectReject = cfgSync?.ui?.inject !== 'off';
    // 筛选时原始信号已中止：取消语义优先于拒绝与下传（requirements §4.1）；进入竞速段后由
    // 取消监听承担（design §4.1）。
    if (originalSignal?.aborted) {
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
      settleRecord('cancelled', 'signal');
      return 'cancelled';
    }

    if (pre.action === 'skip') {
      // 三类跳过（mode=off／工具清单过滤／非升权）留痕——同 `(会话, 因)` 首行去重（记忆宿主在 mode 闭包，
      // 应答者逐请求调用不能自持状态）；`trigger.auditEverySkip` 为真时全量。reason 取 why 原文（含上下文，比裸 token 可查）。
      if (rt.gateSkip?.(sessionId, pre.why) !== false) {
        rt.audit({ id, phase: 'screen', action: 'skip', source: 'policy', reason: pre.why, ...pre.fields });
      }
      // 透传模式：下游结果与异常交还宿主处理（见上方标记声明）。
      passthroughSkip = true;
      return await callNext();
    }

    if (pre.action === 'deny' && pre.fields?.source === 'rule-error') {
      // 规则检查故障（design §3.5.1 表）：合法检查未取得结论（隔离超时／通道故障／容量）——
      // 不绕过该规则检查、不声称保护有效，也不冒称危险已证。审批预算已耗尽 → 按装配超时同路
      // 结算（与时限路径一致）；否则按规则检查故障拒绝，通知与记录携带稳定错误码。通知用通道
      // 故障模板（§4.4：故障不得伪装危险判定，不带安全拒绝的禁止绕过末句——检查故障可改写
      // 参数后重试，重试重新发起一次自动审查）。
      if (requestEntryAt + syncTimeoutMs - Date.now() <= 0) {
        return await settleAssemblyTimeout(syncTimeoutMs, undefined, cfgSync ?? tryConfig(rt.cfg));
      }
      // 结算先行（design §4.4 记录次序）：摘要落定后先审计与结算，通知在结算后投递。
      const reasonSum = await reasonSummary(pre.reason);
      const subjectSum = await subjectSummaryFor(located, cfgSync);
      rt.audit({
        id,
        phase: 'screen',
        decision: 'rejected',
        source: 'rule',
        reason: pre.reason,
        inject: injectReject ? 'yes' : 'no',
        ...pre.fields,
      });
      settleRecord('rejected', 'rule', {
        reason: reasonSum,
        subject: subjectSum,
      });
      if (injectReject) {
        noticeAudit('rejected', 'rule', await deliver(errorText(pre.reason, agentLangOf(cfgSync)), cfgSync), cfgSync);
      }
      return 'rejected';
    }

    if (pre.action === 'deny') {
      // 规则强制检查与硬性危险拦截命中：不调 next()、不消耗 LLM，LLM 与人工都不能推翻。
      // 结算来源随命中层区分（design §12.1）：硬性拦截 `hard`，规则直拒 `rule`。
      // 通知分型（需求 §4.3）：规则命中的直接拒绝走专用模板（含合规重送路径、无禁止绕过尾句）；
      // 升权超上限与无证据直拒仍走安全拒绝模板。
      const ruleHit = pre.fields.source === 'hard' || pre.fields.source === 'rule';
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      const reasonSum = await reasonSummary(pre.reason);
      const subjectSum = await subjectSummaryFor(located, cfgSync);
      rt.audit({
        id,
        phase: 'screen',
        decision: 'rejected',
        source: 'rule',
        reason: pre.reason,
        inject: injectReject ? 'yes' : 'no',
        ...pre.fields,
      });
      settleRecord('rejected', pre.fields.source === 'hard' ? 'hard' : 'rule', {
        reason: reasonSum,
        subject: subjectSum,
      });
      if (injectReject) {
        noticeAudit(
          'rejected',
          'rule',
          await deliver(
            ruleHit ? ruleRejectText(pre.reason, agentLangOf(cfgSync)) : rejectText(pre.reason, pre.fields, agentLangOf(cfgSync)),
            cfgSync,
          ),
          cfgSync,
        );
      }
      return 'rejected';
    }

    // 装配竞速（requirements §4.2／design §4.3）：装配四步中的配置读取与回查已在同步筛选段
    // 完成，模型解析进入竞速段（送审证据采集移到审查开始后的封存段，不占装配竞速）——
    // 装配挂起按审查时限有界等待，无固定内部上限。
    // 装配守卫（取消监听＋装配计时器）复用筛选竞速已武装的那一对：扫描路径在派发前武装、
    // 覆盖筛选等待；同步筛选路径在此首次武装。计时语义（design §4.1 不赠送预算）：截止恒为
    // 请求入口时刻＋请求快照的 `reviewer.timeoutMs`（读不到时取 schema 默认）这一绝对时刻——
    // 同步路径按武装时刻的剩余值武装（`requestEntryAt + syncTimeoutMs − now`），筛选段的
    // 已耗时间（配置读取、回查与同步筛选）不补回；扫描路径的守卫在隔离作业派发前已按同一
    // 截止武装，此处取缓存实例、截止不变。到点即弃置装配结果（弃置＝中止该步骤对结算的
    // 影响；宿主服务签名不带中止信号，物理中止不可达）。排队等待默认不消耗审查预算——
    // 审查计时器经审查开始回调在出队后按剩余预算武装（design §4.3/§5.1，见下文）；请求快照
    // 的 `concurrency.queueCountsTowardReview` 开启时排队段计入预算，两态公式见 armReviewBudget。
    assemblyMs = Math.max(0, requestEntryAt + syncTimeoutMs - Date.now());
    const { cancelled, assemblyTimer } = armAssemblyGuards(assemblyMs);
    // 装配异常经外层 catch 按内部错误结算。
    const assembly = (async () => {
      const cfg = await rt.configFor(request, snapshot);
      // （design §3.2.5 时机／§3.6 账本创建时机）装配段只保留配置读取、模型解析与
      // 规则准备——初始内容提取与判定面输入建立移到审查开始回调之后的封存段（rt.review
      // 任务体内，审查计时之内）；排队等待不预取正文、不签发历史 ref。guard 携带装配截止
      // 与请求中止信号。
      const guard = { deadlineAt: requestEntryAt + syncTimeoutMs, signal: originalSignal };
      // 租约与共享账本在装配段首项计量工作前创建（design §3.6「账本创建时机」）：modelKey 与
      // 绝对截止此刻就绪。句柄随 opts.assemblyHandle 传回 rt.review 复用（不重复登记）；装配
      // 竞速未进入审查（超时/取消/异常）时由收尾 finish 释放（幂等）。替身无 beginAssembly 时
      // 照旧不建——rt.review 直调形态自行登记。
      const handle = rt.beginAssembly?.(request, cfg, guard, id);
      if (handle !== undefined && handle !== null) {
        assemblyHandle = handle;
        // 迟到句柄收尾：装配竞速已由 gate 终态收尾（finally 已过、rt.review 不会
        // 被调）时，迟到创建的句柄没有 finally 可承接——就地自 finish（幂等，零副作用）。
        if (gateFinalized === true) {
          try {
            handle.finish?.('gate-settled');
          } catch {
            // 收尾失败不影响已完成的结算。
          }
        }
      }
      return { cfg };
    })().then(
      (done) => ({ kind: 'assembly-done', ...done }),
      (error) => ({ kind: 'assembly-error', error }),
    );
    const firstAssembly = await Promise.race([assembly, assemblyTimer.promise, cancelled.promise]);
    if (firstAssembly.kind === 'cancelled') {
      // 装配期间请求取消：卡片未弹、审查未起，直接按取消结算；取消不计数（design §5.3）。
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
      settleRecord('cancelled', 'signal');
      return 'cancelled';
    }
    if (firstAssembly.kind === 'assembly-error') throw firstAssembly.error;
    if (firstAssembly.kind === 'callback-error' && firstAssembly.side === 'abort') {
      // 取消监听回调抛错：保持取消语义（requirements §4.2「取消处理自身出错时保持取消语义」；
      // 生产监听回调不可抛、rt.onAbort 出错时收束为该形状，与审查侧 settleCallbackError 同口径），不计数。
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
      settleRecord('cancelled', 'signal');
      return 'cancelled';
    }
    if (firstAssembly.kind !== 'assembly-done') {
      // 装配超时（或装配计时器回调抛错）：按超时拒绝结算，环节记装配、不写成审查超时
      // （requirements §4.3），并经 rt.countTimeout 与真实审查超时同一路径计数（design §5.3）。
      // 结算细节统一在 settleAssemblyTimeout（与筛选竞速的合法检查超时同出口）。
      assemblyMs = firstAssembly.timeoutMs ?? assemblyMs;
      const callbackError = firstAssembly.kind === 'callback-error' ? firstAssembly.error : undefined;
      return await settleAssemblyTimeout(assemblyMs, callbackError, cfgSync ?? tryConfig(rt.cfg));
    }

    const { cfg } = firstAssembly;
    activeCfg = cfg;
    // 装配段不采集证据——拒绝通知的授权上下文说明改按审查判定携带的封存证据
    // （first.verdict.evidence，rt.review 返回时附上），见 authInsufficiencyOf 调用点。
    injectAllow = cfg.ui.inject === 'all';
    injectReject = cfg.ui.inject !== 'off';

    // 审查开始即写一条 screen 审计：它同时是本次请求的计时起点，
    // 之后的 review/decide 行据此得到真实耗时（design §8.1）。
    rt.audit({ id, phase: 'screen', ...pre.fields });

    // 卡片状态表的登记点（design §7.4/§12.5）：客户端据 sessionId 轮询。卡片视角的 startedAt 取
    // 登记时刻；结算记录的跨度起点（approvalStartedAt）保持请求进入锚点（§8.5 装配差值口径），
    // 两者服务不同视图，不共用。条目携带应答寻址与卡片自带内容：approvalId 供 answerPending
    // 按址兑现本条；toolName、command（回查所得命令文本）与 escalationReason（升权申请理由
    // `string | {en, zh?}` union——请求带 displayReason 时优先、否则取 reason，与宿主面板同序；
    // 客户端按本页面插件 UI 语言解析）让接管卡不依赖会话投影（toolName 服务于理由缺席时
    // 「工具 {toolName} 请求越权执行」模板回落）。
    const startedAt = Date.now();
    const toolName = typeof request?.toolName === 'string' ? request.toolName : '';
    const commandText = typeof located?.command === 'string' ? located.command : '';
    const escalationReason = escalationReasonOf(request);
    const setPending = (state, extra = {}) =>
      rt.pending?.set?.(sessionId, {
        callId,
        state,
        startedAt,
        approvalId: id,
        toolName,
        command: commandText,
        // 升权理由携带送客户端安全形态（下方脱敏产物；setPending 的全部调用点都晚于该产物就绪，
        // 此处闭包引用不构成提前取值）。
        escalationReason: escalationReasonSafe,
        ...extra,
      });

    // 无头会话（委派子代理，design §2.2）：没有可交互的人工应答者——全程不 `next()`、
    // 不写 pending 卡片态、`fallback='ask'` 也按拒绝结算（交人工等于无限挂起）。
    const headless = rt.isHeadless?.(request) === true;
    // 人工卡片：默认在审查期间就登记待决条目（`ui.humanCardDuringReview = true`）；
    // 关闭时推迟到「确定需要人工」之后才做唯一的一次登记（requirements §4.1）。
    const cardDuringReview = !headless && cfg.ui.humanCardDuringReview !== false;
    let human;
    const humanOnce = () => {
      if (human === undefined) human = humanOf();
      cardRaised = true;
      return human;
    };
    // 审查时限零值与装配耗尽（requirements §4.4「立即超时，不开始尝试」）：能走到这里说明
    // 规则层（skip／deny）已放行——零值或预算已被装配（含规则判定）耗尽时，不发起 LLM 审查，
    // 按装配环节超时结算；时限为正且尚有余量时才登记待决条目进入审查竞速。检查先于登记执行：
    // 该路径从未登记条目，不存在「登记即清」的瞬态；一张立即结算的卡片展示的是一次从未
    // 开始的尝试，没有存在意义。人工预算耗尽的既定语义维持「照常登记并随立即结算由收尾
    // 清理条目」：该路径有审查竞速的异步边界，条目在收尾（pending.clear）时消失
    // （两类预算耗尽的差别在结算路径有无异步边界，design §4.3）。
    const reviewDeadlineAt = requestEntryAt + cfg.reviewer.timeoutMs;
    if (cfg.reviewer.timeoutMs <= 0 || reviewDeadlineAt - Date.now() <= 0) {
      // 检查先于 humanOnce，cardRaised 恒假、无条目可清；审查未起也就无在飞流可中止。
      // 零值/耗尽到点与其他超时同一路径计数（design §5.3）。
      try { rt.countTimeout?.(); } catch { /* 计数通道故障不改变结算 */ }
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'timeout',
        inject: injectReject ? 'yes' : 'no',
      });
      settleRecord('rejected', 'timeout', {
        stage: 'assembly',
        reason: await reasonSummary(cfg.reviewer.timeoutMs <= 0
          ? '审查时限为零，立即超时（不开始尝试）'
          : '审查时限被装配耗尽，立即超时（不开始尝试）'),
      });
      if (injectReject) {
        noticeAudit('rejected', 'timeout', await deliver(timeoutText('assembly', cfg.reviewer.timeoutMs, agentLangOf(cfg)), cfg), cfg);
      }
      return 'rejected';
    }
    if (cardDuringReview) humanOnce();
    // 升权理由送客户端前的安全形态（design §12.5）：union 各形态（字符串／对象各分支）在进
    // pendingState 前分别完成收尾界脱敏（同一请求快照 cfg 的清单口径），此后 setPending 一律
    // 携带该形态——原文不进状态表。该 await 先于 rt.review 建立与任何 setPending 写入（含出队
    // 回调补写），条目首写即带安全值；无头会话不写卡片态，跳过脱敏。人工等待的登记
    // （humanOnce）不受此延迟影响——已在上方完成。
    const escalationReasonSafe = headless
      ? escalationReason
      : await redactEscalationReason(escalationReason, cfg, finalizeNotice);
    const reviewAbort = new AbortController();
    // null 与 undefined 同路径（AbortSignal.any 对 null 成员抛 TypeError；rt.onAbort 侧同款口径）。
    const reviewSignal = originalSignal === undefined || originalSignal === null
      ? reviewAbort.signal
      : AbortSignal.any([reviewAbort.signal, originalSignal]);
    // 审查计时器三段预算（design §4.3/§5.1）：默认态（queueCountsTowardReview=false）请求进入时
    // 只建竞速占位——排队等待不消耗审查预算，队列段的超时由排队上限承担；出队交接复核后经
    // `onReviewStart` 回调按剩余预算（时限 − 非排队流逝）武装真实计时器，到点结果经本 Promise
    // 兑现，回调触达前永不结算。开启态另武装排队段预算计时器（见 `queueBudgetTimer`）：截止与
    // 装配段同一条预算线，等待中即可结算，不依赖回调触达。
    let settleReviewTimer;
    const reviewTimerRace = new Promise((resolve) => { settleReviewTimer = resolve; });
    // 材料固定旗标（design §7.4 materialFixed）：审查开始回调（onReviewStart——出队交接
    // 复核后、封存前触发）触达即「取得执行位、材料截止位置已定」（requirements 3.1.5）。
    // 置位于 armReviewBudget 守卫之前：回调触达本身即执行位已取得的可证事实，与竞速是否
    // 已被他路收束无关；转人工路径只在审查承诺胜出首竞速时到达，彼时守卫必然未早退，
    // 旗标与事实一致。
    let reviewStarted = false;
    /**
     * 武装审查计时器并补写卡片审查截止；`rt.review` 的审查开始回调（index 在调度器任务体
     * 首步、交接复核后触发）调用。非排队流逝＝请求进入起、按请求快照的排队计时开关决定
     * 是否扣除排队等待 `queueMs`（design §4.3 两态）：默认关闭时扣除（排队等待不消耗审查
     * 预算，4.2 现行独立计时）；`concurrency.queueCountsTowardReview` 开启时不扣除——排队
     * 消耗审查预算，等待可耗尽预算并按装配耗尽分支结算。装配（含证据采集）消耗不补回；
     * 剩余非正＝预算已耗尽，按装配环节超时立即结算（design §5.1：环节记装配、不开始尝试），
     * 不走钳位武装。
     */
    const armReviewBudget = (queueMs) => {
      // 回调触达＝执行位已取得（requirements 3.1.5）——先记事实，守卫只约束卡片补写与
      // 计时器武装。
      reviewStarted = true;
      // 竞速已结算（人工时限先到、请求取消等他路先收束）或结算已开始：不武装、不补写——迟到
      // 的回调不得在收尾清理（pending.clear）之后重新登记幽灵状态条目（design §7.4 以结算为界）。
      if (settled || settling) return;
      // 许可交接即清排队段预算计时器（design §4.3 交接段）：同一同步块内先清后武装真实计时器——
      // 两者共享同一条绝对截止（requestEntryAt + reviewer.timeoutMs），先清防双计时、后武装无缝隙。
      queueBudgetTimer?.clear();
      // 排队计时开关按请求快照取值（design §12.4）：开关随请求绑定，热改不改写在队请求的口径。
      const queueWait = cfg?.concurrency?.queueCountsTowardReview === true ? 0 : Math.max(0, queueMs ?? 0);
      const elapsedExQueue = Math.max(0, Date.now() - queueWait - requestEntryAt);
      // 剩余非正＝装配已耗尽预算（design §5.1）：不武装审查计时器——钳 1ms 会把装配耗尽
      // 冒充成审查超时。中止信号用审查超时形状，令任务体在发起模型调用前返回（不开始
      // 尝试）；计数经任务结果照旧（design §5.3 与真实超时同路），gate 侧不重复计数。
      if (cfg.reviewer.timeoutMs - elapsedExQueue <= 0) {
        reviewAbort.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
        settleReviewTimer({ kind: 'assembly-exhausted' });
        return;
      }
      const remainingMs = cfg.reviewer.timeoutMs - elapsedExQueue;
      const timer = armTimer(remainingMs, () => {
        reviewAbort.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
        return { kind: 'review', verdict: { decision: 'error', reason: 'review timeout', timedOut: true } };
      }, 'review');
      timer.promise.then(settleReviewTimer, settleReviewTimer);
      // 卡片补写审查截止（design §7.4）：默认态排队段只显示状态不带倒计时，出队武装后才有
      // 截止时刻；开启态排队段已带同一条预算截止（见下方登记点），此处为同值重写、幂等无害。
      // 审查期间人工卡关闭（humanCardDuringReview=false）时登记点未建条目，此处只更新已登记
      // 条目、不凭 !headless 重造：关闭期间无卡可驱动，交人工时才首次登记。
      // 材料固定补写（design §7.4 materialFixed）：回调触达＝执行位已取得、材料截止位置已定
      // （requirements 3.1.5）——排队段的 false 在此翻转为 true（与固定时点恰好同拍）。
      if (cardDuringReview) setPending('reviewing', { deadlineAt: Date.now() + remainingMs, deadlineKind: 'review', materialFixed: true });
    };
    // 排队段预算计时器（design §4.3 开启态）：queueCountsTowardReview 开启时排队等待消耗审查
    // 预算——建立审查竞速即武装，截止取装配段同一条预算线（requestEntryAt + reviewer.timeoutMs
    // ＝ reviewDeadlineAt），不依赖审查开始回调触达。到点回调先复核竞速是否已按任何路径结算
    // （人工先答、取消、排队上限先到等）：已结算直接返回——不中止、不计数、不通知，迟到的
    // 到点不得重新结算（design §7.4 以结算为界）。随后复核原请求中止信号（settleAssemblyTimeout
    // 同款，design §4.3/§5.1）：到点同刻（或更早）信号已中止而取消通道竞速恰未先到时按取消
    // 口径返回——先到者不被到界改判，取消不计数、不注入。未结算且未中止按「排队等待中预算
    // 耗尽」收束：计数经 gate countTimeout（任务未开始、无任务体计数可走，与装配超时同路；
    // 三入口时序互斥——本计时器到点即经 abort 移除排队项、许可交接即清本计时器，两序不得
    // 倒置，design §5.3）；中止审查信号令调度器按既有中止监听移出排队项（与排队取消同路径）；
    // 结算形状走 queue-budget-exhausted 分支（rejected/timeout、stage=assembly、理由点明排队
    // 等待耗尽）。回调抛错经 label=assembly 归装配族结算（settleCallbackError 的 label 映射）。
    let queueBudgetTimer;
    if (cfg?.concurrency?.queueCountsTowardReview === true) {
      queueBudgetTimer = armTimer(Math.max(0, reviewDeadlineAt - Date.now()), () => {
        if (settled || settling) return undefined;
        // 同拍取消优先（design §4.3/§5.1，与 settleAssemblyTimeout 入口复核同款）：已中止
        // 按取消口径返回（落入 cancelled 收敛路径）——不计数、不中止、不注入。
        if (originalSignal?.aborted === true) return { kind: 'cancelled' };
        try { rt.countTimeout?.(); } catch { /* 计数通道故障不改变结算 */ }
        reviewAbort.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
        return { kind: 'queue-budget-exhausted' };
      }, 'assembly');
      queueBudgetTimer.promise.then(settleReviewTimer, settleReviewTimer);
    }
    // 审查记录的审批上下文（design §8.2 摘要字段词汇表）：审查请求不带 sessionId（I4），reviewer 与存储都不查会话，
    // 会话/调用/工具名只能在这里（三个字段都已在作用域内）补进审查调用的 opts，随判定一起回到 onReview 落进记录；
    // approvalId/origin/escalation/preset 同源补入——审查记录与结算记录靠 approvalId 合并。
    // 收尾登记到达＝审查任务体存在（注册点先于任务体任何 await）：rt.review 已注册
    // onRequestSettle 后，本审批的租约收尾只走双点汇合，最终 finally 不再对它强制
    // finish；调用后同步前置段抛错（注册未到达）的形态由最终 finally 承接。
    reviewInvoked = true;
    const review = rt.review(request, located, pre, cfg, {
      id,
      signal: reviewSignal,
      // 装配前置运行时句柄（design §3.6 账本创建时机）：租约与共享账本在装配段创建，此处
      // 复用——不重复登记；直调形态（替身无 beginAssembly）句柄缺省，rt.review 自行登记。
      assemblyHandle,
      // 调度入口回调（design §4.3「等待点一律入已武装竞速」）：审查入口在进入调度器排队前
      // 同步触发——此处清除装配计时器（职责终结：装配与调度前准备已全部完成，真实审查计时
      // 器随即由 onReviewStart 按剩余预算武装，两态公式见 armReviewBudget）。
      onQueueEnter: () => {
        assemblyGuards?.assemblyTimer.clear();
      },
      // 审查开始回调（design §5.1）：回调未触达（队列满/排队超时/冷却/排队中止）时计时器保持
      // 占位，队列段的超时由排队上限结算，不按审查超时补计。
      onReviewStart: armReviewBudget,
      // 请求级收尾登记（design §5.1.1）：接收审查侧的租约收尾通知，最终 finally 调用——
      // 人工等待、通知与结算记录全部落定后，占位与清理才执行。注册到达即置标记：任务体
      // 即将建立（workExited 会来），最终 finish 不再承接；注册未到达（同步前置段抛错）
      // 由 finally 承接。
      onRequestSettle: (notify) => {
        settleRegistered = true;
        if (typeof notify === 'function') requestLeaseNotify = notify;
      },
      trace: {
        sessionId,
        callId,
        toolName: request?.toolName,
        approvalId: id,
        origin: headless ? 'subagent' : 'main',
        escalation: pre.fields?.mode,
        // preset 读取防抛（design §4.1，与结算记录同款）：取不到时该字段缺失——背景信息不成立
        // 不得让审查整个夭折（否则 preset 服务故障会把审批翻成内部异常拒绝）。
        preset: (() => {
          try {
            return rt.preset?.(request);
          } catch {
            return undefined;
          }
        })(),
      },
    }).then(
      (verdict) => ({ kind: 'review', verdict }),
      (error) => ({ kind: 'review', verdict: { decision: 'error', reason: describeError(error) } }),
    );

    // `timeoutFrom=request` 的人工截止时间：从请求进入应答者起算（requirements §4.2），配置读取、模型解析、回查、证据采集与排队等待都消耗该预算（人工预算不排除排队段，与审查预算的三段划分不同）；`handoff` 起算不使用该值。交人工（含竞速期计时器）只用剩余时间，预算已耗尽不重新赠予——与人工 0 同权直接按人工超时结算。
    const humanDeadlineAt = requestEntryAt + cfg.human.timeoutMs;
    let humanTimer =
      cardDuringReview && cfg.fallback === 'ask' && cfg.human.timeoutFrom === 'request'
        ? cfg.human.timeoutMs === 0 || humanDeadlineAt - Date.now() <= 0
          ? { promise: Promise.resolve({ kind: 'human-timeout' }) }
          : armTimer(humanDeadlineAt - Date.now(), () => ({ kind: 'human-timeout' }), 'human')
        : { promise: new Promise(() => {}) };

    // 关闭模式不把人工放进竞速：卡片此刻还没出现，人工无法作答（requirements §4.1）。
    // 审查期间人工卡开启时状态条从审查开始就是 `reviewing`；默认态排队段不带审查截止——
    // 审查计时器尚未武装（design §7.4/§5.1），出队后由审查开始回调补写截止时刻；开启态排队
    // 等待计入预算，登记即携带同一条预算截止（deadlineKind=review，design §7.4 两态）。两态
    // 排队段的材料固定投影同为 false（materialFixed——预算计时与材料固定是两个独立事实，
    // design §7.4）。零值与装配耗尽在进入审查竞速前已按立即超时结算，不会以无截止形态驻留。
    // 关闭（humanCardDuringReview=false）时连审查中条目也不写——发布 reviewing 条目会驱动
    // 一张 answerPending 兑现不了的人工卡（requirements §4.1：关闭时仅在确实交人工后显示
    // 卡片）；交人工时（下方 handoff）才首次登记 waiting-human。无头会话没有卡片可驱动，
    // 同样不写（cardDuringReview 已含 !headless）。
    if (cardDuringReview) {
      setPending('reviewing', cfg?.concurrency?.queueCountsTowardReview === true
        ? { deadlineAt: reviewDeadlineAt, deadlineKind: 'review', materialFixed: false }
        : { materialFixed: false });
    }
    // 首竞速（design §4.3 装配竞速的延伸）：审查承诺之外，装配计时器继续在场。两段分工：
    // 调度前只剩升权理由预脱敏与入队准备这类轻量等待——由本计时器管辖，到点经
    // assembly-timeout 分支按装配环节超时结算（design §4.3「等待点一律入已武装竞速」）；事实
    // 面预取（含 hostSessionFacts 封存）已移入任务体封存段，由真实审查计时器／排队段预算计时
    // 器管辖，不在本计时器范围。入队前 onQueueEnter 清计时器（排队段不消耗装配预算）；取消
    // 与到界同拍取消优先。
    const racers = [review, reviewTimerRace, cancelled.promise, assemblyTimer.promise];
    if (cardDuringReview) racers.push(humanOnce(), humanTimer.promise);
    first = await Promise.race(racers);
    // 非审查胜者＝终局路径（人工时限／取消／装配耗尽等都会立即结算）：同步立起结算围栏，
    // 审查承诺内的迟到回调（onReviewStart）不再补写状态或武装计时器。
    if (first.kind !== 'review') settling = true;
    // 第一竞速胜者已产生：排队段预算计时器职责终结（它只为「排队等待期间预算耗尽」存在）。
    // 排队失败（队列满/排队超时/冷却）经 error 判定转人工（fallback='ask'）时 onReviewStart
    // 不会触达、审批整体未结算（settled 仍假）——不清本计时器的话，人工等待跨过审查预算
    // 截止会误计数并中止信号，计数经调度器进入冷却判定（design §5.3 未执行任务不计、
    // §4.3 已按任何路径先结算是界）。本计时器自胜出（queue-budget-exhausted）时对已
    // fired 的计时器 clear 无副作用；许可交接路径的清除在 armReviewBudget 同步块（§5.1）。
    queueBudgetTimer?.clear();

    if (first.kind === 'review') {
      // 允许出口的共享预算防线（design §3.6 检查点4 的 gate 侧承接）：审查器收敛出口已按
      // 同一口径先行守卫（全预算：任一项 exceeded 非空即预算已耗尽——「预算未耗尽」条件
      // 不成立，requirements 3.1.5），
      // 此处承接替身／旁路形态——判定携带 `budgetExceeded`（任一项非空）时不兑现 allow，
      // 降级 error。双守卫同败定序（§10.2）：预算项名先判、依据缺失次之——预算到界时理由
      // 点名预算项，依据缺口仍如实进 authorizationBasis 字段与降级标记。
      const budgetVeto = first.verdict.decision === 'allow' && Array.isArray(first.verdict.budgetExceeded)
        ? [...new Set(first.verdict.budgetExceeded)]
        : [];
      if (first.verdict.decision === 'allow' && budgetVeto.length > 0) {
        const basisShort = classifyAction({ toolName: request?.toolName, command: located?.command ?? request?.command }).floor === 'must-verify'
          && first.verdict.authorizationBasis?.status !== 'ok';
        const prevDegraded = first.verdict.fields?.degraded;
        const marks = budgetVeto.map((item) => `budget-exhausted:${item}`);
        if (basisShort) marks.push('authorization-basis-missing');
        // 否决理由随 language.agent 两语（agent-texts `gate.budgetVeto.reason`）：英文与审查器
        // 收敛出口同句式——同一防线两道守卫不混语；项列表分隔符随语言（zh 顿号／en 逗号）。
        const vetoLang = agentLangOf(cfg);
        first = {
          kind: 'review',
          verdict: {
            ...first.verdict,
            decision: 'error',
            reason: agentT(vetoLang, 'gate.budgetVeto.reason')
              .replace('{items}', budgetVeto.join(vetoLang === 'zh' ? '、' : ', ')),
            ...(basisShort
              ? { authorizationBasis: { status: 'missing', ...(first.verdict.authorizationBasis?.reason !== undefined ? { reason: first.verdict.authorizationBasis.reason } : {}) } }
              : {}),
            fields: {
              ...first.verdict.fields,
              degraded: prevDegraded === undefined || prevDegraded === 'none' ? marks.join('+') : `${prevDegraded}+${marks.join('+')}`,
            },
          },
        };
      }
      // 允许出口的防御性终检（依据核验＋结算记录，design §3.2.2「允许出口的校验」）：
      // 动作结构为必须核对（写／删／发／部署／改权限／未知／通用 shell）而判定未携带可采纳
      // 的授权依据证明时，不兑现该 allow——改按 fail-closed 的 error 结算走 fallback。审查器
      // 在依据门面在场时已做同口径核验（含一次回喂补正），此处承接门面缺位／替身旁路的
      // 装配形态，保证「程序强制」不依赖单一层次。允许前复核结论（revalidated）随判定携带。
      if (first.verdict.decision === 'allow'
        && classifyAction({ toolName: request?.toolName, command: located?.command ?? request?.command }).floor === 'must-verify'
        && first.verdict.authorizationBasis?.status !== 'ok') {
        const prevDegraded = first.verdict.fields?.degraded;
        first = {
          kind: 'review',
          verdict: {
            ...first.verdict,
            decision: 'error',
            // 否决理由随 language.agent 两语（agent-texts `gate.basisVeto.reason`）——
            // 与同函数内 budgetVeto 终检同纪律，协议层不硬编码单一语言。
            reason: agentT(agentLangOf(cfg), 'gate.basisVeto.reason')
              .replace('{reason}', first.verdict.authorizationBasis?.reason ?? 'authorization-basis-missing'),
            authorizationBasis: { status: 'missing', ...(first.verdict.authorizationBasis?.reason !== undefined ? { reason: first.verdict.authorizationBasis.reason } : {}) },
            fields: {
              ...first.verdict.fields,
              degraded: prevDegraded === undefined || prevDegraded === 'none' ? 'authorization-basis-missing' : `${prevDegraded}+authorization-basis-missing`,
            },
          },
        };
      }
      // 允许出口终检之 designated 结算再核（design §4.5 步骤 4／§3.4「指定授权的固定版本
      // 绑定」）：依据证明携带 designated 引用（用户明确指定文件／工单的延伸授权）时，审查器
      // 在任务体内执行的逐 token 再核结果（designatedRecheck——登记关系仍在、版本一致、脚本
      // 正文哈希不变）必须在场且全部通过；任一失败（登记后改写／替换、登记关系失效或再核面
      // 不可用）即不兑现 allow，按缺证降级 error＋external-condition-unverified（§8.2 词汇）——
      // 不是通道故障，不指引原样重试。本终检承接替身／旁路形态：再核结果缺失（审查侧未执行
      // 或被移除）同样不兑现——移除登记面或结算面任一检查点，装置复测变红。不携带 designated
      // 引用的 allow（例行只读、risk-rule 等）不进本检查；H1—H3 时序保证不受影响（条件核验只
      // 能把 allow 收紧为拒绝）。
      if (first.verdict.decision === 'allow'
        && Array.isArray(first.verdict.authorizationBasis?.refs)
        && first.verdict.authorizationBasis.refs.some((row) => row?.designated !== undefined)
        && first.verdict.designatedRecheck?.allPassed !== true) {
        // 否决理由随 language.agent 两语（agent-texts `gate.designatedVeto.reason`）：
        // 逐 token 明细的分隔符随语言（zh 顿号／en 逗号），回退明细「结果缺失」同为两语键。
        const vetoLang = agentLangOf(cfg);
        const failures = Array.isArray(first.verdict.designatedRecheck?.perToken)
          && first.verdict.designatedRecheck.perToken.length > 0
          ? first.verdict.designatedRecheck.perToken
            .filter((item) => item?.passed !== true)
            .map((item) => `${item.token}:${item.reason ?? 'unspecified'}`)
            .join(vetoLang === 'zh' ? '、' : ', ')
          : agentT(vetoLang, 'gate.designatedVeto.missing');
        const prevDegraded = first.verdict.fields?.degraded;
        first = {
          kind: 'review',
          verdict: {
            ...first.verdict,
            decision: 'error',
            reason: agentT(vetoLang, 'gate.designatedVeto.reason').replace('{items}', failures),
            ...(first.verdict.designatedRecheck !== undefined ? { designatedRecheck: first.verdict.designatedRecheck } : {}),
            fields: {
              ...first.verdict.fields,
              degraded: prevDegraded === undefined || prevDegraded === 'none' ? 'external-condition-unverified' : `${prevDegraded}+external-condition-unverified`,
            },
          },
        };
      }
      if (first.verdict.decision === 'allow') {
        // —— 唯一允许结算点（design §4.5 步骤 5）——
        // 在全部异步前置工作（理由／摘要生成、步骤 4 的结算再核）落定之后、记录并返回允许
        // 之前执行：重新检查**原始取消信号本身**（不是 outcome 投影）与审批截止。原信号已
        // 中止即按 cancelled 结算——优先于本步的允许返回，与截止同拍亦然（取消优先）；零允许
        // 通知（不投递）。截止按排队口径折算（armReviewBudget 同式）：默认态扣除排队等待，
        // 开启态排队计入预算；复查时已过截止＝审批期限已耗尽，按审查环节超时结算
        //（rejected/timeout、stage=review），计数经任务体路径已发生、此处不重复计数。
        const reasonSum = await reasonSummary(first.verdict.reason);
        const subjectSum = await subjectSummaryFor(located, cfg);
        const queueWait = cfg?.concurrency?.queueCountsTowardReview === true
          ? 0
          : Math.max(0, Number.isFinite(first.verdict.queueMs) ? first.verdict.queueMs : 0);
        const deadlineEffective = requestEntryAt + queueWait + cfg.reviewer.timeoutMs;
        if (originalSignal?.aborted === true) {
          rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
          settleRecord('cancelled', 'signal', {
            ...(reasonSum !== undefined ? { reason: reasonSum } : {}),
            queueMs: first.verdict.queueMs,
            ...(subjectSum !== undefined ? { subject: subjectSum } : {}),
          });
          return 'cancelled';
        }
        if (Date.now() > deadlineEffective) {
          rt.audit({
            id,
            phase: 'decide',
            decision: 'rejected',
            source: 'timeout',
            inject: injectReject ? 'yes' : 'no',
            reason: '允许结算点复查：审批截止已过（审查环节）',
            ...first.verdict.fields,
          });
          settleRecord('rejected', 'timeout', {
            stage: 'review',
            reason: await reasonSummary('允许结算点复查：审批截止已过，按审查环节超时结算'),
            queueMs: first.verdict.queueMs,
            ...(subjectSum !== undefined ? { subject: subjectSum } : {}),
            ...(first.verdict.designatedRecheck !== undefined ? { designatedRecheck: first.verdict.designatedRecheck } : {}),
          });
          if (injectReject) {
            noticeAudit(
              'rejected',
              'timeout',
              await deliver(timeoutText('review', cfg.reviewer.timeoutMs, agentLangOf(cfg)), cfg),
              cfg,
            );
          }
          return 'rejected';
        }
        // 结算先行（design §4.4 记录次序）：审计与结算记录不依赖投递结果；通知在结算之后
        // 投递，成败以追加条目（phase=notice）记录。卡片没登记时（关闭审查期间弹卡）审计
        // withdraw 记缺省值 `skipped`；登记过的条目随收尾清理（design §12.5：撤回＝条目清理）。
        rt.audit({
          id,
          phase: 'decide',
          decision: 'allowed-once',
          source: 'llm',
          inject: injectAllow ? 'yes' : 'no',
          withdraw: cardRaised ? 'ok' : 'skipped',
          ...first.verdict.fields,
        });
        settleRecord('allowed-once', 'llm', {
          reason: reasonSum,
          queueMs: first.verdict.queueMs,
          subject: subjectSum,
          // 允许依据证明（design §8.4 结算记录）：basis/effect/refs/policyCategories/registeredBy
          // 落结算记录；允许前复核在场时记 revalidated 次数（兑现前证据仍有效的复核结论）。
          ...(first.verdict.authorizationBasis !== undefined ? { authorizationBasis: first.verdict.authorizationBasis } : {}),
          ...(Number.isFinite(first.verdict.revalidated) ? { revalidated: first.verdict.revalidated } : {}),
          // designated 结算再核结果（design §4.5 步骤 4／§8.2 designatedRecheck 接口形状：
          // {allPassed, perToken:[{token, passed, reason}]}——摘要投影（settlementChecks 相邻
          // 的 externalConditions 面）按同形消费）。
          ...(first.verdict.designatedRecheck !== undefined ? { designatedRecheck: first.verdict.designatedRecheck } : {}),
        });
        if (injectAllow) {
          noticeAudit(
            'allowed-once',
            'llm',
            await deliver(allowText({ tool: request?.toolName, command: located?.command, reason: first.verdict.reason }, agentLangOf(cfg)), cfg),
            cfg,
          );
        }
        return 'allowed-once';
      }
      if (cfg.fallback === 'reject' || headless) {
        // 无头会话（委派子代理）没有人工通道：`fallback='ask'` 也按拒绝结算。
        // 三文案按结局分选，选择逻辑集中在本分支：超时／deny（判定为危险）／
        // 其余 error（含 queue-overflow、空输出、内部异常收敛的 error 判定）→ 通道故障；
        // breaker-open（冷却未执行）与 external-condition-unverified（指定再核未通过，
        // design §4.5 允许出口终检否决）同属非危险／非超时分类，但处置各用专用模板
        // （需求 §4.3：冷却期间应等待或报告，不建议冷却期直接重试——通用模板的「可直接
        // 重试」与冷却调度实态矛盾；design §4.5：终检否决不是通道故障、核验结果不因重试
        // 改变——通道故障模板的「可直接重试」会引导无效重试）。判定依据＝失败包络的
        // degraded 标记（index 侧冷却未执行路径固定落 breaker-open；gate 终检否决固定落
        // external-condition-unverified；多值串按分隔符拆开核对）。
        // 环节与时限取审查层带来的真值（排队超时的环节是 queue、时限是排队等待上限），缺失时按审查超时回退。
        // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
        const breakerOpen = breakerOpenOf(first.verdict);
        const externalUnverified = externalUnverifiedOf(first.verdict);
        const text = first.verdict.timedOut === true
          ? timeoutText(first.verdict.timeoutStage ?? 'review', first.verdict.timeoutMs ?? cfg.reviewer.timeoutMs, agentLangOf(cfg))
          : first.verdict.decision === 'deny'
            ? rejectText(first.verdict.reason, first.verdict.fields, agentLangOf(cfg), authInsufficiencyOf(first.verdict, first.verdict?.evidence, cfg))
            : externalUnverified === true
              ? externalUnverifiedErrorText(first.verdict.reason, agentLangOf(cfg))
              : breakerOpen === true
                ? breakerErrorText(first.verdict.reason, agentLangOf(cfg))
                : errorText(first.verdict.reason, agentLangOf(cfg));
        rt.audit({
          id,
          phase: 'decide',
          decision: 'rejected',
          // 审计来源与结算记录同口径（requirements §4.4：超时与故障解释不同）：计时器到点中止在飞流
          // 记 timeout，真实模型结论（deny / 其余 error）记 llm——decide 行不因通知文案分选改变。
          source: first.verdict.timedOut === true ? 'timeout' : 'llm',
          inject: injectReject ? 'yes' : 'no',
          ...first.verdict.fields,
        });
        // 结算来源与环节（design §8.4）：排队超时＝timeout＋stage=queue（队列已满与冷却未执行＝llm＋stage=queue，
        // 由 index 的失败判定带 stage）；审查超时＝timeout＋stage=review；其余＝llm。
        settleRecord('rejected', first.verdict.timedOut === true ? 'timeout' : 'llm', {
          stage: first.verdict.timedOut === true ? (first.verdict.timeoutStage ?? 'review') : first.verdict.stage,
          reason: await reasonSummary(first.verdict.reason),
          queueMs: first.verdict.queueMs,
          subject: await subjectSummaryFor(located, cfg),
          // designated 再核失败的降级结算（design §4.5 步骤 4）：再核结果随结算记录透出，
          // 失败 token 与稳定失败码可复盘（§8.2 designatedRecheck 接口形状，与允许侧同形）。
          ...(first.verdict.designatedRecheck !== undefined ? { designatedRecheck: first.verdict.designatedRecheck } : {}),
        });
        if (injectReject) noticeAudit('rejected', first.verdict.timedOut === true ? 'timeout' : 'llm', await deliver(text, cfg), cfg);
        return 'rejected';
      }
      // fallback === 'ask'：交人工；计时器必须新建，不能复用已清理的对象。
      if (cfg.human.timeoutFrom === 'handoff') {
        // 零时限＝交人工即耗尽：不登记待决条目（马上消失的卡片，requirements §4.2）、不写 handoff 行，
        // 直接按人工超时结算（stage=human、humanWaitMs 缺失＝未真的交人工）。
        if (cfg.human.timeoutMs === 0) return await settleTimeout();
        if (!cardDuringReview) humanOnce();
        humanTimer = armTimer(cfg.human.timeoutMs, () => ({ kind: 'human-timeout' }), 'human');
      } else {
        // `timeoutFrom='request'`：截止时间从请求进入起算（humanDeadlineAt 的定义处），装配前置等待与审查都可能已吃掉大半预算。
        // 关闭模式下剩余 ≤ 0 时不登记待决条目：否则卡片会一闪而过（requirements §4.2）。
        const left = humanDeadlineAt - Date.now();
        // 预算已耗尽＝没有真的交人工：不写 `handoff` 行，只留下面 settleTimeout 的 `decide source=timeout`。
        if (left <= 0) return await settleTimeout();
        if (!cardDuringReview) humanOnce();
        humanTimer = armTimer(left, () => ({ kind: 'human-timeout' }), 'human');
      }
      // 确实进入等人工（卡片已在屏幕上或刚刚弹出）才记 handoff 行（design §4.1）；
      // 该时点也是 `humanWaitMs` 的起点（design §8.5：从确实交人工起算）。
      handoffAt = Date.now();
      rt.audit({ id, phase: 'handoff', decision: 'ask', source: 'llm', inject: 'no', ...first.verdict.fields });
      // 人工时限就是卡片倒计时的权威（design §7.4）；状态改写为 `waiting-human` 并携带原因类别。
      // 人工时限为 0：交人工立即按拒绝结算，不登记人工阶段的卡片状态——不出现无截止时间
      // 的人工待决状态（design §4.3：零时限瞬态不得进入状态表）。
      if (cfg.human.timeoutMs > 0) {
        // 原因类别（design §7.4）：审查超时 / 排队超时（timedOut 且 timeoutStage=queue——
        // 审查未执行，不得压成「审查超时」丢失真实环节）／模型判定拒绝／其余通道故障
        // （队列已满、冷却未执行、正文为空等未取得有效结论的 error 判定）。
        const pendingCause = first.verdict.timedOut === true
          ? (first.verdict.timeoutStage === 'queue' ? 'queue-timeout' : 'timeout')
          : first.verdict.decision === 'deny' ? 'deny' : 'error';
        setPending('waiting-human', {
          cause: pendingCause,
          reason: pendingCause === 'deny' || pendingCause === 'error' ? (first.verdict.reason ?? '') : '',
          deadlineAt: cfg.human.timeoutFrom === 'handoff' ? Date.now() + cfg.human.timeoutMs : humanDeadlineAt,
          deadlineKind: 'human',
          // 材料固定投影（design §7.4）：转人工条目按是否触达过审查开始回调取值——审查
          // 开始后（deny/timeout 等）材料已固定；queue-timeout／队列已满／冷却未执行
          // （error 族）未进入审查，材料未固定（requirements 3.1.5：排队等待不算审查开始）。
          ...(reviewStarted ? { materialFixed: true } : { materialFixed: false }),
        });
      }
      const second = await Promise.race([humanOnce(), humanTimer.promise, cancelled.promise]);
      return await settleHuman(second);
    }

    if (first.kind === 'human') {
      reviewAbort.abort(REVIEW_SUPERSEDED);
      rt.audit({ id, phase: 'decide', decision: first.outcome, source: 'human', inject: 'no' });
      // 抢答：审查未收束即人工作答，没有「确实交人工」的等待段，humanWaitMs 缺失（design §8.5）。
      settleRecord(first.outcome, 'human', {
        subject: located === undefined ? undefined : await subjectSummaryFor(located, cfg),
      });
      return first.outcome;
    }

    if (first.kind === 'human-timeout') return await settleTimeout();

    // 出队回调发现剩余非正（design §5.1 装配耗尽）：立即按装配环节超时结算——与进入竞速前
    // 的零值/装配耗尽同形状（rejected/timeout、stage=assembly、不开始尝试）。
    if (first.kind === 'assembly-exhausted') return await settleAssemblyExhausted();

    // 调度前等待点到界（design §4.3 装配竞速的延伸）：升权理由预脱敏等调度前轻量等待超出
    // 审查预算——装配计时器在首竞速在场并到点（事实面预取已在任务体封存段，不在此列）。
    // 与装配竞速到点同出口结算（settleAssemblyTimeout：环节记装配、计数一次、同拍取消优先）；
    // 中止审查信号令调度器经既有中止监听移出排队项（任务未开始、无任务体计数，不双计）。
    // 计时器回调抛错走既有 callback-error 分支（label=assembly 归装配族）。
    if (first.kind === 'assembly-timeout') {
      reviewAbort.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
      assemblyMs = first.timeoutMs ?? assemblyMs;
      return await settleAssemblyTimeout(assemblyMs, undefined, cfg);
    }

    // 排队段预算耗尽（design §4.3 开启态）：与装配耗尽同族——rejected/timeout、环节记装配、
    // 通知携审查时限数值；区别在通知与理由都点明预算在排队等待中耗尽（design §8.4 可辨识）：
    // 通知走专用 queueBudget 环节行（装配归类开头＋排队期间耗尽说明，两语），不复用会宣称装配步骤未完成的普通装配超时文案（requirements §4.3／H6）。
    // 计数已在计时器回调完成（任务未开始、无任务体计数），此处不重复；queueMs 缺失＝从未
    // 取得许可，无调度器测量值、不伪造。入口复核原请求中止信号（settleAssemblyTimeout
    // 同款）：取消恰在回调后、分支前到达时取消仍优先——按取消收敛、不注入超时通知（回调内
    // 已完成的计数不因取消回冲）。
    if (first.kind === 'queue-budget-exhausted') {
      if (originalSignal?.aborted === true) {
        rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
        settleRecord('cancelled', 'signal');
        return 'cancelled';
      }
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'timeout',
        inject: injectReject ? 'yes' : 'no',
      });
      settleRecord('rejected', 'timeout', {
        stage: 'assembly',
        reason: await reasonSummary('审查时限在排队等待中耗尽，立即超时（不开始尝试）'),
        subject: await subjectSummaryFor(located, cfg),
      });
      if (injectReject) {
        noticeAudit('rejected', 'timeout', await deliver(timeoutText('queueBudget', cfg.reviewer.timeoutMs, agentLangOf(cfg)), cfg), cfg);
      }
      return 'rejected';
    }

    if (first.kind === 'callback-error') return await settleCallbackError(first);

    if (first.kind === 'human-closed') {
      // 真实关闭（design §12.5：服务端显式撤销／关闭等待中的人工应答）：4.1 的
      // gateway→cancelled 枚举保留给该形态——人工通道关闭，无法继续等待人工。
      reviewAbort.abort(REVIEW_SUPERSEDED);
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'gateway', inject: 'no' });
      settleRecord('cancelled', 'gateway');
      return 'cancelled';
    }

    if (first.kind === 'human-error') {
      // 普通内部异常（design §12.5：登记／处理拒绝、非真实关闭）：先按被替代标记中止在飞
      // 审查——不中止会让任务体正常完结并经 scheduler.record 计数，违反「人工通道内部异常
      // 造成的被替代审查不计」（design §5.3）与 4.2「结算后停止无用审查」；随后按插件故障
      // 拒绝：结算与审计保留原始异常描述，通知按 ui.inject 开关携真实错误（通道故障模板，
      // 与外层 catch 同款——内部异常不是安全判定），不计冷却。
      reviewAbort.abort(REVIEW_SUPERSEDED);
      const lang = agentLangOf(cfg);
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'error',
        inject: injectReject ? 'yes' : 'no',
        reason: `人工通道内部错误：${describeError(first.error)}`,
      });
      settleRecord('rejected', 'error', {
        reason: await reasonSummary(`人工通道内部错误：${describeError(first.error)}`),
        subject: located === undefined ? undefined : await subjectSummaryFor(located, cfg),
      });
      if (injectReject) {
        noticeAudit(
          'rejected',
          'error',
          await deliver(
            errorText(agentT(lang, 'gate.internalError').replaceAll('{error}', describeError(first.error)), lang),
            cfg,
          ),
          cfg,
        );
      }
      return 'rejected';
    }

    // first.kind === 'cancelled'：原始 signal 表达「工具调用被取消」。
    reviewAbort.abort(REVIEW_SUPERSEDED);
    rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no' });
    settleRecord('cancelled', 'signal');
    return 'cancelled';

    /**
     * 人工超时：清理待决条目（收尾 pending.clear）、拒绝、注入**超时**文案（点明可重试）。
     * 可得字段（design §8.4）：`subject` 与其他结算同源（回查结果生成）；`reason` 取本次审查结论
     * 携带的理由——无 review 记录的故障转人工路径（冷却未执行、队列已满、排队超时）没有审查记录
     * 可承载理由，结算记录是该理由的唯一留痕，结论在场必须保存；审查未收束（人工时限在审查竞速
     * 期间到点，first 为 human-timeout）时明确缺失、不伪造；`queueMs` 结论携带时随结算保存。
     * @returns {Promise<'rejected'>} 结果。
     */
    async function settleTimeout() {
      reviewAbort.abort(REVIEW_SUPERSEDED);
      const verdict = first.kind === 'review' ? first.verdict : undefined;
      // 通知分选（design §4.4 人工超时复合通知）：按此前是否存在审查结论分选——无结论（首竞速人工时限
      // 先到、审查被中止，或装配/排队期间人工预算耗尽）维持普通人工超时模板；此前为 deny 用
      // 「安全拒绝后人工超时」复合模板（保留理由与风险授权读数，授权缺口段同一直接拒绝机械
      // 映射）；此前为 error 判定（审查超时、队列满、冷却未执行、空输出、内部错误等）用
      // 「审查未取得结论后人工超时」复合模板（保留原因、可重试口径），其中冷却未执行
      //（breaker-open）按需求 §4.3 选 breaker 专用变体——不建议冷却期直接重试；指定再核
      // 未通过（external-condition-unverified，design §4.5 允许出口终检否决）选专用变体
      // ——不冒称通道故障、不指引原样重试。未知 decision 值落 error 复合，不伪造结论方向。
      // 结算记录与审计（source=timeout、stage=human）不因分选改变。
      const lang = agentLangOf(cfg);
      const text = verdict === undefined
        ? timeoutText('human', cfg.human.timeoutMs, lang)
        : verdict.decision === 'deny'
          ? humanTimeoutAfterDenyText(verdict, cfg.human.timeoutMs, lang, authInsufficiencyOf(verdict, verdict?.evidence, cfg))
          : humanTimeoutAfterErrorText(verdict.reason, cfg.human.timeoutMs, lang, breakerOpenOf(verdict), externalUnverifiedOf(verdict));
      const reason = verdict !== undefined && typeof verdict.reason === 'string' ? await reasonSummary(verdict.reason) : undefined;
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'timeout',
        inject: injectReject ? 'yes' : 'no',
        ...(reason !== undefined ? { reason } : {}),
      });
      // 人工时限到点：stage=human；handoffAt 未定义＝预算在审查期间耗尽、未及交人工（humanWaitMs 缺失）。
      settleRecord('rejected', 'timeout', {
        stage: 'human',
        subject: await subjectSummaryFor(located, cfg),
        ...(reason !== undefined ? { reason } : {}),
        ...(verdict?.queueMs !== undefined ? { queueMs: verdict.queueMs } : {}),
      });
      if (injectReject) noticeAudit('rejected', 'timeout', await deliver(text, cfg), cfg);
      return 'rejected';
    }

    /**
     * 出队回调发现剩余非正（design §5.1 装配耗尽）的立即结算：与进入竞速前的零值／装配
     * 耗尽同形状——rejected/timeout、环节记装配、通知按装配超时模板、不开始尝试（中止
     * 信号已在 `armReviewBudget` 发出，任务体在发起模型调用前返回）。计数差别：这里审查
     * 任务已在跑，计数经任务结果照旧（design §5.3，scheduler.record 在任务体内结算），
     * gate 侧不重复 `countTimeout` 防双计。
     * @returns {'rejected'} 结果。
     */
    async function settleAssemblyExhausted() {
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'timeout',
        inject: injectReject ? 'yes' : 'no',
      });
      settleRecord('rejected', 'timeout', {
        stage: 'assembly',
        reason: await reasonSummary('审查时限被装配耗尽，立即超时（不开始尝试）'),
        subject: await subjectSummaryFor(located, cfg),
      });
      if (injectReject) {
        noticeAudit('rejected', 'timeout', await deliver(timeoutText('assembly', cfg.reviewer.timeoutMs, agentLangOf(cfg)), cfg), cfg);
      }
      return 'rejected';
    }

    /**
     * 计时/中止回调抛错的结算（design §4.2）：按本义结算——timer 侧按超时语义拒绝
     * （label 决定环节，缺省 review），abort 侧按取消语义；decide 行 source=error、
     * reason 点明「计时回调抛错／中止回调抛错」。gate 仍是唯一 decide 行写入者。
     * 计数口径（design §5.3）：审查环节的计时回调抛错与其他审查超时同权——在飞审查流按超时标记中止，
     * reviewer 走既有 error 判定、经唯一计数点计数；人工时限环节与中止侧维持被替代标记，不计。
     * label 闭集契约：armTimer 的调用点只用 'review'、'human' 与 'assembly' 三个 label（装配竞速的
     * 'assembly' 结果——timer 侧与 abort 侧——在装配分支就地结算、不进入本函数；排队段预算计时器
     * 同用 'assembly'，其正常到点走 queue-budget-exhausted 分支，仅回调抛错进入本函数、按装配环节
     * 超时结算并计数）；新增计时器必须显式归类——缺省或未知 label 一律按审查环节（review）结算并计数，不落入取消或人工语义。
     * 交人工阶段形态（design §8.4）：`handoff` 为真时补 `subject` 与结论在场的 `queueMs`；
     * `reason` 是抛错自身的故障描述（该次结算的直接原因），不替换为审查结论的理由。
     * @param {{side: 'timer' | 'abort', label?: string, error: unknown}} race - 竞速结果。
     * @param {boolean} [handoff=false] - 是否交人工阶段的抛错（经 `settleHuman` 进入）。
     * @returns {Promise<'rejected' | 'cancelled'>} 结果。
     */
    async function settleCallbackError(race, handoff = false) {
      const handoffFields = handoff
        ? {
            subject: await subjectSummaryFor(located, cfg),
            ...(first.kind === 'review' && first.verdict?.queueMs !== undefined
              ? { queueMs: first.verdict.queueMs }
              : {}),
          }
        : {};
      reviewAbort.abort(
        race.side === 'timer' && race.label !== 'human'
          ? new Error(REVIEW_TIMEOUT_ABORT_MESSAGE)
          : REVIEW_SUPERSEDED,
      );
      if (race.side === 'abort') {
        rt.audit({
          id,
          phase: 'decide',
          decision: 'cancelled',
          source: 'error',
          inject: 'no',
          reason: `中止回调抛错（${race.label ?? 'request'}）：${describeError(race.error)}`,
        });
        // 中止侧回调抛错无法辨认环节：stage 省略（design §8.4）。
        settleRecord('cancelled', 'error', {
          reason: await reasonSummary(`中止回调抛错（${race.label ?? 'request'}）：${describeError(race.error)}`),
          ...handoffFields,
        });
        return 'cancelled';
      }
      // 排队段预算计时器（label=assembly）的回调抛错：任务未开始、无任务体计数可走——与
      // 装配竞速抛错同路在此补一次计数（宁多计不漏计，design §5.3）。
      if (race.side === 'timer' && race.label === 'assembly') {
        try { rt.countTimeout?.(); } catch { /* 计数通道故障不改变结算 */ }
      }
      const stage = race.label === 'human' ? 'human' : race.label === 'assembly' ? 'assembly' : 'review';
      const ms = stage === 'human' ? cfg.human.timeoutMs : cfg.reviewer.timeoutMs;
      // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
      rt.audit({
        id,
        phase: 'decide',
        decision: 'rejected',
        source: 'error',
        inject: injectReject ? 'yes' : 'no',
        reason: `计时回调抛错（${race.label ?? 'review'}）：${describeError(race.error)}`,
      });
      settleRecord('rejected', 'error', {
        stage,
        reason: await reasonSummary(`计时回调抛错（${race.label ?? 'review'}）：${describeError(race.error)}`),
        ...handoffFields,
      });
      if (injectReject) {
        noticeAudit('rejected', 'error', await deliver(timeoutText(stage, ms, agentLangOf(cfg)), cfg), cfg);
      }
      return 'rejected';
    }

    /**
     * 交人工阶段的结算（design §8.4）：各分支按同一规则保存可取得的字段——`subject` 由回查
     * 结果生成、可取得时必带；`reason` 取导致交人工的审查结论（`first.verdict`）所携带的
     * 理由（无审查记录的故障转人工路径里，结算记录是该理由的唯一留痕），`queueMs` 随该结论
     * 在场时保存，缺失时明确缺失、不伪造；回调节点抛错的 `reason` 是抛错自身的故障描述，不在此覆盖。
     * @param {{kind: string, outcome?: string}} race - 竞速结果。
     * @returns {Promise<string>} 闭集结果。
     */
    async function settleHuman(race) {
      const verdict = first.kind === 'review' ? first.verdict : undefined;
      const reason = await reasonSummary(verdict?.reason);
      const handoffSummary = {
        subject: await subjectSummaryFor(located, cfg),
        ...(reason !== undefined ? { reason } : {}),
        ...(verdict?.queueMs !== undefined ? { queueMs: verdict.queueMs } : {}),
        // 降级交人工的指定再核与降级词汇随摘要透出（design §4.5 步骤 4／§8.2）：「模型
        // allow→结算再核失败→终检降级→人工批准」的复盘面在结算行自含——再核结果按合同
        // 形状（settlementChecks 同形拷贝消费同一字段），降级词汇含终检记的
        // external-condition-unverified（§8.2）；无降级的普通转人工不带这两个字段。
        ...(verdict?.designatedRecheck !== undefined ? { designatedRecheck: verdict.designatedRecheck } : {}),
        ...(typeof verdict?.fields?.degraded === 'string' && verdict.fields.degraded !== 'none'
          ? { degraded: verdict.fields.degraded }
          : {}),
      };
      if (race.kind === 'human') {
        rt.audit({ id, phase: 'decide', decision: race.outcome, source: 'human', inject: 'no', ...(reason !== undefined ? { reason } : {}) });
        settleRecord(race.outcome, 'human', handoffSummary);
        return race.outcome;
      }
      if (race.kind === 'human-timeout') return await settleTimeout();
      if (race.kind === 'callback-error') return await settleCallbackError(race, true);
      if (race.kind === 'human-closed') {
        // 交人工阶段的真实关闭（design §12.5）：与竞速期间同形——cancelled/gateway、不注入。
        rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'gateway', inject: 'no', ...(reason !== undefined ? { reason } : {}) });
        settleRecord('cancelled', 'gateway', handoffSummary);
        return 'cancelled';
      }
      if (race.kind === 'human-error') {
        // 交人工阶段的普通内部异常（design §12.5）：与竞速期间同口径——rejected/error、
        // 保留原始原因、通知按 ui.inject 开关携真实错误；审查此时已收束（交人工前置为
        // review 已返回），中止无对象，其任务体终态按既有口径计数，人工通道异常不另计。
        // 结算 reason＝故障自身描述（末位覆盖交人工摘要里的审查理由，design §8.4「回调
        // 异常的 reason 是异常本身」）；subject/queueMs 等其余摘要字段保留，交人工前的
        // 审查理由由审查记录留存（reviewer 落盘路径），不在结算 reason 重复。
        const lang = agentLangOf(cfg);
        // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递。
        rt.audit({
          id,
          phase: 'decide',
          decision: 'rejected',
          source: 'error',
          inject: injectReject ? 'yes' : 'no',
          reason: `人工通道内部错误：${describeError(race.error)}`,
        });
        settleRecord('rejected', 'error', {
          ...handoffSummary,
          reason: await reasonSummary(`人工通道内部错误：${describeError(race.error)}`),
        });
        if (injectReject) {
          noticeAudit(
            'rejected',
            'error',
            await deliver(
              errorText(agentT(lang, 'gate.internalError').replaceAll('{error}', describeError(race.error)), lang),
              cfg,
            ),
            cfg,
          );
        }
        return 'rejected';
      }
      rt.audit({ id, phase: 'decide', decision: 'cancelled', source: 'signal', inject: 'no', ...(reason !== undefined ? { reason } : {}) });
      settleRecord('cancelled', 'signal', handoffSummary);
      return 'cancelled';
    }
  } catch (error) {
    // 跳过透传的异常不属于本插件（见 ApprovalPassthroughError 声明）：以受控封套携带原值上抛，
    // 不改动原错误对象；index.js 拆封还原。不结算、不注入、不留 error 审计。
    if (passthroughSkip) throw new ApprovalPassthroughError(error);
    // I2/I8：绝不外抛；错误路径一律 fail-closed——拒绝 + 按 `ui.inject` 注入，不交人工。
    // 注入文本走语言档；内部异常是通道故障不是安全判定：`gate.internalError` 键拼进
    // 通道故障模板的 {reason} 位，不另包拒绝模板。审计行 reason 的措辞是排除项，保持中文不动。
    // 生效配置读取一律防抛（design §4.1）：读取抛错按未取得配置处理，语言回落 `en`、注入上限回落 2048。
    const errorLang = agentLangOf(tryConfig(rt.cfg));
    const text = errorText(agentT(errorLang, 'gate.internalError').replaceAll('{error}', describeError(error)), errorLang);
    // 结算先行（design §4.4 记录次序）：审计与结算不依赖投递结果，通知在结算后投递、
    // 成败以追加条目（phase=notice）记录。
    rt.audit({
      id,
      phase: 'error',
      decision: 'rejected',
      source: 'error',
      inject: injectReject ? 'yes' : 'no',
      // 只写 `reason`：审计字段表里没有 `why` 这一列，写它等于多一个不会被渲染的字段（design §8.1）。
      reason: `审查器内部错误：${describeError(error)}`,
    });
    // 应答者逃逸（主流程抛错、入口最外层捕获并按拒绝结算）：身份背景取得到就带（design §8.4「可取得时必带」）。
    settleRecord('rejected', 'error', {
      reason: await reasonSummary(`审查器内部错误：${describeError(error)}`),
    });
    if (injectReject) {
      // 逃逸注入的脱敏同样走收尾界（§3.5.1）：失败换固定占位、不跑可能故障的配置正则；
      // 注入不得外抛——try/catch 留痕（noticeAudit 的 degraded 标记）后继续 fail-closed。
      const escapeCfg = tryConfig(rt.cfg);
      const finished = await finalizeNotice(text, escapeCfg, 'escape');
      const failedRedaction = finished.failed === true;
      const clipped = clipInject(finished.text, escapeCfg?.ui?.injectMaxBytes ?? 2048);
      let failedInject = false;
      try {
        rt.inject(request?.agent, clipped.text);
      } catch {
        failedInject = true;
      }
      noticeAudit(
        'rejected',
        'error',
        {
          delivered: failedRedaction !== true && failedInject !== true,
          bytes: clipped.bytes,
          ...(failedRedaction === true ? { failed: 'redaction' } : failedInject === true ? { failed: 'inject' } : {}),
        },
        escapeCfg,
      );
    }
    return 'rejected';
  } finally {
    for (const timer of timers) timer.clear();
    for (const cancel of cancels) cancel.clear();
    // 释放人工应答登记（design §12.5）：迟到应答自此落 no-pending、不改判；未登记时无副作用。
    try {
      rt.humanRelease?.(sessionId, id);
    } catch {
      // 释放失败只影响迟到应答的拒绝路径，不影响已完成的结算。
    }
    // 结算即从卡片状态表移除：下次读取不再渲染本审批的条目；轮询随会话清理收尾，
    // 撤回＝条目清理（design §7.4/§12.5），命令与按钮由客户端卡片随条目消失卸载。
    rt.pending?.clear?.(sessionId, callId);
    // 请求级收尾通知（design §5.1.1）：人工等待与结算记录全部落定后标记请求终态点（settle）
    // ——占位 token、request 登记与清理在「请求终态＋任务退出」双点到齐后由租约恰一次执行
    //（任务退出点在审查任务体收尾，index.js 的 workExited），先返回审批结果而任务未退出、
    // 或任务退出而人工等待仍在收尾，都不提早释放；通知通道故障不影响已完成的结算。
    try {
      requestLeaseNotify();
    } catch {
      // 收尾由租约自身的幂等与停止路径承接。
    }
    // 装配前置运行时的最终收尾（design §3.6 账本创建时机 / §5.1.1 双点收尾）：租约与共享账本
    // 在装配段创建——装配竞速未进入审查（超时/取消/异常/透传后不重建）时 requestLeaseNotify
    // 是空通知、没有任务体会调 workExited，finish 是租约唯一收尾入口。收尾登记已到达
    // （settleRegistered——任务体建立、workExited 会来）的形态不在此强制 finish：任务体的
    // workExited 与上面的 settle 通知双点汇合后才释放占位与清理——提前结算后模型流未退净
    // 前不释放，此处 finish 只作未进入审查（含 review 同步前置段抛错、注册未到达）形态的
    // 承接（租约已收尾时幂等，零副作用）。gateFinalized 先置位：此后迟到 resolve 的装配体
    // 在 beginAssembly 处自行收尾迟到句柄。
    gateFinalized = true;
    if (reviewInvoked !== true || settleRegistered !== true) {
      try {
        assemblyHandle?.finish?.('gate-settled');
      } catch {
        // 收尾失败不改变已完成的结算。
      }
    }
  }
}
