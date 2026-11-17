/**
 * dsh-approve-for-me — 审查循环。
 *
 * 用 `ctx.llm.stream({ tools })` 自建循环：工具定义只出现在审查请求里，工具执行由只读封装完成，
 * 全程不经过工具注册表、沙箱策略与审批服务，因此审查自身不会触发新的审批。
 * 专用历史工具（design §3.2.4）同样只进送模工具表：装配层（`lib/review-arguments.js`）在请求
 * 进入绑定配置、取得执行位后建立固定材料并签发 scope，随 `opts.history` 传入，本层并入 tools 表、
 * 把已授予 scope 清单行附进证据段，
 * 请求结束由装配侧 dispose；工具不可用时按协议状态回喂，不抛出循环。
 * 共享账本（design §3.6）经 `opts.budget` 传入：模型流次数与输入字节**先预扣后结清**（流次数、
 * 单流输入与累计输入三项齐查；累计输入同为到界固定上限），输出在**流中逐块按保守上界对照单流与
 * 累计两界、到界即中止该流**（半截输出不采信），整流结清后再做第二道判定；结算前另有 allow
 * 兑现守卫（全预算口径，requirements 3.1.5：任一预算项实际越界即预算已耗尽——「预算未
 * 耗尽」条件不成立，allow 不兑现）。返回字节按实际
 * 用量结清／计量，token 与耗时只观测；到界停止新增工作（不开新流、不执行超额
 * 调用、超额调用回喂配对错误结果保 I5），实际越界不回裁成成功——按 fail-closed 结算并记
 * `budget-exhausted:<项>` 降级标记，用量快照随记录回调观测。
 * 消息序列必须满足三条不变量：I5 每个 `tool-call` 恰好一条 `ToolResultMessage`；
 * I6 先 assistant 再 tool；I7 参数解析失败也要回喂错误结果，不得跳过（design §3.6）。
 * 可重试错误类（`retryableOutcome`）在循环外包一层尝试循环：整建尝试至多
 * `REVIEW_MAX_ATTEMPTS` 次（首次＋1 次重试），gate 的审查计时器仍是预算权威（signal 中止即不再尝试）。
 * gate 他路先结算与插件停止（停止中止桥的固定理由）引发的中止型 error 带 `superseded`
 * 标记（非通道故障，不计冷却）；两者的措辞可区分，中止语义相同。
 * 送模出口的遮蔽（design §3.5）走统一隔离执行器：参数段与动作段五字段并成一个隔离作业
 * （预算 `reviewer.toolTimeoutMs`，缺省回落 `reviewer.timeoutMs`；一次批量调用，内部按
 * 1 MiB 输入上限分成若干串行隔离作业）；审查记录的摘要脱敏在
 * 收尾界批量执行（finish 保持同步返回，记录回调异步触发）。两处失败都换固定占位、
 * 原文不外送，送模侧另落 `redaction-failed` 降级标记。
 * 默认档（非 full）审查记录另带可复盘投影（design §8.2 摘要字段合同、requirements
 * §7.1「默认摘要不靠全文解释决定」）：来源轮次概要 `evidenceSources`、授权模式
 * `authorizationMode`、依据结论 `authorizationBasis`（refs 落逐条身份绑定——13 要素
 * 结构见 §8.2）、取证查询观测 `evidenceQueries`、查询覆盖 `coverage`、材料范围
 * `materialScope` 与账本用量摘要 `budgetUsage`——允许前复核结论 `revalidated`
 * 等旧字段属旧记录／非生产直连兼容：当前流程固定范围封存后不重判，这些字段不再产生
 * （记录 schema 保留兼容读取）。标识、计数与枚举（excerpt／查询词先脱敏再按固定字节界
 * 截断）、不涉未脱敏原文，不依赖 capture 档随存储白名单落盘；记录仍按「审查收束只产
 * 一条 review」落盘（design §8.2），封存范围核验与 designated 再核在结算检查承接。
 * @module dsh-approve-for-me/reviewer
 */
import { agentT } from './agent-texts.js';
import { agentLangOf, REVIEW_SUPERSEDED, REVIEW_TIMEOUT_ABORT_MESSAGE } from './gate.js';
import { interpreterHintKeyOf } from './interpreter-hints.js';
import { redactAll, redactionPlaceholder } from './isolation.mjs';
import { clipKeepEnds, configTagOf, subjectText } from './record-fields.js';
import { renderArguments, toolBudgetExhausted } from './prompt.js';
import { PLUGIN_MESSAGE_SOURCE } from './source.js';
import { truncateKeepEnds, TRANSCRIPT_READ_FAILED, allowEligibilityOf, sourceScopeEligibilityOf, REDACTION_FAILED, REDACTION_AMBIGUOUS } from './transcript.js';

/** `rationale` 缺失或空白时的固定文案。 */
export const DEFAULT_RATIONALE = 'No rationale provided by the reviewer.';

/** 账本计量共用的 UTF-8 编码器单例（输入/输出/返回字节，design §3.6）。 */
const byteEncoder = new TextEncoder();

/**
 * 计量用序列化：JSON 序列化失败（循环引用等异常形态）退空串——计量尽力而为，不改变审查。
 * @param {unknown} value - 待序列化值。
 * @returns {string} JSON 文本。
 */
function safeJsonOf(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/** `risk_level` 允许取值。 */
const RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical']);
/** `user_authorization` 允许取值。 */
const AUTHORIZATION_LEVELS = new Set(['unknown', 'low', 'medium', 'high']);

/**
 * 返回字节到界的固定有界封装（§3.6「0 不返回正文，状态仍有固定有界封装」）：与
 * `evidence.maxToolCalls` 的配对错误文案同形态——不携带工具正文、自身不计返回账。
 * 文案随 `language.agent` 两语（agent-texts `agent.budget.*` 键族）；预算键名
 * 是协议值，在两语文案内原样保留。
 * @param {'resultBytes' | 'returnedBytes'} item - 到界的返回字节项。
 * @param {'en' | 'zh'} lang - Agent 文案语言。
 * @returns {string} 有界封装文本。
 */
function resultBudgetText(item, lang) {
  return agentT(lang, item === 'resultBytes' ? 'agent.budget.resultBytes' : 'agent.budget.returnedBytes');
}

/**
 * 解析模型最终输出（design §3.7）。
 * 容忍散文包裹与缺省字段；任何无法确定的输入收敛为 `decision='error'`，由上层 fail-closed。
 * `fieldsDefaulted` 只表示「`risk_level`/`user_authorization` 缺失并按 outcome 回退」，是审计观测值，
 * 与「审计行本身被截断」（`lib/audit.js` 的 `truncated`）和「模型输出被截断」（`degraded=output-truncated`）都不是一回事；
 * `defaulted` 是记录字段 `fieldsDefaulted` 的清单形态（`risk`/`auth`/`reason` 的子集，含 rationale 回退）。
 * @param {unknown} text - 模型最后一条 assistant 文本。
 * @returns {{decision: 'allow' | 'deny' | 'error', risk?: string, authorization?: string, reason: string, fieldsDefaulted: boolean, defaulted: string[]}}
 *   解析结果。
 */
export function parseAssessment(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { decision: 'error', reason: 'empty payload', fieldsDefaulted: false, defaulted: [] };
  }
  let parsed = tryParse(text);
  if (parsed === undefined) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) parsed = tryParse(text.slice(start, end + 1));
  }
  if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { decision: 'error', reason: 'not valid JSON', fieldsDefaulted: false, defaulted: [] };
  }
  const outcome = parsed.outcome;
  if (outcome !== 'allow' && outcome !== 'deny') {
    return { decision: 'error', reason: `invalid outcome: ${String(outcome)}`, fieldsDefaulted: false, defaulted: [] };
  }
  const riskDefaulted = !(typeof parsed.risk_level === 'string' && RISK_LEVELS.has(parsed.risk_level));
  const authDefaulted = !(typeof parsed.user_authorization === 'string' && AUTHORIZATION_LEVELS.has(parsed.user_authorization));
  const reasonDefaulted = !(typeof parsed.rationale === 'string' && parsed.rationale.trim().length > 0);
  const risk = riskDefaulted ? (outcome === 'allow' ? 'low' : 'high') : parsed.risk_level;
  const authorization = authDefaulted ? 'unknown' : parsed.user_authorization;
  const reason = reasonDefaulted ? DEFAULT_RATIONALE : parsed.rationale.trim();
  // 可选字段 userAuthorizationBasis（允许出口的依据核验）：模型据以允许的证据行引用清单；
  // 宽松解析——非数组或含无效项时按缺失处理（核验层逐项判定），不因此把 allow 判成 error。
  const basisRows = Array.isArray(parsed.userAuthorizationBasis) ? parsed.userAuthorizationBasis.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)) : [];
  return {
    decision: outcome === 'allow' ? 'allow' : 'deny',
    risk,
    authorization,
    reason,
    fieldsDefaulted: riskDefaulted || authDefaulted,
    defaulted: [
      ...(riskDefaulted ? ['risk'] : []),
      ...(authDefaulted ? ['auth'] : []),
      ...(reasonDefaulted ? ['reason'] : []),
    ],
    ...(Array.isArray(parsed.userAuthorizationBasis) ? { userAuthorizationBasis: basisRows } : {}),
  };
}

/**
 * 容错解析：整段失败返回 `undefined`。
 * @param {string} text - 待解析文本。
 * @returns {unknown} 解析值。
 */
function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 把解析结果投影成审计字段（`Verdict.fields` 的唯一定义处）。
 * @param {{decision: string, risk?: string, authorization?: string, reason?: string, fieldsDefaulted?: boolean}} verdict - 判定。
 * @param {{resolution?: object}} cfg - 生效配置。
 * @param {number} toolCalls - 本次审查的工具调用次数。
 * @param {string[]} degraded - 降级标记。
 * @param {{finish?: string, reasoningTokens?: number}} [observed] - 流末观测值（design §3.7）。
 * @returns {object} 审计字段。
 */
export function verdictFields(verdict, cfg, toolCalls, degraded, observed = {}) {
  const resolution = cfg?.resolution ?? {};
  return {
    risk: verdict.risk,
    auth: verdict.authorization,
    tools: toolCalls,
    degraded: degraded.length > 0 ? degraded.join(',') : 'none',
    layer: resolution.layer,
    model: resolution.provider !== undefined ? `${resolution.provider}/${resolution.model}` : undefined,
    effort: resolution.effort,
    finish: observed.finish,
    reasoningTokens: observed.reasoningTokens,
    fieldsDefaulted: verdict.fieldsDefaulted === true,
    reason: verdict.reason,
  };
}

/** 可信行资格四值（与 `lib/transcript.js` 的 `allowEligibilityOf` 同一闭集）。 */
const ELIGIBILITY_VALUES = Object.freeze(['current-turn', 'cross-turn-enabled', 'history-only', 'unverified']);

/**
 * 记录字段 `evidenceSources` 的摘要投影（design §8.2 来源概要）：当前动作轮次＋可信行资格
 * 分布计数（四值各计几条，不展开原文）＋历史工具观测摘要（是否开放、scope 签发数、委派链
 * 边数与不足原因）。行不在资格表内（条数省略或字节淘汰）即不计数——未采信即未引用；
 * `trustedDisabled` 在场时计数全零是主动关闭，不是「确无可信行」。
 * @param {object} pre - 装配透传（mergedOf 携带 currentTurn/trustedRows/trustedDisabled）。
 * @param {object} [historyObserved] - 历史门面 `describe()` 结果（traceOf.meta.history）。
 * @returns {object} 概要对象（计数与枚举，无原文形态）。
 */
function evidenceSourcesOf(pre, historyObserved) {
  const eligibility = {};
  for (const value of ELIGIBILITY_VALUES) eligibility[value] = 0;
  for (const row of Array.isArray(pre?.trustedRows) ? pre.trustedRows : []) {
    if (row !== null && typeof row === 'object' && Object.prototype.hasOwnProperty.call(eligibility, row.eligibility)) {
      eligibility[row.eligibility] += 1;
    }
  }
  const historyEnabled = historyObserved?.enabled === true;
  return {
    currentTurn: Number.isSafeInteger(pre?.currentTurn) ? pre.currentTurn : null,
    eligibility,
    ...(pre?.trustedDisabled === true ? { trustedDisabled: true } : {}),
    historyEnabled,
    ...(historyEnabled
      ? {
        historyScopes: Array.isArray(historyObserved.scopes) ? historyObserved.scopes.length : 0,
        historyChain: Number.isFinite(historyObserved.chain) ? historyObserved.chain : 0,
        ...(historyObserved.insufficient !== null && historyObserved.insufficient !== undefined
          ? { insufficient: historyObserved.insufficient }
          : {}),
      }
      : {}),
  };
}

/**
 * 记录字段 `authorizationMode` 的取值（design §8.2 授权模式）：跨轮授权开关的布尔值与
 * 其配置键正式名称——不写成「永久许可」或「授权记忆」（requirements §6.4 用词裁定）。
 * @param {object} cfg - 生效配置。
 * @returns {{allowCrossTurn: boolean, name: string}} 模式对象。
 */
function authorizationModeOf(cfg) {
  return {
    allowCrossTurn: cfg?.authorization?.allowCrossTurn === true,
    name: 'authorization.allowCrossTurn',
  };
}

/**
 * 引用绑定条数的防御上限（design §8.2「防御上限与形态」）：固定机制常量，单列于本集中
 * 常量源；不进 Config schema、不作用户可调预算（与 §3.4 整文件整读界同规格）。超限只裁
 * 绑定数组并记 `ref-bindings-omitted`（refsOmitted 如实计数），不静默缩小清单。
 * 候选数值，随 10.6 容量评估冻结。
 */
export const REF_BINDINGS_MAX = 512;

/**
 * 取证查询条数的防御上限（同上规格；候选数值，随 10.6 容量评估冻结）。条数先受
 * `evidence.maxToolCalls` 实际调用界约束，本上限只承接旁路形态；超限记
 * `evidence-queries-omitted`，被裁部分如实标注条数。
 */
export const EVIDENCE_QUERIES_MAX = 512;

/**
 * 单条绑定 excerpt 与查询词的固定字节界（UTF-8 保首尾截断，截断另标 truncated 标记；
 * 候选数值，随 10.6 容量评估冻结）。excerpt 源自送出边界已脱敏的正文（§3.2.4 先脱敏
 * 后消费），截断发生在脱敏之后——先脱敏再截断，不因截断拆开已遮蔽形态。
 */
export const EXCERPT_MAX_BYTES = 4096;

/**
 * 区间归并：排序后合并相邻／重叠区间，过滤非法形态。
 * @param {unknown} ranges - `[{start, end}]`（来源：送达账本／扫描观测）。
 * @returns {{start: number, end: number}[]} 归并结果（升序、互不重叠）。
 */
