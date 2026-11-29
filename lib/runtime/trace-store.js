/**
 * 审查记录存储（design §8.4、§8.5、§8.6；需求 §7）。
 *
 * 事实源是插件自有 JSONL：`<dir>/<sessionId>.jsonl`（生产由装配方注入 `$DSH_HOME/approve-for-me/reviews`），
 * 一行一个 JSON 对象，按 `reviewId+kind` 去重；每次审批写 `kind='review'`（结论与摘要，可能没有最终结果）
 * 与 `kind='settle'`（唯一最终结果与结算来源）两类行。不写宿主会话事件。
 *
 * - 写入：先入内存队列，再按会话串行异步追加。写失败时保留内存副本并标 `persisted=false`／`writeError`，
 *   界面显示未持久化；停止时尽力完成已有写入（有界等待）并回报可能丢失的未持久化数量。写失败不回滚审批。
 * - 读取：列表读取最近 `maxRecords` 条（`0`＝不读历史），详情按审批 id 读取；单字段详情长度受 `maxBytes`
 *   （`0` 不裁剪）约束——只在读取详情时裁剪，不截断写入、不改变磁盘内容。
 * - 磁盘保留：`diskKeepSessions` 与 `diskMaxBytes` 两个独立维度；`0` 表示关闭该维度的自动清扫，不是删到零。
 *   只删除已结束、最久未写入的会话文件；活跃写入、最近重新开始写入、新记录与仍存活会话受保护；
 *   允许短暂超量，写入结束后继续清扫并收敛。
 * - 采集档：`capture=off` 只保留基础结果；`summary` 保存结果、理由、来源与调查摘要；`full` 才写提示／输入／
 *   推理／原始回复（实际取得的部分）。减少采集不删除已存在记录。
 * - 损坏行：解析失败的行跳过并标「部分可读」，不覆盖原文件，不用其他会话补缺。
 * - 旧版本记录：无 `schemaVersion` 的旧行能解析的已知字段照常显示（按固定映射到新字段名），未知字段忽略并
 *   标 `legacy`；退役字段不显示、不写。
 * - 多实例共享同一记录目录不受支持：启动时检测到其他存活写者只报告风险，不接管他人文件。
 *
 * 文件系统子集与时钟可注入；本模块不接触宿主。
 * @module dsh-approve-for-me/runtime/trace-store
 */
import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { SCHEMA_VERSION } from '../core/constants.js';

/** 采集档闭集。 */
export const CAPTURES = Object.freeze(['off', 'summary', 'full']);

/** 全文字段：仅 `capture=full` 且实际取得时写。 */
const FULL_FIELDS = Object.freeze(['prompt', 'input', 'reasoning', 'output']);

/** 读取时按 `maxBytes` 裁剪的字符串字段（§8.5：只影响显示）。 */
const CLIPPED_FIELDS = Object.freeze(['requestReason', 'toolArgsSummary', 'rationale', 'usedSummary', 'writeError', ...FULL_FIELDS]);

/** 旧字段名 → 新字段名（§8.4；旧记录只读兼容，不回写）。 */
const LEGACY_FIELD_MAP = Object.freeze({
  decision: 'modelOutcome',
  outcome: 'finalOutcome',
  source: 'decisionSource',
  model: 'actualModel',
  auth: 'authorization',
  subject: 'toolArgsSummary',
  escalation: 'escalation',
  reason: 'rationale',
  layer: 'routeLayer',
  tokens: 'usage',
});

/** 新记录允许落盘的字段白名单（§8.4 表）。退役字段不在其中，不会再写。 */
export const RECORD_FIELDS = Object.freeze([
  'reviewId', 'kind', 'approvalId', 'sessionId', 'callId', 'toolName', 'origin', 'delegationDepth', 'preset',
  'requestedMode', 'cwd', 'cwdKnown', 'requestReason', 'toolArgsSummary',
  'startedAt', 'endedAt', 'queueMs', 'assembleMs', 'reviewMs', 'toolMs', 'humanWaitMs', 'stage', 'attempts',
  'finalOutcome', 'decisionSource', 'failureCategory', 'failureStage',
  'modelOutcome', 'risk', 'authorization', 'rationale', 'riskSource', 'authorizationSource', 'rationaleSource',
  'requestedProvider', 'requestedModel', 'actualProvider', 'actualModel', 'effort', 'routeLayer', 'fallbackReason',
  'contextSources', 'contextOmissions', 'usedSummary', 'pendingInputs', 'investigation', 'stages',
  'estimatedInput', 'usage', 'finishReason', 'truncated', 'providerWaitMs',
  'capture', 'prompt', 'input', 'reasoning', 'output',
  'escalation',
  // 存储字段（design §8.4）：`persisted` 在落盘成功后为 true；失败行只在内存中带 false/writeError。
  'persisted',
]);

