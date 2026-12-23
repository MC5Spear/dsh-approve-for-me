/**
 * 审查器工厂（design §5、§6；W4 提示与输出契约 + W5 路由与调用循环）。
 *
 * 与 gate 的 `review(binding, {cfg, signal})` 端口对接：成功返回 `model-allow` / `model-deny`，
 * 未取得有效结论返回 `timeout` / `failure`，由 gate 按 fallback/人工/结算路径处理。审查调用独立于
 * 执行会话：不传执行会话的 `sessionId`、不接续执行会话历史、不把结论写回执行模型上下文。部分供应商
 * （如 OpenCode Go）要求每个请求携带会话头；审查只传本次审批自己的随机关联 id，供应商据此路由，不能
 * 用它读取或接续执行会话。
 *
 * 一次审查的预算从 `binding.startedAt` 起算，覆盖路由/目录解析、材料装配、模型与工具轮、内部重试；
 * 最多首次加一次重试，共用总时限。W6 在请求进入时绑定的路由快照（`ctx.route`）在此只校验、不重新选择，
 * 排队期间的选择变化只作用于后续请求；重试不换供应商。工具轮不设独立轮数上限，受剩余总时限与实际
 * 模型额度约束。
 *
 * 每一次实际模型请求（首次、工具轮后、重试轮）都在材料消息首行带当时的一行模型时间提示（需求
 * §6.4.6、design §6.4）：读数按本次审查的原截止计算，下一轮反映工具耗时、等待与恢复；它不进入
 * 结论、原因或人工卡片的倒计时。
 *
 * 工具轮把结果追加进对话后，输入会随正常读取继续长大。每次实际请求前都按本轮路由的输入预算重新规划
 * 已累积消息：超预算先按「较早的普通工具结果 → 较早的历史页结果 → 较早的完整工具轮」裁剪，
 * 并在材料消息中说明缺的是哪类内容、可怎样继续读取；裁剪后仍放不下就明确本次不能完成、不发送请求。
 * 这不改变装配、供应商窗口配置或工具集合的语义，不把超窗当成安全拒绝，也不设独立工具轮数上限。
 *
 * 中止在途模型流时调用 `iterator.return()`，处理其异步拒绝并吞掉迟到的数据；返回超时／取消结论前
 * 有界等待流真正退出，执行位与记录都以实际退出为准，等待上限内未见退出时如实记录「退出未确认」。
 *
 * 阶段经 `ctx.onStage` 上报（design §7.1）：取得运行位后的材料装配为 `assembling`，首次模型请求前进入
 * `reviewing`；装配、调查与模型轮都在同一接件上界内取材，不为采用结论另读申请后的会话尾部，也没有
 * `rechecking` 上报（`STAGES` 里保留该名，当前审查路径不进入）。运行时据此分列 `assembleMs` 与 `reviewMs`，
 * 不假定端口调用即审查开始。模型在有效 `deny` 上给出的 `denial_kind` 经 `output-contract.js` 校验后原样落入
 * 结论的 `denialKind`（仅 `prohibited`／`unsafe`／`other`；旧 `missing_scope`／`unverified_fact` 不传播）；
 * `unverifiedFactsOf`／`continueFromOf` 是把变化复核的 `reason`／`unscanned` 转成结构化缺项与续核位置的辅助函数，
 * 当前 `review()` 没有调用它们，结论也不带 `continueFrom`。
 * 原因文本、记录与通知从 `decision-texts.js` 的同一张表取词。
 *
 * @module dsh-approve-for-me/core/reviewer
 */
import { MS_MAX } from './constants.js';
import { createDriveLetterCache } from './drive-types.js';
import { createSessionReader } from './session-read.js';
import { assembleContext, estimateTokens, fitMaterialsToBudget, planWindow } from './context-assembly.js';
import { interpreterHintOf } from './interpreter-hints.js';
import { parseConclusion } from './output-contract.js';
import { buildSystemPrompt, REVIEW_TOOL_DEFINITIONS } from './prompt.js';
import {
  compressReviewContext,
  compressionLabel,
  hasCompressibleMaterials,
  materialsMessageText,
  polishReviewMaterials,
} from './review-compression.js';
import { reviewConclusionDetail } from './decision-texts.js';
import { formatRepairInstruction, providerRateLimitedText, reviewFailureText, reviewTimerLine, streamExitText } from './review-texts.js';
import { promptLanguageOf, resolveUiLanguage } from './ui-language.js';
import { policyStore as defaultPolicyStore } from './policy-files.js';
import { createModelLimiter, createToolSupportTable, parentModelOf, resolveReviewerRoute } from './review-model.js';
import { createPathBoundary } from './path-boundary.js';
import { classifyStreamFailure, finishTag, isProviderFailure, RATE_LIMIT_BACKOFF_MS, ReviewStreamAssembler } from './review-stream.js';
import { createReviewTools, toolSchemaOf } from './review-tools.js';
import { createMaterialCatalog } from './material-sources.js';
import { createRestrictedSources } from './restricted-sources.js';

/** 同一次审批最多首次加一次重试。 */
export const MAX_REVIEW_ATTEMPTS = 2;

/** 429 无 Retry-After 短退避次数上限（design §5.3）。 */
export const MAX_RATE_LIMIT_RETRIES = 2;

/** 等待前最小余量（design §5.3）：退避后至少要还能发起一次尝试。 */
export const MIN_ATTEMPT_MS = 10_000;

/** 格式修复续推所需的最小剩余时限（design §5.2）。 */
export const FORMAT_REPAIR_MIN_MS = 15_000;

/** 可触发 1 次格式修复的 11 个解析失败码（不含 empty-response、inconsistent-conclusion）。 */
export const FORMAT_REPAIR_CODES = new Set([
  'top-level-not-object', 'unbalanced-structure', 'array-wrapped-object', 'no-json-object',
  'unterminated-json-object', 'multiple-top-level-objects', 'spliced-fragment', 'invalid-json',
  'duplicate-top-level-key', 'missing-outcome', 'invalid-field',
]);

/** 审查记录里保留的 usage 字段；只累计宿主实际提供的值，不补造。 */
const USAGE_KEYS = Object.freeze(['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']);

function addUsage(total, usage) {
  if (usage === null || typeof usage !== 'object') return total;
  for (const key of USAGE_KEYS) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

function copyUsage(usage) {
  return addUsage({}, usage);
}

/**
 * 模型服务明确报告的上下文窗口/长度拒收（design §6.6）：这次未取得结论，但可按重试额度先实质缩减
 * 再发一次；不把它当作普通不可重试失败，也不按错误文本猜测其他失败。
 */
function isContextWindowFailureCode(code) {
  if (typeof code !== 'string') return false;
  return /^(?:CONTEXT_LENGTH_EXCEEDED|CONTEXT_LENGTH|CONTEXT_WINDOW_EXCEEDED|TOKEN_LIMIT|INPUT_TOO_LONG)$/u.test(code);
}

function plannedInputBudgetOf(route) {
  return Number.isFinite(route?.plan?.inputBudget)
    ? route.plan.inputBudget
    : planWindow({ contextWindow: route?.contextWindow, defaultMaxTokens: route?.defaultMaxTokens }).inputBudget;
}

/** 压缩失败的实际阶段说明（记录/通知给稳定原因句加括号内的技术细节，不另造用户正文）。 */
function compressionFailureDetail(language, failure, facts = {}) {
  const zh = language === 'zh';
  const budget = Number.isFinite(facts.inputBudget) ? ` ${facts.inputBudget} tokens` : '';
  const estimate = Number.isFinite(facts.estimate) ? ` ${facts.estimate} tokens` : '';
  switch (failure?.code) {
    case 'compression-window-too-small':
      return zh
        ? `压缩请求的提示、来源标签与最小正文无法装入实际窗口${budget}。`
        : `The compaction prompt, source labels and minimal body do not fit the actual window${budget}.`;
    case 'compression-single-item-unrepresentable':
      return zh
        ? `单项材料连来源标签和最小正文都无法表示；没有按重叠分段掩盖这一缺口。`
        : `A single evidence item cannot be represented even with its source label and minimal body; the gap was not hidden with overlapping segments.`;
    case 'compression-service-rejected':
    case 'service-rejected':
      return zh
        ? `模型服务明确拒收了过长的输入${estimate === '' ? '' : `（估算${estimate}）`}。`
        : `The model service explicitly rejected the input as too long${estimate === '' ? '' : ` (estimated${estimate})`}.`;
    case 'compression-truncated':
      return zh
        ? '压缩回复达到生成上限，摘要没有完整结束。'
        : 'The compaction reply reached the generation limit and did not finish.';
    case 'compression-no-space':
      return zh
        ? `压缩后重新估算仍没有足够空间继续审查${budget}。`
        : `After compaction the input still did not have enough space to continue${budget}.`;
    case 'compression-no-reduction':
      return zh
        ? '摘要没有实质缩短下一次请求；同一输入没有再次压缩。'
        : 'The summary did not substantively shorten the next request; the same input was not compacted again.';
    case 'receiver-route-changed':
      return zh
        ? '压缩请求发出前当前绑定的模型路由已变化。'
        : 'The bound model route changed before the compaction request was sent.';
    default:
      return zh
        ? '压缩调用没有取得完整、正常结束的实质摘要。'
        : 'The compaction call did not return a complete, normally ended substantive summary.';
  }
}

/**
 * 调查结果里表示「没查全」的跳过类别（`search_files`／`find_files` 的统计字段，非零才有意义）。
 * 遍历跳过的链接统一记为 `symlinksSkipped`（design §4.3，不按目录或文件细分）；POSIX 因挂载类别跳过的子项
 * 记为 `mountsSkipped`（design §4.3、§4.4）；旧记录里的 `symlinkDirsSkipped`、`symlinkFilesSkipped` 原样保留，
 * 由记录视图带标签显示。
 */
const INVESTIGATION_SKIP_KEYS = Object.freeze(['filesSkippedLarge', 'filesBinary', 'filesUnreadable', 'symlinksSkipped', 'mountsSkipped', 'depthCuts', 'dirErrors']);
/** 描述已查与未查范围的字段：`read_file` 字节窗口、`list_dir` 项数、`search_files`／`find_files` 计数、历史工具的会话与序号范围。 */
const INVESTIGATION_RANGE_KEYS = Object.freeze(['scope', 'offset', 'bytes', 'size', 'nextOffset', 'total', 'returned', 'scanned', 'files', 'entriesSeen', 'seqRange', 'cutSeq']);
/** 本地状态视图：进程查询的范围（pid／match）总是进入记录，完整结果也记调用范围。 */
const LOCAL_STATE_SUMMARY_TOOLS = new Set(['process_list']);

/** 工具结果里的停止核对字段：只保留记录需要的结构，不复制不存在的值。 */
function stopSummaryOf(stop) {
  if (stop === null || typeof stop !== 'object') return undefined;
  const summary = {};
  if (typeof stop.reason === 'string') summary.reason = stop.reason;
  if (typeof stop.method === 'string') summary.method = stop.method;
  if (typeof stop.direct === 'string') summary.direct = stop.direct;
  if (typeof stop.descendants === 'string') summary.descendants = stop.descendants;
  // 停止核对的结局（design §4.5）：只有实际核对过才带，说明未确认是因为哪一种已知原因。
  if (typeof stop.outcome === 'string') summary.outcome = stop.outcome;
  if (typeof stop.waitedMs === 'number' && Number.isFinite(stop.waitedMs)) summary.waitedMs = Math.round(stop.waitedMs);
  if (typeof stop.exitCode === 'number' && Number.isFinite(stop.exitCode)) summary.exitCode = stop.exitCode;
  if (Array.isArray(stop.pids) && stop.pids.length > 0) summary.pids = stop.pids.filter((pid) => Number.isInteger(pid));
  return Object.keys(summary).length > 0 ? summary : undefined;
}

/**
 * 一次调查工具调用的记录摘要（design §8.4「调查只存工具名、状态、计数与截断说明」）。
 * 截断、跳过类别与范围取自工具返回的 `payload`，而不是执行包装层：完整的 `ok`／`empty` 结果只记
 * 名称与状态；出错、取消或超时带稳定错误码；`restricted` 结果即使状态为 ok 也记限制码；
 * 有未查部分（截断、还有更早内容、未查完或有跳过）时把跳过计数与范围一并写入；停止核对结果另记
 * `stop`，让回看者知道这次调用是否确认退出。
 * @param {unknown} name - 工具名。
 * @param {{isError?: boolean, payload?: object}} execution - `createReviewTools().execute` 的返回。
 * @returns {{name: string, status: string, code?: string, truncated?: true, hasMore?: true, incomplete?: true, skipped?: Record<string, number>, range?: Record<string, unknown>, stop?: object}}
 */
export function investigationEntryOf(name, execution) {
  const payload = execution?.payload ?? {};
  const status = typeof payload.status === 'string' ? payload.status : execution?.isError === true ? 'error' : 'ok';
  const entry = { name: String(name), status };
  const limited = status !== 'ok' && status !== 'empty' && status !== 'hit';
  if (typeof payload.code === 'string' && (limited || payload.restricted === true)) entry.code = payload.code;
  if (payload.truncated === true) entry.truncated = true;
  if (payload.hasMore === true) entry.hasMore = true;
  if (payload.incomplete === true) entry.incomplete = true;
  // 许可使用查询有未查范围或缺项时只记「没查全」，不把查询原文或操作依据写进记录摘要。
  const stop = stopSummaryOf(payload.stop);
  if (stop !== undefined) entry.stop = stop;
  const skipped = {};
  for (const key of INVESTIGATION_SKIP_KEYS) {
    if (Number.isFinite(payload[key]) && payload[key] > 0) skipped[key] = payload[key];
  }
  if (Object.keys(skipped).length > 0) entry.skipped = skipped;
  // 范围只在结果确有未查部分时记录；本地状态视图例外：完整结果也记录本次调用的范围（pid／match），
  // 否则回看者无法知道当时查的是哪个进程。
  const localState = LOCAL_STATE_SUMMARY_TOOLS.has(entry.name);
  if (localState || entry.truncated === true || entry.hasMore === true || entry.incomplete === true || entry.skipped !== undefined) {
    const range = {};
    if (localState === true && payload.scope !== null && typeof payload.scope === 'object' && !Array.isArray(payload.scope)) {
      for (const [key, value] of Object.entries(payload.scope)) {
        if (typeof value === 'number' && Number.isFinite(value)) range[key] = value;
        else if (typeof value === 'string' && value.length > 0) range[key] = value;
      }
    }
    for (const key of INVESTIGATION_RANGE_KEYS) {
      const value = payload[key];
      if (typeof value === 'number' && Number.isFinite(value)) range[key] = value;
      else if (typeof value === 'string' && value.length > 0) range[key] = value;
      else if (Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === 'number')) range[key] = value;
    }
    // `list_dir` 只回报目录总项数与条目数组：已返回项数由数组长度给出，与 total 对照即知未列出的范围。
    if (range.total !== undefined && Array.isArray(payload.entries)) range.returned = payload.entries.length;
    if (Object.keys(range).length > 0) entry.range = range;
  }
  return entry;
}

/**
 * `context-assembly.js` 的 `detectChanges` 在决定性来源不可核时把四类片段写进 `reason`；这里按片段对应到
 * 结构化缺项的 `role`／`kind`。「… changes unscanned after category scan: …」是按类别补扫后仍覆盖不到的空隙：
 * 其中可能有撤销，没查到不等于不存在，所以同样是缺项，具体区间留在 `detail`。当前 `review()` 不调用
 * `unverifiedFactsOf`／`continueFromOf`，它们保留导出供变化复核接入。
 */
const RECHECK_BLOCK_MARKERS = Object.freeze([
  { marker: ' unreadable: ', role: 'session-material', kind: 'source-unreadable' },
  { marker: ' changes unscanned after category scan: ', role: 'session-material', kind: 'gap-unscanned' },
  { marker: ' inbox projection unavailable', role: 'pending-input', kind: 'projection-missing' },
  { marker: ' pending input unreadable', role: 'pending-input', kind: 'pending-input-unreadable' },
]);
/** 片段后面还跟说明文字（宿主错误原文或未查区间）的成因；其余成因的固定尾句必须落在段尾。 */
const RECHECK_DETAIL_KINDS = new Set(['source-unreadable', 'gap-unscanned']);

/**
 * 把变化复核不完整的 `reason` 拆成结构化缺项（需求 §4.3「说明缺的是什么」；design §3.8「报告来源和缺项」）。
 * 每个不可核的来源与成因各记一项 `{ role, kind, sessionId?, sourceRole?, detail? }`：来源事件读取失败与
 * 补扫后仍覆盖不到的空缺是会话材料，投影缺失与待处理输入不可读是待处理输入；读取失败时把宿主错误原文、
 * 空隙未覆盖时把具体区间留在 `detail` 供记录回看。
 * 认不出的片段不猜类别；一条都认不出时只记一项 `other/unclassified`，不编造来源。
 * @param {string} reason - `detectChanges` 结果的 `reason`。
 * @returns {Array<{role: string, kind: string, sessionId?: string, sourceRole?: string, detail?: string}>}
 */
export function unverifiedFactsOf(reason) {
  const items = [];
  for (const segment of typeof reason === 'string' ? reason.split('; ') : []) {
    let best;
    for (const candidate of RECHECK_BLOCK_MARKERS) {
      const at = segment.indexOf(candidate.marker);
      // 固定尾句必须落在段尾；带说明文字的成因只要求片段中存在。
      if (at <= 0 || (RECHECK_DETAIL_KINDS.has(candidate.kind) !== true && at + candidate.marker.length !== segment.length)) continue;
      if (best === undefined || at < best.at) best = { ...candidate, at };
    }
    if (best === undefined) continue;
    const head = segment.slice(0, best.at);
    const space = head.indexOf(' ');
    const sourceRole = space > 0 ? head.slice(0, space) : undefined;
    const sessionId = space > 0 ? head.slice(space + 1) : head;
    items.push({
      role: best.role,
      kind: best.kind,
      ...(sessionId.length > 0 ? { sessionId } : {}),
      ...(sourceRole !== undefined ? { sourceRole } : {}),
      ...(RECHECK_DETAIL_KINDS.has(best.kind) ? { detail: segment.slice(best.at + best.marker.length) } : {}),
    });
  }
  return items.length > 0 ? items : [{ role: 'other', kind: 'unclassified' }];
}

