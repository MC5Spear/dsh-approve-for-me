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
import { readingSpansOf } from './syntax-reading-proofs.mjs';

/** 隔离机制的机制常量（与 lib/isolation.mjs 同值；本文件不导入项目模块，避免循环依赖）。 */
const PATTERN_MAX_BYTES = 8192;
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** 替换占位与替换增长预留（design §3.5.1：每输入字节至多一次 `[redacted]` 与零宽匹配边界）。 */
const REPLACEMENT = '[redacted]';
const REPLACEMENT_BYTES = Buffer.byteLength(REPLACEMENT, 'utf8');
/**
 * 位置映射的规模上限（盲审高危误放返修）：脱敏同时回传「送审文本 → 脱敏输入文本」的
 * 保留区间，供引文原文可追溯按**同一原始区间**核对。映射按替换次数线性增长；超过上限
 * 时放弃映射（只回传脱敏文本）——引用核验侧按不可追溯 fail-closed，绝不以原文任意处
 * 子串匹配顶替位置证明。
 */
const REDACTION_MAP_REPLACEMENTS_MAX = 8192;
const REDACTION_MAP_SEGMENTS_MAX = REDACTION_MAP_REPLACEMENTS_MAX * 2 + 2;

/**
 * 编译一份清单里的全部模式：非法项以 `null` 占位（保持与主线程规格下标对齐——命中回传的
 * 下标要映射回原模式）；合法项按用途整备标志——scan 去掉 `g`（test 不吃 lastIndex 状态）、
 * redact 保证 `g`（全局替换）。编译在本线程完成（design §3.5.1：主线程不编译、不试跑）。
 * `null` 不是「可跳过」：调用方（scanTask／redactTask）见 `null` 即整单失败（送审清单编译核验——
 * 不可执行规则不静默跳过，检查／脱敏按失败结算、原文不外送）。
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
  // 清单内任一规则编译失败（送审清单编译核验执行层保底）：该规则的检查从未执行，未命中结论
  // 覆盖不了它——整单按稳定码失败回传，不静默跳过单条继续（调用方按检查故障 fail-closed）。
  if (patterns.some((regex) => regex === null)) {
    return { ok: false, code: 'E_ISOLATION_PATTERN_INVALID', scannedBytes: 0 };
  }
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
 * 批量脱敏任务（design §3.5.1／§3.4.1）：整份清单在同一工作者内逐条目处理，跨条目从不
 * 拼接；替换增长预留按每输入字节至多一次 `[redacted]` 与零宽匹配边界数计算（≈ 11×输入
 * 字节），超预留或超单作业输出封顶即容量故障，不能无限拼接；内存占用受工作者资源上限约束。
 * 容量是**单条材料**的属性：某条超限只让该条按稳定码失败（不返回部分视图），同批其他条
 * 照常脱敏返回；整批失败只留给规则不可执行与通信／隔离故障。
 *
 * **同一原文坐标一次变换。** 每条规则都在不可变的条目原文上匹配，语法豁免跨度同样取自该
 * 原文；先按规则身份算出需要遮蔽的原文区间与零宽占位点，再合并为一份送审视图。前一条规则
 * 换掉多少字节都不再移动后一条规则的命中或豁免位置（旧实现逐次在已改写文本上替换）。
 * 命中边界落在代理对内部时向外扩到完整码点，产物不出现半个字符。
 *
 * 语法分支豁免（design §3.4.1 普通源码误拦修复）：带 `exemptable` 标记的默认键值／
 * Authorization 模式命中，其值部分（首个 `=`／`:` 分隔符之后）非空且完整落在证明跨度内
 * 时只排除该次命中——不排除同一处其他规则、字面值或其他命中。跨度随结果回传，主线程边界
 * 歧义判定同口径消费。
 * @param {{patterns: {source: string, flags: string, exemptable?: boolean}[],
 *   items: {id: unknown, text: string, language?: string}[]}} payload - 任务参数。
 * @returns {{ok: true, items: ({id: unknown, text: string, spans?: object[], map?: object[]}
 *   | {id: unknown, ok: false, code: 'E_ISOLATION_CAPACITY'})[],
 *   scannedBytes: number} | {ok: false, code: 'E_ISOLATION_PATTERN_INVALID',
 *   scannedBytes: number}} 批结果（成功条目与逐条容量失败条目按输入下标对齐）或规则不可
 *   执行稳定码。
 */
