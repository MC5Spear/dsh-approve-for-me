/**
 * dsh-approve-for-me — 并发、排队与冷却。
 *
 * 三窗许可（design §12.4）：请求只有在全局窗、模型窗、会话窗同时有空位时才取得执行许可；
 * 模型窗按本次实际解析出的审查模型路由应用，未列出的模型不设模型级限制。共享窗口
 * （全局并发、会话并发、模型并发、队列容量）在每次入队与许可判定时经配置读取器现读——
 * 设置页保存后的新值直接作用于其后的判定，放宽已排队请求立即放行、收紧不抢占在飞请求；
 * 随请求绑定的值（排队等待上限、失败包络、排队计时开关）在入队时武装、保持进入时取值。
 * 冷却阈值与计数口径见 design §5.3／requirements §4.4；冷却记忆由调度核心持有——同一实例内
 * 跨会话共享（design §12.3），`breakerState`／`clearBreaker` 供界面徽标与手动解除使用。
 * 每个到达的请求都是独立审查任务（design §5.1）：同一 `(sessionId, callId)` 重复到达各自
 * 执行完整审查，不共享执行中的任务、也不复用已完成的结果——审批语义里一次调用标识对应
 * 一次判断，复用会让第二次到达拿不到基于本次上下文的结论。
 *
 * 跨代结构（design §5.1.1）：`createSchedulerCore` 持有三窗计数、队列与冷却的唯一状态
 * （协调器存续、代次门面替换，不复制第二套调度器）；`adoptSchedulerFacade` 为每个配置代次
 * 开门面，门面关闭只挡新请求入口，在飞占位与排队项仍由核心按原计时结算。冷却阈值经
 * `setThresholds` 由当前配置所有者发布：重建只换阈值，不创建独立冷却、不隐式清零，已打开
 * 冷却的期限在打开时刻捕获、不受新配置改写。执行位以一次性占位 token 表示：释放恰减一次
 * 计数，重复释放被忽略；任务可 `retain` 推迟释放（审批结果先返回而模型流未退净时不提早
 * 放行三窗）。
 *
 * 跨代暂停恢复（design §5.1.2／§4.2b）：暂停请求的恢复票据登记在核心（`registerResume`，
 * 按审批＋挑战身份索引）——与协调域持有的暂停登记同一生命周期、跨门面存续，门面重建不丢弃。
 * 带在册票据的续体经**任一**代次门面（含已关闭的旧门面）重入都委派到当前核心：核心暂停期按
 * 暂停原因返回（续体据此有界重试），核心恢复后照常竞争执行位；票据在任务体取得执行位后
 * 经 `consumeResume` 恰消费一次，已消费票据不得在新代复用（不双执行）。无票据的旧门面
 * 新请求仍按门面关闭口径拒绝。
 * @module dsh-approve-for-me/scheduler
 */
import { randomUUID } from 'node:crypto';

import { parseConcurrencyModelRef } from './config.js';

/**
 * 冷却阈值归一（与 `normalizeConfig` 的 breaker 分节默认一致）。
 * @param {object} [breakerCfg] - breaker 分节。
 * @returns {{consecutiveLimit: number, windowSize: number, windowDenials: number, cooldownMs: number}} 阈值。
 */
function normalizeThresholds(breakerCfg = {}) {
  return {
    consecutiveLimit: Number.isFinite(breakerCfg.consecutiveDenials) ? breakerCfg.consecutiveDenials : 3,
    windowSize: Number.isFinite(breakerCfg.windowSize) ? breakerCfg.windowSize : 50,
    windowDenials: Number.isFinite(breakerCfg.windowDenials) ? breakerCfg.windowDenials : 10,
    cooldownMs: Number.isFinite(breakerCfg.cooldownMs) ? breakerCfg.cooldownMs : 600000,
  };
}

/**
 * 已知非通道否决分类（风险规则矛盾否决×连续故障冷却，闭集）：只有这些稳定分类才把 error 映射为中性。
 * 任意非空字符串不得左右调度计数（复审要求：来源与语义都要可核）。
 * - `risk-policy-contradiction`：模型报告自相矛盾，审查完成并否决（风险规则矛盾否决）。
 * - `missing-evidence`（连续故障冷却，design §5.3「本请求未找到必要授权／材料超页／对象版本不可证」）：
 *   缺证形态的 `error` 不是该路由的通道故障——不增加该范围故障计数、不清零、不推成功
 *   窗口（缺事实另有记录）；分类产出方（gate 结算把缺证 stopCause 归类为该稳定码）接线
 *   前，本成员是预留的封闭扩展点，不影响既有计数行为。
 * - `assembly-exhausted`（连续故障冷却·返修）：许可交接先到但总时限已过——审查从未开始、零
 *   模型派发（design §5.3「未取得执行位／未开始的到点不增加也不清零模型故障」的同族
 *   延伸：交接取得执行位但预算耗尽，同样没有消耗路由资源）。index 任务体据此以中性
 *   终态短路（gate 的 armReviewBudget 置 assemblyExhaustedRef）；前台照旧按装配环节
 *   超时结算（rejected/timeout/stage=assembly），本分类只作用于调度计数。
 */
const NON_CHANNEL_VETOES = new Set(['risk-policy-contradiction', 'missing-evidence', 'assembly-exhausted']);

/**
 * 把审查结论映射为调度计数结论（风险规则矛盾否决×连续故障冷却）：带**已知**非通道分类的 `error` 否决
 * 不是通道故障——模型报告自相矛盾（`risk-policy-contradiction`）等形态下审查确实完成并
 * 作出了否决，缺证形态（`missing-evidence`）则是「本请求未取得必要事实」而非路由失效
 * （design §5.3：不据此推定路由持续失效）。两者都按**中性**（`neutral`）落账，不增加故障
 * 计数、不清空连续故障、不向成功窗口推条目（`record` 见 `neutral` 直接返回）。其余结论
 * 原样返回（普通 `error` 仍按通道故障计数，`allow`／`deny` 语义不变）。分类由判定携带
 * （如 `nonChannelVeto: 'risk-policy-contradiction'`），记录与审计仍保留 `decision=error`
 * 与专用通知语义，本映射只作用于调度计数。
 * @param {'allow' | 'deny' | 'error' | string} decision - 审查结论。
 * @param {unknown} [nonChannelVeto] - 非通道否决稳定分类；只认闭集成员。
 * @returns {string} 供 `record` 使用的结论；已知非通道否决返回 `'neutral'`。
 */
export function recordDecisionOf(decision, nonChannelVeto) {
  if (decision === 'error' && NON_CHANNEL_VETOES.has(nonChannelVeto)) return 'neutral';
  return decision;
}

/**
 * 进程内调度核心代次来源（core epoch）：每新建一个核心取一个新代次。取「当前毫秒」与
 * 「上一代次＋1」的较大者——同一毫秒连续新建也严格递增，进程重启后按时钟前进继续单调，
 * 旧页面残留的旧代次不会与新进程的新核心撞号。冷却记忆属于创建它的核心：核心重建即新
 * 代次，快照回传本核心代次，解除请求按所依据的代次核对——旧代次不能作用于新核心。
 * @type {number}
 */
let lastCoreEpoch = 0;

/**
 * 进程实例令牌（design §12.3「打开标识」的非复用成分）：每个宿主进程随机生成一次。核心代次
 * 数字在单进程内单调，但两个独立进程（或两份独立实例）可能在同一毫秒创建核心而得到同一
 * 数字——只靠数字不能证明「同一实例」。随机令牌与核心代次、协调域 id 一起组成可跨进程区分
 * 的冷却身份，旧实例页面持有的号不会因数字巧合命中新实例。
 */
const processInstance = randomUUID();

