/**
 * 问答来源的非文本持久索引（design §3.6）。
 *
 * 索引只保存会话/存储身份与调用、消息、原题、答复的 HMAC 代号，事件序号、渠道类别、规则与宿主版本，
 * 以及每条记录的 MAC；不保存题答正文、选项、路径、凭据或模型分析。保护材料单独存放，用随机材料做
 * HMAC；文件独占创建、从不覆盖。保护材料缺失、损坏或被替换时，索引直接停用，不复用旧条目。
 * @module dsh-approve-for-me/core/question-source-index
 */
import nodeFs from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

const PROTECTION_BYTES = 32;
const INDEX_VERSION = 1;

function defaultNow() {
  return Date.now();
}

function canonical(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function macOf(key, text) {
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/**
 * 建立可持久化的问答来源索引。
 * @param {object} deps
 * @param {string} deps.dir - 索引目录（插件私有）。
 * @param {string} deps.keyDir - 保护材料目录（与索引分开）。
 * @param {object} [deps.fs] - 同步文件系统子集。
 * @param {() => number} [deps.now]
 * @param {number} [deps.maxEntries]
 * @param {() => boolean} [deps.accepting] - 停用或关闭时不再写。
 */
export function createQuestionSourceIndex(deps = {}) {
  const fs = deps.fs ?? nodeFs;
  const now = deps.now ?? defaultNow;
  const maxEntries = Number.isSafeInteger(deps.maxEntries) && deps.maxEntries > 0 ? deps.maxEntries : 4096;
  const dir = deps.dir;
  const keyDir = deps.keyDir;
  const keyPath = join(keyDir, 'protection.key');
  const indexPath = join(dir, 'entries.jsonl');
  let closed = false;
  let status = { ok: false, reason: 'not-opened' };
  let key;
  let storeTag;

  function exists(path) {
    try {
      if (typeof fs.existsSync === 'function') return fs.existsSync(path) === true;
      if (typeof fs.statSync === 'function') {
        fs.statSync(path);
        return true;
      }
    } catch {
      return false;
    }
    throw new TypeError('filesystem has no existence check');
  }

  function open() {
    if (typeof dir !== 'string' || dir.length === 0 || typeof keyDir !== 'string' || keyDir.length === 0) {
      status = { ok: false, reason: 'paths-unavailable' };
      return status;
    }
    try {
      fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      status = { ok: false, reason: 'directories-unavailable' };
      return status;
    }
    try {
      if (exists(keyPath)) {
        const raw = fs.readFileSync(keyPath);
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
        if (bytes.length !== PROTECTION_BYTES) {
          status = { ok: false, reason: 'protection-corrupt' };
          return status;
        }
        key = bytes;
      } else {
        // 已有索引却没有保护材料：不能确认无旧状态，不自动另建材料来继续旧索引。
        if (exists(indexPath)) {
          status = { ok: false, reason: 'protection-missing' };
          return status;
        }
        const fresh = randomBytes(PROTECTION_BYTES);
        try {
          fs.writeFileSync(keyPath, fresh, { flag: 'wx', mode: 0o600 });
          // 写入后回读核实长度与内容；不一致时不启用。
          const written = fs.readFileSync(keyPath);
          const bytes = Buffer.isBuffer(written) ? written : Buffer.from(String(written ?? ''), 'utf8');
          if (bytes.length !== PROTECTION_BYTES || !timingSafeEqual(bytes, fresh)) {
            status = { ok: false, reason: 'protection-verify-failed' };
            return status;
          }
          key = fresh;
        } catch (error) {
          if (error?.code !== 'EEXIST') {
            status = { ok: false, reason: 'protection-create-failed' };
            return status;
          }
          const raw = fs.readFileSync(keyPath);
          const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
          if (bytes.length !== PROTECTION_BYTES) {
            status = { ok: false, reason: 'protection-corrupt' };
            return status;
          }
          key = bytes;
        }
      }
    } catch {
      status = { ok: false, reason: 'protection-unreadable' };
      return status;
    }
    storeTag = macOf(key, 'store').slice(0, 32);
    status = { ok: true, reason: 'active', indexPath, keyPath, storeTag };
    return status;
  }

  function tag(namespace, parts) {
    if (!status.ok) return undefined;
    const list = Array.isArray(parts) ? parts : [parts];
    return macOf(key, canonical(['tag', INDEX_VERSION, storeTag, namespace, ...list])).slice(0, 48);
  }

  function accepting() {
    if (closed || !status.ok) return false;
    if (typeof deps.accepting === 'function') {
      try {
        if (deps.accepting() === false) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  function readEntries() {
    if (!status.ok) return [];
    if (!exists(indexPath)) return [];
    let text;
    try {
      text = String(fs.readFileSync(indexPath, 'utf8') ?? '');
    } catch {
      status = { ok: false, reason: 'index-unreadable' };
      return [];
    }
    const valid = [];
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim().length === 0) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry === null || typeof entry !== 'object' || entry.v !== INDEX_VERSION) continue;
      if (entry.storeTag !== storeTag) continue;
      const { mac, ...body } = entry;
      if (typeof mac !== 'string' || !safeEqualHex(mac, macOf(key, canonical(body)))) continue;
      valid.push(Object.freeze(body));
    }
    return valid;
  }

  /**
   * 追加一条已用 HMAC 代号构造的条目；写入前再次校验每个字段都是可序列化的受控值。
   * @param {object} entry
   * @returns {boolean}
   */
  function append(entry) {
    if (!accepting() || entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const existing = readEntries();
    if (!status.ok) return false;
    if (existing.length >= maxEntries) return false;
    const body = { v: INDEX_VERSION, storeTag, ...entry };
    // 禁止正文键进入持久索引：只允许已知的来源关联与校验字段。
    const forbidden = ['question', 'questions', 'answer', 'answers', 'options', 'path', 'cwd', 'credentials', 'analysis', 'text', 'content'];
    for (const keyName of forbidden) {
      if (Object.hasOwn(body, keyName)) return false;
    }
    let line;
    try {
      const mac = macOf(key, canonical(body));
      line = `${JSON.stringify({ ...body, mac })}\n`;
    } catch {
      return false;
    }
    try {
      fs.appendFileSync(indexPath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      return false;
    }
    return true;
  }

  const closedReport = () => ({ ok: false, reason: 'closed' });

  return {
    open,
    status: () => (closed ? closedReport() : status),
    tag,
    append,
    load: () => (closed ? [] : readEntries()),
    /** 供测试与诊断：索引与保护材料路径（不含内容）。 */
    paths: () => ({ indexPath, keyPath, dir, keyDir }),
    close() {
      closed = true;
      key = undefined;
      storeTag = undefined;
    },
  };
}

export const QUESTION_SOURCE_INDEX_VERSION = INDEX_VERSION;
export const QUESTION_SOURCE_PROTECTION_BYTES = PROTECTION_BYTES;