/** 列表投影字段（§8.6）。 */
export const LIST_FIELDS = Object.freeze([
  'approvalId', 'sessionId', 'toolName', 'origin', 'escalation', 'startedAt', 'endedAt', 'queueMs', 'assembleMs', 'reviewMs', 'toolMs', 'humanWaitMs',
  'finalOutcome', 'decisionSource', 'modelOutcome', 'actualModel', 'effort', 'risk', 'riskSource', 'authorization', 'authorizationSource', 'failureCategory',
]);

/** 活跃写入保护：最后一次写入后这段时间内的文件不清扫（「最近重新开始写入」）。 */
const ACTIVE_GRACE_MS = 5 * 60 * 1000;
/** 新文件保护：创建后这段时间内不清扫（「新记录」）。 */
const NEW_FILE_GRACE_MS = 10 * 60 * 1000;

/**
 * 归一化会话 id 为安全单段文件名；越出记录根的形态返回 `undefined`。
 * @param {unknown} sessionId
 * @returns {string|undefined}
 */
export function keyOf(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  const text = sessionId.trim();
  if (text.length === 0) return undefined;
  const prefix = 'session-';
  const key = text.startsWith(prefix) && text.length > prefix.length ? text.slice(prefix.length) : text;
  const unsafe = key === '.' || key === '..' || key.includes('/') || key.includes('\\') || key.includes(':') || /[\u0000-\u001f]/u.test(key);
  return unsafe ? undefined : key;
}

/**
 * 行主键：`<key>:<callId|->:<kind>:<approvalId>`。
 */
export function reviewIdOf(sessionKey, callId, kind, approvalId) {
  const call = typeof callId === 'string' && callId.length > 0 ? callId : '-';
  return `${sessionKey}:${call}:${kind}:${String(approvalId)}`;
}