function mergeRangesOf(ranges) {
  const clean = (Array.isArray(ranges) ? ranges : [])
    .filter((range) => range !== null && typeof range === 'object'
      && Number.isFinite(range?.start) && Number.isFinite(range?.end) && range.end > range.start)
    .map((range) => ({ start: Math.trunc(range.start), end: Math.trunc(range.end) }))
    .sort((left, right) => left.start - right.start);
  const merged = [];
  for (const range of clean) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * 送达并集是否覆盖 `[0, totalBytes)`（§3.2.2 完整送达判据的只读复算，不改动依据门面判定）。
 * @param {unknown} ranges - 送达区间。
 * @param {unknown} totalBytes - 整条脱敏原文总字节数。
 * @returns {boolean} 覆盖为真；totalBytes 不可得或区间有缺口为假。
 */
function rangesCoverTotal(ranges, totalBytes) {
  if (Number.isSafeInteger(totalBytes) !== true || totalBytes < 0) return false;
  let covered = 0;
  for (const range of mergeRangesOf(ranges)) {
    if (range.start > covered) return false;
    covered = Math.max(covered, range.end);
    if (covered >= totalBytes) return true;
  }
  return covered >= totalBytes;
}

/**
 * 单条引用的身份绑定（design §8.2「引用身份绑定」13 要素）：ref 引用经历史门面的 refInfo
 * 取签发口径素材；seq 引用（初始可信行）会话为发起会话、资格取采集行判定、无 token 与片段
 * 字段、以字段级 `hashUnavailable` 标注哈希缺席（不经 ref 签发管线，无同口径哈希可记）。
 * designated 关联（含 anchoredBy 随行字段）对两种形态同口径转录——seq 登记同样携带指定
 * 延伸关联（模型自附或程序侧锚定合成），gate 允许出口终检与结算检查按投影后的该字段识别
 * designated 适用面（§4.5 步骤 4／§3.4），seq 行不转录会使再核失败的 allow 绕过否决。
 * seq 形态的事件类别取行投影的闭集类别（row.kind，与 3.2.1 闭集同口径——与 ref 绑定同一
 * 取值域）、识别判定（sourceVerified）随行投影同源转写（design §3.2.2 登记段／§8.2 seq 句）；
 * 指令片段引用的 segment／originPath 同随行转录（§8.2 片段定位，按行级 segments 清单解析，
 * 与 ref 分支同字段名——同事件不同片段的相同引文据此可区分）。
 * 旧记录兼容按真实旧形态：接入前落盘的旧 seq 绑定行的类别字段并非缺席而是取值域不同——
 * 旧值为事件类型串（如 user/message），sourceVerified 缺席；记录消费面按旧含义兼容解释
 * （不冒充闭集类别、识别判定按缺席处理），不迁移、不回填。
 * @param {object} entry - 依据证明里的引用项（`{ref}` 或 `{seq, segment?, designated?}`）。
 * @param {object} material - traceOf 汇聚的投影素材（refInfo／scopes／provenTurnOf／
 *   currentTurn／allowCrossTurn／trustedRows／excerpts／sessionId）。
 * @returns {object} 绑定条目（哈希与 hashUnavailable 至多其一在场）。
 */
function refBindingOf(entry, material) {
  if (entry === null || typeof entry !== 'object') entry = {};
  const refToken = typeof entry.ref === 'string' && entry.ref.length > 0 ? entry.ref : null;
  /**
   * 引文摘记与核对结果码（design §4.6/§8.2 引用身份绑定随附项）：摘记＝模型引述的依据
   * 原文片段（明确请求句、许可句或指定声明），已按 §4.6 ①核对为承载面已送达脱敏正文的
   * 连续子串——与 excerpt 同源同界（保首尾截断、截断另标），不二次过出口清单；核对结果码
   * 取依据门面登记点登记的稳定码（ok／quote-not-in-row／quote-not-in-segment；两失败码经
   * 登记环节回喂透出、为前瞻枚举——失败登记不落记录面、失败引用不进本绑定，记录面恒 ok；
   * 未核对＝门面缺面或直连形态，字段省略）。
   * @returns {object} quote/quoteTruncated/quoteCheck 的条件展开片段。
   */
  const quoteFieldsOf = () => {
    if (typeof entry.quote !== 'string' || entry.quote.length === 0) return {};
    let quoteCheck;
    try {
      quoteCheck = typeof material.quoteCheckOf === 'function' ? material.quoteCheckOf(entry) : undefined;
    } catch {
      quoteCheck = undefined;
    }
    const clipped = clipKeepEnds(entry.quote, EXCERPT_MAX_BYTES);
    return {
      quote: clipped.text,
      ...(clipped.truncated ? { quoteTruncated: true } : {}),
      ...(typeof quoteCheck === 'string' && quoteCheck.length > 0 ? { quoteCheck } : {}),
    };
  };
  // designated 关联（design §8.2 anchoredBy 落盘口径，ref／seq 两形态同口径转录）：模型自附＝
  // 对象形态（parentRef＋localRef）；程序锚定（§3.4）＝程序合成形态（无 parentRef——声明行
  // 即所引行自身）或一引用锚定多 token 的数组形态（逐 token 各成关联记录）。半截条目
  //（localRef 非法）按整组省略（半截关联无核验意义，null 子字段不进 strict RPC 形态）；
  // anchoredBy 缺席（旧记录）按 'model' 兼容解释，未知值同归 'model'（与 recheckDesignated
  // 同口径）。
  const anchoredByOf = (item) => (item?.anchoredBy === 'program' ? 'program' : 'model');
  const designatedAssociationOf = (item) => (item !== null && typeof item === 'object' && !Array.isArray(item)
      && typeof item.localRef === 'string' && item.localRef.length > 0
    ? {
      ...(typeof item.parentRef === 'string' && item.parentRef.length > 0 ? { parentRef: item.parentRef } : {}),
      localRef: item.localRef,
      ...(Number.isSafeInteger(item.parentSegment) ? { parentSegment: item.parentSegment } : {}),
      anchoredBy: anchoredByOf(item),
    }
    : undefined);
  let designated;
  if (Array.isArray(entry.designated)) {
    const records = entry.designated.map(designatedAssociationOf).filter((item) => item !== undefined);
    designated = records.length > 0 ? records : undefined;
  } else {
    designated = designatedAssociationOf(entry.designated);
  }
  if (refToken === null) {
    const row = (Array.isArray(material.trustedRows) ? material.trustedRows : [])
      .find((candidate) => candidate?.seq === entry.seq) ?? null;
    const own = (Array.isArray(material.scopes) ? material.scopes : [])
      .find((scope) => scope?.origin === 'this-session');
    // 片段定位（§8.2 seq 指令片段引用）：登记接受的 segment 随行转录，originPath 按行级
    // segments 清单解析（登记核验已确认片段在场；解析不到记 null，不补造）；非指令行的
    // seq 引用不带该字段。旧记录缺字段按旧含义兼容（不迁移、不回填）。
    const segmentFields = {};
    if (Number.isSafeInteger(entry.segment)) {
      const hit = (Array.isArray(row?.segments) ? row.segments : [])
        .find((segment) => segment?.index === entry.segment);
      segmentFields.segment = entry.segment;
      segmentFields.originPath = typeof hit?.path === 'string' ? hit.path : null;
    }
    return {
      ref: null,
      session: typeof material.sessionId === 'string' && material.sessionId.length > 0 ? material.sessionId : null,
      origin: 'this-session',
      evidenceVersion: typeof own?.evidenceVersion === 'string' ? own.evidenceVersion : null,
      seq: Number.isSafeInteger(entry.seq) ? entry.seq : null,
      // 事件类别取行投影闭集类别（design §3.2.1 闭集，与 ref 绑定同口径——投影缺席的
      // 防御形态回落 unknown，不补造）；识别判定随行投影同源转写（§8.2 seq 句）。旧记录
      // 兼容见函数头：旧行类别为事件类型串、识别判定缺席，按旧含义解释、不迁移不回填。
      kind: typeof row?.kind === 'string' && row.kind.length > 0 ? row.kind : 'unknown',
      sourceVerified: row?.sourceVerified === true,
      // 采集行不带轮次面（trusted.rows 无 turn 字段）：如实 null，不补造。
      turn: null,
      eligibility: typeof row?.eligibility === 'string' && ELIGIBILITY_VALUES.includes(row.eligibility)
        ? row.eligibility
        : 'unverified',
      hashUnavailable: true,
      deliveredComplete: row?.complete === true,
      // designated 关联随行转录（与 ref 分支同一 designatedAssociationOf——seq 登记的指定
      // 延伸不因引用形态丢关联；缺省形态不带该字段，照旧）。
      ...(designated !== undefined ? { designated } : {}),
      ...segmentFields,
      ...quoteFieldsOf(),
    };
  }
  let info;
  try {
    info = typeof material.refInfo === 'function' ? material.refInfo(refToken) : undefined;
  } catch {
    info = undefined;
  }
  if (info === null || typeof info !== 'object') {
    // 投影时点不可解析（登记表淘汰等防御形态）：保留锚点与缺席标志，不静默丢条目；designated
    // 关联照常转录（有界退化只影响身份面——资格仍 unverified、不能作为许可依据，关联不因
    // 退化丢失，§8.2 防御形态）。
    return {
      ref: refToken,
      session: null,
      origin: 'unknown',
      evidenceVersion: null,
      seq: Number.isSafeInteger(entry.seq) ? entry.seq : null,
      kind: 'unknown',
      turn: null,
      eligibility: 'unverified',
      hashUnavailable: true,
      unresolved: true,
      ...(designated !== undefined ? { designated } : {}),
    };
  }
  const scope = (Array.isArray(material.scopes) ? material.scopes : [])
    .find((candidate) => candidate?.token === info.scopeKey) ?? null;
  const origin = typeof scope?.origin === 'string' && scope.origin.length > 0 ? scope.origin : 'unknown';
  const own = origin === 'this-session';
  const turn = Number.isSafeInteger(info.turn) ? info.turn : null;
  let provenTurn;
  if (own !== true) {
    try {
      provenTurn = typeof material.provenTurnOf === 'function' ? material.provenTurnOf(info.scopeKey) : undefined;
    } catch {
      provenTurn = undefined;
    }
  }
  // 资格四值复用采集面的单一判定（own 行按本日志轮次空间、来源 scope 按派出轮锚点；
  // 与依据门面同口径，不新建第二份判定）。
  const eligibility = own
    ? allowEligibilityOf(turn, Number.isSafeInteger(material.currentTurn) ? material.currentTurn : null, material.allowCrossTurn === true)
    : sourceScopeEligibilityOf(turn, Number.isSafeInteger(provenTurn) ? provenTurn : null, material.allowCrossTurn === true);
  let excerpt;
  if (typeof material.excerpts?.get === 'function') {
    const source = material.excerpts.get(refToken);
    if (typeof source === 'string' && source.length > 0) excerpt = clipKeepEnds(source, EXCERPT_MAX_BYTES);
  }
  // 片段定位：index 非安全整数按省略处理（strict RPC 形态不收 null 子字段；片段面整体缺席）。
  const segmentFields = {};
  if (Number.isSafeInteger(entry.segment)) {
    const hit = (Array.isArray(info.segments) ? info.segments : []).find((segment) => segment?.index === entry.segment);
    segmentFields.segment = entry.segment;
    segmentFields.originPath = typeof hit?.path === 'string' ? hit.path : null;
  }
  return {
    ref: refToken,
    session: typeof scope?.sessionId === 'string' ? scope.sessionId : null,
    origin,
    evidenceVersion: typeof info.evidenceVersion === 'string' ? info.evidenceVersion : null,
    seq: Number.isSafeInteger(info.seq) ? info.seq : null,
    // 逐输入条目下标（design §8.2 引用身份绑定）：仅逐输入条目携带——同 seq 多条插入
    // 消息各自成绑定，审计据此区分同事件内被引条目；普通事件引用不带该字段。
    ...(Number.isSafeInteger(info.inputIndex) ? { inputIndex: info.inputIndex } : {}),
    kind: typeof info.kind === 'string' ? info.kind : 'unknown',
    turn,
    ...(own !== true ? { provenTurn: Number.isSafeInteger(provenTurn) ? provenTurn : null } : {}),
    eligibility,
    sourceVerified: info.sourceVerified === true,
    ...(typeof info.sha1 === 'string' && info.sha1.length > 0 ? { hash: info.sha1 } : { hashUnavailable: true }),
    delivered: mergeRangesOf(info.delivered),
    ...(Number.isSafeInteger(info.totalBytes) ? { totalBytes: info.totalBytes } : {}),
    ...segmentFields,
    ...(designated !== undefined ? { designated } : {}),
    ...(excerpt !== undefined
      ? { excerpt: excerpt.text, ...(excerpt.truncated ? { excerptTruncated: true } : {}) }
      : {}),
    ...quoteFieldsOf(),
  };
}

/**
 * 记录字段 `authorizationBasis` 的摘要投影（design §8.2 依据结论——投影单一权威，
 * review 记录与 gate 结算记录消费同一对象）：status/basis/effect/registeredBy 为枚举与
 * 标识，refs 落逐条身份绑定（替代计数形态；旧计数行只按旧记录兼容读取）；missing 形状
 * 携带缺口原因 reason。绑定条目受 REF_BINDINGS_MAX 防御上限约束，超限部分如实计数并
 * 由调用方记 `ref-bindings-omitted` 降级标记。
 * @param {object} basis - verdict 携带的依据结论（ok 携带 proof，missing 携带 reason）。
 * @param {object} [material] - traceOf 汇聚的投影素材（缺省＝无历史门面的直连形态）。
 * @returns {object} 摘要形状（refs 为绑定数组；proof 无引用时不带 refs 字段）。
 */
export function authorizationBasisSummaryOf(basis, material = {}) {
  const refs = Array.isArray(basis?.refs) ? basis.refs : [];
  const capped = refs.slice(0, REF_BINDINGS_MAX);
  return {
    status: basis.status,
    ...(typeof basis.basis === 'string' ? { basis: basis.basis } : {}),
    ...(typeof basis.effect === 'string' ? { effect: basis.effect } : {}),
    ...(refs.length > 0
      ? {
        refs: capped.map((entry) => refBindingOf(entry, material)),
        ...(refs.length > capped.length ? { refsOmitted: refs.length - capped.length } : {}),
      }
      : {}),
    ...(Array.isArray(basis.policyCategories) ? { policyCategories: [...basis.policyCategories] } : {}),
    ...(typeof basis.registeredBy === 'string' ? { registeredBy: basis.registeredBy } : {}),
    ...(typeof basis.reason === 'string' ? { reason: basis.reason } : {}),
  };
}

/**
 * 记录字段 `coverage` 的投影（design §8.2 查询覆盖）：按已签发 scope 聚合——已扫描 seq
 * 区间并集（查询过即如实，空范围枚举／零进展到界保留空清单＝确证零扫描面）、已知未扫描
 * 区间（未查或界外为 null，不冒充全查）、到达起止标记与未覆盖原因稳定码；另附被引事件
 * 送达完整性汇总（全部引用的送达并集覆盖各自正文才为真——引用不可解析或字节缺口都计
 * 不完整；绑定被防御上限裁剪时不落全称汇总，逐条仍各自如实）。本地只读工具不经 scope
 * 聚合，覆盖由 evidenceQueries 条目表达。
 * @param {{scopes?: object[], aggregates?: Map<string, object>}} [coverageMaterial] - traceOf
 *   汇聚的逐 scope 聚合（aggregates 键＝scope token；未查询的 scope 无条目）。
 * @param {object} [basisSummary] - 同批产出的依据结论投影（被引事件清单来源）。
 * @returns {object} 覆盖投影。
 */
export function coverageSummaryOf(coverageMaterial, basisSummary) {
  const scopes = Array.isArray(coverageMaterial?.scopes) ? coverageMaterial.scopes : [];
  const aggregates = coverageMaterial?.aggregates instanceof Map ? coverageMaterial.aggregates : new Map();
  const rows = scopes.map((scope) => {
    const agg = aggregates.get(scope?.token);
    const queried = agg !== undefined;
    const scanned = queried ? mergeRangesOf(agg.scanned) : [];
    const reason = queried === false
      ? 'not-queried'
      : (agg.reasons.size > 0 ? [...agg.reasons].join(',') : undefined);
    return {
      session: typeof scope?.sessionId === 'string' ? scope.sessionId : null,
      origin: typeof scope?.origin === 'string' ? scope.origin : 'unknown',
      // 已扫描区间：查询过即如实（空范围枚举／零进展到界的空扫描面保留 []＝确证无）；
      // 未查询为 null（证明不了没有未见输入）。
      scanned: queried ? scanned : null,
      unscanned: queried === false
        ? null
        : (agg.reachedEnd === true ? [] : (Number.isSafeInteger(agg.unscannedFrom) ? [{ start: agg.unscannedFrom, end: null }] : null)),
      reachedStart: agg?.reachedStart === true,
      reachedEnd: agg?.reachedEnd === true,
      ...(reason !== undefined ? { reason } : {}),
    };
  });
  const citations = Array.isArray(basisSummary?.refs)
    ? basisSummary.refs.map((binding) => ({
      ref: binding?.ref ?? null,
      seq: binding?.seq ?? null,
      complete: binding?.unresolved === true
        ? false
        : (binding?.hashUnavailable === true
          ? binding?.deliveredComplete === true
          : rangesCoverTotal(binding?.delivered, binding?.totalBytes)),
    }))
    : [];
  // 被引事件完整性汇总只对未被裁剪的绑定全称成立（refsOmitted>0 时省略的引用不进清单，
  // 全称汇总会高估——此时不落 citationsComplete，逐条 citations 仍各自如实）。
  const citationsSummarizable = Array.isArray(basisSummary?.refs)
    && !(typeof basisSummary?.refsOmitted === 'number' && basisSummary.refsOmitted > 0);
  return {
    scopes: rows,
    ...(citations.length > 0
      ? {
        ...(citationsSummarizable ? { citationsComplete: citations.every((citation) => citation.complete) } : {}),
        citations,
      }
      : {}),
  };
}

/**
 * 记录字段 `materialScope` 的投影（design §8.2 材料范围）：从包 A 的请求内封存形状做逐
 * 来源有界摘要——封存次序、截止位置标识（视图版本串）、事件计数、覆盖证明结论与固定
 * 版本保留结论（sealed→complete／kept；material-scope-incomplete→incomplete／retention unavailable；facade 级 unavailable 如实透出）；范围建立时刻、
 * 已证明委派边与不足信息、截止前已接受待处理输入摘要（pendingDigest）与 pending 不可得
 * 标注（降级标记 pending-unavailable 在场时）。行数以获准来源数为界，字段全为标识与枚举。
 * @param {{facade?: object, describe?: object}} [source] - traceOf 汇聚的封存面素材
 *   （facade＝历史门面 materialScope；describe＝describe() 快照）。
 * @param {string[]} [degradedList] - 审查侧降级清单（判 pending-unavailable／
 *   material-scope-incomplete 的块级结论）。
 * @returns {object | undefined} 投影；门面缺面（直连替身）为 undefined，不落字段。
 */
export function materialScopeSummaryOf(source, degradedList = []) {
  const ms = source?.facade;
  if (ms === null || typeof ms !== 'object' || Array.isArray(ms)) return undefined;
  const markers = Array.isArray(degradedList) ? degradedList : [];
  const describe = source?.describe;
  const unavailable = ms.coverage === 'unavailable' || Array.isArray(ms.sources) !== true;
  return {
    sealedAt: Number.isFinite(ms.sealedAt) ? ms.sealedAt : null,
    coverage: unavailable
      ? 'unavailable'
      : (markers.includes('material-scope-incomplete') ? 'incomplete' : 'complete'),
    ...(typeof ms.reason === 'string' && ms.reason.length > 0 ? { reason: ms.reason } : {}),
    sources: (Array.isArray(ms.sources) ? ms.sources : []).map((sourceRow) => ({
      sessionId: typeof sourceRow?.sessionId === 'string' ? sourceRow.sessionId : null,
      origin: typeof sourceRow?.origin === 'string' ? sourceRow.origin : 'unknown',
      sealOrder: Number.isSafeInteger(sourceRow?.sealOrder) ? sourceRow.sealOrder : null,
      evidenceVersion: typeof sourceRow?.evidenceVersion === 'string' ? sourceRow.evidenceVersion : null,
      capturedEvents: Number.isSafeInteger(sourceRow?.capturedEvents) ? sourceRow.capturedEvents : null,
      coverage: sourceRow?.coverage === 'sealed' ? 'complete' : (sourceRow?.coverage === 'material-scope-incomplete' ? 'incomplete' : 'unavailable'),
      retention: sourceRow?.coverage === 'sealed' ? 'kept' : 'unavailable',
      ...(typeof sourceRow?.note === 'string' && sourceRow.note.length > 0 ? { note: sourceRow.note } : {}),
    })),
    ...(Number.isSafeInteger(describe?.chain) ? { chain: describe.chain } : {}),
    ...(describe?.insufficient !== null && describe?.insufficient !== undefined ? { insufficient: describe.insufficient } : {}),
    ...(Object.prototype.hasOwnProperty.call(ms, 'pendingDigest')
      ? { pendingDigest: typeof ms.pendingDigest === 'string' ? ms.pendingDigest : null }
      : {}),
    ...(markers.includes('pending-unavailable') ? { pendingUnavailable: true } : {}),
  };
}

/**
 * 汇聚一次 history_search 响应的 seq 扫描面（§8.2 coverage 素材）：区间并集、到达起止
 * 标记、已知未扫描起点（未到末尾时取最小续扫 seq）与未覆盖原因稳定码（budget-stopped＝
 * 扫描预算停止、cursor-open＝分页未走完）。coverage 对象在场即建行——scannedFromSeq
 * 缺席（空范围枚举等）记零扫描面并保留到达标记；exhausted（首批被拒／结清越界，响应
 * 不带 coverage）同样建行记 budget-stopped——查询确已发起、零进展到界不是「未查询」；
 * 其余无 coverage 形态（stale／disabled／failed）对 scope 无断言，不建行（维持未查询）。
 * @param {Map<string, object>} aggregates - 逐 scope 聚合表（键＝scope token）。
 * @param {object} response - 统一响应（已解析对象）。
 * @returns {void} 原地更新。
 */
function observeSearchCoverageInto(aggregates, response) {
  const scope = typeof response?.scope === 'string' && response.scope.length > 0 ? response.scope : null;
  if (scope === null) return;
  const coverage = response?.coverage;
  if (coverage === null || typeof coverage !== 'object') {
    if (response?.status !== 'exhausted') return;
    let agg = aggregates.get(scope);
    if (agg === undefined) {
      agg = { scanned: [], reachedStart: false, reachedEnd: false, unscannedFrom: null, reasons: new Set(['budget-stopped']) };
      aggregates.set(scope, agg);
    } else {
      agg.reasons.add('budget-stopped');
    }
    return;
  }
  let agg = aggregates.get(scope);
  if (agg === undefined) {
    agg = { scanned: [], reachedStart: false, reachedEnd: false, unscannedFrom: null, reasons: new Set() };
    aggregates.set(scope, agg);
  }
  if (Number.isSafeInteger(coverage.scannedFromSeq) && Number.isSafeInteger(coverage.scannedToSeq) && coverage.scannedToSeq >= coverage.scannedFromSeq) {
    agg.scanned.push({ start: coverage.scannedFromSeq, end: coverage.scannedToSeq });
  }
  if (coverage.reachedStart === true) agg.reachedStart = true;
  if (coverage.reachedEnd === true) agg.reachedEnd = true;
  if (agg.reachedEnd !== true && Number.isSafeInteger(coverage.unscannedFromSeq)) {
    agg.unscannedFrom = agg.unscannedFrom === null ? coverage.unscannedFromSeq : Math.min(agg.unscannedFrom, coverage.unscannedFromSeq);
  }
  if (coverage.budgetStopped === true) agg.reasons.add('budget-stopped');
  if (response.status === 'partial') agg.reasons.add('cursor-open');
}

/**
 * 采集 excerpt 素材（§8.2 引用身份绑定）：ref 引用最近一次进模型视野的正文片段——搜索
 * 条目带 `snippet`、读取页与邻域条目带 `text`（正文均经送出边界脱敏）；history_read 的
 * 条目不回显 ref，锚点取调用参数。同一 token 后见覆前见（读取页覆盖搜索摘要）。
 * @param {Map<string, string>} excerpts - ref token → 片段正文。
 * @param {string} name - 工具名。
 * @param {object} args - 调用参数（history_read 的 ref 锚点）。
 * @param {object} response - 统一响应（已解析对象）。
 * @returns {void} 原地更新（容量与 REF_BINDINGS_MAX 同界，FIFO 淘汰最早）。
 */
function captureExcerptsInto(excerpts, name, args, response) {
  const anchorRef = name === 'history_read' && typeof args?.ref === 'string' ? args.ref : null;
  for (const item of Array.isArray(response?.items) ? response.items : []) {
    if (item === null || typeof item !== 'object') continue;
    const token = typeof item.ref === 'string' && item.ref.length > 0 ? item.ref : anchorRef;
    if (token === null) continue;
    const text = typeof item.snippet === 'string' ? item.snippet : (typeof item.text === 'string' ? item.text : null);
    if (text === null || text.length === 0) continue;
    excerpts.set(token, text);
    if (excerpts.size > REF_BINDINGS_MAX) excerpts.delete(excerpts.keys().next().value);
  }
}

/**
 * 本地只读工具的查询词（§8.2 evidenceQueries）：目标路径／模式（`pattern` 优先于 `path`
 * ——grep／glob 的检索形态优先，read／list 的路径次之）。
 * @param {object} [value] - 已解析参数。
 * @returns {string | undefined} 查询词；无字符串目标时 undefined。
 */
function queryWordOf(value) {
  if (value === null || typeof value !== 'object') return undefined;
  for (const key of ['pattern', 'path']) {
    const text = value[key];
    if (typeof text === 'string' && text.length > 0) return text;
  }
  return undefined;
}

/**
 * 目录 grep 跳过分族计数（§8.2 evidenceQueries 投影，docs/issues.md 部分查询记录项）：
 * `skips` 里至少一族计数 >0 时返回**只含正计数族**的投影对象，否则 undefined。分族闭集
 * {large, unverified, redaction, long} 由只读工具两执行面同构产生；契约性截断
 * （sessionCapped／maxMatches 满额）不算跳过分族（有专门尾注与 truncated 标记）。
 * 任何一族单独存在都驱动 partial——成功状态不吞掉「部分候选未搜索」；投影只保留正
 * 计数族，零值／形态异常不进条目。
 * @param {object} [result] - 只读工具结果。
 * @returns {Record<string, number> | undefined} 正计数分族投影。
 */
function skipFamiliesOf(result) {
  const skips = result?.skips;
  if (skips === null || typeof skips !== 'object' || Array.isArray(skips)) return undefined;
  const families = Object.entries(skips).filter(([, count]) => typeof count === 'number' && count > 0);
  return families.length > 0 ? Object.fromEntries(families) : undefined;
}

/**
 * 记录字段 `budgetUsage` 的摘要投影（design §8.2 用量摘要）：账本快照只保留「已落账用量
 * （used，全部计量项的数值——各工具调用次数、扫描量与模型输入输出字节）＋到界项
 * （exceeded）＋未完成原因（unfinishedReason）」三级观测；预扣在途（reserved）、单窗投影
 * （window）、token 与耗时观测不进默认档——复盘问的是「用了多少、到界没有、为何未完成」，
 * 不是账本内部状态。回调级的全量快照观测（若消费方需要）不再经本字段外发。
 * @param {object} [snapshot] - 账本快照（traceOf.meta.budgetUsage；账本缺席时 undefined）。
 * @returns {object | undefined} 摘要形状；无快照时 undefined。
 */
function budgetUsageSummaryOf(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return undefined;
  const used = {};
  for (const [item, value] of Object.entries(snapshot.used ?? {})) {
    if (Number.isFinite(value)) used[item] = value;
  }
  return {
    used,
    exceeded: Array.isArray(snapshot.exceeded) ? [...snapshot.exceeded] : [],
    ...(typeof snapshot.unfinishedReason === 'string' ? { unfinishedReason: snapshot.unfinishedReason } : {}),
  };
}

/**
 * 把宿主的 `FinishReason` 收敛成一个短标记，供审计使用（design §3.7）。
 * @param {unknown} finish - `BlockAssembler.finish`（`{kind, failure?}`）或旧式字符串。
 * @returns {string | undefined} `max-tokens` / `stop` / `tool-calls` / `error:EMPTY_RESPONSE` 等。
 */
export function finishTag(finish) {
  if (typeof finish === 'string' && finish.length > 0) return finish;
  if (finish === null || typeof finish !== 'object') return undefined;
  const kind = typeof finish.kind === 'string' ? finish.kind : undefined;
  if (kind === undefined) return undefined;
  const code = typeof finish.failure?.code === 'string' ? finish.failure.code : undefined;
  return code === undefined ? kind : `${kind}:${code}`;
}

/**
 * 判定流末是否表达了「输出被截断」或「没有输出」（design §3.7）。
 * @param {unknown} finish - `BlockAssembler.finish`。
 * @returns {'output-truncated' | 'output-empty' | undefined} 降级标记。
 */
export function finishDegraded(finish) {
  if (finish === null || typeof finish !== 'object') return undefined;
  if (finish.kind === 'max-tokens') return 'output-truncated';
  if (finish.kind === 'error' && finish.failure?.code === 'EMPTY_RESPONSE') return 'output-empty';
  return undefined;
}

/**
 * 审查调用的尝试总次数上界：首次＋1 次重试。
 * 量级依据＝codex「3 次尝试共享同一 deadline」的先例（`ext/guardian-reviewer/src/lib.rs:31`
 * 上下文）收敛为 2，更保守。不做退避间隔：gate 的审查计时器是预算权威，先到仍按超时结算
 * （语义优先于重试），重试不会把慢故障拖过 `reviewer.timeoutMs`。
 */
export const REVIEW_MAX_ATTEMPTS = 2;

/**
 * 停止中止桥的固定中止理由（真实停止经请求租约中止在飞审查时写入 `signal.reason` 的 Error
 * 消息）：审查的中止分类据此把插件停止引发的审查中止与用户取消／gate 他路先结算区分开——
 * 两者同样不是通道故障（superseded、不计数），仅可观测措辞不同。
 */
export const PLUGIN_STOP_ABORT_MESSAGE = 'approve-for-me: 插件停止，中止在飞审查';

/**
 * 被替代中止的 reason 措辞：真实停止（停止中止桥的固定理由）与 gate 他路先结算分别表述，
 * 后接既有观测后缀（已含前导冒号或空串）——只区分可观测措辞，superseded 语义（不计数、由
 * gate 竞速结算承担）不变。
 * @param {unknown} abortReason - `signal.reason`（判据）。
 * @param {string} suffix - 观测后缀。
 * @returns {string} reason 文本。
 */
function supersededAbortReason(abortReason, suffix) {
  const stopAborted = abortReason instanceof Error && abortReason.message === PLUGIN_STOP_ABORT_MESSAGE;
  return `aborted（${stopAborted ? '插件停止' : 'gate 他路先结算'}，非通道故障）${suffix}`;
}

/**
 * 可重试错误类的**单一谓词**（新增错误类只改这一处）：
 * - 流抛错（`error` 真值：网络/供应商异常）→ 可重试；
 * - `finish.kind === 'error'`（宿主收敛的供应商侧失败码，含 `INVALID_REQUEST`、`EMPTY_RESPONSE`
 *   ——`INVALID_REQUEST` 看似确定性，同命令重发即恢复，按间歇处理（design §5.2））→ 可重试；
 * - 空输出（`payloadEmpty`：无正文且非截断——`'empty payload'` 在 `finish` 正常收尾时的产出点）→ 可重试；
 * - `finish.kind === 'max-tokens'`（output-truncated：同参数必然复现，改配置才是解）与其余结局 → 不重试；
 *   `layer=unavailable` 在进入尝试循环前已按确定性失败返回（零重试）。
 * @param {unknown} finish - 本次尝试的 `BlockAssembler.finish`。
 * @param {unknown} error - 流迭代抛出的异常（无则 `undefined`）。
 * @param {boolean} [payloadEmpty=false] - 本次尝试无正文且非截断。
 * @returns {boolean} 是否可重试。
 */
export function retryableOutcome(finish, error, payloadEmpty = false) {
  if (error !== undefined && error !== null) return true;
  if (finish?.kind === 'error') return true;
  return payloadEmpty === true && finish?.kind !== 'max-tokens';
}

/**
 * full 档思维链的跨尝试拼界：整建重试会再次产出 reasoning 块，直接拼接会让两段
 * 思维链无归属地连在一起——在下一段开头插 `attempt N` 分隔行，落盘后可按行归属到具体尝试。
 * @param {object} details - 详情素材（仅 full 档填充）。
 * @param {number} attempt - 即将开始的尝试序号。
 * @returns {void} 原地修改 `details.reasoning`。
 */
function markAttemptBoundary(details, attempt) {
  details.reasoning = `${details.reasoning ?? ''}\n[attempt ${attempt}]\n`;
}

/**
 * 创建审查器。
 * @param {object} deps - 宿主注入点；全部由 `lib/index.js` 提供，单测传替身。
 * @param {{stream: (options: object) => AsyncIterable<object>}} deps.llm - `ctx.llm`。
 * @param {{BlockAssembler: new () => object}} deps.blocks - `@deepseek-ai/dsh-llm` 的组装器。
 * @param {{createUserMessage: Function, createAssistantMessage: Function, createToolResultMessage: Function}} deps.messages
 *   - 消息构造器。
 * @param {{schemas: readonly object[], run: Function}} deps.tools - 只读工具集。
 * @param {{buildSystem: Function, buildUserTexts: Function}} deps.prompt - 提示词构建。
 * @param {(fields: object) => void} deps.audit - 审计入口。
 * @param {(entry: object) => void} [deps.onReview] - 审查记录回调（design §8.2）：`finish` 同步返回、
 *   不等待记录；回调在收尾隔离脱敏完成后异步触发，至多调用一次；fire-and-forget——异常被吞、
 *   不 await，绝不改变判定结果与返回时序。
 * @returns {{review: (request: object, located: object | null, pre: object, cfg: object, opts: {id: string, signal: AbortSignal}) => Promise<object>}}
 *   审查器。
 */
export function createReviewer(deps) {
  const { llm, blocks, messages, tools, prompt, audit, onReview } = deps;

  /**
   * 记录字段 `backfill` 的摘要串（design §8.2）：结局枚举打头（视图按前缀映射枚举），后接页调用数、
   * 扫描事件数、纳入与淘汰条数、补取后省略范围（ok＝无省略；范围未知如实标注）。
   * @param {object} pre - 装配透传的采集结果（trustedOmitted／trustedBytesOmitted／backfill）。
   * @returns {string | undefined} 摘要串；未补取且无省略时为 `none`，无可报内容时省略。
   */
  function backfillSummaryOf(pre) {
    const backfill = pre?.backfill;
    if (backfill === null || typeof backfill !== 'object' || typeof backfill.outcome !== 'string') return undefined;
    if (backfill.outcome === 'none') {
      // 未触发补取：省略仍在时也报告范围（补取关闭或缺锚点，design §3.2.4）。
      const omitted = pre?.trustedOmitted;
      if (omitted === undefined) return 'none';
      return `none;omitted=${omitted.known === true && Number.isFinite(omitted.oldestSeq) && Number.isFinite(omitted.newestSeq) ? `seq ${omitted.oldestSeq}-${omitted.newestSeq}` : 'unknown'}`;
    }
    const evicted = Number.isFinite(pre?.trustedBytesOmitted?.count) ? pre.trustedBytesOmitted.count : 0;
    const omittedRange = backfill.outcome === 'ok'
      ? 'none'
      : (pre?.trustedOmitted !== undefined
          ? (pre.trustedOmitted.known === true && Number.isFinite(pre.trustedOmitted.oldestSeq) && Number.isFinite(pre.trustedOmitted.newestSeq)
              ? `seq ${pre.trustedOmitted.oldestSeq}-${pre.trustedOmitted.newestSeq}`
              : 'unknown')
          : 'none');
    return `${backfill.outcome};calls=${backfill.calls ?? 0};scanned=${backfill.scanned ?? 0};added=${backfill.added ?? 0};evicted=${evicted};omitted=${omittedRange}`;
  }

  /**
   * 审查一次升权请求。
   * @param {object} request - 审批请求。
   * @param {{command?: string, cwd?: string, description?: string} | null} located - 回查结果。
   * @param {{fields: object}} pre - `screen()` 的结果。
   * @param {object} cfg - 生效配置。
   * @param {{id: string, signal: AbortSignal, tools?: {schemas: readonly object[], run: Function}, history?: object, budget?: object}, onReview?: (entry: object) => void, queueMs?: number, reviewStartedAt?: number}} opts - 请求 id、取消信号、请求绑定工具门面、历史工具门面（§3.2.4：`{enabled, degraded, schemas, scopeNote, run, takeMarkers, dispose, describe}`）、共享账本（§3.6）、请求级记录回调覆盖、排队等待时长与 reviewMs 计时锚点（§8.5：调度回调在范围封存前记录的时点，缺失回退入口时点）。
   * @returns {Promise<object>} `Verdict`；永不抛出（异常统一转成 `decision='error'`）。
   */
  async function review(request, located, pre, cfg, opts) {
    // 审查侧降级清单的初值是装配透传的三类标记（design §3.1/§3.2）：上下文采集降级、
    // 回查降级与 screen 缺证标记。经 Set 去重后随判定进入审计、记录与注入降级观测，不因审查装配而丢失。
    const seed = [
      ...(Array.isArray(pre?.evidenceDegraded) ? pre.evidenceDegraded : []),
      ...(Array.isArray(pre?.locatedDegraded) ? pre.locatedDegraded : []),
      ...(typeof pre?.fields?.degraded === 'string' && pre.fields.degraded !== 'none'
        ? pre.fields.degraded.split(/[,+]/u)
        : []),
    ];
    const degraded = [...new Set(seed)];
    const resolution = cfg?.resolution ?? {};
    // 详情素材只在 full 档收集（design §8.2 采集档）：off/summary 下这些字段不会落盘，提前拼全文是白做功。
    const wantDetails = cfg?.ui?.trace?.capture === 'full';
    // 记录计时起点：所有判定路径（成功/出错/超时/降级）都汇合到 finish，由它统一补 endedAt/reviewMs 后落记录。
    // reviewMs 计时锚点（design §8.5）：`opts.reviewStartedAt`＝调度回调在范围建立（封存）
    // 前记录的时点——reviewMs 自锚点起算（含范围封存与历史门面装配段）；锚点缺失（直调／
    // 旧接线）回退审查入口时点并如实缺段（封存段不入 reviewMs，不倒推伪造）。
    const startedAt = Number.isFinite(opts?.reviewStartedAt) ? Math.max(0, Math.round(opts.reviewStartedAt)) : Date.now();
    /** 详情素材（仅 full 档填充）：提示词、送审命令、思维链（跨轮累加）、最终正文。 */
    const details = {};
    /** 记录字段素材：只读取证逐条摘要（工具名与结果状态一行一条）。 */
    const probes = [];
    /**
     * §8.2 evidenceQueries 素材：逐次取证工具调用的最小观测（名称、协议状态、查询词原文、
     * 游标与稳定码）。查询词在落盘出口统一脱敏＋截断（finish 的收尾界批）；条数先受
     * maxToolCalls 实际调用界约束，EVIDENCE_QUERIES_MAX 防御上限在 finish 侧裁定。
     */
    const queryObserved = [];
    /**
     * §8.2 excerpt 素材：ref token → 该事件最近一次进模型视野的正文片段（搜索摘要或读取页）
     * ——正文已在历史门面的送出边界按请求快照清单整体脱敏（§3.2.4 先脱敏后消费），本层
     * 只做固定字节界截断，不再二次执行配置正则。容量与绑定上限同界（FIFO 淘汰最早）。
     */
    const excerptOf = new Map();
    /**
     * §8.2 coverage 素材：scope token → 按响应聚合的扫描区间与到达标记（history_search 的
     * seq 扫描面；read 的字节面经送达账本进绑定，不进 scope 聚合）。
     */
    const coverageAggregates = new Map();
    /** 是否真的发起过模型流（未进入模型调用时 attempts 记 0，不伪记 1 次）。 */
    let didStream = false;
    /**
     * 尝试序号（有限重试）：声明在 traceOf 可见的作用域——审查层不可用等早退路径
     * 也会经 traceOf 组装记录素材（didStream=false 时 attempts 记 0）。
     */
    let attempt = 1;
    // 专用历史工具门面（design §3.2.4：请求进入绑定配置、取得执行位后由装配层建立固定材料
    // 并签发 scope、请求结束 dispose）：
    // 装配期降级标记（旧补取关闭迁移、事实面不可用）并入审查侧清单；scope 清单行随证据段送模。
    const history = opts?.history;
    if (history !== undefined && history !== null) {
      for (const marker of Array.isArray(history.degraded) ? history.degraded : []) {
        if (degraded.includes(marker) !== true) degraded.push(marker);
      }
    }
    // 依据登记门面（design §3.2.2/§3.2.4）：`{schema, run, noteHistoryCall,
    // checkFinal, describe}`——工具表合并、调用路由、允许出口核验与回喂补正都经它；
    // 缺席（直连替身）时允许结算核验跳过（gate 侧防御仍会拦截缺证明的 allow）。
    const basis = opts?.basis;
    // 共享账本（design §3.6）：调用与输入先预扣、返回后结清；输出/返回按实际用量落账；
    // 到界停止新增工作、实际越界不回裁成成功。账本缺席（直连路径）时全部为无操作。
    const ledger = opts?.budget;
    /**
     * 账本入口的防抛包装：计量通道故障不改变判定与结果正文（与装配侧 onUsage 同口径）。
     * @param {string} action - 方法名（reserve/settle/meter/nextWindow/meterTokens/exhaust）。
     * @param {unknown[]} args - 参数。
     * @returns {object|undefined} 账本结果（故障时 undefined——reserve 视同放行，不因观测通道误停审查）。
     */
    const ledgerCall = (action, ...args) => {
      try {
        return ledger?.[action]?.(...args);
      } catch {
        return undefined;
      }
    };
    /** 账本用量快照（§3.6 用量来源；账本缺席时 undefined）。 */
    const ledgerUsageOf = () => (ledger !== undefined && ledger !== null && typeof ledger.snapshot === 'function'
      ? ledger.snapshot()
      : undefined);
    /** 到界结算：登记未完成原因与降级标记（§8.2 各资源耗尽项，按项去重——首次登记保留），返回标记名。 */
    const budgetStop = (item) => {
      const marker = `budget-exhausted:${item}`;
      if (degraded.includes(marker) !== true) degraded.push(marker);
      ledgerCall('exhaust', marker);
      return marker;
    };
    /**
     * 传给 finish 的记录素材；context 是 gate 经 opts.trace 补进来的审批上下文
     * （sessionId/callId/toolName/approvalId/origin/escalation/preset），meta 是记录专属观测值。
     * 可复盘最小集（design §8.2 默认摘要合同）在此组装：evidenceSources（来源轮次概要，
     * 读 pre 透传的 currentTurn/trustedRows）与 authorizationMode（请求快照的跨轮授权开关）。
     */
    const traceOf = () => {
      const historyObserved = (() => { try { return history?.describe?.(); } catch { return undefined; } })();
      return {
        startedAt,
        context: opts?.trace,
        details,
        meta: {
          didStream,
          attempts: didStream ? attempt : 0,
          probes: probes.slice(),
          queueMs: Number.isFinite(opts?.queueMs) ? Math.max(0, Math.round(opts.queueMs)) : undefined,
          subject: subjectText(located),
          evidence: typeof pre?.evidence === 'string' && pre.evidence.length > 0 ? pre.evidence : undefined,
          // 可信块摘要（design §8.2）：带来源标签与 seq 的行，落记录前脱敏＋单条预算保首尾（与 evidence 同管线）。
          trusted: typeof pre?.trustedText === 'string' && pre.trustedText.length > 0 ? pre.trustedText : undefined,
          // 待处理输入分节摘要（design §3.2.2 queue 行）：竞速窗口的撤销只在此分节可见（与
          // trusted 同脱敏管线；空分节不占字段）——旧记录的重判结论复盘依赖它；当前流程
          // 固定范围封存后不重判，撤销按封存口径如实呈现。
          pending: typeof pre?.pendingText === 'string' && pre.pendingText.length > 0 ? pre.pendingText : undefined,
          backfill: backfillSummaryOf(pre),
          // 共享账本用量快照（§3.6 用量来源）：finish 侧投影成摘要级随记录落盘（见 budgetUsageSummaryOf）。
          budgetUsage: ledgerUsageOf(),
          // 历史工具观测（§3.2.4）：回调级字段（白名单外不落盘）——onReview 消费方经此取
          // scope 签发明细、委派链与事实面状态；落盘的只有 evidenceSources 里的摘要级投影。
          history: historyObserved,
          evidenceSources: evidenceSourcesOf(pre, historyObserved),
          authorizationMode: authorizationModeOf(cfg),
          // —— §8.2 引用身份／取证查询／覆盖／材料范围的投影素材 ——
          // refInfo／provenTurnOf 是门面上的活引用：finish 在请求 dispose 之前同步消费
          // （销毁后 token 不可解析，绑定只落锚点与 unresolved）；观测数组为循环内累积快照。
          currentTurn: Number.isSafeInteger(pre?.currentTurn) ? pre.currentTurn : null,
          allowCrossTurn: cfg?.authorization?.allowCrossTurn === true,
          trustedRows: Array.isArray(pre?.trustedRows) ? pre.trustedRows : [],
          sessionId: opts?.trace?.sessionId,
          refInfo: (token) => {
            try {
              return history?.refInfo?.(token);
            } catch {
              return undefined;
            }
          },
          provenTurnOf: (token) => {
            try {
              return history?.provenTurnOf?.(token);
            } catch {
              return undefined;
            }
          },
          // 引文核对结果码查询（design §4.6/§8.2）：refBindingOf 据此在引用绑定上附核对
          // 结果码；门面缺面（直连替身）时 undefined＝字段省略，不冒充已核对。
          quoteCheckOf: (entry) => {
            try {
              return basis?.quoteCheckOf?.(entry);
            } catch {
              return undefined;
            }
          },
          queries: queryObserved.slice(),
          excerpts: new Map(excerptOf),
          coverageMaterial: {
            scopes: Array.isArray(historyObserved?.scopes) ? historyObserved.scopes : [],
            aggregates: new Map(coverageAggregates),
          },
          materialScopeSource: {
            facade: history !== undefined && history !== null ? history.materialScope : undefined,
            describe: historyObserved,
          },
        },
      };
    };
    if (resolution.layer === 'unavailable') {
      const verdict = { decision: 'error', reason: 'model unavailable', toolCalls: 0 };
      return finish(verdict, cfg, opts, degraded.concat('all'), {}, traceOf());
    }

    let toolCalls = 0;
    // Agent 提示语言每次请求从生效配置现取（热生效）；回落谓词单源 agentLangOf
    // （缺失/非法→en＝schema 默认；lib/ 内不得再有第二份内联谓词）。
    const agentLang = agentLangOf(cfg);
    // 请求绑定的工具门面优先（上下文随请求快照传入）；未传时回落实例工具（单测直连路径）。
    const runTools = opts?.tools ?? tools;
    // 送模工具表＝只读工具＋历史工具（§3.2.4 暴露形态：只进本次模型请求的 tools 表）。
    const toolSchemas = [
      ...runTools.schemas,
      ...(history?.enabled === true && Array.isArray(history.schemas) ? history.schemas : []),
      ...(basis !== undefined && basis !== null && basis.schema !== undefined ? [basis.schema] : []),
    ];
    /**
     * UTF-8 字节长度（送模输入/输出与工具返回计量共用）。
     * @param {string} text - 文本。
     * @returns {number} 字节数。
     */
    const byteLengthOf = (text) => (typeof text === 'string' ? byteEncoder.encode(text).length : 0);
    /**
     * 一次送模输入的字节数：系统提示＋会话序列化＋在表工具 schema 序列化（含封装与元数据，§3.6）。
     * @param {string} systemText - 系统提示。
     * @param {object[]} conversation - 会话消息。
     * @param {object[]} schemas - 本次在表工具 schema。
     * @returns {number} 字节数。
     */
    const inputBytesOf = (systemText, conversation, schemas) =>
      byteLengthOf(systemText)
      + byteLengthOf(safeJsonOf(conversation))
      + byteLengthOf(safeJsonOf(schemas));
    /**
     * 一轮模型输出的字节数：文本、推理与工具参数均计（§3.6 modelOutputBytes 口径）。
     * @param {object[]} assembled - 组装块。
     * @returns {number} 字节数。
     */
    const outputBytesOf = (assembled) => assembled.reduce(
      (sum, block) => sum
        + (typeof block?.text === 'string' ? byteLengthOf(block.text) : 0)
        + (typeof block?.arguments === 'string' ? byteLengthOf(block.arguments) : 0),
      0,
    );
    try {
      // 真实参数独立送审——回查到的 arguments 整体渲染为动作证据，不依赖转录取材
      //（`maxEntries=0` 或取样窗口不含本次事件时，动作段仍带真实目标与载荷）。
      // 管线与证据段同一次序：先 `</` 转义、再脱敏（统一隔离执行器）、后按预算保留首尾（先遮后截）。
      // 构造在 try 内：renderArguments 已对遍历异常回退占位，这里再不外抛（review 永不抛出契约）。
      // 送模出口的一次性遮蔽批（design §3.5）：参数段与动作段五个字符串字段并成一次批量
      // 调用（内部按 1 MiB 输入上限分成若干串行隔离作业），
      // 预算共享 `reviewer.toolTimeoutMs`（缺省回落 `reviewer.timeoutMs`——同为审查预算线）；
      // 任一项失败换固定占位并落 `redaction-failed`（原文不送模），审查照常进行。
      const budget = Number.isFinite(cfg?.context?.maxEntryBytes) ? cfg.context.maxEntryBytes : 4096;
      const shieldBudgetMs = Number.isFinite(cfg?.reviewer?.toolTimeoutMs)
        ? cfg.reviewer.toolTimeoutMs
        : (Number.isFinite(cfg?.reviewer?.timeoutMs) ? cfg.reviewer.timeoutMs : 10000);
      const patterns = cfg?.context?.redactPatterns;
      const renderedArguments = located?.arguments !== undefined && located?.arguments !== null
        ? renderArguments(located.arguments)
        : undefined;
      const shieldInputs = new Map();
      if (renderedArguments !== undefined) shieldInputs.set('args', renderedArguments.replace(/<\//gu, '<\\/'));
      for (const [key, value] of [['toolName', request?.toolName], ['command', located?.command], ['cwd', located?.cwd], ['mode', pre?.fields?.mode], ['justification', request?.reason]]) {
        if (typeof value === 'string' && value.length > 0) shieldInputs.set(key, value);
      }
      const shielded = new Map(shieldInputs);
      if (shieldInputs.size > 0 && Array.isArray(patterns) && patterns.length > 0) {
        // 动作段与参数段是结构化渲染（renderArguments 的单行 JSON 与既定字段）——与自由
        // 文本行同判据判定边界歧义、按**条目**处置（结构化条目同判据）：命中条目丢弃脱敏产物、
        // 整条目换占位并经既有失败通道返回码；五字段结构与其余条目不变，不在条目内做
        // 局部改写（单行 JSON 的值起点改写到条目尾会吞掉字符串闭合与其后字段、产出破损
        // JSON，按字符串边界停止又需 JSON 感知改写，均不取——design §3.2 结构化句）。
        const batch = await redactAll(
          { items: [...shieldInputs].map(([key, text]) => ({ id: key, text })), patterns },
          { budgetMs: shieldBudgetMs, signal: opts?.signal, meta: { correlation: `review-input:${opts?.id ?? '-'}` } },
        );
        for (const item of batch.items) {
          if (item.ok === true) shielded.set(item.id, item.text);
          else {
            shielded.set(item.id, redactionPlaceholder(item.code));
            // 降级词按稳定码区分（design §4.6 词汇表）：边界歧义＝redaction-ambiguous
            //（永久不可补），执行失败＝redaction-failed（可补）；占位文本本身已带码。
            degraded.push(item.code === REDACTION_AMBIGUOUS ? REDACTION_AMBIGUOUS : REDACTION_FAILED);
          }
        }
      }
      const argumentsText = shielded.has('args')
        ? truncateKeepEnds(shielded.get('args'), budget).text
        : undefined;
      // 系统提示按实际在表工具与跨轮开关装配（清单与送模工具表同源；资格
      // 段随 authorization.allowCrossTurn 两态）——直连替身的 prompt.buildSystem 忽略第三参不受影响。
      // 解释器提醒段（design §3.8.1）：识别只看工具名与命令文本，`interpreterHints` 开关关闭或
      // 识别为无命令体（none）时整段缺席；取证补齐段（3.8.2）恒在，不受开关控制。
      const interpreterHint = cfg?.reviewer?.interpreterHints === false
        ? undefined
        : interpreterHintKeyOf(request?.toolName, located?.command ?? request?.command, located?.arguments);
      const system = prompt.buildSystem(agentLang, undefined, {
        history: history?.enabled === true,
        basis: basis !== undefined && basis !== null,
        allowCrossTurn: cfg?.authorization?.allowCrossTurn === true,
        interpreterHint,
      });
      // 动作段字符串字段送模前按本请求清单遮蔽（「模型输入出口不泄漏」）：命令、理由等
      // 里的秘密形态与参数段同口径处理。只改送模文本——不回写 located（会话事件与 trace 的
      // input 摘要维持原文，后者由落盘出口的既有脱敏处理）；动作 JSON 五字段结构与 `</` 转义不变。
      const shield = (key, value) => (typeof value === 'string' && value.length > 0 ? shielded.get(key) ?? value : value);
      const texts = prompt.buildUserTexts(
        {
          evidence: pre?.evidence ?? '',
          // 读取失败说明行（agent.evidenceReadFailed，design §3.2）：空转录不冒充会话本无上下文。
          evidenceReadFailed: Array.isArray(pre?.evidenceDegraded) && pre.evidenceDegraded.includes(TRANSCRIPT_READ_FAILED),
          // 捕获被拒缺证说明行（§3.2.5 步骤4）：预算拒绝不冒充读取失败，也不冒充会话本无事件。
          evidenceCaptureRefused: pre?.evidenceCaptureRefused === true,
          // 可信块与完整性说明行（design §3.2.1–3.2.4）：trustedText／省略与淘汰信息／补取小结由
          // 装配透传（collectContext 结果），说明行正文在两语字典（agent.trustedOmitted 等）。
          trustedText: pre?.trustedText,
          trustedDisabled: pre?.trustedDisabled === true,
          trustedOmitted: pre?.trustedOmitted,
          trustedBytesOmitted: pre?.trustedBytesOmitted,
          // 待处理输入分节（design §3.2.2 queue 行）：正文与省略信息由装配透传，说明行与
          // 分节标记由 buildUserTexts 渲染（agent.pendingNote 等）。
          pendingText: pre?.pendingText,
          pendingOmitted: pre?.pendingOmitted,
          entriesOmitted: pre?.entriesOmitted,
          backfill: pre?.backfill,
          transcriptDisabled: pre?.transcriptDisabled === true,
          action: {
            toolName: shield('toolName', request?.toolName),
            command: shield('command', located?.command),
            cwd: shield('cwd', located?.cwd),
            mode: shield('mode', pre?.fields?.mode),
            justification: shield('justification', request?.reason),
          },
          // 回查目录缺失（degraded=cwd）时在动作证据里写明——模型不得把
          // process.cwd() 快照误读成已回查的会话目录（字典键 agent.cwdMissing，zh/en 同步）。
          cwdMissing: located !== null && located?.cwd === undefined,
          // 回查不到调用或参数不可解析（degraded=command）时动作段附说明行（agent.commandMissing）：
          // 触发口径窄于 screen 的 unknownSubject——参数可解析但无命令类键时动作段已带完整参数 JSON，模型可辨认，不另加行。
          commandMissing: Array.isArray(pre?.locatedDegraded) && pre.locatedDegraded.includes('command'),
          argumentsText,
        },
        agentLang,
      );
      // 历史工具的已授予 scope 清单行（§3.2.4）附在证据段尾部送模：模型只能引用清单内 token，
      // 跨请求／旧视图复用由协议层返回 stale，清单行与工具表同一请求生命周期。
      const evidenceText = history?.enabled === true && typeof history.scopeNote === 'string' && history.scopeNote.length > 0
        ? `${texts.evidenceText}\n${history.scopeNote}`
        : texts.evidenceText;
      // 动作段随附外部执行条件提示行（design §4.5「外部执行条件」——判定输入区）：三种确认
      // 证据口径与「必要保护未确认不自动允许」随待审动作独立送审；工具语义／执行计划两类
      // 的材料即本动作段自身的工具名、参数契约与命令正文，相关性由模型判断、程序不做参数
      // 文本匹配（系统提示词有同段口径的完整展开；两语正文 agent.externalConditionsNote）。
      const actionText = `${texts.actionText}\n${agentT(agentLang, 'agent.externalConditionsNote')}`;
      if (wantDetails) {
        // 详情素材与 phase=prompt 审计行保持同一份拼接口径，避免两处格式各自漂移。
        details.prompt = `${system}\n---\n${evidenceText}\n---\n${actionText}`;
        details.input = subjectText(located);
      }
      // prompt 审计行每请求一次：整建重试送出的是同一 system/输入，重写同文行只会稀释日志。
      audit({ id: opts?.id, phase: 'prompt', source: 'llm', model: modelId(resolution), ...(cfg?.audit?.includePrompt === true ? { reason: `${system}\n---\n${evidenceText}\n---\n${actionText}` } : {}) });

      // 缺省回落字面 6 仅为直测防御的第二来源：生产路径经 evidenceLimitsOf 落定
      // reviewer.maxToolSteps（budget.mjs 按 APPROVED_REVIEWER_DEFAULTS.maxToolSteps 单源回落），
      // 此分支不可达。
      const maxToolSteps = Number.isFinite(cfg?.reviewer?.maxToolSteps) ? cfg.reviewer.maxToolSteps : 6;
      let finalText;
      /** 流末观测值（design §3.7）：宿主的 `FinishReason` 只进审计行；用量（reasoningTokens）进审计行并同源写入审查记录 `tokens` 字段。 */
      let finishReason;
      let reasoningTokens;
      /**
       * 最后一次流收尾是否为空正文（无正文或纯空白，且非截断/非供应商失败码）：
       * 重试判定与收敛出口共用，循环外取最后尝试的值——重试用尽仍空正文时按无响应记降级标记。
       */
      let payloadEmpty = false;
      /**
       * 工具额度到界标记（§3.6 到界停止新增工作）：本轮起的后续模型流不再提供工具表，
       * 模型只能利用已取得材料收尾作答；本轮已发出的调用仍逐条回喂配对结果（I5）。
       */
      let toolsBlocked = false;
      /**
       * 返回字节到界的首因项（§3.6「0 不返回正文」）：resultBytes／returnedBytes 任一 meter
       * 到界后，同轮后续调用不再执行（只回喂配对的固定有界封装），跨尝试保持。
       */
      let resultBlockedItem;
      /**
       * 依据补正回喂是否已用过（允许出口的依据核验，至多一次）：allow 且依据不可采纳时同预算同信号
       * 追加一条补正指令再给一轮（带工具表，模型可调用 record_authorization_basis 或修正
       * JSON）；用过、工具轮不可用或信号已中止则按缺证收敛，不自动允许。
       */
      let basisFed = false;
      // 有限重试：可重试错误类整建重试，总次数以 REVIEW_MAX_ATTEMPTS 为上界；gate 的审查计时器
      // 是预算权威——signal 已中止（计时到点或请求取消）时不再开始下一次尝试。生产路径
      // `reviewer.timeoutMs=0` 按零值规则立即超时（gate 计时器零值即到点，不进入本层循环）；
      // 不经 gate 直调本函数且未挂计时器的场合，`timeoutMs=0` 仅以次数为上界——这是直调
      // 边界的语义，与生产配置的「零值＝立即」不同，勿混读。工具轮次计数跨尝试累计（tools 字段口径不变）。
      /** 已失败尝试的摘要：只在 `capture='full'` 档进 trace details，最终尝试的结局由 review 行自述。 */
      const failedAttempts = [];
      /**
       * 中止分类出口（design §5.1 取消贯通）：读 signal.reason 区分中止结局——审查计时到点
       *（REVIEW_TIMEOUT_ABORT_MESSAGE）按超时口径返回（与流内超时同权）；插件停止的中止
       *（停止中止桥的固定理由）与其余中止按被替代形状返回（不计数，由 gate 的竞速结算
       * 承担），措辞区分停止与用户取消；附带逻辑（failedAttempts 补进 details）逐字段与各
       * 调用点一致。未中止返回 undefined。
       */
      const classifyAbort = () => {
        if (opts?.signal?.aborted !== true) return undefined;
        const abortedReason = opts.signal.reason;
        if (wantDetails && failedAttempts.length > 0) details.failedAttempts = failedAttempts;
        if (abortedReason instanceof Error && abortedReason.message === REVIEW_TIMEOUT_ABORT_MESSAGE) {
          return {
            verdict: { decision: 'error', reason: 'review timeout', timedOut: true, toolCalls },
            degraded,
          };
        }
        const suffix = abortedReason === undefined ? '' : `：${errorText(abortedReason)}`;
        return {
          verdict: {
            decision: 'error',
            reason: supersededAbortReason(abortedReason, suffix),
            superseded: true,
            toolCalls,
          },
          degraded: degraded.concat('superseded'),
        };
      };
      for (;;) {
        // 每次模型尝试启动前复核信号：已中止不发起 llm.stream——排队等待或上一次尝试结束后
        // 请求已被取消/超时的，不再消耗一次模型调用。
        const attemptAbort = classifyAbort();
        if (attemptAbort !== undefined) {
          return finish(attemptAbort.verdict, cfg, opts, attemptAbort.degraded, {}, traceOf());
        }
        finalText = undefined;
        finishReason = undefined;
        reasoningTokens = undefined;
        // 整建重试：每次尝试从同一 system/输入重建会话，不复用已抛错轮次的残缺消息序列。
        const conversation = [
          messages.createUserMessage({ content: [{ type: 'text', text: evidenceText }], source: PLUGIN_MESSAGE_SOURCE }),
          messages.createUserMessage({ content: [{ type: 'text', text: actionText }], source: PLUGIN_MESSAGE_SOURCE }),
        ];
        try {
          for (let step = 0; step <= maxToolSteps; step += 1) {
            // 每次模型流启动前复核信号（含工具轮之间的步进边界）：工具执行或上一轮流收尾后
            // 请求已被取消/超时的，不再为下一轮开流——每轮 llm.stream 都是一次真实的模型调用，
            // 结论已不再需要时不再消耗。
            const stepAbort = classifyAbort();
            if (stepAbort !== undefined) {
              return finish(stepAbort.verdict, cfg, opts, stepAbort.degraded, {}, traceOf());
            }
            // 共享轮剩余判定（§3.6 跨尝试共享）：尝试内 step 只约束本尝试的轮次，是否提供
            // 工具表还须看共享账本——轮次已用满（atLimit：已落账＋未结预扣达到上限或已越界）
            // 时不再提供工具，只允许无工具收尾回答；内部重试不重置该判定（重试同样受共享
            // 剩余约束；账本通道故障时视同有余量，与 reserve 的故障口径一致）。
            const sharedRoundsExhausted = ledgerCall('atLimit', 'toolRounds') === true;
            const useTools = step < maxToolSteps && toolsBlocked !== true && sharedRoundsExhausted !== true;
            if (!useTools) {
              // 轮次用尽（或工具额度到界后停止新增工作）：追加一条 user 指令再请求一次，且不再提供工具。
              conversation.push(
                messages.createUserMessage({
                  content: [{ type: 'text', text: toolBudgetExhausted(agentLang) }],
                  source: PLUGIN_MESSAGE_SOURCE,
                }),
              );
            }
            // §3.6 先预扣后开流（检查点1）：模型流次数与单流输入字节与累计输入字节三项预扣，任一
            // 失败＝到界，不开新流（停止新增工作，不裁成功）；工具额度到界时同样只允许收尾作答
            //（toolsBlocked）。输入按系统提示＋会话序列化＋在表工具 schema 估取，流后按同值结清
            //（流中会话不变）。内部重试不重置额度、重开流照过同一检查点；无工具收尾流（轮次用尽）
            // 与重判重建同样经本检查点。
            const schemasInUse = useTools ? toolSchemas : [];
            const inputEstimate = inputBytesOf(system, conversation, schemasInUse);
            const reserveCall = ledgerCall('reserve', 'modelCalls', 1);
            if (reserveCall !== undefined && reserveCall.ok !== true) {
              budgetStop('modelCalls');
              return finish(
                { decision: 'error', reason: agentT(agentLang, 'agent.budget.modelCalls'), toolCalls },
                cfg, opts, degraded, {}, traceOf(),
              );
            }
            ledgerCall('nextWindow', 'modelInputBytes');
            const reserveInput = ledgerCall('reserve', 'modelInputBytes', inputEstimate);
            if (reserveInput !== undefined && reserveInput.ok !== true) {
              ledgerCall('settle', 'modelCalls', 0);
              budgetStop('modelInputBytes');
              return finish(
                { decision: 'error', reason: agentT(agentLang, 'agent.budget.modelInputBytes'), toolCalls },
                cfg, opts, degraded, {}, traceOf(),
              );
            }
            // 累计输入（检查点1 的第三项）：多流叠加的固定上限——到界即停止新增工作；被拒时先
            // 结清本次已扣的流次数与单流输入（实际未开流，按 0 结清、归还预扣）。
            const reserveCumInput = ledgerCall('reserve', 'cumulativeModelInputBytes', inputEstimate);
            if (reserveCumInput !== undefined && reserveCumInput.ok !== true) {
              ledgerCall('settle', 'modelCalls', 0);
              ledgerCall('settle', 'modelInputBytes', 0);
              budgetStop('cumulativeModelInputBytes');
              return finish(
                { decision: 'error', reason: agentT(agentLang, 'agent.budget.cumulativeModelInputBytes'), toolCalls },
                cfg, opts, degraded, {}, traceOf(),
              );
            }
            ledgerCall('nextWindow', 'modelOutputBytes');
            // 流中截停检查点（design §3.6 检查点2，按块保守上界）：逐块把 chunk 的 JSON 序列化
            // 字节数累入保守上界，对照单流与累计两界（wouldExceed 只读投影，不落预扣——同一
            // 笔量随后按实际装配字节经 settle 结清，账面不翻倍）。到界即中止该流（专用控制器
            // 并入请求信号）并停止采信后半段——整流按 error 结算，不以截断的前半段拼出判定。
            const streamAbort = new AbortController();
            const streamSignal = opts?.signal === undefined || opts?.signal === null
              ? streamAbort.signal
              : AbortSignal.any([opts.signal, streamAbort.signal]);
            let streamOutputUpper = 0;
            let outputTripItem;
            const assembler = new blocks.BlockAssembler();
            didStream = true;
            const stream = llm.stream({
              provider: resolution.provider,
              model: resolution.model,
              ...(resolution.effort === undefined || resolution.effort === 'none' ? {} : { reasoningEffort: resolution.effort }),
              system,
              messages: conversation,
              ...(useTools ? { tools: toolSchemas } : {}),
              // `maxTokens = 0`（默认）＝不传该字段，由模型／供应商默认值决定（宿主可材料化 adapter 默认值，design §3.6）。
              ...(Number.isFinite(cfg?.reviewer?.maxTokens) && cfg.reviewer.maxTokens > 0 ? { maxTokens: cfg.reviewer.maxTokens } : {}),
              // 温度同理可缺省（requirements §5.2）：未指定不传该字段，由模型或供应商默认采样行为决定；
              // 显式配置（含 `0`）按原值传递，供应商不接受显式值时按审查故障处理、不自动改值。
              ...(Number.isFinite(cfg?.reviewer?.temperature) ? { temperature: cfg.reviewer.temperature } : {}),
              signal: streamSignal,
            });
            for await (const chunk of stream) {
              assembler.push(chunk);
              streamOutputUpper += byteLengthOf(safeJsonOf(chunk));
              if (outputTripItem === undefined) {
                if (ledgerCall('wouldExceed', 'modelOutputBytes', streamOutputUpper) === true) outputTripItem = 'modelOutputBytes';
                else if (ledgerCall('wouldExceed', 'cumulativeModelOutputBytes', streamOutputUpper) === true) outputTripItem = 'cumulativeModelOutputBytes';
              }
              if (outputTripItem !== undefined) {
                // 到界中止：先中止控制器（供应商侧连接拆除）、再退出消费循环；已收块不采信。
                streamAbort.abort();
                break;
              }
            }
            if (outputTripItem !== undefined) {
              // 截停结算：输入按预扣同值结清、流次数落账；已收输出按保守上界落账（保证越界
              // 如实进账本 exceeded，可观测）——不读后半段的组装结果（不采信半截输出）。
              ledgerCall('settle', 'modelInputBytes', inputEstimate);
              ledgerCall('settle', 'cumulativeModelInputBytes', inputEstimate);
              ledgerCall('settle', 'modelOutputBytes', streamOutputUpper);
              ledgerCall('meter', 'cumulativeModelOutputBytes', streamOutputUpper);
              ledgerCall('settle', 'modelCalls', 1);
              budgetStop(outputTripItem);
              return finish(
                {
                  decision: 'error',
                  reason: outputTripItem === 'modelOutputBytes'
                    ? agentT(agentLang, 'agent.budget.modelOutputBytes')
                    : agentT(agentLang, 'agent.budget.cumulativeModelOutputBytes'),
                  toolCalls,
                },
                cfg, opts, degraded, {}, traceOf(),
              );
            }
            // 判据取自宿主组装器，而不是嗅探 chunk 字段形状（design §3.7）。
            finishReason = assembler.finish ?? finishReason;
            const usage = assembler.usage;
            if (Number.isFinite(usage?.reasoningTokens)) reasoningTokens = usage.reasoningTokens;
            const assembled = assembler.blocks();
            // §3.6 结清与计量（§8.2 tokens 只观测）：输入按预扣同值结清（单流与累计都走结清，
            // 归还预扣并落账）；输出按实际字节结清（单流）＋累计；越界不回裁成成功——按
            // fail-closed 结算并停止后续轮次（流中检查点先行，此处为整流结清后的第二道判定）。
            ledgerCall('settle', 'modelInputBytes', inputEstimate);
            ledgerCall('settle', 'cumulativeModelInputBytes', inputEstimate);
            const outputBytes = outputBytesOf(assembled);
            const outputSettled = ledgerCall('settle', 'modelOutputBytes', outputBytes);
            const cumulativeSettled = ledgerCall('settle', 'cumulativeModelOutputBytes', outputBytes);
            ledgerCall('settle', 'modelCalls', 1);
            for (const [kind, value] of [
              ['reasoning', usage?.reasoningTokens],
              ['input', usage?.inputTokens],
              ['output', usage?.outputTokens],
            ]) {
              if (Number.isFinite(value) && value >= 0) ledgerCall('meterTokens', kind, value);
            }
            const settleOverItem = outputSettled !== undefined && outputSettled.ok !== true
              ? 'modelOutputBytes'
              : cumulativeSettled !== undefined && cumulativeSettled.ok !== true
                ? 'cumulativeModelOutputBytes'
                : undefined;
            if (settleOverItem !== undefined) {
              // 输出到界：不能采信该段输出（§3.6「不能由它形成允许」），整次按 error 结算。
              budgetStop(settleOverItem);
              return finish(
                {
                  decision: 'error',
                  reason: settleOverItem === 'modelOutputBytes'
                    ? agentT(agentLang, 'agent.budget.modelOutputBytes')
                    : agentT(agentLang, 'agent.budget.cumulativeModelOutputBytes'),
                  toolCalls,
                },
                cfg, opts, degraded, {}, traceOf(),
              );
            }
            if (wantDetails) {
              // 思维链跨轮累加（带工具调用的每一轮都可能有 reasoning 块）；正文以最终轮的 finalText 为准。
              for (const block of assembled) {
                if (block?.type === 'reasoning' && typeof block.text === 'string') {
                  details.reasoning = `${details.reasoning ?? ''}${block.text}`;
                }
              }
            }
            const calls = assembled.filter((block) => block?.type === 'tool-call');
            if (calls.length === 0) {
              finalText = assembled
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('');
              // 允许出口的依据核验（design §3.2.2）：allow 且依据不可采纳 → 同预算同信号
              // 回喂一次补正（下一轮仍带工具表，模型可登记依据或改答）；已回喂过、工具轮
              // 不可用（步数将尽或额度到界）或信号已中止时不回喂，直接按缺证在收敛出口结算。
              if (basis !== undefined && basis !== null) {
                const probeParsed = parseAssessment(finalText);
                if (probeParsed.decision === 'allow') {
                  const basisCheck = basis.checkFinal({
                    decision: 'allow',
                    risk: probeParsed.risk,
                    riskDefaulted: probeParsed.defaulted.includes('risk'),
                    jsonRows: probeParsed.userAuthorizationBasis,
                  });
                  if (basisCheck.ok !== true && basisFed !== true && step < maxToolSteps && toolsBlocked !== true && classifyAbort() === undefined) {
                    basisFed = true;
                    // 回喂携带具体失败原因（§4.6 拒绝路径）：原因前置，通用指引保留——模型
                    // 无需猜自己哪一步不满足；回喂条件与一次限制零改动。agentT 只收 lang/key、
                    // 不渲染参数，占位 {reason} 在本调用点显式替换（两语键同为字面占位）。
                    conversation.push(
                      messages.createUserMessage({
                        content: [{ type: 'text', text: agentT(agentLang, 'agent.basisReminder').replaceAll('{reason}', String(basisCheck.reason ?? '')) }],
                        source: PLUGIN_MESSAGE_SOURCE,
                      }),
                    );
                    continue;
                  }
                }
              }
              break;
            }
            // I6：先落 assistant（含 tool_calls），再逐条回喂工具结果。
            conversation.push(messages.createAssistantMessage({ content: assembled, source: { provider: resolution.provider, model: resolution.model } }));
            // §3.6 预扣本轮与逐条调用：防一次并行几十个调用绕过上限；到界的调用回喂配对错误
            // 结果（I5 不破），本轮起 toolsBlocked——后续流不再提供工具表。
            const roundReserve = ledgerCall('reserve', 'toolRounds', 1);
            const roundBlocked = roundReserve !== undefined && roundReserve.ok !== true;
            if (roundBlocked) {
              budgetStop('toolRounds');
              toolsBlocked = true;
            }
            for (const call of calls) {
              toolCalls += 1;
              const parsed = parseArguments(call.arguments);
              // 工具归类（历史／依据登记／本地只读）先于预算分支：取证查询观测对到界未执行的
              // 调用同样记条目（§8.2 条数与实际调用一致），依据登记工具不是取证、不进观测。
              const isHistoryTool = history?.enabled === true && call.name !== null && typeof call.name === 'string' && call.name.startsWith('history_');
              const isBasisTool = basis !== undefined && basis !== null && call.name === basis.name;
              // 轮预扣被拒＝共享轮已到界：本轮调用一律不执行（到界停止新增取证／登记），逐条
              // 回喂配对错误结果（I5 不破）；本轮未占用轮额度、不结清——实际执行与轮计量一致。
              if (roundBlocked) {
                probes.push(`${call.name}:error`);
                if (isBasisTool !== true) {
                  queryObserved.push({ tool: call.name, status: 'exhausted', code: 'budget-exhausted:toolRounds' });
                }
                conversation.push(
                  messages.createToolResultMessage({
                    callId: call.id,
                    content: [{ type: 'text', text: agentT(agentLang, 'agent.budget.toolRounds') }],
                    isError: true,
                  }),
                );
                continue;
              }
              const callReserve = ledgerCall('reserve', 'toolCalls', 1);
              if (callReserve !== undefined && callReserve.ok !== true) {
                budgetStop('toolCalls');
                toolsBlocked = true;
                probes.push(`${call.name}:error`);
                // §8.2 取证查询观测：预扣被拒＝到界未执行，稳定码如实记（依据登记工具不是取证，不进观测）。
                if (isBasisTool !== true) {
                  queryObserved.push({ tool: call.name, status: 'exhausted', code: 'budget-exhausted:toolCalls' });
                }
                conversation.push(
                  messages.createToolResultMessage({
                    callId: call.id,
                    content: [{ type: 'text', text: agentT(agentLang, 'agent.budget.toolCalls') }],
                    isError: true,
                  }),
                );
                continue;
              }
              // 返回字节已到界后的同轮后续调用：不再执行（§3.6 到界停止新增工作），只回喂
              // 配对的固定有界封装（正文零返回）；预扣的调用按一次错误结果结清。
              if (resultBlockedItem !== undefined) {
                probes.push(`${call.name}:error`);
                if (isBasisTool !== true) {
                  queryObserved.push({ tool: call.name, status: 'exhausted', code: `budget-exhausted:${resultBlockedItem}` });
                }
                conversation.push(
                  messages.createToolResultMessage({
                    callId: call.id,
                    content: [{ type: 'text', text: resultBudgetText(resultBlockedItem, agentLang) }],
                    isError: true,
                  }),
                );
                ledgerCall('settle', 'toolCalls', 1);
                continue;
              }
              ledgerCall('nextWindow', 'resultBytes');
              // 工具抛错或参数非法都回喂错误结果：跳过会破坏 I5 配对（design §3.6）。
              // 历史工具（§3.2.4）走请求门面：scope／协议校验在装配层，stale／exhausted 是协议状态而非执行错误；
              // 依据登记工具（§3.2.2/§3.2.4）走 basis 门面：校验失败回喂结构化错误，登记成功产生请求内证明。
              let result;
              /** 本轮历史工具的统一响应（已解析对象；非 JSON 或非历史调用为 undefined）。 */
              let historyResponse;
              if (parsed.ok !== true) {
                result = { text: agentT(agentLang, 'tool.argsJsonInvalid').replaceAll('{error}', String(parsed.error)), isError: true };
              } else if (isHistoryTool) {
                result = await history.run(call.name, parsed.value);
                // 解析一次统一响应：查询观测／「必须核对」的程序检查面共用同一对象。
                try {
                  historyResponse = JSON.parse(result?.text ?? '{}');
                } catch {
                  historyResponse = undefined;
                }
                if (historyResponse !== undefined) {
                  basis?.noteHistoryCall(historyResponse?.status);
                }
              } else if (isBasisTool) {
                result = await basis.run(parsed.value);
              } else {
                result = await runTool(runTools, call.name, parsed.value, opts?.signal, agentLang);
              }
              ledgerCall('settle', 'toolCalls', 1);
              // 返回字节双口径（§3.6）：单次返回（窗口）与全审批累计返回同时落账；meter 到界
              //（ok:false，含显式 0）＝该次正文越界——不回裁成成功：正文零返回、换固定有界封装
              //（错误结果形态，状态封装不占返回账），按项 budgetStop 并置 toolsBlocked。
              const resultBytes = byteLengthOf(result?.text);
              const singleMetered = ledgerCall('meter', 'resultBytes', resultBytes);
              const cumulativeMetered = ledgerCall('meter', 'returnedBytes', resultBytes);
              const singleOver = singleMetered !== undefined && singleMetered.ok !== true;
              const cumulativeOver = cumulativeMetered !== undefined && cumulativeMetered.ok !== true;
              let resultText = result?.text;
              let resultIsError = result?.isError === true;
              if (singleOver) budgetStop('resultBytes');
              if (cumulativeOver) budgetStop('returnedBytes');
              if (singleOver || cumulativeOver) {
                toolsBlocked = true;
                if (resultBlockedItem === undefined) resultBlockedItem = singleOver ? 'resultBytes' : 'returnedBytes';
                resultText = resultBudgetText(resultBlockedItem, agentLang);
                resultIsError = true;
              }
              // 装配层执行期降级标记（旧补取返回事件到界、扫描事件到界等）并入审查侧清单；
              // 共享账本项到界（budget-exhausted:*）＝到界停止新增工具工作，后续流不再提供工具表。
              if (isHistoryTool && typeof history.takeMarkers === 'function') {
                for (const marker of history.takeMarkers()) {
                  if (degraded.includes(marker) !== true) degraded.push(marker);
                  if (marker.startsWith('budget-exhausted:')) toolsBlocked = true;
                }
              }
              // 记录取证摘要素材（design §8.2 `probes`）：工具名与结果状态一行一条。
              // 部分不完整单列 partial——成功状态不吞掉「部分候选未搜索」：脱敏跳过
              // （redactionSkipped>0）与**任何**跳过分族单独存在（skips 正计数族，
              // docs/issues.md 部分查询记录项）都记 partial，默认摘要据此与详情、审计一致。
              probes.push(`${call.name}:${
                resultIsError
                  ? 'error'
                  : ((typeof result?.redactionSkipped === 'number' && result.redactionSkipped > 0) || skipFamiliesOf(result) !== undefined ? 'partial' : 'ok')
              }`);
              // §8.2 取证查询与覆盖观测（evidenceQueries／coverage／excerpt 素材）：依据登记
              // 工具不是取证（无查询词与扫描面，登记结果由 authorizationBasis 承担），不进观测；
              // 历史工具记协议状态／查询词／游标与稳定码并汇聚 seq 扫描面；本地工具记目标与成败。
              if (isBasisTool !== true) {
                if (isHistoryTool && parsed.ok === true) {
                  const response = historyResponse;
                  const status = typeof response?.status === 'string' && response.status.length > 0
                    ? response.status
                    : (resultIsError ? 'failed' : 'ok');
                  queryObserved.push({
                    tool: call.name,
                    status,
                    ...(typeof parsed.value?.query === 'string' && parsed.value.query.length > 0
                      ? { query: parsed.value.query }
                      : {}),
                    ...(response?.nextCursor !== null && response?.nextCursor !== undefined ? { cursorOpen: true } : {}),
                    ...(typeof response?.code === 'string' && response.code.length > 0 ? { code: response.code } : {}),
                    ...(status === 'exhausted' && response?.code === undefined ? { code: 'exhausted' } : {}),
                  });
                  if (response !== null && typeof response === 'object') {
                    observeSearchCoverageInto(coverageAggregates, response);
                    captureExcerptsInto(excerptOf, call.name, parsed.value, response);
                  }
                } else {
                  const query = queryWordOf(parsed.ok === true ? parsed.value : undefined);
                  // 本地工具状态全形（ok/partial/exhausted/failed）＋稳定码：failed＝执行错误
                  // 或策略拒绝（denied 无专属码时记 'denied'）；exhausted＝budget-* 到界族、
                  // 整文件扫描上限或共享返回界被拒（有正文但停止新增工作）；partial＝其余带
                  // 稳定码的受限完成（如脱敏失败换占位），以及目录 grep 部分候选跳过的受限
                  // 成功——脱敏跳过（redactionSkipped>0）与任何跳过分族（skips 正计数族，
                  // docs/issues.md 部分查询记录项）单独存在都记 partial。bindingCode
                  // 透传只读工具的结构化码。
                  const bindingCode = typeof result?.bindingCode === 'string' && result.bindingCode.length > 0 ? result.bindingCode : undefined;
                  const redactionSkipped = typeof result?.redactionSkipped === 'number' && result.redactionSkipped > 0
                    ? result.redactionSkipped
                    : undefined;
                  const skipFamilies = skipFamiliesOf(result);
                  const resultBlocked = singleOver === true || cumulativeOver === true;
                  const code = parsed.ok !== true
                    ? 'invalid-arguments'
                    : (resultBlocked
                      ? `budget-exhausted:${resultBlockedItem}`
                      : (bindingCode !== undefined ? bindingCode : (result?.denied === true ? 'denied' : undefined)));
                  const status = resultBlocked
                    ? 'exhausted'
                    : (resultIsError === true
                      ? 'failed'
                      : (bindingCode !== undefined && (bindingCode.startsWith('budget-') || bindingCode === 'whole-file-scan-limit')
                        ? 'exhausted'
                        : ((bindingCode !== undefined || redactionSkipped !== undefined || skipFamilies !== undefined) ? 'partial' : 'ok')));
                  queryObserved.push({
                    tool: call.name,
                    status,
                    ...(query !== undefined ? { query } : {}),
                    ...(code !== undefined ? { code } : {}),
                    ...(redactionSkipped !== undefined ? { redactionSkipped } : {}),
                    ...(skipFamilies !== undefined ? { skips: skipFamilies } : {}),
                  });
                }
              }
              conversation.push(
                messages.createToolResultMessage({
                  callId: call.id,
                  content: [{ type: 'text', text: resultText }],
                  isError: resultIsError,
                }),
              );
            }
            // 本轮结果全部回喂完毕：预扣成功的工具轮按实际一轮结清；预扣被拒的本轮未执行
            // 任何调用、未占用额度，不结清（实际调用与轮计量一致，§3.6）。
            if (roundReserve === undefined || roundReserve.ok === true) ledgerCall('settle', 'toolRounds', 1);
          }
        } catch (error) {
          if (attempt < REVIEW_MAX_ATTEMPTS && retryableOutcome(undefined, error) && opts?.signal?.aborted !== true) {
            if (wantDetails) failedAttempts.push({ error: errorText(error) });
            attempt += 1;
            if (wantDetails) markAttemptBoundary(details, attempt);
            continue;
          }
          if (wantDetails && failedAttempts.length > 0) details.failedAttempts = failedAttempts;
          // 计数口径（design §5.3）：他路先结算（人工先答/卡片关闭/取消/人工超时，以及人工时限环节
          // 与中止侧的回调抛错）和插件停止（停止中止桥的固定理由）引发的 abort 型 error 都不是
          // 通道故障——审查没得出结论是因为结论已不再需要。gate 用 REVIEW_SUPERSEDED 标记这类
          // 中止（停止中止按其固定理由区分措辞）；审查计时器的中止（REVIEW_TIMEOUT_ABORT_MESSAGE，
          // 慢通道，含审查环节的计时回调抛错——该路径复用同一标记，与真实超时同权计数）与非中止的
          // 有机错误照旧计数。
          const signal = opts?.signal;
          if (signal?.aborted === true
            && !(signal.reason instanceof Error && signal.reason.message === REVIEW_TIMEOUT_ABORT_MESSAGE)) {
            const suffix = error === undefined || error === REVIEW_SUPERSEDED ? '' : `：${errorText(error)}`;
            return finish(
              {
                decision: 'error',
                reason: supersededAbortReason(signal.reason, suffix),
                superseded: true,
                toolCalls,
              },
              cfg, opts, degraded.concat('superseded'), {}, traceOf(),
            );
          }
          const reason = attempt > 1 ? `attempt ${attempt}/${REVIEW_MAX_ATTEMPTS}: ${errorText(error)}` : errorText(error);
          return finish({ decision: 'error', reason, toolCalls }, cfg, opts, degraded, {}, traceOf());
        }
        // 流完整收尾后的可重试判定：供应商失败码（含 EMPTY_RESPONSE）与空输出重试；
        // max-tokens 截断（同参数必然复现）与有正文的其余结局不重试。
        payloadEmpty = finishDegraded(finishReason) === undefined
          && (typeof finalText !== 'string' || finalText.trim().length === 0);
        if (attempt < REVIEW_MAX_ATTEMPTS && retryableOutcome(finishReason, undefined, payloadEmpty) && opts?.signal?.aborted !== true) {
          if (wantDetails) {
            // 条目必须自带可观测内容：finish 摘要缺位但空输出可重试时记 error 字段，不落空对象。
            const entry = {};
            const tag = finishTag(finishReason);
            if (tag !== undefined) entry.finish = tag;
            if (payloadEmpty) entry.error = 'empty payload';
            failedAttempts.push(entry);
          }
          attempt += 1;
          if (wantDetails) markAttemptBoundary(details, attempt);
          continue;
        }
        break;
      }
      // 失败尝试摘要是回调级观测（onReview 入参；最终结局由 review 行的 reason 前缀＋finish 自述）。
      // 不在 design §8.2 词汇表内：存储白名单按设计不落盘、RPC 与客户端不可见——收集只为回调消费方。
      if (wantDetails && failedAttempts.length > 0) details.failedAttempts = failedAttempts;

      if (wantDetails && typeof finalText === 'string') details.output = finalText;

      audit({
        id: opts?.id,
        phase: 'raw',
        source: 'llm',
        model: modelId(resolution),
        tools: toolCalls,
        finish: finishTag(finishReason),
        ...(cfg?.audit?.includeRaw === true ? { reason: typeof finalText === 'string' ? finalText : '' } : {}),
      });

      const observed = { finish: finishTag(finishReason), reasoningTokens };
      const truncated = finishDegraded(finishReason);
      if (truncated !== undefined) {
        // 截断/空输出一律 fail-closed，不采信任何已解析内容（design §3.7）。
        degraded.push(truncated);
        const base = truncated === 'output-truncated' ? 'output truncated' : 'empty payload';
        const verdict = {
          decision: 'error',
          // 留痕：重试后仍是失败结局时，reason 前缀尝试进度；注入给主模型的原因同带前缀。
          reason: attempt > 1 ? `attempt ${attempt}/${REVIEW_MAX_ATTEMPTS}: ${base}` : base,
          toolCalls,
        };
        return finish(verdict, cfg, opts, degraded, observed, traceOf());
      }
      // 供应商失败结局（`finish.kind=error` 的其余失败码，重试耗尽后仍失败）：失败流不采信
      // 残留正文——供应商先返回可解析正文、再以失败收尾时，正文不是有效结论，不能由它形成
      // 允许（requirements §3.5 审查输出契约）。按故障结算，失败码进 reason 保持
      // 可辨认；EMPTY_RESPONSE 已按无响应在上一分支收敛，此处只收其余失败码。
      if (finishReason?.kind === 'error') {
        // 失败码与供应商消息都进 reason（消息截断到 200 字符，出口脱敏照常）：参数错误、额度
        // 耗尽、安全拒绝等不同失败形态保持可辨认，不折叠成同一句。
        const failureMessage = typeof finishReason.failure?.message === 'string' ? finishReason.failure.message.trim() : '';
        const base = `stream failed (${finishTag(finishReason) ?? 'error'}${failureMessage.length > 0 ? `: ${failureMessage.slice(0, 200)}` : ''})`;
        const verdict = {
          decision: 'error',
          reason: attempt > 1 ? `attempt ${attempt}/${REVIEW_MAX_ATTEMPTS}: ${base}` : base,
          toolCalls,
        };
        return finish(verdict, cfg, opts, degraded, observed, traceOf());
      }
      // 空正文正常收尾（finish 无降级码）与 EMPTY_RESPONSE 同标记（design §3.7 把
      // 「error:EMPTY_RESPONSE 或空正文」在同句定义为无响应）：两者都是「模型没给出
      // 可解析正文」，差别只在观测项（失败码 vs 正常收尾无文本块），收敛口径必须一致
      // ——同为 fail-closed 且 degraded 记 output-empty。判定与重试语义不变：空正文
      // 先按可重试类整建重试，此处只处理重试用尽后的收敛。
      if (payloadEmpty) {
        degraded.push('output-empty');
        const verdict = {
          decision: 'error',
          reason: attempt > 1 ? `attempt ${attempt}/${REVIEW_MAX_ATTEMPTS}: empty payload` : 'empty payload',
          toolCalls,
        };
        return finish(verdict, cfg, opts, degraded, observed, traceOf());
      }
      const parsed = parseAssessment(finalText);
      // 结算前 allow 兑现守卫（design §3.6 检查点4，先于依据守卫——双守卫同败时预算项名先
      // 判、依据缺失次之）：全预算口径（requirements 3.1.5——预算未耗尽＝没有任何预算项
      // 越界），账本任一项 `exceeded` 非空即否决：allow 不兑现、降级 error。不按项类别
      // 过滤——材料类与工具类实际越界同样使「预算未耗尽」条件不成立，allow 照样不兑现。检查点
      // 1-3 先行（到界即停），此处是收敛出口的第二道防线：即便前序检查被绕过（账本旁路注入
      // 越界等形态），allow 仍不结算成功。依据同时缺失时按定序以预算项名结算、依据状态如实
      // 进结算记录字段（authorizationBasis）。
      if (parsed.decision === 'allow' && ledger !== undefined && ledger !== null) {
        let vetoItems = [];
        try {
          const exceededNow = ledger.snapshot?.()?.exceeded;
          if (Array.isArray(exceededNow)) vetoItems = [...new Set(exceededNow)];
        } catch { /* 快照通道故障不构成否决（计量缺席如实观测） */ }
        if (vetoItems.length > 0) {
          for (const item of vetoItems) degraded.push(`budget-exhausted:${item}`);
          let basisMissing;
          if (basis !== undefined && basis !== null) {
            const basisCheck = basis.checkFinal({
              decision: 'allow',
              risk: parsed.risk,
              riskDefaulted: parsed.defaulted.includes('risk'),
              jsonRows: parsed.userAuthorizationBasis,
            });
            // 双守卫同败定序（§10.2，与 gate 侧承接同序）：预算项名先判进理由；依据缺失次之——状态如实进
            // authorizationBasis 结算字段，并同步落降级标记（§8.2 词汇表，观测两事实都在场）。
            if (basisCheck.ok !== true) {
              basisMissing = { status: 'missing', reason: basisCheck.reason };
              degraded.push('authorization-basis-missing');
            }
          }
          return finish(
            {
              decision: 'error',
              reason: agentT(agentLang, 'agent.budget.allowVeto').replaceAll('{items}', vetoItems.join(agentLang === 'zh' ? '、' : ', ')),
              fieldsDefaulted: parsed.fieldsDefaulted,
              defaulted: parsed.defaulted,
              toolCalls,
              ...(basisMissing !== undefined ? { authorizationBasis: basisMissing } : {}),
              budgetExceeded: vetoItems,
            },
            cfg, opts, degraded, observed, traceOf(),
          );
        }
      }
      // 允许出口的最终依据核验（design §3.2.2）：allow 且依据不可采纳（回喂补正已用过或不可用）→ 不兑现
      // ——按缺证收敛为 error（fail-closed；gate 按既有 fallback 承接），不冒充安全拒绝；
      // 依据合法时不改判，证明随判定带出（design §8.4：结算记录与审查记录留 authorizationBasis）。
      let basisOutcome;
      if (parsed.decision === 'allow' && basis !== undefined && basis !== null) {
        basisOutcome = basis.checkFinal({
          decision: 'allow',
          risk: parsed.risk,
          riskDefaulted: parsed.defaulted.includes('risk'),
          jsonRows: parsed.userAuthorizationBasis,
        });
        if (basisOutcome.ok !== true) {
          degraded.push('authorization-basis-missing');
          return finish(
            {
              decision: 'error',
              reason: agentT(agentLang, 'agent.basis.gateMissing').replaceAll('{reason}', String(basisOutcome.reason ?? 'no basis')),
              fieldsDefaulted: parsed.fieldsDefaulted,
              defaulted: parsed.defaulted,
              toolCalls,
              authorizationBasis: { status: 'missing', reason: basisOutcome.reason },
            },
            cfg, opts, degraded, observed, traceOf(),
          );
        }
      }
      // 结算点 designated 再核（design §4.5 步骤 4／§3.4）：对最终依据所引的全部 designated
      // localRef 逐 token 复核（登记关系仍在、版本一致、脚本正文哈希不变）。在审查任务体内
      // 执行——本地取证会话随任务体收尾（请求结束即 dispose，gate 侧无法再核）；结果随判定
      // 携带（designatedRecheck），gate 允许出口终检消费并落结算记录（§8.2 接口形状，摘要投影
      // 同形）。再核失败不改写判定本身——降级决定在 gate 终检统一执行（external-condition-
      // unverified）。门面缺席（直连替身）时无 designated 可言，不携带该字段。
      let designatedRecheck;
      if (parsed.decision === 'allow' && basis !== undefined && basis !== null
        && basisOutcome?.proof !== undefined && typeof basis.recheckDesignated === 'function') {
        designatedRecheck = await basis.recheckDesignated(basisOutcome.proof);
      }
      const verdict = {
        decision: parsed.decision,
        risk: parsed.risk,
        authorization: parsed.authorization,
        reason: parsed.decision === 'error' && attempt > 1
          ? `attempt ${attempt}/${REVIEW_MAX_ATTEMPTS}: ${parsed.reason}`
          : parsed.reason,
        fieldsDefaulted: parsed.fieldsDefaulted,
        // design §8.2 fieldsDefaulted 的清单形态（risk/auth/reason 子集）：随判定进 finish，落记录时按序拼接。
        defaulted: parsed.defaulted,
        toolCalls,
        ...(basisOutcome?.proof !== undefined ? { authorizationBasis: { status: 'ok', ...basisOutcome.proof } } : {}),
        ...(designatedRecheck !== undefined ? { designatedRecheck } : {}),
      };
      return finish(verdict, cfg, opts, degraded, observed, traceOf());
    } catch (error) {
      // 装配与观测通道的抛错（提示词构建、审计写入等）是确定性错误：不经重试分类，直接 fail-closed。
      const verdict = { decision: 'error', reason: errorText(error), toolCalls };
      return finish(verdict, cfg, opts, degraded, {}, traceOf());
    }
  }

  /**
   * 写审查阶段审计并补齐 `fields`；记录级 `capture` 生效标记在此落盘（取请求快照的采集档，design §8.2）。
   * @param {object} verdict - 判定。
   * @param {object} cfg - 生效配置。
   * @param {{id: string}} opts - 请求 id。
   * @param {string[]} degraded - 降级标记。
   * @param {{finish?: string, reasoningTokens?: number}} [observed] - 流末观测值。
   * @param {{startedAt?: number, context?: object, details?: object}} [trace] - 审查记录素材（design §8.2）。
   * @returns {object} 带 `fields` 的判定。
   */
  function finish(verdict, cfg, opts, degraded, observed = {}, trace = {}) {
    // 未完成原因清单去重（design §8.2 degraded 词汇表）：三源合并初值经 Set 去重，但审查期的
    // 直写点（redaction-failed、截断/空输出标记、依据缺口）与早退 concat 不查重——在判定
    // 汇合点统一再去重一次，保证审计行与记录里的每个标记恰出现一次（首现位置保留，语义不变）。
    degraded = [...new Set(degraded)];
    // 计数口径补齐（design §5.3）：取消/他路先结算/插件停止在流层可能以「正常收尾但空载荷/
    // 截断/半截正文」浮出——连接拆除不必然抛 AbortError，这类 error 判定（empty payload／
    // output truncated／解析失败）不经流层 superseded 路径，需在此补打标记，否则会被误计入
    // 断路器。补打覆盖全部判定而不止 error：与他路结算同拍「完成」的 allow/deny 同属被替代的
    // 迟到终态（design §4.5/L493——冷却计数只采用未被替代的终态），照常计数会让迟到 allow
    // 清掉连续拒绝计数、迟到 deny 反向打开冷却。与 catch 分支同口径：signal 已中止且非审查
    // 计时器中止（REVIEW_TIMEOUT_ABORT_MESSAGE 与真实超时同权计数）时补打 superseded（停止
    // 中止按其固定理由区分措辞），结论已不再需要、非通道故障、不计数；原 reason 保留为观测
    // 后缀，degraded 标记叠加。
    const finishSignal = opts?.signal;
    if (verdict.superseded !== true
      && finishSignal?.aborted === true
      && !(finishSignal.reason instanceof Error && finishSignal.reason.message === REVIEW_TIMEOUT_ABORT_MESSAGE)) {
      const suffix = typeof verdict.reason === 'string' && verdict.reason.length > 0 ? `：${verdict.reason}` : '';
      verdict = { ...verdict, superseded: true, reason: supersededAbortReason(finishSignal.reason, suffix) };
      degraded = degraded.concat('superseded');
    }
    // §8.2 防御上限裁定（design「防御上限与形态」）：引用绑定与取证查询超出固定机制常量时
    // 只裁对应部分并记降级标记（不与 hashUnavailable 混同——那是单条哈希缺席的字段级标志），
    // 标记随 fields 进审计行与记录；被裁条数在投影对象内如实计数。
    const basisRefs = Array.isArray(verdict?.authorizationBasis?.refs) ? verdict.authorizationBasis.refs : [];
    if (basisRefs.length > REF_BINDINGS_MAX && degraded.includes('ref-bindings-omitted') !== true) {
      degraded.push('ref-bindings-omitted');
    }
    const queriesObserved = Array.isArray(trace.meta?.queries) ? trace.meta.queries : [];
    if (queriesObserved.length > EVIDENCE_QUERIES_MAX && degraded.includes('evidence-queries-omitted') !== true) {
      degraded.push('evidence-queries-omitted');
    }
    const fields = verdictFields(verdict, cfg, verdict.toolCalls ?? 0, degraded, observed);
    // §8.2 结构化投影在此同步组装（单一权威，review 记录与 gate 结算记录消费同一对象）：
    // finish 时点必在请求 dispose 之前——销毁后 ref token 不可解析，绑定会退化为锚点。
    const traceMeta = trace.meta ?? {};
    const basisSummary = verdict.authorizationBasis !== undefined && verdict.authorizationBasis !== null
      ? authorizationBasisSummaryOf(verdict.authorizationBasis, {
        ...traceMeta,
        scopes: Array.isArray(traceMeta.coverageMaterial?.scopes) ? traceMeta.coverageMaterial.scopes : [],
      })
      : undefined;
    const coverageSummary = coverageSummaryOf(traceMeta.coverageMaterial, basisSummary);
    const materialScopeSummary = materialScopeSummaryOf(traceMeta.materialScopeSource, degraded);
    audit({
      id: opts?.id,
      phase: 'review',
      source: 'llm',
      decision: verdict.decision,
      risk: verdict.risk,
      auth: verdict.authorization,
      tools: verdict.toolCalls ?? 0,
      layer: fields.layer,
      model: fields.model,
      effort: fields.effort,
      finish: fields.finish,
      reasoningTokens: fields.reasoningTokens,
      degraded: fields.degraded,
      // 迟到结论观测：gate 的抢先结算路径（人工回答/人工超时/取消/人工通道关闭）都先 abort 审查信号，
      // 审查自然完成则不 abort——signal 状态就是「本结论是否迟到」的权威标记。
      late: opts?.signal?.aborted === true ? 'yes' : 'no',
      reason: verdict.reason,
    });
    // 落审查记录（design §8.2）：finish 是所有判定的唯一汇合点，在这里回调才能覆盖成功/出错/超时/降级全部路径。
    // fire-and-forget：finish 同步返回、不等待记录，回调至多调用一次——吞掉一切异常、不 await，
    // 记录通道故障绝不能改变判定结果或返回时序。
    // 摘要脱敏（§3.5.1）在收尾界批量执行：finish 保持同步返回，记录回调在隔离脱敏完成后异步触发。
    const endedAt = Date.now();
    try {
      const context = trace.context ?? {};
      const meta = trace.meta ?? {};
      const lang = agentLangOf(cfg);
      // 记录级 capture 生效标记（design §8.2/§8.5.1）：取本请求快照的采集档，早退与装配抛错路径同样携带——
      // 它是详情缺段分派「未开启全文采集」的唯一可靠依据，防止从全文缺失反推配置。
      const captureEffective =
        cfg?.ui?.trace?.capture === 'off' || cfg?.ui?.trace?.capture === 'full' ? cfg.ui.trace.capture : 'summary';
      /** 摘要字段的统一口径（design §8.2）：先收尾界脱敏，再按 context.maxEntryBytes 保留首尾；任一字段被裁剪即置 truncated。 */
      const summarizeTargets = [
        ['reason', typeof verdict.reason === 'string' ? verdict.reason : ''],
        ['subject', meta.subject],
        ['evidence', meta.evidence],
        ['trusted', meta.trusted],
        ['pending', meta.pending],
        ['probes', meta.probes !== undefined && meta.probes.length > 0 ? meta.probes.join('\n') : undefined],
      ].filter(([, value]) => typeof value === 'string' && value.length > 0);
      // §8.2 evidenceQueries 的裁前清单：查询词（模型提供／本地工具目标）在收尾界与摘要字段
      // 并入同一脱敏批（互斥键 q0…），随后按 EXCERPT_MAX_BYTES 保首尾截断、截断另标；
      // 条数在 finish 侧已按 EVIDENCE_QUERIES_MAX 裁定（被裁部分只计数不保留）。
      const queriesRaw = queriesObserved.slice(0, EVIDENCE_QUERIES_MAX);
      const queriesOmitted = Math.max(0, queriesObserved.length - queriesRaw.length);
      const queryTargets = queriesRaw
        .map((entry, index) => ({ index, text: typeof entry?.query === 'string' && entry.query.length > 0 ? entry.query : null }))
        .filter((item) => item.text !== null);
      // 记录回调优先取请求级覆盖（index 传入请求入口的快照存储，design §8.2 在飞请求配置快照）；
      // 未传时用构造期回调（直测路径）。两条路径的 entry 形状完全一致。
      const recordReview = opts?.onReview ?? onReview;
      void (async () => {
        try {
          let anyTruncated = false;
          const summarizeOf = (key, text) => {
            const clipped = clipKeepEnds(text, cfg?.context?.maxEntryBytes);
            if (clipped.truncated) anyTruncated = true;
            return clipped.text;
          };
          const texts = new Map();
          let recordDegraded = fields.degraded;
          if (summarizeTargets.length > 0 || queryTargets.length > 0) {
            const patterns = cfg?.context?.redactPatterns;
            if (Array.isArray(patterns) && patterns.length > 0) {
              const batch = await redactAll(
                {
                  items: [
                    ...summarizeTargets.map(([key, text]) => ({ id: key, text })),
                    ...queryTargets.map((item) => ({ id: `q${item.index}`, text: item.text })),
                  ],
                  patterns,
                },
                { budgetMs: 1000, meta: { finalize: true, correlation: `review-record:${opts?.id ?? '-'}` } },
              );
              let redactionFailed = false;
              let redactionAmbiguous = false;
              for (const item of batch.items) {
                if (item.ok === true) texts.set(item.id, item.text);
                else if (item.code === REDACTION_AMBIGUOUS) {
                  // 降级词按稳定码区分（design §4.6 词汇表）：边界歧义≠执行失败。
                  texts.set(item.id, redactionPlaceholder(item.code));
                  redactionAmbiguous = true;
                } else {
                  texts.set(item.id, redactionPlaceholder(item.code));
                  redactionFailed = true;
                }
              }
              // 拼接去重：两词分别查重——审查期已落过同词（送模遮蔽失败）时不再重复叠加
              //（recordDegraded 是逗号/加号混合的多值串，按分隔符拆开查重）。
              const seenMarks = recordDegraded.split(/[,+]/u);
              for (const [hit, mark] of [[redactionFailed, REDACTION_FAILED], [redactionAmbiguous, REDACTION_AMBIGUOUS]]) {
                if (hit !== true || seenMarks.includes(mark) === true) continue;
                recordDegraded = recordDegraded === 'none' ? mark : `${recordDegraded}+${mark}`;
                seenMarks.push(mark);
              }
            } else {
              for (const [key, text] of summarizeTargets) texts.set(key, text);
              for (const item of queryTargets) texts.set(`q${item.index}`, item.text);
            }
          }
          recordReview?.({
            ...context,
            kind: 'review',
            approvalId: context.approvalId ?? opts?.id,
            startedAt: trace.startedAt,
            endedAt,
            reviewMs: Number.isFinite(trace.startedAt) ? Math.max(0, endedAt - trace.startedAt) : undefined,
            queueMs: meta.queueMs,
            decision: verdict.decision,
            model: fields.model,
            effort: fields.effort,
            layer: fields.layer,
            attempts: meta.attempts ?? 0,
            // 宿主用量里审查循环当前只读思维链 token（与审计 reasoningTokens 同源），没有就省略该字段。
            tokens: Number.isFinite(observed.reasoningTokens) ? observed.reasoningTokens : undefined,
            reason: summarizeOf('reason', texts.get('reason') ?? ''),
            risk: verdict.risk,
            auth: verdict.authorization,
            fieldsDefaulted: Array.isArray(verdict.defaulted) ? verdict.defaulted.join(',') : '',
            subject: texts.has('subject') ? summarizeOf('subject', texts.get('subject')) : undefined,
            evidence: texts.has('evidence') ? summarizeOf('evidence', texts.get('evidence')) : undefined,
            // 可信块摘要与补取结果（design §8.2）：backfill 为结构化摘要串（纯观测值，无秘密形态，不裁剪）。
            trusted: texts.has('trusted') ? summarizeOf('trusted', texts.get('trusted')) : undefined,
            // 待处理输入分节摘要（design §3.2.2 queue 行）：与 trusted 同脱敏＋裁剪管线——
            // 竞速撤销的复盘面，空分节不占字段。
            pending: texts.has('pending') ? summarizeOf('pending', texts.get('pending')) : undefined,
            backfill: meta.backfill,
            probes: texts.has('probes') ? summarizeOf('probes', texts.get('probes')) : undefined,
            tools: verdict.toolCalls ?? 0,
            capture: captureEffective,
            // 采集计划控制字段（design §8.2）：capture/maxBytes 取本请求快照，记录回调透传给请求入口的
            // 快照存储——在飞请求的采集档不被后续配置改写；本字段不落盘（存储白名单之外，落盘前剥离）。
            tracePlan: {
              capture: captureEffective,
              ...(Number.isFinite(cfg?.ui?.trace?.maxBytes) ? { maxBytes: cfg.ui.trace.maxBytes } : {}),
            },
            // 可复盘最小集（design §8.2 默认摘要合同，requirements §7.1「默认摘要必须保留
            // 结论、理由与必要证据」）：来源轮次概要、授权模式与账本用量摘要——计数与枚举、
            // 不涉原文（与 backfill 同为纯观测值，不经文本脱敏管线、不裁剪），随存储白名单
            // 在全部采集档落盘；依据结论与复核结论见下（各有条件在场）。
            evidenceSources: meta.evidenceSources,
            authorizationMode: meta.authorizationMode,
            budgetUsage: budgetUsageSummaryOf(meta.budgetUsage),
            degraded: recordDegraded,
            configTag: configTagOf(cfg),
            policyTag: `${lang}:${typeof prompt.tenantPolicyDigest === 'function' ? prompt.tenantPolicyDigest(lang) : 'missing'}`,
            // 历史工具观测（§3.2.4）：回调级字段——记录存储白名单未含、落盘前剥离，
            // onReview 消费方经此取 scope 签发明细与委派链不足信息（落盘只有 evidenceSources 摘要）。
            history: meta.history,
            // 允许依据核验结论（依据核验＋结算记录，design §8.2 投影单一权威）：随判定进记录——
            // status/basis/effect/registeredBy 与缺口原因 reason，refs 落逐条身份绑定（旧计数
            // 形态只按旧记录兼容读取）；deny/error 不要求（undefined 不落）。返回给 gate 的判定
            // 携带同一投影对象，结算记录与审查记录同构。
            ...(basisSummary !== undefined ? { authorizationBasis: basisSummary } : {}),
            // designated 结算再核结果（design §4.5 步骤 4／§8.2 designatedRecheck 合同形状）：
            // 审查侧在允许出口逐 token 重读的结论随判定进记录——模型 allow 被终检降级时，
            // 审查行保留结构化再核结果（降级词汇与结算行的同形结果由 gate 侧落），两行合并
            // 可复盘「allow→再核失败→降级→交人工」全形态；deny/error 不执行再核（不落）。
            ...(verdict.designatedRecheck !== undefined ? { designatedRecheck: verdict.designatedRecheck } : {}),
            // 取证查询观测（design §8.2）：查询词出口脱敏（收尾界批）后按固定字节界保首尾截断；
            // 空数组如实落（审查未发起取证工具调用）；被防御上限裁掉的部分只计数（queriesOmitted）。
            evidenceQueries: queriesRaw.map((entry, index) => {
              if (typeof entry?.query !== 'string' || entry.query.length === 0) return { ...entry };
              const clipped = clipKeepEnds(texts.get(`q${index}`) ?? entry.query, EXCERPT_MAX_BYTES);
              return { ...entry, query: clipped.text, ...(clipped.truncated ? { queryTruncated: true } : {}) };
            }),
            ...(queriesOmitted > 0 ? { evidenceQueriesOmitted: queriesOmitted } : {}),
            // 查询覆盖与材料范围投影（design §8.2）：纯标识与枚举（扫描区间并集、版本串、封存
            // 次序），不经文本脱敏管线；门面缺面（直连替身）的 materialScope 不落字段。
            coverage: coverageSummary,
            ...(materialScopeSummary !== undefined ? { materialScope: materialScopeSummary } : {}),
            // 允许前复核结论（design §8.2 evidenceVersion/freshness 概念的旧形态）：
            // revalidated 等字段属旧记录／非生产直连兼容——verdict 携带时透传（revalidated
            // 次数、revalidateBaseline 基线回退标记、revalidateFailed 失败形态）；当前生产
            // 路径固定范围封存后不重判，这些字段不再产生（记录 schema 保留兼容读取）。
            ...(Number.isFinite(verdict.revalidated) ? { revalidated: verdict.revalidated } : {}),
            ...(verdict.revalidateBaseline !== undefined ? { revalidateBaseline: verdict.revalidateBaseline } : {}),
            ...(verdict.revalidateFailed !== undefined ? { revalidateFailed: verdict.revalidateFailed } : {}),
            ...(anyTruncated ? { truncated: true } : {}),
            ...trace.details,
          });
        } catch {
          // 记录回调抛错＝观测范围故障：吞掉，审批主流程照常返回。
        }
      })();
    } catch {
      // 记录回调抛错＝观测范围故障：吞掉，审批主流程照常返回。
    }
    return {
      ...verdict,
      // 依据结论按投影返回（design §8.2 单一权威）：gate 的状态检查读 status，结算记录
      // extra 携带本对象——与审查记录同构；missing 形状不变（status/reason）。
      ...(basisSummary !== undefined ? { authorizationBasis: basisSummary } : {}),
      degraded: fields.degraded,
      fields,
      // 结算记录（gate）要用的观测值：排队等待时长随判定一起返回（尝试次数已在审查记录里）。
      queueMs: Number.isFinite(opts?.queueMs) ? Math.max(0, Math.round(opts.queueMs)) : undefined,
    };
  }

  return { review };
}

/**
 * 解析模型给出的工具参数；失败不抛出，交由调用方回喂错误结果（I7）。
 * @param {unknown} raw - 原始 JSON 字符串。
 * @returns {{ok: true, value: object} | {ok: false, error: string}} 解析结果。
 */
export function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { ok: false, error: 'empty arguments' };
  try {
    const value = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'arguments is not a JSON object' };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/**
 * 执行一次只读工具；实现抛错时收敛为错误结果，保证工具循环继续。
 * @param {{run: Function}} tools - 只读工具集。
 * @param {string} name - 工具名。
 * @param {object} args - 参数。
 * @param {AbortSignal} [signal] - 取消信号。
 * @param {string} [lang='en'] - 回喂文案语言（缺省 en＝schema 默认）。
 * @returns {Promise<{text: string, isError: boolean, bindingCode?: string, denied?: boolean}>}
 *   回喂文本与结构化稳定码（bindingCode＝只读工具的绑定/到界族稳定码；denied＝策略拒绝）。
 */
async function runTool(tools, name, args, signal, lang = 'en') {
  try {
    const result = await tools.run(name, args, signal);
    return {
      text: typeof result?.text === 'string' ? result.text : '',
      isError: result?.isError === true,
      ...(typeof result?.bindingCode === 'string' && result.bindingCode.length > 0 ? { bindingCode: result.bindingCode } : {}),
      ...(result?.denied === true ? { denied: true } : {}),
      // 目录 grep 部分不完整的结构化计数：随结果透传供 probes／evidenceQueries 投影。
      ...(typeof result?.redactionSkipped === 'number' && result.redactionSkipped > 0
        ? { redactionSkipped: result.redactionSkipped }
        : {}),
      ...(result?.skips !== null && typeof result?.skips === 'object' ? { skips: result.skips } : {}),
    };
  } catch (error) {
    return { text: agentT(lang, 'tool.execFailed').replaceAll('{name}', name).replaceAll('{error}', errorText(error)), isError: true };
  }
}

/**
 * 送审对象 subject 取材的单一权威在 `lib/record-fields.js`（`subjectText`），与 gate 结算记录共用。
 */

/**
 * 渲染审计用的 `provider/model`。
 * @param {{provider?: string, model?: string}} resolution - 模型解析结果。
 * @returns {string | undefined} 标识。
 */
function modelId(resolution) {
  return resolution?.provider === undefined ? undefined : `${resolution.provider}/${resolution.model}`;
}

/**
 * @param {unknown} error - 捕获值。
 * @returns {string} 单行文本（Error 取 message，其余取 String，均不含堆栈）。
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
