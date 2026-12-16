/**
 * dsh-approve-for-me — 私有审计文件出口（design §8.1/§8.2/§8.5）。
 *
 * 审计行由 `lib/runtime/audit.js` 归一成单行后交给本模块；本模块只负责异步、有界地追加到
 * `<DSH_HOME>/approve-for-me/audit.log`，按字节大小轮转。队列和保留文件都有上限，
 * 写失败记入摘要并告警，不抛给审批或审计队列。停用时的 `flush()` 等待同样有界（ISS-621）：
 * 磁盘停顿时到期返回尚未写出的行数，不让插件退出卡在审计落盘上。
 *
 * 文件写入走进程级按文件写队列（`trace-store.js` 的 `runWithFileWriteQueue`，队列挂在 globalThis 的
 * `approve-for-me.file-write-queues` 键上）：追加、轮转与更旧文件的删除都是同一队列里的操作（`append`／`rotate`／
 * `delete`），与登记表交付的残留审计行串行——轮转前的追加先写完，轮转后的追加写到新文件。残留行同样计入
 * 单文件上限：每次追加前按文件实况同步当前大小，不依赖本模块自己的计数。
 *
 * 轮转策略：单文件超过 `maxBytes` 时，`audit.log` → `audit.log.1` → … → `audit.log.<keep>`，
 * 超出 `keep` 的最旧文件删除；总大小上限为 `(keep + 1) * maxBytes`。单行超过 `maxBytes`
 * 时按字节截断（审计行本身已有 4096 字节上限）。上限是软限制：轮转或删除确认失败时，后续审计行照常追加到
 * 当前（已超限的）文件并稍后重试轮转，不丢行；失败摘要（`outlet: 'audit-file'`，没有 `eventId`/`residualId`）
 * 经 `deliverySnapshot()` 进入 `getState.delivery.failures` 与停用报告。追加失败但不能确认未写入时记为
 * `uncertain`。普通行发生写失败后，即便队列已排空，`flush()` 也返回 `ok: false`。
 *
 * 文件系统子集、计时器与队列运行器可注入；本模块不接触宿主。
 *
 * @module dsh-approve-for-me/runtime/audit-file
 */
import { appendFile, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runWithFileWriteQueue } from './trace-store.js';

/** 单文件默认上限：2 MiB。 */
export const AUDIT_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** 默认保留的轮转文件数（不含当前文件）。 */
export const AUDIT_FILE_KEEP = 2;

/** 文件写队列默认上限；溢出丢弃新行并计数。 */
export const AUDIT_FILE_QUEUE_MAX = 512;

/** 停用时等待队列落盘的默认上限；到期时未写出的行随停用报告交出（ISS-621）。 */
export const AUDIT_FILE_FLUSH_WAIT_MS = 1000;

/** 一轮轮转至多尝试三次（首次加两次重试）；三次都确认失败后按写出行数冷却，再开新一轮（design §8.2「重试轮转」）。 */
export const AUDIT_FILE_ROTATE_MAX_ATTEMPTS = 3;

/** 轮转失败后的冷却行数：期间只追加不尝试轮转，避免每行都触发一轮注定失败的文件操作。 */
export const AUDIT_FILE_ROTATE_RETRY_LINES = 32;

/** 失败摘要上限；超出只累计溢出计数（design §8.5「失败摘要固定上限（带溢出计数）」）。 */
export const AUDIT_FILE_FAILURES_MAX = 16;

/** 默认文件系统（node:fs/promises 子集）。 */
const defaultFs = { appendFile, mkdir, open, rename, stat, unlink };

const isEnoent = (error) => error?.code === 'ENOENT';
const errorText = (error) => String(error?.message ?? error);