/** 按字节上限截断文本（退到完整 UTF-8 边界）；`maxBytes<=0` 不裁剪。 */
export function clipText(text, maxBytes) {
  if (typeof text !== 'string') return text;
  if (!(maxBytes > 0)) return text;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // 省略号占 3 字节：预算包含省略号，保证结果总字节不超上限。
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

/** 默认文件系统（node:fs/promises 子集）。 */
const defaultFs = { mkdir, appendFile, readFile, readdir, stat, unlink, writeFile };

/**
 * 建立记录存储。
 * @param {object} [options]
 * @param {string} [options.dir]
 * @param {object} [options.fs]
 * @param {'off'|'summary'|'full'} [options.capture]
 * @param {number} [options.maxRecords]
 * @param {number} [options.maxBytes]
 * @param {number} [options.diskKeepSessions]
 * @param {number} [options.diskMaxBytes]
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [options.redact]
 * @param {() => number} [options.now]
 * @param {(sessionId: string) => boolean} [options.isSessionLive]
 * @param {(event: object) => void} [options.onDegrade]
 * @param {(pid: number) => boolean} [options.isPidAlive]
 * @returns {object} 存储句柄。
 */
export function createTraceStore({
  dir,
  fs = defaultFs,
  capture = 'summary',
  maxRecords = 200,
  maxBytes = 8192,
  diskKeepSessions = 0,
  diskMaxBytes = 0,
  redact,
  now = Date.now,
  isSessionLive,
  onDegrade,
  isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
} = {}) {
  let captureTier = CAPTURES.includes(capture) ? capture : 'summary';
  let windowSize = Number.isSafeInteger(maxRecords) && maxRecords >= 0 ? maxRecords : 200;
  let detailMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : 8192;
  let keepSessions = Number.isSafeInteger(diskKeepSessions) && diskKeepSessions >= 0 ? diskKeepSessions : 0;
  let maxDiskBytes = Number.isSafeInteger(diskMaxBytes) && diskMaxBytes >= 0 ? diskMaxBytes : 0;
  /** @type {Map<string, {rows: object[], seen: Set<string>, unpersisted: Set<string>, degraded: string|undefined, loaded: boolean, chain: Promise<void>, lastWriteAt: number, writing: boolean, torn: boolean}>} */
  const sessions = new Map();
  const counters = { written: 0, writeFailed: 0, duplicate: 0, corruptLines: 0, swept: 0, sweepErrors: 0 };
  let lastSweepReport;
  let initialized = null;
  let multiWriter = false;
  const writerFile = () => `${dir}/.writer.json`;

  const degrade = (event) => {
    try {
      onDegrade?.(event);
    } catch {
      // 降级回调失败不影响存储。
    }
  };

  const sessionOf = (key, create = true) => {
    let entry = sessions.get(key);
    if (entry === undefined && create) {
      entry = { rows: [], seen: new Set(), unpersisted: new Set(), degraded: undefined, loaded: false, chain: Promise.resolve(), lastWriteAt: 0, writing: false, torn: false };
      sessions.set(key, entry);
    }
    return entry;
  };

  /** 解析一行；返回 `{row}` 或 `{corrupt: true}`。 */
  const parseLine = (text) => {
    if (text.trim().length === 0) return { empty: true };
    try {
      const row = JSON.parse(text);
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return { corrupt: true };
      return { row };
    } catch {
      return { corrupt: true };
    }
  };

  /** 旧行映射：无 `schemaVersion` 的行按固定表映射已知字段；其余字段原样保留供详情忽略。 */
  const normalizeRow = (row) => {
    if (row.schemaVersion !== undefined) return row;
    const out = { ...row, legacy: true };
    for (const [oldName, newName] of Object.entries(LEGACY_FIELD_MAP)) {
      if (row[oldName] !== undefined && row[newName] === undefined) out[newName] = row[oldName];
    }
    if (typeof row.approvalId !== 'string' || row.approvalId.length === 0) out.approvalId = typeof row.reviewId === 'string' ? row.reviewId : out.approvalId;
    return out;
  };

  /** 从磁盘重放某会话文件到窗口。 */
  const loadSession = async (key) => {
    const entry = sessionOf(key);
    if (entry.loaded) return entry;
    const path = `${dir}/${key}.jsonl`;
    let text;
    try {
      text = await fs.readFile(path, 'utf8');
    } catch (error) {
      entry.loaded = true;
      if (error?.code !== 'ENOENT') {
        entry.degraded = 'read-failed';
        degrade({ degraded: 'read-failed', sessionId: key, reason: String(error?.message ?? error) });
      }
      return entry;
    }
    if (text.length > 0 && !text.endsWith('\n')) entry.torn = true;
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const parsed = parseLine(lines[index]);
      if (parsed.empty) continue;
      if (parsed.corrupt) {
        entry.degraded = 'corrupt-lines';
        counters.corruptLines += 1;
        degrade({ degraded: 'corrupt-lines', sessionId: key, reason: `line ${index + 1}` });
        continue;
      }
      const row = normalizeRow(parsed.row);
      const rid = typeof row.reviewId === 'string' ? row.reviewId : reviewIdOf(key, row.callId, row.kind ?? 'legacy', row.approvalId);
      entry.seen.add(rid);
      entry.rows.push(row);
    }
    entry.loaded = true;
    if (entry.torn) {
      entry.degraded = entry.degraded ?? 'torn-line';
      degrade({ degraded: 'torn-line', sessionId: key });
    }
    return entry;
  };

  /** 出口处理：对白名单内的字符串字段按消费时点规则处理（`redact(text)` 由装配方绑定当前规则）；失败字段换固定占位。 */
  const redactEntry = async (row) => {
    if (typeof redact !== 'function') return row;
    const out = { ...row };
    for (const field of ['requestReason', 'toolArgsSummary', 'rationale', 'usedSummary', ...FULL_FIELDS]) {
      if (typeof out[field] !== 'string' || out[field].length === 0) continue;
      try {
        const value = await redact(out[field]);
        if (typeof value === 'string') out[field] = value;
        else out[field] = '[redaction-unavailable]';
      } catch {
        out[field] = '[redaction-unavailable]';
      }
    }
    return out;
  };

  /** 按采集档与白名单投影落盘行。 */
  const projectRow = (row) => {
    // 采集档按请求进入时的快照走（design §8.4/§9.2）：运行时在行上带 `capture` 时以它为准；
    // 写入方未带才使用存储当前档。缺省值不改变其他字段。
    const tier = CAPTURES.includes(row.capture) ? row.capture : captureTier;
    const out = {};
    for (const field of RECORD_FIELDS) {
      if (row[field] === undefined) continue;
      if (FULL_FIELDS.includes(field) && (tier !== 'full' || row[field] === '')) continue;
      out[field] = row[field];
    }
    out.schemaVersion = SCHEMA_VERSION;
    out.capture = tier;
    // 落盘行表示「已持久化」；写失败只在内存副本上改为 false 并补 writeError，
    // 不把未持久化内容当作已写成功。
    out.persisted = true;
    if (tier === 'off') {
      // off 只保留基础结果：去掉理由、上下文、调查与用量等摘要项。
      for (const field of ['rationale', 'usedSummary', 'contextSources', 'contextOmissions', 'pendingInputs', 'investigation', 'stages', 'estimatedInput', 'usage', 'finishReason', 'providerWaitMs', 'toolArgsSummary', 'requestReason']) delete out[field];
    }
    return out;
  };

  /** 追加一行到会话文件（串行队列内执行）。写失败：保留内存副本并标未持久化。 */
  const appendRow = async (key, entry, row) => {
    entry.writing = true;
    const path = `${dir}/${key}.jsonl`;
    try {
      // 全新 home 的首条记录可能早于异步 init；追加前自行保证目录存在，避免首条 ENOENT 丢行。
      await fs.mkdir(dir, { recursive: true });
      if (entry.torn) {
        // 末行撕裂：追加前先补换行分隔，残迹留在原处不覆盖。
        await fs.appendFile(path, '\n');
        entry.torn = false;
      }
      await fs.appendFile(path, `${JSON.stringify(row)}\n`, 'utf8');
      entry.lastWriteAt = now();
      counters.written += 1;
      return true;
    } catch (error) {
      counters.writeFailed += 1;
      return String(error?.message ?? error);
    } finally {
      entry.writing = false;
    }
  };

  /**
   * 清扫（design §8.5）。两个维度为 0 时都不清扫；只删已结束、最久未写入的文件。
   */
  async function sweep() {
    if (keepSessions === 0 && maxDiskBytes === 0) {
      lastSweepReport = { ran: false, reason: 'disabled', deleted: [], bytes: 0, files: 0 };
      return lastSweepReport;
    }
    const report = { ran: true, deleted: [], bytes: 0, files: 0, protected: 0, overshoot: false, at: now() };
    try {
      await fs.mkdir(dir, { recursive: true });
      const names = await fs.readdir(dir);
      const at = now();
      const files = [];
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const path = `${dir}/${name}`;
        const info = await fs.stat(path);
        const key = name.slice(0, -'.jsonl'.length);
        const entry = sessions.get(key);
        const age = at - info.mtimeMs;
        const live = isSessionLive?.(key) === true || isSessionLive?.(`session-${key}`) === true;
        const protectedFile = live || entry?.writing === true || (entry !== undefined && at - entry.lastWriteAt < ACTIVE_GRACE_MS) || age < NEW_FILE_GRACE_MS;
        if (protectedFile) report.protected += 1;
        files.push({ path, key, size: info.size, mtimeMs: info.mtimeMs, protected: protectedFile });
        report.bytes += info.size;
        report.files += 1;
      }
      const candidates = files.filter((file) => !file.protected).sort((a, b) => a.mtimeMs - b.mtimeMs);
      const endedCount = candidates.length;
      let overshoot = false;
      if (keepSessions > 0 && endedCount > keepSessions) overshoot = true;
      if (maxDiskBytes > 0 && report.bytes > maxDiskBytes) overshoot = true;
      report.overshoot = overshoot;
      for (const file of candidates) {
        const overCount = keepSessions > 0 && candidates.filter((item) => !item.deleted).length > keepSessions;
        const overBytes = maxDiskBytes > 0 && report.bytes > maxDiskBytes;
        if (!overCount && !overBytes) break;
        await fs.unlink(file.path);
        file.deleted = true;
        report.deleted.push(file.key);
        report.bytes -= file.size;
        report.files -= 1;
        counters.swept += 1;
        sessions.delete(file.key);
      }
    } catch (error) {
      counters.sweepErrors += 1;
      report.error = String(error?.message ?? error);
    }
    lastSweepReport = report;
    return report;
  }

  let sweepTimer = null;
  /** 写入后延迟清扫（合并连续写入）；不等待。 */
  const scheduleSweep = () => {
    if (sweepTimer !== null) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      void sweep();
    }, 2000);
    sweepTimer.unref?.();
  };

  const mergePair = (review, settle) => {
  /** 合并两类行为一条视图行：结算侧字段优先，审查侧字段补缺。 */
    const base = { ...(review ?? {}), ...(settle ?? {}) };
    if (review !== undefined && settle !== undefined) {
      if (Number.isFinite(review.startedAt) && Number.isFinite(settle.startedAt)) base.startedAt = Math.min(review.startedAt, settle.startedAt);
      base.endedAt = settle.endedAt ?? review.endedAt;
    }
    base.persisted = !(review?.persisted === false || settle?.persisted === false);
    base.unpersisted = base.persisted !== true;
    return base;
  };

  /** 读取窗口内的审批配对（按 approvalId）。 */
  const pairsOf = (entry) => {
    const pairs = new Map();
    for (const row of entry.rows) {
      const approvalId = typeof row.approvalId === 'string' && row.approvalId.length > 0 ? row.approvalId : row.reviewId;
      const pair = pairs.get(approvalId) ?? { approvalId };
      if (row.kind === 'settle') pair.settle = row;
      else if (row.kind === 'review') pair.review = row;
      else pair.legacy = row;
      pairs.set(approvalId, pair);
    }
    return pairs;
  };

  const listViewRow = (pair) => {
    const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
    const row = {};
    for (const field of LIST_FIELDS) row[field] = merged[field] ?? null;
    row.approvalId = pair.approvalId;
    row.unpersisted = merged.persisted === false;
    if (pair.legacy !== undefined) row.legacy = true;
    return row;
  };

  const detailView = (pair, maxFieldBytes) => {
    const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
    const row = listViewRow(pair);
    const detailFields = [
      'stage', 'stages', 'attempts', 'investigation', 'contextSources', 'contextOmissions', 'pendingInputs', 'usedSummary',
      'requestedProvider', 'requestedModel', 'actualProvider', 'routeLayer', 'fallbackReason',
      'estimatedInput', 'usage', 'finishReason', 'truncated', 'providerWaitMs', 'capture', 'persisted', 'writeError', 'recordedAt', 'schemaVersion', 'rationale', 'rationaleSource',
      'preset', 'delegationDepth', 'cwd', 'cwdKnown', 'requestReason', 'toolArgsSummary', 'callId', 'reviewId', 'failureStage', 'decisionSource',
    ];
    for (const field of detailFields) {
      if (merged[field] === undefined) continue;
      const value = merged[field];
      row[field] = typeof value === 'string' && CLIPPED_FIELDS.includes(field) ? clipText(value, maxFieldBytes) : value;
    }
    if (merged.capture === 'full' || captureTier === 'full') {
      for (const field of FULL_FIELDS) if (typeof merged[field] === 'string' && merged[field].length > 0) row[field] = clipText(merged[field], maxFieldBytes);
    }
    if (pair.legacy !== undefined) row.legacy = true;
    return row;
  };

  return {
    /**
     * 初始化：建目录、检测多写者。可重复调用。
     * @returns {Promise<{ok: boolean, multiWriter: boolean, reason?: string}>}
     */
    async init() {
      if (initialized !== null) return initialized;
      initialized = (async () => {
        try {
          await fs.mkdir(dir, { recursive: true });
        } catch (error) {
          degrade({ degraded: 'dir-unavailable', reason: String(error?.message ?? error) });
          return { ok: false, multiWriter: false, reason: String(error?.message ?? error) };
        }
        multiWriter = false;
        try {
          const text = await fs.readFile(writerFile(), 'utf8');
          const parsed = JSON.parse(text);
          if (Number.isSafeInteger(parsed?.pid) && parsed.pid !== process.pid && isPidAlive(parsed.pid)) {
            multiWriter = true;
            degrade({ degraded: 'multi-writer', reason: `pid ${parsed.pid}` });
          }
        } catch {
          // 没有写者标记或标记不可读：按单写者处理。
        }
        try {
          await fs.writeFile(writerFile(), JSON.stringify({ pid: process.pid, startedAt: now() }));
        } catch {
          // 标记写不进去只影响多写者检测。
        }
        return { ok: true, multiWriter };
      })();
      return initialized;
    },
    /**
     * 记录一行。永不 reject；返回是否已受理（重复返回 `false`）。
     * @param {object} entry - 至少含 `sessionId`、`approvalId`、`kind`；可选 `callId`。
     */
    record(entry) {
      const key = keyOf(entry?.sessionId);
      if (key === undefined || typeof entry?.approvalId !== 'string' || (entry.kind !== 'review' && entry.kind !== 'settle')) return Promise.resolve(false);
      const session = sessionOf(key);
      const reviewId = reviewIdOf(key, entry.callId, entry.kind, entry.approvalId);
      if (session.seen.has(reviewId)) {
        counters.duplicate += 1;
        return Promise.resolve(false);
      }
      session.seen.add(reviewId);
      const recordedAt = now();
      const row = { ...projectRow(entry), reviewId, sessionId: entry.sessionId, approvalId: entry.approvalId, recordedAt };
      // 内存先登记为未持久化；写成功后改为已持久化。
      const memoryRow = { ...row, persisted: false };
      session.rows.push(memoryRow);
      session.unpersisted.add(reviewId);
      const run = async () => {
        try {
          const redacted = await redactEntry(row);
          const failure = await appendRow(key, session, redacted);
          if (failure === true) {
            memoryRow.persisted = true;
            session.unpersisted.delete(reviewId);
            scheduleSweep();
            return true;
          }
          memoryRow.persisted = false;
          memoryRow.writeError = failure;
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: failure });
        } catch (error) {
          counters.writeFailed += 1;
          memoryRow.persisted = false;
          memoryRow.writeError = String(error?.message ?? error);
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: memoryRow.writeError });
        }
        return false;
      };
      const chained = session.chain.then(run, run);
      session.chain = chained.then(() => undefined, () => undefined);
      return chained;
    },
    /** 重配（设置保存后生效）。 */
    reconfigure(next = {}) {
      if (CAPTURES.includes(next.capture)) captureTier = next.capture;
      if (Number.isSafeInteger(next.maxRecords) && next.maxRecords >= 0) windowSize = next.maxRecords;
      if (Number.isSafeInteger(next.maxBytes) && next.maxBytes >= 0) detailMaxBytes = next.maxBytes;
      if (Number.isSafeInteger(next.diskKeepSessions) && next.diskKeepSessions >= 0) keepSessions = next.diskKeepSessions;
      if (Number.isSafeInteger(next.diskMaxBytes) && next.diskMaxBytes >= 0) maxDiskBytes = next.diskMaxBytes;
      if (typeof next.redact === 'function') redact = next.redact;
      if (keepSessions > 0 || maxDiskBytes > 0) scheduleSweep();
    },
    /** 列表（§8.6）：最近 `maxRecords` 个审批；读取失败不显示为空。 */
    async list(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-session-id' };
      const entry = await loadSession(key);
      const pairs = pairsOf(entry);
      const rows = windowSize > 0 ? [...pairs.values()].slice(-windowSize).map(listViewRow) : [];
      // 首次读取失败不能显示为空列表（design §8.6）：读取失败与部分可读分开。
      const readFailed = entry.degraded === 'read-failed';
      return {
        status: readFailed ? 'failed' : entry.degraded === undefined ? 'ok' : 'partial',
        records: rows,
        hasUnpersisted: entry.unpersisted.size > 0 || entry.rows.some((row) => row.persisted === false),
        ...(entry.degraded === undefined ? {} : { reason: entry.degraded, degraded: entry.degraded }),
      };
    },
    /** 详情（§8.6）：窗口内没有时重读完整文件核对，区分 `not-found` 与 `failed`／`partial`。 */
    async detail(sessionId, approvalId) {
      const key = keyOf(sessionId);
      if (key === undefined || typeof approvalId !== 'string' || approvalId.length === 0) return { status: 'failed', record: null, reason: 'invalid-arguments' };
      const entry = await loadSession(key);
      let pair = pairsOf(entry).get(approvalId);
      if (pair === undefined) {
        // 目标不在窗口内：完整重读文件核对（不改窗口）。
        try {
          const text = await fs.readFile(`${dir}/${key}.jsonl`, 'utf8');
          const rows = text.split('\n').map(parseLine).filter((parsed) => parsed.row !== undefined).map((parsed) => normalizeRow(parsed.row));
          const found = rows.filter((row) => (typeof row.approvalId === 'string' && row.approvalId.length > 0 ? row.approvalId : row.reviewId) === approvalId);
          if (found.length > 0) {
            pair = { approvalId };
            for (const row of found) {
              if (row.kind === 'settle') pair.settle = row;
              else if (row.kind === 'review') pair.review = row;
              else pair.legacy = row;
            }
          }
        } catch (error) {
          if (error?.code === 'ENOENT') return { status: 'not-found', record: null };
          return { status: 'failed', record: null, reason: `read-failed: ${String(error?.message ?? error)}` };
        }
      }
      if (pair === undefined) {
        if (entry.degraded === 'read-failed') return { status: 'failed', record: null, reason: entry.degraded };
        return entry.degraded === undefined ? { status: 'not-found', record: null } : { status: 'partial', record: null, reason: entry.degraded };
      }
      return {
        status: entry.degraded === 'read-failed' ? 'failed' : entry.degraded === undefined ? 'ok' : 'partial',
        record: detailView(pair, detailMaxBytes),
        ...(entry.degraded === undefined ? {} : { reason: entry.degraded }),
      };
    },
    /** 该会话是否有未持久化行。 */
    hasUnpersisted(sessionId) {
      const key = keyOf(sessionId);
      return key !== undefined && (sessionOf(key, false)?.unpersisted.size ?? 0) > 0;
    },
    /** 磁盘占用。 */
    async usage() {
      try {
        const names = await fs.readdir(dir);
        let bytes = 0;
        let files = 0;
        for (const name of names) {
          if (!name.endsWith('.jsonl')) continue;
          const info = await fs.stat(`${dir}/${name}`);
          bytes += info.size;
          files += 1;
        }
        return { bytes, files };
      } catch (error) {
        return { bytes: 0, files: 0, error: String(error?.message ?? error) };
      }
    },
    sweep,
    lastSweep: () => lastSweepReport,
    /** 收尾：有界等待写入落定，回报未持久化数量。 */
    async flush({ waitMs = 2000 } = {}) {
      if (sweepTimer !== null) {
        clearTimeout(sweepTimer);
        sweepTimer = null;
      }
      const pending = [...sessions.values()].map((entry) => entry.chain);
      let timer;
      const bounded = new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
      });
      try {
        await Promise.race([Promise.allSettled(pending), bounded]);
      } finally {
        clearTimeout(timer);
      }
      let unpersisted = 0;
      let sessionsAffected = 0;
      for (const entry of sessions.values()) {
        if (entry.unpersisted.size > 0) {
          unpersisted += entry.unpersisted.size;
          sessionsAffected += 1;
        }
      }
      await sweep();
      return { ok: unpersisted === 0, unpersisted, sessions: sessionsAffected };
    },
    stats: () => ({ ...counters, sessions: sessions.size, capture: captureTier, windowSize, keepSessions, maxDiskBytes, multiWriter }),
    get capture() {
      return captureTier;
    },
  };
}
