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
 * 已累积消息（ISS-620）：超预算先按「较早的普通工具结果 → 较早的历史页结果 → 较早的完整工具轮」裁剪，
 * 并在材料消息中说明缺的是哪类内容、可怎样继续读取；裁剪后仍放不下就明确本次不能完成、不发送请求。
 * 这不改变装配、供应商窗口配置或工具集合的语义，不把超窗当成安全拒绝，也不设独立工具轮数上限。
 *
 * 中止在途模型流时调用 `iterator.return()`，处理其异步拒绝并吞掉迟到的数据；返回超时／取消结论前
 * 有界等待流真正退出，执行位与记录都以实际退出为准，等待上限内未见退出时如实记录「退出未确认」。
 *
 * 阶段经 `ctx.onStage` 上报（design §7.1）：材料装配为 `assembling`，首次模型请求前进入 `reviewing`，
 * 装配、调查与模型轮都在同一接件上界内取材；不再有允许前变化复核阶段，也不为采用结论读取申请后的
 * 会话尾部。运行时据此分列 `assembleMs` 与 `reviewMs`。
 * `reviewMs`，不假定端口调用即审查开始。
 *
 * 允许前的变化复核不完整（`recheck-incomplete`）时，结论带结构化缺项 `unverifiedFact` 与续核位置 `continueFrom`
 * （需求 §4.3「指出还缺什么，以及还有没有可用的调查途径」）：缺项按成因分类并点名来源，续核位置只写复核按类别
 * 补扫后仍没覆盖到的「会话 × 事件序号」范围，没有就不给；这种空隙重新装配也补不上，不再重判而直接结束。
 * 取消与超时不产生缺项。原因文本、记录与通知从 `decision-texts.js` 的同一张表取词。
 *
 * @module dsh-approve-for-me/core/reviewer
 */
import { MS_MAX } from './constants.js';
import { createDriveTypes } from './drive-types.js';
import { createSessionReader } from './session-read.js';
import { assembleContext, estimateTokens, fitMaterialsToBudget, planWindow } from './context-assembly.js';
import { interpreterHintOf } from './interpreter-hints.js';
import { parseConclusion } from './output-contract.js';
import { buildMaterialsMessage, buildSystemPrompt, REVIEW_TOOL_DEFINITIONS } from './prompt.js';
import { permissionTargetReason, reviewConclusionDetail } from './decision-texts.js';
import { checkPermissionTarget } from './permission-target-guard.js';
import { recordNamedRead } from './guard-evidence.js';
import { retryFormatReminder, reviewFailureText, reviewTimeHint, streamExitText } from './review-texts.js';
import { policyStore as defaultPolicyStore } from './policy-files.js';
import { createModelLimiter, createToolSupportTable, parentModelOf, resolveReviewerRoute } from './review-model.js';
import { createPathBoundary } from './path-boundary.js';
import { classifyStreamFailure, finishTag, ReviewStreamAssembler } from './review-stream.js';
import { createReviewTools, toolSchemaOf } from './review-tools.js';

/** 同一次审批最多首次加一次重试。 */
export const MAX_REVIEW_ATTEMPTS = 2;

/** 核对未完成时给通知的一行人可读摘要：不带错误码、堆栈或内部字段名（设计 §7.7）。 */
function guardFailureSummary(phase, toolName, language) {
  const tool = typeof toolName === 'string' && toolName.length > 0 ? toolName : '';
  if (language === 'zh') {
    if (phase === 'inspect') return tool.length > 0 ? `无法解析本次操作（${tool}）的权限变更` : '无法解析本次操作的权限变更';
    if (phase === 'check') return '核对授权原文时出现异常';
    return '核对未能完成';
  }
  if (phase === 'inspect') return tool.length > 0 ? `could not parse the permission change in this action (${tool})` : 'could not parse the permission change in this action';
  if (phase === 'check') return 'checking the authorization records failed';
  return 'the check could not finish';
}

/**
 * 点名核对（ISS-655；设计 §3.4、§5.2）。按装配阶段记下的授权原文与工具调用核对权限变更的
 * 对象、确切设置与范围。模型允许时把 `scopeGuard` 交给运行时按设计 §5.2 折算类别；模型拒绝时
 * 只用于确认本地已可核实的撤销事实。识别到权限变更时总会返回一个 `scopeGuard`，不是权限变更时
 * 返回 undefined。核对本身的异常不外抛：识别阶段已出错时给 `failed`，由运行时按内部错误结算。
 */