/**
 * 把变化复核 `changes.unscanned` 里的「会话 × 事件序号区间」转成有界重读位置；没有这样的范围就不给续核
 * 位置（需求 §4.3「还有没有可用的调查途径」）。当前 `review()` 不调用，保留导出供变化复核接入。
 * @param {{unscanned?: Array<{sessionId: string, role?: string, range: [number, number]}>}} changes - `detectChanges` 的结果。
 * @returns {Array<{sessionId: string, sourceRole?: string, fromSeq: number, toSeq: number}>|undefined}
 */
export function continueFromOf(changes) {
  if (!Array.isArray(changes?.unscanned)) return undefined;
  const positions = [];
  for (const gap of changes.unscanned) {
    if (typeof gap?.sessionId !== 'string' || gap.sessionId.length === 0) continue;
    if (!Array.isArray(gap.range) || !Number.isSafeInteger(gap.range[0]) || !Number.isSafeInteger(gap.range[1])) continue;
    positions.push({
      sessionId: gap.sessionId,
      ...(typeof gap.role === 'string' && gap.role.length > 0 ? { sourceRole: gap.role } : {}),
      fromSeq: gap.range[0],
      toSeq: gap.range[1],
    });
  }
  return positions.length > 0 ? positions : undefined;
}

/** 可中止的等待；返回先到的结局。计时器不阻止进程退出。 */
function waitUntil(ms, signal, deadlineAt, now) {
  if (signal?.aborted === true) return Promise.resolve('aborted');
  if (deadlineAt !== undefined && deadlineAt - now() <= 0) return Promise.resolve('deadline');
  if (ms <= 0) return Promise.resolve('elapsed');
  const remaining = deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - now();
  if (ms >= remaining) return Promise.resolve('deadline');
  return new Promise((resolve) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve('aborted');
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve('elapsed');
    }, ms);
    timer.unref?.();
  });
}

/** 中止后等待迭代器退出的默认上限：正常适配器在 `return()` 后很快结束；超过上限仍未结束的按「退出未确认」如实记录，不无限占位。 */
export const STREAM_EXIT_WAIT_MS = 1500;

/** 进程级残留登记表的位置（与运行时同一键名）。 */
const STREAM_REGISTRY_KEY = Symbol.for('approve-for-me.stream-residual-registry');

/**
 * 实际模型调用的稳定调用键来源（design §7.4「调用键、`callSeq` 与 `CapMax_R`」）。
 *
 * 键形如 `{source}:{reviewId}:{callSeq}`：`source` 是进程级随机源，取自进程级残留登记表的 `token`，
 * 运行时实例重建与插件重载都不重置；`callSeq` 在一笔审查内按**实际发起 `llm.stream` 的次数**单调递增
 * （每个工具轮、每次内部重试各占一号），所以同一 attempt 的多个工具轮不再共用一个键。
 * 登记表按 `callKey` 唯一索引：同一实际调用重复登记返回同一 `residualId`，不同调用各计一条。
 * 登记表尚未建立时（审查器单独运行）先在同一进程级位置登记来源，运行时建立登记表时沿用。
 * @returns {string}
 */
function streamSourceOf() {
  const registry = globalThis[STREAM_REGISTRY_KEY];
  if (registry !== null && registry !== undefined && typeof registry.token === 'string' && registry.token.length > 0) return registry.token;
  const token = `afsrc-${Math.random().toString(36).slice(2, 10)}`;
  globalThis[STREAM_REGISTRY_KEY] = { version: 0, token };
  return token;
}

/**
 * 消费一次模型流，并在信号中止时主动结束迭代器。
 *
 * 中止后不再读取。原读取终止即可确认退出；仅有 return() 的终止结果时，还要等原读取结算。
 * 退出动作失败只作诊断，不代表读取失败。两者都没有终止证据时，交给登记表保留计数。
 */
function consumeWithAbort(iterable, assembler, signal, now, log) {
  let iterator;
  let settled = false;
  let reading = false;
  let returnPending = false;
  let returned = false;
  let returnError;
  let lateChunksDropped = 0;
  let assemblerRef = assembler;
  let resolveExit;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  const confirmExit = (status, error) => resolveExit({
    status,
    ...(error === undefined ? {} : { error }),
    lateChunksDropped,
  });
  let resolveConsume;
  let rejectConsume;
  const consumed = new Promise((resolve, reject) => { resolveConsume = resolve; rejectConsume = reject; });
  const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    // 结算时同步解引用装配器：挂起的 next() 迟到结束时不会再写入它，它随之可回收（design §7.4）。
    assemblerRef = undefined;
    cleanup();
    fn(value);
  };
  const checkReturn = () => {
    if (!reading && !returnPending) confirmExit(returned ? 'returned' : 'unconfirmed', returnError);
  };
  const close = async () => {
    returnPending = true;
    try {
      const stop = iterator.return;
      if (typeof stop === 'function') {
        returned = (await stop.call(iterator))?.done === true;
        if (!returned) returnError = new Error('return() did not report done:true');
      }
    } catch (error) {
      returnError = error ?? new Error('return() failed');
    } finally {
      returnPending = false;
      checkReturn();
    }
    if (returnError !== undefined) log.warn(`模型流 return() 未确认退出：${String(returnError?.message ?? returnError)}`);
  };
  const onAbort = () => {
    settle(resolveConsume, { aborted: true, exit, exitStartedAt: now() });
    void close();
  };
  try {
    iterator = iterable[Symbol.asyncIterator]();
    if (typeof iterator?.next !== 'function') throw new TypeError('Missing iterator.next');
  } catch (error) {
    // 已发起调用，但连读取器都没取得，不能当作一次读取失败。
    return { unavailable: true, error };
  }
  if (signal?.aborted === true) {
    onAbort();
    return consumed;
  }
  signal?.addEventListener?.('abort', onAbort, { once: true });
  (async () => {
    try {
      while (settled !== true) {
        reading = true;
        let step = await iterator.next();
        reading = false;
        if (settled === true) {
          // 迟到的 next() 结局：done 说明流确已结束；仍交付数据时直接丢弃并只计丢弃块数（至多 1）。
          if (step.done === true) confirmExit('returned', returnError);
          else {
            lateChunksDropped = Math.min(1, lateChunksDropped + 1);
            checkReturn();
          }
          return;
        }
        if (step.done === true) {
          confirmExit('completed');
          settle(resolveConsume, { aborted: false, exit });
          return;
        }
        assemblerRef.push(step.value);
        // 下一次读取可能永久挂起，不能把前一块留在异步函数的栈帧里。
        step = undefined;
      }
    } catch (error) {
      confirmExit('rejected', error);
      if (settled !== true) settle(rejectConsume, error);
    }
  })();
  return consumed;
}

/**
 * 有界等待流退出：先到者为准。到期仍无结局按 `unconfirmed` 返回，并带回实际等待时长。
 * @param {Promise<{status: string, error?: unknown}>} exit
 * @param {number} waitMs
 * @param {() => number} now
 * @param {number} startedAt
 * @returns {Promise<{status: string, error?: unknown, waitedMs: number}>}
 */
async function waitForStreamExit(exit, waitMs, now, startedAt) {
  let timer;
  const bounded = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'unconfirmed' }), Math.max(0, waitMs - (now() - startedAt)));
    timer.unref?.();
  });
  try {
    // 所有观察提前结束但仍无证据时，也要等到窗口到期才登记。
    const outcome = await Promise.race([exit.then((result) => result.status === 'unconfirmed' ? bounded : result), bounded]);
    return { ...outcome, waitedMs: Math.max(0, now() - startedAt) };
  } finally {
    clearTimeout(timer);
  }
}

// 迟到观察可能持续到进程退出，回调不能捕获审查请求或端口。
function observeLateExit(exit, now, startedAt, waitedMs) {
  return exit.then((outcome) => ({
    ...outcome,
    waitedMs: Math.max(waitedMs, now() - startedAt),
    waitPath: 'waitable',
  }));
}

const textMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }] });

/** 历史读取工具的结果：工具轮回填重规划时排在普通工具结果之后裁剪。 */
const HISTORY_RESULT_TOOLS = new Set(['history_page', 'history_search']);

/**
 * 一条消息实际进入模型输入的文字：文本块与工具调用参数都计入，推理块不在其中。
 * @param {object} message
 * @returns {string}
 */
function messageInputText(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  return parts.map((part) => {
    if (typeof part?.text === 'string') return part.text;
    if (typeof part?.arguments === 'string') return part.arguments;
    return '';
  }).filter((text) => text.length > 0).join('\n');
}

/** 一条 assistant 消息里工具调用 id 到工具名的映射（裁剪说明要写清省略的是哪类结果）。 */
function toolCallNamesOf(assistant) {
  const names = new Map();
  for (const part of Array.isArray(assistant?.content) ? assistant.content : []) {
    if (part?.type === 'tool-call' && typeof part.id === 'string' && typeof part.name === 'string') names.set(part.id, part.name);
  }
  return names;
}

/**
 * 把追加消息按工具轮分组：assistant 工具调用消息与其后的 tool 结果同属一轮。
 * 只处理本次循环追加的消息；材料消息（index 0）单独保留，永不随这轮裁剪省略。
 * @param {object[]} messages
 * @returns {Array<{assistant: object, names: Map<string, string>, tools: Array<{message: object}>}>}
 */
function toolRoundsOf(messages) {
  const rounds = [];
  for (let index = 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === 'assistant') {
      rounds.push({ assistant: message, names: toolCallNamesOf(message), tools: [] });
    } else if (message?.role === 'tool' && rounds.length > 0) {
      rounds.at(-1).tools.push({ message });
    }
  }
  return rounds;
}

/**
 * 从工具结果正文中提取可续读位置：裁剪或删除结果时把真实游标一并写进说明，
 * 模型不必凭记忆或猜测继续读取。只认结构化字段，不从自然语言推断。
 * @param {unknown} text
 * @returns {string | undefined}
 */
function toolContinuationOf(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return undefined;
  }
  const candidates = [
    ['nextOffset', 'nextOffset'],
    ['nextBeforeSeq', 'beforeSeq'],
    ['nextAfterPath', 'afterPath'],
    ['nextAfterLine', 'afterLine'],
    ['nextPath', 'afterPath'],
    ['eventSeq', 'eventSeq'],
  ];
  const found = [];
  const visit = (node, depth = 0) => {
    if (node === null || typeof node !== 'object' || depth > 2 || found.length >= 3) return;
    for (const [key, label] of candidates) {
      if (node[key] !== undefined && node[key] !== null && (typeof node[key] === 'string' || typeof node[key] === 'number')) {
        found.push(`${label}=${String(node[key])}`);
      }
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(payload);
  return found.length === 0 ? undefined : found.join(', ');
}

/** 不拆开 Unicode 码点地截取前 `max` 个字符。 */
function codePointHeadOf(text, max) {
  if (typeof text !== 'string' || max <= 0) return '';
  if (text.length <= max) return text;
  let head = text.slice(0, max);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return head;
}

/**
 * 单条结果正文只交付前 1,200 字符时，续查位置必须按实际交付的正文重算，不能沿用完整结果的
 * `nextOffset`：否则模型会从本次没看到的页尾继续，跳过中间的原文。返回可交给模型的 JSON 预览与续读说明。
 * @param {string} name - 工具名（`read_file` 的 offset/nextOffset 按 UTF-8 字节计）。
 * @param {object} payload - 已解析的工具结果。
 * @param {number} limit - 预览 JSON 的目标字符上限。
 * @returns {{text: string, continuation: string} | undefined}
 */
function trimmedJsonResult(name, payload, limit) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const bodyField = typeof payload.text === 'string' ? 'text'
    : typeof payload.content === 'string' ? 'content'
    : undefined;
  if (bodyField === undefined) return undefined;
  const body = payload[bodyField];
  const offset = typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0 ? payload.offset : 0;
  const byteBased = name === 'read_file' || (typeof payload.bytes === 'number' && typeof payload.nextOffset === 'number');
  // 先按比例估一个保留长度，再逐步收缩，直到序列化结果不超过预览预算。
  let keep = Math.min(body.length, Math.max(64, Math.floor((limit - 160) * 0.7)));
  const build = (k) => {
    const delivered = codePointHeadOf(body, k);
    const consumed = byteBased ? Buffer.byteLength(delivered, 'utf8') : delivered.length;
    const nextOffset = offset + consumed;
    const total = byteBased
      ? (typeof payload.size === 'number' ? payload.size : undefined)
      : (typeof payload.total === 'number' ? payload.total : undefined);
    const hasMore = total === undefined ? k < body.length : nextOffset < total;
    // 原结果自带的续读说明（`message`/`note`）按完整结果计算，可能写着页尾 nextOffset；
    // 预览已重算位置，不能把这些旧说明原样交给模型。
    const { message: _message, note: _note, ...rest } = payload;
    const preview = {
      ...rest,
      [bodyField]: delivered,
      offset,
      nextOffset,
      ...(typeof payload.chars === 'number' ? { chars: delivered.length } : {}),
      ...(typeof payload.bytes === 'number' ? { bytes: consumed } : {}),
      truncated: true,
      hasMore,
      reviewPreview: 'only the delivered head was kept; nextOffset is calculated from it',
    };
    return { text: JSON.stringify(preview), nextOffset, hasMore };
  };
  let built = build(keep);
  while (built.text.length > limit && keep > 0) {
    keep = Math.floor(keep / 2);
    built = build(keep);
  }
  if (built.text.length > limit) {
    // 单个 JSON 字段结构本身就超过预算：整份结果只作省略说明，不猜位置。
    return undefined;
  }
  const nextLabel = byteBased ? `nextOffset=${built.nextOffset}` : `nextOffset=${built.nextOffset}`;
  return {
    text: built.text,
    continuation: `${nextLabel}（本次只交付前 ${keep} 字符的正文；按交付头部重算，不是原结果页尾的 nextOffset）`,
  };
}

/**
 * 最新工具结果只保留开头预览时的正文与续查说明。历史翻页/搜索的批量结果若整体放不下，
 * 退回成明确省略说明，保住翻页游标（`nextBeforeSeq`），不把未交付的项当作已看过。
 */
function previewResultText(name, text, limit) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (payload !== undefined) {
    const trimmed = trimmedJsonResult(name, payload, limit);
    if (trimmed !== undefined) return trimmed;
    if (Array.isArray(payload.events) || Array.isArray(payload.hits)) {
      const kept = payload.events !== undefined
        ? `events=${Array.isArray(payload.events) ? payload.events.length : 0}`
        : `hits=${Array.isArray(payload.hits) ? payload.hits.length : 0}`;
      const continuation = [];
      if (typeof payload.nextBeforeSeq === 'number') continuation.push(`beforeSeq=${payload.nextBeforeSeq}`);
      if (typeof payload.eventSeq === 'number') continuation.push(`eventSeq=${payload.eventSeq}`);
      const note = `本批 ${kept} 条因本次窗口不足未交付；不要当作已经看过。用更小的 maxMessages/limit 重读同一范围${continuation.length > 0 ? `；更早未交付范围从 ${continuation.join('、')} 继续` : ''}。`;
      return {
        text: JSON.stringify({
          status: payload.status ?? 'ok',
          reviewPreview: 'batch-not-delivered',
          note,
          ...(typeof payload.seqRange === 'undefined' ? {} : { seqRange: payload.seqRange }),
          ...(typeof payload.nextBeforeSeq === 'number' ? { nextBeforeSeq: payload.nextBeforeSeq } : {}),
          ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
        }),
        continuation: continuation.length > 0 ? `${continuation.join(', ')}（本批其余条目未交付）` : undefined,
      };
    }
  }
  return { text: codePointHeadOf(text, limit), continuation: toolContinuationOf(text) };
}

/**
 * 单条工具结果被省略时的原位说明（两语）。位置保留在消息序列里，模型能看出这次查询的返回正文缺了什么、
 * 可以用哪些参数按更小范围或续读位置重新取得，而不会把省略误当成完整结果或空结果。
 */
function toolResultTrimNote(language, toolName, chars, continuation) {
  const name = typeof toolName === 'string' && toolName.length > 0 ? toolName : 'tool';
  const at = typeof continuation === 'string' && continuation.length > 0
    ? language === 'zh' ? ` 本次返回的续读位置：${continuation}。` : ` Continuation for this result: ${continuation}.`
    : '';
  return language === 'zh'
    ? `【已裁剪】这条 ${name} 工具结果因累计输入超出模型窗口已省略（原 ${chars} 字符）。缺少的是该次查询的返回正文；需要时请用更小范围重新读取（read_file 的 offset/maxBytes、list_dir 的 offset、search_files 的 afterPath/afterLine、history_page 的 beforeSeq/maxMessages），或用返回的 nextOffset 续读。${at}`
    : `[Trimmed] This ${name} tool result was omitted because the accumulated input exceeded the model window (original ${chars} characters). What is missing is the returned body of that query; if needed, read again with a narrower range (read_file offset/maxBytes, list_dir offset, search_files afterPath/afterLine, history_page beforeSeq/maxMessages), or continue from the returned nextOffset.${at}`;
}

/**
 * 已追加调查内容被裁剪后的累计说明（两语）。写进材料消息末尾，让模型知道较早的哪类内容被省略、
 * 缺的是查询返回正文、可以怎样继续；同时说明委托、限制、本次动作与最近材料没有随这轮裁剪。
 */