/**
 * 取下一个调度核心代次（单调递增）。
 * @returns {number} 核心代次。
 */
function nextCoreEpoch() {
  lastCoreEpoch = Math.max(lastCoreEpoch + 1, Date.now());
  return lastCoreEpoch;
}

/**
 * 创建调度核心：三窗计数、队列与冷却的唯一状态机（design §5.1.1「协调器存续」）。
 * 核心不持有配置代次身份——读取器与阈值由当前所有者经 `setReader`／`setThresholds` 发布，
 * 旧代读取器在新代发布后自然失效；`pause`／`stopAndRejectQueue` 供协调器在重建／停止时
 * 停发新许可。独立使用（`createScheduler`）时核心行为与单实例调度器完全一致。
 * @param {{now?: () => number}} [options] - 时钟注入点。
 * @returns {object} 调度核心；`run`／`record`／`state`／`breakerState`／`clearBreaker`／
 *   `reevaluate` 与调度器门面同名同义，另有 `setReader`／`setThresholds`／`pause`／
 *   `setPause`／`resume`／`stopAndRejectQueue` 与只读的 `paused`／`stopped`。
 */
export function createSchedulerCore(options = {}) {
  const now = options.now ?? (() => Date.now());
  /** 本核心代次（core epoch）：核心创建时生成、只读；冷却归属与解除核对都以它为准。 */
  const coreEpoch = nextCoreEpoch();
  /**
   * 本核心的冷却身份 epoch（design §12.3「打开标识」）：进程实例随机令牌＋核心代次。协调域
   * id 由装配方（`lib/index.js`）并列提供，两者共同证明「哪个实例的哪个域、哪个核心」——只靠
   * 数字核心代次无法跨独立实例区分（两个进程可能在同一毫秒建核心），只靠域序号也无法跨进程
   * 区分（都从 domain-1 开始）。普通配置重建沿用同一核心，epoch 不变；核重建即变。
   * @returns {string} 非空身份 epoch。
   */
  const breakerEpoch = () => `${processInstance}:${coreEpoch}`;
  let readConcurrency = () => ({});
  let thresholds = normalizeThresholds();
  /** undefined＝发放开放；字符串＝暂停原因（协调器收尾：重建等待、交接未确认、前任未退）。 */
  let paused;
  /** 真实停止（停用／卸载／宿主退出）：新发放永久关闭，等待项按停止故障拒绝。 */
  let stopped = false;

  let inFlight = 0;
  /** 正在执行审查的会话 id → 在飞数（会话窗；perSession 大于 1 时同会话可有多路）。 */
  const sessionInFlight = new Map();
  /** 完整路由 → 在飞数（模型窗）：一切非空 modelKey 的占位都计数入表——未配置上限的路由
   *  只是免于模型级限流，计数照入（热加上限后立即按既有在飞限流；诊断 `models` 如实可见）。 */
  const modelInFlight = new Map();
  const queue = [];
  /**
   * 恢复票据登记（design §5.1.2／§4.2b，跨门面共享的核心注册表）：身份键（审批＋挑战）→
   * `{resumeToken, consumed}`。票据由请求侧在暂停出场后登记，续体重入时凭令牌核验；任务体
   * 取得执行位后经 `consumeResume` 恰消费一次——已消费条目保留到请求结算或同身份再登记，
   * 使旧代已消费票据不能在新代复用。随核心存续（协调域持有），进程重启随内存清空。
   * @type {Map<string, {resumeToken: string, consumed: boolean}>}
   */
  const resumes = new Map();
  /** 恢复票据单调令牌序（新令牌防旧释放回调误还、防迟到重入命中新票）。 */
  let resumeSeq = 0;
  /** 恢复票据身份键（审批＋挑战）；任一缺失返回 undefined（不登记）。 */
  const resumeKeyOf = (identity) => {
    const approvalId = typeof identity?.approvalId === 'string' ? identity.approvalId : '';
    const challengeId = typeof identity?.challengeId === 'string' ? identity.challengeId : '';
    if (approvalId.length === 0 || challengeId.length === 0) return undefined;
    return `${approvalId}\u0000${challengeId}`;
  };
  /**
   * 冷却按故障范围分桶（requirements §4.4／连续故障冷却）：单一路由的输出或用量失配不得暂停
   * 健康路由——有路由的审查故障只计数该路由；解析层无路由的共同依赖故障落全局桶
   * （`__global__`）。每个桶独立三态（连续／窗口／打开时刻）；`openedCooldownMs` 为打开
   * 本次冷却时捕获的时长（design §5.3）：新阈值不改本次期限。`generation` 是打开代次：
   * 每次由关闭转入打开时加一，作为「本次打开的标识」（design §12.3）供解除请求核对——
   * 同一个桶的冷却结束并重新打开后，旧请求携带的代次不再匹配，不能清掉新一代冷却。
   */
  const GLOBAL_BREAKER = '__global__';
  /** @type {Map<string, {consecutive: number, window: boolean[], openedAt: number | undefined, openedCooldownMs: number | undefined, generation: number}>} */
  const breakers = new Map();
  const breakerOf = (scope) => {
    let bucket = breakers.get(scope);
    if (bucket === undefined) {
      bucket = { consecutive: 0, window: [], openedAt: undefined, openedCooldownMs: undefined, generation: 0 };
      breakers.set(scope, bucket);
    }
    return bucket;
  };

  /**
   * 现读并发分节并补齐缺省（design §12.4 默认值＝现行行为）：读取器抛错或返回缺项时按默认值
   * 继续，不让调度因配置读取失败整体停摆；缺项语义与 `normalizeConfig` 的分节默认一致。
   * @returns {{max: number, perSession: number, models: Map<string, number>, queueMax: number, queueTimeoutMs: number}}
   *   就绪的当前并发规则；`models` 为「完整路由 → 上限」映射。
   */
  function concurrencyAt() {
    let section;
    try {
      section = readConcurrency() ?? {};
    } catch {
      section = {};
    }
    const models = new Map();
    if (Array.isArray(section.models)) {
      for (const row of section.models) {
        const ref = parseConcurrencyModelRef(row?.model);
        if (ref !== undefined && Number.isSafeInteger(row.max) && row.max >= 0) {
          models.set(`${ref.provider}/${ref.model}`, row.max);
        }
      }
    }
    return {
      max: Number.isFinite(section.max) ? section.max : 2,
      perSession: Number.isFinite(section.perSession) ? section.perSession : 1,
      models,
      queueMax: Number.isFinite(section.queueMax) ? section.queueMax : 8,
      queueTimeoutMs: Number.isFinite(section.queueTimeoutMs) ? section.queueTimeoutMs : 30000,
    };
  }

  /**
   * 桶的惰性到期结算——状态读与结论写入共用的**唯一**到期判定（design §12.3「自然到期在
   * 读点结算」）。打开中的桶自打开时刻起经过本次期限即已结束：关闭桶并清空连续与窗口
   * 计数，代次保留（下一次由关闭转入打开才是新一代）。期限取打开时刻捕获的
   * `openedCooldownMs`——阈值重发布不延长也不缩短已打开的本次冷却。到期边界只有一个
   * （本函数）：已打开满期限即到期，恰等于期限的那一毫秒算到期；未满期限的记录不删。
   *
   * 为什么写入点也要结算（盲审缺陷）：此前只有读点（`scopeOpen`／`breakerState`／
   * `clearBreaker`）结算，到期后若没有任何状态读就先到达一次真实失败，它会被累加进
   * **已过期桶**的陈旧计数——阈值看似早已达到，但 `openedAt` 仍在、不开新一代冷却；
   * 随后第一次状态读按到期把整桶清空，这次真实失败被一并抹掉。到期后的任何结论都
   * 必须先关闭过期桶再落账，新旧两次冷却的计数不混算；全部读点（`breakerOpen`／`record`／
   * `state`／`breakerState`／`clearBreaker`）都先经本函数结算，过期记录不会在任何判定里
   * 被当成仍打开。
   * @param {{openedAt: number | undefined, openedCooldownMs: number | undefined,
   *   consecutive: number, window: boolean[]}} bucket - 故障范围桶。
   * @param {number} [at] - 判定时刻；缺省现读时钟。同一交接处的多项复核传入同一时刻。
   * @returns {boolean} 结算后该桶是否仍打开。
   */
  function settleBucket(bucket, at) {
    if (bucket.openedAt === undefined) return false;
    const period = bucket.openedCooldownMs ?? thresholds.cooldownMs;
    if ((at ?? now()) - bucket.openedAt >= period) {
      bucket.openedAt = undefined;
      bucket.openedCooldownMs = undefined;
      bucket.consecutive = 0;
      bucket.window = [];
      return false;
    }
    return true;
  }

  /**
   * 单桶冷却是否打开；冷却期结束后自动关闭并清空计数（惰性到期：读点结算，design §12.3）。
   * 到期判定只在 `settleBucket` 一处，读写两路共用。
   * @param {string} scope - 故障范围桶键（完整路由或 `__global__`）。
   * @param {number} [at] - 判定时刻；缺省现读时钟。同一交接处的多项复核传入同一时刻。
   * @returns {boolean} 是否处于打开状态。
   */
  function scopeOpen(scope, at) {
    const bucket = breakers.get(scope);
    return bucket === undefined ? false : settleBucket(bucket, at);
  }

  /**
   * 本范围冷却判定（requirements §4.4／连续故障冷却）：请求命中的桶（完整路由）或全局桶任一
   * 打开即拦截；共同依赖（全局桶）只由无路由层的故障打开——健康路由不被他路故障暂停。
   * @param {string | undefined} modelKey - 本次请求的完整路由；缺省＝只查全局桶。
   * @param {number} [at] - 判定时刻；缺省现读时钟。
   * @returns {boolean} 是否处于打开状态。
   */
  function breakerOpen(modelKey, at) {
    if (scopeOpen(GLOBAL_BREAKER, at)) return true;
    if (modelKey !== undefined && modelKey !== GLOBAL_BREAKER && scopeOpen(modelKey, at)) return true;
    return false;
  }

  /**
   * 记录一次审查结论，用于冷却判定（requirements §4.4／连续故障冷却修订语义）：
   * - **正常的安全拒绝不是故障**——`deny` 是模型正确产出的结论，不计数、不开冷却；
   *   与 `allow` 同为「该范围正常完成的审查」，结束对应范围的连续故障计数（窗口内以往
   *   故障仍按窗口自然移出，不倒清）。
   * - **非通道否决是中性结论**（风险规则矛盾否决×连续故障冷却）：模型报告自相矛盾等带稳定非通道分类的
   *   `error` 否决由 `recordDecisionOf` 映射为 `neutral`——不增加故障计数、不清空连续故障、
   *   不向成功窗口推条目；既不把已完成审查的否决当通道故障累计，也不冒充正常完成重置计数。
   * - `error` 是通道故障，按故障范围计数：有路由的审查故障计入该路由桶，连续或窗口达
   *   阈值只打开该路由的冷却；解析层无路由（`scopeKey` 缺省——共同依赖确实不可用）落
   *   全局桶，只有这类故障扩大到全局。
   *
   * **调用方契约（design §5.3「范围不明报告未知，不从没有路由键自动推为全局」）**：
   * `scopeKey` 缺省只在调用方**已证实**共同依赖故障时使用；路由尚未解析、范围无法确定的
   * 故障（如装配段计时回调抛错）不得以缺省键调用本入口——那会把范围不明的内部故障记成
   * 全局冷却、暂停健康路由（连续故障冷却）。gate 侧按 `reviewScopeOf` 的可证路由键决定是否计数。
   * 调度失败（`queue-overflow`／`queue-timeout`／`breaker-open`／`plugin-stopped`）不是审查结论，
   * 不经此入口、不计数。
   * 冷却自打开时刻固定计时（requirements §4.4）：已打开（`openedAt` 已定）后到达的任何结论——
   * 在飞审查的迟到结论、重复达到阈值——都不再改写起点；到期由 `settleBucket` 的惰性检查恢复
   * 并清空计数，手动解除走 `clearBreaker`，恢复后新发生的失败仍按阈值重新判断。
   * 本入口也是到期读点（design §5.3「到期清该范围记忆，之后的新故障才可再入」）：先结算
   * 本范围的自然到期再落账——到期后尚未经其他读点关闭的记录不当活跃，到达的结论按清空后
   * 的记忆计（新故障从 1 起数、可按阈值重新打开）；未到期的记录不因此被删。写入点与状态读
   * 共用 `settleBucket` 同一到期判定（盲审缺陷）：否则到期后未经任何状态读就到达的真实失败
   * 会被陈旧计数承接——阈值看似已达、却因 `openedAt` 仍在不开新一代，再被第一次状态读整桶
   * 清空而丢失。
   * @param {'allow' | 'deny' | 'error' | 'neutral'} decision - 审查结论。
   * @param {string} [scopeKey] - 故障范围（完整路由）；缺省＝全局桶（共同依赖故障）。
   * @returns {void}
   */
  function record(decision, scopeKey) {
    // 中性结论（非通道否决）：不计数、不清空、不进窗口——既非通道故障也非正常完成。
    if (decision === 'neutral') return;
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'error') return;
    const scope = typeof scopeKey === 'string' && scopeKey.length > 0 ? scopeKey : GLOBAL_BREAKER;
    // 写入前先按与状态读同一判定结算本桶到期（见 settleBucket）。
    scopeOpen(scope);
    const bucket = breakerOf(scope);
    if (decision !== 'error') {
      // allow 与 deny 都是该范围正常完成的审查：结束连续计数（正常安全拒绝同样是完成）；
      // 完成同时进入窗口（requirements §4.4「窗口内以往的故障仍按窗口自然移出」）——窗口按
      // 最近 windowSize 次完成滑动的审查计，完成率恢复后旧故障随窗口前移移出，零散旧故障
      // 不再无限滞留累计到冷却（连续故障冷却：不把正常审批挡在间歇故障的陈旧计数上）。
      bucket.consecutive = 0;
      bucket.window.push(false);
      if (bucket.window.length > thresholds.windowSize) bucket.window.shift();
      return;
    }
    bucket.consecutive += 1;
    bucket.window.push(true);
    if (bucket.window.length > thresholds.windowSize) bucket.window.shift();
    const failuresInWindow = bucket.window.filter(Boolean).length;
    if (bucket.consecutive >= thresholds.consecutiveLimit || failuresInWindow >= thresholds.windowDenials) {
      if (bucket.openedAt === undefined) {
        bucket.openedAt = now();
        bucket.openedCooldownMs = thresholds.cooldownMs;
        // 打开代次：新一次冷却从这一代开始；自然到期或手动解除只关闭桶，不清代次。
        bucket.generation += 1;
      }
    }
  }

  /** 会话窗当前在飞数。 */
  const sessionCount = (sessionId) => sessionInFlight.get(sessionId) ?? 0;

  /** 模型窗当前在飞数：任意非空路由按表内实际计数返回，无在飞条目为 0——计数入表与
   *  是否设上限分离，未列上限的路由同口径计数、仅不参与限流判定。 */
  const modelCount = (modelKey) => modelInFlight.get(modelKey) ?? 0;

  /**
   * 三窗是否同时有空位（design §12.4）：全局、会话、模型。未列入映射的路由无模型级限制，
   * 恒视为有空位。
   * @param {object} cfg - 就绪的当前并发规则。
   * @param {string} sessionId - 会话 id。
   * @param {string | undefined} modelKey - 完整路由；无键（unavailable 等无路由层）只经全局与会话窗。
   * @returns {boolean} 三窗均有空位为真。
   */
  function windowsFree(cfg, sessionId, modelKey) {
    if (inFlight >= cfg.max) return false;
    if (sessionCount(sessionId) >= cfg.perSession) return false;
    if (modelKey !== undefined) {
      const limit = cfg.models.get(modelKey);
      if (limit !== undefined && modelCount(modelKey) >= limit) return false;
    }
    return true;
  }

  /**
   * 占用三窗执行位，返回一次性占位 token（design §5.1.1）：token 的 `release` 恰减一次计数，
   * 重复释放被忽略；任务可先 `retain` 再在模型流真正退净后释放——审批结果先返回不提早放行三窗。
   * @param {string} sessionId - 会话 id。
   * @param {string | undefined} modelKey - 完整路由。
   * @returns {{sessionId: string, modelKey: string | undefined, released: boolean, retained: boolean,
   *   retain: () => void, release: () => boolean}} 占位 token。
   */
  function occupy(sessionId, modelKey) {
    inFlight += 1;
    sessionInFlight.set(sessionId, sessionCount(sessionId) + 1);
    if (modelKey !== undefined) modelInFlight.set(modelKey, modelCount(modelKey) + 1);
    let released = false;
    let retained = false;
    const token = {
      sessionId,
      modelKey,
      get released() {
        return released;
      },
      get retained() {
        return retained;
      },
      retain() {
        retained = true;
      },
      release() {
        if (released) return false;
        released = true;
        release(sessionId, modelKey);
        return true;
      },
    };
    return token;
  }

  /** 释放三窗执行位并唤醒等待者。 */
  function release(sessionId, modelKey) {
    inFlight -= 1;
    const sessions = sessionCount(sessionId) - 1;
    if (sessions > 0) sessionInFlight.set(sessionId, sessions);
    else sessionInFlight.delete(sessionId);
    if (modelKey !== undefined) {
      const models = modelCount(modelKey) - 1;
      if (models > 0) modelInFlight.set(modelKey, models);
      else modelInFlight.delete(modelKey);
    }
    drain();
  }

  /** 普通等待项数：暂停续体在原暂停登记内等位、不占第二份等待容量（design §5.1.2），
   * queueMax 只约束本计数——续体在队不挤占普通名额，普通请求的溢出判定照旧。 */
  const ordinaryQueued = () => queue.reduce((count, entry) => (entry.continuation === true ? count : count + 1), 0);

  /**
   * 尝试获得执行许可；拿不到就入队等待。协调器收尾期间（`paused`／`stopped`）直接按收尾原因
   * 拒绝，不入队、不占位——排队位与计时只属于暂停前已入场的请求（design §5.1.1）。
   * @param {string} sessionId - 会话 id（会话窗键）。
   * @param {string | undefined} modelKey - 审查模型完整路由（模型窗键；无键不限模型窗）。
   * @param {AbortSignal} [signal] - 审查中止信号：排队中被中止即移出队列、清等待计时器（design §5.1）。
   * @param {{noQueueDeadline?: boolean}} [runOptions] - 本请求的排队选项；`noQueueDeadline: true`
   *   标记暂停续体（design §5.1.2）。
   * @returns {Promise<{ok: true, token: object} | {ok: false, reason: string, timeoutMs?: number, queueMs?: number, aborted?: boolean, stopped?: boolean}>}
   *   许可结果；成功携带一次性占位 token，排队超时携带入队时武装的等待上限 `timeoutMs`
   *   （请求绑定值，design §12.4；零排队上限的同步拒绝同样携带武装值 0），交接处冷却拒绝
   *   携带 `queueMs`，排队中止携带 `aborted`。零排队上限在三窗无空位时同步按排队超时
   *   结算，不创建排队项（design §5.1 判定点在入队处）。续体不按 `queue-overflow` 拒绝。
   */
  function acquire(sessionId, modelKey, signal, runOptions) {
    if (stopped) return Promise.resolve({ ok: false, reason: 'plugin-stopped', stopped: true });
    if (paused !== undefined) return Promise.resolve({ ok: false, reason: paused });
    if (signal?.aborted === true) return Promise.resolve({ ok: false, reason: 'queue-aborted', aborted: true });
    const cfg = concurrencyAt();
    if (windowsFree(cfg, sessionId, modelKey)) {
      return Promise.resolve({ ok: true, token: occupy(sessionId, modelKey) });
    }
    // 暂停续体（design §5.1.2）先于普通容量判定：续体在原暂停登记内等位，进入统一 FIFO 按
    // 到达次序竞争三窗，不取得第二份等待容量——不计入 queueMax、不因 queueMax 为零或普通
    // 队列已满被拒（调用方不必轮询重试，后到请求不能插队）。不武装排队时限（「不重新使用
    // queueTimeoutMs」）：等待只受原审查截止（经 signal 中止）与唤醒约束，没有等待时长封顶。
    if (runOptions?.noQueueDeadline === true) {
      return new Promise((resolvePromise) => {
        const entry = { sessionId, modelKey, signal, resolve: resolvePromise, enteredAt: now(), timer: undefined, onAbort: undefined, queueTimeoutMs: Infinity, continuation: true };
        entry.onAbort = () => {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          resolvePromise({ ok: false, reason: 'queue-aborted', aborted: true });
          drain();
        };
        if (signal !== undefined && signal !== null) {
          try {
            signal.addEventListener('abort', entry.onAbort, { once: true });
          } catch { /* 信号对象不可监听时只保留正常唤醒结束路径。 */ }
        }
        queue.push(entry);
      });
    }
    if (ordinaryQueued() >= cfg.queueMax) return Promise.resolve({ ok: false, reason: 'queue-overflow' });
    // 零排队等待上限（design §5.1 判定点在入队处）：三窗无空位且等待上限为 0＝需要排队即
    // 到点——同步按排队超时结算，不创建排队项、不挂中止监听、不武装零毫秒计时器。等待者
    // 不存在，同轮释放因此不可能与零值等待竞争进模型（当前 setTimeout(0) 在下一宏任务才
    // 生效，入队后同轮的释放唤醒会先于计时器触发放行该请求，与零立即到点语义不符）。
    if (cfg.queueTimeoutMs <= 0) {
      return Promise.resolve({ ok: false, reason: 'queue-timeout', timeoutMs: cfg.queueTimeoutMs });
    }
    return new Promise((resolvePromise) => {
      const entry = { sessionId, modelKey, signal, resolve: resolvePromise, enteredAt: now(), timer: undefined, onAbort: undefined, queueTimeoutMs: cfg.queueTimeoutMs };
      // 排队中止：移出队列、清计时器、空位即时开放；监听器挂接异常不外泄（超时与正常唤醒仍在）。
      entry.onAbort = () => {
        clearTimeout(entry.timer);
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        resolvePromise({ ok: false, reason: 'queue-aborted', aborted: true });
        drain();
      };
      if (signal !== undefined && signal !== null) {
        try {
          signal.addEventListener('abort', entry.onAbort, { once: true });
        } catch { /* 信号对象不可监听时只保留超时与正常唤醒两条结束路径。 */ }
      }
      entry.timer = setTimeout(() => {
        detachAbort(entry);
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        // 取消与到界同拍时取消优先（design §5.1/§4.3 装配段同口径）：计时器触发时信号已
        // 中止——按排队中止结算，先到者不被到界改判。
        resolvePromise(entry.signal?.aborted === true
          ? { ok: false, reason: 'queue-aborted', aborted: true }
          : { ok: false, reason: 'queue-timeout', timeoutMs: entry.queueTimeoutMs });
      }, entry.queueTimeoutMs);
      queue.push(entry);
    });
  }

  /** 摘掉排队项的中止监听（正常结束路径：被唤醒或超时到点后不再响应中止）。 */
  function detachAbort(entry) {
    if (entry.onAbort === undefined || entry.signal === undefined || entry.signal === null) return;
    try {
      entry.signal.removeEventListener('abort', entry.onAbort);
    } catch { /* 摘除失败不改变已定的结束路径。 */ }
    entry.onAbort = undefined;
  }

  /**
   * FIFO 唤醒等待者：从队首起找首个三窗均有空位的等待者；会话窗或模型窗暂无空位的等待者被
   * 跳过、不拦住其后可运行者（沿用现行 findIndex 语义，design §12.4）。循环内每次许可判定都
   * 现读配置——一次唤醒放行多个等待者时，中途热改的并发值立即对后续判定生效。
   * 也是配置更新重判定的入口（design §12.4）：`reevaluate` 直接复用本函数——调用方在并发
   * 三窗容量实际变化时触发，等值更新不必；队列无符合条件等待者时无动作。不中止在飞、不改写
   * 请求绑定值（排队上限计时、失败包络、请求快照），每排队项许可兑现恰一次（幂等）。
   * 协调器收尾期间不发放（design §5.1.1）：重建暂停时旧代释放回调只能交还 token，不能由此
   * 启动排队项；等待项按自身计时与取消路径继续结算。
   */
  function drain() {
    if (stopped || paused !== undefined) return;
    while (queue.length > 0) {
      const cfg = concurrencyAt();
      const index = queue.findIndex((entry) => windowsFree(cfg, entry.sessionId, entry.modelKey));
      if (index < 0) return;
      const [entry] = queue.splice(index, 1);
      clearTimeout(entry.timer);
      detachAbort(entry);
      // 交接处的判定时刻：中止、截止与冷却三项复核读同一时刻，不各自现读时钟。
      const at = now();
      // 许可交接处复核：唤醒时信号已中止的等待者不占用执行位——按排队中止失败返回，
      // 空位继续让给后续等待者（消除释放与中止的竞速窗口，design §5.1）。
      if (entry.signal?.aborted === true) {
        entry.resolve({ ok: false, reason: 'queue-aborted', aborted: true });
        continue;
      }
      // 许可交接处截止复核（design §5.1）：等待者截止（入队时刻＋武装上限）已到而计时器
      // 尚未触发的窗口——按排队超时结算并跳过，空位让给后续等待者。顺序在信号中止之后、
      // 冷却复查之前（design §5.1「排队超时…先到就按该结果，不被冷却改判」）：计时器延迟
      // 时已到期的等待者不再被等待期间开启的冷却改判为 breaker-open。失败包络的 queueMs 由
      // run 侧按入口测量，此处不重复携带。续体无排队时限（Infinity），不经本项。
      if (Number.isFinite(entry.queueTimeoutMs) && entry.queueTimeoutMs > 0
        && entry.enteredAt + entry.queueTimeoutMs <= at) {
        entry.resolve({ ok: false, reason: 'queue-timeout', timeoutMs: entry.queueTimeoutMs });
        continue;
      }
      // 许可交接处冷却复查（design §5.1）：只对截止未到的等待者判定，读本核心在交接时刻的
      // 现行冷却状态（经 scopeOpen 结算自然到期——过期记录不算打开）——等待期间该请求路由
      // （或共同依赖）开启冷却时，尚未开始的排队审查不再启动；不占执行位、按 breaker-open
      // 失败返回并携带实际排队时长（入队前的冷却拒绝没有等待期、不携带，两种形状并存），
      // 空位让给后续等待者。范围判定按本等待项自己的路由（连续故障冷却）：他路冷却不放逐健康路由
      // 的等待项。
      if (breakerOpen(entry.modelKey, at)) {
        entry.resolve({ ok: false, reason: 'breaker-open', queueMs: Math.max(0, at - entry.enteredAt) });
        continue;
      }
      entry.resolve({ ok: true, token: occupy(entry.sessionId, entry.modelKey) });
    }
  }

  /**
   * 真实停止的队列收尾（design §5.1.1 第 6 行）：移除全部等待项并按停止原因拒绝；原取消已先到
   * 的项仍按中止口径返回（`queue-aborted`），不被停止改判。等待计时与中止监听一并清理。
   * @param {string} reason - 停止原因（信封 reason 固定为传入值）。
   * @returns {void}
   */
  function stopAndRejectQueue(reason) {
    stopped = true;
    paused = undefined;
    // 真实停止后无可恢复的发放：恢复票据一并清空（门面对停止态按停止故障定性，不委派）。
    resumes.clear();
    const entries = queue.splice(0, queue.length);
    for (const entry of entries) {
      clearTimeout(entry.timer);
      detachAbort(entry);
      entry.resolve(
        entry.signal?.aborted === true
          ? { ok: false, reason: 'queue-aborted', aborted: true }
          : { ok: false, reason, stopped: true },
      );
    }
  }

  /**
   * 登记一张恢复票据（design §5.1.2／§4.2b「续体带一次性恢复票据」）：请求侧在暂停出场后、
   * 续体重入前调用。同身份已有未消费票据时不重复发放（`already-registered`，返回既有令牌
   * 供调用方核对——重建期不重复发放）；已消费票据不占位，同身份可再登记新票（新暂停）。
   * 核心已真实停止时拒绝登记（没有可恢复的发放）。
   * @param {{approvalId: string, challengeId: string}} identity - 票据身份（审批＋挑战）。
   * @returns {{ok: true, resumeToken: string} | {ok: false, code: 'invalid-identity' | 'already-registered' | 'plugin-stopped', resumeToken?: string}}
   *   登记结果；`resumeToken` 单调递增。
   */
  function registerResume(identity) {
    const key = resumeKeyOf(identity);
    if (key === undefined) return { ok: false, code: 'invalid-identity' };
    if (stopped) return { ok: false, code: 'plugin-stopped' };
    const existing = resumes.get(key);
    if (existing !== undefined && existing.consumed !== true) {
      return { ok: false, code: 'already-registered', resumeToken: existing.resumeToken };
    }
    resumeSeq += 1;
    const resumeToken = `resume-${resumeSeq}`;
    resumes.set(key, { resumeToken, consumed: false });
    return { ok: true, resumeToken };
  }

  /**
   * 消费恢复票据（任务体取得执行位后首步调用，与暂停登记清票同点）：身份与令牌都匹配且
   * 未消费才为真并标记已消费——恰一次。已消费、令牌不符或未登记均为假（旧代已消费票据
   * 不得在新代复用；伪造或迟到重入不得借票据取得执行位后再次执行）。
   * @param {{approvalId: string, challengeId: string}} identity - 票据身份。
   * @param {string} resumeToken - 续体携带的令牌。
   * @returns {boolean} 是否本次消费成功。
   */
  function consumeResume(identity, resumeToken) {
    const key = resumeKeyOf(identity);
    if (key === undefined) return false;
    const entry = resumes.get(key);
    if (entry === undefined || entry.consumed === true) return false;
    if (typeof resumeToken !== 'string' || resumeToken !== entry.resumeToken) return false;
    entry.consumed = true;
    return true;
  }

  /**
   * 释放恢复票据登记（请求结算时调用；幂等）：按令牌核对后删除条目——旧请求的迟到清理
   * 不误删同身份的新票。未登记或令牌不符为假。
   * @param {{approvalId: string, challengeId: string}} identity - 票据身份。
   * @param {string} resumeToken - 待释放的令牌。
   * @returns {boolean} 是否实际删除。
   */
  function releaseResume(identity, resumeToken) {
    const key = resumeKeyOf(identity);
    if (key === undefined) return false;
    const entry = resumes.get(key);
    if (entry === undefined) return false;
    if (typeof resumeToken === 'string' && resumeToken !== entry.resumeToken) return false;
    return resumes.delete(key);
  }

  /**
   * 恢复票据核验（门面重入分流用，不消费）：身份与令牌匹配且未消费为 `live`；已消费或令牌
   * 不符为 `consumed`（旧代已消费／迟到重入，不得复用）；未登记为 `unknown`。
   * @param {{approvalId: string, challengeId: string}} identity - 票据身份。
   * @param {string} resumeToken - 续体携带的令牌。
   * @returns {'live' | 'consumed' | 'unknown'} 核验结论。
   */
  function resumeStatusOf(identity, resumeToken) {
    const key = resumeKeyOf(identity);
    if (key === undefined) return 'unknown';
    const entry = resumes.get(key);
    if (entry === undefined) return 'unknown';
    if (entry.consumed === true || typeof resumeToken !== 'string' || resumeToken !== entry.resumeToken) return 'consumed';
    return 'live';
  }

  /**
   * 执行一次独立审查任务，带三窗并发、排队与冷却（design §5.1／§12.4）。
   * 任务回调收到排队等待时长 `queueMs`（从进入调度到获得执行许可）与一次性占位 token——
   * token 可 `retain` 推迟释放；立即执行的请求 `queueMs` 为 0，冷却中、队列已满或协调器收尾
   * 中被拒的请求不会执行任务。失败信封在排队超时携带 `queueMs`（实际等待时长）与
   * `timeoutMs`（入队时武装的等待上限——随请求绑定，不随后来热改改写）；交接处冷却复查拒绝
   * （排队等待期间冷却被开启）同样携带 `queueMs`，入队前的冷却拒绝没有等待期、不携带
   * （design §5.1 两种形状并存）；排队中止（请求取消）携带 `aborted`，不执行任务、不计数。
   * 队列已满与冷却中被拒没有等待期，不携带。暂停续体（见 `noQueueDeadline`）不按队列已满
   * 被拒。
   * @param {{sessionId?: string, modelKey?: string}} key - 运行键：会话 id 与审查模型完整路由
   *   （模型窗键；解析层无路由时可缺省，只经全局与会话窗）。
   * @param {(queueMs: number, token?: object) => Promise<object>} task - 实际审查任务。
   * @param {{signal?: AbortSignal, onPermit?: (token: object) => void, noQueueDeadline?: boolean, resume?: object}} [options] - 本请求的审查中止
   *   信号（gate 的 reviewSignal）与占位回调（协调器据此把 token 登记进请求租约）；
   *   `noQueueDeadline: true`＝暂停续体（design §5.1.2）：先于普通容量判定进入统一 FIFO 等
   *   位，不武装排队时限、不占第二份等待容量（不计入 queueMax、不按 queue-overflow 拒绝），
    *   等待只受原审查截止（signal 中止）约束——经 runOptions 穿入 acquire 的实际接线；
    *   `resume`＝续体恢复票据 `{approvalId, challengeId, resumeToken}`（核心据此在入口核验、
    *   取得许可后恰消费一次，已关闭门面据此分流续体与新请求，见 `adoptSchedulerFacade`）。
   * @returns {Promise<{ok: true, value: object} | {ok: false, reason: string, queueMs?: number, timeoutMs?: number, aborted?: boolean, stopped?: boolean}>} 任务结果或拒绝原因。
   */
  async function run(key, task, options = {}) {
    if (stopped) return { ok: false, reason: 'plugin-stopped', stopped: true };
    if (paused !== undefined) return { ok: false, reason: paused };
    // 续体票据入口核验（design §5.1.2「一次性恢复票据」）：已消费或令牌不符的重入在入队前
    // 拒绝——旧代已消费票据不得在新代复用（无论经哪个代次门面重入）。
    if (options?.resume !== undefined && options?.resume !== null
      && resumeStatusOf(options.resume, options.resume.resumeToken) !== 'live') {
      return { ok: false, reason: 'resume-consumed' };
    }
    const sessionId = key?.sessionId ?? '-';
    const modelKey = typeof key?.modelKey === 'string' && key.modelKey.length > 0 ? key.modelKey : undefined;
    // 入口冷却判定按本请求自己的路由（连续故障冷却）：单一路由的冷却只拦本路由请求；全局桶
    // （共同依赖故障）拦全部。解析层无路由的请求只经全局桶。
    if (breakerOpen(modelKey)) return { ok: false, reason: 'breaker-open' };
    const signal = options?.signal;
    const enteredAt = now();
    const permit = await acquire(sessionId, modelKey, signal, options);
    if (permit.ok !== true) {
      return permit.reason === 'queue-timeout'
        ? { ok: false, reason: permit.reason, queueMs: now() - enteredAt, timeoutMs: permit.timeoutMs }
        : permit.reason === 'breaker-open'
          // 交接处冷却拒绝（唤醒点复查）：携带实际排队时长（design §5.1 两种形状并存）。
          ? { ok: false, reason: permit.reason, ...(permit.queueMs !== undefined ? { queueMs: permit.queueMs } : {}) }
          : { ok: false, reason: permit.reason, ...(permit.aborted === true ? { aborted: true } : {}), ...(permit.stopped === true ? { stopped: true } : {}) };
    }
    const token = permit.token;
    try {
      options?.onPermit?.(token);
    } catch { /* 占位回调抛错不牵连调度：token 仍按任务生命周期释放。 */ }
    // 取得许可后、任务启动前恰一次消费恢复票据（design §5.1.2「取得许可后核令牌」）：与
    // 入队前核验配套关闭「同一票据两路续体同时排队」的窗口——先取得许可者消费并执行，
    // 后来者按 resume-consumed 失败并让出执行位，不双执行。入口被暂停原因拒绝的尝试不消费。
    if (options?.resume !== undefined && options?.resume !== null
      && consumeResume(options.resume, options.resume.resumeToken) !== true) {
      token.release();
      return { ok: false, reason: 'resume-consumed' };
    }
    // 取得许可后、任务启动前复核信号：已中止立即释放执行位、不执行任务（design §5.1）。
    if (signal?.aborted === true) {
      token.release();
      return { ok: false, reason: 'queue-aborted', aborted: true };
    }
    // 取得许可后、任务启动前复核冷却（design §5.1 第二复查点）：取得许可与微任务恢复之间
    // 该路由（或共同依赖）的冷却可能已被其他任务开启——读现行状态，不用入队时点快照豁免；
    // 命中即释放执行位、不执行任务、不经 record 计数，携带实际排队时长按 breaker-open
    // 失败返回。范围同入口：本请求自己的路由＋全局桶。
    if (breakerOpen(modelKey)) {
      token.release();
      return { ok: false, reason: 'breaker-open', queueMs: Math.max(0, now() - enteredAt) };
    }
    try {
      const value = await task(Math.max(0, now() - enteredAt), token);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, reason: `task-error: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      // 任务结束即释放占位；`retain` 过的占位由持有人自行释放（模型流退净前不提早放行三窗）。
      if (!token.released && !token.retained) token.release();
    }
  }

  /**
   * 观察调度核心内部状态（测试与诊断用）。
   * @returns {{inFlight: number, queued: number, breakerOpen: boolean, consecutive: number,
   *   sessions: Record<string, number>, models: Record<string, number>}} 状态快照。
   */
  function state() {
    // 到期结算后聚合：任一桶（全局或路由）打开即 breakerOpen（诊断面与徽标同口径）。
    for (const scope of [...breakers.keys()]) scopeOpen(scope);
    const anyOpen = [...breakers.values()].some((bucket) => bucket.openedAt !== undefined);
    return {
      inFlight,
      queued: queue.length,
      breakerOpen: anyOpen,
      consecutive: breakerOf(GLOBAL_BREAKER).consecutive,
      sessions: Object.fromEntries(sessionInFlight),
      models: Object.fromEntries(modelInFlight),
    };
  }

  /**
   * 冷却状态快照（design §12.3，徽标与诊断用）：聚合全部打开中的桶——`open` 为任一桶
   * 打开；`openedAt` 取最早起点；`remainingMs` 取最长剩余；`scopes` 列出各打开桶的范围
   * 键、打开时刻、打开代次、本次期限与各自剩余（连续故障冷却范围隔离后的诊断面；界面按范围
   * 逐项显示）。`coreEpoch` 是本快照所属调度核心的代次：核心重建即新代次，读取方随状态
   * 保存它、解除时原样回传，服务端据此拒绝旧核心（或旧页面）对新核心的解除。代次与打开
   * 时刻共同供解除核对「仍是同一次冷却」（design §12.3）——同一毫秒内重新打开也能分辨。
   * 先按到期惰性关闭（自然到期在读点结算）。`cooldownMs` 取打开本次冷却时捕获的值
   * （design §5.3）。
   * @returns {{open: boolean, openedAt: number | null, cooldownMs: number, remainingMs: number,
   *   coreEpoch: number, scopes?: Array<{scope: string, openedAt: number, generation: number,
   *   cooldownMs: number, remainingMs: number}>}} 状态。
   */
  function breakerState() {
    // 先结算自然到期（全部桶的读点到期——scopeOpen 自身判定），再聚合仍在打开中的桶。
    for (const scope of [...breakers.keys()]) scopeOpen(scope);
    const open = [];
    for (const [scope, bucket] of breakers) {
      if (bucket.openedAt === undefined) continue;
      const period = bucket.openedCooldownMs ?? thresholds.cooldownMs;
      open.push({ scope, bucket, period, remainingMs: Math.max(0, period - Math.max(0, now() - bucket.openedAt)) });
    }
    if (open.length === 0) return { open: false, openedAt: null, cooldownMs: thresholds.cooldownMs, remainingMs: 0, coreEpoch };
    const earliest = open.reduce((left, right) => (left.bucket.openedAt <= right.bucket.openedAt ? left : right));
    const longest = open.reduce((left, right) => (left.remainingMs >= right.remainingMs ? left : right));
    return {
      open: true,
      openedAt: earliest.bucket.openedAt,
      cooldownMs: longest.period,
      remainingMs: longest.remainingMs,
      coreEpoch,
      scopes: open.map(({ scope, bucket, period, remainingMs }) => ({
        scope,
        openedAt: bucket.openedAt,
        generation: bucket.generation,
        cooldownMs: period,
        remainingMs,
      })),
    };
  }

  /**
   * 手动解除冷却（design §12.3／H5「解除只清除选定范围」）：清除仍在打开中的桶。
   * 传入范围键数组时只清除其中的打开桶——其他路由的冷却与计数不受牵连（连续故障冷却：
   * 此前一次性清除全部打开桶，健康路由之外的在途冷却被连带解除）；不传时清除全部
   * （旧调用兼容——诊断面与无会话上下文的调用仍对应「当前打开的冷却」整体）。各桶清空
   * `openedAt`、`consecutive` 与窗口（与自然到期同一组记忆），此后到达的请求立即按正常
   * 调度执行；冷却期间已按 `breaker-open` 结算的请求不复活、不重新排队。未冷却时无动作。
   * 审计由 RPC 层在实际清除时写入，本函数返回清除前的计数快照供审计行记录。
   *
   * 入参形态即作用域声明（连续故障冷却·复核）：只有参数**缺席**（`undefined`）才是「全部打开桶」
   * 的旧调用；参数在场却不是数组（字符串、`null`、对象等——调用方算了范围却没算成数组）
   * 时范围无法确定，按 `{cleared:false}` 无动作返回——不得把算不出的范围当成「不过滤」
   * 而清除全部（design §12.3「无参旧接口不能用作局部失败的回退」）。解除只关闭桶并清计数，
   * **不重置打开代次**：随后重新打开是新一代，曾核对旧代次的解除请求不能再次命中
   * （design §12.3「过期／已解除时不操作新一代冷却」）。
   * `coreEpoch` 是请求所依据的核心代次（core epoch）：在场且不等于本核心代次时整次无动作，
   * 返回 `{cleared:false, staleCore:true}`——旧核心（或旧页面）持有的代次不能解除新核心的
   * 冷却；旧代次请求既不关闭任何桶，也不读动任何计数。实际清除时返回快照携带本核心代次，
   * 供 RPC 层审计记录「请求代次」与「实际清除代次」。
   * @param {string[]} [scopeKeys] - 只清除这些范围键对应的打开桶；缺省＝全部打开桶。
   * @param {number} [requestEpoch] - 请求所依据的调度核心代次；缺省＝不核对（旧调用契约不变）。
   * @returns {{cleared: boolean, staleCore?: boolean, coreEpoch?: number, consecutive?: number,
   *   windowCount?: number, elapsedMs?: number, cooldownMs?: number, scopes?: string[]}} `cleared`
   *   表示是否发生了实际清除；清除时附核心代次、计数与时长快照（聚合口径：连续计数取各桶
   *   最大，窗口故障数取总和）与被清除的范围键列表；代次不符时 `staleCore` 为真。
   */
  function clearBreaker(scopeKeys, requestEpoch) {
    // 范围声明在场但形态非法：范围不明不扩大——无动作（不按「不过滤」落成全量清除）。
    if (scopeKeys !== undefined && !Array.isArray(scopeKeys)) return { cleared: false };
    // 请求代次不是本核心：整次无动作（不关闭桶、不清计数）——旧核心页面不能解除新核心的冷却。
    if (requestEpoch !== undefined && requestEpoch !== coreEpoch) return { cleared: false, staleCore: true };
    // 先结算自然到期（全部桶），再清除仍在打开中的目标桶。
    for (const scope of [...breakers.keys()]) scopeOpen(scope);
    const wanted = Array.isArray(scopeKeys) ? new Set(scopeKeys) : undefined;
    const open = [...breakers.entries()].filter(
      ([scope, bucket]) => bucket.openedAt !== undefined && (wanted === undefined || wanted.has(scope)),
    );
    if (open.length === 0) return { cleared: false };
    const snapshot = {
      coreEpoch,
      consecutive: Math.max(...open.map(([, bucket]) => bucket.consecutive)),
      windowCount: open.reduce((sum, [, bucket]) => sum + bucket.window.filter(Boolean).length, 0),
      elapsedMs: Math.max(...open.map(([, bucket]) => Math.max(0, now() - bucket.openedAt))),
      cooldownMs: Math.max(...open.map(([, bucket]) => bucket.openedCooldownMs ?? thresholds.cooldownMs)),
      scopes: open.map(([scope]) => scope),
    };
    for (const [, bucket] of open) {
      bucket.openedAt = undefined;
      bucket.openedCooldownMs = undefined;
      bucket.consecutive = 0;
      bucket.window = [];
    }
    return { cleared: true, ...snapshot };
  }

  return {
    run,
    record,
    state,
    breakerState,
    breakerEpoch,
    clearBreaker,
    reevaluate: drain,
    /** 安装并发分节读取器（由当前配置所有者发布；旧代读取器被替换后自然失效）。 */
    setReader(next) {
      if (typeof next === 'function') readConcurrency = next;
    },
    /**
     * 发布冷却阈值（design §5.3）：新阈值对之后的 record 生效；已打开冷却的起点与本次期限
     * （打开时捕获）不变，consecutive 保留，窗口只按新 windowSize 收缩——不伪造结果、不重计
     * 旧任务，也不因重建自动解除或延长已打开的冷却。
     */
    setThresholds(breakerCfg) {
      const next = normalizeThresholds(breakerCfg ?? {});
      for (const bucket of breakers.values()) {
        if (bucket.window.length > next.windowSize) {
          bucket.window.splice(0, bucket.window.length - next.windowSize);
        }
      }
      thresholds = next;
    },
    /** 暂停新发放（原因字符串成为新请求的拒绝原因）；在飞占位与排队项不受影响。
     * 已暂停时再调用无动作（不置换原因——置换走 `setPause`）。 */
    pause(reason) {
      if (stopped || paused !== undefined) return;
      paused = typeof reason === 'string' && reason.length > 0 ? reason : 'plugin-unavailable';
    },
    /**
     * 只置／换暂停原因，不发放（design §8.3 根切换恢复点）：与 `resume` 的区别在本方法
     * 绝不 drain——不存在「先放行排队项、暂停未及时落位」的发放窗口；与 `pause` 同一
     * 契约，在飞占位与排队项不受影响。已暂停时仍置换为传入原因（协调器收尾的重叠
     * 暂停——如前任 retire 留下的 `'plugin-unavailable'` 之上叠根切换——由此归一化，
     * 保证按原因字符串命中的恢复守卫可靠）。已真实停止时无动作；`reason` 非非空字符串
     * 时归一为 `'plugin-unavailable'`（与 `pause` 同口径）。
     */
    setPause(reason) {
      if (stopped) return;
      paused = typeof reason === 'string' && reason.length > 0 ? reason : 'plugin-unavailable';
    },
    /** 恢复发放并重判定；真实停止后不可恢复。 */
    resume() {
      if (stopped) return;
      paused = undefined;
      drain();
    },
    stopAndRejectQueue,
    /** 恢复票据登记／消费／释放／核验（design §5.1.2；跨门面共享的核心注册表）。 */
    registerResume,
    consumeResume,
    releaseResume,
    resumeStatusOf,
    get paused() {
      return paused;
    },
    get stopped() {
      return stopped;
    },
  };
}

/**
 * 为调度核心开一个代次门面（design §5.1.1「代次门面替换」）：`run`／`record`／`state`／
 * `breakerState`／`clearBreaker`／`reevaluate` 与独立调度器同名同义——三窗计数、队列与冷却
 * 由核心跨代共用；`close` 只关闭本代新请求入口（新 `run` 按 `plugin-unavailable` 拒绝），
 * 在飞任务的占位释放与排队项结算仍走核心，不受门面关闭影响。
 *
 * 跨代暂停恢复例外（design §5.1.2）：带 `options.resume`（在册恢复票据）的重入是**续体**
 * 而非新请求——门面关闭后仍委派到当前核心：核心暂停期按暂停原因返回（续体据此有界重试
 * 到新核心可用），核心恢复后照常竞争执行位；票据已消费或令牌不符按 `resume-consumed` 拒绝
 * （旧代已消费票据不得在新代复用），核心真实停止按 `plugin-stopped`。无票据或未登记的
 * 重入仍按门面关闭口径拒绝。
 * @param {object} core - `createSchedulerCore` 的核心。
 * @returns {{run: Function, record: Function, state: Function, breakerState: Function,
 *   clearBreaker: Function, reevaluate: Function, registerResume: Function, releaseResume: Function,
 *   close: Function, closed: boolean}} 门面。
 */
export function adoptSchedulerFacade(core) {
  let closed = false;
  return {
    async run(key, task, options = {}) {
      if (closed) {
        // 门面关闭后的新请求按核心状态定性：核心已真实停止→插件停止故障（design §5.1.1 第 6 行），
        // 否则按重建期不可用（第 2 行）。
        if (core.stopped) return { ok: false, reason: 'plugin-stopped', stopped: true };
        // 续体重入（design §5.1.2）：在册恢复票据委派到核心——旧门面不把可恢复的续体定性为
        // 永久不可用。已登记但已消费／令牌不符按 resume-consumed 拒绝；未登记的「票据」不是
        // 续体，仍按门面关闭口径拒绝。
        if (options?.resume !== undefined && options?.resume !== null) {
          const status = core.resumeStatusOf(options.resume, options.resume.resumeToken);
          if (status === 'consumed') return { ok: false, reason: 'resume-consumed' };
          if (status !== 'live') return { ok: false, reason: 'plugin-unavailable' };
          return core.run(key, task, options);
        }
        return { ok: false, reason: 'plugin-unavailable' };
      }
      return core.run(key, task, options);
    },
    record: (decision, scopeKey) => core.record(decision, scopeKey),
    state: () => core.state(),
    breakerState: () => core.breakerState(),
    // 冷却身份 epoch（design §12.3）：进程实例令牌＋核心代次；配置重建沿用、核重建必变。
    breakerEpoch: () => core.breakerEpoch(),
    // 按会话定范围解除（连续故障冷却/H5）：转发可选范围键数组——只清除选定范围的打开桶；转发
    // 请求所依据的核心代次，由核心核对后决定是否整次拒绝旧核心代次的解除。
    clearBreaker: (scopeKeys, coreEpoch) => core.clearBreaker(scopeKeys, coreEpoch),
    reevaluate: () => core.reevaluate(),
    // 恢复票据（design §5.1.2）：登记与释放在核心（跨门面共享），门面只转发——任一
    // 代次门面登记的票据对所有代次可见，门面关闭不影响在册票据。
    registerResume: (identity) => core.registerResume(identity),
    releaseResume: (identity, resumeToken) => core.releaseResume(identity, resumeToken),
    /** 关闭本代新请求入口（幂等）。 */
    close() {
      closed = true;
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * 创建调度器（独立形态：私有核心＋门面，行为与单实例调度器一致）。
 * @param {object} [options] - 调度参数。
 * @param {() => object} [options.readConcurrency] - 并发配置读取器：返回 `concurrency` 分节
 *   （`max`、`perSession`、`models`、`queueMax`、`queueTimeoutMs`）；每次入队与许可判定现读。
 * @param {number} [options.max] - 静态全局并发上限（无读取器时的回退，等价定格值）。
 * @param {number} [options.perSession] - 静态单会话并发上限（回退；默认 1 保持串行）。
 * @param {{model: string, max: number}[]} [options.models] - 静态模型映射（回退）。
 * @param {number} [options.queueMax] - 静态全局排队上限（回退；跨会话合计）。
 * @param {number} [options.queueTimeoutMs] - 静态排队等待上限（回退）。
 * @param {{consecutiveDenials?: number, windowSize?: number, windowDenials?: number, cooldownMs?: number}} [options.breaker]
 *   - 冷却阈值（定格：冷却记忆不随并发热改重建或丢失，design §12.4）。
 * @param {() => number} [options.now] - 时钟注入点。
 * @returns {{run: Function, record: Function, state: Function, breakerState: Function,
 *   breakerEpoch: Function, clearBreaker: Function, reevaluate: Function}}
 *   调度器；`reevaluate` 是并发配置更新后的重判定入口，立即按当前配置重排等待队列。
 */
export function createScheduler(options = {}) {
  const staticConcurrency = {
    max: options.max,
    perSession: options.perSession,
    models: options.models,
    queueMax: options.queueMax,
    queueTimeoutMs: options.queueTimeoutMs,
  };
  const core = createSchedulerCore({ now: options.now });
  core.setReader(
    typeof options.readConcurrency === 'function' ? options.readConcurrency : () => staticConcurrency,
  );
  core.setThresholds(options.breaker ?? {});
  return adoptSchedulerFacade(core);
}