/**
 * 建立私有审计文件出口。
 * @param {object} options
 * @param {string} options.file - 审计文件路径。
 * @param {number} [options.maxBytes] - 单文件字节上限。
 * @param {number} [options.keep] - 保留的轮转文件数。
 * @param {number} [options.queueMax] - 队列上限。
 * @param {number} [options.flushWaitMs] - `flush()` 等待落盘的默认上限。
 * @param {object} [options.fs] - 文件系统子集注入（`appendFile`／`mkdir`／`rename`／`stat`／`unlink`）。
 * @param {Function} [options.setTimeout] - 计时器注入（测试用）。
 * @param {Function} [options.clearTimeout]
 * @param {number} [options.rotateMaxAttempts] - 一轮轮转的最多尝试次数。
 * @param {number} [options.rotateRetryLines] - 一轮失败后的冷却行数。
 * @param {(path: string, task: () => any, operation: string) => Promise<any>} [options.queueRunner] - 按文件写队列（默认 `runWithFileWriteQueue`）。
 * @param {(issue: {event: string, error?: string, file?: string}) => void} [options.onIssue] - 失败回调。
 * @returns {{write: Function, flush: (options?: {waitMs?: number}) => Promise<{ok: boolean, queued: number, writing: number}>, stats: () => object, deliverySnapshot: () => {failures: object[], failureOverflowed: number}, file: string}}
 */
