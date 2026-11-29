/**
 * 用户文本拒绝规则 `denyPatterns`（design §5.4；需求 §3.4）。
 *
 * 编译：每条是 JavaScript 正则源；纯字符串按普通正则、默认忽略大小写；`/pattern/flags` 显式指定标志，
 * 允许 `i m s u g y`，拒绝其他。g/y 的 lastIndex 不跨字符串复用，y 从每个字符串起点匹配。
 * 读取到外部写入的无效清单时**不冒充有效、也不致命**：返回 `{ok:false, errors}`，调用方记录
 * 「规则清单无效，未应用」后跳过匹配；H1—H3 与审查照常。
 *
 * 匹配：在隔离 worker（`./deny-worker.mjs`）中进行，只有清单非空且装配出文本时才启动；单次预算
 * `min(DENY_SCAN_BUDGET_MS, 剩余审查时限)`，到点或取消即终止 worker。结果三态分开：
 * - `hit`：命中，带规则下标与参数位置；
 * - `miss`：在扫描范围内未命中（`incomplete` 只由扫描上限触发，表示范围不完整，不是命中也不是故障）；
 * - `fault` / `unfinished`：执行故障（正则无效、引擎异常、worker 异常退出）或到点/取消未完成——
 *   不写成命中，也不改写成「未命中」。
 * 主线程只遍历参数收集字符串（不执行正则）。
 * @module dsh-approve-for-me/core/deny-patterns
 */
import { Worker } from 'node:worker_threads';
import { LIMITS } from './constants.js';

/** 单次匹配预算上限（design §5.4：`min(500ms, 剩余审查时限)`）。 */
export const DENY_SCAN_BUDGET_MS = 500;
/** 默认工作者文件。 */
export const DENY_WORKER_URL = new URL('./deny-worker.mjs', import.meta.url);

/**
 * 按清单装配匹配规格（只做语法校验与规格归一，不在主线程执行匹配）。
 * @param {unknown} patterns
 * @param {(pattern: unknown) => {ok: boolean, source?: string, flags?: string, error?: string}} checkPattern
 * @returns {{ok: true, specs: Array<{index: number, pattern: string, source: string, flags: string}>} | {ok: false, errors: string[]}}
 */
