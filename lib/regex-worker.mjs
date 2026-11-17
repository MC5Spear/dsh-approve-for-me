/**
 * dsh-approve-for-me — 正则匹配工作者（worker_threads，design §3.4／§3.5.1）。
 *
 * 模型输入派生的正则与全部可配置模式（denyPatterns、redactPatterns、grep pattern、glob 模式
 * 生成的匹配式）的匹配执行不在宿主插件主线程：test／match／replace 与模式源串的编译都在
 * 本线程完成——本文件只依赖 node: 内置包且不依赖 node:fs，是无文件、无网络、无执行、
 * 无委派接口的隔离上下文；病态回溯只烧本线程，主事件循环保持响应，单工具时限到点或请求
 * 取消由统一隔离执行器（lib/isolation.mjs）`terminate()` 强制结束在飞匹配——同步匹配无法
 * 被打断，终止线程是唯一真实生效的时限手段。主线程仍承担静态准备工作：模型 grep pattern
 * 的病态形态静态检查（lib/readonly-tools.js `assertSafePattern`）与 glob 模式到正则的翻译
 * 编译（`globToRegExp`→`new RegExp`，生成式源串再交本线程重建执行）——两者都只判形态或
 * 翻译，不执行匹配，不构成主线程跑病态匹配。
 *
 * 协议形态：
 * - 一次性任务（`workerData` 下发、结果一次性回传）：统一隔离作业（`iso:'scan'` 规则扫描、
 *   `iso:'redact'` 批量脱敏）与 glob 路径批次。glob 不读文件内容，名称级边界由主线程的
 *   拒止过滤承担。
 * - grep 会话（无 `workerData`、经 `parentPort` 消息驱动）：全部文件 I/O（候选收集、拒止
 *   判定、绑定读取）都在主线程——「检查对象与读取对象一致」的绑定纪律必须持有打开句柄，
 *   而文件句柄不能跨线程传递；本线程只做 glob 过滤与逐行匹配。会话消息流：
 *   `grep-init`（模式、过滤式与原始候选 ≤2000）→ `grep-plan`（kept 候选 ≤200＋capped；模式
 *   编译失败时带稳定标记回传空计划）→ `grep-file`／`grep-file-done` 逐文件往返（在飞窗口 1，
 *   主线程按回执发送下一个）→ `grep-end` → 最终 `{ok:true, hits, skippedLong}` 一次性回传。
 *
 * 本文件不导入项目模块（避免循环依赖）。随包发布（package.json files 含 lib/）。
 * @module dsh-approve-for-me/regex-worker
 */
import { parentPort, workerData } from 'node:worker_threads';

/** 隔离机制的机制常量（与 lib/isolation.mjs 同值；本文件不导入项目模块，避免循环依赖）。 */
const PATTERN_MAX_BYTES = 8192;
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** 替换占位与替换增长预留（design §3.5.1：每输入字节至多一次 `[redacted]` 与零宽匹配边界）。 */
const REPLACEMENT = '[redacted]';
const REPLACEMENT_BYTES = Buffer.byteLength(REPLACEMENT, 'utf8');

/**
 * 编译一份清单里的全部模式：非法项以 `null` 占位（不声称该项生效，但保持与主线程规格
 * 下标对齐——命中回传的下标要映射回原模式）；合法项按用途整备标志——scan 去掉 `g`
 * （test 不吃 lastIndex 状态）、redact 保证 `g`（全局替换）。编译在本线程完成
 * （design §3.5.1：主线程不编译、不试跑）。
 * @param {{source: string, flags: string}[]} specs - 主线程归一后的规格。
 * @param {'scan' | 'redact'} purpose - 用途。
 * @returns {(RegExp | null)[]} 与 specs 同长、同下标的编译结果。
 */
function compilePatterns(specs, purpose) {
  const out = [];
  for (const spec of Array.isArray(specs) ? specs : []) {
    if (typeof spec?.source !== 'string' || spec.source.length === 0
      || Buffer.byteLength(spec.source, 'utf8') > PATTERN_MAX_BYTES) {
      out.push(null);
      continue;
    }
    const flags = typeof spec.flags === 'string' ? spec.flags : '';
    const normalized = purpose === 'scan' ? flags.replaceAll('g', '') : (flags.includes('g') ? flags : `${flags}g`);
    try {
      out.push(new RegExp(spec.source, normalized));
    } catch {
      // 非法模式占位跳过，不影响其余项（与既有 compilePattern 语义一致）。
      out.push(null);
    }
  }
  return out;
}