function appendedTrimNotice(language, toolResults, rounds, previewed = 0, continuations = []) {
  const parts = [];
  if (toolResults > 0) parts.push(language === 'zh' ? `较早的工具结果 ${toolResults} 条` : `${toolResults} older tool results`);
  if (rounds > 0) parts.push(language === 'zh' ? `较早的工具轮次 ${rounds} 个` : `${rounds} older tool rounds`);
  // 最近一轮不整段省略，只在仍放不下时保留开头预览；说明必须让模型知道正文其余部分不在场。
  if (previewed > 0) parts.push(language === 'zh' ? `最近的工具结果 ${previewed} 条只保留开头预览` : `${previewed} latest tool result(s) kept as a head preview`);
  if (parts.length === 0) return '';
  const at = continuations.length > 0
    ? language === 'zh'
      ? ` 被整轮省略的结果中可续读的位置：${continuations.slice(0, 6).join('；')}。`
      : ` Continuation positions from the omitted round(s): ${continuations.slice(0, 6).join('; ')}.`
    : '';
  return language === 'zh'
    ? `【已裁剪】本次调查累计输入超出模型窗口；已省略或截短${parts.join('、')}。缺少的是较早读取的返回正文或最近结果开头以外的内容；如仍需要，请按更小范围或返回的续读位置重新读取。委托、限制、本次动作与最近材料未被裁剪。${at}`
    : `[Trimmed] The accumulated investigation input exceeded this model window; omitted or shortened ${parts.join(' and ')}. What is missing is the returned body of those earlier reads or the part beyond the head preview of the latest result; if still needed, read again with a narrower range or the returned continuation position. The delegation, limits, current action, and recent material were not trimmed.${at}`;
}

/**
 * 每次实际模型请求前，按本次路由的输入预算重新规划「材料预算基线 + 已追加的 assistant/tool 消息」。
 *
 * 初始材料已由装配阶段按同一 `inputBudget` 裁剪。工具轮追加消息后先按顺序处理旧结果，
 * 必要时再压缩初始材料中的普通背景，不重跑调查，也不设独立工具轮数上限：
 * 1. 先替换较早的普通工具结果为简短的原位说明；
 * 2. 再替换较早的 `history_page`／`history_search` 结果；
 * 3. 仍超预算时整轮删除较早的 assistant 工具调用及其结果，并在材料消息里累计说明。
 * 每步之后都按实际剩余输入重新估算，一旦不超预算立即停止；材料消息里的委托、限制、本次动作与最近相关
 * 变化不参与这轮裁剪。裁剪后仍放不下时返回 `ok:false`，调用方据此结束本次审查且不发出请求。
 *
 * @param {object[]} messages - 当前请求的消息数组（index 0 是材料消息）。
 * @param {{baselineTokens: number, inputBudget: number, language: 'zh'|'en', state: {toolResults: number, rounds: number, trimmed: Set<object>}, trimBackground?: (excess: number) => number}} input
 *   `state` 在一次决定尝试内跨轮保留：同一批已被替换或删除的内容不在后续轮次重复计数，累计说明也不会在下一轮消失。
 * @returns {{ok: boolean, notice: string, estimated: number, toolResults: number, rounds: number}}
 */