function redactTask(payload) {
  const patterns = compilePatterns(payload.patterns, 'redact');
  // 清单内任一规则编译失败（送审清单编译核验执行层保底）：整批按稳定码失败回传——静默跳过会按
  // 「已按成功脱敏」送出原文，这里必须整批占位（下游换固定占位与降级标记，缺项保留）。
  if (patterns.some((regex) => regex === null)) {
    return { ok: false, code: 'E_ISOLATION_PATTERN_INVALID', scannedBytes: 0 };
  }
  const exemptable = Array.isArray(payload.patterns)
    ? payload.patterns.map((spec) => spec?.exemptable === true)
    : [];
  const anyExemptable = exemptable.some((flag) => flag === true);
  const items = Array.isArray(payload.items) ? payload.items : [];
  const out = [];
  let scannedBytes = 0;
  for (const item of items) {
    const text = typeof item?.text === 'string' ? item.text : '';
    const textBytes = Buffer.byteLength(text, 'utf8');
    scannedBytes += textBytes;
    // 预留 = 输入字节 ＋ (字符数＋1)×替换占位字节（零宽匹配边界数＝字符数＋1）。
    const reserved = textBytes + (text.length + 1) * REPLACEMENT_BYTES;
    // 跨度计算仅在有可豁免模式时进行（无可豁免项时零白做功）；language 缺省＝无可信
    // 标注，按 ecmascript 完整文本证明保底（readingSpansOf 内部保守降级）。
    const spans = anyExemptable === true && text.length > 0
      ? readingSpansOf(text, typeof item?.language === 'string' ? item.language : undefined).spans
      : [];
    const plan = redactionPlanOf(text, patterns, exemptable, spans);
    const view = renderRedactionViewOf(text, plan, Math.min(reserved, OUTPUT_MAX_BYTES));
    if (view.over === true) {
      // 单条材料超限不牵连同批：该条只回稳定码（无部分视图），其余条目继续处理。
      out.push({ id: item?.id, ok: false, code: 'E_ISOLATION_CAPACITY' });
      continue;
    }
    out.push({
      id: item?.id,
      text: view.text,
      ...(spans.length > 0 ? { spans } : {}),
      // 保留区间映射只含实际保留的原文片段（插入占位是缺口，不出现在映射里）；追踪失败
      // （替换规模超上限／覆盖不连续）时缺席——引用核验侧按不可追溯 fail-closed。
      ...(view.map !== null ? { map: view.map } : {}),
    });
  }
  return { ok: true, items: out, scannedBytes };
}

/**
 * 命中区间的值部分是否完整落在读取表达式证明跨度内（语法分支豁免判据）。
 * @param {RegExpMatchArray} hit - 命中（`index` 与 `[0]`）。
 * @param {Array<{start: number, end: number}>} spans - 证明跨度（升序）。
 * @returns {boolean} 是否可豁免（保留原文）。
 */
function readingExemptionCoversOf(hit, spans) {
  if (Array.isArray(spans) !== true || spans.length === 0) return false;
  if (typeof hit?.[0] !== 'string' || hit[0].length === 0) return false;
  const hitStart = hit.index;
  const sepAt = hit[0].search(/[=:]/u);
  // 值起点＝分隔符后首个非空白（与键值模式 `\s*[=:]\s*` 及证明跨度起点同口径——
  // 分隔符后的空白不是值的一部分）。
  let valueAt = sepAt >= 0 ? sepAt + 1 : -1;
  if (valueAt > 0) {
    while (valueAt < hit[0].length && /\s/u.test(hit[0][valueAt]) === true) valueAt += 1;
  }
  // 值终点＝命中尾部剥掉终点符（`,;)]}` 与空白——值体字符类不排除这些字符、裸值分支
  // 会贪婪吞入；证明跨度的值表达式在终点符前结束，两侧按值表达式本体比对）。
  let valueEndAt = hit[0].length;
  while (valueEndAt > valueAt && /[,;)\]}\s]/u.test(hit[0][valueEndAt - 1]) === true) valueEndAt -= 1;
  const valueStart = valueAt > 0 && valueAt < hit[0].length ? hitStart + valueAt : -1;
  const valueEnd = hitStart + valueEndAt;
  return valueStart > 0 && valueStart < valueEnd
    && spans.some((span) => span.start <= valueStart && valueEnd <= span.end);
}

/** 高位／低位代理项判定（命中边界落在代理对内部时向外扩展）。 */
const isHighSurrogate = (ch) => ch !== undefined && ch >= '\uD800' && ch <= '\uDBFF';
const isLowSurrogate = (ch) => ch !== undefined && ch >= '\uDC00' && ch <= '\uDFFF';

