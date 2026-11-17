/**
 * dsh-approve-for-me — 专用历史工具协议（design §3.2.4）。
 *
 * 面向独立 reviewer 的三个只读历史工具（history_search / history_read / history_context）
 * 的协议校验与执行层。工具只消费**已授予**的 scope：scope 是插件随机签发的不透明
 * token，绑定 reviewId、视图版本与请求生命周期，不能跨请求、旁支或旧视图复用——
 * 复用返回 stale。宿主日志访问由注入的视图适配器承担（`grantScope(view)`），本模块
 * 不读磁盘、不触网络；返回正文在送出边界脱敏（design §3.2.4 惰性送出边界）——三个
 * 返回通道对本页入选条目**一次批量**脱敏（一次批量调用，内部按 1 MiB 输入上限分成
 * 若干串行隔离作业，注入的批量通道承载），
 * 失败换占位不回原文；同事件的脱敏结果按 scope 条目分桶缓存（键 seq＋inputIndex，
 * 同事件跨工具复用＝单次脱敏），请求结束 `dispose()` 随 scope 清空。
 *
 * 统一响应 `{status, scope, evidenceVersion, items, coverage, nextCursor, usage}`；
 * status 闭集 ok/no-match/partial/disabled/unavailable/failed/exhausted/stale/cancelled；
 * 参数错误 failed＋`code='invalid-arguments'|'invalid-offset'`，与读取失败区分。
 * coverage 如实写已扫描范围与是否到起止，未知计数为 null；能继续的不足不冒充结束。
 * 计量并入共享账本由注入的账本按批预扣-结清承担（§3.6：首批被拒＝零进展 exhausted、
 * 中途被拒＝partial＋游标、结清越界＝exhausted 失败）；usage 只作观测上报。
 *
 * 强制约束（§3.2.4）：参数一律 JSON 对象且未知字段拒绝；数值一律非负安全整数；
 * query 不解释正则、不执行表达式；ref 由本层签发与回收（绑定内容哈希与原始事件
 * 定位），不依赖模型自行填写 source/turn；请求结束 `dispose()` 清空游标与 ref 注册。
 * 自产结果说明（detail）按请求语言渲染（design §7.5）：键登记在 agent-texts 的
 * `hist.*` 命名空间，拼入正文的截断标注经模块内两语表（`TRUNCATION_NOTES`）渲染；协议
 * 字段与用户原文不翻译。
 * @module dsh-approve-for-me/history-tools
 */
import { agentT } from './agent-texts.js';
import { redactionPlaceholder } from './isolation.mjs';
import { REDACTION_AMBIGUOUS } from './redaction-ambiguity.mjs';

/** 工具名闭集（§3.2.4 表）。 */
export const HISTORY_TOOLS = Object.freeze(['history_search', 'history_read', 'history_context']);

/**
 * 事件来源类别固定枚举：适配器事件 kind 按此映射过滤。`agent`（子代理消息）、
 * `delegation-brief`（委派会话初始派单正文，design §3.2.1——非授权类别）与
 * `unknown`（来源缺失或未经正面判定）是合法类别——闭集校验拒绝的是**模型入参**里的
 * 未知枚举值，适配器事件携带 unknown/delegation-brief 不算违规（可检索、可作证据）。
 */
export const HISTORY_SOURCE_KINDS = Object.freeze(['user', 'delegation-brief', 'assistant', 'developer', 'tool', 'system', 'plugin', 'agent', 'unknown']);

/** 响应状态闭集（§3.2.4）。 */
export const HISTORY_STATUSES = Object.freeze([
  'ok', 'no-match', 'partial', 'disabled', 'unavailable', 'failed', 'exhausted', 'stale', 'cancelled',
]);

/** read 分段默认与上限（§3.2.4：默认 16 KiB、最多 64 KiB）。 */
const READ_DEFAULT_BYTES = 16 * 1024;
const READ_MAX_BYTES = 64 * 1024;

/** search 每页条数默认与上限（§3.2.4：默认 20、范围 1–100）。 */
const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 100;

/** context 邻域默认与每次合计上限（§3.2.4：默认各 5、合计最多 100 事件）。 */
const CONTEXT_SPAN_DEFAULT = 5;
const CONTEXT_SPAN_MAX = 100;

/** query 字面文本上限（§3.2.4：最多 4096 UTF-8 字节；空串允许＝列举）。 */
const QUERY_MAX_BYTES = 4096;

/** 搜索摘要片段（snippet）字节预算：片段非全文，取脱敏正文首部有界截取（与命中位置无关）。 */
const SNIPPET_MAX_BYTES = 256;

/** search 每页返回字节预算（snippet 合计；触界即 partial＋游标，§3.2.4 单次返回界）。 */
const SEARCH_PAGE_MAX_BYTES = 16 * 1024;

/** context 每页返回字节预算（正文合计；触界即 partial＋游标续页）。 */
const CONTEXT_PAGE_MAX_BYTES = 64 * 1024;

/** 单请求累计返回字节界（§3.2.4 累计返回有界；到界＝exhausted，游标不再续发）。 */
const HISTORY_TOTAL_MAX_BYTES = 4 * 1024 * 1024;

/** 同一请求允许登记的 ref 与游标上限（防注册表无界增长；请求结束清空）。 */
const REGISTRY_MAX = 4096;

/** 扫描批大小（§3.6 按批预扣-结清）：每批先预扣 scannedEvents 再迭代、批毕按实际结清；
 *  首批被拒＝零进展 exhausted，中途被拒＝partial＋游标，结清越界＝exhausted 失败。 */
const SCAN_BATCH_EVENTS = 128;

/** 区间展示上界（§3.2.2 补齐回喂）：coverage 与错误回喂至多 16 段，超出截断并标注——
 *  只作展示，不改动记账条目本身。 */
const RANGES_DISPLAY_MAX = 16;

/**
 * 已送达区间并集（§3.2.2 补齐回喂）：升序合并重叠／相邻区间。纯函数，只作展示与
 * 缺口计算的数据准备——不改动送达账本条目本身（判定仍以账本原值经 rangeCovered 执行）。
 * @param {{start: number, end: number}[]} ranges - 区间数组（允许乱序／重叠）。
 * @returns {{start: number, end: number}[]} 合并后的升序并集副本。
 */
