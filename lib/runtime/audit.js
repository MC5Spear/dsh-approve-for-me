/**
 * 审计出口（design §8.2、§8.1；需求 §7.1）。
 *
 * 写给运维与诊断的单行 stderr，默认开启，不承载审批证据、不写宿主事件、不污染宿主 stdout。
 *
 * - 同步入口只做有界入队，异步串行写出；队列上限 512，溢出写固定标记并计数，不阻塞审批。
 * - 单行字段顺序固定，`AUDIT_VERSION` 随字段变化递增；`maxLineBytes`（默认 4096，`0` 不裁剪）
 *   只裁剪可见内容，不限制审批材料。
 * - 阶段字段闭合：`phase` 取 §8.2 闭集（`screen`／`queue`／`assemble`／`review`／`tool`／`handoff`／`decide`／`notice`／
 *   `error`／`prompt`／`raw`）；`stage` 取运行时阶段闭集（含 `screened`）。gate 传来的别名（如 `assembling`）
 *   按固定表归入闭集，不在闭集内的归 `error` 并记原值。
 * - `prompt`／`raw` 只在 `audit.includePrompt`／`audit.includeRaw` 显式开启时写。
 * - 不接管跳过默认按会话与原因聚合，`trigger.auditEverySkip=true` 时逐条记录；被接管审批必须记录最终结果。
 * - `reason` 等文本先按出口规则处理（注入的 `redact`）再裁剪；处理失败写固定占位，不伪造成功。
 * - 写出失败只记录失败计数，不抛给审批。
 * @module dsh-approve-for-me/runtime/audit
 */

/** 审计格式版本；字段增删时递增。v8：模型流残留的 residualId、变迁与退出字段。 */
export const AUDIT_VERSION = 8;

/** `phase` 闭集（design §8.2）。 */
export const AUDIT_PHASES = Object.freeze(['screen', 'queue', 'assemble', 'review', 'tool', 'handoff', 'decide', 'notice', 'error', 'prompt', 'raw']);

/** gate 或旧调用方的阶段别名 → 闭集。 */
const PHASE_ALIASES = Object.freeze({ queued: 'queue', assembling: 'assemble', revalidate: 'review', settle: 'decide', skipped: 'screen' });

/** 出口队列容量上界（design §8.2）。 */
export const AUDIT_QUEUE_MAX = 512;

/** `reason` 字段的字符上限；超出截断并置 `truncated=true`。 */
export const REASON_MAX_CHARS = 240;

/** 单行字节上限缺省。 */
export const DEFAULT_MAX_LINE_BYTES = 4096;

/** 固定行字段顺序（design §8.2「固定字段顺序」）。 */
const FIELD_ORDER = Object.freeze(['phase', 'sid', 'id', 'callId', 'tool', 'stage', 'source', 'outcome', 'category', 'attempts', 'queueMs', 'assembleMs', 'reviewMs', 'toolMs', 'humanMs', 'route', 'model', 'effort', 'inject', 'dropped', 'action', 'ms', 'residualId', 'transitionId', 'eventKind', 'exitPath', 'waitedMs', 'lateChunksDropped', 'holdsSlot', 'resumeReason', 'truncated', 'reason']);

/**
 * 转义一个字段值：`"` 与 `\` 反斜杠转义，换行折叠为空格（审计必须单行）。
 * @param {unknown} value
 * @returns {string}
 */