/**
 * 一次变换的原始坐标计划（design §3.4.1「按原文坐标变换一次」）：每条规则都在同一条不可变
 * 原文上独立匹配，可豁免命中按原文证明跨度跳过；遮蔽用码元掩码合并（重叠即覆盖，保护更严
 * 者胜出），相邻但互不重叠的命中保留各自的占位（与逐次替换的替换次数一致）。零宽命中按
 * 原文位置记录占位次数；可豁免规则的零宽命中保持原文（改动前语义）。
 *
 * 掩码按 UTF-16 码元记录，只用于在原文上切片；规则匹配、证明跨度与遮/留判定全部取自同一条
 * 原文，因此不存在「前序替换改变后序坐标」的偏移。掩码不改变输出坐标合同：送审视图仍按
 * 原文保留片段生成位置映射，素材级 UTF-8 字节区间由调用方从同一条原文换算。
 * @param {string} text - 不可变原文。
 * @param {(RegExp | null)[]} patterns - 已编译的全局规则（与 `exemptable` 同下标）。
 * @param {boolean[]} exemptable - 规则是否带语法豁免标记（同下标）。
 * @param {Array<{start: number, end: number}>} spans - 原文证明跨度（升序）。
 * @returns {{mask: Uint8Array, cut: Uint8Array, insertions: Uint32Array}} 遮蔽码元掩码、
 *   相邻命中切点与零宽占位次数。
 */
function redactionPlanOf(text, patterns, exemptable, spans) {
  const mask = new Uint8Array(text.length);
  const cut = new Uint8Array(text.length + 1);
  const insertions = new Uint32Array(text.length + 1);
  for (let index = 0; index < patterns.length; index += 1) {
    const regex = patterns[index];
    if (regex === null) continue;
    const exempt = exemptable[index] === true;
    for (const hit of text.matchAll(regex)) {
      const matchStart = hit.index;
      const matchLength = hit[0].length;
      if (matchLength === 0) {
        if (exempt) continue;
        insertions[matchStart] += 1;
        continue;
      }
      if (exempt && readingExemptionCoversOf(hit, spans)) continue;
      let start = matchStart;
      let end = start + matchLength;
      // 无 u 标志的规则可能命中半个代理对：向外扩到完整码点，避免产物含孤立代理项。
      if (isHighSurrogate(text[start - 1]) && isLowSurrogate(text[start])) start -= 1;
      if (isHighSurrogate(text[end - 1]) && isLowSurrogate(text[end])) end += 1;
      mask.fill(1, start, end);
      // 同一规则的相邻命中各占一次替换：在命中终点切分，避免被掩码并成一段。
      if (end < text.length) cut[end] = 1;
    }
  }
  return { mask, cut, insertions };
}

/**
 * 由原始坐标计划渲染送审视图与位置映射（design §3.4.1）：保留片段按原文连续区间输出并
 * 进入映射，每次占位替换是映射缺口；零宽占位点是程序文本、同样不进映射。超过替换数／映射
 * 片段上限时只放弃映射（引用核验按不可追溯 fail-closed），视图仍按同一计划完整生成。
 * 输出增长边算边核：超过本次预留或单作业封顶立即返回 `over`，不再累积占位。
 * @param {string} text - 不可变原文。
 * @param {{mask: Uint8Array, cut: Uint8Array, insertions: Uint32Array}} plan - 原文计划。
 * @param {number} limit - 本条目输出字节上限（预留与单作业封顶取小）。
 * @returns {{over: true} | {over: false, text: string, map: object[]|null}} 视图与映射
 *   （映射缺失为 null）；超上限返回 `over`（不返回部分视图）。
 */