export const mergeRangesOf = (ranges) => {
  const sorted = (Array.isArray(ranges) ? ranges : [])
    .filter((range) => range !== null && typeof range === 'object'
      && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.end > range.start)
    .map((range) => ({ start: range.start, end: range.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
};

/**
 * 缺失区间（§3.2.2 补齐回喂）：已合并并集对 [0, totalBytes) 的补集（补齐即空数组）。
 * @param {{start: number, end: number}[]} delivered - 已合并的已送达区间（升序）。
 * @param {number} totalBytes - 事件总字节数（脱敏后口径）。
 * @returns {{start: number, end: number}[]} 缺失区间数组（升序）。
 */
export const missingRangesOf = (delivered, totalBytes) => {
  const total = Number.isSafeInteger(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  const missing = [];
  let cursor = 0;
  for (const range of mergeRangesOf(delivered)) {
    if (range.start > cursor) missing.push({ start: cursor, end: Math.min(range.start, total) });
    cursor = Math.max(cursor, range.end);
    if (cursor >= total) return missing;
  }
  if (cursor < total) missing.push({ start: cursor, end: total });
  return missing;
};

/**
 * 展示裁剪（§3.2.2 补齐回喂）：区间数组至多 RANGES_DISPLAY_MAX 段，超出保留前段并标注。
 * @param {{start: number, end: number}[]} ranges - 已合并区间数组。
 * @returns {{ranges: {start: number, end: number}[], truncated: boolean}} 裁剪结果。
 */
const displayRangesOf = (ranges) => {
  const merged = mergeRangesOf(ranges);
  if (merged.length <= RANGES_DISPLAY_MAX) return { ranges: merged, truncated: false };
  return { ranges: merged.slice(0, RANGES_DISPLAY_MAX), truncated: true };
};

/** UTF-8 字节长度（TextEncoder 单例复用）。 */
const encoder = new TextEncoder();
const utf8BytesOf = (text) => encoder.encode(text);

/**
 * 非负安全整数判定（§3.2.4：参数数值一律非负安全整数）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否非负安全整数。
 */
const isCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * 拒绝未知字段的严格对象校验（§3.2.4：未知字段拒绝）。
 * @param {unknown} args - 工具入参。
 * @param {string[]} known - 已知字段名。
 * @returns {{ok: true, value: Record<string, unknown>} | {ok: false, field: string}} 归一结果或违规字段。
 */
function strictArgs(args, known) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return { ok: false, field: 'args' };
  const value = {};
  for (const key of Object.keys(args)) {
    if (!known.includes(key)) return { ok: false, field: key };
    value[key] = args[key];
  }
  return { ok: true, value };
}

/**
 * 拼入送出正文的截断标注（模块内两语表）：snippet 省略标注与邻域单条超界截断指引，按请求
 * 语言渲染（design §7.5——与 `agentT` 的 `hist.*` 键同一两语纪律；en 为缺省回落，与
 * agentLangOf 方向一致）。工具名（history_read）、协议标记与用户原文保真不译。
 */
const TRUNCATION_NOTES = Object.freeze({
  en: Object.freeze({
    snippetTrimmed: '…(trimmed)',
    contextTruncated: '…(truncated; use history_read)',
  }),
  zh: Object.freeze({
    snippetTrimmed: '…（已截断）',
    contextTruncated: '…（已截断；全文用 history_read 分页读取）',
  }),
});

/**
 * 创建历史工具集。一次审批一个实例：scope、ref 与游标都绑定该请求生命周期。
 * @param {object} deps - 注入点。
 * @param {string} deps.reviewId - 审批请求稳定 id（游标与 scope 绑定值之一）。
 * @param {() => number} [deps.now] - 时钟注入（默认 Date.now）。
 * @param {() => string} [deps.randomId] - 随机 token 生成器（默认 crypto.randomUUID）。
 * @param {(bytes: Uint8Array) => string} [deps.sha1Of] - 字节 SHA-1（ref 内容哈希绑定）。
 * @param {(texts: string[]) => Promise<string[]>} [deps.redactBatch] - 送出边界页批脱敏通道
 *   （§3.2.4：每页入选条目一次批量脱敏，内部按 1 MiB 输入上限分成若干串行隔离作业；
 *   返回与输入对齐的脱敏或占位文本数组，不回原文）。缺席（直调／测试形态）＝原文即送出面，返回通道同步完成。
 * @param {string} [deps.lang] - 结果说明语言（design §7.5：装配层注入请求快照的
 *   `language.agent`；缺省按 en 回落，与 agentLangOf 对缺失配置的回落一致）。
 * @param {(usage: object) => void} [deps.onUsage] - 计量观测上报（§3.6；仅观测——扫描量
 *   的账本落账由本层按批预扣-结清承担，装配层不得对 scannedEvents 重复落账）。
 * @param {object} [deps.budget] - 共享账本（§3.6 扫描量按批预扣-结清；缺省不预扣不阻断）。
 * @param {() => void} [deps.onScanExhausted] - 扫描预算停止上报（首批被拒／中途被拒／
 *   结清越界时调用一次；装配层据此推降级标记与账本未完成原因）。
 * @returns {{tools: object, grantScope: Function, dispose: Function, describe: Function}} 工具集。
 */
export function createHistoryToolkit(deps = {}) {
  const reviewId = typeof deps.reviewId === 'string' && deps.reviewId.length > 0 ? deps.reviewId : '';
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomId =
    typeof deps.randomId === 'function'
      ? deps.randomId
      : () => (globalThis.crypto?.randomUUID?.() ?? `${now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  const sha1Of =
    typeof deps.sha1Of === 'function'
      ? deps.sha1Of
      : (bytes) => {
          throw new Error('sha1Of not provided');
        };
  // 送出边界页批脱敏通道（§3.2.4 惰性送出边界）：在场时三个返回通道对本页入选条目一次
  // 批量脱敏（一次批量调用，内部按 1 MiB 输入上限分成若干串行隔离作业，条目不跨作业
  // 拆分）并按 scope 条目分桶缓存送出体；缺席（直调／测试形态）＝
  // 原文即送出面，返回通道保持同步完成。通道不拒收、逐条返回脱敏或占位文本是装配层
  // 适配层的职责；本层对通道故障另持占位回退，任何路径不回原文。
  const redactBatch = typeof deps.redactBatch === 'function' ? deps.redactBatch : null;
  const onUsage = typeof deps.onUsage === 'function' ? deps.onUsage : () => {};
  // 结果说明语言（design §7.5 自产说明按请求语言生成）：装配层注入请求快照的 language.agent
  // （agentLangOf 结果）；缺省 en＝agentLangOf 对缺失配置的同一回落方向，直测保持既有英文断言。
  const lang = deps.lang === 'zh' ? 'zh' : 'en';
  /** 带参 detail 渲染：agentT 取 `hist.*` 键并替换 `{占位符}`（缺键抛错纪律不变）。 */
  const detail = (key, params) => {
    let text;
    try {
      text = agentT(lang, key);
    } catch (error) {
      throw new Error(`history detail key missing: ${key} (${String(error?.message ?? error)})`);
    }
    if (params !== undefined && params !== null) {
      for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  };
  // §3.6 共享账本（可选注入）：扫描事件按批预扣-结清——首批被拒＝零进展 exhausted、
  // 中途被拒＝partial＋游标续页、结清越界＝exhausted 失败（不回裁）。账本缺席＝不预扣
  // 不阻断，扫描行为与现状一致；通道故障恒放行（观测通道故障不改变工具结果）。
  const budget = deps.budget !== null && typeof deps.budget === 'object'
    && typeof deps.budget.reserve === 'function' && typeof deps.budget.settle === 'function'
    ? deps.budget
    : null;
  const onScanExhausted = typeof deps.onScanExhausted === 'function' ? deps.onScanExhausted : () => {};
  const scanReserve = (n) => {
    if (budget === null) return { ok: true };
    try {
      return budget.reserve('scannedEvents', n);
    } catch {
      return { ok: true };
    }
  };
  const scanSettle = (n) => {
    if (budget === null) return { ok: true };
    try {
      return budget.settle('scannedEvents', n);
    } catch {
      return { ok: true };
    }
  };
  /** 任一扫描预算停止都上报装配层（推降级标记与账本未完成原因；观测通道故障不外抛）。 */
  const reportScanExhausted = () => {
    try {
      onScanExhausted();
    } catch { /* 观测通道故障不改变工具结果 */ }
  };
  /** 预扣被拒的三元组说明（请求量／剩余量／上限，§3.6 稳定失败说明；evidence.maxScannedEvents 为协议键保持原值）。 */
  const scanRefusedDetail = (grant) => {
    const limit = typeof grant.limit === 'number' ? grant.limit : 'unknown';
    const remaining = typeof grant.limit === 'number' && typeof grant.basis === 'number'
      ? Math.max(0, grant.limit - grant.basis)
      : 0;
    return detail('hist.budgetRefused', { asked: grant.asked, remaining, limit });
  };
  /** 结清越界说明（实际落账总量超过上限，§3.6 不回裁成成功页）。 */
  const scanExceededDetail = (settled) => detail('hist.budgetExceeded', { used: settled.used ?? 'unknown', limit: settled.limit ?? 'unknown' });
  /**
   * 批预扣（§3.6 按批预扣）：整批被拒时按「上限−已占」的剩余量缩批重试一次——剩余量
   * 即可完成的部分进度（partial＋游标续页）；零余量（或中止／已越界形态无基准可算）才
   * 真拒绝。批大小＝实际预扣量，调用方只迭代已预扣的量。
   * @param {number} n - 期望批大小。
   * @returns {{granted: number} | {refused: object}} 预扣结果。
   */
  const reserveScanBatch = (n) => {
    const first = scanReserve(n);
    if (first.ok === true) return { granted: n };
    const limit = typeof first.limit === 'number' ? first.limit : undefined;
    const basis = typeof first.basis === 'number' ? first.basis : undefined;
    if (limit === undefined || basis === undefined) return { refused: first };
    const remaining = Math.max(0, limit - basis);
    if (remaining < 1) return { refused: first };
    const retry = scanReserve(Math.min(n, remaining));
    if (retry.ok !== true) return { refused: first };
    return { granted: Math.min(n, remaining) };
  };
  // 可用性三态（§3.2.4）：enabled=false → disabled；注入信号已中止 → cancelled；
  // 累计返回到界 → exhausted（到界后停止新增返回，不冒充任何完成态）。
  const disabled = deps.enabled === false;
  const signal = deps.signal !== null && typeof deps.signal === 'object' ? deps.signal : null;
  let totalReturnedBytes = 0;

  /** scope token → 已授予视图（含 evidenceVersion 与事件访问面）。 */
  const scopes = new Map();
  /** ref token → {scopeKey, seq, sha1, evidenceVersion, safeBytes?, totalBytes?}（绑定内容哈希与原始事件）。 */
  const refs = new Map();
  /** 游标 token → {tool, scopeKey, queryNorm, evidenceVersion, position}。 */
  const cursors = new Map();
  /** 送达账本（design §3.2.2 整事件记账）：送达键 → 已送达区间数组——history_read 的
   *  实际返回区间并集，`record_authorization_basis` 据此认定 [0,totalBytes) 完整送达。
   *  逐输入条目（§3.2.2 同 seq 多条插入消息）各条正文独立记账（键含 inputIndex），
   *  互不并成同一送达区间——否则一条的完整送达会冒充另一条。 */
  const deliveries = new Map();
  /** 已列举条目集（design §3.2.2「已提供」三通道之一）：送达键（`deliveryKeyOf`：
   *  普通事件 `scope#seq`、逐输入条目 `scope#seq#inputIndex`）→ true——search/context
   *  结果列出（＝对该条目签发过 ref）即算已列举，供引用后可信变更的提供核验。
   *  列举按**逐输入条目**记账：对某条目签发 ref 只把该 (seq,inputIndex) 记为已列举，
   *  不使同事件其他条目取得已列举状态（§3.2.2 一条输入的提供不覆盖同事件其余输入）。 */
  const listedKeys = new Map();
  /**
   * 送达账本键：普通事件＝`scope#seq`；逐输入条目＝`scope#seq#inputIndex`
   * （§3.2.2 逐输入投影——同 seq 多条各自独立记账）。
   * @param {string} scopeKey - scope token。
   * @param {number} seq - 事件 seq。
   * @param {number | undefined} [inputIndex] - 逐输入条目下标（普通事件缺席）。
   * @returns {string} 账本键。
   */
  const deliveryKeyOf = (scopeKey, seq, inputIndex = undefined) => (Number.isSafeInteger(inputIndex)
    ? `${scopeKey}#${seq}#${inputIndex}`
    : `${scopeKey}#${seq}`);
  let disposed = false;

  /**
   * 无 scope 早期出口的统一响应（参数错误/陈旧 token/三态）：usage 照常计量上报。
   * @param {string} status - 状态。
   * @param {object} [extra] - 其余字段。
   * @returns {object} 响应。
   */
  const bare = (status, extra = {}) => {
    const usage = { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0, ...(extra.usage ?? {}) };
    onUsage(usage);
    return {
      status,
      scope: typeof extra.scope === 'string' ? extra.scope : '',
      evidenceVersion: extra.evidenceVersion ?? null,
      items: extra.items ?? [],
      coverage: extra.coverage ?? null,
      nextCursor: extra.nextCursor ?? null,
      usage,
      ...(extra.code !== undefined ? { code: extra.code } : {}),
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
    };
  };

  /**
   * 请求级可用性检查：disabled/cancelled/exhausted 到界即停（不新增任何返回）。
   * @returns {object|null} 拦截响应（null＝放行）。
   */
  const availabilityGate = () => {
    if (disabled) return bare('disabled', { detail: detail('hist.disabled') });
    if (signal !== null && signal.aborted === true) return bare('cancelled', { detail: detail('hist.cancelled') });
    if (totalReturnedBytes >= HISTORY_TOTAL_MAX_BYTES) {
      return bare('exhausted', { detail: detail('hist.totalBudget', { n: HISTORY_TOTAL_MAX_BYTES }) });
    }
    return null;
  };

  /**
   * 视图接口运行时核对（适配器契约；不满足即 unavailable，不猜）。
   * @param {object} view - 视图适配器。
   * @returns {boolean} 是否可用。
   */
  const viewUsable = (view) =>
    view !== null && typeof view === 'object'
    && typeof view.evidenceVersion === 'string' && view.evidenceVersion.length > 0
    && typeof view.events === 'function' && typeof view.readAt === 'function';

  /**
   * 签发不透明 scope token 并登记视图（来源适配层 `lib/history-sources.js` 调用）。
   * @param {object} view - 视图适配器（`{evidenceVersion, events(), readAt(seq), describe()}`）。
   * @param {string} [sessionId] - 所属会话 id（提供核验按会话呈现缺失项；缺省仅按 scope）。
   * @returns {string} scope token。
   */
  const grantScope = (view, sessionId) => {
    if (disposed) throw new Error('history toolkit disposed');
    if (!viewUsable(view)) throw new Error('history view adapter contract violated');
    const token = `hs_${randomId()}`;
    // 送出体缓存按 scope 条目分桶（§3.2.4：键 seq＋inputIndex 只在 scope 内定位，
    // 跨 scope 同 seq 不串用）；请求结束 dispose 随 scopes 一并清空。sendStates 同键
    // 存逐行脱敏状态（同步可查——覆盖记账三分与登记面不可补标注的数据源，design §3.2.2）。
    scopes.set(token, { view, grantedAt: now(), sendBodies: new Map(), sendStates: new Map(), ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}) });
    return token;
  };

  /**
   * 按注入视图构造事件快照（升序 seq；适配器负责分批让出，本层只迭代）。
   * 视图按 scope 冻结签发、内容不变，快照随 scope 条目缓存一次。
   * @param {object} entry - scope 条目。
   * @returns {object[]} 事件数组。
   */
  const snapshotOf = (entry) => {
    if (entry.snapshot === undefined) {
      const events = [];
      for (const event of entry.view.events()) {
        if (event === null || typeof event !== 'object') continue;
        if (!isCount(event.seq)) continue;
        events.push(event);
      }
      events.sort((a, b) => a.seq - b.seq);
      entry.snapshot = events;
    }
    return entry.snapshot;
  };

  /**
   * 基础响应骨架（scope/evidenceVersion/usage 统一携带）。
   * @param {string} scope - scope token 原样回显。
   * @param {object} scopeEntry - 已授予条目。
   * @param {Partial<object>} rest - 其余字段。
   * @returns {object} 响应。
   */
  const respond = (scope, scopeEntry, rest) => {
    const usage = { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0, ...(rest.usage ?? {}) };
    totalReturnedBytes += usage.returnedBytes;
    const response = {
      status: rest.status,
      scope,
      evidenceVersion: scopeEntry.view.evidenceVersion,
      items: rest.items ?? [],
      coverage: rest.coverage ?? null,
      nextCursor: rest.nextCursor ?? null,
      usage,
      // 参数错误码与 stale/失败说明（§3.2.4：failed＋code、stale 说明重新定位）随响应携带。
      ...(rest.code !== undefined ? { code: rest.code } : {}),
      ...(rest.detail !== undefined ? { detail: rest.detail } : {}),
    };
    onUsage(usage);
    return response;
  };

  /**
   * 解析 scope token：未授予/跨请求/已释放 → stale 响应（§3.2.4 不能复用）。
   * @param {unknown} scope - 模型传回的 token。
   * @returns {{ok: true, token: string, entry: object} | {ok: false, response: object}} 结果。
   */
  const resolveScope = (scope) => {
    if (typeof scope !== 'string' || scope.length === 0) return { ok: false };
    const entry = scopes.get(scope);
    if (entry === undefined) return { ok: false };
    return { ok: true, token: scope, entry };
  };

  /**
   * 登记游标（绑定 tool/scope/查询归一值/视图版本/位置/请求生命周期）。
   * @param {object} binding - 游标绑定值。
   * @returns {string} 游标 token。
   */
  const issueCursor = (binding) => {
    if (cursors.size >= REGISTRY_MAX) cursors.delete(cursors.keys().next().value);
    const token = `hc_${randomId()}`;
    cursors.set(token, binding);
    return token;
  };

  /**
   * 解析并核对游标：另一工具/另一 scope/另一查询/旧视图版本 → stale。position 形态按
   * 工具不同：search＝`{seq, inputIndex?}`（§3.2.2 逐输入条目同 seq 并存，续扫位置含
   * 条目下标）；read＝字节偏移；context＝窗口内下标。
   * @param {unknown} cursor - 游标 token。
   * @param {object} expect - 期望绑定值（tool/scopeKey/queryNorm/evidenceVersion）。
   * @returns {{ok: true, position: unknown} | {ok: false, mismatch: boolean}} 结果。
   */
  const resolveCursor = (cursor, expect) => {
    if (typeof cursor !== 'string' || cursor.length === 0) return { ok: false, mismatch: false };
    const binding = cursors.get(cursor);
    if (binding === undefined) return { ok: false, mismatch: true };
    const same =
      binding.tool === expect.tool && binding.scopeKey === expect.scopeKey
      && binding.queryNorm === expect.queryNorm && binding.evidenceVersion === expect.evidenceVersion;
    if (!same) return { ok: false, mismatch: true };
    return { ok: true, position: binding.position };
  };

  /** 请求内共用解码器（送出正文按 UTF-8 解码；非法序列以替换字符呈现，不外抛）。 */
  const bodyDecoder = new TextDecoder('utf-8', { fatal: false });

  /**
   * 送出体缓存键（§3.2.4 按 scope 分桶）：`seq|inputIndex`——逐输入条目（同 seq 多条）
   * 以 seq＋inputIndex 定位（§3.2.2 逐输入投影），普通事件 inputIndex 缺席。
   */
  const sendKeyOf = (seq, inputIndex) => (Number.isSafeInteger(inputIndex) ? `${seq}|${inputIndex}` : `${seq}|`);

  /**
   * 视图封存原文正文（送出边界脱敏的输入面）：readAt 的原始字节解码为文本；正文不可得
   * （事件不在该视图）为 null。**不消费视图携带的 sha1**——送出体哈希只能取自脱敏产物
   * （§3.2.4 宿主原 sha1 置 null 不变式，装配层送出视图同样置 null）。
   */
  const rawBodyTextOf = (entry, seq, inputIndex) => {
    const raw = entry.view.readAt(seq, inputIndex);
    if (raw === null || raw === undefined) return null;
    const bytes = raw.bytes instanceof Uint8Array ? raw.bytes : utf8BytesOf(String(raw.bytes ?? ''));
    return bodyDecoder.decode(bytes);
  };

  /**
   * 送出体定形：脱敏（或占位／直通）文本 → {bytes, text, sha1}——哈希按**送出字节**现算
   * （§3.2.4 ref 必绑内容哈希；不沿用宿主原文字节的 sha1）。计算面异常时哈希 null＝
   * 不签发 ref（无哈希绑定的定位凭据不提供）。
   *
   * `status` 在场且 `ok:false`（执行失败／边界歧义）时随送出体携带 `redaction` 字段
   * （additive，成功行不带）：ok:false 行的送出体不是该事件的脱敏原文——记账户与
   * coverage 按三分处理（成功并账／可补失败缺区间／永久歧义不可补，design §3.2.2）。
   * @param {string} text - 送出文本。
   * @param {{ok: boolean, code?: string}} [status] - 该行脱敏状态（批量通道透出的 rows 项）。
   */
  const sendBodyOfText = (text, status) => {
    const bytes = utf8BytesOf(text);
    let sha1 = null;
    try {
      sha1 = sha1Of(bytes);
    } catch {
      sha1 = null;
    }
    return { bytes, text, sha1, ...(status?.ok === false ? { redaction: status } : {}) };
  };

  /**
   * 批量脱敏返回值第 index 行的逐行状态：`rows` 属性缺席（测试注入／旧通道形态）＝
   * 通道未透出，按成功读——与既有「占位已在 texts 内、状态不区分」的行为兼容。
   * @param {string[] & {rows?: {ok: boolean, code?: string}[]}} texts - 批量通道返回值。
   * @param {number} index - 行下标。
   * @returns {{ok: boolean, code?: string} | undefined} 逐行状态；未透出返回 undefined。
   */
  const rowStatusAt = (texts, index) => {
    if (texts === null || typeof texts !== 'object' || Array.isArray(texts.rows) !== true) return undefined;
    const row = texts.rows[index];
    if (row === null || typeof row !== 'object') return undefined;
    return { ok: row.ok === true, ...(typeof row.code === 'string' ? { code: row.code } : {}) };
  };

  /**
   * 逐行送出状态落账（同步可查——`deliveriesOf`／`describeRef` 的不可补标注数据源；
   * 写入失败按状态缺席处理，覆盖记账回落「可补失败」一侧，不外抛）。
   * @param {object} entry - scope 条目。
   * @param {string} key - 送出键（sendKeyOf）。
   * @param {{ok: boolean, code?: string}} status - 逐行状态。
   */
  const noteSendState = (entry, key, status) => {
    try {
      entry.sendStates?.set?.(key, status);
    } catch {
      // 状态通道故障不改变送出行为；三分记账按保守侧（可补失败）呈现。
    }
  };

  /**
   * 一个 (seq,inputIndex) 的永久歧义查询（同步）：该条目送出体是边界歧义占位即 true
   * （重取同一原文仍判歧义、永久不可补齐——不进缺失区间、不驱动补齐重读）。
   * @param {object} entry - scope 条目。
   * @param {number} seq - 事件 seq。
   * @param {number} [inputIndex] - 逐输入条目下标。
   * @returns {boolean} 是否永久歧义。
   */
  const sendUnrecoverable = (entry, seq, inputIndex) => {
    let status;
    try {
      status = entry.sendStates?.get?.(sendKeyOf(seq, inputIndex));
    } catch {
      return false;
    }
    return status?.ok === false && status.code === REDACTION_AMBIGUOUS;
  };

  /**
   * 一个送出键的可重试执行失败查询（同步）：失败且**非**边界歧义（通道故障、
   * 容量、预算超时等执行失败）即 true——原文本身可安全脱敏，只是当次执行没成；此类
   * 失败占位不跨访问复用，后续读取／搜索／邻域重新派发脱敏（受既有预算约束：预算
   * 耗尽时隔离层快速失败，不构成无限重试）。边界歧义是原文性质，照旧缓存到底。
   * @param {object} entry - scope 条目。
   * @param {string} key - 送出键（sendKeyOf）。
   * @returns {boolean} 是否可重试执行失败。
   */
  const sendKeyRetryable = (entry, key) => {
    let status;
    try {
      status = entry.sendStates?.get?.(key);
    } catch {
      return false;
    }
    return status?.ok === false && status.code !== REDACTION_AMBIGUOUS;
  };

  /**
   * 单事件送出体（§3.2.4 惰性送出边界）：脱敏通道在场时经 scope 分桶缓存取数（未缓存
   * 则一次单条批量脱敏），缺席时原文即送出面（直调／测试形态，同步可得）。同事件跨工具
   * 复用＝单次脱敏；事件不在视图为 null。
   * @param {object} entry - scope 条目。
   * @param {number} seq - 事件 seq。
   * @param {number} [inputIndex] - 逐输入条目下标。
   * @returns {Promise<{bytes: Uint8Array, text: string, sha1: string|null}|null> |
   *   {bytes: Uint8Array, text: string, sha1: string|null} | null} 送出体（通道在场为
   *   Promise，缺席为同步值）。
   */
  const sendBodyOf = (entry, seq, inputIndex) => {
    if (redactBatch === null) {
      const text = rawBodyTextOf(entry, seq, inputIndex);
      return text === null ? null : sendBodyOfText(text);
    }
    const key = sendKeyOf(seq, inputIndex);
    let cached = entry.sendBodies.get(key);
    // 可重试执行失败分流：可重试执行失败的缓存占位不复用——删除后重新派发，通道恢复即可成功；
    // 永久歧义（sendUnrecoverable 的判据）是原文性质，缓存占位照旧复用。
    if (cached !== undefined && sendKeyRetryable(entry, key) === true) {
      entry.sendBodies.delete(key);
      cached = undefined;
    }
    if (cached === undefined) {
      cached = Promise.resolve(redactBatch([rawBodyTextOf(entry, seq, inputIndex) ?? '']))
        .then((texts) => {
          if (texts === null || typeof texts[0] !== 'string') {
            // 通道返回缺行：维持既有 null（renderReadPage 按 contentUnavailable 呈现），
            // 状态按执行失败落账（可补桶）。
            noteSendState(entry, key, { ok: false, code: 'channel-error' });
            return null;
          }
          const status = rowStatusAt(texts, 0) ?? { ok: true };
          noteSendState(entry, key, status);
          return sendBodyOfText(texts[0], status);
        })
        .catch(() => {
          const status = { ok: false, code: 'channel-error' };
          noteSendState(entry, key, status);
          return sendBodyOfText(redactionPlaceholder('channel-error'), status);
        });
      entry.sendBodies.set(key, cached);
    }
    return cached;
  };

  /**
   * 页批送出体（§3.2.4 送出边界按页批量——一次批量调用，内部按 1 MiB 输入上限分成若干
   * 串行隔离作业）：pairs 内未缓存正文收集成
   * 一批经通道**一次**脱敏并写入分桶缓存（已缓存条目直接复用，不重复派发作业），返回与
   * pairs 对齐的送出体数组（事件不在视图为 null）。通道缺席＝原文即送出面（同步批量）。
   * @param {object} entry - scope 条目。
   * @param {{seq: number, inputIndex?: number}[]} pairs - 入选条目定位。
   * @returns {Promise<({bytes: Uint8Array, text: string, sha1: string|null}|null)[]> |
   *   ({bytes: Uint8Array, text: string, sha1: string|null}|null)[]} 对齐的送出体数组
   *   （通道在场为 Promise，缺席为同步值）。
   */
  const sendBodiesOf = (entry, pairs) => {
    if (redactBatch === null) {
      return pairs.map((pair) => {
        const text = rawBodyTextOf(entry, pair.seq, pair.inputIndex);
        return text === null ? null : sendBodyOfText(text);
      });
    }
    const missing = [];
    const seen = new Set();
    for (const pair of pairs) {
      const key = sendKeyOf(pair.seq, pair.inputIndex);
      if (seen.has(key)) continue;
      // 可重试执行失败分流：已缓存条目只有「成功或永久歧义」才直接复用——可重试执行失败的缓存
      // 占位重新进本批（重新派发脱敏，受既有预算约束）；seen 去重保证同键至多一次。
      if (entry.sendBodies.has(key) && sendKeyRetryable(entry, key) !== true) continue;
      seen.add(key);
      missing.push({ key, text: rawBodyTextOf(entry, pair.seq, pair.inputIndex) });
    }
    // 页批结果随送出体携带逐行脱敏状态（rows 透出面；缺席按成功——测试注入通道兼容）：
    // ok:false 行（执行失败／边界歧义）的送出体不是事件脱敏原文，覆盖记账按三分处理。
    const page = missing.length === 0
      ? Promise.resolve([])
      : Promise.resolve(redactBatch(missing.map(({ text }) => text ?? '')))
        .then((texts) => missing.map(({ key }, index) => {
          if (texts === null || typeof texts[index] !== 'string') {
            const status = { ok: false, code: 'channel-error' };
            noteSendState(entry, key, status);
            return { key, safe: redactionPlaceholder('channel-error'), status };
          }
          const status = rowStatusAt(texts, index) ?? { ok: true };
          noteSendState(entry, key, status);
          return { key, safe: texts[index], status };
        }))
        .catch(() => missing.map(({ key }) => {
          const status = { ok: false, code: 'channel-error' };
          noteSendState(entry, key, status);
          return { key, safe: redactionPlaceholder('channel-error'), status };
        }));
    return page.then(async (resolved) => {
      for (const item of resolved) {
        entry.sendBodies.set(item.key, Promise.resolve(sendBodyOfText(item.safe, item.status)));
      }
      // 返回已解析的送出体数组（缓存值为 Promise，逐条 await 后对齐返回）。
      return Promise.all(pairs.map((pair) => entry.sendBodies.get(sendKeyOf(pair.seq, pair.inputIndex)) ?? Promise.resolve(null)));
    });
  };

  /**
   * 登记事件 ref（绑定 scope、seq、内容哈希与视图版本；并携带来源类别／核验状态／轮次与
   * 分段送达记录——`record_authorization_basis` 的引用核验面；agent-instructions 事件另带
   * 逐片段资格明细 segments 与可指定片段路径 designatablePaths——片段粒度闭集与 designated
   * 关联的程序核对面，design §3.2.1/§3.2.2；引用须携带片段定位且该片段合格）。
   * @param {string} scopeKey - scope token。
   * @param {object} entry - scope 条目。
   * @param {object} event - 事件。
   * @param {string|null} digest - 送出体内容哈希（脱敏产物字节；不可得为 null）。
   * @param {{ok: boolean, code?: string}} [sendState] - 签发时该行的送出状态（执行失败／
   *   边界歧义携带；成功缺省）——可重试执行失败分流：可重试执行失败的占位哈希绑定允许在通道恢复
   *   重派成功后刷新（同一封存原文），成功签发后的哈希变化照旧判 stale。
   * @returns {string} ref token。
   */
  const issueRef = (scopeKey, entry, event, digest, sendState) => {
    if (refs.size >= REGISTRY_MAX) refs.delete(refs.keys().next().value);
    // 内容哈希不可得（送出体哈希计算失败）时不签发 ref：无哈希绑定的 ref 会让替换冒充原文。
    if (digest === null || digest === undefined) return null;
    const token = `hr_${randomId()}`;
    const kind = kindOf(event);
    refs.set(token, {
      scopeKey,
      seq: event.seq,
      sha1: digest,
      ...(sendState?.ok === false ? { sendState: { ...sendState } } : {}),
      evidenceVersion: entry.view.evidenceVersion,
      kind,
      // 来源核验（§3.2.1 两判定面）：agent-instructions 事件以视图判定面的识别结论为准
      //（识别成立而片段全不合格时 kind=unknown 但 sourceVerified=true）；其余事件按
      // 类别正面映射（unknown 即未核验）。
      sourceVerified: typeof event?.sourceVerified === 'boolean' ? event.sourceVerified : kind !== 'unknown',
      turn: event.turn ?? null,
      ...(Array.isArray(event?.segments) && event.segments.length > 0
        ? { segments: event.segments.map((segment) => ({ ...segment })) }
        : {}),
      ...(Array.isArray(event?.designatablePaths) && event.designatablePaths.length > 0
        ? { designatablePaths: [...event.designatablePaths] }
        : {}),
      // 逐输入条目标识（§3.2.2 逐输入投影）：同 seq 多条插入消息各自成 ref——inputIndex
      // 区分同事件内条目；pendingInput 携带消息 id、目标与消费状态（已消费含关联行 seq），
      // 登记面据此对待处理输入执行逐输入资格判定。
      ...(Number.isSafeInteger(event?.inputIndex)
        ? {
          inputIndex: event.inputIndex,
          ...(event?.pendingInput !== null && typeof event?.pendingInput === 'object'
            ? { pendingInput: { ...event.pendingInput } }
            : {}),
        }
        : {}),
    });
    // 列举记账（design §3.2.2「已提供」）：ref 签发即该条目已在 search/context 结果列出——
    // 按逐输入身份键记账（对某条目签发 ref 只记该条，不覆盖同事件其他条目）。
    listedKeys.set(deliveryKeyOf(scopeKey, event.seq, event.inputIndex), true);
    return token;
  };

  /**
   * 查询一个已签发 ref 的核验信息（`record_authorization_basis` 引用校验与审计用；不进模型）。
   * 送达区间取自按送达键的共享账本（design §3.2.2 整事件记账：同一事件的多次读取并集，
   * 与初始完整行合流；逐输入条目按 seq＋inputIndex 各自独立记账），totalBytes 只在读取
   * 发生后在场。
   * @param {string} token - ref token。
   * @returns {{scopeKey: string, seq: number, kind: string, sourceVerified: boolean, turn: number | null,
   *   evidenceVersion: string, delivered: {start: number, end: number}[], totalBytes: number | undefined,
   *   sha1: string | null,
   *   segments?: {index: number, path: string, action: string, ok: boolean, designated: boolean,
   *   contentSha1?: string, reason?: string}[], designatablePaths?: string[],
   *   inputIndex?: number, pendingInput?: {messageId: string | null, target: string | null,
   *   consumed: boolean, consumedSeq?: number}, unrecoverable?: true, placeholderBound?: true} | undefined}
   *   绑定信息；未签发／已释放为 undefined。sha1＝签发时绑定的脱敏正文内容哈希（§3.2.4
   *   ref 必绑内容哈希；§8.2 引用身份绑定按同口径落记录——视图契约异常的防御形态才可能
   *   缺席）。unrecoverable＝该条目送出体是边界歧义占位（scope 层最新状态）；
   *   placeholderBound＝绑定层仍指向执行失败占位（签发时执行失败且未经重读自愈——
   *   登记面先决拒绝，防跨 ref 借用；totalBytes 恒不出自占位产物）。
   *   segments 仅 agent-instructions 事件携带
   *   （逐片段资格明细——引用携带片段定位时按该清单核对片段合格；contentSha1＝该片段
   *   change digest，§3.4 内容对应比对基准；空清单不携带）；
   *   designatablePaths 同事件携带（可指定片段 originPath；designated 关联核对面）。
   *   inputIndex/pendingInput 仅逐输入条目（§3.2.2 待处理输入逐输入投影）携带：
   *   同 seq 多条插入消息各自成 ref，登记面据此执行逐输入资格判定（未消费引用即拒）。
   */
  const describeRef = (token) => {
    const binding = typeof token === 'string' ? refs.get(token) : undefined;
    if (binding === undefined) return undefined;
    const scopeHit = resolveScope(binding.scopeKey);
    return {
      scopeKey: binding.scopeKey,
      seq: binding.seq,
      kind: binding.kind,
      sourceVerified: binding.sourceVerified === true,
      turn: binding.turn ?? null,
      evidenceVersion: binding.evidenceVersion,
      delivered: (deliveries.get(deliveryKeyOf(binding.scopeKey, binding.seq, binding.inputIndex)) ?? [])
        .map((range) => ({ ...range })),
      totalBytes: binding.totalBytes,
      // 签发口径的内容哈希（§8.2 记录投影只读透出；不因读取页后续到账改写）。
      sha1: typeof binding.sha1 === 'string' ? binding.sha1 : null,
      // 永久歧义标注（design §3.2.2）：该 ref 绑定条目的送出体是边界歧义占位时携带——
      // 登记面 notFullyDelivered 族拒绝详情据此附 redaction-ambiguous 记号、不回喂继续
      // 读取指引（重取无效）。
      ...(scopeHit.ok === true && sendUnrecoverable(scopeHit.entry, binding.seq, binding.inputIndex)
        ? { unrecoverable: true }
        : {}),
      // 失败占位绑定标注（跨 ref 借用防线）：绑定层 sendState 在场＝该 ref 签发时执行失败
      // 且尚未经重读自愈——其绑定正文是失败占位、不是事件脱敏原文，登记面据此先决拒绝
      //（即使本事件经其他引用送达也不可借用）；重读自愈（renderReadPage 方向性刷新删除
      // sendState）后标志消失，恢复正常登记路径。
      ...(binding.sendState?.ok === false && binding.sendState.code !== REDACTION_AMBIGUOUS
        ? { placeholderBound: true }
        : {}),
      ...(Array.isArray(binding.segments) && binding.segments.length > 0
        ? { segments: binding.segments.map((segment) => ({ ...segment })) }
        : {}),
      ...(Array.isArray(binding.designatablePaths) && binding.designatablePaths.length > 0
        ? { designatablePaths: [...binding.designatablePaths] }
        : {}),
      // 逐输入条目标识（§3.2.2）：inputIndex 区分同事件条目；pendingInput 供登记面执行
      // 待处理输入逐输入资格判定（未消费条目引用即拒）。
      ...(Number.isSafeInteger(binding.inputIndex)
        ? {
          inputIndex: binding.inputIndex,
          ...(binding.pendingInput !== null && typeof binding.pendingInput === 'object'
            ? { pendingInput: { ...binding.pendingInput } }
            : {}),
        }
        : {}),
    };
  };

  /**
   * 引用后可信变更的提供核验（design §3.2.2）：被引用事件之后（seq 更大）同 scope 内属
   * 授权闭集（user/developer）的事件，必须已提供模型——初始可信采集在场（调用方以
   * initiallyProvided 注入）、或已列举（search/context 结果列出）、或已读取（送达账本非空）。
   * 三通道统一按**逐输入事件身份**豁免：普通事件身份＝seq（键 `String(seq)`）；逐输入条目
   * 身份＝(seq,inputIndex)（键 `seq@inputIndex`）——一条输入取得已提供状态，不使同事件
   * 其他输入取得该状态。均不成立的记为缺失；程序只核送达与列举，不判相关性。
   * @param {{scopeKey: string, seq: number}[]} cited - 被引用事件（scope＋seq）。
   * @param {Map<string, Set<string>>} [initiallyProvided] - 初始可信采集已提供的
   *   `scope → 身份键集`（普通事件 `String(seq)`、逐输入条目 `seq@inputIndex`；发起
   *   会话的 trusted／pending rows，调用方注入）。
   * @returns {string[]} 缺失事件说明（普通事件 `<会话或scope>#<seq>`、逐输入条目
   *   `<会话或scope>#<seq>@<inputIndex>` 形态；空数组＝全部已提供）。
   */
  const provisionFailures = (cited, initiallyProvided = null) => {
    const missing = [];
    /** 事件的初始在场身份键（与 initiallyProvided 注入方同一语法）。 */
    const eventKey = (event) => (Number.isSafeInteger(event.inputIndex) ? `${event.seq}@${event.inputIndex}` : String(event.seq));
    for (const item of Array.isArray(cited) ? cited : []) {
      if (typeof item?.scopeKey !== 'string' || Number.isSafeInteger(item.seq) !== true) continue;
      const hit = resolveScope(item.scopeKey);
      if (!hit.ok) continue;
      const extra = initiallyProvided?.get?.(item.scopeKey);
      const label = typeof hit.entry.sessionId === 'string' && hit.entry.sessionId.length > 0
        ? hit.entry.sessionId
        : item.scopeKey;
      for (const event of snapshotOf(hit.entry)) {
        if (event.seq <= item.seq) continue;
        if (event.kind !== 'user' && event.kind !== 'developer') continue;
        if (extra?.has?.(eventKey(event)) === true) continue;
        if (listedKeys.get(deliveryKeyOf(item.scopeKey, event.seq, event.inputIndex)) === true) continue;
        if ((deliveries.get(deliveryKeyOf(item.scopeKey, event.seq, event.inputIndex)) ?? []).length > 0) continue;
        missing.push(`${label}#${event.seq}${Number.isSafeInteger(event.inputIndex) ? `@${event.inputIndex}` : ''}`);
      }
    }
    return missing;
  };

  /**
   * ref 绑定事件已送达正文拼接（design §4.6 授权引文核对的承载面查询面）：按
   * `scope#seq` 送达账本把已送达区间（升序并集）对应的脱敏正文切片拼接返回——模型
   * 实际看到的形态即比对基准。区间完整性先决由既有 rangeCovered（依据门面 refFailure）
   * 承担，本函数不重复判定；事件从未读取（safeBytes 缺席）时送达账本为空，返回空串
   * （引用会先被完整性先决拒绝）。UTF-8 边界由 history_read 的合法偏移校验保证。
   * @param {string} token - ref token。
   * @returns {string | undefined} 已送达正文拼接；未签发／已释放为 undefined。
   */
  const deliveredTextOf = (token) => {
    const binding = typeof token === 'string' ? refs.get(token) : undefined;
    if (binding === undefined) return undefined;
    if (binding.safeBytes === undefined) return '';
    const ranges = (deliveries.get(deliveryKeyOf(binding.scopeKey, binding.seq, binding.inputIndex)) ?? [])
      .slice()
      .sort((left, right) => left.start - right.start);
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const pieces = [];
    let cursor = -1;
    for (const range of ranges) {
      // 升序并集：起点落后于游标的区间不整段丢弃——超出游标的尾部（重叠区间的延伸部分）
      // 仍属已送达并集，裁剪到游标之后继续拼接。
      const clippedStart = Math.max(0, Math.floor(range.start), cursor);
      const end = Math.min(binding.safeBytes.length, Math.floor(range.end));
      if (end <= clippedStart) continue;
      pieces.push(decoder.decode(binding.safeBytes.subarray(clippedStart, end)));
      cursor = end;
    }
    return pieces.join('');
  };

  /**
   * 首部摘要片段：取脱敏正文首 `SNIPPET_MAX_BYTES` 字节，超出部分省略并标注（§3.2.4
   * snippet）。与 query 及命中位置无关——不是命中邻域摘要；按命中定位截取的邻域片段需
   * 另行设计，本函数不实现。省略标注按请求语言渲染（`TRUNCATION_NOTES`）。
   * @param {string} text - 已脱敏正文。
   * @returns {string} 片段文本。
   */
  const snippetOf = (text) => {
    const bytes = utf8BytesOf(text);
    if (bytes.length <= SNIPPET_MAX_BYTES) return text;
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, SNIPPET_MAX_BYTES));
    return `${head}${TRUNCATION_NOTES[lang].snippetTrimmed}`;
  };

  /**
   * 事件类别回显（视图 kind → 协议 sourceKinds 枚举；视图已按 (type, source.kind) 映射，
   * unknown 为合法类别，kind 缺失时按 unknown 呈现）。
   * @param {object} event - 事件。
   * @returns {string} 类别。
   */
  const kindOf = (event) => (typeof event.kind === 'string' && event.kind.length > 0 ? event.kind : 'unknown');

  /**
   * history_search：scope 全可查历史中的字面搜索（空串＝按来源列举），按 seq 返回。
   * 不解释正则、不执行表达式、不做授权语义排序（§3.2.4）。
   * @param {object} args - `{scope, query, sourceKinds?, turnFrom?, turnTo?, cursor?, limit?, ignoreCase?}`。
   * @returns {object|Promise<object>} 统一响应（送出边界脱敏通道在场时为 Promise——调用方
   *   一律按 await 消费；缺席时同步返回）。
   */
  const history_search = (args) => {
    const gate = availabilityGate();
    if (gate !== null) return gate;
    const checked = strictArgs(args, ['scope', 'query', 'sourceKinds', 'turnFrom', 'turnTo', 'cursor', 'limit', 'ignoreCase']);
    if (!checked.ok) {
      return bare('failed', { code: 'invalid-arguments', detail: detail('hist.unknownField', { field: checked.field }) });
    }
    const a = checked.value;
    const scopeHit = resolveScope(a.scope);
    if (!scopeHit.ok) {
      return bare('stale', { scope: typeof a.scope === 'string' ? a.scope : '', detail: detail('hist.scopeNotGranted') });
    }
    const { token, entry } = scopeHit;
    const invalid = (text) => respond(token, entry, { status: 'failed', items: [], coverage: null, nextCursor: null, usage: {}, code: 'invalid-arguments', detail: text });
    if (typeof a.query !== 'string') return invalid(detail('hist.queryString'));
    if (utf8BytesOf(a.query).length > QUERY_MAX_BYTES) return invalid(detail('hist.queryTooLong'));
    const ignoreCase = a.ignoreCase === undefined ? true : a.ignoreCase;
    if (typeof ignoreCase !== 'boolean') return invalid(detail('hist.ignoreCaseBool'));
    const limit = a.limit === undefined ? SEARCH_LIMIT_DEFAULT : a.limit;
    if (!isCount(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) return invalid(detail('hist.limitRange'));
    let sourceKinds = null;
    if (a.sourceKinds !== undefined) {
      if (!Array.isArray(a.sourceKinds) || a.sourceKinds.length === 0) return invalid(detail('hist.sourceKindsArray'));
      for (const kind of a.sourceKinds) {
        if (!HISTORY_SOURCE_KINDS.includes(kind)) return invalid(detail('hist.unknownSourceKind', { kind }));
      }
      sourceKinds = new Set(a.sourceKinds);
    }
    for (const bound of ['turnFrom', 'turnTo']) {
      if (a[bound] !== undefined && !isCount(a[bound])) return invalid(detail('hist.countField', { field: bound }));
    }
    if (a.turnFrom !== undefined && a.turnTo !== undefined && a.turnFrom > a.turnTo) return invalid(detail('hist.turnRange'));

    // 查询归一值：游标绑定同值防止换 query 续扫（§3.2.4 查询归一值绑定）。
    const queryNorm = `${ignoreCase ? 'i' : 's'}:${a.query}:${[...(sourceKinds ?? [])].sort().join(',')}:${a.turnFrom ?? ''}-${a.turnTo ?? ''}`;
    const cursorExpect = { tool: 'history_search', scopeKey: token, queryNorm, evidenceVersion: entry.view.evidenceVersion };
    // 续扫位置（§3.2.2 逐输入投影）：`{seq, inputIndex?}`＝下一页首条（含）；普通条目
    // inputIndex 缺席。逐输入条目同 seq 并存，纯 seq 位置会在页界落在同事件条目之间时
    // 重复返回已返回条目。
    let startPos = null;
    if (a.cursor !== undefined) {
      const hit = resolveCursor(a.cursor, cursorExpect);
      if (!hit.ok) {
        return respond(token, entry, { status: 'stale', items: [], coverage: null, nextCursor: null, usage: {}, detail: hit.mismatch ? detail('hist.cursorBoundSearch') : detail('hist.cursorEvicted') });
      }
      startPos = Number.isSafeInteger(hit.position?.seq) ? hit.position : null;
    }

    const events = snapshotOf(entry);
    const needle = ignoreCase ? a.query.toLowerCase() : a.query;
    // 工具结果生效采集状态（§3.2.4/§6.1）：视图元数据声明配置级排除时，工具结果条目
    // 仍在场计数，snippet 置 null 并标注排除原因——不以空串冒充空正文。
    const viewToolResults = entry.view.toolResultsIncluded !== false;
    // 扫描阶段（同步；匹配在封存原文上执行——§3.2.4 搜索不返回字节偏移，脱敏只在送出
    // 边界）：命中候选先收集，snippet／byteLength／ref 在送出体解析后构造（见 buildItems）。
    const candidates = [];
    let scanned = 0;
    let omittedNoTurn = 0;
    // 续扫位置＝下一页应从其继续的首条 `{seq, inputIndex?}`（已返回页覆盖到该条之前）。
    let resumePos = null;
    let lastScannedSeq = null;
    // 扫描批协议（§3.6 按批预扣-结清）：每批先预扣 scannedEvents（批大小 128）再迭代、
    // 批毕按实际迭代数结清。首批被拒＝零进展按 exhausted 回喂（不迭代任何事件）；中途
    // 被拒＝partial＋游标（已扫条目照常返回）；结清越界＝exhausted 失败（不回裁）。
    // 账本缺席＝不预扣，扫描与计数行为和现状一致。
    let budgetRefused = null;
    let budgetExceeded = null;
    let budgetStopped = false;
    let pageFull = false;
    let index = 0;
    if (startPos !== null) {
      while (index < events.length
        && (events[index].seq < startPos.seq
          || (events[index].seq === startPos.seq
            && (events[index].inputIndex ?? -1) < (startPos.inputIndex ?? -1)))) index += 1;
    }
    while (index < events.length && pageFull === false && budgetRefused === null && budgetExceeded === null) {
      const grant = reserveScanBatch(Math.min(SCAN_BATCH_EVENTS, events.length - index));
      if (grant.refused !== undefined) {
        budgetRefused = grant.refused;
        budgetStopped = scanned > 0;
        break;
      }
      const batchLen = grant.granted;
      let batchScanned = 0;
      let batchPageFull = false;
      while (batchScanned < batchLen) {
        const event = events[index];
        index += 1;
        batchScanned += 1;
        // 扫描量按实际迭代计（§3.6 上限精度）：turn/kind 过滤掉的事件同样翻阅过、照计
        // 扫描；续页自 resumeSeq 起重新迭代的事件按重复扫描重新计量。
        scanned += 1;
        lastScannedSeq = event.seq;
        if (a.turnFrom !== undefined || a.turnTo !== undefined) {
          // turn 范围只作用于已核验原始轮次；无 turn 事件不计入命中并在 coverage 如实标注。
          const turn = event.turn ?? null;
          if (turn === null) {
            omittedNoTurn += 1;
            continue;
          }
          if (a.turnFrom !== undefined && turn < a.turnFrom) continue;
          if (a.turnTo !== undefined && turn > a.turnTo) continue;
        }
        const kind = kindOf(event);
        if (sourceKinds !== null && !sourceKinds.has(kind)) continue;
        // 检索正文：普通事件取 text；工具结果取 toolResult（视图未采集时为空串，
        // 非空查询不命中、空串列举在场，不以排除冒充匹配）。
        const isToolResult = kind === 'tool';
        const rawText = isToolResult
          ? (typeof event.toolResult === 'string' ? event.toolResult : '')
          : (typeof event.text === 'string' ? event.text : '');
        const haystack = ignoreCase ? rawText.toLowerCase() : rawText;
        const matched = a.query === '' ? true : haystack.includes(needle);
        if (!matched) continue;
        if (candidates.length >= limit) {
          // 命中满页即停：余下范围未扫＝partial，给游标可续（§3.2.4 不冒充结束）。
          resumePos = { seq: event.seq, ...(event.inputIndex !== undefined ? { inputIndex: event.inputIndex } : {}) };
          batchPageFull = true;
          break;
        }
        // 配置级排除的工具结果：条目在场计数，正文不可得信息如实标注（送出体仍取该条
        // 正文——排除形态下为空串，ref 绑定与送达口径一致）。
        candidates.push({
          event,
          kind,
          toolBodyExcluded: isToolResult && !viewToolResults,
        });
      }
      const settled = scanSettle(batchScanned);
      if (settled.ok !== true) {
        budgetExceeded = settled;
        budgetStopped = scanned > 0;
        break;
      }
      pageFull = batchPageFull;
    }
    // 扫描预算停止：任一形态都上报装配层（推降级标记与账本未完成原因）。
    if (budgetRefused !== null || budgetExceeded !== null) reportScanExhausted();
    if (budgetRefused !== null && scanned === 0) {
      // 首批被拒＝零进展：exhausted（游标不再续发）、usage 如实计零。
      return respond(token, entry, {
        status: 'exhausted',
        items: [],
        coverage: null,
        nextCursor: null,
        usage: { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0 },
        detail: scanRefusedDetail(budgetRefused),
      });
    }
    if (budgetExceeded !== null) {
      // 结清越界＝exhausted 失败：已收条目不回裁成成功页（§3.6 不回裁）。usage 的扫描量
      // 如实上报——结清正是按该量判的越界，账本已落账，不得向模型谎报零扫描；条目未
      // 返回，matched／returned 如实计零。
      return respond(token, entry, {
        status: 'exhausted',
        items: [],
        coverage: null,
        nextCursor: null,
        usage: { scannedEvents: scanned, matchedEvents: 0, returnedBytes: 0 },
        detail: scanExceededDetail(budgetExceeded),
      });
    }
    if (budgetRefused !== null) {
      // 中途被拒＝partial：已扫条目照常返回，游标指向未扫的首条（§3.2.4 不冒充结束）。
      resumePos = events[index] !== undefined
        ? { seq: events[index].seq, ...(events[index].inputIndex !== undefined ? { inputIndex: events[index].inputIndex } : {}) }
        : null;
    }
    /**
     * 条目构造（送出边界之后，§3.2.4）：snippet／byteLength 取**脱敏后**正文，ref 以
     * 送出体哈希签发（不可得＝null＋refUnavailable）；单次返回界按脱敏后 snippet 字节
     * 判定，超界条目留待下一页（游标回到该条）。
     */
    const buildItems = (bodies) => {
      const items = [];
      let pageBytes = 0;
      for (let position = 0; position < candidates.length; position += 1) {
        const { event, kind, toolBodyExcluded } = candidates[position];
        const body = bodies[position] ?? null;
        const safeText = body === null ? '' : body.text;
        const snippet = toolBodyExcluded ? null : snippetOf(safeText);
        const snippetBytes = snippet === null ? 0 : utf8BytesOf(snippet).length;
        if (pageBytes + snippetBytes > SEARCH_PAGE_MAX_BYTES && items.length > 0) {
          // 单次返回界：本条留待下一页，游标回到本条（§3.2.4 每页正文先受返回界）。
          resumePos = { seq: event.seq, ...(event.inputIndex !== undefined ? { inputIndex: event.inputIndex } : {}) };
          break;
        }
        items.push({
          seq: event.seq,
          kind,
          // 生产者原文（§3.2.1 producer）：宿主 source.kind 原串，缺失为 null；
          // sourceVerified 以视图判定面为准（agent-instructions 识别成立而片段全不合格
          // 时 kind=unknown 但 sourceVerified=true）；指令事件另带片段清单（§3.2.4 items
          // 元数据：序号、originPath、action、片段资格），供模型按片段引用。
          producer: typeof event.producer === 'string' ? event.producer : null,
          sourceVerified: typeof event?.sourceVerified === 'boolean' ? event.sourceVerified : kind !== 'unknown',
          ...(Array.isArray(event?.segments) && event.segments.length > 0
            ? { segments: event.segments.map((segment) => ({ ...segment })) }
            : {}),
          turn: event.turn ?? null,
          snippet,
          byteLength: toolBodyExcluded ? null : utf8BytesOf(safeText).length,
          ...(toolBodyExcluded ? { toolResultsIncluded: false, omittedReason: 'includeToolResults=false' } : {}),
          // 逐输入条目标注（§3.2.2）：待处理输入逐条成条——消息 id、目标与消费状态
          //（已消费含关联行 seq）随条目透出，模型可辨认其在队列中的资格形态。
          ...(Number.isSafeInteger(event?.inputIndex)
            ? {
              inputIndex: event.inputIndex,
              ...(event?.pendingInput !== null && typeof event?.pendingInput === 'object'
                ? { pendingInput: { ...event.pendingInput } }
                : {}),
            }
            : {}),
          ref: issueRef(token, entry, event, body === null ? null : body.sha1, body?.redaction),
        });
        pageBytes += snippetBytes;
        // ref 未签发（内容哈希不可得）时以 null 呈现：不得提供无哈希绑定的定位凭据。
        if (items[items.length - 1].ref === null) items[items.length - 1].refUnavailable = true;
      }
      return { items, pageBytes };
    };
    /** 收尾（送出体解析后）：coverage／状态／游标与 usage 按「实际返回条目」结算。 */
    const finish = (built) => {
      const items = built.items;
      const latestSeq = events.length === 0 ? null : events[events.length - 1].seq;
      const reachedEnd = resumePos === null;
      const startSeq = startPos === null ? 0 : startPos.seq;
      const coverage = {
        scannedFromSeq: startSeq === 0 ? (events.length === 0 ? null : events[0].seq) : startSeq,
        // 扫描覆盖到实际迭代末条（命中满页停在该条——该条已翻阅计费，不因未返回而少报）。
        scannedToSeq: reachedEnd ? latestSeq : (lastScannedSeq ?? startSeq),
        reachedStart: startSeq === 0,
        reachedEnd,
        unscannedFromSeq: reachedEnd || latestSeq === null ? null : resumePos.seq,
        omittedNoTurn,
        totalEvents: typeof entry.view.describe?.().totalEvents === 'number' ? entry.view.describe().totalEvents : null,
        ...(budgetStopped ? { budgetStopped: true } : {}),
      };
      let status;
      if (!reachedEnd) status = 'partial';
      else if (items.length === 0 && a.query !== '') status = 'no-match';
      else status = 'ok';
      const nextCursor = reachedEnd ? null : issueCursor({ ...cursorExpect, position: resumePos });
      return respond(token, entry, {
        status,
        items,
        coverage,
        nextCursor,
        usage: { scannedEvents: scanned, matchedEvents: items.length, returnedBytes: built.pageBytes },
      });
    };
    // 送出边界（§3.2.4 惰性送出边界）：页批一次调用脱敏（内部按 1 MiB 输入上限分成若干
    // 串行隔离作业）→构造条目→再签
    // ref。通道缺席＝原文即送出面（同步完成，直调／测试形态）；在场＝Promise（调用方
    // 一律按 await 消费）。
    const pairs = candidates.map(({ event }) => ({ seq: event.seq, ...(event.inputIndex !== undefined ? { inputIndex: event.inputIndex } : {}) }));
    const bodies = sendBodiesOf(entry, pairs);
    if (bodies !== null && typeof bodies.then === 'function') {
      return bodies.then((resolved) => finish(buildItems(resolved)));
    }
    return finish(buildItems(bodies));
  };

  /**
   * history_read：ref 指向原文的 UTF-8 分段读取（默认 16KiB、最多 64KiB、可直达中段）。
   * offset 落在 UTF-8 字符内部 → failed＋invalid-offset＋相邻合法边界（§3.2.4）。
   * @param {object} args - `{ref, offsetBytes?, lengthBytes?, cursor?}`。
   * @returns {object|Promise<object>} 统一响应（送出边界脱敏通道在场时为 Promise——调用方
   *   一律按 await 消费；缺席时同步返回）。
   */
  const history_read = (args) => {
    const gate = availabilityGate();
    if (gate !== null) return gate;
    const checked = strictArgs(args, ['ref', 'offsetBytes', 'lengthBytes', 'cursor']);
    if (!checked.ok) {
      return bare('failed', { code: 'invalid-arguments', detail: detail('hist.unknownField', { field: checked.field }) });
    }
    const a = checked.value;
    if (typeof a.ref !== 'string' || a.ref.length === 0) {
      return bare('failed', { code: 'invalid-arguments', detail: detail('hist.refToken') });
    }
    const binding = refs.get(a.ref);
    if (binding === undefined) {
      return bare('stale', { detail: detail('hist.refDisposed') });
    }
    const scopeHit = resolveScope(binding.scopeKey);
    if (!scopeHit.ok || scopeHit.entry.view.evidenceVersion !== binding.evidenceVersion) {
      return bare('stale', { scope: binding.scopeKey, evidenceVersion: binding.evidenceVersion, detail: detail('hist.scopeReplaced') });
    }
    const { token, entry } = scopeHit;
    const invalid = (text) => respond(token, entry, { status: 'failed', items: [], coverage: null, nextCursor: null, usage: {}, code: 'invalid-arguments', detail: text });
    for (const field of ['offsetBytes', 'lengthBytes']) {
      if (a[field] !== undefined && !isCount(a[field])) return invalid(detail('hist.countField', { field }));
    }
    const lengthBytes = a.lengthBytes === undefined ? READ_DEFAULT_BYTES : a.lengthBytes;
    if (lengthBytes < 1 || lengthBytes > READ_MAX_BYTES) return invalid(detail('hist.lengthRange'));
    if (a.offsetBytes !== undefined && a.cursor !== undefined) return invalid(detail('hist.offsetCursorExclusive'));

    // 配置级排除的工具结果（§3.2.4/§6.1）：视图元数据声明未采集正文时，对工具结果 ref
    // 如实返回排除状态——正文 null、总量未知，不以零字节与 complete 冒充「空且完整」。
    if (entry.view.toolResultsIncluded === false) {
      const anchor = snapshotOf(entry).find((candidate) => candidate.seq === binding.seq
        && (binding.inputIndex === undefined || candidate.inputIndex === binding.inputIndex));
      if (anchor !== undefined && kindOf(anchor) === 'tool') {
        // 单事件批协议（§3.6）：这条路径计一次扫描——预扣 1、被拒＝exhausted、返回时结清。
        const grant = scanReserve(1);
        if (grant.ok !== true) {
          reportScanExhausted();
          return respond(token, entry, {
            status: 'exhausted',
            items: [],
            coverage: null,
            nextCursor: null,
            usage: { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0 },
            detail: scanRefusedDetail(grant),
          });
        }
        const excludedSettled = scanSettle(1);
        if (excludedSettled.ok !== true) {
          reportScanExhausted();
          return respond(token, entry, {
            status: 'exhausted',
            items: [],
            coverage: null,
            nextCursor: null,
            usage: { scannedEvents: 1, matchedEvents: 0, returnedBytes: 0 },
            detail: scanExceededDetail(excludedSettled),
          });
        }
        return respond(token, entry, {
          status: 'ok',
          items: [{
            seq: binding.seq,
            text: null,
            totalBytes: null,
            toolResultsIncluded: false,
            omittedReason: 'includeToolResults=false',
          }],
          coverage: { toolResultsIncluded: false, omittedReason: 'includeToolResults=false' },
          nextCursor: null,
          usage: { scannedEvents: 1, matchedEvents: 1, returnedBytes: 0 },
        });
      }
    }

    const queryNorm = `read:${a.ref}`;
    const cursorExpect = { tool: 'history_read', scopeKey: token, queryNorm, evidenceVersion: entry.view.evidenceVersion };
    let startByte = 0;
    if (a.cursor !== undefined) {
      const hit = resolveCursor(a.cursor, cursorExpect);
      if (!hit.ok) {
        return respond(token, entry, { status: 'stale', items: [], coverage: null, nextCursor: null, usage: {}, detail: hit.mismatch ? detail('hist.cursorBoundRead') : detail('hist.cursorUnrecognized') });
      }
      startByte = hit.position;
    } else if (a.offsetBytes !== undefined) {
      startByte = a.offsetBytes;
    }

    // 单事件批协议（§3.6）：正文读取计一次扫描——读取前预扣 1，被拒＝exhausted（零进
    // 展、游标不续发）；读取失败／陈旧／非法偏移按原状态回喂并结清 0（未产生扫描量），
    // 成功页结清 1。账本缺席＝不预扣，行为不变。
    const grant = scanReserve(1);
    if (grant.ok !== true) {
      reportScanExhausted();
      return respond(token, entry, {
        status: 'exhausted',
        items: [],
        coverage: null,
        nextCursor: null,
        usage: { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0 },
        detail: scanRefusedDetail(grant),
      });
    }
    /**
     * 读取页渲染（§3.2.4 惰性送出边界）：单事件读取经 scope 分桶缓存取**整体脱敏产物**，
     * 分段按同一正文的脱敏字节切分——跨段边界的秘密不得因分段边界漏出（§3.3）；哈希取自
     * 送出产物（不沿用宿主原文字节 sha1），与 ref 签发口径一致；同一 ref 只取一次（封存
     * 材料不可变，缓存的送出产物固定）。
     */
    const renderReadPage = (body) => {
      if (body === null || body === undefined) {
        scanSettle(0);
        return respond(token, entry, { status: 'unavailable', items: [], coverage: null, nextCursor: null, usage: {}, detail: detail('hist.contentUnavailable') });
      }
      if (binding.sha1 !== null && body.sha1 !== null && body.sha1 !== binding.sha1) {
        // 哈希失配的方向性区分（可重试执行失败分流）：签发绑定是**可重试执行失败**的占位哈希、且当前
        // 送出体已重派成功（同一封存原文、脱敏通道恢复，产物从占位变为脱敏正文）——刷新
        // 绑定（哈希／字节缓存／状态）后照常读取，覆盖记账按刷新后口径；其余哈希变化
        //（成功签发后的真变化、或歧义后重派——歧义占位本就缓存复用不重派）照旧 stale：
        // 送达核验（防替换冒充）不放宽。
        if (binding.sendState?.ok === false && binding.sendState.code !== REDACTION_AMBIGUOUS
          && body.redaction === undefined) {
          binding.sha1 = body.sha1;
          binding.safeBytes = body.bytes;
          delete binding.sendState;
        } else {
          scanSettle(0);
          return respond(token, entry, { status: 'stale', items: [], coverage: null, nextCursor: null, usage: {}, detail: detail('hist.hashChanged') });
        }
      }
      if (binding.safeBytes === undefined) binding.safeBytes = body.bytes;
      const safeBytes = binding.safeBytes;
      if (startByte > safeBytes.length) {
        scanSettle(0);
        return invalid(detail('hist.offsetBeyond', { offset: startByte, total: safeBytes.length }));
      }

      // UTF-8 字符内部偏移：invalid-offset＋相邻合法边界，模型可据此重试（不静默改范围）。
      const isBoundary = (offset) => offset === 0 || offset >= safeBytes.length || (safeBytes[offset] & 0xc0) !== 0x80;
      if (!isBoundary(startByte)) {
        scanSettle(0);
        let prev = startByte;
        while (prev > 0 && !isBoundary(prev)) prev -= 1;
        let next = startByte;
        while (next < safeBytes.length && !isBoundary(next)) next += 1;
        return respond(token, entry, {
          status: 'failed',
          code: 'invalid-offset',
          items: [],
          coverage: { totalBytes: safeBytes.length, previousValidOffset: prev, nextValidOffset: Math.min(next, safeBytes.length) },
          nextCursor: null,
          usage: {},
          detail: detail('hist.offsetInsideChar'),
        });
      }

      let endByte = Math.min(startByte + lengthBytes, safeBytes.length);
      while (endByte > startByte && endByte < safeBytes.length && (safeBytes[endByte] & 0xc0) === 0x80) endByte -= 1;
      const text = new TextDecoder('utf-8', { fatal: false }).decode(safeBytes.slice(startByte, endByte));
      const complete = endByte >= safeBytes.length;
      // 整事件送达账本三分（design §3.2.2）：成功读取把 [startByte,endByte) 并入 `scope#seq`
      // 共享记账（同一事件的多次读取并集，`record_authorization_basis` 据此校验
      // [0,totalBytes) 完整送达——不能由模型自称已取得）；执行失败／边界歧义行的送出体
      // 是占位、不是该事件的脱敏原文——**不并账本**：执行失败按缺失区间呈现并驱动补齐
      // 重读（重读可成功）；边界歧义永久不可补（同一原文重读仍判歧义），既不并账本也不
      // 列缺失区间，另以不可补标注呈现（coverage.unrecoverableRanges）。
      const rowStatus = body.redaction;
      // 送达空间目标只由真实产物确立（跨 ref 借用防线）：占位读取不落 totalBytes——占位
      // 短总长不得成为完整性核验目标，否则同一事件的另一 ref 成功读取后，共享账本区间可
      // 覆盖占位短总长、使失败占位绑定被误认作完整原文（见 docs/issues.md 历史引用恢复项）。
      // 自愈刷新（上方哈希失配方向性分支删除 sendState 后）必经成功产物，与此守卫同口径。
      if (rowStatus?.ok !== false) binding.totalBytes = safeBytes.length;
      const unrecoverable = rowStatus?.ok === false && rowStatus.code === REDACTION_AMBIGUOUS;
      const readSettled = scanSettle(1);
      if (readSettled.ok !== true) {
        reportScanExhausted();
        // 结清越界＝exhausted 失败（§3.6 不回裁）：本事件正文不返回、ref 记录不扩散，
        // 扫描量如实上报（恰 1，结清正按它判越界）。
        return respond(token, entry, {
          status: 'exhausted',
          items: [],
          coverage: null,
          nextCursor: null,
          usage: { scannedEvents: 1, matchedEvents: 0, returnedBytes: 0 },
          detail: scanExceededDetail(readSettled),
        });
      }
      if (endByte > startByte && rowStatus?.ok !== false) {
        const ledgerKey = deliveryKeyOf(token, binding.seq, binding.inputIndex);
        const ranges = deliveries.get(ledgerKey) ?? [];
        ranges.push({ start: startByte, end: endByte });
        deliveries.set(ledgerKey, ranges);
      }
      // 补齐回喂（§3.2.2/§3.2.4）：coverage 携带该事件送达键的累计并集与剩余缺口——
      // 从账本现值计算，只作展示，不改动账本条目；读取后即知剩余缺口，不必等登记失败。
      // 两视图各自基于完整账本并集计算、各自独立截断到展示上界——缺失不以「已截断的
      // 送达视图」为基准（否则第 16 段之后实际已送达的区间会被误报为缺失）。
      // 永久歧义条目（design §3.2.2）：不列入 missingRanges（重取无效、不驱动补齐重读），
      // 另以不可补标注呈现。
      const ledgerRanges = deliveries.get(deliveryKeyOf(token, binding.seq, binding.inputIndex)) ?? [];
      const deliveredView = displayRangesOf(ledgerRanges);
      const missingView = displayRangesOf(
        unrecoverable ? [] : missingRangesOf(ledgerRanges, safeBytes.length),
      );
      return respond(token, entry, {
        status: 'ok',
        // 指令事件附片段清单（§3.2.4 items 元数据）：全文读取是按片段引用的送达前提
        //（§3.2.2 整事件送达），清单让模型能引用正确片段序号。
        items: [{
          seq: binding.seq,
          startByte,
          endByte,
          totalBytes: safeBytes.length,
          text,
          ...(Array.isArray(binding.segments) && binding.segments.length > 0
            ? { segments: binding.segments.map((segment) => ({ ...segment })) }
            : {}),
          // 逐输入条目标注（§3.2.2）：与 search 条目同口径透出，模型可辨认待处理资格形态。
          ...(Number.isSafeInteger(binding.inputIndex)
            ? {
              inputIndex: binding.inputIndex,
              ...(binding.pendingInput !== null && typeof binding.pendingInput === 'object'
                ? { pendingInput: { ...binding.pendingInput } }
                : {}),
            }
            : {}),
        }],
        coverage: {
          totalBytes: safeBytes.length,
          startByte,
          endByte,
          complete,
          omittedTailBytes: complete ? 0 : safeBytes.length - endByte,
          deliveredRanges: deliveredView.ranges.map((range) => ({ ...range })),
          missingRanges: missingView.ranges.map((range) => ({ ...range })),
          rangesTruncated: deliveredView.truncated || missingView.truncated,
          // 不可补标注（design §3.2.2 永久歧义条目）：该条目区间既不在 deliveredRanges
          // 也不在 missingRanges——占位区间永不可补，重取无效，不驱动补齐重读。
          ...(unrecoverable ? { unrecoverableRanges: [{ start: 0, end: safeBytes.length }] } : {}),
        },
        nextCursor: complete ? null : issueCursor({ ...cursorExpect, position: endByte }),
        usage: { scannedEvents: 1, matchedEvents: 1, returnedBytes: endByte - startByte },
      });
    };
    // 逐输入条目（§3.2.2 同 seq 多条）以 seq＋inputIndex 定位各自正文；送出体经 scope
    // 分桶缓存取数（通道在场为 Promise，缺席为同步值）。
    const body = sendBodyOf(entry, binding.seq, binding.inputIndex);
    if (body !== null && typeof body.then === 'function') {
      return body.then(renderReadPage);
    }
    return renderReadPage(body);
  };

  /**
   * history_context：ref 周围按原始日志顺序取邻域事件（可信/工具身份各自封装；
   * includeToolResults=false 不返回工具结果正文并标注关闭，§3.2.4）。
   * @param {object} args - `{ref, before?, after?, cursor?, includeToolResults?}`。
   * @returns {object|Promise<object>} 统一响应（送出边界脱敏通道在场时为 Promise——调用方
   *   一律按 await 消费；缺席时同步返回）。
   */
  const history_context = (args) => {
    const gate = availabilityGate();
    if (gate !== null) return gate;
    const checked = strictArgs(args, ['ref', 'before', 'after', 'cursor', 'includeToolResults']);
    if (!checked.ok) {
      return bare('failed', { code: 'invalid-arguments', detail: detail('hist.unknownField', { field: checked.field }) });
    }
    const a = checked.value;
    if (typeof a.ref !== 'string' || a.ref.length === 0) {
      return bare('failed', { code: 'invalid-arguments', detail: detail('hist.refToken') });
    }
    const binding = refs.get(a.ref);
    if (binding === undefined) {
      return bare('stale', { detail: detail('hist.refDisposed') });
    }
    const scopeHit = resolveScope(binding.scopeKey);
    if (!scopeHit.ok || scopeHit.entry.view.evidenceVersion !== binding.evidenceVersion) {
      return bare('stale', { scope: binding.scopeKey, evidenceVersion: binding.evidenceVersion, detail: detail('hist.scopeReplaced') });
    }
    const { token, entry } = scopeHit;
    const invalid = (text) => respond(token, entry, { status: 'failed', items: [], coverage: null, nextCursor: null, usage: {}, code: 'invalid-arguments', detail: text });
    const before = a.before === undefined ? CONTEXT_SPAN_DEFAULT : a.before;
    const after = a.after === undefined ? CONTEXT_SPAN_DEFAULT : a.after;
    if (!isCount(before) || !isCount(after)) return invalid(detail('hist.spanRange'));
    // 每次合计最多 100 事件（§3.2.4）：邻域窗口 span＝before+after+1 不得超 100。
    if (before + after + 1 > CONTEXT_SPAN_MAX) return invalid(detail('hist.spanCap'));
    const includeToolResults = a.includeToolResults === undefined ? true : a.includeToolResults;
    if (typeof includeToolResults !== 'boolean') return invalid(detail('hist.includeBool'));
    // 生效值＝视图采集状态 ∧ 调用参数（§3.2.4/§6.1）：配置级关闭时视图从未取得工具结果
    // 正文，即使入参缺省或显式 true 也报 false——不得以调用参数冒充已取得正文。
    const viewToolResults = entry.view.toolResultsIncluded !== false;
    const effectiveToolResults = viewToolResults && includeToolResults;

    const events = snapshotOf(entry);
    // 锚点定位含逐输入下标（§3.2.2 同 seq 多条插入消息）：普通 ref（无 inputIndex）
    // 取该 seq 首条；逐输入 ref 取同事件内对应条目。
    const index = events.findIndex((event) => event.seq === binding.seq
      && (binding.inputIndex === undefined || event.inputIndex === binding.inputIndex));
    if (index === -1) {
      return respond(token, entry, { status: 'unavailable', items: [], coverage: null, nextCursor: null, usage: {}, detail: detail('hist.anchorMissing') });
    }

    // 邻域窗口＝[windowStart, windowEnd)，翻页沿窗口前进；游标位置是窗口内绝对下标。
    const queryNorm = `ctx:${a.ref}:${before}:${after}:${effectiveToolResults}`;
    const cursorExpect = { tool: 'history_context', scopeKey: token, queryNorm, evidenceVersion: entry.view.evidenceVersion };
    const windowStart = Math.max(0, index - before);
    const windowEnd = Math.min(events.length, windowStart + before + after + 1);
    let from = windowStart;
    if (a.cursor !== undefined) {
      const hit = resolveCursor(a.cursor, cursorExpect);
      if (!hit.ok) {
        return respond(token, entry, { status: 'stale', items: [], coverage: null, nextCursor: null, usage: {}, detail: hit.mismatch ? detail('hist.cursorBoundContext') : detail('hist.cursorEvicted') });
      }
      // 游标绑定值已含窗口起点：续页直接从绑定位置读，不重复叠加基准偏移。
      from = Math.min(Math.max(hit.position, windowStart), windowEnd);
    }
    // 邻域窗口批协议（§3.6）：本页待扫量＝窗口剩余量（≤100，单批；整批被拒按剩余量缩批
    // 重试）——预扣、被拒＝exhausted（零进展）、页毕按实际扫描量结清（页返回界提前停也
    // 按实际结清）、结清越界＝exhausted 失败（不回裁）。账本缺席＝不预扣，行为不变。
    const grant = reserveScanBatch(windowEnd - from);
    if (grant.refused !== undefined) {
      reportScanExhausted();
      return respond(token, entry, {
        status: 'exhausted',
        items: [],
        coverage: null,
        nextCursor: null,
        usage: { scannedEvents: 0, matchedEvents: 0, returnedBytes: 0 },
        detail: scanRefusedDetail(grant.refused),
      });
    }
    const scanEnd = Math.min(windowEnd, from + grant.granted);
    // 候选收集（同步；窗口待扫量已按 §3.6 预扣）：正文与页字节界在送出体解析后判定——
    // 单条先受单次返回界、页界按**脱敏后**字节累计（§3.2.4）。
    const candidates = [];
    for (let position = from; position < scanEnd; position += 1) {
      const event = events[position];
      const kind = kindOf(event);
      const isToolResult = kind === 'tool';
      candidates.push({
        position,
        event,
        kind,
        // 配置级排除（视图未采集正文）与参数级排除（视图有正文、本次不返回）分开辨认：
        // 前者长度未知（null），后者长度照报（正文确在视图内，只是本次省略）。
        omitToolBody: isToolResult && !effectiveToolResults,
        bodyOmittedByView: isToolResult && !viewToolResults,
      });
    }
    /**
     * 页构造（送出边界之后，§3.2.4）：text／byteLength 取脱敏后正文（byteLength 与
     * search 条目及 read／记账同一字节空间——脱敏后整条正文长度，与显示截断无关），
     * ref 以送出体哈希签发（不可得＝null＋refUnavailable）；单条超 64KiB 截断标注、
     * 页界触界即停（本条留待下一页，游标指向本条）。
     */
    const buildPage = (bodies) => {
      const items = [];
      let pageBytes = 0;
      let pageEnd = from;
      for (let position = 0; position < candidates.length; position += 1) {
        const candidate = candidates[position];
        const { event, kind, omitToolBody, bodyOmittedByView } = candidate;
        const body = bodies[position] ?? null;
        const redactedFull = bodyOmittedByView ? null : (body === null ? '' : body.text);
        let bodyText = omitToolBody ? null : redactedFull;
        let truncated = false;
        if (bodyText !== null) {
          // 单条正文先受单次返回界（§3.2.4）：邻域条目超 64KiB 截断标注（按请求语言渲染，
          // `TRUNCATION_NOTES`），全文经 ref 走 history_read 分页——单条不得击穿页预算与
          // 累计界。
          const bodyBytes = utf8BytesOf(bodyText);
          if (bodyBytes.length > CONTEXT_PAGE_MAX_BYTES) {
            let cut = CONTEXT_PAGE_MAX_BYTES;
            while (cut > 0 && (bodyBytes[cut] & 0xc0) === 0x80) cut -= 1;
            bodyText = `${bodyDecoder.decode(bodyBytes.slice(0, cut))}${TRUNCATION_NOTES[lang].contextTruncated}`;
            truncated = true;
          }
        }
        const itemBytes = bodyText === null ? 0 : utf8BytesOf(bodyText).length;
        if (pageBytes + itemBytes > CONTEXT_PAGE_MAX_BYTES && items.length > 0) {
          // 单页返回界：本条留待下一页，游标指向本条（不静默丢事件）。
          break;
        }
        items.push({
          seq: event.seq,
          kind,
          // 生产者原文与核验状态（§3.2.1）：与 search 条目同口径（视图判定面优先）；指令
          // 事件带片段清单（§3.2.4 items 元数据）。
          producer: typeof event.producer === 'string' ? event.producer : null,
          sourceVerified: typeof event?.sourceVerified === 'boolean' ? event.sourceVerified : kind !== 'unknown',
          ...(Array.isArray(event?.segments) && event.segments.length > 0
            ? { segments: event.segments.map((segment) => ({ ...segment })) }
            : {}),
          turn: event.turn ?? null,
          text: bodyText,
          truncated,
          toolResultsIncluded: kind === 'tool' ? effectiveToolResults : null,
          omittedReason: omitToolBody ? 'includeToolResults=false' : null,
          byteLength: redactedFull === null ? null : utf8BytesOf(redactedFull).length,
          // 逐输入条目标注（§3.2.2）：与 search 条目同口径。
          ...(Number.isSafeInteger(event?.inputIndex)
            ? {
              inputIndex: event.inputIndex,
              ...(event?.pendingInput !== null && typeof event?.pendingInput === 'object'
                ? { pendingInput: { ...event.pendingInput } }
                : {}),
            }
            : {}),
          ref: issueRef(token, entry, event, body === null ? null : body.sha1, body?.redaction),
        });
        pageBytes += itemBytes;
        pageEnd = candidate.position + 1;
      }
      return { items, pageBytes, pageEnd };
    };
    /** 收尾：结清按实际迭代量（整窗已翻阅——页界提前停不回收已扫描量，§3.6）。 */
    const finish = (built) => {
      const settled = scanSettle(scanEnd - from);
      if (settled.ok !== true) {
        reportScanExhausted();
        // 结清越界＝exhausted 失败（§3.6 不回裁）：扫描量如实上报（结清正按它判越界），
        // 条目未返回故 matched／returned 计零。
        return respond(token, entry, {
          status: 'exhausted',
          items: [],
          coverage: null,
          nextCursor: null,
          usage: { scannedEvents: scanEnd - from, matchedEvents: 0, returnedBytes: 0 },
          detail: scanExceededDetail(settled),
        });
      }
      // 缩批截断（预算余量不足以覆盖整窗）＝预算停止：上报装配层（partial＋游标续页）。
      if (scanEnd < windowEnd) reportScanExhausted();
      const { items, pageBytes, pageEnd } = built;
      const reachedEnd = pageEnd >= windowEnd;
      const returnedBytes = pageBytes;
      return respond(token, entry, {
        status: reachedEnd ? 'ok' : 'partial',
        items,
        coverage: {
          anchorSeq: binding.seq,
          windowFromSeq: events[windowStart].seq,
          windowToSeq: events[windowEnd - 1].seq,
          pageFromSeq: items.length === 0 ? null : items[0].seq,
          pageToSeq: items.length === 0 ? null : items[items.length - 1].seq,
          reachedStart: from === 0,
          reachedEnd,
          omittedBefore: from,
          omittedAfter: events.length - pageEnd,
          pageByteBudgetStop: reachedEnd ? false : true,
        },
        nextCursor: reachedEnd ? null : issueCursor({ ...cursorExpect, position: pageEnd }),
        usage: { scannedEvents: scanEnd - from, matchedEvents: items.length, returnedBytes },
      });
    };
    // 送出边界（§3.2.4 惰性送出边界）：页批一次调用脱敏（内部按 1 MiB 输入上限分成若干
    // 串行隔离作业）→构造条目→再签
    // ref。通道缺席＝原文即送出面（同步完成，直调／测试形态）；在场＝Promise。
    const pairs = candidates.map(({ event }) => ({ seq: event.seq, ...(event.inputIndex !== undefined ? { inputIndex: event.inputIndex } : {}) }));
    const bodies = sendBodiesOf(entry, pairs);
    if (bodies !== null && typeof bodies.then === 'function') {
      return bodies.then((resolved) => finish(buildPage(resolved)));
    }
    return finish(buildPage(bodies));
  };

  return {
    tools: { history_search, history_read, history_context },
    grantScope,
    describeRef,
    provisionFailures,
    deliveredTextOf,
    /**
     * 送达账本查询（§3.2.2 补齐回喂的登记面数据源）：返回该事件送达键的已送达区间
     * 并集与总字节数。仅内部注入用（装配层供依据门面取数），不进模型。
     * @param {string} scopeKey - scope token。
     * @param {number} seq - 事件 seq。
     * @param {number} [inputIndex] - 逐输入条目下标（普通事件缺席）。
     * @returns {{ranges: {start: number, end: number}[], totalBytes: number | null,
     *   unrecoverable?: true}} 并集区间与 totalBytes（首次读取后在场；从未读取＝空数组＋
     *   totalBytes null）。无绑定（ref 未签发或已失效）＝{ranges: [], totalBytes: null}——
     *   与「从未读取」同形，由装配层 wrapper 把注入缺席归一为 null。`unrecoverable: true`
     *   仅在该条目送出体是边界歧义占位时携带（design §3.2.2 永久歧义：重取无效，登记面
     *   拒绝详情据此附记号、不回喂继续读取指引）。
     */
    deliveriesOf(scopeKey, seq, inputIndex = undefined) {
      const key = deliveryKeyOf(scopeKey, seq, inputIndex);
      const ledger = deliveries.get(key) ?? [];
      let totalBytes = null;
      for (const binding of refs.values()) {
        if (binding.scopeKey !== scopeKey || binding.seq !== seq) continue;
        if (inputIndex === undefined ? binding.inputIndex !== undefined : binding.inputIndex !== inputIndex) continue;
        if (Number.isSafeInteger(binding.totalBytes) && binding.totalBytes > 0) {
          totalBytes = binding.totalBytes;
          break;
        }
      }
      const hit = resolveScope(scopeKey);
      const unrecoverable = hit.ok === true && sendUnrecoverable(hit.entry, seq, inputIndex);
      return { ranges: mergeRangesOf(ledger), totalBytes, ...(unrecoverable ? { unrecoverable: true } : {}) };
    },
    /**
     * 存活 ref token 查询（§3.2.2 补齐回喂的登记面数据源）：返回该事件首个绑定的
     * ref token。仅内部注入用，不进模型。
     * @param {string} scopeKey - scope token。
     * @param {number} seq - 事件 seq。
     * @param {number} [inputIndex] - 逐输入条目下标（普通事件缺席）。
     * @returns {string | null} ref token（无绑定＝null）。
     */
    refTokenOf(scopeKey, seq, inputIndex = undefined) {
      for (const [token, binding] of refs.entries()) {
        if (binding.scopeKey !== scopeKey || binding.seq !== seq) continue;
        if (inputIndex === undefined ? binding.inputIndex !== undefined : binding.inputIndex !== inputIndex) continue;
        return token;
      }
      return null;
    },
    /**
     * 请求结束清空游标、ref、送达账本、scope 注册与各 scope 的送出体脱敏缓存
     *（§3.2.4：随请求结束清空；此后一切复用返回 stale）。
     * @returns {void}
     */
    dispose() {
      disposed = true;
      scopes.clear();
      refs.clear();
      cursors.clear();
      deliveries.clear();
      listedKeys.clear();
    },
    /**
     * 状态描述（供装配层诊断；不进模型）。
     * @returns {{reviewId: string, scopes: number, refs: number, cursors: number,
     *   deliveries: number, listedKeys: number, disposed: boolean}} 快照
     *   （listedKeys＝已列举条目数，逐输入口径）。
     */
    describe: () => ({
      reviewId,
      scopes: scopes.size,
      refs: refs.size,
      cursors: cursors.size,
      deliveries: deliveries.size,
      listedKeys: listedKeys.size,
      disposed,
    }),
  };
}

export default createHistoryToolkit;
