/**
 * dsh-approve-for-me — 私有审计文件出口（design §8.1/§8.2）。
 *
 * 审计行由 `lib/runtime/audit.js` 归一成单行后交给本模块；本模块只负责异步、有界地追加到
 * `<DSH_HOME>/approve-for-me/audit.log`，按字节大小轮转。队列和保留文件都有上限，
 * 写失败只累计计数并回调一次警告，不抛给审批或审计队列。
 *
 * 轮转策略：单文件超过 `maxBytes` 时，`audit.log` → `audit.log.1` → … → `audit.log.<keep>`，
 * 超出 `keep` 的最旧文件删除；总大小上限为 `(keep + 1) * maxBytes`。单行超过 `maxBytes`
 * 时按字节截断（审计行本身已有 4096 字节上限）。
 *
 * @module dsh-approve-for-me/runtime/audit-file
 */
import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 单文件默认上限：2 MiB。 */
export const AUDIT_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** 默认保留的轮转文件数（不含当前文件）。 */
export const AUDIT_FILE_KEEP = 2;

/** 文件写队列默认上限；溢出丢弃新行并计数。 */
export const AUDIT_FILE_QUEUE_MAX = 512;

/**
 * 建立私有审计文件出口。
 * @param {object} options
 * @param {string} options.file - 审计文件路径。
 * @param {number} [options.maxBytes] - 单文件字节上限。
 * @param {number} [options.keep] - 保留的轮转文件数。
 * @param {number} [options.queueMax] - 队列上限。
 * @param {(issue: {event: string, error?: string, file?: string}) => void} [options.onIssue] - 失败回调。
 * @returns {{write: Function, flush: () => Promise<void>, stats: () => object, file: string}}
 */
export function createAuditFile({ file, maxBytes = AUDIT_FILE_MAX_BYTES, keep = AUDIT_FILE_KEEP, queueMax = AUDIT_FILE_QUEUE_MAX, onIssue } = {}) {
  const path = typeof file === 'string' && file.length > 0 ? file : undefined;
  const max = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : AUDIT_FILE_MAX_BYTES;
  const retain = Number.isSafeInteger(keep) && keep >= 0 ? keep : AUDIT_FILE_KEEP;
  const queueLimit = Number.isSafeInteger(queueMax) && queueMax > 0 ? queueMax : AUDIT_FILE_QUEUE_MAX;
  const queue = [];
  const waiters = [];
  const counters = { written: 0, dropped: 0, failed: 0, rotated: 0, rotationFailed: 0 };
  let draining = false;
  let currentBytes = 0;
  let initialized = false;
  let issueReported = 0;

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
    initialized = true;
    await mkdir(dirname(path), { recursive: true });
    try {
      const info = await stat(path);
      currentBytes = Number.isSafeInteger(info.size) ? info.size : 0;
    } catch {
      currentBytes = 0;
    }
  };

  const rotate = async () => {
    try {
      if (retain === 0) {
        await unlink(path);
        counters.rotated += 1;
        return;
      }
      await unlink(`${path}.${retain}`).catch(() => {});
      for (let index = retain - 1; index >= 1; index -= 1) {
        await rename(`${path}.${index}`, `${path}.${index + 1}`).catch(() => {});
      }
      await rename(path, `${path}.1`).catch(() => {});
      counters.rotated += 1;
    } catch (error) {
      counters.rotationFailed += 1;
      report({ event: 'rotate-failed', error: String(error?.message ?? error), file: path });
    }
  };

  const append = async (line) => {
    await ensureInit();
    const bytes = lineBytes(line);
    if (currentBytes > 0 && currentBytes + bytes + 1 > max) {
      await rotate();
      currentBytes = 0;
    }
    await appendFile(path, `${line}\n`, 'utf8');
    currentBytes += bytes + 1;
    counters.written += 1;
  };

  const drain = async () => {
    if (draining || path === undefined) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const line = queue.shift();
        try {
          await append(line);
        } catch (error) {
          counters.failed += 1;
          report({ event: 'write-failed', error: String(error?.message ?? error), file: path });
        }
      }
    } finally {
      draining = false;
      for (const resolve of waiters.splice(0)) resolve();
    }
  };

  return {
    file: path,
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
    /** 等待当前队列落盘。 */
    async flush() {
      if (path === undefined) return;
      if (draining || queue.length > 0) {
        await new Promise((resolve) => {
          waiters.push(resolve);
          void drain();
        });
      }
    },
    /** 计数快照（诊断/测试）。 */
    stats() {
      return { ...counters, queued: queue.length, maxBytes: max, keep: retain };
    },
  };
}

export default createAuditFile;