function renderRedactionViewOf(text, plan, limit) {
  const { mask, cut, insertions } = plan;
  const parts = [];
  const map = [];
  let outLength = 0;
  let projectedBytes = 0;
  let replacements = 0;
  let tracking = true;
  let over = false;
  /** 追加一段保留原文并记入映射；超上限即标记停止（不再追加后续事件）。 */
  const emitKept = (from, to) => {
    const piece = text.slice(from, to);
    parts.push(piece);
    projectedBytes += Buffer.byteLength(piece, 'utf8');
    if (tracking) {
      map.push({ start: outLength, end: outLength + piece.length, oStart: from });
      if (map.length > REDACTION_MAP_SEGMENTS_MAX) tracking = false;
    }
    outLength += piece.length;
    if (projectedBytes > limit) over = true;
  };
  /** 追加一次固定占位（映射缺口）；替换次数或增长超限按既有口径处理。 */
  const emitReplacement = () => {
    parts.push(REPLACEMENT);
    outLength += REPLACEMENT.length;
    projectedBytes += REPLACEMENT_BYTES;
    replacements += 1;
    if (tracking && replacements > REDACTION_MAP_REPLACEMENTS_MAX) tracking = false;
    if (projectedBytes > limit) over = true;
  };
  let at = 0;
  while (at < text.length && over !== true) {
    if (mask[at] === 1) {
      // 只在命中段起点插入零宽占位；严格落在其他命中内部的占位被遮蔽覆盖（不重复计）。
      const segmentStart = at === 0 || mask[at - 1] === 0 || cut[at] === 1;
      if (segmentStart) {
        for (let count = insertions[at]; count > 0; count -= 1) emitReplacement();
      }
      let end = at + 1;
      while (end < text.length && mask[end] === 1 && cut[end] !== 1) end += 1;
      emitReplacement();
      at = end;
      continue;
    }
    // 保留段在下一个遮蔽起点或零宽占位点前切开（占位是程序文本，不进映射）。
    for (let count = insertions[at]; count > 0; count -= 1) emitReplacement();
    let end = at + 1;
    while (end < text.length && mask[end] === 0 && insertions[end] === 0) end += 1;
    emitKept(at, end);
    at = end;
  }
  if (over !== true) {
    for (let count = insertions[text.length]; count > 0; count -= 1) emitReplacement();
  }
  if (over === true) return { over: true };
  return { over: false, text: parts.join(''), map: tracking ? map : null };
}

/**
 * 编译校验任务（送审清单编译核验编译移出主线程）：清单逐项只编译、不执行匹配——病态模式在编译
 * 期消耗的时间与栈只烧本线程，统一隔离执行器的时限到点 terminate() 收割。逐项结果与输入
 * 规格同长、同下标（`{ok, code?}`），任一项失败不吞并其他项的结论。
 * @param {{patterns: {source: string, flags: string}[]}} payload - 主线程归一后的规格清单。
 * @returns {{ok: true, items: {ok: boolean, code?: string}[], scannedBytes: number}} 逐项编译结果。
 */
function compileCheckTask(payload) {
  const specs = Array.isArray(payload?.patterns) ? payload.patterns : [];
  const items = specs.map((spec) => {
    if (typeof spec?.source !== 'string' || spec.source.length === 0
      || Buffer.byteLength(spec.source, 'utf8') > PATTERN_MAX_BYTES) {
      return { ok: false, code: 'E_ISOLATION_PATTERN_INVALID' };
    }
    try {
      new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
      return { ok: true };
    } catch {
      return { ok: false, code: 'E_ISOLATION_PATTERN_INVALID' };
    }
  });
  return { ok: true, items, scannedBytes: 0 };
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
    segmentedLong: 0,
    maxMatches: message.maxMatches,
    maxLineChars: message.maxLineChars,
  };
  parentPort.postMessage({ kind: 'grep-plan', kept, capped });
}

/**
 * 处理一个文件内容：NUL 判定（二进制不参与取证）、逐行匹配与超长行有界片段，
 * 回执当前命中总数（主线程据此在命中满额时停发剩余候选）。
 * 超长行（本地取证续页续查）不再整行跳过：正则在整个行上执行（工作者线程时限承接），命中时
 * 只回固定宽度的有界片段——以首个命中为锚、窗口 `maxLineChars`，片段两端以省略号
 * 标注；无命中如实不计（不是跳过造成）。窗口外可能还有未列出的命中，说明由主线程
 * 尾部统一给出；exec 异常时回退为跳过计数（不虚构片段）。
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
      try {
        session.regex.lastIndex = 0;
        const matched = session.regex.exec(line);
        if (matched === null) continue;
        const anchor = Math.max(0, matched.index - Math.floor(session.maxLineChars / 2));
        const window = line.slice(anchor, anchor + session.maxLineChars);
        session.segmentedLong += 1;
        const lead = anchor > 0 ? '…' : '';
        const tail = anchor + window.length < line.length ? '…' : '';
        // 行号＋视图偏移标识（design §3.4 有界变换和搜索：片段以该视图的行号与偏移标识；
        // 偏移是视图内字符位，非原文字节位——两空间不互换）。
        session.hits.push(`${message.abs}:${index + 1}+${anchor}: ${lead}${window}${tail}`);
      } catch {
        session.skippedLong += 1;
      }
      continue;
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
    } else if (workerData.iso === 'compile-check') {
      parentPort.postMessage(compileCheckTask(workerData));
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
      parentPort.postMessage({
        ok: true,
        hits: session?.hits ?? [],
        skippedLong: session?.skippedLong ?? 0,
        segmentedLong: session?.segmentedLong ?? 0,
      });
    }
  });
}
