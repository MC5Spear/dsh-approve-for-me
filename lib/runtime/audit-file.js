/**
 * dsh-approve-for-me — 私有审计文件出口（design §8.1/§8.2/§8.5）。
 *
 * 审计行由 `lib/runtime/audit.js` 归一成单行后交给本模块；本模块只负责异步、有界地追加到
 * `<DSH_HOME>/approve-for-me/audit.log`，按字节大小轮转。队列和保留文件都有上限，
 * 写失败记入摘要并告警，不抛给审批或审计队列。停用时的 `flush()` 等待同样有界（ISS-621）：
 * 磁盘停顿时到期返回尚未写出的行数，不让插件退出卡在审计落盘上。
 *
 * 文件写入走进程级按文件写队列（`trace-store.js` 的 `runWithFileWriteQueue`，队列挂在 globalThis 的
 * `approve-for-me.file-write-queues` 键上）：核实大小、轮转、删除退役历史与追加都是同一队首任务的阶段
 * （`append`／`rotate`／`delete`），与登记表交付的残留审计行串行——轮转前的追加先写完，轮转后的追加写到新文件。
 * 残留行同样计入单文件上限：每次追加前按文件实况同步当前大小，不依赖本模块自己的计数。
 *
 * 轮转策略：追加将超过 `maxBytes` 时，`audit.log` → `audit.log.1` → … → `audit.log.<keep>`；所有改名
 * 成功后才删除超出 `keep` 的最旧文件，改名失败只逆序恢复已完成的移动，不覆盖来源不明的暂存文件。
 * 总大小上限为 `(keep + 1) * maxBytes`，退役历史删除失败时至多再保留这一份。单行超过 `maxBytes`
 * 时按字节截断（审计行本身已有 4096 字节上限）。
 *
 * 轮转持续失败时用量仍有界（design §8.2「一次追加持有队首直到完成」）：一轮至多尝试三次轮转，轮转未完成
 * 就不再向已达上限的文件追加。受影响的普通审计按 `append` 失败（确认未写、`failed`）计数并进入失败摘要，
 * 残留审计按行返回未交付；之后按写出行数退避，在后续追加前再核实同一批状态，轮转成功才继续写新行。
 * 回退不完整留下 `.rotating`、或当前文件缺失而 `.rotating` 仍在时状态不清：停止本文件追加、报告 `rotate`
 * 失败并提示人工核实，退避后核实暂存文件已被清理才恢复。stderr、内存摘要与审批不受影响。
 * 失败摘要（`outlet: 'audit-file'`，没有 `eventId`/`residualId`）经 `deliverySnapshot()` 进入
 * `getState.delivery.failures` 与停用报告；成功的后续行不撤销先前的 `append` 失败。追加失败但不能确认
 * 未写入时记为 `uncertain`。普通行发生写失败后，即便队列已排空，`flush()` 也返回 `ok: false`。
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

/** 一轮轮转至多尝试三次（首次加两次重试）；三次都确认失败后按写出行数退避，再开新一轮（design §8.2）。 */
export const AUDIT_FILE_ROTATE_MAX_ATTEMPTS = 3;

/**
 * 轮转失败后的退避行数：期间停止本文件追加、不尝试轮转，避免每行都触发一轮注定失败的文件操作；
 * 同一目录有未完成批次时也按这个间隔核实暂存文件是否已被清理。
 */
export const AUDIT_FILE_ROTATE_RETRY_LINES = 32;

/** 失败摘要上限；超出只累计溢出计数（design §8.5「失败摘要固定上限（带溢出计数）」）。 */
export const AUDIT_FILE_FAILURES_MAX = 16;

/** 默认文件系统（node:fs/promises 子集）。 */
const defaultFs = { appendFile, mkdir, open, rename, stat, unlink };

const isEnoent = (error) => error?.code === 'ENOENT';
const errorText = (error) => String(error?.message ?? error);