export function permissionTargetCheckOf(binding, materials, language) {
  if (materials?.guardInspectFailure !== undefined) {
    const code = typeof materials.guardInspectFailure?.code === 'string' ? materials.guardInspectFailure.code : 'inspect-failed';
    const errorSummary = guardFailureSummary('inspect', binding?.toolName, language);
    return {
      adopt: false,
      status: 'failed',
      revoked: false,
      rule: 'permission-target',
      late: false,
      changes: [],
      uncovered: [],
      reason: permissionTargetReason(language, { status: 'failed', errorSummary }),
      error: code,
      evidence: { sources: [], lookup: 'not-run', clipped: false, notes: [] },
    };
  }
  const changes = materials?.guardChanges;
  if (!Array.isArray(changes) || changes.length === 0) return undefined;
  const evidence = materials?.guardEvidence ?? {};
  const checked = (() => {
    try {
      return checkPermissionTarget({ changes, evidence, binding, platform: process.platform });
    } catch (error) {
      return { status: 'failed', error: String(error?.code ?? error?.name ?? 'internal-error'), errorSummary: guardFailureSummary('check', binding?.toolName, language), uncovered: [], changes: [], evidenceNotes: [] };
    }
  })();
  const sourcesOfEvidence = (Array.isArray(evidence.sources) ? evidence.sources : []).map((source) => ({
    role: source.role,
    ...(typeof source.sessionId === 'string' && source.sessionId.length > 0 ? { sessionId: source.sessionId } : {}),
    status: source.complete === true ? 'complete' : (source.contiguous === true ? 'partial' : 'gapped'),
    covered: source.complete === true,
    missing: (Array.isArray(evidence.missing) ? evidence.missing : [])
      .filter((item) => item?.sessionId === source.sessionId)
      .map((item) => [item.fromSeq, item.toSeq]),
  }));
  const notesOfEvidence = [
    ...(Array.isArray(evidence.notes) ? evidence.notes : []),
    ...(Array.isArray(checked.evidenceNotes) ? checked.evidenceNotes : []),
  ];
  return {
    adopt: checked.status === 'covered',
    status: checked.status,
    revoked: checked.revoked === true,
    rule: 'permission-target',
    late: false,
    changes: Array.isArray(checked.changes) ? checked.changes : [],
    uncovered: Array.isArray(checked.uncovered) ? checked.uncovered : [],
    reason: permissionTargetReason(language, {
      status: checked.status,
      revoked: checked.revoked === true,
      uncovered: Array.isArray(checked.uncovered) ? checked.uncovered : [],
      tool: typeof binding?.toolName === 'string' ? binding.toolName : undefined,
      target: typeof binding?.target === 'string' ? binding.target : undefined,
      ...(checked.status === 'failed'
        ? { errorSummary: typeof checked.errorSummary === 'string' && checked.errorSummary.length > 0 ? checked.errorSummary : guardFailureSummary('check', binding?.toolName, language) }
        : {}),
    }),
    ...(checked.status === 'failed' ? { error: typeof checked.error === 'string' ? checked.error : 'rule-check-failed' } : {}),
    evidence: {
      sources: sourcesOfEvidence,
      lookup: Array.isArray(evidence.authority) && evidence.authority.length > 0 ? 'assembly' : 'none',
      clipped: evidence.clipped === true,
      notes: notesOfEvidence,
    },
  };
}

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
 * 调查结果里表示「没查全」的跳过类别（`search_files`／`find_files` 的统计字段，非零才有意义）。
 * 遍历跳过的链接统一记为 `symlinksSkipped`（design §4.3，不按目录或文件细分）；旧记录里的
 * `symlinkDirsSkipped`、`symlinkFilesSkipped` 原样保留，由记录视图带标签显示。
 */
const INVESTIGATION_SKIP_KEYS = Object.freeze(['filesSkippedLarge', 'filesBinary', 'filesUnreadable', 'symlinksSkipped', 'depthCuts', 'dirErrors']);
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
 * 名称与状态；出错、取消或超时带稳定错误码；`restricted` 结果即使状态为 ok 也记限制码（ISS-626）；
 * 有未查部分（截断、还有更早内容、未查完或有跳过）时把跳过计数与范围一并写入；停止核对结果另记
 * `stop`（ISS-629），让回看者知道这次调用是否确认退出。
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
 * `detectChanges` 报告决定性来源不可核时写进 `reason` 的四类片段（`context-assembly.js` 的模板），对应
 * 缺项的 `role`／`kind`。「… changes unscanned after category scan: …」是按类别补扫后仍覆盖不到的空隙：
 * 其中可能有撤销，没查到不等于不存在，所以同样是缺项，具体区间留在 `detail`，并随 `unscanned` 进入续核位置。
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
 * 复核确实留下的有界重读位置：`detectChanges` 的 `unscanned` 里每个「会话 × 事件序号区间」都是读取成功、
 * 按类别补扫后仍没覆盖到的范围。没有这样的范围就不给续核位置（需求 §4.3「还有没有可用的调查途径」）。
 * @param {{unscanned?: Array<{sessionId: string, role?: string, range: [number, number]}>}} changes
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