/**
 * denyPatterns 扫描任务（design §3.5.1）：模式序优先、条目序次之，首个命中胜出；
 * 只回传下标，由主线程映射回原模式与键路径（异常与结果都不携带原文）。
 * @param {{patterns: {source: string, flags: string}[], entries: {key: string, text: string}[]}} payload - 任务参数。
 * @returns {{ok: true, hit: {patternIndex: number, entryIndex: number} | null, scannedBytes: number}} 结果。
 */
function scanTask(payload) {
  const patterns = compilePatterns(payload.patterns, 'scan');
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  let scannedBytes = 0;
  for (const entry of entries) {
    if (typeof entry?.text === 'string') scannedBytes += Buffer.byteLength(entry.text, 'utf8');
  }
  for (let patternIndex = 0; patternIndex < patterns.length; patternIndex += 1) {
    const regex = patterns[patternIndex];
    if (regex === null) continue;
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const text = entries[entryIndex]?.text;
      if (typeof text !== 'string') continue;
      if (regex.test(text)) return { ok: true, hit: { patternIndex, entryIndex }, scannedBytes };
    }
  }
  return { ok: true, hit: null, scannedBytes };
}

/**
 * 批量脱敏任务（design §3.5.1）：整份清单逐条目顺序执行，跨条目从不拼接；替换增长预留按
 * 每输入字节至多一次 `[redacted]` 与零宽匹配边界数计算（≈ 11×输入字节），逐模式复核——
 * 超预留或超单作业输出封顶即容量故障，不能无限拼接；内存占用受工作者资源上限约束。
 * @param {{patterns: {source: string, flags: string}[], items: {id: unknown, text: string}[]}} payload - 任务参数。
 * @returns {{ok: true, items: {id: unknown, text: string}[], scannedBytes: number} |
 *   {ok: false, code: 'E_ISOLATION_CAPACITY', scannedBytes: number}} 成功结果或容量稳定码。
 */
function redactTask(payload) {
  const patterns = compilePatterns(payload.patterns, 'redact');
  const items = Array.isArray(payload.items) ? payload.items : [];
  const out = [];
  let scannedBytes = 0;
  for (const item of items) {
    const text = typeof item?.text === 'string' ? item.text : '';
    scannedBytes += Buffer.byteLength(text, 'utf8');
    // 预留 = 输入字节 ＋ (字符数＋1)×替换占位字节（零宽匹配边界数＝字符数＋1）。
    const reserved = Buffer.byteLength(text, 'utf8') + (text.length + 1) * REPLACEMENT_BYTES;
    let current = text;
    let bytes = Buffer.byteLength(current, 'utf8');
    for (const regex of patterns) {
      if (regex === null) continue;
      current = current.replace(regex, REPLACEMENT);
      bytes = Buffer.byteLength(current, 'utf8');
      if (bytes > reserved || bytes > OUTPUT_MAX_BYTES) {
        return { ok: false, code: 'E_ISOLATION_CAPACITY', scannedBytes };
      }
    }
    out.push({ id: item?.id, text: current });
  }
  return { ok: true, items: out, scannedBytes };
}

/**
 * glob 任务：相对路径批量过匹配式，命中回传（含绝对路径，主线程再做敏感路径检查）。
 * @param {object} payload - 任务参数。
 * @param {string} payload.matcherSource - 匹配式源串。
 * @param {{rel: string, abs: string}[]} payload.paths - 待测路径批次。
 * @param {number} payload.maxMatches - 命中数上限（主线程拒止过滤前的收集上限）。
 * @returns {Promise<{matched: {rel: string, abs: string}[], capped: boolean}>} 结果。
 */
async function globTask(payload) {
  const matcher = new RegExp(payload.matcherSource, 'u');
  const matched = [];
  let capped = false;
  for (const item of payload.paths) {
    if (!matcher.test(item.rel)) continue;
    if (matched.length >= payload.maxMatches) {
      capped = true;
      break;
    }
    matched.push(item);
  }
  return { matched, capped };
}

/** grep 会话状态（`grep-init` 建立、`grep-end` 消费后清空；每工作者至多一个会话）。 */
let grepSession = null;

/**
 * 开始 grep 会话：编译模式与 glob 过滤式，对原始候选（≤2000，判定一已在主线程逐个执行）
 * 做过滤并封顶（≤200），把 kept 计划（含原数组下标，供主线程找回判定一结果）回传主线程。
 * 模式编译在本线程完成（design §3.5.1：主线程不编译模型 pattern）：非法源串以
 * `compileFailed` 稳定标记回传空计划（异常细节不外带），主线程据此回喂模式错误。
 * 过滤与封顶口径与旧一次性任务一致：先过滤、过滤后计数达上限即 capped。
 * @param {object} message - 会话参数。
 * @param {string} message.pattern - 已过静态安全检查的正则源串；编译在本线程完成，失败回稳定标记。
 * @param {string} [message.filterSource] - glob 过滤式源串（单文件目标不传）。
 * @param {{rel: string, abs: string}[]} message.candidates - 原始候选（已过判定一）。
 * @param {number} message.maxMatches - 命中数上限。
 * @param {number} message.maxCandidates - 过滤后候选数上限。
 * @param {number} message.maxLineChars - 单行字符数上限。
 * @returns {void}
 */