export function compileDenyPatterns(patterns, checkPattern) {
  if (!Array.isArray(patterns)) return { ok: true, specs: [] };
  const specs = [];
  const errors = [];
  patterns.forEach((pattern, index) => {
    const verdict = checkPattern(pattern);
    if (!verdict.ok) {
      errors.push(`denyPatterns[${index}] ${verdict.error}`);
      return;
    }
    specs.push({ index, pattern, source: verdict.source, flags: verdict.flags });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, specs };
}

/**
 * 遍历参数中的全部字符串值并收集为工作者条目（深度、字符串数与总字节有上限）。
 * @param {unknown} value
 * @returns {{entries: Array<{path: string, text: string}>, strings: number, bytes: number, incomplete: boolean, incompleteReason?: 'depth' | 'strings' | 'bytes'}}
 */
export function collectScanEntries(value) {
  const entries = [];
  const state = { strings: 0, bytes: 0, incomplete: false, incompleteReason: undefined };
  const walk = (node, path, depth) => {
    if (state.incomplete) return;
    if (typeof node === 'string') {
      state.strings += 1;
      state.bytes += Buffer.byteLength(node, 'utf8');
      if (state.strings > LIMITS.denyScanStrings || state.bytes > LIMITS.denyScanBytes) {
        state.incomplete = true;
        state.incompleteReason = state.strings > LIMITS.denyScanStrings ? 'strings' : 'bytes';
        return;
      }
      entries.push({ path, text: node });
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (depth >= LIMITS.denyScanDepth) {
      state.incomplete = true;
      state.incompleteReason = 'depth';
      return;
    }
    for (const [key, item] of Object.entries(node)) walk(item, path === '' ? key : `${path}.${key}`, depth + 1);
  };
  walk(value, '', 0);
  return { entries, strings: state.strings, bytes: state.bytes, incomplete: state.incomplete, incompleteReason: state.incompleteReason };
}

/** 兼容旧调用名：扫描范围摘要。 */
export function walkStrings(value, visit) {
  const collected = collectScanEntries(value);
  if (typeof visit === 'function') for (const entry of collected.entries) visit(entry.text, entry.path);
  return { strings: collected.strings, bytes: collected.bytes, incomplete: collected.incomplete };
}

/**
 * 在隔离 worker 中执行一次匹配。
 * @param {object} input
 * @param {Array<{source: string, flags: string}>} input.specs - 已归一的正则规格。
 * @param {Array<{path: string, text: string}>} input.entries - 参数中的字符串条目。
 * @param {object} [options]
 * @param {number} [options.remainingMs] - 剩余审查时限（毫秒）；预算取 `min(DENY_SCAN_BUDGET_MS, remainingMs)`。
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.workerFactory] - 测试注入；缺省 `new Worker(url, {workerData})`。
 * @param {URL | string} [options.workerUrl]
 * @param {() => number} [options.now]
 * @returns {Promise<{status: 'hit'|'miss'|'fault'|'unfinished', patternIndex?: number, path?: string, strings?: number, bytes?: number, code?: string, message?: string, budgetMs: number, elapsedMs: number}>}
 */
export function scanDenyPatternsInWorker({ specs, entries }, options = {}) {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const remainingMs = typeof options.remainingMs === 'number' && Number.isFinite(options.remainingMs) ? options.remainingMs : Number.POSITIVE_INFINITY;
  const budgetMs = Math.max(0, Math.min(DENY_SCAN_BUDGET_MS, remainingMs));
  const elapsed = () => now() - startedAt;
  const finish = (result) => ({ ...result, budgetMs, elapsedMs: elapsed() });
  const empty = { status: 'miss', strings: 0, bytes: 0 };
  if (!Array.isArray(specs) || specs.length === 0 || !Array.isArray(entries) || entries.length === 0) return Promise.resolve(finish(empty));
  if (options.signal?.aborted === true) return Promise.resolve(finish({ status: 'unfinished', code: 'CANCELLED', strings: entries.length }));
  if (budgetMs <= 0) return Promise.resolve(finish({ status: 'unfinished', code: 'TIMEOUT', strings: entries.length }));
  const workerFactory = options.workerFactory ?? ((url, workerData) => new Worker(url, { workerData }));
  return new Promise((resolve) => {
    let settled = false;
    let worker;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal !== undefined && options.signal !== null) options.signal.removeEventListener?.('abort', onAbort);
      try {
        worker?.terminate?.();
      } catch {
        // 终止失败不影响结果。
      }
      resolve(finish(result));
    };
    const onAbort = () => settle({ status: 'unfinished', code: 'CANCELLED', strings: entries.length });
    const timer = setTimeout(() => settle({ status: 'unfinished', code: 'TIMEOUT', strings: entries.length }), budgetMs);
    if (options.signal !== undefined && options.signal !== null && typeof options.signal.addEventListener === 'function') options.signal.addEventListener('abort', onAbort, { once: true });
    if (timer.unref !== undefined) timer.unref();
    try {
      worker = workerFactory(options.workerUrl ?? DENY_WORKER_URL, { patterns: specs.map((spec) => ({ source: spec.source, flags: spec.flags })), entries });
    } catch (error) {
      settle({ status: 'fault', code: 'WORKER_UNAVAILABLE', message: String(error?.message ?? error), strings: entries.length });
      return;
    }
    if (worker === null || worker === undefined || typeof worker.on !== 'function') {
      settle({ status: 'fault', code: 'WORKER_UNAVAILABLE', message: 'worker factory returned no worker', strings: entries.length });
      return;
    }
    worker.on('message', (message) => {
      if (message === null || message === undefined || typeof message !== 'object') {
        settle({ status: 'fault', code: 'WORKER_BAD_MESSAGE', strings: entries.length });
        return;
      }
      if (message.status === 'hit') settle({ status: 'hit', patternIndex: message.patternIndex, path: message.path, strings: message.strings, bytes: message.bytes });
      else if (message.status === 'miss') settle({ status: 'miss', strings: message.strings, bytes: message.bytes });
      else settle({ status: 'fault', code: typeof message.code === 'string' ? message.code : 'ENGINE_ERROR', message: message.message, patternIndex: message.index });
    });
    worker.on('error', (error) => settle({ status: 'fault', code: 'WORKER_ERROR', message: String(error?.message ?? error), strings: entries.length }));
    worker.on('exit', (code) => settle({ status: 'fault', code: 'WORKER_EXIT', message: `worker exited with code ${String(code)} before reporting`, strings: entries.length }));
  });
}

/**
 * 一步完成：装配条目 → 隔离匹配。返回给 gate 记录的三态结果。
 * @param {{toolName?: unknown, arguments?: unknown}} action
 * @param {{ok: true, specs: Array<object>} | {ok: false, errors: string[]}} compiled
 * @param {object} [options] - 同 {@link scanDenyPatternsInWorker}。
 * @returns {Promise<object>} `hit` | `miss` | `fault` | `unfinished` | `invalid`，带 `incomplete`、`strings`、`budgetMs`、`elapsedMs`。
 */
export async function scanDenyPatterns(action, compiled, options = {}) {
  if (compiled === null || compiled === undefined || compiled.ok !== true) {
    return { status: 'invalid', errors: compiled?.errors ?? ['denyPatterns not compiled'], incomplete: false, strings: 0, note: '规则清单无效，未应用' };
  }
  const collected = collectScanEntries(action?.arguments);
  const base = { incomplete: collected.incomplete, incompleteReason: collected.incompleteReason, strings: collected.strings, bytes: collected.bytes };
  if (collected.entries.length === 0) return { status: 'miss', hit: false, ...base, budgetMs: 0, elapsedMs: 0 };
  const result = await scanDenyPatternsInWorker({ specs: compiled.specs, entries: collected.entries }, options);
  const { status } = result;
  // `hit` 只在 hit/miss 上给出；fault/unfinished/invalid 没有 `hit` 字段，调用方不能把它们读成未命中。
  if (status === 'hit') return { status: 'hit', hit: true, ...base, incomplete: false, index: result.patternIndex, patternIndex: result.patternIndex, pattern: compiled.specs[result.patternIndex]?.pattern, path: result.path, budgetMs: result.budgetMs, elapsedMs: result.elapsedMs };
  if (status === 'miss') return { ...result, hit: false, ...base, incomplete: collected.incomplete };
  return { ...result, ...base, incomplete: false };
}