/**
 * 消费一次模型流，并在信号中止时主动结束迭代器。
 *
 * 返回 `{aborted, exit}`；`exit` 是退出确认 promise，解析为 `{status, error?}`：
 * - `completed`：流在信号中止前自然结束（或中止时迭代器尚未建立）；
 * - `returned`：中止后 `return()` 正常结束，或迟到的 `next()` 以 `done` 结束；
 * - `rejected`：`return()`、迟到的 `next()` 或建立迭代器以错误结束；拒绝已在此处理并随 `error` 带回，
 *   不会成为进程级未处理拒绝；
 * - `unconfirmed`：迭代器没有可等待的 `return()`，且迟到的 `next()` 仍交付了数据——只能确认本端不再消费，
 *   不能确认供应商侧的流已经停止。
 * 中止后到达的数据不进入装配器，消费循环也不再发起 `next()`，因此本请求不会再启动新的模型工作。
 */
function consumeWithAbort(iterable, assembler, signal) {
  let iterator;
  let settled = false;
  let returnPending = false;
  let resolveExit;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  const confirmExit = (status, error) => resolveExit({ status, ...(error === undefined ? {} : { error }) });
  let resolveConsume;
  let rejectConsume;
  const consumed = new Promise((resolve, reject) => { resolveConsume = resolve; rejectConsume = reject; });
  const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    cleanup();
    fn(value);
  };
  const onAbort = () => {
    if (iterator === undefined) confirmExit('completed');
    else {
      const hasReturn = typeof iterator.return === 'function';
      let returned;
      let threw = false;
      try {
        returned = hasReturn ? iterator.return() : undefined;
      } catch (error) {
        threw = true;
        confirmExit('rejected', error);
      }
      if (hasReturn && threw !== true) {
        if (returned !== undefined && returned !== null && typeof returned.then === 'function') {
          returnPending = true;
          Promise.resolve(returned).then(() => confirmExit('returned'), (error) => confirmExit('rejected', error));
        } else {
          // 同步（非 Promise）的 `return()` 结果同样表示迭代器已结束：不空等退出上限。
          confirmExit('returned');
        }
      }
    }
    settle(resolveConsume, { aborted: true, exit });
  };
  if (signal?.aborted === true) {
    onAbort();
    return consumed;
  }
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    iterator = iterable[Symbol.asyncIterator]();
  } catch (error) {
    confirmExit('rejected', error);
    settle(rejectConsume, error);
    return consumed;
  }
  (async () => {
    try {
      while (settled !== true) {
        const step = await iterator.next();
        if (settled === true) {
          // 迟到的 next() 结局：done 说明流确已结束；仍交付数据时，退出只能由 return() 的结局证明。
          if (step.done === true) confirmExit('returned');
          else if (returnPending !== true) confirmExit('unconfirmed');
          return;
        }
        if (step.done === true) {
          confirmExit('completed');
          settle(resolveConsume, { aborted: false, exit });
          return;
        }
        assembler.push(step.value);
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
 * @returns {Promise<{status: string, error?: unknown, waitedMs: number}>}
 */
async function waitForStreamExit(exit, waitMs, now) {
  const startedAt = now();
  let timer;
  const bounded = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'unconfirmed' }), Math.max(0, waitMs));
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([exit, bounded]);
    return { ...outcome, waitedMs: Math.max(0, now() - startedAt) };
  } finally {
    clearTimeout(timer);
  }
}

const textMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }] });