function grepInit(message) {
  let regex;
  try {
    regex = new RegExp(message.pattern, 'u');
  } catch {
    // 稳定标记回传（design §3.5.1：异常不附原文）：主线程不预编译，非法源串只有到这里
    // 才被发现——空计划让会话立即收尾，由主线程回喂模式错误文本供模型改写重试。
    parentPort.postMessage({ kind: 'grep-plan', compileFailed: true, kept: [], capped: false });
    return;
  }
  const filter = message.filterSource === undefined ? undefined : new RegExp(message.filterSource, 'u');
  const kept = [];
  let capped = false;
  let searched = 0;
  for (let index = 0; index < message.candidates.length; index += 1) {
    const candidate = message.candidates[index];
    if (filter !== undefined && !filter.test(candidate.rel)) continue;
    if (searched >= message.maxCandidates) {
      capped = true;
      break;
    }
    searched += 1;
    kept.push({ rel: candidate.rel, abs: candidate.abs, index });
  }
  grepSession = {
    regex,
    hits: [],
    skippedLong: 0,
    maxMatches: message.maxMatches,
    maxLineChars: message.maxLineChars,
  };
  parentPort.postMessage({ kind: 'grep-plan', kept, capped });
}

/**
 * 处理一个文件内容：NUL 判定（二进制不参与取证）、逐行匹配与超长行整行跳过计数，
 * 回执当前命中总数（主线程据此在命中满额时停发剩余候选）。
 * @param {object} message - 文件内容消息。
 * @param {number} message.index - 候选在 init 数组中的下标（回执原样带回）。
 * @param {string} message.abs - 文件绝对路径（命中行前缀）。
 * @param {string} message.content - UTF-8 文件内容（主线程从绑定句柄读出）。
 * @returns {void}
 */
function grepFile(message) {
  const session = grepSession;
  if (session === null) return;
  if (typeof message.content !== 'string' || message.content.includes(String.fromCharCode(0))) {
    parentPort.postMessage({ kind: 'grep-file-done', index: message.index, hitsTotal: session.hits.length });
    return;
  }
  const lines = message.content.split(/\r?\n/u);
  for (let index = 0; index < lines.length && session.hits.length < session.maxMatches; index += 1) {
    const line = lines[index];
    if (line.length > session.maxLineChars) {
      session.skippedLong += 1;
      continue; // 超长行整行跳过、不截断，计数随最终结果回传。
    }
    if (session.regex.test(line)) session.hits.push(`${message.abs}:${index + 1}: ${line}`);
    session.regex.lastIndex = 0;
  }
  parentPort.postMessage({ kind: 'grep-file-done', index: message.index, hitsTotal: session.hits.length });
}

if (workerData !== null && workerData !== undefined) {
  // 一次性任务（workerData 协议）：统一隔离执行器的 scan／redact 作业与 glob 路径批次。
  // grep 已全部改为无 workerData 的会话协议。
  try {
    if (workerData.iso === 'scan') {
      parentPort.postMessage(scanTask(workerData));
    } else if (workerData.iso === 'redact') {
      parentPort.postMessage(redactTask(workerData));
    } else {
      const result = await globTask(workerData);
      parentPort.postMessage({ ok: true, ...result });
    }
  } catch {
    // 稳定错误码回传，不附原文（design §3.5.1）。
    parentPort.postMessage({ ok: false, code: 'E_ISOLATION_CRASH' });
  }
  // 结果回传后不得自然退出：主事件循环里 exit 事件与 message 事件的到达序没有保证，
  // worker 先退会让 exit 抢在结果之前被判为 E_ISOLATION_CRASH（实测约两成概率竞态）。
  // 挂一个不 unref 的长间隔定时器保活，由统一隔离执行器在结算时 terminate() 收割。
  setInterval(() => {}, 2147483647);
} else {
  // grep 会话协议：见文件头消息流说明。
  parentPort.on('message', (message) => {
    if (message?.kind === 'grep-init') {
      grepInit(message);
    } else if (message?.kind === 'grep-file') {
      grepFile(message);
    } else if (message?.kind === 'grep-end') {
      const session = grepSession;
      grepSession = null;
      parentPort.postMessage({ ok: true, hits: session?.hits ?? [], skippedLong: session?.skippedLong ?? 0 });
    }
  });
}