function trimAppendedForBudget(messages, { baselineTokens, inputBudget, language, state, trimBackground }) {
  let base = Number.isFinite(baselineTokens) && baselineTokens > 0 ? baselineTokens : 0;
  state ??= { toolResults: 0, rounds: 0, previewed: 0, trimmed: new Set() };
  if (!(state.trimmed instanceof Set)) state.trimmed = new Set();
  if (!Number.isFinite(state.previewed)) state.previewed = 0;
  if (!Array.isArray(state.continuations)) state.continuations = [];
  if (!(state.continuationByMessage instanceof Map)) state.continuationByMessage = new Map();
  const rememberContinuation = (message, continuation) => {
    if (typeof continuation === 'string' && continuation.length > 0) state.continuationByMessage.set(message, continuation);
  };
  const notice = () => appendedTrimNotice(language, state.toolResults, state.rounds, state.previewed, state.continuations);
  const appendedText = () => messages.slice(1).map(messageInputText).join('\n');
  // 计入材料与省略说明之间的空行，以及材料与首轮工具消息的分隔符。
  const estimate = () => base + estimateTokens(notice() ? `\n\n${notice()}` : '') + estimateTokens(messages.length > 1 ? `\n${appendedText()}` : '');
  const result = () => ({ ok: estimate() <= inputBudget, notice: notice(), estimated: estimate(), toolResults: state.toolResults, rounds: state.rounds });
  // 没有可用的输入预算时不把消息当作超窗（路由绑定已处理不可行窗口）；只有明确的数值预算才裁剪。
  if (!Number.isFinite(inputBudget) || inputBudget < 0) return result();
  if (estimate() <= inputBudget) return result();
  const rounds = toolRoundsOf(messages);
  // 最近一轮工具结果是本次结论的直接依据：先裁较早轮次，最后才截短它的开头预览。
  const olderRounds = rounds.slice(0, -1);
  const latestRound = rounds.at(-1);
  const trimTool = (tool, name) => {
    if (state.trimmed.has(tool.message)) return;
    const text = messageInputText(tool.message);
    const chars = text.length;
    const continuation = toolContinuationOf(text);
    rememberContinuation(tool.message, continuation);
    tool.message.content = [{ type: 'text', text: toolResultTrimNote(language, name, chars, continuation) }];
    state.trimmed.add(tool.message);
    state.toolResults += 1;
  };
  const previewTool = (tool, name) => {
    if (state.trimmed.has(tool.message)) return;
    const text = messageInputText(tool.message);
    const preview = previewResultText(name, text, 1200);
    const head = preview.text;
    const continuation = preview.continuation;
    rememberContinuation(tool.message, continuation);
    const at = typeof continuation === 'string' && continuation.length > 0
      ? language === 'zh' ? ` 续读位置：${continuation}。` : ` Continuation: ${continuation}.`
      : '';
    tool.message.content = [{ type: 'text', text: `${head}\n\n${language === 'zh' ? `【已截短】最近一次 ${name} 返回因可用窗口不足只保留了开头（原 ${text.length} 字符）；缺少的正文不在本次请求里，不要按完整结果的页尾位置续查。请按更小范围重读，或使用上面按实际交付内容重算的续读位置。${at}` : `[Truncated] Only the beginning of the latest ${name} result was kept because the available window is full (original ${text.length} characters); the missing body is not in this request, so do not resume from the full result's page tail. Read again with a narrower range, or use the continuation recalculated from what was actually delivered.${at}` }` }];
    state.trimmed.add(tool.message);
    state.previewed += 1;
  };
  // 1. 较早的普通工具结果（不含历史页）。
  for (const round of olderRounds) {
    for (const tool of round.tools) {
      if (estimate() <= inputBudget) break;
      const name = round.names.get(tool.message.toolCallId);
      if (HISTORY_RESULT_TOOLS.has(name)) continue;
      trimTool(tool, name);
    }
    if (estimate() <= inputBudget) break;
  }
  // 2. 较早的历史页结果：它们通常最大，且可按 beforeSeq／maxMessages 分段重读。
  if (estimate() > inputBudget) {
    for (const round of olderRounds) {
      for (const tool of round.tools) {
        if (estimate() <= inputBudget) break;
        const name = round.names.get(tool.message.toolCallId);
        if (!HISTORY_RESULT_TOOLS.has(name)) continue;
        trimTool(tool, name);
      }
      if (estimate() <= inputBudget) break;
    }
  }
  // 3. 仍放不下时整轮删除较早的工具轮，并在材料消息中累计说明省略的轮次与结果数。
  // 每删一轮立即从 messages 移除并重新估算，一旦不超预算立即停止；从最早的轮开始，最近的工具轮始终保留。
  if (estimate() > inputBudget) {
    for (const round of olderRounds) {
      if (estimate() <= inputBudget) break;
      const removed = new Set([round.assistant, ...round.tools.map((tool) => tool.message)]);
      let alsoTrimmed = 0;
      for (const tool of round.tools) {
        if (state.trimmed.has(tool.message)) alsoTrimmed += 1;
      }
      const kept = messages.filter((message, index) => index === 0 || !removed.has(message));
      // 整轮删除会把结果里的游标一起带走；在累计说明里保留可用位置，便于同一上界内续读。
      for (const tool of round.tools) {
        const continuation = state.continuationByMessage.get(tool.message) ?? toolContinuationOf(messageInputText(tool.message));
        if (continuation !== undefined && !state.continuations.includes(continuation)) state.continuations.push(continuation);
      }
      messages.length = 0;
      messages.push(...kept);
      // 整轮删除后，已计入的单条裁剪不再单独计数；轮次说明已经涵盖该轮的结果。
      state.toolResults = Math.max(0, state.toolResults - alsoTrimmed);
      state.rounds += 1;
    }
  }
  // 4. 先给最近一轮完整结果腾出空间，只省略可从原历史查回的较早普通背景。
  if (estimate() > inputBudget && latestRound && trimBackground) {
    base = trimBackground(estimate() - inputBudget);
  }
  // 5. 仍放不下时才截短最近一轮结果，保留开头与续读说明，不整段丢弃结论所依据的最近证据。
  if (estimate() > inputBudget && latestRound !== undefined) {
    for (const tool of latestRound.tools) {
      if (estimate() <= inputBudget) break;
      previewTool(tool, latestRound.names.get(tool.message.toolCallId));
    }
  }
  return result();
}

/** 裁剪后仍放不下时的结束说明：写清超出量、已省略的类别与本次不能完成的原因（不冒充安全拒绝）。 */
function inputOverWindowDetail(language, { estimated, inputBudget, toolResults, rounds }) {
  return language === 'zh'
    ? `需要发送的累计输入估算 ${estimated} tokens 超过本次路由的输入预算 ${inputBudget} tokens；已按顺序省略较早的工具结果 ${toolResults} 条与工具轮次 ${rounds} 个，仍放不下。本次不能完成，缺的是能装进该窗口的审查材料与调查返回内容；请缩小读取范围或减少调查轮次后重试。`
    : `The accumulated input to send is estimated at ${estimated} tokens against this route's input budget of ${inputBudget}; after omitting ${toolResults} older tool results and ${rounds} older tool rounds it still does not fit. This review cannot complete: the missing part is review material and investigation output that fit the window; retry with a narrower read range or fewer investigation rounds.`;
}

/**
 * 建立审查器。
 * @param {object} deps
 * @param {object | (() => object)} deps.llm - 宿主 `ctx.llm`，或返回它的读取函数。
 * @param {() => number} [deps.now]
 * @param {{warn: Function}} [deps.log]
 * @param {object} [deps.policyStore] - 随包策略加载器；缺省用进程内共享实例。
 * @param {object} [deps.cache] - W2 提取缓存。
 * @param {object | (() => object)} [deps.services] - 宿主服务：`sessionQuery`、`sessionController`、`agents`、
 *   `sessionProjections`、`fs`、`sessionQuery.filterEvents`、`readCurrentInstructions`。
 * @param {(deps: object, options?: object) => object} [deps.readerFactory]
 * @param {(sessionId: string, binding: object) => unknown} [deps.sessionChoiceOf] - 会话级审查模型选择。
 * @param {object} [deps.modelLimiter] - 模型路由并发窗口；传 `false` 表示由 W6 调度器负责。
 * @param {object} [deps.toolSupport] - 共享的工具能力表；缺省每个工厂一个。
 * @param {(summary: object) => void} [deps.record] - 审查汇合记录出口（W7）；只读摘要，不改变结论。
 * @param {number} [deps.streamExitWaitMs] - 中止在途流后等待其退出的上限（缺省 {@link STREAM_EXIT_WAIT_MS}）。
 * @returns {{review: Function, toolSupport: object, modelLimiter: object | null}}
 */
export function createReviewer(deps = {}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? { warn: () => {} };
  const policyStore = deps.policyStore ?? defaultPolicyStore;
  const toolSupport = deps.toolSupport ?? createToolSupportTable();
  const limiter = deps.modelLimiter === false ? null : (deps.modelLimiter ?? createModelLimiter({ now }));
  const readerFactory = typeof deps.readerFactory === 'function' ? deps.readerFactory : createSessionReader;
  const streamExitWaitMs = Number.isSafeInteger(deps.streamExitWaitMs) && deps.streamExitWaitMs >= 0 ? deps.streamExitWaitMs : STREAM_EXIT_WAIT_MS;
  let messageSeq = 0;
  const nextMessageId = () => `afm-review-${(messageSeq += 1).toString(36)}`;

  const llmOf = () => (typeof deps.llm === 'function' ? deps.llm() : deps.llm);
  const servicesOf = (binding) => (typeof deps.services === 'function' ? deps.services(binding) : (deps.services ?? {}));

  /**
   * 审查一次审批请求。
   * @param {object} binding - W1 动作绑定。
   * @param {{cfg: object, signal?: AbortSignal, route?: object}} ctx - gate 传入的生效配置、复合信号与
   *   W6 在请求进入时绑定的路由快照（`{provider, model, effort, effortRequested, layer, match}`）。
   *   传入 `route` 时只校验该路由，不重新读取会话选择、父映射或全局默认。
   *   `ctx.onModelCall({callKey, callSeq, provider, model, attempt})` 在每次实际发起 `llm.stream` 的同一同步步骤里
   *   上报（运行时据此更新持位登记）；`ctx.onModelCallEnd({callKey, status, attempt})` 在该次调用确认结束时上报
   *   （自然结束，或中止后 `returned`／`completed`／`rejected`），未确认退出（仍可能在等）的调用不上报。
   * @returns {Promise<{kind: 'model-allow'|'model-deny'|'timeout'|'failure', reason: string, risk?: string,
   *   failureCode?: string, timedOut?: boolean, cancelled?: boolean, route?: object, provider?: string, model?: string,
   *   effort?: string, streamExit?: object, streamExitWait?: Promise<object>, streamExitNote?: string, attempts?: object[],
   *   usage?: object, finish?: string, toolSupport?: string, degraded?: object[], policy?: object,
   *   denialKind?: 'prohibited'|'unsafe'|'other'}>
   *   模型在有效 `deny` 上给出的合法 `denial_kind` 原样落在 `denialKind`；缺失或无效时不带该字段，
   *   旧 `missing_scope`／`unverified_fact` 不作为模型结论字段传播。其他字段见 `model-allow`／`model-deny` 的结论契约。
   */
  async function review(binding, ctx = {}) {
    const cfg = ctx.cfg ?? {};
    const humanOptions = { humanDuringReview: ctx.humanDuringReview === true, humanAfterReview: ctx.humanAfterReview === true };
    // 提示词语言（`language.prompt`，旧 `language.agent` 仅作 raw 回退）只决定宪章、工具说明、压缩指导等模型输入；
    // 界面/用户可见文案语言（`language.ui` 解析结果）决定 rationale 语言要求、失败/超时/取消说明、材料与记录理由。
    const promptLanguage = promptLanguageOf(cfg);
    const language = (() => {
      if (ctx.uiLanguage === 'zh' || ctx.uiLanguage === 'en') return ctx.uiLanguage;
      if (typeof deps.uiLanguage === 'function') {
        try {
          const value = deps.uiLanguage();
          if (value === 'zh' || value === 'en') return value;
        } catch { /* 解析失败按界面语言回退 */ }
      }
      if (deps.uiLanguage !== null && deps.uiLanguage !== undefined && typeof deps.uiLanguage.resolve === 'function') {
        return deps.uiLanguage.resolve(cfg);
      }
      return resolveUiLanguage(cfg);
    })();
    const reviewer = cfg.reviewer ?? {};
    const timeoutMs = reviewer.timeoutMs;
    // 共享盘读取设置（design §4.4）：同一申请只从请求进入时的配置快照读一次，补读与全部文件工具调用共用这一个读数；
    // 只有生效配置里严格等于 `true` 才按开启处理，缺失、读不到或配置读取失败一律按关闭。配置本身读不到时记 null。
    // 它只进入调查工具与补读，不进入接管判定、gate 或 allowEscalationTo。
    const shareReads = typeof binding?.shareReads === 'boolean'
      ? binding.shareReads
      : (ctx.cfg === null || ctx.cfg === undefined ? null : cfg.reviewer?.allowShareReads === true);
    const meta = {
      approvalId: binding?.approvalId,
      callId: binding?.callId,
      sessionId: binding?.sessionId,
      language,
      promptLanguage,
      uiLanguage: language,
      shareReads,
      route: undefined,
      // 实际调用的 provider/model/effort 顶层副本：W6 记录的 actualProvider/actualModel 以此为准，与请求绑定、限流同源。
      provider: undefined,
      model: undefined,
      effort: undefined,
      // 中止在途流后的退出结局（status/waitedMs/error）；未确认或报错时另有 streamExitNote 说明。
      streamExit: undefined,
      // 未确认退出时交给运行时的剩余退出 promise（解析为 {status, waitedMs, error?}）；确认退出不设置。
      streamExitWait: undefined,
      streamExitNote: undefined,
      attempts: [],
      // 实际模型调用次数与其中的压缩调用次数：与尝试次数分开记录（需求 §6.4.6、§6.6）。
      modelCalls: 0,
      // 分项计数只作上限控制与归因（design §5.1）：格式修复 ≤1、限流短退避 ≤2，不构成总数公式。
      formatRepairs: 0,
      rateLimitRetries: 0,
      rateLimitWaitMs: 0,
      parseCodes: [],
      compressionCalls: 0,
      usage: {},
      finish: undefined,
      policy: undefined,
      materials: undefined,
      tools: { rounds: 0, calls: 0, failures: 0 },
      toolMs: 0,
      degraded: [],
      failureCode: undefined,
      failureCategory: undefined,
      streamCallId: undefined,
      timedOut: false,
      cancelled: false,
      reviewerTimeoutMs: timeoutMs,
    };
    let recorded = false;
    let tools;
    // 盘符查询的残留登记不依赖工具集是否建立：装配失败、取消或到点时也要能交给运行时。
    const driveResidualWaits = [];
    /** 终态返回值带上未确认退出的调查残留（运行时要等它们实际退出），但绝不写入记录 meta。 */
    const residualWaitsOf = () => {
      const out = [];
      try {
        const current = tools?.state?.()?.local?.residualWaits;
        if (Array.isArray(current)) out.push(...current);
      } catch { /* 工具集不可读时仍返回盘符残留 */ }
      out.push(...driveResidualWaits);
      const seen = new Set();
      return out.filter((item) => typeof item?.wait?.then === 'function' && !seen.has(item.wait) && seen.add(item.wait));
    };
    const record = (result) => {
      if (recorded) return result;
      recorded = true;
      meta.kind = result.kind;
      meta.reason = result.reason;
      meta.risk = result.risk;
      meta.failureCode = result.failureCode;
      meta.failureCategory = result.failureCategory;
      // `rationaleTruncated` 不在此处设置（design §5.5）：解析不裁理由，记录出口先按完整内容
      // 脱敏、再按 4000 字符限长，实际只保存了部分理由时由记录侧标记。
      if (result.truncated === true) meta.truncated = true;
      if (result.streamExit !== undefined) meta.streamExit = result.streamExit;
      if (result.streamWait !== undefined) meta.streamWait = result.streamWait;
      if (result.streamCallId !== undefined) meta.streamCallId = result.streamCallId;
      try {
        deps.record?.({ ...meta });
      } catch (error) {
        log.warn(`审查记录回调失败：${String(error?.message ?? error)}`);
      }
      const waits = residualWaitsOf();
      return waits.length > 0 ? { ...result, localResidualWaits: waits } : result;
    };
    const resultWithMeta = (fields) => ({ ...meta, ...fields });
    // `finishReason` 只记模型流结束段报告的五种（design §8.4、§10.5）：`error`/`aborted` 不附内部码，
    // 插件自己结束审查（超时、取消）不是流的停止原因，流没有报告时不写。
    const STREAM_FINISHES = Object.freeze(['stop', 'tool-calls', 'max-tokens', 'error', 'aborted']);
    const streamFinishOf = (finish) => {
      if (finish === null || finish === undefined) return undefined;
      const raw = typeof finish === 'string' ? finish : typeof finish.kind === 'string' ? finish.kind : undefined;
      // `finishTag()` 给 error/aborted 附内部码（如 `error:AUTH`）；记录只留五种结束原因本身。
      const kind = typeof raw === 'string' && raw.includes(':') ? raw.slice(0, raw.indexOf(':')) : raw;
      return STREAM_FINISHES.includes(kind) ? kind : undefined;
    };
    const failure = (code, detail, extra = {}) => record(resultWithMeta({
      kind: 'failure',
      // 限流耗尽按实际短退避次数选句；`parse-invalid` 在格式修复后仍失败时附说明（design §5.2、§5.3）。
      reason: code === 'provider-rate-limited'
        ? providerRateLimitedText(language, Number.isSafeInteger(extra.rateLimitRetries) ? extra.rateLimitRetries : meta.rateLimitRetries)
        : reviewFailureText(language, code, detail, { afterRepair: extra.afterRepair === true, rateLimitRetries: meta.rateLimitRetries }),
      failureCode: code,
      ...(meta.finish === undefined ? {} : { finishReason: meta.finish }),
      ...(meta.truncated === true ? { truncated: true } : {}),
      ...extra,
    }));
    const timeout = (code = 'timeout', detail) => {
      meta.timedOut = true;
      return record(resultWithMeta({
        kind: 'timeout',
        reason: reviewFailureText(language, code, detail),
        failureCode: code,
      }));
    };
    const cancelled = (detail) => {
      meta.cancelled = true;
      return record(resultWithMeta({
        kind: 'failure',
        reason: reviewFailureText(language, 'cancelled', detail),
        failureCode: 'cancelled',
      }));
    };

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MS_MAX) {
      return failure('reviewer-config-invalid', 'reviewer.timeoutMs');
    }
    const startedAt = Number.isFinite(binding?.startedAt) ? binding.startedAt : now();
    const deadlineAt = Number.isFinite(ctx.deadlineAt) ? ctx.deadlineAt : startedAt + timeoutMs;
    // 调用键的审查段与调用号（design §7.4）：同一笔审查内每次实际发起 `llm.stream` 各占一号，从 1 起。
    const reviewKeyId = typeof binding?.approvalId === 'string' && binding.approvalId.length > 0
      ? binding.approvalId.replace(/[^A-Za-z0-9._:-]/gu, '_').slice(0, 96)
      : 'review';
    let callSeq = 0;
    if (timeoutMs === 0 || now() >= deadlineAt) {
      meta.timedOut = true;
      return timeout('timeout');
    }
    if (ctx.signal?.aborted === true) {
      meta.cancelled = true;
      return cancelled();
    }

    // 旧设置 `reviewer.temperature` / `reviewer.maxTokens` / `reviewer.interpreterHints` 已退役（需求 §3.1.4、§5.1）：
    // 审查器不读取、不校验、不发送插件专用生成参数或解释器提醒开关。
    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let timer;
    let releaseSlot;
    // 跨尝试保留压缩过的输入指纹：同一输入没有实质缩减时不再重复压缩；明确不可压缩的组跨重试也跳过。
    const compressionState = { attempted: new Set(), permanentFailed: new Set() };
    // 会话读取器持有宿主观察 lease（冷祖先的恢复缓存按 lease 固定）；在 finally 统一归还，
    // 成功、失败、超时与取消路径不再各记一处。
    let reader;
    const onAbort = () => {
      externallyAborted = true;
      controller.abort(ctx.signal?.reason);
    };
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      ctx.signal?.removeEventListener?.('abort', onAbort);
    };
    const stopState = () => {
      if (externallyAborted || ctx.signal?.aborted === true) return 'cancelled';
      if (timedOut || deadlineAt - now() <= 0) return 'timeout';
      return undefined;
    };
    const stopResult = () => {
      const state = stopState();
      if (state === 'cancelled') {
        meta.cancelled = true;
        return cancelled();
      }
      if (state === 'timeout') {
        meta.timedOut = true;
        return timeout('timeout');
      }
      return undefined;
    };
    const signal = controller.signal;
    const remaining = () => Math.max(0, deadlineAt - now());
    /**
     * 当轮的模型时间提示（design §6.4「每轮调用」；需求 §6.4.6）。在即将发出实际请求时按本次审查的
     * 计时基准取读数：`deadlineAt` 是运行时从出队取得执行位时刻起算的本次审查原截止（排队不消耗审查时限）
     *；`total` 取 reviewer.timeoutMs，已用 = 总时限 − 剩余。
     */
    const timerOf = () => {
      const total = Math.max(0, Math.round(timeoutMs / 1000));
      const left = remaining();
      const remainingSeconds = Math.max(0, Math.min(total, Math.round(left / 1000)));
      return { elapsed: total - remainingSeconds, remaining: remainingSeconds, total };
    };
    /** 当轮时间行（宪章动态附段，只保留最新一行；提示词语言）。 */
    const timeHintOf = () => reviewTimerLine(promptLanguage, timerOf());
    try {
      ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('review-timeout'));
      }, remaining());
      timer.unref?.();

      const llm = llmOf();
      const direct = stopResult();
      if (direct !== undefined) return direct;
      if (llm === null || llm === undefined) return failure('no-llm');

      let parent;
      try {
        parent = parentModelOf(binding?.requester);
      } catch {
        parent = undefined;
      }
      // 路由：W6 已在请求进入时绑定快照（`ctx.route`）则只校验该路由，不重读选择——排队期间改模型只影响后续请求；
      // 没有快照（独立 W5 模式）才按会话选择 → 父映射 → 全局 → 执行模型完整解析。
      const bound = ctx.route !== null && ctx.route !== undefined && typeof ctx.route === 'object' ? ctx.route : undefined;
      let sessionChoice;
      if (bound === undefined && typeof deps.sessionChoiceOf === 'function') {
        try {
          sessionChoice = await deps.sessionChoiceOf(binding?.sessionId, binding);
        } catch (error) {
          meta.degraded.push({ layer: 'session', code: 'session-choice-read-failed', detail: String(error?.message ?? error) });
          log.warn(`会话级审查模型读取失败，按未设置继续：${String(error?.message ?? error)}`);
        }
      }
      const routeResult = await resolveReviewerRoute({
        llm,
        reviewer,
        sessionChoice,
        parent,
        toolSupport,
        signal,
        bound,
      });
      meta.degraded.push(...(routeResult.notes ?? []));
      const afterRoute = stopResult();
      if (afterRoute !== undefined) return afterRoute;
      if (routeResult.ok !== true) return failure(routeResult.code, routeResult.detail);
      const route = routeResult.route;
      meta.effort = route.effort;
      meta.route = {
        layer: route.layer,
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        effortRequested: route.effortRequested,
        followParent: route.followParent,
        match: route.match,
        contextWindow: route.contextWindow,
        defaultMaxTokens: route.defaultMaxTokens,
        toolSupport: route.toolSupport,
        windowKnown: route.plan?.windowKnown,
        inputBudget: route.plan?.inputBudget,
        outputReserve: route.plan?.outputReserve,
        reserveClamped: route.plan?.reserveClamped,
        minimumInput: route.plan?.minimumInput,
        rawReserve: route.plan?.rawReserve,
        windowNotes: route.plan?.notes,
      };
      for (const note of route.notes ?? []) log.warn(`审查路由降级：${note.layer}:${note.code}${note.detail ? ` (${note.detail})` : ''}`);

      /**
       * 一次审查内的接收方绑定（design §6.2、design §5.4）：只保留当前请求绑定的 `provider/model`。
       * 首次真实 `prepareCall` 确定绑定；其后每次准备（工具轮、重试、压缩）重新准备同一个目标路由，
       * 返回的实际 `provider/model` 与绑定不一致时在发送前失败（`receiver-route-changed`）。
       * 不维护全局/供应商代次，也不因跨会话选模、目录刷新、界面语言、登录或保存设置而中止在途审查。
       */
      const receiver = { bound: false, provider: undefined, model: undefined };
      const preparedCalls = { initial: undefined };
      const receiverChangedReason = (code) => {
        if (language === 'zh') return '当前请求绑定的模型路由已变化';
        return 'the model route bound to this request changed';
      };
      const prepareCallFor = async (targetRoute) => {
        const actualSignal = signal;
        const selectedEffort = typeof targetRoute.effort === 'string' && targetRoute.effort.length > 0 && targetRoute.effort !== 'none'
          ? targetRoute.effort
          : undefined;
        const explicitRequested = typeof targetRoute.effortRequested === 'string' && targetRoute.effortRequested.length > 0 && targetRoute.effortRequested !== 'none'
          ? targetRoute.effortRequested
          : undefined;
        // 路由已落入 `none` 时，`effortRequested` 仍保留用户显式要求（例如模型不接受的可选档位），
        // 请求元数据据此如实记录“要求过但未采用”，不把它写成自动。
        let requestedEffortId = selectedEffort ?? explicitRequested;
        let requestedEffortSupported = requestedEffortId === undefined;
        let capturedInfo;
        let effortSupported = false;
        const chooseControls = (controls, modelInfo) => {
          capturedInfo = modelInfo;
          const efforts = Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [];
          effortSupported = selectedEffort !== undefined && efforts.some((entry) => entry?.id === selectedEffort);
          requestedEffortSupported = requestedEffortId === undefined || efforts.some((entry) => entry?.id === requestedEffortId);
          // 只返回受支持的具体推理强度；自动/空值返回空对象，由 DSH 或服务决定默认。
          // 不提出插件专用 temperature/maxTokens，也不继承执行助手档位（design §6.3）。
          return effortSupported ? { reasoningEffort: selectedEffort } : {};
        };
        if (typeof llm.prepareCall !== 'function') {
          return { ok: false, code: 'prepare-unavailable', detail: 'llm.prepareCall unavailable' };
        }
        let prepared;
        try {
          prepared = await llm.prepareCall({ provider: targetRoute.provider, model: targetRoute.model }, actualSignal, chooseControls);
        } catch (error) {
          return { ok: false, code: 'prepare-failed', detail: String(error?.message ?? error), error };
        }
        if (prepared === null || prepared === undefined || typeof prepared !== 'object' || prepared.config === null || typeof prepared.config !== 'object') {
          return { ok: false, code: 'prepare-failed', detail: 'prepareCall returned no config' };
        }
        const provider = typeof prepared.config.provider === 'string' ? prepared.config.provider : targetRoute.provider;
        const model = typeof prepared.config.model === 'string' ? prepared.config.model : targetRoute.model;
        if (receiver.bound) {
          // 只有实际准备出的路由与本次绑定不同才停止后续调用；其余远端状态不被当作绑定身份。
          if (receiver.provider !== provider || receiver.model !== model) {
            return { ok: false, code: 'receiver-route-changed', detail: 'receiver-route-changed' };
          }
        } else {
          receiver.bound = true;
          receiver.provider = provider;
          receiver.model = model;
        }
        const contextWindowRaw = prepared.context?.contextWindow ?? capturedInfo?.context?.contextWindow;
        const contextWindow = typeof contextWindowRaw === 'number' && contextWindowRaw > 0 ? contextWindowRaw : undefined;
        const defaultMaxTokensRaw = capturedInfo?.defaultMaxTokens;
        const defaultMaxTokens = typeof defaultMaxTokensRaw === 'number' && defaultMaxTokensRaw > 0 ? defaultMaxTokensRaw : undefined;
        const maxTokensRaw = prepared.config.maxTokens;
        const maxTokens = typeof maxTokensRaw === 'number' && maxTokensRaw > 0 ? maxTokensRaw : undefined;
        const actualEffort = typeof prepared.config.reasoningEffort === 'string' && prepared.config.reasoningEffort.length > 0 ? prepared.config.reasoningEffort : undefined;
        const adapterDefaults = {
          ...(prepared.adapterDefaults?.reasoningEffort === true ? { reasoningEffort: true } : {}),
          ...(prepared.adapterDefaults?.maxTokens === true ? { maxTokens: true } : {}),
        };
        let reasoningEffortSource = 'unset';
        if (selectedEffort !== undefined && effortSupported && actualEffort === selectedEffort) reasoningEffortSource = 'explicit';
        else if (actualEffort !== undefined && adapterDefaults.reasoningEffort === true) reasoningEffortSource = 'adapter-default';
        else if (actualEffort !== undefined) reasoningEffortSource = 'host-resolved';
        const maxTokensSource = maxTokens === undefined ? 'unset' : (adapterDefaults.maxTokens === true ? 'adapter-default' : 'host-resolved');
        const requestMeta = {
          provider,
          model,
          selectedEffort: targetRoute.effort,
          requestedEffort: targetRoute.effortRequested ?? null,
          reasoningEffort: actualEffort ?? null,
          reasoningEffortSource,
          reasoningEffortRequested: requestedEffortId ?? null,
          reasoningEffortUnsupported: requestedEffortId !== undefined && !requestedEffortSupported,
          adapterDefaults,
          contextWindow: contextWindow ?? null,
          maxTokens: maxTokens ?? null,
          maxTokensSource,
          ...(prepared.config.temperature === undefined ? {} : { temperature: prepared.config.temperature }),
          temperatureSource: prepared.config.temperature === undefined ? 'unset' : 'host-resolved',
          ...(prepared.config.stop === undefined ? {} : { stop: prepared.config.stop }),
          retryPolicyObserved: prepared.retryPolicy !== undefined,
        };
        return {
          ok: true,
          prepared,
          requestMeta,
          window: { contextWindow, defaultMaxTokens, maxTokens },
          receiver: { provider, model },
        };
      };
      /** 发送前只核对本次准备出的 `provider/model` 仍是绑定路由（design §5.4）。 */
      const receiverStillCurrent = (preparedResult) => {
        if (!receiver.bound) return true;
        const actual = preparedResult?.receiver;
        if (actual === null || actual === undefined || typeof actual !== 'object') return true;
        return (typeof actual.provider !== 'string' || actual.provider === receiver.provider)
          && (typeof actual.model !== 'string' || actual.model === receiver.model);
      };

      if (limiter !== null) {
        try {
          limiter.update(cfg.concurrency?.models);
          releaseSlot = await limiter.acquire(route, { signal, deadlineAt });
        } catch (error) {
          const state = stopState();
          if (state === 'cancelled') return cancelled();
          if (state === 'timeout') return timeout('model-capacity-wait');
          return failure(error?.code === 'timeout' ? 'model-capacity-wait' : 'model-call-failed', String(error?.message ?? error));
        }
        const afterSlot = stopResult();
        if (afterSlot !== undefined) return afterSlot;
      }

      const services = servicesOf(binding) ?? {};
      const readerDeps = { sessionQuery: services.sessionQuery, sessionController: services.sessionController, signal };
      reader = readerFactory(readerDeps);
      let materials;
      // 系统提示与工具定义占用的输入预算：每次实际请求都与材料同占窗口。
      let overheadTokens = 0;
      // 盘符表与路径边界在装配之前建立一次（design §4.4）：补读与工具共用同一组对象，每次审查至多一次盘符查询——
      // 首次查询在补读或工具的第一次路径检查时发起，与装配并行；开启共享盘读取时不查询、也不启动这个子进程。
      const localPlatform = services.localPlatform ?? process.platform;
      const investigationHooks = {
        reservationId: ctx.reservationId,
        onInvestigationStart: ctx.onInvestigationStart,
        onInvestigationResidual: ctx.onInvestigationResidual,
      };
      const driveTypes = services.driveTypes ?? createDriveLetterCache({
        ...investigationHooks,
        platform: localPlatform,
        ...(services.localSpawn === undefined ? {} : { spawnImpl: services.localSpawn }),
        ...(services.localTimeoutMs === undefined ? {} : { timeoutMs: services.localTimeoutMs }),
        ...(services.localStopBudgets === undefined ? {} : { stopBudgets: services.localStopBudgets }),
        // 盘符查询随本次审批取消、只用剩余时间；取消/到点后不再发起新查询。
        signal,
        remaining,
        onResidual: (stop, wait) => {
          const item = { tool: 'drive_types', ...stop, wait };
          driveResidualWaits.push(item);
          ctx.onInvestigationResidual?.(item);
        },
      });
      const cwdKnown = binding?.cwdKnown === true && typeof binding?.cwd === 'string' && binding.cwd.length > 0;
      // 材料目录：附件原文、已核实的另存结果/命令输出/作业副本都登记为本次审批的 part；
      // 同时把真实已知的受限来源根（附件库、溢出库、命令输出、插件私有区、会话存储等）注入路径边界与工具。
      const materialApprovalId = typeof binding?.approvalId === 'string' && binding.approvalId.length > 0
        ? binding.approvalId
        : typeof binding?.callId === 'string' && binding.callId.length > 0 ? binding.callId : `approval-${ctx.reservationId ?? 'unknown'}`;
      const materialCatalog = createMaterialCatalog({
        approvalId: materialApprovalId,
        sessionId: binding?.sessionId,
        language,
        platform: localPlatform,
        fs: services.fs,
        attachments: services.attachments,
        spillStore: services.spillStore,
        jobs: services.jobs,
        dshHome: services.dshHome,
        pluginPrivateRoot: services.pluginPrivateRoot,
        sessionPersistence: services.sessionPersistence,
        sessionQuery: services.sessionQuery,
        sessionQueryPath: services.sessionQueryPath,
        sessionStorageRoots: services.sessionStorageRoots,
        observer: services.materialObserver,
        restrictedEntries: services.materialRestrictedEntries ?? services.restrictedEntries,
        commandOutputDirs: services.commandOutputDirs,
        hostLstat: services.hostLstat,
        boundObjects: services.boundObjects,
        signal,
        now,
        deadline: remaining,
      });
      const restrictedEntries = [
        ...materialCatalog.restrictedEntries,
        ...(Array.isArray(services.restrictedEntries) ? services.restrictedEntries : []),
      ];
      const restrictedSources = createRestrictedSources({
        platform: localPlatform,
        entries: restrictedEntries,
      });
      const pathBoundary = createPathBoundary({
        platform: localPlatform,
        cwd: { known: cwdKnown, path: cwdKnown ? binding.cwd : undefined },
        driveTypes,
        shareReads: shareReads === true,
        restrictedEntries,
        restrictedSources,
      });
      /**
       * 装配本次审查材料。接件上界随 binding 传入；装配、重试与工具轮都使用同一上界，
       * 不重新读取最新会话尾部。
       */
      const assembleReviewMaterials = () => assembleContext({
        binding,
        cfg,
        language,
        refusalIndex: deps.refusalIndex ?? services.refusalIndex,
        reader,
        cache: deps.cache,
        agent: binding?.requester,
        agents: services.agents,
        sessionProjections: services.sessionProjections,
        signal,
        now,
        modelInfo: {
          contextWindow: route.contextWindow,
          defaultMaxTokens: route.defaultMaxTokens,
          ...(preparedCalls.initial?.window?.maxTokens === undefined ? {} : { maxTokens: preparedCalls.initial.window.maxTokens }),
        },
        readCurrentInstructions: services.readCurrentInstructions,
        pathBoundary,
        materialCatalog,
        deadline: remaining,
        overheadTokens,
      });
      // 政策文本在装配前后各用一次：装配前估算系统提示占用，装配后写入记录与系统提示。
      let policyResult;
      try {
        policyResult = policyStore.load(promptLanguage);
      } catch (error) {
        policyResult = { status: 'read-failed', reason: String(error?.message ?? error) };
      }
      try {
        const provisional = buildSystemPrompt({
          ...humanOptions,
          language: promptLanguage,
          uiLanguage: language,
          ...(binding?.sessionInfo?.kind === 'subagent' ? { subagent: true } : {}),
          policy: policyResult,
          interpreterHint: interpreterHintOf(binding),
          toolDefinitions: REVIEW_TOOL_DEFINITIONS,
          shareReads: shareReads === true,
          platform: localPlatform,
          timer: timerOf(),
        });
        const staticSchemas = REVIEW_TOOL_DEFINITIONS.map((definition) => toolSchemaOf(promptLanguage, definition, localPlatform));
        overheadTokens = estimateTokens(provisional.text) + estimateTokens(JSON.stringify(staticSchemas));
      } catch {
        overheadTokens = 0;
      }
      // 先为首次真实调用准备一次，按宿主实际报告的窗口与默认生成上限规划装配（design §6.4）。
      // 准备失败不在这里虚构模型调用：落到执行尝试时再准备并按同一分类/重试规则处理。
      const planned = await prepareCallFor(route);
      const afterPlanPrepare = stopResult();
      if (afterPlanPrepare !== undefined) return afterPlanPrepare;
      if (planned.ok === true) {
        preparedCalls.initial = planned;
        const plannedWindow = planned.window;
        route.contextWindow = plannedWindow.contextWindow;
        route.defaultMaxTokens = plannedWindow.defaultMaxTokens;
        route.plan = planWindow({
          contextWindow: plannedWindow.contextWindow,
          defaultMaxTokens: plannedWindow.defaultMaxTokens,
          ...(plannedWindow.maxTokens === undefined ? {} : { maxTokens: plannedWindow.maxTokens }),
        });
        meta.route.contextWindow = plannedWindow.contextWindow;
        meta.route.defaultMaxTokens = plannedWindow.defaultMaxTokens;
        meta.route.windowKnown = route.plan.windowKnown;
        meta.route.inputBudget = route.plan.inputBudget;
        meta.route.outputReserve = route.plan.outputReserve;
        meta.route.reserveClamped = route.plan.reserveClamped;
        meta.route.minimumInput = route.plan.minimumInput;
        meta.route.rawReserve = route.plan.rawReserve;
        meta.route.windowNotes = route.plan.notes;
        meta.effort = planned.requestMeta.reasoningEffort ?? route.effort;
      } else if (planned.code === 'receiver-route-changed') {
        return failure('receiver-route-changed', receiverChangedReason(planned.detail));
      } else {
        log.warn(`首次调用准备未完成，按路由窗口规划并交由执行尝试处理：${planned.code}${planned.detail ? ` (${planned.detail})` : ''}`);
      }
      // 阶段上报（design §7.1）：取得运行位后的材料装配属于 `assembling`，首次模型请求前才进入 `reviewing`；
      // 运行时据此分列 assembleMs 与 reviewMs，不在端口之外假定装配已经结束。
      ctx.onStage?.('assembling');
      try {
        materials = await assembleReviewMaterials();
      } catch (error) {
        return failure('context-assembly-failed', String(error?.message ?? error));
      }
      const afterAssembly = stopResult();
      if (afterAssembly !== undefined) return afterAssembly;
      meta.materials = {
        cutSeq: materials.cutSeq,
        incomplete: materials.incomplete === true,
        cacheAction: materials.cacheAction,
        estimatedTokens: materials.budget?.estimatedTokens,
        estimatedBytes: materials.budget?.estimatedBytes,
        estimatedChars: materials.budget?.estimatedChars,
        windowKnown: materials.budget?.windowKnown,
        contextWindow: materials.budget?.contextWindow,
        inputBudget: materials.budget?.inputBudget,
        outputReserve: materials.budget?.outputReserve,
        reserveClamped: materials.budget?.reserveClamped,
        minimumInput: materials.budget?.minimumInput,
        rawReserve: materials.budget?.rawReserve,
        assemblyFailed: materials.budget?.assemblyFailed === true,
        omissions: materials.materialStatus?.omissions?.length ?? 0,
        readFailures: materials.materialStatus?.readFailures?.length ?? 0,
      };
      const materialStatus = materials.materialStatus ?? {};
      meta.contextSources = Array.isArray(materialStatus.sources) ? materialStatus.sources : [];
      meta.contextOmissions = Array.isArray(materialStatus.omissions) ? materialStatus.omissions : [];
      meta.usedSummary = Array.isArray(materialStatus.summaries) ? materialStatus.summaries : [];
      // 默认记录也能说明会改变判断的资料为何没取得——结构化说明（文件不存在、空文件、跳过原因）
      // 与材料读取失败（含自动补读失败）随记录保存，显示时按界面语言取词，不必开启全文采集。
      const contextNotes = (Array.isArray(materialStatus.notes) ? materialStatus.notes : [])
        .filter((note) => note !== null && typeof note === 'object' && typeof note.key === 'string')
        .map((note) => ({ key: note.key, ...(typeof note.code === 'string' ? { code: note.code } : {}) }));
      // 根解析失败时任务键回退自身会话 id（弱化同任务串行）：运行时把注记挂在绑定上，记录里必须可见
      // 原因（design §4.1/§8.4）；不猜根、不静默。
      const taskKeyNote = binding?.taskKeyNote;
      if (taskKeyNote !== null && typeof taskKeyNote === 'object' && typeof taskKeyNote.key === 'string'
        && !contextNotes.some((note) => note.key === taskKeyNote.key)) {
        contextNotes.push({
          key: taskKeyNote.key,
          ...(typeof taskKeyNote.code === 'string' ? { code: taskKeyNote.code } : {}),
          ...(typeof taskKeyNote.detail === 'string' && taskKeyNote.detail.length > 0 ? { detail: taskKeyNote.detail.slice(0, 200) } : {}),
        });
      }
      const contextReadFailures = (Array.isArray(materialStatus.readFailures) ? materialStatus.readFailures : [])
        .slice(0, 20)
        .map((item) => ({
          ...(typeof item?.kind === 'string' ? { kind: item.kind } : {}),
          ...(typeof item?.role === 'string' ? { role: item.role } : {}),
          ...(typeof item?.reason === 'string' ? { reason: item.reason.slice(0, 500) } : {}),
        }));
      if (contextNotes.length > 0 || contextReadFailures.length > 0) meta.contextGaps = { notes: contextNotes, readFailures: contextReadFailures };
      meta.investigation = { rounds: 0, calls: 0, failures: 0, tools: [] };
      if (materials.budget?.assemblyFailed === true) {
        if (!hasCompressibleMaterials(materials)) return failure('context-assembly-failed', materials.budget.assemblyFailureReason);
        // 仍可压缩：不在此判失败，置 needsCompression 并让首发前以 force 执行审查内压缩；压缩后仍放不下才失败。
        materials.budget.needsCompression = true;
        meta.needsCompression = true;
      }

      meta.policy = {
        status: policyResult?.status ?? 'not-loaded',
        ...(policyResult?.digest === undefined ? {} : { digest: policyResult.digest }),
        ...(Array.isArray(policyResult?.missing) ? { missing: policyResult.missing } : {}),
        ...(policyResult?.reason === undefined ? {} : { reason: policyResult.reason }),
      };

      const prepareTools = (nextMaterials) => createReviewTools({
          fs: services.fs,
          reader,
          materials: nextMaterials,
          binding,
          signal,
          deadline: remaining,
          now,
          language: promptLanguage,
          // 历史工具翻查旧消息时与初始装配共用拒绝来源索引（ISS-658）。
          refusalLookup: (sessionId, callId) => (deps.refusalIndex ?? services.refusalIndex)?.lookup?.(sessionId, callId),
          filterEvents: services.sessionQuery?.filterEvents,
          // 盘符表、路径边界与共享盘读取设置来自审查入口（同一申请同一组对象）；盘符查询的残留等待并入本地状态工具的残留清单。
          driveTypes,
          pathBoundary,
          shareReads: shareReads === true,
          driveResidualWaits,
          ...investigationHooks,
          ...(materialApprovalId.length === 0 ? {} : { approvalId: materialApprovalId }),
          parts: materialCatalog,
          describeMaterials: (sessionId, event, options) => materialCatalog.describeMaterials(sessionId, event, options),
          ...(materialCatalog.boundObjects.length === 0 ? {} : { boundObjects: materialCatalog.boundObjects }),
          restrictedEntries,
          restrictedSources,
          // 测试注入点：审查器默认使用宿主进程平台与真实子进程；测试可经 services 替换。
          ...(services.localPlatform === undefined ? {} : { localPlatform: services.localPlatform }),
          ...(services.localSpawn === undefined ? {} : { localSpawn: services.localSpawn }),
          ...(services.localTimeoutMs === undefined ? {} : { localTimeoutMs: services.localTimeoutMs }),
          ...(services.localStopBudgets === undefined ? {} : { stopBudgets: services.localStopBudgets }),
          ...(services.localKillImpl === undefined ? {} : { killImpl: services.localKillImpl }),
          ...(services.dirEntries === undefined ? {} : { dirEntries: services.dirEntries }),
          terminals: services.terminals,
          agent: binding?.requester,
          // 未知残留计数由运行时提供（design §7.4）：达到上限时 process_list 在启动子进程前被拒。
          ...(services.residuals === undefined ? {} : { residuals: services.residuals }),
        });
      try {
        tools = prepareTools(materials);
      } catch (error) {
        return failure('context-assembly-failed', `investigation tools: ${String(error?.message ?? error)}`);
      }
      // 发给模型的工具说明按提示词语言选：中文提示词不夹带英文描述，没有中文说明的工具回退英文；
      // 与系统提示里的工具清单（`toolInventoryOf`）同一语言，不取界面语言。
      const toolSchemas = tools.definitions.map((definition) => toolSchemaOf(promptLanguage, definition, localPlatform));
      const interpreterHint = interpreterHintOf(binding);
      const systemPromptInput = {
        ...humanOptions,
        language: promptLanguage,
        uiLanguage: language,
        ...(binding?.sessionInfo?.kind === 'subagent' ? { subagent: true } : {}),
        policy: policyResult,
        interpreterHint,
        toolDefinitions: tools.definitions,
        shareReads: shareReads === true,
        platform: localPlatform,
      };
      // 前缀缓存友好：system 只放稳定的宪章、输出契约与工具清单；每次调用变化的动态附段
      // （等待/共享盘/语言说明与剩余时间行）放在请求最末尾的独立消息，保持系统提示与用户时间线前缀不变。
      const systemTextOf = () => buildSystemPrompt({ ...systemPromptInput }).stablePrefix;
      const dynamicTextOf = () => buildSystemPrompt({ ...systemPromptInput, timer: timerOf() }).dynamicText;
      const system = { text: systemTextOf() };
      let materialsText = materialsMessageText(materials, language);
      // 系统提示与工具定义也占模型输入预算。装配只按材料预算裁剪，这里按实际开销再核一次：
      // 首轮先做确定性整理（合并重复表示、缩短过长日志/报告），并为预计的下一轮留余量；
      // 整理够用时完全不发起压缩调用。整理后仍放不下且还有可压缩的原始材料组时，把语义压缩
      // 留给真正发出请求前的同一窗口核对，避免先按位置删掉还要用的原文。
      const planBudget = Number.isFinite(route.plan?.inputBudget)
        ? route.plan.inputBudget
        : planWindow({ contextWindow: route.contextWindow, defaultMaxTokens: route.defaultMaxTokens }).inputBudget;
      const promptAndToolsTokens = estimateTokens(system.text) + estimateTokens(JSON.stringify(toolSchemas))
        + estimateTokens(dynamicTextOf());
      // 首轮也有时间提示。按同一语言和实际渲染后的来源、状态与省略说明逐项计算。
      const hintTokens = estimateTokens(`${timeHintOf()}\n\n`);
      const materialBudget = planBudget - promptAndToolsTokens - hintTokens;
      if (promptAndToolsTokens + hintTokens >= planBudget) {
        const fitTokens = estimateTokens(materialsText) + promptAndToolsTokens + hintTokens;
        const detail = language === 'zh'
          ? `系统提示与工具定义约占 ${promptAndToolsTokens} tokens，材料装配后合计约 ${fitTokens} tokens，超过输入预算 ${planBudget} tokens；按优先级裁剪后仍放不下。本次不能完成，缺的是能装进该窗口的审查材料。`
          : `The system prompt and tool definitions take about ${promptAndToolsTokens} tokens; after assembly the input would need about ${fitTokens} tokens against an input budget of ${planBudget}. It still does not fit after trimming in priority order. This review cannot complete: the review material that fits this window is missing.`;
        return failure('context-assembly-failed', detail);
      }
      if (estimateTokens(materialsText) + promptAndToolsTokens + hintTokens > planBudget) {
        // 先按材料预算做确定性整理：合并重复表示、缩短过长日志/报告；整理够用时不发起压缩调用。
        const polished = polishReviewMaterials({ materials, language, netMaterialBudget: materialBudget });
        if (polished.changed === true) {
          materialsText = materialsMessageText(materials, language);
          meta.contextOmissions = Array.isArray(materials.materialStatus?.omissions) ? materials.materialStatus.omissions : [];
          meta.materials.omissions = meta.contextOmissions.length;
        }
        // 再按材料预算做确定性裁剪（与既有装配同一优先级）；仍放不下且只剩可压缩的原始材料组时，
        // 不在此处判失败，留给请求前的实际窗口核对和语义压缩（需求 §6.6）。
        const fitted = fitMaterialsToBudget(materials, materialBudget, language);
        if (fitted.changed === true) {
          materialsText = materialsMessageText(materials, language);
          meta.contextOmissions = Array.isArray(materials.materialStatus?.omissions) ? materials.materialStatus.omissions : [];
          meta.materials.omissions = meta.contextOmissions.length;
          meta.materials.estimatedTokens = materials.budget?.estimatedTokens;
          meta.materials.estimatedBytes = materials.budget?.estimatedBytes;
          meta.materials.estimatedChars = materials.budget?.estimatedChars;
          // 裁剪后摘要也可能被移出材料：记录字段跟同一份 materialStatus 同步，
          // 不列出已经不在模型输入里的摘要。
          meta.usedSummary = Array.isArray(materials.materialStatus?.summaries) ? materials.materialStatus.summaries : [];
        }
        const fitTokens = estimateTokens(materialsText) + promptAndToolsTokens + hintTokens;
        if ((fitted.ok !== true || fitTokens > planBudget) && !hasCompressibleMaterials(materials)) {
          const detail = language === 'zh'
            ? `系统提示与工具定义约占 ${promptAndToolsTokens} tokens，材料装配后合计约 ${fitTokens} tokens，超过输入预算 ${planBudget} tokens；按优先级裁剪后仍放不下。本次不能完成，缺的是能装进该窗口的审查材料。`
            : `The system prompt and tool definitions take about ${promptAndToolsTokens} tokens; after assembly the input would need about ${fitTokens} tokens against an input budget of ${planBudget}. It still does not fit after trimming in priority order. This review cannot complete: the review material that fits this window is missing.`;
          return failure('context-assembly-failed', detail);
        }
      }
      let lastFailure;
      // 服务明确报上下文窗口不足、或压缩失败仍可重试时，下一次尝试必须先实质缩减再发；该标记只影响
      // 下一次尝试的压缩计划，不换路由、不增加尝试次数（需求 §6.6）。
      let retryCompression = materials.budget?.needsCompression === true;
      // 窗口拒收发生在调查中时，未完成的工具轮不能因换一次尝试而丢失；下一次尝试沿用同一工作副本，
      // 只把首条材料换成按新素材重建的版本，再压缩较早轮次。
      let carriedMessages;

      ctx.onStage?.('reviewing');
      for (let attemptNo = 1; attemptNo <= MAX_REVIEW_ATTEMPTS; attemptNo += 1) {
        delete meta.streamWait;
        const beforeAttempt = stopResult();
        if (beforeAttempt !== undefined) return beforeAttempt;
        if (attemptNo > 1) materialsText = materialsMessageText(materials, language);
        const messages = retryCompression && carriedMessages !== undefined
          ? carriedMessages.map((message, index) => (index === 0 ? textMessage(materialsText) : message))
          : [textMessage(materialsText)];

        // 实际调用的路由只在真正发起模型请求时写：装配阶段超时或失败（0 次调用）不能把
        // 计划路由记成「实际调用的模型」（需求 §6.4.5 第 624 行）。
        meta.provider = route.provider;
        meta.model = route.model;
        const attempt = await runAttempt({ attemptNo, messages, toolSchemas, system, systemTextOf, dynamicTextOf, route, language, promptLanguage, llm, tools, materials, preparedCalls, prepareCallFor, receiverStillCurrent, receiverChangedReason, recovery: retryCompression });
        if (isContextWindowFailureCode(attempt.code) && Array.isArray(attempt.messages)) carriedMessages = attempt.messages;
        // 中止在途流的退出确认：在形成超时／取消结论、归还执行位之前有界等待 `return()` 真正结束；
        // 等不到就如实记「退出未确认」，不把未退出的流写成已清理。
        let streamExitNote;
        if (attempt.streamExit !== undefined) {
          const exitStartedAt = attempt.exitStartedAt;
          const exit = await waitForStreamExit(attempt.streamExit, streamExitWaitMs, now, exitStartedAt);
          const exitInfo = {
            status: exit.status,
            waitedMs: exit.waitedMs,
            ...(exit.error === undefined ? {} : { error: String(exit.error?.message ?? exit.error) }),
          };
          if (exit.status === 'unconfirmed') {
            meta.streamExit = exitInfo;
            // 未确认退出时把仍在途的退出结局交给运行时（design §7.4）：执行位按有限例外归还，
            // 流实际退出后由运行时追加 `exited-late` 更新行；本模块不把未退出写成已清理。
            // stream.wait 的结算结果统一带状态、等待时长、错误、lateChunksDropped 与可等待性。
            meta.streamExitWait = observeLateExit(attempt.streamExit, now, exitStartedAt, exit.waitedMs);
            // 端口已确认真实调用超过退出窗口：立即通知运行时登记残留，不等审查的其他工作结束。
            if (attempt.streamCallId !== undefined) {
              ctx.onModelCallEnd?.({ callKey: attempt.streamCallId, status: 'unconfirmed', wait: meta.streamExitWait, waitedMs: exit.waitedMs, attempt: attemptNo });
            }
          } else if (attempt.streamCallId !== undefined) {
            // 中止的流已确认退出：这次调用不再在等，运行时的持位登记据此把 callKey 回到两轮之间。
            ctx.onModelCallEnd?.({ callKey: attempt.streamCallId, status: exit.status, attempt: attemptNo });
          }
          if (attempt.streamCallId !== undefined) meta.streamCallId = attempt.streamCallId;
          streamExitNote = streamExitText(language, exitInfo);
          if (streamExitNote !== undefined) {
            meta.streamExitNote = streamExitNote;
            log.warn(`审查中止后模型流退出${exit.status === 'unconfirmed' ? '未确认' : '报错'}：${streamExitNote}`);
          }
        }
        if (attempt.streamWait !== undefined) meta.streamWait = attempt.streamWait;
        if (attempt.streamCallId !== undefined) meta.streamCallId = attempt.streamCallId;
        // `outcome` 只记 `allow`/`deny`（design §8.4）：超时、失败、取消不写端口类别。
        const outcomeOf = attempt.kind === 'conclusion' ? (attempt.conclusion?.outcome === 'allow' ? 'allow' : 'deny') : undefined;
        if (outcomeOf === undefined) delete attempt.meta.outcome;
        else attempt.meta.outcome = outcomeOf;
        if (attempt.meta.finish !== undefined) {
          const finishReason = streamFinishOf(attempt.meta.finish);
          if (finishReason === undefined) delete attempt.meta.finish;
          else {
            attempt.meta.finish = finishReason;
            meta.finish = finishReason;
          }
        }
        for (const field of ['prompt', 'input', 'reasoning', 'output', 'truncated']) {
          if (attempt.meta[field] !== undefined) meta[field] = attempt.meta[field];
        }
        meta.attempts.push(attempt.meta);
        addUsage(meta.usage, attempt.meta.usage);
        if (attempt.kind === 'conclusion') {
          const conclusion = attempt.conclusion;
          meta.toolSupport = toolSupport.get(route.provider, route.model) ?? route.toolSupport;
          // 不再为采用模型结论扫描申请后的会话尾部或读取排队消息（design §3.8、§7.1）：会话材料、
          // 授权与限制由接件上界固定，后发聊天不触发补扫、重判或第二次模型调用。采用允许前只核
          // 原截止与取消，迟到结论不能带出超时或取消。
          if (conclusion.outcome === 'allow') {
            const finalStop = stopResult();
            if (finalStop !== undefined) return finalStop;
          }
          return record(resultWithMeta({
            kind: conclusion.outcome === 'allow' ? 'model-allow' : 'model-deny',
            reason: reviewConclusionDetail(language, conclusion),
            risk: conclusion.risk_level,
            authorization: conclusion.user_authorization,
            rationale: conclusion.rationale,
            riskSource: conclusion.riskSource,
            authorizationSource: conclusion.authorizationSource,
            rationaleSource: conclusion.rationaleSource,
            ...(conclusion.denial_kind === undefined ? {} : { denialKind: conclusion.denial_kind }),
            // `truncated` 只记真实生成截断（`finish.kind=max-tokens`）；理由是否被记录侧裁剪不在审查结论里决定。
            truncated: meta.truncated === true,
            finishReason: meta.finish,
          }));
        }
        if (attempt.kind === 'timeout') {
          meta.timedOut = true;
          return timeout(attempt.code ?? 'timeout', streamExitNote ?? attempt.detail);
        }
        if (attempt.kind === 'cancelled') {
          meta.cancelled = true;
          return cancelled(streamExitNote);
        }
        lastFailure = attempt;
        // 服务明确报上下文窗口不足时，允许用剩余一次尝试先实质缩减再发；压缩失败仍可重试时同样
        // 在第二次尝试里重做压缩。两者都不增加尝试次数，也不换路由（需求 §6.6）。
        const contextRecovery = isContextWindowFailureCode(attempt.code) && attemptNo < MAX_REVIEW_ATTEMPTS;
        const compressionRetry = attempt.retryable === true
          && (attempt.code === 'compression-failed' || attempt.code === 'compression-no-space' || attempt.code === 'compression-window-too-small' || attempt.code === 'compression-single-item-unrepresentable' || attempt.code === 'compression-service-rejected')
          && attemptNo < MAX_REVIEW_ATTEMPTS;
        if (contextRecovery || compressionRetry) retryCompression = true;
        // 上次调用是否退出无从确认，不能用下一次重试覆盖它的调用键。
        if (attempt.streamWait?.waitPath === 'unavailable' || (!contextRecovery && attempt.retryable !== true) || attemptNo >= MAX_REVIEW_ATTEMPTS) break;
        if (attempt.waitMs !== undefined && attempt.waitMs > 0) {
          if (attempt.waitMs >= remaining()) {
            return failure('rate-limit-wait-exceeded', undefined, {
              providerWaitMs: attempt.waitMs,
              ...(typeof attempt.provider === 'string' ? { provider: attempt.provider } : {}),
            });
          }
          // 供应商等待期间不占用全局/会话/路由槽位，让健康模型可以使用名额；重试前重新取得名额并遵守
          // 取消、队列上限与审查预算（design §6.6）。等待不换路由、不提前重发。
          const detached = typeof ctx.detachSlotForProviderWait === 'function';
          if (detached) {
            try {
              ctx.detachSlotForProviderWait();
            } catch (error) {
              log.warn(`释放等待槽位失败：${String(error?.message ?? error)}`);
            }
          }
          const waited = await waitUntil(attempt.waitMs, signal, deadlineAt, now);
          if (waited === 'aborted') {
            const state = stopResult();
            return state ?? cancelled();
          }
          if (waited === 'deadline') return timeout('timeout');
          if (detached) {
            if (typeof ctx.reacquireSlotForRetry !== 'function') {
              return failure('model-capacity-wait', 'slot reacquisition unavailable');
            }
            let reacquired;
            try {
              reacquired = await ctx.reacquireSlotForRetry();
            } catch (error) {
              reacquired = { ok: false, reason: 'reacquire-failed', detail: String(error?.message ?? error) };
            }
            const afterReacquire = stopResult();
            if (afterReacquire !== undefined) return afterReacquire;
            if (reacquired?.ok !== true) {
              if (reacquired?.reason === 'review-budget') return timeout('timeout');
              if (reacquired?.reason === 'cancelled') return cancelled();
              return failure('model-capacity-wait', reacquired?.reason === 'route-suspended' ? 'review route suspended before retry' : (reacquired?.reason ?? 'slot reacquisition failed'), {
                ...(reacquired?.reason === 'queue-timeout' ? { failureCategory: reacquired.reason } : {}),
              });
            }
          }
        }
      }
      if (lastFailure === undefined) return failure('stream-failure');
      if (lastFailure.parseFailure === true) {
        return failure('parse-invalid', lastFailure.detail === undefined ? lastFailure.parseCode : lastFailure.detail, {
          failureCategory: 'format-invalid',
          ...(lastFailure.parseCode === undefined ? {} : { parseCode: lastFailure.parseCode }),
          ...(lastFailure.afterRepair === true ? { afterRepair: true } : {}),
        });
      }
      if (lastFailure.code === 'empty-response') return failure('empty-response');
      if (lastFailure.toolRejected === true) return failure('tools-unsupported', lastFailure.detail);
      const finalCode = lastFailure.code;
      // 工具轮累计输入裁剪后仍超窗：按装配失败结束并保留超出量与省略内容，不重试、不发超窗请求。
      if (finalCode === 'review-input-over-window') return failure('context-assembly-failed', lastFailure.detail);
      // 压缩各阶段与调查后空间不足分别落到稳定原因码，由同一张需求文案表取句；不把压缩故障
      // 混同成危险动作或普通流失败。
      if (typeof finalCode === 'string' && /^(?:compression-|review-space-insufficient|service-rejected)/u.test(finalCode)) {
        return failure(finalCode, lastFailure.detail);
      }
      if (isContextWindowFailureCode(finalCode)) return failure('service-rejected', lastFailure.detail);
      if (finalCode === 'truncated') return failure('truncated');
      if (finalCode === 'receiver-route-changed') return failure('receiver-route-changed', lastFailure.detail);
      if (finalCode === 'prepare-failed') return failure('prepare-failed', lastFailure.detail, { failureCategory: 'route' });
      if (finalCode === 'model-capacity-wait') {
        return failure('model-capacity-wait', lastFailure.detail, lastFailure.failureCategory === undefined ? {} : { failureCategory: lastFailure.failureCategory });
      }
      if (finalCode === 'provider-rate-limited') {
        // 429 短退避耗尽（或无余量开始等待）：按实际 rateLimitRetries 选两档措辞（design §5.3）。
        return failure('provider-rate-limited', undefined, { failureCategory: 'rate-limit' });
      }
      if (finalCode === 'rate-limited') {
        // 仅 `Retry-After` 路径走到这里：供应商要求的等待时长超过剩余审查时间。
        return failure('rate-limit-wait-exceeded', lastFailure.detail, {
          ...(Number.isFinite(lastFailure.waitMs) && lastFailure.waitMs > 0 ? { providerWaitMs: lastFailure.waitMs } : {}),
          ...(typeof lastFailure.provider === 'string' ? { provider: lastFailure.provider } : {}),
        });
      }
      if (finalCode === 'missing-finish' || finalCode === 'data-after-finish' || finalCode === 'invalid-tool-arguments') {
        // 未收完整：保留具体失败码供通知按需求 §6.4.6 选句；记录原因仍统一为“未能收全模型回复。”，不把内部码拼进记录原因。
        return failure(finalCode);
      }
      if (finalCode === 'invalid-tool-call' || finalCode === 'invalid-chunk') {
        // 未收完整：记录原因统一为“未能收全模型回复。”，不把内部码拼进记录原因。
        return failure('stream-failure');
      }
      if (typeof finalCode === 'string' && /AUTH|CREDENTIAL|API_KEY|LOGIN|FORBIDDEN/u.test(finalCode)) return failure('login-missing', finalCode);
      return failure('stream-failure', finalCode ?? lastFailure.detail);
    } catch (error) {
      log.warn(`审查内部异常：${String(error?.message ?? error)}`);
      return failure('stream-failure', String(error?.message ?? error));
    } finally {
      if (typeof releaseSlot === 'function') releaseSlot();
      cleanup();
      // 观察租约在本端口返回前统一归还（design §3.6）；释放失败不改变已形成的结论。
      try {
        reader?.release?.();
      } catch {
        // 归还失败只影响宿主缓存回收，不改变审批结果。
      }
      if (controller.signal.aborted !== true) {
        try {
          controller.abort();
        } catch {
          // 收尾中止失败不影响已形成的结论。
        }
      }
    }

    /**
     * 执行一次“决定尝试”。尝试内部的工具轮不单独计为尝试；每次重建输入不接续残缺回复。
     * 每一次实际模型请求的材料消息首行都是当时的时间提示：工具轮后的再调用、重试轮同样在发出前
     * 替换上一行，不堆叠旧提示；提示只进入模型输入，不进入结论、原因或人工卡片。
     * @param {object} input
     * @returns {Promise<object>}
     */
    async function runAttempt({ attemptNo, messages, toolSchemas, system, systemTextOf, dynamicTextOf, route, language: attemptLanguage, promptLanguage: attemptPromptLanguage, llm, tools, materials, preparedCalls, prepareCallFor, receiverStillCurrent, receiverChangedReason, recovery = false }) {
      const attemptMeta = {
        attempt: attemptNo,
        startedAt: now(),
        modelCalls: 0,
        compressionCalls: 0,
        toolRounds: 0,
        toolCalls: 0,
        toolFailures: 0,
        toolMs: 0,
        usage: {},
        finish: undefined,
        route: { provider: route.provider, model: route.model, effort: route.effort, layer: route.layer },
      };
      const captureFull = cfg.ui?.trace?.capture === 'full';
      // 不含时间提示的材料正文；每次请求前在首行加上当时的一行提示。
      let materialsTextOnly = messages[0].content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
      if (captureFull || cfg.audit?.includePrompt === true) {
        attemptMeta.prompt = systemTextOf();
        attemptMeta.input = messages.map((message) => (Array.isArray(message.content)
          ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '')).join('\n');
      }
      let assistantSeq = 0;
      // 每轮实际请求前都从一次新的 prepared 调用取得实际窗口与生成上限并重新规划输入；一次性句柄
      // 只对应一次请求，工具轮与重试不得复用（design §6.3、§6.4）。基线取材料消息的实际正文
      //（含来源标签与状态块），追加消息另行计入；每轮的时间提示也按当轮读数计入。
      const overhead = estimateTokens(systemTextOf()) + estimateTokens(dynamicTextOf()) + estimateTokens(JSON.stringify(toolSchemas));
      let baselineTokens = estimateTokens(materialsTextOnly) + overhead;
      // 一次尝试内的裁剪计数与已替换的消息跨轮保留：累计说明不会在下一轮消失，也不重复裁剪同一条结果。
      const trimState = { toolResults: 0, rounds: 0, trimmed: new Set() };
      // 本次尝试是否已发出一笔格式修复续推（仅一次，且该次请求不带工具）。
      let pendingRepair = false;
      /**
       * 无 Retry-After 的 429 短退避（design §5.3）：不消耗外层 attempt，最多 2 次（2s→5s）。
       * 等待前检查余量 `waitMs + MIN_ATTEMPT_MS <= remaining()`；不足或次数耗尽即按实际退避次数
       * 以 `provider-rate-limited` 失败。等待期间让出全局/路由位、保留任务位，结束后重新排队取位。
       * @returns {Promise<{retry: true} | object>} `{retry:true}` 表示同一 attempt 内可再次发送。
       */
      const backoffAfterRateLimit = async () => {
        const retries = Number.isSafeInteger(meta.rateLimitRetries) ? meta.rateLimitRetries : 0;
        const exhausted = () => ({
          kind: 'failure',
          retryable: false,
          code: 'provider-rate-limited',
          failureCategory: 'rate-limit',
          backoffExhausted: true,
          meta: attemptMeta,
        });
        if (retries >= MAX_RATE_LIMIT_RETRIES) return exhausted();
        const waitMs = RATE_LIMIT_BACKOFF_MS[retries] ?? RATE_LIMIT_BACKOFF_MS[RATE_LIMIT_BACKOFF_MS.length - 1];
        if (!(waitMs + MIN_ATTEMPT_MS <= remaining())) return exhausted();
        meta.rateLimitRetries += 1;
        meta.rateLimitWaitMs += Math.round(waitMs);
        // 保留任务位，让出全局与路由并发位（等待不计入路由熔断，其他任务可用这些名额）。
        let yielded = false;
        if (typeof ctx.yieldSlotForRateLimit === 'function') {
          try {
            yielded = ctx.yieldSlotForRateLimit() === true;
          } catch (error) {
            log.warn(`限流退避释放并发位失败：${String(error?.message ?? error)}`);
          }
        }
        const waited = await waitUntil(waitMs, signal, deadlineAt, now);
        if (waited !== 'elapsed') {
          const state = stopState();
          if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
        }
        if (yielded) {
          if (typeof ctx.resumeSlotAfterRateLimit !== 'function') {
            return {
              kind: 'failure',
              retryable: false,
              code: 'model-capacity-wait',
              detail: attemptLanguage === 'zh' ? '限流退避后重新取得本地并发位不可用' : 'slot reacquisition after rate-limit backoff is unavailable',
              meta: attemptMeta,
            };
          }
          let resumed;
          try {
            resumed = await ctx.resumeSlotAfterRateLimit();
          } catch (error) {
            resumed = { ok: false, reason: 'resume-failed', detail: String(error?.message ?? error) };
          }
          if (resumed?.ok !== true) {
            const reason = typeof resumed?.reason === 'string' ? resumed.reason : 'unknown';
            if (reason === 'review-budget') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
            if (reason === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
            const detail = attemptLanguage === 'zh'
              ? reason === 'route-suspended'
                ? '限流退避后审查路由已熔断'
                : `限流退避后等待本地并发位未取得执行位（${reason}）`
              : reason === 'route-suspended'
                ? 'the review route was suspended after the rate-limit backoff'
                : `waiting for a local concurrency slot after the rate-limit backoff did not obtain one (${reason})`;
            return {
              kind: 'failure',
              retryable: false,
              code: 'model-capacity-wait',
              detail,
              ...(reason === 'queue-timeout' ? { failureCategory: reason } : {}),
              meta: attemptMeta,
            };
          }
        }
        const afterWait = stopState();
        if (afterWait === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
        if (afterWait === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
        return { retry: true };
      };
      /** 分类结果确定：无 Retry-After 限流走同一 attempt 内的短退避，其余按原失败返回。 */
      const classifiedFailure = async (classification) => {
        if (classification?.backoff === true) return backoffAfterRateLimit();
        return attemptFailure(classification, attemptMeta, route);
      };
      const syncMaterialsAfterCompression = () => {
        materialsTextOnly = materialsMessageText(materials, attemptLanguage);
        baselineTokens = estimateTokens(materialsTextOnly) + overhead;
        meta.contextOmissions = Array.isArray(materials.materialStatus?.omissions) ? materials.materialStatus.omissions : [];
        meta.materials.omissions = meta.contextOmissions.length;
        meta.materials.estimatedTokens = estimateTokens(materialsTextOnly);
        meta.materials.estimatedBytes = Buffer.byteLength(materialsTextOnly, 'utf8');
        meta.materials.estimatedChars = materialsTextOnly.length;
        // 压缩后按材料预算重估：已经放得下就清掉装配失败标记，仍放不下继续保留（design §6.4）。
        const retained = materials.blocks.map((block) => block.text).join('\n') + materials.action.text
          + (typeof materials.permissionFacts === 'string' ? `\n${materials.permissionFacts}` : '');
        const retainedTokens = estimateTokens(retained);
        if (materials.budget) {
          materials.budget.estimatedTokens = retainedTokens;
          materials.budget.estimatedBytes = Buffer.byteLength(retained, 'utf8');
          materials.budget.estimatedChars = retained.length;
          if (materials.budget.assemblyFailed === true && retainedTokens <= materials.budget.inputBudget) {
            materials.budget.assemblyFailed = false;
            materials.budget.needsCompression = false;
          }
        }
        meta.usedSummary = Array.isArray(materials.materialStatus?.summaries) ? materials.materialStatus.summaries : [];
        // 压缩后的工作副本按新的材料消息重新计裁剪位置；旧轮次已整体替换，不能沿用之前的裁剪计数。
        trimState.toolResults = 0;
        trimState.rounds = 0;
        trimState.trimmed = new Set();
        const compression = meta.compression ?? (meta.compression = { label: compressionLabel('compact', attemptLanguage), calls: [], summaries: [] });
        const known = new Set(compression.summaries.map((item) => JSON.stringify(item.sources)));
        for (const block of materials.blocks) {
          if (block?.sourceKind !== 'review-compression') continue;
          const sources = Array.isArray(block.facts?.sources) ? block.facts.sources : [];
          const key = JSON.stringify(sources);
          if (known.has(key)) continue;
          known.add(key);
          compression.summaries.push({
            sources,
            gaps: Array.isArray(block.facts?.gaps) ? block.facts.gaps : [],
            resume: Array.isArray(block.facts?.resume) ? block.facts.resume : [],
            coverage: block.facts?.coverage,
          });
        }
      };
      /**
       * 独立文本压缩调用：同一路由与接收方，单独的窗口/回复/生成上限和计时；不传工具定义，
       * 不把摘要当结论解析。每次实际发起都占调用号，并同时计入本审查和本次尝试的用量。
       */
      async function callCompression({ system: systemCopy, content }) {
        const startedAt = now();
        const before = stopState();
        if (before === 'cancelled') return { status: 'cancelled' };
        if (before === 'timeout') return { status: 'timeout' };
        // 压缩调用与首次判定请求不再共用同一个一次性 prepared 句柄：压缩请求另行取得实际窗口。
        preparedCalls.initial = undefined;
        let preparedResult;
        try {
          preparedResult = await prepareCallFor(route);
        } catch (error) {
          return { status: 'failed', retryable: true, detail: `compression prepare failed: ${String(error?.message ?? error)}` };
        }
        const afterPrepare = stopState();
        if (afterPrepare === 'cancelled') return { status: 'cancelled' };
        if (afterPrepare === 'timeout') return { status: 'timeout' };
        if (preparedResult.ok !== true) {
          if (preparedResult.code === 'receiver-route-changed') {
            return { status: 'receiver-route-changed', detail: receiverChangedReason(preparedResult.detail) };
          }
          if (preparedResult.code === 'prepare-unavailable' || preparedResult.code === 'prepare-failed') {
            return { status: 'failed', retryable: true, detail: String(preparedResult.detail ?? 'prepare failed') };
          }
          return { status: 'failed', retryable: false, detail: String(preparedResult.detail ?? preparedResult.code ?? 'prepare failed') };
        }
        const plan = planWindow({
          contextWindow: preparedResult.window.contextWindow,
          defaultMaxTokens: preparedResult.window.defaultMaxTokens,
          ...(preparedResult.window.maxTokens === undefined ? {} : { maxTokens: preparedResult.window.maxTokens }),
        });
        const inputBudget = plan.inputBudget;
        const hint = timeHintOf();
        const userText = `${hint}\n\n${content}`;
        const estimated = estimateTokens(systemCopy) + estimateTokens(userText);
        if (!(inputBudget > 0)) return { status: 'window-too-small', inputBudget, detail: 'prepared input budget is zero' };
        if (estimated > inputBudget) {
          return { status: 'budget-too-small', inputBudget, estimated, detail: 'compression request exceeds actual prepared input budget' };
        }
        if (!receiverStillCurrent(preparedResult)) {
          return { status: 'receiver-route-changed', detail: receiverChangedReason('receiver-route-changed') };
        }
        if (typeof preparedResult.prepared.stream !== 'function') {
          return { status: 'failed', retryable: true, detail: 'prepared.stream unavailable for compression' };
        }
        callSeq += 1;
        const streamCallId = `${streamSourceOf()}:${reviewKeyId}:${callSeq}`;
        const callRecord = {
          callSeq,
          streamCallId,
          attempt: attemptNo,
          purpose: 'compression',
          startedAt,
          provider: route.provider,
          model: route.model,
          effort: preparedResult.requestMeta?.reasoningEffort ?? route.effort,
          request: preparedResult.requestMeta,
          estimatedTokens: estimated,
          inputBudget,
          tools: 'none',
          outcome: 'incomplete',
        };
        meta.modelCalls += 1;
        attemptMeta.modelCalls += 1;
        meta.compressionCalls += 1;
        attemptMeta.compressionCalls += 1;
        const bucket = meta.compression ?? (meta.compression = { label: compressionLabel('compact', attemptLanguage), calls: [], summaries: [] });
        bucket.calls.push(callRecord);
        ctx.onModelCall?.({
          callKey: streamCallId,
          callSeq,
          observable: true,
          provider: route.provider,
          model: route.model,
          attempt: attemptNo,
          purpose: 'compression',
        });
        const assembler = new ReviewStreamAssembler();
        let consumed;
        let iterable;
        try {
          // 压缩请求是纯文本任务：即使宿主默认配置里带工具字段，也不传给本次调用。
          const { tools: _ignoredTools, toolChoice: _ignoredToolChoice, tool_choice: _ignoredToolChoiceSnake, ...compressionConfig } = preparedResult.prepared.config ?? {};
          iterable = preparedResult.prepared.stream({
            ...compressionConfig,
            messages: [textMessage(userText)],
            system: systemCopy,
            signal,
          });
        } catch (error) {
          consumed = { unavailable: true, error };
        }
        if (!consumed) {
          try {
            const id = iterable?.callId;
            if (typeof id === 'string' && id.length > 0) callRecord.adapterCallId = id.slice(0, 128);
          } catch { /* 诊断字段不可读不影响流 */ }
          try {
            consumed = await consumeWithAbort(iterable, assembler, signal, now, log);
          } catch (error) {
            ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'rejected', attempt: attemptNo });
            callRecord.ms = Math.max(0, now() - startedAt);
            callRecord.outcome = 'failed';
            const finish = assembler.finish;
            callRecord.finishReason = streamFinishOf(finishTag(finish));
            return { status: 'failed', retryable: true, detail: String(error?.message ?? error), streamCallId, record: callRecord };
          }
        }
        if (consumed.unavailable) {
          const classification = classifyStreamFailure({ thrown: consumed.error, timedOut, cancelled: externallyAborted });
          ctx.onModelCallEnd?.({ callKey: streamCallId, status: isProviderFailure(consumed.error) ? 'rejected' : 'unavailable', attempt: attemptNo });
          callRecord.ms = Math.max(0, now() - startedAt);
          const rejected = isContextWindowFailureCode(classification.code);
          callRecord.outcome = rejected ? 'service-rejected' : classification.kind === 'truncated' ? 'truncated' : 'failed';
          return {
            status: rejected ? 'service-rejected' : classification.kind === 'truncated' ? 'truncated' : 'failed',
            retryable: rejected ? false : classification.retryable === true,
            detail: classification.detail,
            streamCallId,
            record: callRecord,
          };
        }
        if (consumed.aborted === true) {
          const state = stopState();
          callRecord.ms = Math.max(0, now() - startedAt);
          callRecord.outcome = state === 'cancelled' ? 'cancelled' : 'timeout';
          const status = state === 'cancelled' ? 'cancelled' : 'timeout';
          return {
            status,
            streamCallId,
            streamExit: consumed.exit,
            exitStartedAt: consumed.exitStartedAt,
            record: callRecord,
          };
        }
        ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'completed', attempt: attemptNo });
        const assembled = assembler.result();
        // 即使生成上限或后续校验失败，流里已报的用量也属于这次实际调用，不能漏记。
        if (assembled.usage !== undefined) {
          addUsage(attemptMeta.usage, assembled.usage);
          callRecord.usage = copyUsage(assembled.usage);
        }
        callRecord.ms = Math.max(0, now() - startedAt);
        callRecord.finishReason = streamFinishOf(finishTag(assembled.finish));
        if (assembled.finish?.kind === 'max-tokens') {
          callRecord.outcome = 'truncated';
          return { status: 'truncated', streamCallId, finish: 'max-tokens', record: callRecord, detail: 'compression output reached the generation limit' };
        }
        if (assembled.ok !== true) {
          const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
          const rejected = isContextWindowFailureCode(classification.code);
          callRecord.outcome = rejected ? 'service-rejected' : 'failed';
          return {
            status: rejected ? 'service-rejected' : 'failed',
            retryable: rejected ? false : classification.retryable === true,
            detail: classification.detail,
            streamCallId,
            toolCalls: assembled.toolCalls,
            record: callRecord,
          };
        }
        const finish = assembled.finish;
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
          const rejected = isContextWindowFailureCode(classification.code);
          callRecord.outcome = rejected ? 'service-rejected' : 'failed';
          return {
            status: rejected ? 'service-rejected' : 'failed',
            retryable: rejected ? false : classification.retryable === true,
            detail: classification.detail,
            streamCallId,
            toolCalls: assembled.toolCalls,
            record: callRecord,
          };
        }
        if (finish.kind === 'tool-calls') {
          callRecord.outcome = 'incomplete';
          return { status: 'incomplete', toolCalls: assembled.toolCalls, streamCallId, record: callRecord };
        }
        if (finish.kind !== 'stop') {
          callRecord.outcome = 'incomplete';
          return { status: 'incomplete', toolCalls: assembled.toolCalls, streamCallId, record: callRecord };
        }
        if (assembled.text.trim().length === 0) {
          callRecord.outcome = 'empty';
          return { status: 'empty', retryable: true, streamCallId, record: callRecord };
        }
        callRecord.outcome = 'ok';
        return { status: 'ok', text: assembled.text, streamCallId, record: callRecord };
      }
      // 这些状态跨工具轮和压缩后继续保留：压缩过的输入不再重复压缩，失败原因随同一尝试保留。
      let compressionFailure;
      let compressionChanged = false;
      let didCompress = false;
      try {
        while (true) {
          const state = stopState();
          if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          if (state === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          // 是否需要在正常请求前先压缩工作副本：正常路径先由按位置裁剪争取空间，只有它仍放不下时
          // 才调用压缩模型；明确的服务拒收重试（recovery）则在发请求前必须先实质缩减（design §6.5）。
          const attemptCompression = async () => {
            const compressionHint = timeHintOf();
            const compressionHintTokens = estimateTokens(`${compressionHint}\n\n`);
            const compression = await compressReviewContext({
              materials,
              messages,
              language: attemptPromptLanguage,
              route,
              phase: attemptMeta.toolRounds > 0 ? 'continuing' : 'initial',
              force: recovery === true,
              attemptNo,
              overheadTokens: overhead,
              hintTokens: compressionHintTokens,
              hintOf: timeHintOf,
              callCompression,
              state: compressionState,
              stopState,
            });
            if (compression.aborted === 'cancelled' || compression.aborted === 'timeout') {
              const outcome = compression.abortedOutcome;
              return {
                returnResult: {
                  kind: compression.aborted === 'cancelled' ? 'cancelled' : 'timeout',
                  meta: attemptMeta,
                  code: compression.aborted,
                  ...(outcome?.streamExit === undefined ? {} : { streamExit: outcome.streamExit }),
                  ...(outcome?.exitStartedAt === undefined ? {} : { exitStartedAt: outcome.exitStartedAt }),
                  ...(outcome?.streamCallId === undefined ? {} : { streamCallId: outcome.streamCallId }),
                },
              };
            }
            compressionFailure = compression.failure;
            compressionChanged = compression.changed === true;
            if (compressionChanged) syncMaterialsAfterCompression();
            return { compression, changed: compressionChanged, attempted: compression.attempted === true };
          };
          // 首次尝试复用装配前取得的一次性句柄；其余每次请求重新准备。压缩实际发起过请求后，
          // 该句柄已不再对应“发请求前”的窗口和接收方状态，改用下一次新的 prepared 调用。
          let preparedResult;
          if (preparedCalls.initial !== undefined) {
            preparedResult = preparedCalls.initial;
            preparedCalls.initial = undefined;
          } else {
            preparedResult = await prepareCallFor(route);
          }
          const afterPrepare = stopState();
          if (afterPrepare === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          if (afterPrepare === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          if (preparedResult.ok !== true) {
            if (preparedResult.code === 'receiver-route-changed') {
              return { kind: 'failure', retryable: false, code: 'receiver-route-changed', detail: receiverChangedReason(preparedResult.detail), meta: attemptMeta };
            }
            if (preparedResult.code === 'prepare-unavailable' || preparedResult.code === 'prepare-failed') {
              // prepareCall 失败（路由不在目录、凭据不可用、配置无效）按路由类失败结束（design §5.4）。
              return {
                kind: 'failure',
                retryable: false,
                code: 'prepare-failed',
                failureCategory: 'route',
                detail: String(preparedResult.detail ?? 'prepare failed'),
                meta: attemptMeta,
              };
            }
            return { kind: 'failure', retryable: false, code: 'stream-failure', detail: preparedResult.detail, meta: attemptMeta };
          }
          const inputBudget = planWindow({
            contextWindow: preparedResult.window.contextWindow,
            defaultMaxTokens: preparedResult.window.defaultMaxTokens,
            ...(preparedResult.window.maxTokens === undefined ? {} : { maxTokens: preparedResult.window.maxTokens }),
          }).inputBudget;
          attemptMeta.request = preparedResult.requestMeta;
          attemptMeta.route = {
            ...attemptMeta.route,
            effort: preparedResult.requestMeta.reasoningEffort ?? route.effort,
            requestedEffort: preparedResult.requestMeta.requestedEffort,
          };
          meta.effort = preparedResult.requestMeta.reasoningEffort ?? route.effort;
          if (!(inputBudget > 0)) {
            return {
              kind: 'failure',
              retryable: false,
              code: 'review-input-over-window',
              detail: inputOverWindowDetail(attemptPromptLanguage, { estimated: baselineTokens, inputBudget: 0, toolResults: trimState.toolResults, rounds: trimState.rounds }),
              meta: attemptMeta,
            };
          }
          const hint = timeHintOf();
          const hintTokens = estimateTokens(`${hint}\n\n`);
          const fit = trimAppendedForBudget(messages, {
            baselineTokens: baselineTokens + hintTokens,
            inputBudget,
            language: attemptPromptLanguage,
            state: trimState,
            trimBackground(excess) {
              const target = baselineTokens - overhead - excess;
              const result = fitMaterialsToBudget(materials, target, attemptLanguage, { backgroundOnly: true });
              if (result.changed) {
                materialsTextOnly = materialsMessageText(materials, attemptLanguage);
                baselineTokens = estimateTokens(materialsTextOnly) + overhead;
                meta.contextOmissions = materials.materialStatus.omissions;
                meta.materials.omissions = meta.contextOmissions.length;
                meta.materials.estimatedTokens = materials.budget.estimatedTokens;
                meta.materials.estimatedBytes = materials.budget.estimatedBytes;
                meta.materials.estimatedChars = materials.budget.estimatedChars;
              }
              return baselineTokens + hintTokens;
            },
          });

          // 裁剪后仍放不下：先尝试语义压缩；压缩成功替换工作副本后回到本轮循环重新准备与裁剪，
          // 仍放不下才按实际阶段报告原因。不发出明知放不下的请求。
          if (fit.ok !== true && didCompress !== true) {
            didCompress = true;
            const applied = await attemptCompression();
            if (applied.returnResult !== undefined) return applied.returnResult;
            if (applied.changed) {
              if (materials.budget?.assemblyFailed === true) {
                return { kind: 'failure', retryable: false, code: 'context-assembly-failed', detail: materials.budget.assemblyFailureReason, meta: attemptMeta };
              }
              continue;
            }
          }
          if (fit.ok !== true) {
            if (materials.budget?.assemblyFailed === true) {
              return { kind: 'failure', retryable: false, code: 'context-assembly-failed', detail: materials.budget.assemblyFailureReason, meta: attemptMeta };
            }
            const code = compressionFailure?.code
              ?? (compressionChanged
                ? 'compression-no-space'
                : (attemptMeta.toolRounds > 0 ? 'review-space-insufficient' : 'review-input-over-window'));
            const detail = compressionFailure === undefined
              ? inputOverWindowDetail(attemptLanguage, { ...fit, inputBudget })
              : compressionFailureDetail(attemptLanguage, compressionFailure, { inputBudget, estimate: fit.estimated, compressionChanged });
            return {
              kind: 'failure',
              retryable: compressionFailure?.retryable === true,
              code,
              detail,
              meta: attemptMeta,
            };
          }
          // 明确的服务拒收重试：即使按位置裁剪后当前放得下，也先做一次实质缩减再发，避免把
          // 同一大小的输入再次交给刚拒收过长的服务。
          if (recovery === true && didCompress !== true) {
            didCompress = true;
            const applied = await attemptCompression();
            if (applied.returnResult !== undefined) return applied.returnResult;
            if (applied.changed) {
              if (materials.budget?.assemblyFailed === true) {
                return { kind: 'failure', retryable: false, code: 'context-assembly-failed', detail: materials.budget.assemblyFailureReason, meta: attemptMeta };
              }
              continue;
            }
            // 没有可压缩来源时模块也会给出明确失败；不再按同一大小重发。
            if (compressionFailure !== undefined) {
              return {
                kind: 'failure',
                retryable: false,
                code: compressionFailure.code,
                detail: compressionFailureDetail(attemptLanguage, compressionFailure, {
                  inputBudget,
                  estimate: fit.estimated,
                  compressionChanged,
                }),
                meta: attemptMeta,
              };
            }
          }
          // 每轮重算用户材料消息（不含时间行；动态附段放在请求最末尾的独立消息，保留最新一行且不改前缀），不与后续轮次共享同一数组。
          // 工具轮后累计输入超出模型窗口时，较早的追加内容已按预算裁剪，并在材料消息末尾说明缺了什么、可怎样继续。
          messages[0] = textMessage(`${materialsTextOnly}${fit.notice === '' ? '' : `\n\n${fit.notice}`}`);
          // 原样展开 prepared.config（可能含 DSH/服务默认强度与回复上限），另以 adapterDefaults 区分来源；
          // 插件不另传 temperature/maxTokens，也不套用执行助手的请求头（design §6.3）。
          const options = {
            ...preparedResult.prepared.config,
            messages: [...messages, textMessage(dynamicTextOf())],
            // 格式修复续推（design §5.2）只要求重出合法 JSON：本次请求不带调查工具。
            ...(pendingRepair === true ? {} : { tools: toolSchemas }),
            signal,
            system: systemTextOf(),
          };
          // 供应商的会话头只用于请求路由；审批 id 与执行会话无关，不暴露执行会话标识或历史。
          if (typeof binding?.approvalId === 'string' && binding.approvalId.length > 0) options.sessionId = binding.approvalId;

          let iterable;
          // 发起点前再核对一次停止状态（design §6.5「取消、超时或结算后不启动新的模型调用」、§7.1）：
          // 停用时未越过发起点的审查不转存保留位，此后也不能再发起调用；取消与到点同理。
          const stopped = stopState();
          if (stopped === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          if (stopped === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          // 发送前只核对本次准备出的路由仍是绑定路由（design §5.4）：不一致不再发送。
          if (!receiverStillCurrent(preparedResult)) {
            return { kind: 'failure', retryable: false, code: 'receiver-route-changed', detail: receiverChangedReason('receiver-route-changed'), meta: attemptMeta };
          }
          if (typeof preparedResult.prepared.stream !== 'function') {
            const classification = classifyStreamFailure({ thrown: new Error('prepared.stream unavailable'), timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          // 每次实际发起各占一个调用号：键在发起点取得并交给运行时保存（持位登记按它关联迟到登记）。
          callSeq += 1;
          const streamCallId = `${streamSourceOf()}:${reviewKeyId}:${callSeq}`;
          attemptMeta.streamCallId = streamCallId;
          // 越过实际发起点：通知运行时该笔调用可能已发起，并保存稳定调用键。
          meta.modelCalls += 1;
          attemptMeta.modelCalls += 1;
          ctx.onModelCall?.({ callKey: streamCallId, callSeq, observable: true, provider: route.provider, model: route.model, attempt: attemptNo });
          const assembler = new ReviewStreamAssembler();
          let consumed;
          try {
            iterable = preparedResult.prepared.stream(options);
          } catch (error) {
            consumed = { unavailable: true, error };
          }
          if (!consumed) {
            // 诊断字段不可读不影响模型流本身，仍须取得并消费读取器。
            try {
              const id = iterable?.callId;
              if (typeof id === 'string' && id.length > 0) attemptMeta.adapterCallId = id.slice(0, 128);
            } catch {
              log.warn('无法读取模型流的诊断编号');
            }
            try {
              consumed = await consumeWithAbort(iterable, assembler, signal, now, log);
            } catch (error) {
              ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'rejected', attempt: attemptNo });
              // 读取失败时只保留终止依据，不能把已收到的文本或工具调用当作完整回复。
              const finish = assembler.finish;
              attemptMeta.finish = streamFinishOf(finishTag(finish));
              if (finish?.kind === 'max-tokens') attemptMeta.truncated = true;
              const classification = classifyStreamFailure({ assembled: { ok: false, finish }, thrown: error, timedOut, cancelled: externallyAborted });
              const failed = await classifiedFailure(classification);
              if (failed.retry === true) continue;
              return failed;
            }
          }
          if (consumed.unavailable) {
            const classification = classifyStreamFailure({ thrown: consumed.error, timedOut, cancelled: externallyAborted });
            if (isProviderFailure(consumed.error)) {
              ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'rejected', attempt: attemptNo });
              const failed = await classifiedFailure(classification);
              if (failed.retry === true) continue;
              return failed;
            }
            const failed = attemptFailure(classification, attemptMeta, route);
            // 已越过发起点却没有可等待的读取器：请求停止，等过退出窗口后再登记一次。
            const startedAt = now();
            controller.abort();
            const { waitedMs } = await waitForStreamExit(Promise.resolve({ status: 'unconfirmed' }), streamExitWaitMs, now, startedAt);
            ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'unavailable', waitedMs, attempt: attemptNo });
            return {
              ...failed,
              streamCallId,
              streamWait: { status: 'unavailable', waitPath: 'unavailable', waitedMs, lateChunksDropped: 0 },
            };
          }
          if (consumed.aborted === true) {
            // 退出确认 promise 交给外层：在形成结论之前有界等待流真正退出。
            const state = stopState();
            if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled', streamExit: consumed.exit, exitStartedAt: consumed.exitStartedAt, streamCallId };
            return { kind: 'timeout', meta: attemptMeta, code: 'timeout', streamExit: consumed.exit, exitStartedAt: consumed.exitStartedAt, streamCallId };
          }
          // 流已自然结束：告诉运行时这次调用不再在等（持位登记的 callKey 回到两轮之间）。
          ctx.onModelCallEnd?.({ callKey: streamCallId, status: 'completed', attempt: attemptNo });
          const assembled = assembler.result();
          addUsage(attemptMeta.usage, assembled.usage);
          attemptMeta.finish = streamFinishOf(finishTag(assembled.finish));
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.reasoning !== undefined) attemptMeta.reasoning = assembled.reasoning;
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.text !== undefined) attemptMeta.output = assembled.text;
          if (assembled.finish?.kind === 'max-tokens') attemptMeta.truncated = true;
          if (assembled.ok !== true) {
            const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
            const failed = await classifiedFailure(classification);
            if (failed.retry === true) continue;
            if (failed.code === 'invalid-tool-arguments' || failed.code === 'invalid-tool-call') {
              // ISS-615：未明确的工具调用解析失败按 transient 记；下一次审查重探，不永久降级该路由。
              toolSupport.set(route.provider, route.model, 'unsupported', 'transient');
              meta.toolSupport = 'unsupported';
            }
            if (isContextWindowFailureCode(failed.code)) failed.messages = [...messages];
            return failed;
          }
          const finish = assembled.finish;
          if (finish.kind === 'stop' || finish.kind === 'tool-calls' || finish.kind === 'max-tokens') {
            toolSupport.set(route.provider, route.model, 'supported');
          }
          if (finish.kind === 'max-tokens') {
            return { kind: 'failure', retryable: false, code: 'truncated', meta: attemptMeta };
          }
          if (finish.kind === 'error' || finish.kind === 'aborted') {
            const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
            const failed = await classifiedFailure(classification);
            if (failed.retry === true) continue;
            if (isContextWindowFailureCode(failed.code)) failed.messages = [...messages];
            return failed;
          }
          if (finish.kind === 'tool-calls') {
            if (pendingRepair === true) {
              // 修复请求不带工具，仍返回工具调用时按格式修复后失败处理，不执行任何工具。
              return {
                kind: 'failure',
                retryable: false,
                parseFailure: true,
                afterRepair: true,
                parseCode: 'invalid-json',
                code: 'parse-invalid',
                detail: 'format repair returned tool calls instead of a JSON conclusion',
                meta: attemptMeta,
              };
            }
            messages.push({
              id: nextMessageId(),
              role: 'assistant',
              source: { kind: 'model', provider: route.provider, model: route.model },
              content: [
                ...(assembled.text.length > 0 ? [{ type: 'text', text: assembled.text }] : []),
                ...assembled.toolCalls.map((call) => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.raw })),
              ],
            });
            for (const call of assembled.toolCalls) {
              const toolState = stopState();
              if (toolState === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
              if (toolState === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
              let execution;
              const toolStartedAt = now();
              try {
                execution = await tools.execute(call.name, call.arguments);
              } finally {
                const elapsed = Math.max(0, now() - toolStartedAt);
                attemptMeta.toolMs += elapsed;
                meta.toolMs += elapsed;
              }
              attemptMeta.toolCalls += 1;
              if (execution.isError === true) {
                attemptMeta.toolFailures += 1;
                meta.tools.failures += 1;
              }
              meta.investigation.calls += 1;
              if (execution.isError === true) meta.investigation.failures += 1;
              // 记录摘要取工具 payload 的实际截断、跳过类别与范围，不再从执行包装层读不存在的字段。
              meta.investigation.tools.push(investigationEntryOf(call.name, execution));
              // 停止核对：每次调用的 stop 汇入 meta.investigation.stop；details 上限 20 条，超出只计数。
              const stopInfo = stopSummaryOf(execution.payload?.stop);
              if (stopInfo !== undefined) {
                const aggregate = meta.investigation.stop ?? { occurrences: 0, unconfirmed: 0, waitedMs: 0, details: [] };
                aggregate.occurrences += 1;
                aggregate.waitedMs += stopInfo.waitedMs ?? 0;
                if (execution.payload?.residual === true || stopInfo.direct === 'unconfirmed' || stopInfo.descendants === 'unconfirmed') {
                  aggregate.unconfirmed += 1;
                }
                if (aggregate.details.length < 20) aggregate.details.push({ tool: call.name, ...stopInfo });
                else aggregate.detailsOmitted = (aggregate.detailsOmitted ?? 0) + 1;
                meta.investigation.stop = aggregate;
              }
              messages.push({
                id: nextMessageId(),
                role: 'tool',
                source: { kind: 'tool', callId: call.id },
                toolCallId: call.id,
                isError: execution.isError === true,
                content: [{ type: 'text', text: execution.text }],
              });
            }
            attemptMeta.toolRounds += 1;
            meta.tools.rounds += 1;
            meta.tools.calls += assembled.toolCalls.length;
            meta.investigation.rounds = meta.tools.rounds;
            continue;
          }
          if (assembled.text.trim().length === 0) {
            return { kind: 'failure', retryable: true, code: 'empty-response', meta: attemptMeta };
          }
          const parsed = parseConclusion(assembled.text);
          if (parsed.ok !== true) {
            const parseCode = parsed.code;
            meta.parseCodes.push(parseCode);
            if (pendingRepair === true) {
              // 第二次解析仍失败：按格式修复后仍失败处理（design §5.2）。
              return {
                kind: 'failure',
                retryable: false,
                parseFailure: true,
                afterRepair: true,
                parseCode,
                code: 'parse-invalid',
                detail: parsed.detail,
                meta: attemptMeta,
              };
            }
            // 同一 attempt 内对 11 个格式码允许 1 次轻量修复续推；非格式码（如语义不一致）、
            // 已修复过或余量不足 15 秒时不修复，按原样失败交外层处理。
            if (FORMAT_REPAIR_CODES.has(parseCode) && meta.formatRepairs < 1 && remaining() >= FORMAT_REPAIR_MIN_MS) {
              meta.formatRepairs += 1;
              pendingRepair = true;
              messages.push({
                id: nextMessageId(),
                role: 'assistant',
                source: { kind: 'model', provider: route.provider, model: route.model },
                content: [{ type: 'text', text: codePointHeadOf(assembled.text, 4000) }],
              });
              messages.push({
                id: nextMessageId(),
                role: 'user',
                content: [{ type: 'text', text: formatRepairInstruction(attemptPromptLanguage, parseCode) }],
              });
              continue;
            }
            return {
              kind: 'failure',
              retryable: false,
              parseFailure: true,
              parseCode,
              code: 'parse-invalid',
              detail: parsed.detail,
              meta: attemptMeta,
            };
          }
          return { kind: 'conclusion', conclusion: parsed.conclusion, meta: attemptMeta };
        }
      } catch (error) {
        return {
          kind: 'failure',
          retryable: false,
          code: 'stream-failure',
          detail: String(error?.message ?? error),
          meta: attemptMeta,
        };
      }
    }

    function attemptFailure(classification, attemptMeta, route) {
      if (classification === undefined) {
        return { kind: 'failure', retryable: false, code: 'stream-failure', meta: attemptMeta };
      }
      if (classification.toolRejected === true) {
        // ISS-615：HTTP 400/422 或稳定拒绝码是明确拒绝（definitive，不自动恢复）；5xx、连接类、
        // 只有文本提示而无结构化码的拒绝是暂时性（transient，10 分钟后或目录刷新重探）。
        const facts = classification.facts ?? {};
        const status = facts.status;
        const kind = (typeof status === 'number' && status >= 500)
          ? 'transient'
          : (typeof status === 'number' && status >= 400 && status < 500)
            ? 'definitive'
            : (typeof facts.code === 'string' && facts.code.length > 0 ? 'definitive' : 'transient');
        toolSupport.set(route.provider, route.model, 'unsupported', kind);
        meta.toolSupport = 'unsupported';
      }
      if (classification.kind === 'timeout') return { kind: 'timeout', code: classification.code, meta: attemptMeta };
      if (classification.kind === 'cancelled') return { kind: 'cancelled', code: classification.code, meta: attemptMeta };
      return {
        kind: 'failure',
        retryable: classification.retryable,
        code: classification.code,
        detail: classification.detail,
        waitMs: classification.waitMs,
        toolRejected: classification.toolRejected,
        meta: attemptMeta,
      };
    }
  }

  return { review, toolSupport, modelLimiter: limiter };
}