/**
 * 因轮转未完成而停止本次追加：没有写入任何字节，是确认未写而不是结果不确定。
 * `attempts` 只记真实发生的出口操作：确认追加从未调用时记 0，并以 `stopped: true` 与可重新派发的失败区分；
 * 登记表据此直接记 `failed`，不把未执行的追加或改名写成尝试次数。
 */
const STOPPED_CODE = 'AUDIT_APPEND_STOPPED';
const stoppedError = (reason) => Object.assign(new Error(`audit append stopped: ${reason}`), { bytesWritten: 0, code: STOPPED_CODE });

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
  const counters = { written: 0, stopped: 0, dropped: 0, failed: 0, rotated: 0, rotationFailed: 0, writing: 0 };
  /** 轮转/删除失败摘要；同一 `(path, operation)` 只保留一条，重试更新 `attempts` 与 `lastError`，操作成功后撤销。 */
  const { failures } = failureState;
  let draining = false;
  let currentBytes = 0;
  let initialized = false;
  let issueReported = 0;
  let rotateAttempts = 0;
  let rotateCooldown = 0;
  /** 最近一次轮转失败的原因，供被停止的追加说明依据；轮转成功后清空。 */
  let rotateError = '';
  /** 同一目录有未完成的轮转批次（`.rotating` 仍在）：状态不清，停止本文件追加直到暂存文件被清理。 */
  let unfinished = false;
  /** 未完成批次的核实退避：每隔 `retryLines` 行 stat 一次暂存文件。 */
  let recheckIn = 0;
  const rotatingPath = path === undefined || retain === 0 ? undefined : `${path}.rotating`;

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

  const exists = async (name) => {
    try { await fs.stat(name); return true; }
    catch (error) { if (isEnoent(error)) return false; throw error; }
  };
  /** 暂存文件是否仍在；读不出来（不是 ENOENT）也按仍在处理：状态不清时不能继续追加。 */
  const rotatingKept = async () => {
    if (rotatingPath === undefined) return false;
    try { return await exists(rotatingPath); }
    catch { return true; }
  };

  const failureOf = (operation) => failures.find((item) => item.path === path && item.operation === operation);
  /** 本实例是否已经记录过一条普通追加失败事件；用于溢出计数，不把未尝试的停止行算成追加尝试。 */
  let appendFailureRecorded = failureOf('append') !== undefined;
  const recordFailure = (operation, error, attempted = true) => {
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
      if (appendFailureRecorded) failureState.failureOverflowed += 1;
      appendFailureRecorded = true;
      entry.state = error?.bytesWritten === 0 || error?.syscall === 'open' || error?.syscall === 'mkdir' ? 'failed' : 'uncertain';
      entry.attempts = 0;
      // 轮转未完成而停止的普通行没有调用过追加：attempts 如实保持 0，lastError 说明停止原因。
      if (attempted) entry.attempts = 1;
    } else {
      entry.attempts += 1;
    }
    entry.lastError = errorText(error);
  };
  const clearFailure = (operation) => {
    const index = failures.findIndex((item) => item.path === path && item.operation === operation);
    if (index >= 0) failures.splice(index, 1);
  };

  /** 同一目录只能有一批未完成的轮转：标记状态不清，停止本文件追加，退避后再核实暂存文件是否已清理。 */
  const markUnfinished = (reason) => {
    if (!unfinished) report({ event: 'rotation-unfinished', error: reason, file: rotatingPath ?? path });
    unfinished = true;
    recheckIn = retryLines;
    rotateError = reason;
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
        if (await exists(current)) throw new Error(`unfinished rotation kept for manual check: ${current}`);
        if (await exists(oldest)) {
          if (!failureOf('delete')) throw new Error(`unfinished rotation kept for manual check: ${oldest}`);
          // 上一批退役历史仍删不掉：不能再堆一份暂存文件，本次轮转不开始。
          if (!await discard()) throw new Error(`retired history not deleted: ${failureOf('delete')?.lastError ?? 'unlink failed'}`);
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
      rotateError = '';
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
      // 回退不完整且当前文件仍留在暂存名：保留现状，不再轮转或删除，等人工核实（design §8.2）。
      rotateError = errorText(cause);
      if (await rotatingKept()) markUnfinished(rotateError);
      recordFailure('rotate', cause);
      report({ event: 'rotate-failed', error: errorText(cause), file: path });
      return false;
    } finally { phase('append'); }
  };

  /**
   * 一轮三次失败后按写出行数退避，期间不再尝试。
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

  /**
   * 核实大小、轮转和追加共用一个队首，其他写者不能凭同一份旧大小重复轮转。
   * 轮转未完成时本次追加停止（design §8.2）：普通行抛出确认未写的错误交给 `drain()` 计数，
   * 残留行返回未交付，由登记表按出口规则记 `failed`。
   */
  const writeLine = (line, confirmedAppend) => queueRunner(path, async (phase = () => {}) => {
    let stopped;
    if (unfinished) {
      // 按退避间隔核实同一批状态：暂存文件被清理后才恢复，恢复后本次追加按正常流程走。
      if (recheckIn > 0) recheckIn -= 1;
      else if (await rotatingKept()) recheckIn = retryLines;
      else { unfinished = false; recheckIn = 0; rotateError = ''; }
      if (unfinished) stopped = `unfinished rotation kept for manual check: ${rotatingPath}`;
    }
    let bytes = 0;
    if (stopped === undefined) {
      if (!confirmedAppend) await ensureInit();
      await syncSize();
      bytes = lineBytes(line);
      if (currentBytes > 0 && currentBytes + bytes + 1 > max) {
        if (rotateCooldown > 0) {
          rotateCooldown -= 1;
          stopped = `rotation not completed, backing off (${rotateError})`;
        } else if (!(await tryRotate(phase))) {
          stopped = `rotation not completed (${rotateError})`;
        }
      } else if (currentBytes === 0 && await rotatingKept()) {
        // 当前文件缺失而暂存名仍在：上一批轮转没有完成（如异常退出），不新建当前文件把审计拆成两份。
        markUnfinished(`unfinished rotation kept for manual check: ${rotatingPath}`);
        recordFailure('rotate', new Error(rotateError));
        stopped = `unfinished rotation kept for manual check: ${rotatingPath}`;
      }
    }
    if (stopped !== undefined) {
      const error = stoppedError(stopped);
      // confirmedAppend 从未调用：不报告重试耗尽的 attempts，只交出真实尝试数 0 与停止原因，
      // 并由 stopped 标出这是停止而非可重新派发的失败。
      if (confirmedAppend) return { delivered: false, state: 'failed', attempts: 0, stopped: true, error: error.message };
      throw error;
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
          const stopped = error?.code === STOPPED_CODE;
          if (stopped) counters.stopped += 1;
          recordFailure('append', error, !stopped);
          report({ event: stopped ? 'append-stopped' : 'write-failed', error: errorText(error), file: path });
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
    /**
     * 登记表交付的残留审计行：在同一队首核实大小、按需轮转后调用 `confirmedAppend()`，返回它的交付结果。
     * 轮转未完成时不调用追加，返回 `{delivered: false, state: 'failed', attempts: 0, stopped: true, error}`：
     * `attempts` 只记真实尝试（此处确认追加 0 次），`stopped` 与可重新派发的失败区分，登记表据此直接记
     * `failed`，不重新派发同一行。
     * @param {string} line
     * @param {() => Promise<{delivered: boolean, state?: string, attempts?: number, error?: string}>} confirmedAppend
     */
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
     * 本实例出现过普通追加失败（含轮转未完成而停止的行）时，即使队列已排空也返回 `ok=false`（design §8.2）。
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
    /** 计数快照（诊断/测试）；`stopped` 是因轮转未完成而停止追加的普通行数，计入 `failed`。 */
    stats() {
      return { ...counters, queued: pendingCount(), maxBytes: max, keep: retain, rotateCooldown, rotationUnfinished: unfinished };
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