export function escapeField(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return text.replace(/[\r\n]+/gu, ' ').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

const token = (value) => {
  if (value === undefined || value === null || value === '') return '-';
  return escapeField(value).replace(/\s+/gu, '_');
};

/**
 * 把任意输入的阶段归入闭集。
 * @param {unknown} phase
 * @returns {{phase: string, raw?: string}}
 */
export function normalizePhase(phase) {
  if (typeof phase !== 'string' || phase.length === 0) return { phase: 'error', raw: String(phase) };
  if (AUDIT_PHASES.includes(phase)) return { phase };
  const alias = PHASE_ALIASES[phase];
  if (alias !== undefined) return { phase: alias, raw: phase };
  return { phase: 'error', raw: phase };
}

/**
 * 格式化一条审计行（固定字段顺序）。
 * @param {object} fields
 * @param {{now?: number}} [state]
 * @returns {{line: string, truncated: boolean}}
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
  const num = (value) => (Number.isFinite(value) ? String(Math.round(value)) : '-');
  const parts = {
    phase: token(fields.phase),
    sid: token(fields.sid),
    id: token(fields.id),
    callId: token(fields.callId),
    tool: token(fields.tool),
    stage: token(fields.stage),
    source: token(fields.source),
    outcome: token(fields.outcome),
    category: token(fields.category),
    attempts: Number.isSafeInteger(fields.attempts) ? String(fields.attempts) : '-',
    queueMs: num(fields.queueMs),
    assembleMs: num(fields.assembleMs),
    reviewMs: num(fields.reviewMs),
    toolMs: num(fields.toolMs),
    humanMs: num(fields.humanMs),
    route: token(fields.route),
    model: token(fields.model),
    effort: token(fields.effort),
    inject: fields.inject === 'yes' ? 'yes' : 'no',
    dropped: Number.isSafeInteger(fields.dropped) ? String(fields.dropped) : '-',
    action: token(fields.action),
    ms: num(fields.ms),
    residualId: token(fields.residualId),
    transitionId: token(fields.transitionId),
    eventKind: token(fields.eventKind),
    exitPath: token(fields.exitPath),
    waitedMs: num(fields.waitedMs),
    lateChunksDropped: Number.isSafeInteger(fields.lateChunksDropped) ? String(fields.lateChunksDropped) : '-',
    holdsSlot: fields.holdsSlot === false ? 'false' : fields.holdsSlot === true ? 'true' : '-',
    resumeReason: token(fields.resumeReason),
    truncated: truncated ? 'true' : 'false',
  };
  let line = `[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(now).toISOString()}`;
  for (const name of FIELD_ORDER) {
    if (name === 'reason') continue;
    line += ` ${name}=${parts[name]}`;
  }
  line += ` reason="${escapeField(reason)}"`;
  return { line, truncated };
}

/**
 * 建立审计出口。
 * @param {object} deps
 * @param {() => {enabled?: boolean, includePrompt?: boolean, includeRaw?: boolean, maxLineBytes?: number, redactPatterns?: string[], auditEverySkip?: boolean}} [deps.settings] - 写出时读取。
 * @param {(line: string) => void} [deps.write] - 缺省写 stderr。
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [deps.redact] - 出口敏感内容处理。
 * @param {() => number} [deps.now]
 * @returns {{record: (fields: object) => void, flush: () => Promise<void>, stats: () => object}}
 */
export function createAuditSink({ settings, write = (line) => process.stderr.write(`${line}\n`), redact, now = Date.now } = {}) {
  const readSettings = () => {
    try {
      const value = settings?.() ?? {};
      return {
        enabled: value.enabled !== false,
        includePrompt: value.includePrompt === true,
        includeRaw: value.includeRaw === true,
        maxLineBytes: Number.isSafeInteger(value.maxLineBytes) && value.maxLineBytes >= 0 ? value.maxLineBytes : DEFAULT_MAX_LINE_BYTES,
        redactPatterns: Array.isArray(value.redactPatterns) ? value.redactPatterns : [],
        auditEverySkip: value.auditEverySkip === true,
      };
    } catch {
      return { enabled: true, includePrompt: false, includeRaw: false, maxLineBytes: DEFAULT_MAX_LINE_BYTES, redactPatterns: [], auditEverySkip: false };
    }
  };
  /** @type {Array<{fields: object, ts: number}>} */
  const queue = [];
  const skipBuckets = new Map();
  const counters = { written: 0, dropped: 0, writeFailed: 0, redactFailed: 0, skippedAggregate: 0, overflowMarkers: 0, writing: 0 };
  let draining = false;
  let drainAgain = false;
  const flushWaiters = [];

  const safeWrite = async (line) => {
    try {
      const result = write(line);
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') await result;
      counters.written += 1;
    } catch {
      counters.writeFailed += 1;
    }
  };

  const writeOverflowMarker = async () => {
    counters.overflowMarkers += 1;
    await safeWrite(`[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(now()).toISOString()} phase=error action=audit-queue-overflow dropped=${counters.dropped} truncated=false reason="audit queue overflow"`);
  };

  const redactFields = async (fields, patterns) => {
    if (typeof redact !== 'function' || patterns.length === 0) return fields;
    const textKeys = ['reason', 'tool', 'route', 'model'];
    const entries = textKeys.filter((key) => typeof fields[key] === 'string' && fields[key].length > 0);
    if (entries.length === 0) return fields;
    const out = { ...fields };
    for (const key of entries) {
      try {
        const value = await redact(fields[key], patterns);
        if (typeof value === 'string') out[key] = value;
        else {
          counters.redactFailed += 1;
          out[key] = key === 'reason' ? '[redaction-unavailable]' : '-';
        }
      } catch {
        counters.redactFailed += 1;
        out[key] = key === 'reason' ? '[redaction-unavailable]' : '-';
      }
    }
    return out;
  };

  const writeEvent = async (event, cfg) => {
    let fields = event.fields;
    try {
      fields = await redactFields(fields, cfg.redactPatterns);
    } catch {
      counters.redactFailed += 1;
      fields = { ...fields, reason: '[redaction-unavailable]' };
    }
    let { line } = formatAuditLine(fields, { now: event.ts });
    const max = cfg.maxLineBytes;
    if (max > 0 && Buffer.byteLength(line, 'utf8') > max) {
      // 先去 reason，再压成只留身份与阶段的短行。
      const short = formatAuditLine({ ...fields, reason: '', truncated: true }, { now: event.ts }).line;
      if (Buffer.byteLength(short, 'utf8') <= max) line = short;
      else {
        const compact = `[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(event.ts).toISOString()} id=${token(fields.id)} phase=${token(fields.phase)} truncated=true`;
        line = Buffer.byteLength(compact, 'utf8') <= max ? compact : Buffer.from(compact, 'utf8').subarray(0, max).toString('utf8');
      }
    }
    await safeWrite(line);
  };

  const drain = async () => {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        while (queue.length > 0 || counters.dropped > 0) {
          if (counters.dropped > 0) {
            await writeOverflowMarker();
            counters.dropped = 0;
          }
          const event = queue.shift();
          if (event === undefined) continue;
          const cfg = readSettings();
          if (cfg.enabled === false) continue;
          if (event.fields.phase === 'prompt' && cfg.includePrompt !== true) continue;
          if (event.fields.phase === 'raw' && cfg.includeRaw !== true) continue;
          // ISS-631：正在写出的一行既不在队列里，也不属于“尚未开始写”的排队量。单独计数，停用收尾
          // 到期时才能如实说明这一行可能丢失；写出失败不计入 writing。
          counters.writing += 1;
          try {
            await writeEvent(event, cfg);
          } finally {
            counters.writing = Math.max(0, counters.writing - 1);
          }
        }
      } while (drainAgain || queue.length > 0);
    } catch {
      counters.writeFailed += 1;
    } finally {
      draining = false;
      const waiters = flushWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  };

  /**
   * 把跳过按会话与原因聚合（design §8.2）：`auditEverySkip=true` 或无法聚合时逐条记录。
   */
  const skipLine = (fields, cfg) => {
    const sid = typeof fields.sid === 'string' && fields.sid.length > 0 ? fields.sid : '-';
    const reason = typeof fields.reason === 'string' ? fields.reason : 'skip';
    if (cfg.auditEverySkip || sid === '-') {
      if (!cfg.auditEverySkip) return true; // 没有会话 id 的跳过默认不记（不接管路径不产生审批证据）
      return enqueue({ ...fields, phase: 'screen' });
    }
    const key = `${sid}\u0000${reason}`;
    const bucket = skipBuckets.get(key) ?? { sid, reason, count: 0, firstAt: now() };
    bucket.count += 1;
    skipBuckets.set(key, bucket);
    counters.skippedAggregate += 1;
  };

  /** 入队：有界；溢出丢新行并计数，出口写出固定标记。 */
  const enqueue = (fields) => {
    if (queue.length >= AUDIT_QUEUE_MAX) {
      counters.dropped += 1;
      void drain();
      return false;
    }
    queue.push({ fields, ts: now() });
    void drain();
    return true;
  };

  /**
   * 记录一条审计。同步有界入队，异步写出；永不抛错。
   * `action='skip'` 按 §8.2 聚合；`phase` 归入闭集。
   * @param {object} raw - 任意字段；常用 `phase`、`sid`、`id`、`callId`、`tool`、`stage`、`source`、`outcome`、`category`、`attempts`、`queueMs`、`reviewMs`、`humanMs`、`route`、`model`、`effort`、`action`、`ms`、`reason`。
   */
  function record(raw) {
    try {
      const cfg = readSettings();
      if (cfg.enabled === false) return true;
      const { phase, raw: rawPhase } = normalizePhase(raw?.phase);
      const fields = { ...raw, phase };
      if (rawPhase !== undefined && phase === 'error') fields.reason = `${fields.reason ?? ''} [phase:${rawPhase}]`.trim();
      if (raw?.action === 'skip') return skipLine(fields, cfg) !== false;
      // 该会话的聚合跳过随下一条被接管审批行一起落盘（decide 之前）。
      const sid = typeof fields.sid === 'string' ? fields.sid : undefined;
      let accepted = true;
      if (sid !== undefined) {
        for (const [key, bucket] of skipBuckets) {
          if (!key.startsWith(`${sid}\u0000`)) continue;
          skipBuckets.delete(key);
          const queued = enqueue({ phase: 'screen', sid, action: 'skip', ms: 0, reason: `skipped x${bucket.count}: ${bucket.reason}` });
          if (queued === false) accepted = false;
        }
      }
      const queued = enqueue(fields);
      return accepted && queued !== false;
    } catch {
      counters.writeFailed += 1;
      return false;
    }
  }

  /** 等待出口清空（收尾用）；把剩余聚合跳过先落盘。 */
  const flush = async () => {
    for (const bucket of skipBuckets.values()) {
      enqueue({ phase: 'screen', sid: bucket.sid, action: 'skip', ms: 0, reason: `skipped x${bucket.count}: ${bucket.reason}` });
    }
    skipBuckets.clear();
    await new Promise((resolve) => {
      if (!draining && queue.length === 0 && counters.dropped === 0) {
        resolve();
        return;
      }
      flushWaiters.push(resolve);
      void drain();
    });
  };

  return {
    record,
    flush,
    stats: () => ({ ...counters, queued: queue.length, skipBuckets: skipBuckets.size }),
    /** 把剩余聚合跳过落盘（不等待写出）。 */
    emitSkips() {
      for (const bucket of skipBuckets.values()) {
        enqueue({ phase: 'screen', sid: bucket.sid, action: 'skip', ms: 0, reason: `skipped x${bucket.count}: ${bucket.reason}` });
      }
      skipBuckets.clear();
    },
  };
}