/** 历史读取工具的结果：工具轮回填重规划时排在普通工具结果之后裁剪（ISS-620）。 */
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
 * 从工具结果正文中提取可续读位置（ISS-620）：裁剪或删除结果时把真实游标一并写进说明，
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
 * 每次实际模型请求前，按本次路由的输入预算重新规划「材料预算基线 + 已追加的 assistant/tool 消息」（ISS-620）。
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
  const estimate = () => base + estimateTokens(notice()) + estimateTokens(appendedText());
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
    const head = text.slice(0, 1200);
    const continuation = toolContinuationOf(text);
    rememberContinuation(tool.message, continuation);
    const at = typeof continuation === 'string' && continuation.length > 0
      ? language === 'zh' ? ` 续读位置：${continuation}。` : ` Continuation: ${continuation}.`
      : '';
    tool.message.content = [{ type: 'text', text: `${head}\n\n${language === 'zh' ? `【已截短】最近一次 ${name} 返回只保留开头 ${head.length} / ${text.length} 字符；如仍需要其余内容，请按更小范围或返回的续读位置重新读取。${at}` : `[Truncated] Only the first ${head.length} / ${text.length} characters of the latest ${name} result are kept; read again with a narrower range or the returned continuation position if the rest is still needed.${at}`}` }];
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
      // ISS-620：整轮删除会把结果里的游标一起带走；在累计说明里保留可用位置，便于同一上界内续读。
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
   * @returns {Promise<{kind: 'model-allow'|'model-deny'|'permission-target'|'timeout'|'failure', reason: string, risk?: string,
   *   failureCode?: string, timedOut?: boolean, cancelled?: boolean, route?: object, provider?: string, model?: string,
   *   effort?: string, streamExit?: object, streamExitWait?: Promise<object>, streamExitNote?: string, attempts?: object[],
   *   usage?: object, finish?: string, toolSupport?: string, degraded?: object[], policy?: object,
   *   unverifiedFact?: Array<{role: string, kind: string, sessionId?: string, sourceRole?: string, detail?: string}>,
   *   continueFrom?: Array<{sessionId: string, sourceRole?: string, fromSeq: number, toSeq: number}>}}
   *   `permission-target` 只在模型拒绝且本地点名核对已核实撤销时出现，最终仍按规则拒绝。
   *   `unverifiedFact`／`continueFrom` 只在 `recheck-incomplete` 结论上出现：前者是没能核实的哪一类事实与来源，
   *   后者是确实还没查过的有界位置（没有就不给）；其他结论不带这两个字段。
   */
  async function review(binding, ctx = {}) {
    const cfg = ctx.cfg ?? {};
    const language = cfg.language?.agent === 'zh' ? 'zh' : 'en';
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
      usage: {},
      finish: undefined,
      policy: undefined,
      materials: undefined,
      tools: { rounds: 0, calls: 0, failures: 0 },
      toolMs: 0,
      degraded: [],
      failureCode: undefined,
      timedOut: false,
      cancelled: false,
      reviewerTimeoutMs: timeoutMs,
    };
    let recorded = false;
    let tools;
    // 盘符查询的残留登记不依赖工具集是否建立（ISS-644）：装配失败、取消或到点时也要能交给运行时。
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
      try {
        deps.record?.({ ...meta });
      } catch (error) {
        log.warn(`审查记录回调失败：${String(error?.message ?? error)}`);
      }
      const waits = residualWaitsOf();
      return waits.length > 0 ? { ...result, localResidualWaits: waits } : result;
    };
    const resultWithMeta = (fields) => ({ ...meta, ...fields });
    const failure = (code, detail, extra = {}) => record(resultWithMeta({
      kind: 'failure',
      reason: reviewFailureText(language, code, detail),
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
        finishReason: 'timeout',
      }));
    };
    const cancelled = (detail) => {
      meta.cancelled = true;
      return record(resultWithMeta({
        kind: 'failure',
        reason: reviewFailureText(language, 'cancelled', detail),
        failureCode: 'cancelled',
        finishReason: 'cancelled',
      }));
    };

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MS_MAX) {
      return failure('reviewer-config-invalid', 'reviewer.timeoutMs');
    }
    const startedAt = Number.isFinite(binding?.startedAt) ? binding.startedAt : now();
    const deadlineAt = Number.isFinite(ctx.deadlineAt) ? ctx.deadlineAt : startedAt + timeoutMs;
    if (timeoutMs === 0 || now() >= deadlineAt) {
      meta.timedOut = true;
      return timeout('timeout');
    }
    if (ctx.signal?.aborted === true) {
      meta.cancelled = true;
      return cancelled();
    }

    const temperature = reviewer.temperature;
    if (temperature !== undefined && !(typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2)) {
      return failure('reviewer-config-invalid', 'reviewer.temperature');
    }
    const maxTokens = reviewer.maxTokens;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) return failure('reviewer-config-invalid', 'reviewer.maxTokens');

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let timer;
    let releaseSlot;
    // 会话读取器持有宿主观察 lease（冷祖先的恢复缓存按 lease 固定，相关缺陷）；在 finally 统一归还，
    // 成功、失败、超时与取消路径不再各记一处。
    let reader;
    // 本次审查盘符表的 state 与插件级的健康记录器：try 内建立后带到 finally，审查结束时上报本次盘符查询的结局
    //（design §10.2“盘符类型查询不可用的提示”）。查询仍在途时 state 还是 unqueried，记录器不计。
    let driveTypesReport;
    let driveTypesHealth;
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
     * 计时基准取读数：`deadlineAt` 已是运行时按 `queueCountsTowardReview` 两态折算后的原截止
     * （排队计入时为入队时固定的 t0+timeoutMs，不计入时为取得运行位后的剩余），两种排队计时方式
     * 在此共用同一原截止，不需要再区分；`total` 取 reviewer.timeoutMs，已用 = 总时限 − 剩余。
     */
    const timeHintOf = () => reviewTimeHint(language, {
      elapsedMs: Math.max(0, timeoutMs - remaining()),
      remainingMs: remaining(),
      totalMs: timeoutMs,
    });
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
      // 系统提示与工具定义占用的输入预算（ISS-620）：每次实际请求都与材料同占窗口。
      let overheadTokens = 0;
      // 盘符表与路径边界在装配之前建立一次（design §4.4）：补读与工具共用同一组对象，每次审查至多一次盘符查询——
      // 首次查询在补读或工具的第一次路径检查时发起，与装配并行；开启共享盘读取时不查询、也不启动这个子进程。
      const localPlatform = services.localPlatform ?? process.platform;
      const driveTypes = services.driveTypes ?? createDriveTypes({
        platform: localPlatform,
        ...(services.localSpawn === undefined ? {} : { spawnImpl: services.localSpawn }),
        ...(services.localTimeoutMs === undefined ? {} : { timeoutMs: services.localTimeoutMs }),
        ...(services.localStopBudgets === undefined ? {} : { stopBudgets: services.localStopBudgets }),
        // 盘符查询随本次审批取消、只用剩余时间（ISS-644）；取消/到点后不再发起新查询。
        signal,
        remaining,
        onResidual: (stop, wait) => {
          driveResidualWaits.push({ tool: 'drive_types', ...stop, wait });
        },
      });
      driveTypesReport = driveTypes.state;
      driveTypesHealth = services.driveTypesHealth;
      const cwdKnown = binding?.cwdKnown === true && typeof binding?.cwd === 'string' && binding.cwd.length > 0;
      const pathBoundary = createPathBoundary({
        platform: localPlatform,
        cwd: { known: cwdKnown, path: cwdKnown ? binding.cwd : undefined },
        driveTypes,
        shareReads: shareReads === true,
      });
      /**
       * 装配本次审查材料。接件上界随 binding 传入；装配、重试与工具轮都使用同一上界，
       * 不重新读取最新会话尾部。
       */
      const assembleReviewMaterials = () => assembleContext({
        binding,
        cfg,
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
          maxTokens,
        },
        readCurrentInstructions: services.readCurrentInstructions,
        pathBoundary,
        deadline: remaining,
        overheadTokens,
      });
      // 政策文本在装配前后各用一次：装配前估算系统提示占用，装配后写入记录与系统提示。
      let policyResult;
      try {
        policyResult = policyStore.load(language);
      } catch (error) {
        policyResult = { status: 'read-failed', reason: String(error?.message ?? error) };
      }
      try {
        const provisional = buildSystemPrompt({
          language,
          policy: policyResult,
          interpreterHint: reviewer.interpreterHints === true ? interpreterHintOf(binding) : undefined,
          toolDefinitions: REVIEW_TOOL_DEFINITIONS,
          shareReads: shareReads === true,
          platform: localPlatform,
        });
        const staticSchemas = REVIEW_TOOL_DEFINITIONS.map((definition) => toolSchemaOf(language, definition));
        overheadTokens = estimateTokens(provisional.text) + estimateTokens(JSON.stringify(staticSchemas));
      } catch {
        overheadTokens = 0;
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
      // ISS-647：默认记录也能说明会改变判断的资料为何没取得——结构化说明（文件不存在、空文件、跳过原因）
      // 与材料读取失败（含自动补读失败）随记录保存，显示时按界面语言取词，不必开启全文采集。
      const contextNotes = (Array.isArray(materialStatus.notes) ? materialStatus.notes : [])
        .filter((note) => note !== null && typeof note === 'object' && typeof note.key === 'string')
        .map((note) => ({ key: note.key, ...(typeof note.code === 'string' ? { code: note.code } : {}) }));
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
        return failure('context-assembly-failed', materials.budget.assemblyFailureReason);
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
          language,
          filterEvents: services.sessionQuery?.filterEvents,
          // 盘符表、路径边界与共享盘读取设置来自审查入口（同一申请同一组对象）；盘符查询的残留等待并入本地状态工具的残留清单。
          driveTypes,
          pathBoundary,
          shareReads: shareReads === true,
          driveResidualWaits,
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
      // 发给模型的工具说明按当次审查语言选（ISS-513）：中文审查不夹带英文描述，没有中文说明的工具回退英文；
      // 与系统提示里的两语工具清单（`toolInventoryOf`）同一语言，不取界面语言。
      const toolSchemas = tools.definitions.map((definition) => toolSchemaOf(language, definition));
      const interpreterHint = reviewer.interpreterHints === true ? interpreterHintOf(binding) : undefined;
      const system = buildSystemPrompt({
        language,
        policy: policyResult,
        interpreterHint,
        toolDefinitions: tools.definitions,
        shareReads: shareReads === true,
        platform: localPlatform,
      });
      let materialsText = buildMaterialsMessage(materials, language);
      // ISS-620：系统提示与工具定义也占模型输入预算。装配只按材料预算裁剪，这里按实际开销再核一次：
      // 超预算时先缩短动作参数预览（保留 action_arguments 续读入口），仍放不下就明确不能完成，
      // 不发送明知放不下的请求，也不以卸掉工具定义来假装装下。
      const planBudget = Number.isFinite(route.plan?.inputBudget)
        ? route.plan.inputBudget
        : planWindow({ contextWindow: route.contextWindow, defaultMaxTokens: route.defaultMaxTokens, maxTokens }).inputBudget;
      const promptAndToolsTokens = estimateTokens(system.text) + estimateTokens(JSON.stringify(toolSchemas));
      // 首轮也有时间提示。按同一语言和实际渲染后的来源、状态与省略说明逐项计算。
      const hintTokens = estimateTokens(`${timeHintOf()}\n\n`);
      if (estimateTokens(materialsText) + promptAndToolsTokens + hintTokens > planBudget) {
        const fitted = fitMaterialsToBudget(materials, planBudget - promptAndToolsTokens - hintTokens, language);
        if (fitted.changed === true) {
          materialsText = buildMaterialsMessage(materials, language);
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
        if (fitted.ok !== true || fitTokens > planBudget) {
          const detail = language === 'zh'
            ? `系统提示与工具定义约占 ${promptAndToolsTokens} tokens，材料装配后合计约 ${fitTokens} tokens，超过输入预算 ${planBudget} tokens；按优先级裁剪后仍放不下。本次不能完成，缺的是能装进该窗口的审查材料。`
            : `The system prompt and tool definitions take about ${promptAndToolsTokens} tokens; after assembly the input would need about ${fitTokens} tokens against an input budget of ${planBudget}. It still does not fit after trimming in priority order. This review cannot complete: the review material that fits this window is missing.`;
          return failure('context-assembly-failed', detail);
        }
      }
      let reminder;
      let lastFailure;

      ctx.onStage?.('reviewing');
      for (let attemptNo = 1; attemptNo <= MAX_REVIEW_ATTEMPTS; attemptNo += 1) {
        const beforeAttempt = stopResult();
        if (beforeAttempt !== undefined) return beforeAttempt;
        if (attemptNo > 1) materialsText = buildMaterialsMessage(materials, language);
        const text = reminder === undefined ? materialsText : `${materialsText}\n\n${reminder}`;
        const messages = [textMessage(text)];
        // 实际调用的路由只在真正发起模型请求时写：装配阶段超时或失败（0 次调用）不能把
        // 计划路由记成「实际调用的模型」（需求 §6.4.5 第 624 行）。
        meta.provider = route.provider;
        meta.model = route.model;
        const attempt = await runAttempt({ attemptNo, messages, toolSchemas, system, route, language, llm, tools, materials, reminder });
        // 中止在途流的退出确认：在形成超时／取消结论、归还执行位之前有界等待 `return()` 真正结束；
        // 等不到就如实记「退出未确认」，不把未退出的流写成已清理。
        let streamExitNote;
        if (attempt.streamExit !== undefined) {
          const exitStartedAt = now();
          const exit = await waitForStreamExit(attempt.streamExit, streamExitWaitMs, now);
          meta.streamExit = {
            status: exit.status,
            waitedMs: exit.waitedMs,
            ...(exit.error === undefined ? {} : { error: String(exit.error?.message ?? exit.error) }),
          };
          if (exit.status === 'unconfirmed') {
            // 未确认退出时把仍在途的退出结局交给运行时（design §7.4）：执行位持续占用，流实际退出后
            // 由运行时追加 `exited-late` 更新行并归还；本模块只如实报告，不把未退出写成已清理。
            meta.streamExitWait = Promise.resolve(attempt.streamExit).then((outcome) => ({
              ...outcome,
              waitedMs: Math.max(exit.waitedMs, Math.max(0, now() - exitStartedAt)),
            }));
          }
          streamExitNote = streamExitText(language, meta.streamExit);
          if (streamExitNote !== undefined) {
            meta.streamExitNote = streamExitNote;
            log.warn(`审查中止后模型流退出${exit.status === 'unconfirmed' ? '未确认' : '报错'}：${streamExitNote}`);
          }
        }
        attempt.meta.outcome = attempt.kind;
        attempt.meta.failureCode = attempt.code;
        attempt.meta.detail = attempt.detail;
        if (attempt.meta.finish !== undefined) meta.finish = attempt.meta.finish;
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
            // ISS-655：模型允许后按点名核对核对对象、确切设置与范围（设计 §5.2）。
            // 识别到权限变更时总会带上 `scopeGuard`；运行时按设计 §5.2 折算类别（通过即原样允许）。
            const scopeGuard = permissionTargetCheckOf(binding, materials, language);
            if (scopeGuard !== undefined) {
              // 核对期间越过原截止：通过的不再迟到送出；未通过的保留核对结论并记 late（设计 §5.2）。
              if (scopeGuard.adopt === true) {
                const lateStop = stopResult();
                if (lateStop !== undefined) return lateStop;
              } else {
                // 未采用允许时只记录是否超过原截止；取消请求必须返回 cancelled，不能吞掉。
                const state = stopState();
                if (state === 'cancelled') return cancelled();
                scopeGuard.late = state === 'timeout';
              }
              return record(resultWithMeta({
                kind: 'model-allow',
                reason: reviewConclusionDetail(language, conclusion),
                risk: conclusion.risk_level,
                authorization: conclusion.user_authorization,
                rationale: conclusion.rationale,
                riskSource: conclusion.riskSource,
                authorizationSource: conclusion.authorizationSource,
                rationaleSource: conclusion.rationaleSource,
                truncated: meta.truncated === true || conclusion.rationaleTruncated === true,
                finishReason: meta.finish,
                scopeGuard,
              }));
            }
          }
          // 模型拒绝时仍做一次本地点名核对：真实模型看到撤销线索会先自行拒绝，记录层不能因此
          // 丢掉本地已能核实的撤销事实。核对不新增模型调用；只有判定撤销时才改归规则并保留
          // 模型的拒绝结论，未撤销时仍按模型拒绝记录。
          if (conclusion.outcome !== 'allow') {
            const scopeGuard = permissionTargetCheckOf(binding, materials, language);
            if (scopeGuard?.revoked === true) {
              return record(resultWithMeta({
                kind: 'permission-target',
                reason: scopeGuard.reason,
                risk: conclusion.risk_level,
                authorization: conclusion.user_authorization,
                rationale: conclusion.rationale,
                riskSource: conclusion.riskSource,
                authorizationSource: conclusion.authorizationSource,
                rationaleSource: conclusion.rationaleSource,
                truncated: meta.truncated === true || conclusion.rationaleTruncated === true,
                finishReason: meta.finish,
                modelOutcome: 'deny',
                scopeGuard,
              }));
            }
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
            truncated: meta.truncated === true || conclusion.rationaleTruncated === true,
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
        if (attempt.retryable !== true || attemptNo >= MAX_REVIEW_ATTEMPTS) break;
        if (attempt.parseFailure === true) reminder = retryFormatReminder(language, attempt.parseCode ?? 'invalid JSON');
        else reminder = undefined;
        if (attempt.waitMs !== undefined && attempt.waitMs > 0) {
          if (attempt.waitMs >= remaining()) {
            return failure('rate-limit-wait-exceeded', undefined, {
              providerWaitMs: attempt.waitMs,
              ...(typeof attempt.provider === 'string' ? { provider: attempt.provider } : {}),
            });
          }
          const waited = await waitUntil(attempt.waitMs, signal, deadlineAt, now);
          if (waited === 'aborted') {
            const state = stopResult();
            return state ?? cancelled();
          }
          if (waited === 'deadline') return timeout('timeout');
        }
      }
      if (lastFailure === undefined) return failure('stream-failure');
      if (lastFailure.parseFailure === true) return failure('parse-invalid', lastFailure.parseCode);
      if (lastFailure.code === 'empty-response') return failure('empty-response');
      if (lastFailure.toolRejected === true) return failure('tools-unsupported', lastFailure.detail);
      const finalCode = lastFailure.code;
      // 工具轮累计输入裁剪后仍超窗（ISS-620）：按装配失败结束并保留超出量与省略内容，不重试、不发超窗请求。
      if (finalCode === 'review-input-over-window') return failure('context-assembly-failed', lastFailure.detail);
      if (finalCode === 'truncated') return failure('truncated');
      if (finalCode === 'rate-limited' || finalCode === 'provider-wait-unavailable') {
        return failure('rate-limit-wait-exceeded', lastFailure.detail, {
          ...(Number.isFinite(lastFailure.waitMs) && lastFailure.waitMs > 0 ? { providerWaitMs: lastFailure.waitMs } : {}),
          ...(typeof lastFailure.provider === 'string' ? { provider: lastFailure.provider } : {}),
        });
      }
      if (finalCode === 'missing-finish' || finalCode === 'data-after-finish' || finalCode === 'invalid-tool-arguments'
        || finalCode === 'invalid-tool-call' || finalCode === 'invalid-chunk') {
        return failure('stream-failure', finalCode);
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
      // 盘符类型查询的健康记录（design §10.2）：本次盘符查询的结局交给插件级记录器，设置页据此提示“持续不可用”。
      try {
        driveTypesHealth?.record?.(driveTypesReport);
      } catch {
        // 记录失败只影响设置页的提示，不影响审批结果。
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
    async function runAttempt({ attemptNo, messages, toolSchemas, system, route, language: attemptLanguage, llm, tools, materials, reminder }) {
      const attemptMeta = {
        attempt: attemptNo,
        startedAt: now(),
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
        attemptMeta.prompt = system.text;
        attemptMeta.input = messages.map((message) => (Array.isArray(message.content)
          ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '')).join('\n');
      }
      let assistantSeq = 0;
      // 每次实际请求前的输入重规划（ISS-620）：沿用本轮路由绑定时形成的窗口计划；独立 W5 或旧测试替身
      // 没有 plan 时按同一公式补算。基线取材料消息的实际正文（含来源标签与状态块），追加消息另行计入；
      // 每轮的时间提示也按当轮读数计入，不再只依赖装配阶段对材料块的估算。
      const inputPlan = Number.isFinite(route.plan?.inputBudget)
        ? route.plan
        : planWindow({ contextWindow: route.contextWindow, defaultMaxTokens: route.defaultMaxTokens, maxTokens });
      const inputBudget = inputPlan.inputBudget;
      // 基线包括材料消息、系统提示与工具定义：它们与实际请求同占模型窗口（ISS-620），
      // 不能只按材料正文估算，否则工具轮回合会在提示与定义上悄悄超窗。
      const overhead = estimateTokens(system.text) + estimateTokens(JSON.stringify(toolSchemas));
      const reminderText = reminder === undefined ? '' : `\n\n${reminder}`;
      let baselineTokens = estimateTokens(materialsTextOnly) + overhead;
      // 一次尝试内的裁剪计数与已替换的消息跨轮保留：累计说明不会在下一轮消失，也不重复裁剪同一条结果。
      const trimState = { toolResults: 0, rounds: 0, trimmed: new Set() };
      try {
        while (true) {
          const state = stopState();
          if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          if (state === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          const hint = timeHintOf();
          const hintTokens = estimateTokens(`${hint}\n\n`);
          const fit = trimAppendedForBudget(messages, {
            baselineTokens: baselineTokens + hintTokens,
            inputBudget,
            language: attemptLanguage,
            state: trimState,
            trimBackground(excess) {
              const target = baselineTokens - overhead - estimateTokens(reminderText) - excess;
              const result = fitMaterialsToBudget(materials, target, attemptLanguage, { backgroundOnly: true });
              if (result.changed) {
                materialsTextOnly = buildMaterialsMessage(materials, attemptLanguage) + reminderText;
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
          // 裁剪后仍放不下：明确本次不能完成并说明超出量与已省略内容，不发出明知放不下的请求。
          if (fit.ok !== true) {
            return {
              kind: 'failure',
              retryable: false,
              code: 'review-input-over-window',
              detail: inputOverWindowDetail(attemptLanguage, { ...fit, inputBudget }),
              meta: attemptMeta,
            };
          }
          // 每轮替换首行提示：发出的 messages 是当次快照，不与后续轮次共享同一数组。
          // 工具轮后累计输入超出模型窗口时，较早的追加内容已按预算裁剪，并在材料消息末尾说明缺了什么、可怎样继续。
          messages[0] = textMessage(`${hint}\n\n${materialsTextOnly}${fit.notice === '' ? '' : `\n\n${fit.notice}`}`);
          const options = {
            provider: route.provider,
            model: route.model,
            messages: [...messages],
            tools: toolSchemas,
            signal,
            system: system.text,
          };
          // 供应商的会话头只用于请求路由；审批 id 与执行会话无关，不暴露执行会话标识或历史。
          if (typeof binding?.approvalId === 'string' && binding.approvalId.length > 0) options.sessionId = binding.approvalId;
          if (route.effort !== 'none') options.reasoningEffort = route.effort;
          if (reviewer.temperature !== undefined) options.temperature = reviewer.temperature;
          if (reviewer.maxTokens > 0) options.maxTokens = reviewer.maxTokens;
          let iterable;
          try {
            iterable = llm.stream(options);
          } catch (error) {
            const classification = classifyStreamFailure({ thrown: error, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          if (iterable === null || iterable === undefined || typeof iterable[Symbol.asyncIterator] !== 'function') {
            return {
              kind: 'failure',
              retryable: false,
              code: 'stream-failure',
              detail: 'llm.stream did not return an AsyncIterable',
              meta: attemptMeta,
            };
          }
          const assembler = new ReviewStreamAssembler();
          let consumed;
          try {
            consumed = await consumeWithAbort(iterable, assembler, signal);
          } catch (error) {
            const classification = classifyStreamFailure({ thrown: error, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          if (consumed.aborted === true) {
            // 退出确认 promise 交给外层：在形成结论与归还执行位之前有界等待流真正退出。
            const state = stopState();
            if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled', streamExit: consumed.exit };
            return { kind: 'timeout', meta: attemptMeta, code: 'timeout', streamExit: consumed.exit };
          }
          const assembled = assembler.result();
          addUsage(attemptMeta.usage, assembled.usage);
          attemptMeta.finish = finishTag(assembled.finish);
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.reasoning !== undefined) attemptMeta.reasoning = assembled.reasoning;
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.text !== undefined) attemptMeta.output = assembled.text;
          if (assembled.finish?.kind === 'max-tokens') attemptMeta.truncated = true;
          if (assembled.ok !== true) {
            const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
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
            return attemptFailure(classification, attemptMeta, route);
          }
          if (finish.kind === 'tool-calls') {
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
              // 设计 §5.2：用户点名的文件与项目说明只有本次审查实际读到的正文才提供点名。
              if (call.name === 'read_file' && execution.isError !== true && materials?.guardEvidence !== undefined) {
                const payload = execution.payload ?? {};
                if (typeof payload.path === 'string' && typeof payload.content === 'string') {
                  recordNamedRead(materials.guardEvidence, payload.path, payload.content);
                }
              }
              // 记录摘要取工具 payload 的实际截断、跳过类别与范围（ISS-549），不再从执行包装层读不存在的字段。
              meta.investigation.tools.push(investigationEntryOf(call.name, execution));
              // 停止核对（ISS-629）：每次调用的 stop 汇入 meta.investigation.stop；details 上限 20 条，超出只计数。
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
            return {
              kind: 'failure',
              // 需求 §4.4：解析失败与结论一致性无效不擅自增加重试；只按首次结论未取得处理。
              retryable: false,
              parseFailure: true,
              parseCode: parsed.code,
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
        toolSupport.set(route.provider, route.model, 'unsupported');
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