export function createAuditFile({
  file,
  maxBytes = AUDIT_FILE_MAX_BYTES,
  keep = AUDIT_FILE_KEEP,
  failureState = { failures: [], failureOverflowed: 0 },
  queueMax = AUDIT_FILE_QUEUE_MAX,
  flushWaitMs = AUDIT_FILE_FLUSH_WAIT_MS,
  fs = defaultFs,
  appendOrdinary = (path, line, io) => io.appendFile(path, `${line}\n`, 'utf8'),
  setTimeout: scheduleTimer = globalThis.setTimeout,
  clearTimeout: cancelTimer = globalThis.clearTimeout,
  rotateMaxAttempts = AUDIT_FILE_ROTATE_MAX_ATTEMPTS,
  rotateRetryLines = AUDIT_FILE_ROTATE_RETRY_LINES,
  queueRunner = runWithFileWriteQueue,
  onIssue,
} = {}) {
  const path = typeof file === 'string' && file.length > 0 ? file : undefined;
  const max = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : AUDIT_FILE_MAX_BYTES;
  const retain = Number.isSafeInteger(keep) && keep >= 0 ? keep : AUDIT_FILE_KEEP;
  const queueLimit = Number.isSafeInteger(queueMax) && queueMax > 0 ? queueMax : AUDIT_FILE_QUEUE_MAX;
  const waitLimit = Number.isSafeInteger(flushWaitMs) && flushWaitMs >= 0 ? flushWaitMs : AUDIT_FILE_FLUSH_WAIT_MS;
  const maxAttempts = Number.isSafeInteger(rotateMaxAttempts) && rotateMaxAttempts > 0 ? rotateMaxAttempts : AUDIT_FILE_ROTATE_MAX_ATTEMPTS;
  const retryLines = Number.isSafeInteger(rotateRetryLines) && rotateRetryLines >= 0 ? rotateRetryLines : AUDIT_FILE_ROTATE_RETRY_LINES;
  const queue = [];
  const waiters = [];
  const counters = { written: 0, dropped: 0, failed: 0, rotated: 0, rotationFailed: 0, writing: 0 };
  /** 轮转/删除失败摘要；同一 `(path, operation)` 只保留一条，重试更新 `attempts` 与 `lastError`，操作成功后撤销。 */
  const { failures } = failureState;
  let draining = false;
  let currentBytes = 0;
  let initialized = false;
  let issueReported = 0;
  let rotateAttempts = 0;
  let rotateCooldown = 0;

  const report = (issue) => {
    if (issueReported >= 8) return;
    issueReported += 1;
    try {
      onIssue?.(issue);
    } catch {
      // 回调失败不影响审计文件。
    }
  };

  const lineBytes = (line) => Buffer.byteLength(line, 'utf8');

  /** 把一行裁剪为单行且不超过文件上限。 */
  const normalizeLine = (line) => {
    const text = String(line).replace(/[\r\n]+/gu, ' ').trimEnd();
    const bytes = Buffer.from(text, 'utf8');
    const contentLimit = Math.max(0, max - 1);
    if (bytes.byteLength <= contentLimit) return text;
    return bytes.subarray(0, contentLimit).toString('utf8');
  };

  const ensureInit = async () => {
    if (initialized) return;
    await fs.mkdir(dirname(path), { recursive: true });
    initialized = true;
  };

  /**
   * 按文件实况同步当前大小：登记表交付的残留审计行经同一队列写入本文件，它们同样计入单文件上限（design §8.2）。
   * 文件不存在按 0；其他读取失败保留上一次的大小，下一次追加再核对。
   */
  const syncSize = async () => {
    try {
      const info = await fs.stat(path);
      currentBytes = Number.isSafeInteger(info.size) ? info.size : currentBytes;
    } catch (error) {
      if (isEnoent(error)) currentBytes = 0;
    }
  };

  const failureOf = (operation) => failures.find((item) => item.path === path && item.operation === operation);
  const recordFailure = (operation, error) => {
    let entry = failureOf(operation);
    if (entry === undefined) {
      if (failures.length >= AUDIT_FILE_FAILURES_MAX) {
        failureState.failureOverflowed += 1;
        failures.shift();
      }
      entry = { eventId: '', residualId: '', outlet: 'audit-file', path, operation, state: 'failed', attempts: 0, lastError: '' };
      failures.push(entry);
    }
    if (operation === 'append') {
      if (entry.attempts > 0) failureState.failureOverflowed += 1;
      entry.state = error?.bytesWritten === 0 || error?.syscall === 'open' || error?.syscall === 'mkdir' ? 'failed' : 'uncertain';
      entry.attempts = 0;
    }
    entry.attempts += 1;
    entry.lastError = errorText(error);
  };
  const clearFailure = (operation) => {
    const index = failures.findIndex((item) => item.path === path && item.operation === operation);
    if (index >= 0) failures.splice(index, 1);
  };

  // 先移走当前文件，所有改名都成功后才删除最旧历史。回退失败时保留临时文件，后续不得覆盖。
  const rotateCurrent = async (phase) => {
    const current = `${path}.rotating`;
    const oldest = `${path}.${retain}.retiring`;
    const moves = [];
    const move = async (from, to, optional = false) => {
      try {
        await fs.rename(from, to);
        moves.push([from, to]);
        return true;
      } catch (error) {
        if (optional && isEnoent(error)) return false;
        throw error;
      }
    };
    const exists = async (name) => {
      try { await fs.stat(name); return true; }
      catch (error) { if (isEnoent(error)) return false; throw error; }
    };
    const discard = async () => {
      phase('delete');
      try {
        await fs.unlink(oldest);
        clearFailure('delete');
        return true;
      } catch (error) {
        recordFailure('delete', error);
        report({ event: 'delete-failed', error: errorText(error), file: oldest });
        return false;
      } finally { phase('rotate'); }
    };
    phase('rotate');
    try {
      if (retain === 0) {
        await fs.unlink(path);
      } else {
        if (await exists(current)) throw new Error(`unfinished rotation: ${current}`);
        if (await exists(oldest)) {
          if (!failureOf('delete')) throw new Error(`unfinished rotation: ${oldest}`);
          if (!await discard()) return false;
        }
        await move(path, current);
        const retired = await move(`${path}.${retain}`, oldest, true);
        for (let index = retain - 1; index >= 1; index -= 1) {
          await move(`${path}.${index}`, `${path}.${index + 1}`, true);
        }
        await move(current, `${path}.1`);
        if (retired) await discard();
      }
      currentBytes = 0;
      counters.rotated += 1;
      clearFailure('rotate');
      return true;
    } catch (error) {
      counters.rotationFailed += 1;
      let cause = error;
      for (const [from, to] of moves.reverse()) {
        try { await fs.rename(to, from); }
        catch (rollback) {
          cause = new Error(`${errorText(error)}; cannot restore ${to}: ${errorText(rollback)}`);
          break;
        }
      }
      recordFailure('rotate', cause);
      report({ event: 'rotate-failed', error: errorText(cause), file: path });
      return false;
    } finally { phase('append'); }
  };

  /**
   * 一轮三次失败后按写出行数冷却，期间不再尝试。
   * @returns {Promise<boolean>} 当前文件是否已轮转
   */
  const tryRotate = async (phase) => {
    if (rotateCooldown > 0) return false;
    rotateAttempts += 1;
    const rotated = await rotateCurrent(phase);
    if (rotated) {
      rotateAttempts = 0;
      return true;
    }
    if (rotateAttempts >= maxAttempts) {
      rotateCooldown = retryLines;
      rotateAttempts = 0;
    }
    return false;
  };

  // 核实大小、轮转和追加共用一个队首，其他写者不能凭同一份旧大小重复轮转。
  const writeLine = (line, confirmedAppend) => queueRunner(path, async (phase = () => {}) => {
    if (!confirmedAppend) await ensureInit();
    await syncSize();
    const bytes = lineBytes(line);
    if (currentBytes > 0 && currentBytes + bytes + 1 > max) {
      if (rotateCooldown > 0) rotateCooldown -= 1;
      else await tryRotate(phase);
    }
    if (confirmedAppend) return confirmedAppend();
    await appendOrdinary(path, line, fs);
    currentBytes += bytes + 1;
    counters.written += 1;
    return 'written';
  }, 'append');

  /** 尚未开始写出的行数（正在写出的那一行不计入，ISS-631）。 */
  const pendingCount = () => Math.max(0, queue.length - counters.writing);

  const drain = async () => {
    if (draining || path === undefined) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const line = queue[0];
        counters.writing += 1;
        try {
          const outcome = await writeLine(line);
          if (outcome !== 'written') throw new Error(`audit append left unwritten (${String(outcome)})`);
        } catch (error) {
          counters.failed += 1;
          recordFailure('append', error);
          report({ event: 'write-failed', error: errorText(error), file: path });
        } finally {
          counters.writing = Math.max(0, counters.writing - 1);
        }
        queue.shift();
      }
    } finally {
      draining = false;
      for (const resolve of waiters.splice(0)) resolve();
    }
  };

  return {
    file: path,
    writeResidual: writeLine,
    /**
     * 入队一行审计；同步只压入有界队列，实际写入异步进行，永不抛错。
     * @param {string} line
     */
    write(line) {
      if (path === undefined || typeof line !== 'string' || line.length === 0) return;
      if (queue.length >= queueLimit) {
        counters.dropped += 1;
        return;
      }
      queue.push(normalizeLine(line));
      void drain();
    },
    /**
     * 等待当前队列落盘，默认最多等 `flushWaitMs`（ISS-621）：磁盘停顿时到期返回 `ok=false` 与尚未写出的行数，
     * 这些行随进程退出可能丢失；排空中的写入继续在后台完成。等待到期不影响已成功写出的行。
     * @param {{waitMs?: number}} [options]
     * @returns {Promise<{ok: boolean, queued: number, writing: number}>}
     */
    async flush({ waitMs = waitLimit } = {}) {
      if (path === undefined || (!draining && queue.length === 0)) return { ok: counters.failed === 0, queued: 0, writing: counters.writing };
      let waiter;
      const drained = new Promise((resolve) => {
        waiter = resolve;
        waiters.push(waiter);
        void drain();
      });
      let timer;
      const bounded = new Promise((resolve) => {
        timer = scheduleTimer(resolve, waitMs);
        timer.unref?.();
      });
      try {
        const ok = await Promise.race([drained.then(() => true), bounded.then(() => false)]);
        if (!ok) {
          // 到期：撤销本次等待，队列排空后不再无谓地唤醒；写入本身继续。
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
        }
        return { ok: ok && counters.failed === 0, queued: pendingCount(), writing: counters.writing };
      } finally {
        cancelTimer(timer);
      }
    },
    /** 计数快照（诊断/测试）。 */
    stats() {
      return { ...counters, queued: pendingCount(), maxBytes: max, keep: retain, rotateCooldown };
    },
    /**
     * 交付快照（design §8.2、§8.5）：轮转/删除失败摘要与溢出计数，供 `getState.delivery.failures` 与停用报告合并。
     * 条目没有 `eventId`/`residualId`（空串），`outlet` 记 `audit-file`，带 `path` 与 `operation`。
     */
    deliverySnapshot() {
      return { failures: failures.map((entry) => ({ ...entry })), failureOverflowed: failureState.failureOverflowed };
    },
  };
}

export default createAuditFile;
