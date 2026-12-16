/**
 * dsh-approve-for-me — 私有审计文件出口（design §8.1/§8.2/§8.5）。
 *
 * 审计行由 `lib/runtime/audit.js` 归一成单行后交给本模块；本模块只负责异步、有界地追加到
 * `<DSH_HOME>/approve-for-me/audit.log`，按字节大小轮转。队列和保留文件都有上限，
 * 写失败只累计计数并回调一次警告，不抛给审批或审计队列。停用时的 `flush()` 等待同样有界（ISS-621）：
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
 * 经 `deliverySnapshot()` 进入 `getState.delivery.failures` 与停用报告。重命名与删除在文件系统层面是原子的，
 * 失败即确认未执行，所以本模块只产生 `failed`，不产生 `uncertain`。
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
  const failures = [];
  let failureOverflowed = 0;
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

  const failureOf = (operation) => failures.find((item) => item.operation === operation);
  const recordFailure = (operation, error) => {
    let entry = failureOf(operation);
    if (entry === undefined) {
      if (failures.length >= AUDIT_FILE_FAILURES_MAX) {
        failureOverflowed += 1;
        return;
      }
      entry = { eventId: '', residualId: '', outlet: 'audit-file', path, operation, state: 'failed', attempts: 0, lastError: '' };
      failures.push(entry);
    }
    entry.attempts += 1;
    entry.lastError = errorText(error);
  };
  const clearFailure = (operation) => {
    const index = failures.findIndex((item) => item.operation === operation);
    if (index >= 0) failures.splice(index, 1);
  };

  /** 删除最旧的轮转文件（队列操作 `delete`）；没有该文件视为已删除。失败只记录，不阻断随后的轮转。 */
  const deleteOldest = () => queueRunner(path, async () => {
    try {
      await fs.unlink(`${path}.${retain}`);
      clearFailure('delete');
      return true;
    } catch (error) {
      if (isEnoent(error)) {
        clearFailure('delete');
        return true;
      }
      recordFailure('delete', error);
      report({ event: 'delete-failed', error: errorText(error), file: `${path}.${retain}` });
      return false;
    }
  }, 'delete');

  /**
   * 轮转当前文件（队列操作 `rotate`）：`audit.log` → `.1`，其余依次后移；`keep=0` 时直接删除当前文件。
   * 重命名与删除失败即确认未执行（设计 §8.5 的「确认未执行」）：记失败、稍后重试，不产生 `uncertain`。
   */
  const rotateCurrent = () => queueRunner(path, async () => {
    try {
      if (retain === 0) {
        await fs.unlink(path).catch((error) => {
          if (!isEnoent(error)) throw error;
        });
      } else {
        for (let index = retain - 1; index >= 1; index -= 1) {
          await fs.rename(`${path}.${index}`, `${path}.${index + 1}`).catch((error) => {
            if (!isEnoent(error)) throw error;
          });
        }
        await fs.rename(path, `${path}.1`).catch((error) => {
          if (!isEnoent(error)) throw error;
        });
      }
      currentBytes = 0;
      counters.rotated += 1;
      clearFailure('rotate');
      return true;
    } catch (error) {
      counters.rotationFailed += 1;
      recordFailure('rotate', error);
      report({ event: 'rotate-failed', error: errorText(error), file: path });
      return false;
    }
  }, 'rotate');

  /**
   * 尝试一次轮转：先删最旧文件，再轮转当前文件。上一轮三次失败后进入冷却（按写出行数计），期间不再尝试。
   * @returns {Promise<boolean>} 当前文件是否已轮转
   */
  const tryRotate = async () => {
    if (rotateCooldown > 0) return false;
    rotateAttempts += 1;
    if (retain > 0) await deleteOldest();
    const rotated = await rotateCurrent();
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

  /**
   * 经进程级按文件队列追加一行（队列操作 `append`）。超过上限且未强制时不在本次操作里写：返回 `rotate` 交给调用方
   * 先轮转，冷却期内返回 `over-limit`（不再尝试轮转）；强制追加用于轮转之后——轮转确认失败时上限是软限制，
   * 宁可超限也不丢审计行。
   */
  const appendLine = (line, { force = false, confirmedAppend } = {}) => queueRunner(path, async () => {
    if (!confirmedAppend) await ensureInit();
    await syncSize();
    const bytes = lineBytes(line);
    if (!force && currentBytes > 0 && currentBytes + bytes + 1 > max) {
      if (rotateCooldown > 0) {
        rotateCooldown -= 1;
        return 'over-limit';
      }
      return 'rotate';
    }
    if (confirmedAppend) return confirmedAppend();
    await appendOrdinary(path, line, fs);
    currentBytes += bytes + 1;
    counters.written += 1;
    return 'written';
  }, 'append');

  // 普通行与残留行共用轮转策略。残留写者在文件队首直接追加，不再入队。
  const writeLine = async (line, confirmedAppend) => {
    const outcome = await appendLine(line, { confirmedAppend });
    if (outcome !== 'rotate' && outcome !== 'over-limit') return outcome;
    if (outcome === 'rotate') await tryRotate();
    return appendLine(line, { force: true, confirmedAppend });
  };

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
      if (path === undefined || (!draining && queue.length === 0)) return { ok: true, queued: 0, writing: counters.writing };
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
        return { ok, queued: pendingCount(), writing: counters.writing };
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
      return { failures: failures.map((entry) => ({ ...entry })), failureOverflowed };
    },
  };
}

export default createAuditFile;
