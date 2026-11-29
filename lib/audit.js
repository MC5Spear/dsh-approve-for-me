/**
 * dsh-approve-for-me — 审计输出（单行，写 stderr）。
 *
 * 落点必须是 stderr：宿主可能用进程 stdout 承载认证或启动协议输出（如把启动 URL 写到
 * token 文件的标准部署形态），插件写 stdout 会污染它。
 * 每行一条，字段顺序固定，便于 `Select-String` 过滤与重跑核对。
 *
 * 出口分两段（design §3.5.1）：生产侧（audit 调用点在审批主流程上）只做**同步有界入队**——
 * 按配置决定是否入队（enabled／includePrompt／includeRaw）、`startedAt` 登记与 ms 读数都在
 * 入队时刻完成（时钟可变语义保持「按入队时刻」）；
 * 实际的 reason 脱敏（统一隔离执行器，主线程不跑配置正则）与写出由**串行异步出口**完成，
 * FIFO 保序。脱敏失败时 reason 换固定占位（不返回原文），失败文本不重跑可能故障的配置
 * 正则。队列有界（512 条）：溢出丢弃新行并写一条固定溢出标记——通道故障如实可见，
 * 不无界排队。`audit.flush()` 供收尾等待出口清空（审批主流程不必等待）。
 * @module dsh-approve-for-me/audit
 */
import { redactAll, redactionPlaceholder } from './isolation.mjs';

/** 审计格式版本；字段增删时递增。v5：decide 行按在场携带终态评分投影（设计 §8.1 稳定字段关联）。 */
export const AUDIT_VERSION = 5;

/**
 * `phase` 允许取值（design §8.1；`revalidate`＝允许前有效性复核行，design §4.5；
 * `notice`＝结算后通知投递的追加条目——投递成败不改写 decide 行，design §4.4 记录次序）。
 */
export const AUDIT_PHASES = Object.freeze(['screen', 'review', 'revalidate', 'tool', 'handoff', 'decide', 'notice', 'error', 'prompt', 'raw']);

/** `reason` 字段的字符上限；超出截断并置 `truncated=true`。 */
export const REASON_MAX_CHARS = 200;

/** 单行字节上限的回退值；配置缺省时使用。 */
export const DEFAULT_MAX_LINE_BYTES = 4096;

/** 出口队列容量上界：溢出丢新行并写固定标记（§3.5.1 不无界排队）。 */
const QUEUE_MAX_ENTRIES = 512;

/** 每片脱敏作业的事件数与预算：小片串行，单片失败不拖垮后续片。 */
const DRAIN_SLICE_EVENTS = 64;
const DRAIN_SLICE_BUDGET_MS = 1000;

/**
 * `startedAt` 登记表的容量上界（design §8.3）：decide 行写出即删、skip 行不登记已是主回收路径，
 * 本上限是无 decide 跟随路径的回退；超限删最旧（Map 迭代序＝插入序）。
 */
const STARTED_MAX_ENTRIES = 2000;

/**
 * 转义一个字段值：`"` 与 `\` 反斜杠转义，换行折叠为空格。
 * 审计是单行文本，换行会破坏「一行一条」的解析约定。
 * @param {unknown} value - 原始值。
 * @returns {string} 可安全放进 `"..."` 的文本。
 */
export function escapeField(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return text.replace(/[\r\n]+/gu, ' ').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

/**
 * 归一化一个标量字段：空值显示为 `-`。
 * @param {unknown} value - 原始值。
 * @returns {string} 单 token 文本。
 */
function token(value) {
  if (value === undefined || value === null || value === '') return '-';
  return escapeField(value).replace(/\s+/gu, '_');
}

/**
 * 格式化一条审计行。
 * @param {object} fields - 字段集合（见 design §8.1）。
 * @param {{startedAt?: Map<string, number>, now?: number}} state - 计时状态。
 * @returns {{line: string, truncated: boolean}} 单行文本与是否发生截断。
 */
export function formatAuditLine(fields, state = {}) {
  const now = state.now ?? Date.now();
  let truncated = false;
  let reason = fields.reason === undefined || fields.reason === null ? '' : String(fields.reason);
  if (reason.length > REASON_MAX_CHARS) {
    reason = reason.slice(0, REASON_MAX_CHARS);
    truncated = true;
  }
  if (fields.truncated === true) truncated = true;

  const id = fields.id ?? '-';
  let ms = fields.ms;
  if (ms === undefined && id !== '-' && state.startedAt instanceof Map) {
    const started = state.startedAt.get(id);
    if (started !== undefined) ms = Math.max(0, now - started);
  }
  // `path` 与 `decision` 同源：decide 阶段不单独传 path 时取其决策值，便于按结果过滤。
  const path = fields.path ?? (fields.phase === 'decide' ? fields.decision : undefined);
  // 终态评分投影（与 gate 的 scoreRecordProjectionOf 同键名，设计 §8.2 评分字段组）：字段只在
  // 调用方确实携带时成段——缺失不补造占位（字段缺席＝该判定没有投影，不是 unknown）；值经
  // token() 归一为单 token，稳定码按原值检索。modelReason 不进审计行（模型原理由只在审查
  // 记录的脱敏摘要里）。
  const scoreProjection = ([
    ['riskStatus', fields.riskStatus],
    ['riskSource', fields.riskSource],
    ['authStatus', fields.authStatus],
    ['authSource', fields.authSource],
    ['reasonStatus', fields.reasonStatus],
    ['reasonSource', fields.reasonSource],
    ['reportedOutcome', fields.reportedOutcome],
    ['nonChannelVeto', fields.nonChannelVeto],
  ])
    .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
    .map(([name, value]) => ` ${name}=${token(value)}`)
    .join('');

  const line =
    `[approve-for-me] v=${AUDIT_VERSION}` +
    ` ts=${new Date(now).toISOString()}` +
    ` id=${token(id)}` +
    ` phase=${token(fields.phase)}` +
    ` callId=${token(fields.callId)}` +
    ` tool=${token(fields.tool)}` +
    ` cwd="${escapeField(fields.cwd ?? '-')}"` +
    ` mode=${token(fields.mode)}` +
    ` action=${token(fields.action)}` +
    ` path=${token(path)}` +
    ` source=${token(fields.source)}` +
    // form＝硬性危险拦截的形态短码原值（design §12.1：screen 审计保留稳定短码，显示含义
    // 与原值分开——reason 里的形态描述随语言渲染）。非硬性拦截审计行不带该字段，语义缺省 `-`。
    ` form=${token(fields.form)}` +
    ` decision=${token(fields.decision)}` +
    ` inject=${fields.inject === 'yes' ? 'yes' : 'no'}` +
    ` injectBytes=${Number.isFinite(fields.injectBytes) ? fields.injectBytes : 0}` +
    ` withdraw=${token(fields.withdraw ?? 'skipped')}` +
    ` layer=${token(fields.layer)}` +
    ` model=${token(fields.model)}` +
    ` effort=${token(fields.effort ?? 'none')}` +
    ` finish=${token(fields.finish)}` +
    ` reasoningTokens=${Number.isFinite(fields.reasoningTokens) ? fields.reasoningTokens : '-'}` +
    ` fieldsDefaulted=${fields.fieldsDefaulted === true ? 'true' : 'false'}` +
    ` risk=${token(fields.risk)}` +
    ` auth=${token(fields.auth)}` +
    scoreProjection +
    ` tools=${Number.isFinite(fields.tools) ? fields.tools : 0}` +
    ` reviewTimeout=${fields.reviewTimeout === 'disabled' ? 'disabled' : Number.isFinite(fields.reviewTimeout) ? fields.reviewTimeout : '-'}` +
    ` degraded=${token(fields.degraded ?? 'none')}` +
    ` ms=${Number.isFinite(ms) ? ms : '-'}` +
    ` late=${fields.late === 'yes' ? 'yes' : 'no'}` +
    ` truncated=${truncated ? 'true' : 'false'}` +
    ` reason="${escapeField(reason)}"`;
  return { line, truncated };
}

/**
 * 创建审计写入口。
 * @param {() => {enabled?: boolean, includePrompt?: boolean, includeRaw?: boolean, maxLineBytes?: number,
 *   redactPatterns?: string[]}} readConfig
 *   读取当前审计配置（设置可能被热改，故用 thunk 而非快照）；`redactPatterns` 由装配方并入
 *   （现读 `context.redactPatterns`，审计 reason 在异步出口统一过脱敏）。
 * @param {{write?: (line: string) => void, now?: () => number}} [deps] - 测试注入点。
 * @returns {(fields: object) => void} 审计函数（附 `flush()`：等待出口清空）；写入失败不得影响审批主流程。
 */
export function createAudit(readConfig, deps = {}) {
  const write = deps.write ?? ((line) => process.stderr.write(`${line}\n`));
  const now = deps.now ?? (() => Date.now());
  const startedAt = new Map();
  /** 出口队列（有界）与串行出口状态；生产侧只入队。 */
  const queue = [];
  let draining = false;
  let overflowDropped = 0;
  let sliceSeq = 0;
  const flushWaiters = [];

  /** 入队：按配置（enabled／includePrompt／includeRaw）决定是否入队；计时登记按入队时刻定格。 */
  const enqueue = (fields) => {
    const cfg = readConfig?.() ?? {};
    if (cfg.enabled === false) return;
    if (fields.phase === 'prompt' && cfg.includePrompt !== true) return;
    if (fields.phase === 'raw' && cfg.includeRaw !== true) return;

    const ts = now();
    const id = fields.id;
    // 计时起点只登记接管型 screen 行；skip 行不登记（无 decide 跟随，只会滞留）。
    const tracking = fields.phase === 'screen' && fields.action !== 'skip';
    if (tracking && id !== undefined && id !== '-' && !startedAt.has(id)) {
      startedAt.set(id, ts);
      if (startedAt.size > STARTED_MAX_ENTRIES) startedAt.delete(startedAt.keys().next().value);
    }
    // ms 在入队时刻定格：出口异步化后不读滞后时钟（时钟可变语义＝按入队时刻）。
    let ms = fields.ms;
    if (ms === undefined && id !== undefined && id !== '-') {
      const started = startedAt.get(id);
      if (started !== undefined) ms = Math.max(0, ts - started);
    }
    queue.push({ fields: { ...fields }, ts, ...(ms !== undefined ? { ms } : {}) });
  };

  /** 溢出标记：队列满时丢新行、写一条固定行（通道故障如实可见，dropped 为累计丢弃量）。 */
  const writeOverflowMarker = () => {
    try {
      write(`[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(now()).toISOString()} phase=error audit-queue-overflow dropped=${overflowDropped} truncated=false`);
    } catch {
      // 标记自身写不出去也无能为力：审计是旁路，绝不外抛。
    }
  };

  /** 单条事件落行：字节两级压缩沿用既有口径；decide 行写出即回收计时起点。 */
  const writeEvent = (event, cfg) => {
    const { fields } = event;
    const { line } = formatAuditLine(fields, { startedAt, now: event.ts });
    const maxLineBytes = Number.isFinite(cfg.maxLineBytes) ? cfg.maxLineBytes : DEFAULT_MAX_LINE_BYTES;
    let out = line;
    if (Buffer.byteLength(out, 'utf8') > maxLineBytes) {
      // 先去掉 reason，再压成只留身份与阶段的短行；短行仍超预算时按字节裁短。
      // 边界如实：预算小于短行长度时截断标志本身也会被裁掉（预算 1 只剩 `[`），
      // 截断痕迹不保证在任意小预算下幸存，只是常规预算下两级压缩都带 truncated=true。
      const { line: noReason } = formatAuditLine(
        { ...fields, reason: '', truncated: true, ms: undefined },
        { now: event.ts },
      );
      if (Buffer.byteLength(noReason, 'utf8') <= maxLineBytes) {
        out = noReason;
      } else {
        const compact = `[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(event.ts).toISOString()} id=${token(fields.id)} phase=${token(fields.phase)} truncated=true`;
        out = Buffer.byteLength(compact, 'utf8') <= maxLineBytes ? compact : compact.slice(0, maxLineBytes);
      }
    }
    write(out);
    // decide 是终态：一次请求恰一行，写出即回收计时起点（主回收路径；迟到 review 行的 ms 因此为 `-`）。
    if (fields.phase === 'decide' && fields.id !== undefined) startedAt.delete(fields.id);
  };

  /**
   * 串行出口：按片脱敏（每片一次批量调用，内部按 1 MiB 输入上限分成若干串行隔离作业
   * ——条目不跨作业拆分、共享同批截止与计量；1 秒预算）再按序落行。
   * reason 先遮后截——先脱敏再进 formatAuditLine（截断发生在 REASON_MAX_CHARS）；
   * 若先截后遮，跨界秘密的前半段可能不再匹配模式而漏出。脱敏失败的条目 reason 换固定
   * 占位（不返回原文，不重跑可能故障的配置正则）。
   */
  const drainSlice = async (slice) => {
    const cfg = readConfig?.() ?? {};
    const patterns = Array.isArray(cfg.redactPatterns) ? cfg.redactPatterns : [];
    const pending = slice
      .map((event, index) => ({ index, text: typeof event.fields.reason === 'string' ? event.fields.reason : undefined }))
      .filter((entry) => entry.text !== undefined && entry.text.length > 0 && patterns.length > 0);
    let redacted = new Map();
    if (pending.length > 0) {
      const result = await redactAll(
        { items: pending.map((entry) => ({ id: entry.index, text: entry.text })), patterns },
        { budgetMs: DRAIN_SLICE_BUDGET_MS, meta: { finalize: true, correlation: `audit-slice-${(sliceSeq += 1)}` } },
      );
      for (const item of result.items) {
        redacted.set(item.id, item.ok === true ? item.text : redactionPlaceholder(item.code));
      }
    }
    for (let index = 0; index < slice.length; index += 1) {
      const event = slice[index];
      const reason = redacted.get(index);
      writeEvent(reason === undefined ? event : { ...event, fields: { ...event.fields, reason } }, cfg);
    }
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0 || overflowDropped > 0) {
        if (overflowDropped > 0) {
          writeOverflowMarker();
          overflowDropped = 0;
        }
        const slice = queue.splice(0, DRAIN_SLICE_EVENTS);
        if (slice.length === 0) continue;
        await drainSlice(slice);
      }
    } catch {
      // 审计是旁路：出口自身的失败（读配置、脱敏、格式化或写入）在此吞掉、不外抛，不改变审批
      // 结果——gate.js 头注不变量 I2 的「不抛」只覆盖接管路径 try 起点之后；跳过透传路径
      // （ApprovalPassthroughError）的受控上抛是 I2 的明示例外，不经本旁路。
    } finally {
      draining = false;
      const waiters = flushWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  };

  /** 审计入口：同步有界入队，异步出口落行；调用点（审批主流程）不等待出口。 */
  function audit(fields) {
    try {
      if (queue.length >= QUEUE_MAX_ENTRIES) {
        // 通道故障语义（§3.5.1）：队列已满＝出口跟不上，丢**新**行、立溢出标记，不无界排队。
        overflowDropped += 1;
        void drain();
        return;
      }
      enqueue(fields);
      void drain();
    } catch {
      // 入队路径同样绝不外抛（旁路不变量）。
    }
  }
  /** 等待出口清空：测试与收尾用；空闲且队列为空时立即兑现。 */
  audit.flush = () =>
    new Promise((resolve) => {
      if (!draining && queue.length === 0 && overflowDropped === 0) {
        resolve();
        return;
      }
      flushWaiters.push(resolve);
      void drain();
    });
  return audit;
}
