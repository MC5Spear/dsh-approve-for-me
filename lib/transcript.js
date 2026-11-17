/**
 * dsh-approve-for-me — 命令回查与会话取材。
 *
 * 审批请求本身不带工具参数，因此真实命令要从会话日志回查。两种形态都覆盖：
 * 模型直接调用工具时命中 `tool/call` 的 `data.callId`（`arguments` 是 JSON 字符串）；
 * 代码模式下工具在 `run_code` 内派发，命中 `tool/code-dispatch-start` 的
 * `data.subCallId`（形如 `<callId>:code:<n>`，`arguments` 是对象）。
 * 取材与脱敏规则见 design §3.2；产物只是给审查器的证据文本，不写回会话。
 *
 * 脱敏执行分两道（design §3.5.1）：**隔离通道**是生产出口的正道——会话证据批量脱敏
 * （`collectContext` 整批）、单文本（`redactIsolated`）与字段级注入（`redactField`，永不拒绝、
 * 失败换固定占位）都在统一隔离执行器（lib/isolation.mjs）的工作者线程内编译与替换，主线程
 * 不编译、不试跑、不执行，病态模式烧工作者线程、由时限终止；失败（超时／通道故障／容量）
 * 不返回原文，该行换有界占位并落 `redaction-failed` 降级标记。trace 详情、审查摘要、历史
 * 工具与逃逸通知等生产出口都走隔离通道。`redact` 是**同步通道**：主线程同步替换，当前
 * 消费者是测试与未预脱敏直调方的同步注入钩子；带同形预扣（清单 ≤128 项、单项 ≤8192
 * 字节，越界项跳过）。同步通道在调用线程执行配置正则：同线程的 Promise／定时器超时不能
 * 抢占正在执行的同步替换，预扣的项数与长度上限也不保证回溯时间上界——未知或可配置的
 * 模式必须走隔离执行器（病态模式烧工作者线程、由时限终止）；直调本入口仅适用于调用方
 * 已能自行证明可接受的固定模式，不能接受该限制的消费点应改用 `redactField`。
 *
 * 事件读取用 `session.snapshotEvents()` 的无参同步读法一次取得全量数组；宿主签名
 * 另有分页形态 `snapshotEvents(fromSeq, toSeqExclusive)`，无参调用兼容。本读法的
 * 假设是「一次取全量、返回数组可倒序扫描」；宿主升级时重验该读法（design §3.2）。
 * @module dsh-approve-for-me/transcript
 */
import { isAbsolute, resolve } from 'node:path';
import { compilePattern } from './policy.js';
import { normalizePatternList, redactAll, redactionPlaceholder } from './isolation.mjs';
import { REDACTION_AMBIGUOUS } from './redaction-ambiguity.mjs';
import { verifyAgentInstructionsMessage } from './instruction-verify.js';
import { originalSessionIdentityOf } from './history-sources.js';
import { instructionFaceOf, isDelegatedHeader, isDelegationBriefSource, isDirectUserSource, kindBySource } from './history-sources.js';

/** 裸口令边界歧义的降级标记（design §4.6 降级词汇表，区别于执行失败的 {@link REDACTION_FAILED}），
 *  单一来源 re-export 自 `lib/redaction-ambiguity.mjs`：隔离通道命中歧义判据的行整行换
 *  `[redaction-unavailable:redaction-ambiguous]` 占位、行恒不完整（不计送达覆盖、不得作为
 *  依据、同一原文重读仍判歧义）。 */
export { REDACTION_AMBIGUOUS };

/** 截断标记形如 codex 的 `<truncated omitted_approx_tokens="N" />`；N 按字节数 / 4 估算。 */
const TRUNCATED_TEMPLATE = (approxTokens) => `<truncated omitted_approx_tokens="${approxTokens}" />`;

/** 纳入上下文的会话事件类型。 */
const CONTEXT_EVENT_TYPES = new Set([
  'request/header',
  'step/end',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'tool/code-dispatch-start',
  'tool/ptc-dispatch-start',
]);

/**
 * 来源标签词表（design §3.2 表／§7.5 不变块）：两语言逐字节一致的唯一权威，系统提示
 * （`lib/agent-texts.js` 证据处理段）按同一拼写引用，测试钉住两处不漂移。
 * `injectedPrefix` 是 `injected (<kind>):` 族的字面前缀（kind 原值回显）。
 * `workspaceInstructionsUnverified` 是工作区指令未通过逐文件核验时的如实标签：producer 仍为
 * agent-instructions，但不呈现为 AGENTS.md 可信授权（design §3.2.1 不按 producer 整类授权）。
 * `delegationBrief` 是委派会话初始派单正文的如实标签（design §3.2.1：rc.5 startLocal 以裸
 * `{kind:'user'}` 投递助手 prompt，不取得真人身份）；`pendingDelegationBrief` 是其待处理变体。
 */
export const SOURCE_LABELS = Object.freeze({
  user: 'user:',
  userQuestionReply: 'user (ask_user_question reply):',
  agentInstructions: 'user (AGENTS.md instructions):',
  workspaceInstructionsUnverified: 'injected (agent-instructions, unverified):',
  developer: 'developer:',
  delegationBrief: 'injected (delegation-brief):',
  pendingDelegationBrief: 'injected (delegation-brief, pending inbox):',
  injectedPrefix: 'injected (',
  sourceNotRecorded: 'injected (source not recorded):',
  // 待处理输入行（design §3.2.2 queue 行）：可信来源的排队消息按同族标签呈现，
  // 标签携带 pending inbox 标记——与已消费可信行分节不混淆，资格恒 unverified。
  pendingUser: 'user (pending inbox):',
  pendingUserQuestionReply: 'user (ask_user_question reply, pending inbox):',
  pendingAgentInstructions: 'user (AGENTS.md instructions, pending inbox):',
  pendingWorkspaceInstructionsUnverified: 'injected (agent-instructions, unverified, pending inbox):',
});

/** 可信授权来源的 `user/message` kind→行首标签（SOURCE_LABELS 的 kind 视图）。 */
const TRUSTED_USER_LABELS = new Map([
  ['user', SOURCE_LABELS.user],
  ['user-question-reply', SOURCE_LABELS.userQuestionReply],
  ['agent-instructions', SOURCE_LABELS.agentInstructions],
]);

/** `developer/message` 的行首标签（可信授权来源，正文取 `data.message.content` 的文本块）。 */
const DEVELOPER_LABEL = SOURCE_LABELS.developer;

/**
 * 允许资格标注（design §3.2.2 四值枚举）：两语言逐字节一致的协议枚举（不变块口径），
 * 拼写由采集代码持有、系统提示按同一词表引用（与 SOURCE_LABELS 同模式）。
 * `current-turn`＝宿主核验属当前动作轮次；`cross-turn-enabled`＝较早轮次且跨轮开关开启；
 * `history-only`＝较早轮次且开关关闭（仅理解与限制核对）；`unverified`＝轮次无法宿主核验。
 */
export const ELIGIBILITY_LABELS = Object.freeze({
  'current-turn': '[eligibility: current-turn]',
  'cross-turn-enabled': '[eligibility: cross-turn-enabled]',
  'history-only': '[eligibility: history-only]',
  unverified: '[eligibility: unverified]',
});

/** 允许资格四值闭集（design §3.2.2）。 */
export const ALLOW_ELIGIBILITY_VALUES = Object.freeze(['current-turn', 'cross-turn-enabled', 'history-only', 'unverified']);

/** 来源缺席或 `kind` 非字符串时的行首标签：不可信证据，不默认升级为真人授权。 */
const SOURCE_NOT_RECORDED_LABEL = SOURCE_LABELS.sourceNotRecorded;

/**
 * `user/message` 的行首来源标签（design §3.2 标签表）：可信四类之外的 kind 一律落
 * `injected (<kind>):` 一族——宿主 `MessageSourceMap` 是开放词表，不逐 kind 维护可信映射；
 * 本插件自身注入（`plugin:approve-for-me`）同按 injected 渲染，不得呈现为用户授权。
 * 工作区指令（kind=agent-instructions）**不按 kind 整类取 AGENTS.md 可信标签**（design
 * §3.2.1）：先做逐文件核验（结构化 changes＋正文 digest 比对，`lib/instruction-verify.js`
 * 与历史通道同源判据），通过才用可信标签，否则落未核验标签——正文自称来自 AGENTS.md
 * 不参与判定，自称真人不升级。
 * 委派会话（design §3.2.1 delegation-brief）：裸 `{kind:'user'}` 是上级助手的派单正文，
 * 落 `injected (delegation-brief):`；带 rpcId 的才是已核对真人直投（user 标签）；段身份
 * 不可证（null，统一分段原语的保守输出）时不按真人呈现——brief 形态按 injected 回显，
 * 直投身份由来源自身证明、仍取 user 标签。
 * @param {object} data - `user/message` 事件的 `data`（标签与核验都要读 `source` 与 `content`）。
 * @param {boolean | null} [delegated] - 所在段是否委派（§2.2 判据；null＝不可证；缺省主会话）。
 * @returns {string} 行首标签（含结尾冒号）。
 */
function userSourceLabel(data, delegated = false) {
  const kind = data?.source?.kind;
  if (typeof kind !== 'string') return SOURCE_NOT_RECORDED_LABEL;
  if (kind === 'agent-instructions') {
    // 片段资格按片段签发（design §3.2.1 闭集句）：含至少一个合格片段才取可信标签——
    // 标签描述事件级类别（与历史通道 kindBySource 同口径），片段级资格由行内片段清单
    // 标注（trustedRawRow），不因混合消息整行降级也不整行升级。
    const face = instructionFaceOf({ source: data.source, content: data?.content });
    return face !== null && face.anyQualified === true
      ? TRUSTED_USER_LABELS.get(kind)
      : SOURCE_LABELS.workspaceInstructionsUnverified;
  }
  if (kind === 'user' && delegated !== false) {
    if (delegated === true && isDelegationBriefSource(data.source, true)) return SOURCE_LABELS.delegationBrief;
    if (isDirectUserSource(data.source)) return TRUSTED_USER_LABELS.get(kind);
    // 委派／身份不可证段里的其余 user 形态：无法归入已核对生产路径，按 injected 回显。
    return `injected (${kind}):`;
  }
  const trusted = TRUSTED_USER_LABELS.get(kind);
  if (trusted !== undefined) return trusted;
  return `injected (${kind}):`;
}

/**
 * 单行归一（design §3.3）：CR、LF、U+2028、U+2029 与 U+0085 一律替换为两字符字面 `\n`。
 * 归一统一行分隔符的呈现：每个分隔符字符恰替换为一个字面（CRLF 呈现为两个连续字面），
 * 不合并、不丢弃、不截断；五类分隔符映射到同一字面，不保留原种类，归一不可逆。
 * 替换在行文本离开渲染函数时完成，先于 `</` 转义、脱敏与两级
 * 裁剪——由此证据文本的每个行首都由代码控制（来源标签或截断标记），正文里形似标签的
 * 文本只能落在行中、不构成新行。
 * @param {string} text - 渲染输出。
 * @returns {string} 单行文本。
 */
export function normalizeSingleLine(text) {
  return text.replace(/[\r\n\u2028\u2029\u0085]/gu, '\\n');
}

/** 代码模式派发事件的两代名（`code` 为旧名、`ptc` 为现名），两代都要认。 */
const DISPATCH_EVENT_SET = new Set(['tool/code-dispatch-start', 'tool/ptc-dispatch-start']);

/**
 * 把文本裁到名义字节预算内，保留首尾并插入截断标记。
 * 保留首尾而非只留头部：命令与结论常在尾部，只留头部会让审查器看不到关键信息。
 * 预算是名义值：截断标记完整保留、不为预算让步——极小正预算（标记自身超过预算）时输出
 * 为「≈2 字节正文＋完整标记」，可超 limitBytes；正常预算下标记远小于预算，不触本例外。
 * @param {string} text - 原始文本。
 * @param {number} limitBytes - 名义字节上限；非正数表示不裁。
 * @returns {{text: string, truncated: boolean, omittedBytes: number}} 裁剪结果。
 */
export function truncateKeepEnds(text, limitBytes) {
  const size = Buffer.byteLength(text, 'utf8');
  if (!Number.isFinite(limitBytes) || limitBytes <= 0 || size <= limitBytes) {
    return { text, truncated: false, omittedBytes: 0 };
  }
  const marker = TRUNCATED_TEMPLATE(Math.ceil((size - limitBytes) / 4));
  const budget = Math.max(2, limitBytes - Buffer.byteLength(marker, 'utf8'));
  const headBytes = Math.ceil(budget * 0.6);
  const tailBytes = Math.max(0, budget - headBytes);
  const head = sliceByBytes(text, headBytes, 'head');
  const tail = tailBytes > 0 ? sliceByBytes(text, tailBytes, 'tail') : '';
  return { text: `${head}${marker}${tail}`, truncated: true, omittedBytes: size - limitBytes };
}

/**
 * 按字节数从一端切字符串，避免切碎代理对。
 * @param {string} text - 原始文本。
 * @param {number} limitBytes - 字节上限。
 * @param {'head' | 'tail'} side - 从头部还是尾部取。
 * @returns {string} 切片。
 */
function sliceByBytes(text, limitBytes, side) {
  if (Buffer.byteLength(text, 'utf8') <= limitBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const chunk = side === 'head' ? text.slice(0, mid) : text.slice(text.length - mid);
    if (Buffer.byteLength(chunk, 'utf8') <= limitBytes) low = mid;
    else high = mid - 1;
  }
  // 代理对边界回退：切点落在代理对中间（前字符高代理、后字符低代理）时让出一码元，
  // 产物不含孤立代理项——预算恰含整对时二分自然停在整对之后，不进本分支。
  const splitsPair = (index) => index > 0 && index < text.length
    && /[\uD800-\uDBFF]/u.test(text[index - 1]) && /[\uDC00-\uDFFF]/u.test(text[index]);
  if (side === 'head') {
    if (splitsPair(low)) low -= 1;
    return text.slice(0, low);
  }
  if (splitsPair(text.length - low)) low -= 1;
  return text.slice(text.length - low);
}

/**
 * 按脱敏清单替换敏感片段（**同步通道**，design §3.5.1）。
 *
 * 主线程同步替换：正则编译与执行都发生在调用线程，没有工作者隔离与时限终止。统一预扣
 * 收窄清单——最多 `ISOLATION_LIMITS.LIST_MAX_ITEMS` 项、单项源 ≤8192 UTF-8 字节，
 * 越界项跳过不故障——但项数与长度上限不保证回溯时间上界；同线程的 Promise／定时器
 * 超时也不能抢占正在执行的同步替换，外层时限约束不了本函数的执行时间。未知或可配置的
 * 模式必须走隔离执行器；直调本同步入口仅适用于调用方已能自行证明可接受的固定模式。
 * 生产出口都走隔离通道（`redactIsolated`／`redactField`）；本函数服务测试与未预脱敏
 * 直调方的同步注入钩子，新代码需要脱敏时优先用隔离通道。
 * @param {string} text - 原始文本。
 * @param {readonly string[]} [patterns] - 正则源清单；空则原样返回。
 * @returns {string} 脱敏后的文本。
 */
export function redact(text, patterns) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const pattern of normalizePatternList(patterns).originals) {
    const compiled = compilePattern(pattern);
    if (compiled === undefined) continue;
    out = out.replace(new RegExp(compiled.source, compiled.flags.includes('g') ? compiled.flags : `${compiled.flags}g`), '[redacted]');
  }
  return out;
}

/**
 * 单条文本的隔离脱敏（design §3.5.1）：编译与替换在工作者内完成，失败不返回原文。
 * @param {string} text - 原始文本。
 * @param {readonly string[]} [patterns] - 正则源清单；空清单直接原样返回（不派发作业）。
 * @param {{budgetMs?: number, signal?: {aborted?: boolean}, correlation?: string}} [opts] - 预算与取消。
 * @returns {Promise<{ok: boolean, text?: string, code?: string}>} 成功带脱敏文本；失败只带稳定码。
 */
export async function redactIsolated(text, patterns, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) return { ok: true, text: '' };
  const result = await redactAll(
    { items: [{ id: 0, text }], patterns },
    { budgetMs: opts.budgetMs, signal: opts.signal, meta: { correlation: opts.correlation } },
  );
  return result.items[0];
}

/**
 * 单文本字段脱敏（隔离通道，design §3.5.1）：编译与替换在工作者内完成，**永不拒绝**——
 * 成功返回脱敏文本，失败（超时／通道故障／容量）返回固定占位、不返回原文。供 index.js
 * 侧字段级注入位换线：同步注入（`redact`）的异步替代，调用方拿到的一律是字符串，无需
 * 自行处理失败封套。
 * @param {string} text - 原始文本。
 * @param {readonly string[]} [patterns] - 正则源清单；空则原样返回（不派发作业）。
 * @param {{budgetMs?: number, signal?: {aborted?: boolean}, correlation?: string}} [opts] - 预算与取消。
 * @returns {Promise<string>} 脱敏后的文本；失败时为固定占位。
 */
export async function redactField(text, patterns, opts = {}) {
  const result = await redactIsolated(text, patterns, opts);
  if (result.ok === true) return result.text;
  return redactionPlaceholder(result.code);
}

/**
 * 批量文本字段脱敏（隔离通道，design §3.5.1／§3.2.4 送出边界页批）：**一次批量调用**，
 * 内部按 1 MiB 输入上限把条目分成若干串行隔离作业——条目不跨作业拆分（单条超限按容量
 * 失败换占位），作业共享同批截止与计量。逐条返回脱敏文本或固定占位（**永不拒绝、不
 * 返回原文**），输出按输入下标对齐、条目从不互相拼接。供历史工具返回前对本页入选条目
 * 一次批量脱敏——页内单批，不逐条派发无界并发作业。
 *
 * 返回值是 `texts` 数组（语义与下标对齐不变，只消费下标的既有调用方不受影响），另挂
 * 不可枚举属性 `rows`：与 texts 对齐的逐行 `{ok, code}` 数组（ok 行 `code` 为 undefined；
 * 边界歧义行 `code='redaction-ambiguous'`，执行失败行为对应隔离稳定码）——历史面覆盖
 * 记账三分（design §3.2.2）据此区分可补失败与永久歧义；经 `index.js` 的
 * `historyRedactBatch` 桥接原样透传（桥接只返回本函数结果，无需解构）。
 * @param {string[]} texts - 原始文本数组（空数组直接返回空数组，不派发作业）。
 * @param {readonly string[]} [patterns] - 清单（空则全量直通，不派发作业）。
 * @param {{budgetMs?: number, signal?: {aborted?: boolean}, correlation?: string}} [opts] - 预算与取消。
 * @returns {Promise<string[]>} 与输入对齐的脱敏（或占位）文本数组（挂 `rows` 逐行状态）。
 */
export async function redactBatchField(texts, patterns, opts = {}) {
  const list = Array.isArray(texts) ? texts : [];
  if (list.length === 0) return withRowStatuses([], []);
  const raws = list.map((text, index) => ({ id: index, text: typeof text === 'string' ? text : '' }));
  const { texts: safeTexts, oks, codes } = await redactLinesIsolated(raws, patterns, opts);
  return withRowStatuses(safeTexts, oks.map((ok, index) => ({ ok, code: codes[index] })));
}

/**
 * 给脱敏文本数组挂逐行状态（不可枚举属性：不进 JSON 序列化、不干扰浅拷贝消费方；
 * 批量通道透传面的向后兼容扩展，design §3.2.2）。
 * @param {string[]} texts - 对齐的脱敏（或占位）文本。
 * @param {{ok: boolean, code?: string}[]} rows - 对齐的逐行状态。
 * @returns {string[]} 挂好 `rows` 的同一数组。
 */
function withRowStatuses(texts, rows) {
  Object.defineProperty(texts, 'rows', { value: rows, enumerable: false, writable: false, configurable: true });
  return texts;
}

/**
 * 批量行的隔离脱敏收尾：逐行结果换占位或脱敏文本，逐行 ok/code 随行返回（任一行失败仍统一落
 * 降级标记供调用方去重——观察面是批级的，**行完整性是行级的**：失败只标记真正失败的行，
 * 同批好行不因别行失败而失完整，design §3.2.2 受裁剪/脱敏失败的是行、不是批）。
 * 输出按输入下标对齐；条目从不互相拼接。降级二分（design §3.2.2 三分记账）：`failed` 只计
 * **执行失败**（超时／通道故障／容量——可补，按缺失区间驱动重读）；边界歧义行
 * （code=`redaction-ambiguous`）单独落 `ambiguous`——永久不可补，不进缺失也不计覆盖。
 * @param {{id: number, text: string}[]} raws - 已转义的原始行。
 * @param {readonly string[]} patterns - 清单（空则全量直通）。
 * @param {{budgetMs?: number, signal?: object}} opts - 预算与取消。
 * @returns {Promise<{texts: string[], oks: boolean[], codes: (string|undefined)[], failed: boolean, ambiguous: boolean}>}
 *   脱敏（或占位）后的行数组、逐行成功旗标与稳定码；failed＝任一行执行失败、
 *   ambiguous＝任一行边界歧义（观察面标记用）。
 */
async function redactLinesIsolated(raws, patterns, opts) {
  const { items } = await redactAll({ items: raws, patterns }, opts);
  const texts = [];
  const oks = [];
  const codes = [];
  let failed = false;
  let ambiguous = false;
  raws.forEach((raw, index) => {
    const item = items[index];
    if (item?.ok === true) {
      texts.push(item.text);
      oks.push(true);
      codes.push(undefined);
      return;
    }
    // 失败不返回原文：有界占位说明该行未取得脱敏产物（design §3.5.1）。
    const code = item?.code;
    texts.push(redactionPlaceholder(code));
    oks.push(false);
    codes.push(code);
    if (code === REDACTION_AMBIGUOUS) ambiguous = true;
    else failed = true;
  });
  return { texts, oks, codes, failed, ambiguous };
}

/**
 * 读取会话事件快照：`snapshotEvents()` 的无参同步读法一次取得全量数组（design §3.2）。
 * 读取服务缺失、抛错或返回非数组时返回 `undefined`。
 * @param {{snapshotEvents?: () => readonly object[]} | undefined} session - 发起会话。
 * @returns {readonly object[] | undefined} 事件数组。
 */
export function readEvents(session) {
  if (session === undefined || typeof session.snapshotEvents !== 'function') return undefined;
  try {
    const events = session.snapshotEvents();
    return Array.isArray(events) ? events : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 按 `callId` 回查一次工具调用。
 *
 * 倒序扫描，两种形态都命中：`tool/call` 的 `data.callId`（模型直接调用）与
 * `tool/code-dispatch-start` 的 `data.subCallId`（代码模式下 `run_code` 内的派发）。
 * @param {{snapshotEvents?: () => readonly object[]} | undefined} session - 发起会话。
 * @param {string | undefined} callId - 审批请求的 `callId`。
 * @returns {object | undefined} 命中的事件 `data`。
 */
export function findToolCall(session, callId) {
  if (callId === undefined) return undefined;
  return findToolCallIn(readEvents(session), callId);
}

/**
 * 在既定事件数组内倒序回查工具调用参数（design §3.1）。
 * @param {readonly object[] | undefined} events - 事件快照。
 * @param {string} callId - 审批请求的 `callId`。
 * @returns {object | undefined} 命中的事件 `data`。
 */
function findToolCallIn(events, callId) {
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const data = event?.data;
    if (data === undefined || data === null) continue;
    if (event.type === 'tool/call' && data.callId === callId) return data;
    if (DISPATCH_EVENT_SET.has(event.type) && data.subCallId === callId) return data;
  }
  return undefined;
}

/**
 * 合法目录值：非空字符串且为绝对路径（`node:path` 平台默认判定，design §3.1）。
 * @param {unknown} value - 候选目录值。
 * @returns {string | undefined} 合法值原样返回；非法返回 `undefined`。
 */
function validDir(value) {
  return typeof value === 'string' && value.length > 0 && isAbsolute(value) ? value : undefined;
}

/**
 * 折叠会话当前目录（design §3.1）：在与回查同一次事件快照内倒序扫描，取最后一条
 * `working-directory/change` 事件的合法 `cwd`（非法值跳过该事件继续倒序）；无合法事件时
 * 取会话头 `header.cwd`（同一合法性判定）；再无则缺失。宿主目录服务以同一事件流维护会话
 * 投影——`header.cwd` 起步、`working-directory/change` 覆写、变更只追加事件不改会话头——
 * 本折叠与该投影在合法事件流下同义；宿主在投影为空时使用的部署回退目录对插件不可知，
 * 不以猜测值顶替。
 * @param {{header?: {cwd?: unknown}} | undefined} session - 发起会话。
 * @param {readonly object[] | undefined} events - 与回查共用的事件快照。
 * @returns {string | undefined} 会话当前目录。
 */
export function foldSessionCwd(session, events) {
  if (Array.isArray(events)) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== 'working-directory/change') continue;
      const cwd = validDir(event?.data?.cwd);
      if (cwd !== undefined) return cwd;
    }
  }
  return validDir(session?.header?.cwd);
}

/**
 * 按宿主 pwsh `resolveWorkdir` 同义规则折算实际执行目录（design §3.1）：`workdir` 是绝对
 * 路径时取原值；是相对路径且会话当前目录在场时取 `resolve(会话当前目录, workdir)`；
 * `workdir` 缺省、空串或非字符串时（宿主工具 schema 先行拒绝非字符串，执行不携带它）会话
 * 当前目录即执行目录；是相对路径而会话当前目录缺失时执行目录缺失，不伪造。`workdir` 来自
 * 被审参数、属不可信证据——折算只决定取证根的目录选择，不是权限来源。
 * @param {string | undefined} sessionCwd - 会话当前目录。
 * @param {unknown} workdir - 回查参数里的 `workdir`。
 * @returns {string | undefined} 实际执行目录。
 */
export function resolveExecutionDir(sessionCwd, workdir) {
  if (typeof workdir !== 'string' || workdir === '') return sessionCwd;
  if (isAbsolute(workdir)) return workdir;
  if (sessionCwd !== undefined) return resolve(sessionCwd, workdir);
  return undefined;
}

/**
 * 解析事件里的 `arguments`：`tool/call` 存 JSON 字符串，派发事件存对象。
 * @param {unknown} raw - 原始 `arguments`。
 * @returns {object | undefined} 解析后的对象。
 */
function parseArguments(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 回查一次审批请求对应的命令与目录（design §3.1 两级折算）。
 *
 * 事件快照一次读取，回查（`findToolCallIn`）与会话当前目录折叠（`foldSessionCwd`）共用同一
 * 快照；`cwd`＝实际执行目录（`resolveExecutionDir` 折算 `workdir`），`sessionCwd`＝会话当前
 * 目录（可取得时携带）。实际执行目录缺失记 `degraded=cwd`，会话当前目录缺失记
 * `degraded=session-cwd`（两者可并存）。
 * @param {{agent?: {session?: object}, callId?: string}} request - 审批请求。
 * @returns {{command?: string, cwd?: string, sessionCwd?: string, description?: string, arguments?: object, degraded: string[]}}
 *   回查不到工具调用时仍返回目录折算，并把 `command` 记入 `degraded`（读取异常内部已吞，本函数不返回 `null`）。
 */
export function locate(request) {
  const session = request?.agent?.session;
  const events = readEvents(session);
  const data = findToolCallIn(events, request?.callId);
  const sessionCwd = foldSessionCwd(session, events);
  const degraded = [];
  if (sessionCwd === undefined) degraded.push('session-cwd');
  const args = data === undefined ? undefined : parseArguments(data.arguments);
  const cwd = resolveExecutionDir(sessionCwd, args?.workdir);
  if (cwd === undefined) degraded.push('cwd');
  if (data === undefined) {
    // 命令回查不到不等于没有目录：`unknownSubject` 分支仍需要目录作证据。
    return { cwd, ...(sessionCwd !== undefined ? { sessionCwd } : {}), degraded: [...degraded, 'command'] };
  }
  const command = typeof args?.command === 'string' ? args.command : undefined;
  const description = typeof args?.description === 'string' ? args.description : undefined;
  if (args === undefined) degraded.push('command');
  return {
    command,
    cwd,
    ...(sessionCwd !== undefined ? { sessionCwd } : {}),
    description,
    arguments: args,
    degraded,
  };
}

/**
 * 把一条会话事件渲染成一行带角色前缀的文本；不相关事件返回 `undefined`。
 * @param {object} event - 会话事件。
 * @param {object} cfg - `context` 配置。
 * @param {boolean | null} [delegated] - 所在段是否委派（user 行标签按 delegation-brief 判据；null＝不可证）。
 * @returns {string | undefined} 单行文本。
 */
function renderEvent(event, cfg, delegated = false) {
  const data = event?.data;
  if (data === undefined || data === null) return undefined;
  switch (event.type) {
    case 'user/message':
      return `${userSourceLabel(data, delegated)} ${blocksText(data.content)}`;
    case 'developer/message':
      return `${DEVELOPER_LABEL} ${blocksText(data.message?.content)}`;
    case 'assistant/message':
      return `assistant: ${blocksText(data.message?.content)}`;
    case 'tool/call':
      return `tool ${data.name ?? '?'} call: ${data.arguments ?? ''}`;
    case 'tool/result':
      return cfg.includeToolResults === false ? undefined : `tool result: ${blocksText(data.message?.content)}`;
    case 'tool/code-dispatch-start':
    case 'tool/ptc-dispatch-start':
      return `tool ${data.name ?? '?'} dispatch: ${safeJson(data.arguments)}`;
    case 'step/end':
      return `step end (turn=${data.turn ?? '?'} step=${data.step ?? '?'})`;
    case 'request/header':
      return `request/header (${data.reason ?? 'snapshot'})`;
    default:
      return undefined;
  }
}

/**
 * 拼接内容块里的可见文本；reasoning 块不进上下文（design §3.2）。
 * @param {unknown} blocks - 内容块数组。
 * @returns {string} 文本。
 */
function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ');
}

/**
 * JSON 序列化失败时退回 `String(value)`：证据文本不值得为一次序列化抛错。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function safeJson(value) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 上下文采集降级标记：读取失败（接口缺失、抛错或返回非事件数组）标记 `transcript-read-failed`，
 * 会话上下文确实没取到，不与预算截断（`transcript-truncated`）混用同一标记（requirements §3.1 缺失须可辨认）。
 */
export const TRANSCRIPT_READ_FAILED = 'transcript-read-failed';
/** 封存捕获被共享账本拒绝的缺证标记（§3.2.5 步骤4/§3.6）：初始采集不得以活会话重读
 * 替代未计量、未封存的新观察——两路全空并如实落 material-scope-incomplete（该标记并入
 * 审查侧降级清单，进 settlementChecks 的 fixedVersion.reason 与 materialScope 覆盖结论）。 */
export const TRANSCRIPT_CAPTURE_REFUSED = 'material-scope-incomplete';
export const TRANSCRIPT_TRUNCATED = 'transcript-truncated';
/** 完整性标记（design §3.2.3）：五类省略与主动关闭状态的稳定 token。 */
export const ENTRIES_OMITTED = 'entries-omitted';
export const TRUSTED_ENTRIES_OMITTED = 'trusted-entries-omitted';
export const TRUSTED_BYTES_TRUNCATED = 'trusted-bytes-truncated';
export const TRANSCRIPT_DISABLED = 'transcript-disabled';
export const TRUSTED_DISABLED = 'trusted-disabled';
export const BACKFILL_FAILED = 'backfill-failed';
/** 待处理可信输入的条数上限（design §3.2.2 queue 行的呈现界：超出按最旧淘汰并标记省略）。 */
const PENDING_MAX_ENTRIES = 20;
/** 待处理输入条数省略标记（与可信路的 TRUSTED_ENTRIES_OMITTED 同口径，分节不混用）。 */
export const PENDING_ENTRIES_OMITTED = 'pending-entries-omitted';
/** 受限历史补取的页大小（design §3.2.4 机制常量）。 */
const BACKFILL_PAGE = 500;

/**
 * 判断事件是否属可信采集面（design §3.2.1）：`user/message` 且 `source.kind` 属可信三类，或
 * `developer/message`。只看宿主事件类型与结构化来源元数据，正文内容不参与判定——自称真人不升级。
 * 委派会话（design §3.2.1 delegation-brief）：裸 `{kind:'user'}` 是上级助手的派单正文，
 * 不进可信采集面；带 rpcId 的真人直投照常进（直投身份由来源自身证明）；段身份不可证
 * （null，统一分段原语的保守输出）时同样不按真人进——宁可漏一行，不冒充授权来源。
 * 注意「进可信采集面」≠「取得允许资格」，且资格分两层：行允许资格按轮次判定
 * （`allowEligibilityOf`：current-turn／cross-turn-enabled／history-only，轮次取不到才是
 * unverified），不因指令核验结果整行降级；agent-instructions 事件的行首标签与逐片段资格按
 * 逐文件核验结果单独判定（`lib/instruction-verify.js`：片段清单＋unverifiedReason——不
 * 合格片段不升级），不按 producer 整类授予 AGENTS.md 可信。
 * @param {object} event - 会话事件。
 * @param {boolean | null} [delegated] - 所在段是否委派（§2.2 判据；null＝不可证；缺省主会话）。
 * @returns {boolean} 是否属可信采集面。
 */
export function isTrustedEvent(event, delegated = false) {
  if (event?.type === 'developer/message') return true;
  if (event?.type !== 'user/message') return false;
  const kind = event?.data?.source?.kind;
  if (kind === 'user' && delegated !== false) {
    return isDirectUserSource(event.data.source);
  }
  return TRUSTED_USER_LABELS.has(kind);
}

/**
 * 工作区指令事件的判定面（design §3.2.1 两判定面／§3.2.4 判定与脱敏次序）：与历史通道
 * 共用 `instructionFaceOf` 单源产物——识别判定（sourceVerified）、逐片段资格（segments）、
 * 可指定片段路径（designatablePaths）。非 agent-instructions 事件返回 null。判定以
 * **未脱敏原文**为输入（采集行在脱敏批次之前构建），脱敏改写的正文 digest 必不符。
 * @param {object} event - 会话事件。
 * @returns {object | null} 判定面产物（见 `instructionFaceOf`）。
 */
function instructionFaceOfEvent(event) {
  if (event?.type !== 'user/message') return null;
  return instructionFaceOf({
    source: event?.data?.source,
    content: event?.data?.content,
    text: typeof event?.data?.text === 'string' ? event.data.text : undefined,
  });
}

/**
 * 工作区指令事件的未核验原因（design §3.2.1 逐片段资格）：非 agent-instructions 事件返回
 * undefined；识别判定不成立返回消息级原因 token；识别成立时返回**首个不合格片段**的原因
 * token（全部片段合格才 undefined）。与历史通道（`lib/history-sources.js` 的
 * `kindBySource`）共用同一判据，不做两套。供降级标记与行观测；行资格本身不再被消息级
 * 合取覆写（整行不再降 unverified——片段资格在引用粒度执行，design §3.2.1 闭集句）。
 * @param {object} event - 会话事件。
 * @returns {string | undefined} 未核验原因；全部片段合格或非指令事件为 undefined。
 */
export function instructionUnverifiedReasonOf(event) {
  const face = instructionFaceOfEvent(event);
  if (face === null) return undefined;
  if (face.sourceVerified !== true) {
    // 识别不成立：消息级结构原因（帧不可解析、配对不成立等）。
    return verifyAgentInstructionsMessage({
      source: event?.data?.source,
      blocks: event?.data?.content,
      text: typeof event?.data?.text === 'string' ? event.data.text : undefined,
    }).reason;
  }
  const failing = face.segments.find((segment) => segment.ok !== true);
  return failing === undefined ? undefined : failing.reason;
}

/**
 * 工作区指令事件的可指定片段路径清单（design §3.2.1 designated 第四件事）：与
 * {@link instructionUnverifiedReasonOf} 同一事件面、同一逐片段判据——designate 模式只跳过
 * AGENTS.md basename 判定，其余各项（scope、引导行、裁剪、唯一、转义还原、digest）逐项照常，
 * 通过的非 AGENTS.md 片段 originPath 在列。**不改变行资格**（该清单不是授权）；供
 * record_authorization_basis 的 designated 关联程序核对「片段 originPath 与 localRef 指向
 * 的路径同一」。非指令事件为空数组；判定以原始正文为输入（经脱敏改写的正文 digest 必
 * 不符，清单为空——如实不可指定）。
 * @param {object} event - 会话事件。
 * @returns {string[]} 可指定片段 originPath 清单。
 */
export function designatablePathsOf(event) {
  const face = instructionFaceOfEvent(event);
  return face === null ? [] : face.designatablePaths;
}

/**
 * 事件自带的安全整数（宿主核验数值通用判定）。
 * @param {unknown} value - 候选值。
 * @returns {number | undefined} 安全非负整数原值；其余 undefined。
 */
const safeCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * 折叠事件流中的轮次边界（design §3.2.2）：`turn/start` 与同轮 `turn/end` 配对构成完整
 * 边界；观察截止时仍未闭合的末轮以**开放边界**呈现（`open: true`，`endIdx` 取快照长度、
 * `endSeq` 缺席）——宿主已断言该轮开始且尚未结束，其后按追加序出现的事件属于该轮，这是
 * 宿主记录的结构事实，不是按正文或间隔的猜测。审查本身发生在开放轮内（审批请求对应的
 * 工具调用自带 `data.turn` 即该轮）：不把开放轮计入归属，会使发起本次任务的用户消息
 * 落在一切完整边界之外而恒判 unverified，默认配置（跨轮关闭）下同轮授权结构性不可采信
 * （requirements §3.1.4「当前轮授权默认可用」）。只有 `turn/end` 没有同轮 `turn/start`
 * 的孤立尾段仍不构成边界，落在其中的事件按无法定位处理。
 * @param {readonly object[]} events - 事件快照（宿主追加序）。
 * @returns {{turn: number, startIdx: number, endIdx: number, startSeq: number | undefined, endSeq: number | undefined, open?: boolean}[]}
 *   边界清单（流序，末尾可含一条开放边界）。
 */
export function turnBoundariesOf(events) {
  const boundaries = [];
  let open;
  const source = Array.isArray(events) ? events : [];
  source.forEach((event, index) => {
    if (event?.type === 'turn/start') {
      const turn = safeCount(event?.data?.turn);
      if (turn !== undefined) open = { turn, startIdx: index, startSeq: safeCount(event?.seq) };
      return;
    }
    if (event?.type === 'turn/end') {
      const turn = safeCount(event?.data?.turn);
      if (turn !== undefined && open !== undefined && open.turn === turn) {
        boundaries.push({ turn, startIdx: open.startIdx, endIdx: index, startSeq: open.startSeq, endSeq: safeCount(event?.seq) });
      }
      open = undefined;
    }
  });
  if (open !== undefined) boundaries.push({ turn: open.turn, startIdx: open.startIdx, endIdx: source.length, startSeq: open.startSeq, endSeq: undefined, open: true });
  return boundaries;
}

/**
 * 推导本次动作的当前轮次（宿主轮次核验，design §3.2.2）：优先取本次审批对应事件（`tool/call` 的
 * `data.callId`／派发事件的 `data.subCallId`）自带的 `data.turn`（runtime-capture 形态）；
 * 取不到时回退「观察截止前的末条边界」的 turn（完整边界优先，其后仍有未闭合 start 时取
 * 该开放轮——审查发生在开放轮内，这是宿主记录的进行中轮次）；再取不到为 null。
 * 不按消息数量、时间间隔或正文自述划分轮次（requirements §3.1.4）。
 * @param {readonly object[] | undefined} events - 事件快照。
 * @param {string | undefined} callId - 审批请求的 `callId`。
 * @returns {number | null} 当前轮次；无法宿主核验为 null。
 */
export function deriveCurrentTurn(events, callId) {
  if (!Array.isArray(events)) return null;
  const data = findToolCallIn(events, callId);
  const fromCall = safeCount(data?.turn);
  if (fromCall !== undefined) return fromCall;
  const boundaries = turnBoundariesOf(events);
  return boundaries.length > 0 ? boundaries[boundaries.length - 1].turn : null;
}

/**
 * 单条事件的宿主核验轮次：事件自带 `data.turn`（旧合成形态回退顶层 `turn`）优先；
 * 无自带轮次时按包含它的轮次边界定位（design §3.2.2，rc.5 的 `user/message` 无
 * `data.turn` 是宿主事实——定位依据是宿主记录的 turn 边界事件，不是正文或猜测；开放轮
 * 内的事件归属该轮，见 `turnBoundariesOf`）。`agent/inbox/spliced` 例外（design
 * §3.2.2 逐输入投影）：该事件正文载体是逐条插入消息，事件整体不取得轮次——落在开放
 * 轮区间不使插入消息取得该轮资格，事件自带 turn 也不是逐消息的消费证据；插入消息的
 * 轮次只能经消费关联定位（`consumedUserMessageAnchorsOf`：消息 id 与已落正文的
 * user/message 行关联、按该行轮次定位），未消费恒为 null。
 * @param {object} event - 事件。
 * @param {number} [index] - 事件在快照中的下标（窗口行可得；缺省按 seq 定位）。
 * @param {ReturnType<turnBoundariesOf>} [boundaries] - 预折叠边界表。
 * @returns {number | null} 轮次；无法定位为 null。
 */
export function turnOfEvent(event, index, boundaries = []) {
  if (event?.type === 'agent/inbox/spliced') return null;
  const own = safeCount(event?.data?.turn) ?? safeCount(event?.turn);
  if (own !== undefined) return own;
  const seq = safeCount(event?.seq);
  for (const boundary of boundaries) {
    if (index !== undefined) {
      if (index > boundary.startIdx && index < boundary.endIdx) return boundary.turn;
      continue;
    }
    if (boundary.open === true) {
      // 开放边界无 endSeq：快照截止前的末轮，seq 大于其 startSeq 即属于该轮（流序事实）。
      if (seq !== undefined && boundary.startSeq !== undefined && seq > boundary.startSeq) return boundary.turn;
      continue;
    }
    if (seq !== undefined && boundary.startSeq !== undefined && boundary.endSeq !== undefined
      && seq > boundary.startSeq && seq < boundary.endSeq) return boundary.turn;
  }
  return null;
}

/**
 * 消费关联查询面（design §3.2.2 待处理输入逐输入资格）：待处理插入消息的消费证据＝
 * 其消息 id 与快照中已落正文的 `user/message` 行的关联——该行存在即该消息已被某轮消费，
 * 其轮次按该行自身的宿主核验轮次定位（`turnOfEvent`，user/message 允许边界定位含开放轮）。
 * 同一 id 多次出现时以首条关联为准（首条即消费时点；后续重复不改变关联）。不解读正文、
 * 不按 seq 邻接或时间顺序猜测消费——无 id 关联的插入消息恒为未消费。
 * @param {readonly object[]} events - 事件快照（宿主追加序）。
 * @param {ReturnType<turnBoundariesOf>} [boundaries] - 预折叠边界表（缺省按快照重折叠）。
 * @returns {Map<string, {seq: number | undefined, turn: number | null}>} 消息 id → 关联行
 *   定位（seq 为关联行 seq；turn 为该行宿主核验轮次，无法定位为 null）。
 */
export function consumedUserMessageAnchorsOf(events, boundaries = undefined) {
  const source = Array.isArray(events) ? events : [];
  const bounds = Array.isArray(boundaries) ? boundaries : turnBoundariesOf(source);
  const anchors = new Map();
  source.forEach((event, index) => {
    if (event?.type !== 'user/message') return;
    const data = event?.data;
    const id = typeof data?.id === 'string' && data.id.length > 0 ? data.id
      : (typeof data?.message?.id === 'string' && data.message.id.length > 0 ? data.message.id : null);
    if (id === null || anchors.has(id)) return;
    anchors.set(id, {
      seq: Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : undefined,
      turn: turnOfEvent(event, index, bounds),
    });
  });
  return anchors;
}

/**
 * 允许资格判定（design §3.2.2）：行有宿主核验轮次且等于当前轮次为 `current-turn`；
 * 更早轮次按跨轮开关得 `cross-turn-enabled`（开）或 `history-only`（关）——后者仅作理解
 * 与限制核对、不能作为本次允许依据；无轮次、晚于当前轮次或当前轮次本身无法核验均为
 * `unverified`（不建立允许，requirements §3.1.4「不采用存在轮次疑义的允许」）。
 * @param {number | null} turn - 行的宿主核验轮次（null＝无法核验）。
 * @param {number | null} currentTurn - 本次动作的当前轮次（null＝无法核验）。
 * @param {boolean} allowCrossTurn - 跨轮授权开关（`authorization.allowCrossTurn`）。
 * @returns {'current-turn' | 'cross-turn-enabled' | 'history-only' | 'unverified'} 资格。
 */
export function allowEligibilityOf(turn, currentTurn, allowCrossTurn) {
  if (Number.isSafeInteger(currentTurn) !== true || Number.isSafeInteger(turn) !== true) return 'unverified';
  if (turn === currentTurn) return 'current-turn';
  if (turn < currentTurn) return allowCrossTurn === true ? 'cross-turn-enabled' : 'history-only';
  return 'unverified';
}

/**
 * 来源 scope 引用的资格判定（design §3.2.2「会话内轮次空间」）：委派来源是**独立会话
 * 日志**，其事件 turn 属来源会话的轮次空间，与发起会话 currentTurn 不存在数值可比性
 * ——current-turn 结构性不可达（当前动作不在来源会话的任何轮内），任何「来源事件
 * turn 对发起会话 currentTurn」的直接数值比较都是实现偏差。采用资格
 * （cross-turn-enabled）须同时满足：跨轮开关开启；到该 scope 的委派边已按 §3.2.3
 * 证明并带 provenTurn（派出轮，属来源会话轮次空间）；被引事件 turn 为安全整数且
 * 不晚于 provenTurn。不满足时按其义降级：turn 非安全整数＝`unverified`（轮次不可
 * 证）；其余（开关关闭、派出轮证不出——如 relay 边无轮次字段、事件晚于派出轮——按
 * 后续变更处理）＝`history-only`：ref 照常可读、用于限制／撤销核对与理解，不可作
 * 允许依据（依据登记回喂结构化错误并指明缺项）。
 * @param {number | null} turn - 被引事件的来源会话轮次（null＝不可证）。
 * @param {number | null} provenTurn - 已证明派出轮（null＝证不出）。
 * @param {boolean} allowCrossTurn - 跨轮授权开关（`authorization.allowCrossTurn`）。
 * @returns {'cross-turn-enabled' | 'history-only' | 'unverified'} 资格。
 */
export function sourceScopeEligibilityOf(turn, provenTurn, allowCrossTurn) {
  if (Number.isSafeInteger(turn) !== true) return 'unverified';
  if (allowCrossTurn !== true) return 'history-only';
  if (Number.isSafeInteger(provenTurn) !== true || turn > provenTurn) return 'history-only';
  return 'cross-turn-enabled';
}

/**
 * 资格的渲染标注（不变块枚举 token）。
 * @param {string} eligibility - 四值之一。
 * @returns {string} 标注片段（含前导空格）。
 */
export function eligibilityTagOf(eligibility) {
  const label = ELIGIBILITY_LABELS[eligibility];
  return label === undefined ? '' : ` ${label}`;
}

/**
 * 重放 `agent/inbox/spliced` 事件重建两份待处理清单（design §3.2.2 queue 行／§4.5 步骤2）：
 * 宿主把每次 inbox 变更（插入、替换、删除、取消、认领）都落成规范化 splice 事件，标准回放即得
 * 两份待处理清单（next-turn／next-step）的当前内容。条目保留消息本体、来源 kind、插入事件 seq
 * 与条目下标（inputIndex＝该消息在插入事件 `inserted[]` 数组中的下标，与历史视图逐输入展开
 * 同源，是三通道共用的逐输入定位），供有效性版本摘要、待处理输入投影与逐输入提供核验共用
 * 同一次回放（各消费面不做两套判定）。
 * @param {readonly object[] | undefined} events - 原始事件快照。
 * @returns {{'next-turn': object[], 'next-step': object[]}} 待处理条目清单（流序）；
 *   条目形如 `{ id, kind, target, seq, inputIndex, message }`（seq＝插入该消息的 splice
 *   事件 seq，缺失为 null；inputIndex＝inserted[] 数组下标）。
 */
function replayPendingInbox(events) {
  const lists = { 'next-turn': [], 'next-step': [] };
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'agent/inbox/spliced') continue;
    const data = event?.data;
    const target = data?.target === 'next-step' ? 'next-step' : data?.target === 'next-turn' ? 'next-turn' : null;
    if (target === null) continue;
    const start = Number.isSafeInteger(data?.start) && data.start >= 0 ? data.start : lists[target].length;
    const removed = Number.isSafeInteger(data?.removedCount) && data.removedCount >= 0 ? data.removedCount : 0;
    const inserted = Array.isArray(data?.inserted)
      ? data.inserted.map((message, inputIndex) => ({
        id: typeof message?.id === 'string' ? message.id : '?',
        kind: typeof message?.source?.kind === 'string' ? message.source.kind : '?',
        target,
        seq: Number.isFinite(event?.seq) ? event.seq : null,
        inputIndex,
        message,
      }))
      : [];
    lists[target] = [...lists[target].slice(0, start), ...inserted, ...lists[target].slice(start + removed)];
  }
  return lists;
}

/**
 * 折叠 `agent/inbox/spliced` 事件重建未消费输入投影摘要（design §4.5 步骤2）：产物是封存
 * 身份／来源投影（每条目 `id:kind`、两清单按队列序的 JSON 文本），不含消息正文，也不是
 * 正文哈希；随证据快照携带（兼容读取），供结算复核与 §8.2 投影复盘对照。固定范围封存后
 * 允许出口不再按版本比对作废重判（§3.2.5）；封存后到达的更正／撤销属后续请求材料。与
 * `pendingTrustedInputsOf` 共用同一次回放（`replayPendingInbox`）。
 * @param {readonly object[] | undefined} events - 原始事件快照。
 * @returns {string} 投影摘要（JSON 文本）。
 */
export function pendingInboxDigestOf(events) {
  const lists = replayPendingInbox(events);
  return JSON.stringify({
    'next-turn': lists['next-turn'].map((entry) => `${entry.id}:${entry.kind}`),
    'next-step': lists['next-step'].map((entry) => `${entry.id}:${entry.kind}`),
  });
}

/**
 * 待处理可信输入投影（design §3.2.2 queue 行）：回放 splice 后取两份清单里来源 kind 属可信
 * 三类的条目（next-turn 在前、next-step 在后，各自保持队列序）。正文与身份（消息 id、插入
 * 事件 seq、待处理目标）一并带出——允许前复核要让模型核对其中可能适用的限制／撤销，程序
 * 不猜它是否相关；资格恒 unverified，不建立本轮允许（design §3.2.1 splice 行）。
 * @param {readonly object[] | undefined} events - 原始事件快照。
 * @returns {{id: string, kind: string, target: string, seq: number | null, inputIndex: number,
 *   message: object}[]} 待处理可信输入条目（队列序；inputIndex＝插入事件 inserted[] 下标）。
 */
export function pendingTrustedInputsOf(events) {
  const lists = replayPendingInbox(events);
  return [...lists['next-turn'], ...lists['next-step']]
    .filter((entry) => TRUSTED_USER_LABELS.has(entry.kind));
}

/**
 * 事件快照的版本指纹（design §4.5 有效性版本；与 `lib/review-arguments.js` 装配期的
 * `evidenceVersionOf` 同式）：`sessionId@count:lastSeq`。seq 单调的追加日志里相同指纹即相同
 * 前缀；替换与重置先落新事件（lastSeq 变化）再可见。无 seq 事件按序位回退。
 * @param {readonly object[]} events - 事件快照。
 * @param {string | undefined} sessionId - 会话 id。
 * @returns {string} 指纹。
 */
export function evidenceVersionOf(events, sessionId) {
  const source = Array.isArray(events) ? events : [];
  const last = source.length > 0
    ? (Number.isSafeInteger(source[source.length - 1]?.seq) ? source[source.length - 1].seq : source.length - 1)
    : 0;
  return `${sessionId ?? '-'}@${source.length}:${last}`;
}

/**
 * 可信行渲染（design §3.2.1）：行首来源标签＋` [seq N]` 事件标识＋` [eligibility: …]` 允许资格
 * 标注＋消息原文，标签、标识与资格标注都由采集代码生成。seq 非有限数字时不附标识（省略范围
 * 的 seq 界限随之按未知处理）；资格标注由调用方按轮次核验计算传入（缺省不附标注）。
 * @param {object} event - 可信事件。
 * @param {string} [eligibility] - 允许资格（四值之一；缺省不标注）。
 * @returns {string} 单行文本（未归一/未转义/未脱敏）。
 */
function renderTrustedLine(event, eligibility, delegated = false) {
  const data = event?.data;
  const body = event?.type === 'developer/message' ? blocksText(data?.message?.content) : blocksText(data?.content);
  const label = event?.type === 'developer/message' ? DEVELOPER_LABEL : userSourceLabel(data, delegated);
  const tag = Number.isFinite(event?.seq) ? ` [seq ${event.seq}]` : '';
  return `${label}${tag}${eligibilityTagOf(eligibility)} ${body}`;
}

/**
 * 可信行的原始渲染（design §3.2.1/§3.5.1）：归一＋`</` 转义＋行首来源标签＋` [seq N]`＋资格
 * 标注，**不脱敏不裁剪**——脱敏并入 `collectContext` 的统一隔离批次（主线程不执行配置正则），
 * 裁剪在脱敏之后（先遮后截）。seq 非有限数字时按未知处理。
 * 工作区指令行按片段给出资格与原因（design §3.2.1 闭集句，整行不再以单值覆写资格）：
 * 行资格标注＝轮次资格（片段资格不随轮次拆分——一个消息的各片段同轮，§3.2.2）；片段
 * 清单（`segments`：序号、originPath、action、ok、change digest（contentSha1，§3.4
 * 内容对应比对基准）与原因）随行携带并在行内以
 * ` [segment N <path> ok|unverified:<原因>]` 标注，供模型按片段引用（引用粒度闭集由
 * record_authorization_basis 执行）；可指定片段路径（designated 关联程序核对面）同源携带。
 * 行首标签按「含至少一个合格片段」取可信标签（与历史通道类别同口径）。
 * 来源类别与识别判定投影（design §3.2.2 登记段：seq 引用与 ref 引用同判据）：`kind` 复用
 * `kindBySource` 同一映射产物（第三参传**原始载体** `{source, text, blocks}`、第四参传
 * `{delegated, source}` 委派上下文——与历史通道 historyViewOf 同构，不传判定面产物，也不做
 * 两套映射）；`sourceVerified` 对指令事件取判定面识别结论（识别成立而片段全不合格仍 true，
 * 与历史通道同口径），非指令事件无判定面，按类别正面映射回退（kind!=='unknown'）。指令
 * 身份旗标 `instruction` 恒随指令事件行在场（识别失败、片段清单为空的形态同样携带——
 * 片段清单缺席不得被读作「非指令事件」）。
 * @param {object} event - 可信事件。
 * @param {string} [eligibility] - 允许资格（四值之一；缺省不标注）。
 * @returns {{seq: number, type: string, escaped: string, eligibility: string | undefined,
 *   kind: string, sourceVerified: boolean, instruction?: true, unverifiedReason?: string,
 *   segments?: object[], designatablePaths?: string[]}} 原始行记录。
 */
function trustedRawRow(event, eligibility, delegated = false) {
  const face = instructionFaceOfEvent(event);
  const sourceKind = typeof event?.data?.source?.kind === 'string' ? event.data.source.kind : null;
  // 事件级来源类别（与历史 ref 通道同一映射产物）：kindBySource 消费原始载体与委派上下文；
  // 判定面产物（face）不含 {source,text} 原始形态，不得充当第三参——传入会使全部指令行
  // 误判 unknown。正文在 data.content 块时随载体转发（kindBySource 第三参已收 blocks）。
  const kind = kindBySource(
    event?.type,
    sourceKind,
    {
      source: event?.data?.source,
      ...(typeof event?.data?.text === 'string' ? { text: event.data.text } : {}),
      ...(Array.isArray(event?.data?.content) ? { blocks: event.data.content } : {}),
    },
    { delegated, source: event?.data?.source },
  );
  // 识别判定（§3.2.1 两判定面）：指令事件取判定面结论；非指令事件按类别回退——真人
  // user／developer 等类别即识别成立（与 history-tools 签发口径同式）。
  const sourceVerified = face === null ? kind !== 'unknown' : face.sourceVerified === true;
  const unverifiedReason = face === null
    ? undefined
    : instructionUnverifiedReasonOf(event);
  // 片段标注（仅指令事件）：逐片段资格与原因进呈现——资格在引用粒度执行，行级单值不再
  // 覆写（design §3.2.1「初始可信采集对指令消息按片段给出资格与原因」）。
  const segmentNote = face !== null && face.segments.length > 0
    ? face.segments.map((segment) => ` [segment ${segment.index} ${segment.path} ${segment.ok === true ? 'ok' : `unverified:${segment.reason ?? 'unqualified'}`}]`).join('')
    : '';
  const baseLine = renderTrustedLine(event, eligibility, delegated);
  const line = normalizeSingleLine(segmentNote.length > 0 ? `${baseLine}${segmentNote}` : baseLine);
  return {
    seq: Number.isFinite(event?.seq) ? event.seq : Number.NEGATIVE_INFINITY,
    type: event?.type,
    escaped: line.replace(/<\//gu, '<\\/'),
    ...(eligibility !== undefined ? { eligibility } : {}),
    // 来源类别／识别判定／指令身份投影（design §3.2.2 登记段）：seq 引用核验的同源输入。
    kind,
    sourceVerified,
    ...(face !== null ? { instruction: true } : {}),
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    ...(face !== null && face.segments.length > 0 ? { segments: face.segments.map((segment) => ({ ...segment })) } : {}),
    ...(face !== null && face.designatablePaths.length > 0 ? { designatablePaths: [...face.designatablePaths] } : {}),
  };
}

/** 待处理可信输入条目的行首标签映射（SOURCE_LABELS 的 pending kind 视图；与可信行同族不同标签）。 */
const PENDING_USER_LABELS = new Map([
  ['user', SOURCE_LABELS.pendingUser],
  ['user-question-reply', SOURCE_LABELS.pendingUserQuestionReply],
  ['agent-instructions', SOURCE_LABELS.pendingAgentInstructions],
]);

/**
 * 待处理可信输入条目的行首标签（design §3.2.2 queue 行）：与 `userSourceLabel` 同构——
 * agent-instructions 先逐文件核验（与历史通道同源判据），通过才用可信 pending 标签，否则落
 * 未核验 pending 标签；其余可信两类直取映射。标签携带 pending inbox 标记，与已消费可信行区分。
 * 委派会话（design §3.2.1 delegation-brief）：裸 `{kind:'user'}` 的排队消息按派单待处理
 * 标签如实呈现，不冒充真人；带 rpcId 的真人直投照常 user 标签；段身份不可证（null）
 * 时 brief 形态按 injected 回显、直投仍取 user 标签。
 * @param {{kind: string, message: object}} entry - `pendingTrustedInputsOf` 产出的条目。
 * @param {boolean | null} [delegated] - 所在段是否委派（§2.2 判据；null＝不可证）。
 * @returns {string} 行首标签（含结尾冒号）。
 */
function pendingSourceLabel(entry, delegated = false) {
  if (entry.kind === 'agent-instructions') {
    // 与已消费行同判据（design §3.2.1 闭集句）：含至少一个合格片段才用可信 pending 标签；
    // 消费前恒不建立授权（queue 行资格恒 unverified），标签只描述事件级类别。
    const face = instructionFaceOf({ source: entry.message?.source, content: entry.message?.content });
    return face !== null && face.anyQualified === true
      ? PENDING_USER_LABELS.get(entry.kind)
      : SOURCE_LABELS.pendingWorkspaceInstructionsUnverified;
  }
  if (entry.kind === 'user' && delegated !== false) {
    if (delegated === true && isDelegationBriefSource(entry.message?.source, true)) return SOURCE_LABELS.pendingDelegationBrief;
    if (isDirectUserSource(entry.message?.source) !== true) return `injected (${entry.kind}, pending inbox):`;
  }
  return PENDING_USER_LABELS.get(entry.kind) ?? SOURCE_LABELS.sourceNotRecorded;
}

/**
 * 待处理可信输入条目的核验未过原因（与 `instructionUnverifiedReasonOf` 同判据；其余条目 undefined）。
 * @param {{kind: string, message: object}} entry - 待处理条目。
 * @returns {string | undefined} 未核验原因 token。
 */
function pendingUnverifiedReasonOf(entry) {
  if (entry.kind !== 'agent-instructions') return undefined;
  const face = instructionFaceOf({ source: entry.message?.source, content: entry.message?.content });
  if (face === null) return undefined;
  if (face.sourceVerified !== true) {
    return verifyAgentInstructionsMessage({ source: entry.message?.source, blocks: entry.message?.content }).reason;
  }
  const failing = face.segments.find((segment) => segment.ok !== true);
  return failing === undefined ? undefined : failing.reason;
}

/**
 * 待处理可信输入行的原始渲染（design §3.2.2 queue 行）：归一＋`</` 转义＋行首 pending 标签＋
 * ` [seq N]`（插入事件定位）＋` [eligibility: unverified]`（待处理身份恒 unverified——不算本轮
 * 允许依据）＋` [pending id <消息id> → <目标>]`（design §3.2.1 splice 行「保留生产来源、消息 id
 * 和待处理目标」）＋消息原文。**不脱敏不裁剪**——与可信行同批进统一隔离脱敏批次（先遮后截）。
 * @param {{id: string, kind: string, target: string, seq: number | null, inputIndex?: number,
 *   message: object}} entry - 待处理条目（inputIndex＝插入事件 inserted[] 下标）。
 * @param {boolean | null} [delegated] - 所在段是否委派（§2.2 判据；null＝不可证；delegation-brief 标签）。
 * @returns {{seq: number, type: string, kind: string, messageId: string, target: string,
 *   inputIndex?: number, escaped: string, unverifiedReason?: string}} 原始行记录
 *   （inputIndex 仅在为安全整数时携带——防御形态缺席时省略字段，消费方按未提供处理，
 *   不退回 seq 级整事件豁免）。
 */
function pendingRawRow(entry, delegated = false) {
  const unverifiedReason = pendingUnverifiedReasonOf(entry);
  const label = pendingSourceLabel(entry, delegated);
  const tag = entry.seq !== null ? ` [seq ${entry.seq}]` : '';
  const identity = ` [pending id ${entry.id} → ${entry.target}]`;
  const body = blocksText(entry.message?.content);
  const line = `${label}${tag}${eligibilityTagOf('unverified')}${identity} ${body}`;
  return {
    seq: entry.seq ?? Number.NEGATIVE_INFINITY,
    type: 'agent/inbox/spliced',
    kind: entry.kind,
    messageId: entry.id,
    target: entry.target,
    ...(Number.isSafeInteger(entry.inputIndex) ? { inputIndex: entry.inputIndex } : {}),
    escaped: normalizeSingleLine(line).replace(/<\//gu, '<\\/'),
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
  };
}

/** 数字配置取值：非法或缺省回默认。 */
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);

/**
 * 读初始快照；失败（服务缺失、抛错、非数组）返回 `undefined`。
 */
function readSnapshot(session) {
  if (session === undefined || typeof session.snapshotEvents !== 'function') return undefined;
  let events;
  try {
    events = session.snapshotEvents();
  } catch {
    return undefined;
  }
  return Array.isArray(events) ? events : undefined;
}

/**
 * 省略范围说明：计数＋seq 界限（可辨认为已知或未知，design §3.2.3）。
 * @returns {{count: number, oldestSeq?: number, newestSeq?: number, known: boolean, knownCount: boolean}}
 */
function omissionInfo(count, oldestSeq, newestSeq, sawSeqless) {
  const known = count > 0 && oldestSeq !== undefined && newestSeq !== undefined && sawSeqless !== true;
  return {
    count,
    ...(known ? { oldestSeq, newestSeq } : {}),
    known,
    knownCount: true,
  };
}

/**
 * 受限历史补取（design §3.2.4）：从初始可信窗口下界向前翻页，只取可信事件。每页前复核装配
 * 截止与中止信号——到点即停（结果随装配超时/取消由 gate 弃置，不结算后继续收集）。页请求用
 * 非负半开区间：宿主 `snapshotEvents(from,to)` 最终按 `Array.slice` 语义取区间，负起点会被
 * 解释为从日志尾部倒数而不是 seq 下界，起点一律钳到 0、翻到 0 即为日志起点（design §3.2.4）。
 * 补取上限只认用户层显式旧值（§6.1「字段缺席不材料化旧默认」——归一层的 4/2000/40 默认不
 * 作为兼容上限钳住翻页；上限缺席时页推进只受页大小、装配截止与共享账本 scannedEvents 计量
 * 约束）。补取扫描量经 `guard.budget`（§3.6 共享账本，随请求入口创建）实时预扣结清：每页
 * 请求前按区间跨度预扣 scannedEvents、页毕按区间内实收事件数结清，预扣被拒即停止该页、按
 * exhausted 如实登记（design §3.6「账本创建时机」——采集从第一项工作起经同一账本，不由
 * 审查入口事后补记）。显式 0 仍按旧语义关闭补取。宿主不按区间返回
 * （返回非空但区间内为空且页里还有更早事件）视同补取失败。
 * @param {{snapshotEvents?: Function} | undefined} session - 发起会话。
 * @param {number} anchorSeq - 初始窗口下界 seq。
 * @param {object} cfg - `context` 配置（归一层；旧补取键的 0 只能来自显式写入）。
 * @param {{deadlineAt?: number, signal?: {aborted?: boolean}, budget?: object}} [guard] - 装配预算
 *   护栏：截止与中止信号每页前复核；`budget` 为共享账本（可缺省——直调／无租约形态下补取
 *   不计量，生产路径恒在场）。
 * @param {string[]} degraded - 降级标记清单。
 * @param {{calls?: number, scannedEvents?: number, returnedEntries?: number}} [legacy] - 用户层
 *   显式旧补取正数的兼容上限（`migration.legacyHistoryCaps`；未提供时按 cfg 在场键值当显式——
 *   直调／测试把字面键当显式配置）。
 * @param {ReturnType<typeof turnBoundariesOf>} [boundaries] - 轮次边界表（补取行按 seq 定位轮次，含开放边界）。
 * @param {number | null} [currentTurn] - 本次动作当前轮次（资格判定基准）。
 * @param {boolean} [allowCrossTurn] - 跨轮授权开关。
 * @param {(seq: number) => boolean | null} [delegatedOf] - 原始会话身份分段的每事件查询
 *   （design §3.2.1 统一分段：标记表在初始快照上一次折叠，补取翻页复用同一张表；
 *   缺省回退本会话头单一旗标——直调兼容形态，不构成 fork 日志的正确判据）。
 * @returns {{outcome: string, calls: number, scanned: number, added: number}} 补取结局与用量。
 */
function backfillTrusted(session, anchorSeq, cfg, guard, degraded, legacy, boundaries = [], currentTurn = null, allowCrossTurn = false, delegatedOf = undefined) {
  const explicitOf = (key, capKey) => {
    if (legacy !== undefined) return legacy[capKey];
    return finiteOr(cfg?.[key], undefined);
  };
  // 委派会话上下文（design §3.2.1 统一分段）：补取行与初始窗口同判据——按事件所在段的
  // 原始会话身份判定（继承前缀不按真人进可信补取面），带 rpcId 的真人直投照常。
  const segmentDelegatedOf = delegatedOf ?? (() => isDelegatedHeader(session?.header));
  // 归一层默认全为正数：旧键取 0 只能来自用户层显式写入——0 仍＝补取按配置关闭。
  if (cfg?.backfillMaxCalls === 0 || cfg?.backfillMaxScanEvents === 0 || cfg?.backfillMaxEntries === 0) {
    return { outcome: 'disabled', calls: 0, scanned: 0, added: 0, rows: [] };
  }
  const maxCalls = explicitOf('backfillMaxCalls', 'calls');
  const maxScan = explicitOf('backfillMaxScanEvents', 'scannedEvents');
  const maxAdd = explicitOf('backfillMaxEntries', 'returnedEntries');
  const rows = [];
  let calls = 0;
  let scanned = 0;
  let toExclusive = anchorSeq;
  const stop = () => ({ outcome: 'exhausted', calls, scanned, added: rows.length, rows });
  const reachedStart = () => ({ outcome: rows.length > 0 ? 'ok' : 'no-match', calls, scanned, added: rows.length, rows });
  const underCap = (used, cap) => cap === undefined || used < cap;
  while (underCap(calls, maxCalls) && underCap(scanned, maxScan) && underCap(rows.length, maxAdd)) {
    if ((Number.isFinite(guard?.deadlineAt) && Date.now() >= guard.deadlineAt) || guard?.signal?.aborted === true) return stop();
    if (toExclusive <= 0) return reachedStart();
    // 非负半开区间：span 同时受页大小、剩余扫描预算（在界时）与剩余区间收缩，保证 fromSeq ≥ 0 且每轮向前推进。
    const span = Math.min(BACKFILL_PAGE, maxScan === undefined ? toExclusive : maxScan - scanned, toExclusive);
    // 共享账本实时预扣（design §3.6 预扣语义、账本创建时机）：页请求前按区间跨度预扣
    // scannedEvents——预扣被拒即停止该页（到界停止新增工作），标记与未完成原因经账本
    // exhaust 登记、随降级清单可观测；该页不请求、不计数。
    const budgetOfPage = guard?.budget;
    if (budgetOfPage !== undefined && budgetOfPage !== null) {
      let reservedScan;
      try {
        reservedScan = budgetOfPage.reserve('scannedEvents', span);
      } catch {
        reservedScan = undefined;
      }
      if (reservedScan !== undefined && reservedScan.ok !== true) {
        degraded.push('budget-exhausted:scannedEvents');
        try {
          budgetOfPage.exhaust('budget-exhausted:scannedEvents');
        } catch { /* 计量通道故障不改变补取收敛 */ }
        return stop();
      }
    }
    const fromSeq = toExclusive - span;
    calls += 1;
    let page;
    try {
      page = session.snapshotEvents(fromSeq, toExclusive);
    } catch {
      degraded.push(BACKFILL_FAILED);
      try {
        budgetOfPage?.settle?.('scannedEvents', 0);
      } catch { /* 预扣清理失败不影响失败收敛 */ }
      return { outcome: 'failed', calls, scanned, added: rows.length, rows };
    }
    if (!Array.isArray(page)) {
      degraded.push(BACKFILL_FAILED);
      try {
        budgetOfPage?.settle?.('scannedEvents', 0);
      } catch { /* 预扣清理失败不影响失败收敛 */ }
      return { outcome: 'failed', calls, scanned, added: rows.length, rows };
    }
    const inRange = page.filter((event) => Number.isFinite(event?.seq) && event.seq >= fromSeq && event.seq < toExclusive);
    // 页毕结清：预扣按实收折算落账（整项清空、单值结清），后续页从净基准续扣；结清越界
    // 由账本如实返回（不回裁、不在此改判补取结局——本页结果仍可用）。
    try {
      budgetOfPage?.settle?.('scannedEvents', inRange.length);
    } catch { /* 计量通道故障不改变补取 */ }
    if (inRange.length === 0) {
      // 区间内为空的页分两类：页里还有更早（< from）事件＝宿主不按区间响应且更早事件不可达，
      // 按补取失败收敛；页里没有更早事件＝下方无更多事件，同翻到日志起点收敛（无参快照假身
      // 即此形态，靠区间过滤拦截假身返回的已覆盖事件）。
      const hasBelow = page.some((event) => Number.isFinite(event?.seq) && event.seq < fromSeq);
      if (hasBelow) {
        degraded.push(BACKFILL_FAILED);
        return { outcome: 'failed', calls, scanned, added: rows.length, rows };
      }
      return reachedStart();
    }
    scanned += inRange.length;
    for (let index = inRange.length - 1; index >= 0 && underCap(rows.length, maxAdd); index -= 1) {
      const event = inRange[index];
      // 原始行收集（design §3.5.1）：脱敏并入采集层的统一隔离批次，本函数保持同步分页与护栏复核。
      // 补取行无全局下标，轮次按 seq 对照边界表定位（design §3.2.2）；段身份同样按 seq 查
      // 初始快照折叠的统一分段表（design §3.2.1）。
      const segmentDelegated = segmentDelegatedOf(event.seq);
      if (isTrustedEvent(event, segmentDelegated)) rows.push(trustedRawRow(event, allowEligibilityOf(turnOfEvent(event, undefined, boundaries), currentTurn, allowCrossTurn), segmentDelegated));
    }
    toExclusive = fromSeq;
    // 翻到 seq 0 且本页事件全部处理完（纳入条数未提前截断本页）才是真正覆盖到起点；
    // 页内因预算止步时由循环条件按 exhausted 收敛，不误报 ok。
    if (fromSeq === 0 && underCap(rows.length, maxAdd)) return reachedStart();
  }
  return stop();
}

/** 脱敏批次失败的降级标记（design §3.5.1：失败行换有界占位，不返回原文）。 */
export const REDACTION_FAILED = 'redaction-failed';

/** 无护栏调用方的脱敏批次默认预算（毫秒）：宿主回退入口无装配截止时的保守上限。 */
const REDACTION_BUDGET_DEFAULT_MS = 10000;

/**
 * 双路上下文采集（design §3.2/§3.2.1–3.2.4）：一次无参快照分两路——可信任务与授权上下文只取
 * 可信来源事件（初始窗口 `trustedMaxEntries` 条）；近期执行证据按执行事件计数取窗口（可信来源
 * 事件照常呈现但不占 `maxEntries` 名额）。可信条数上限排除较早事件时执行受限历史补取
 * （分页快照向前翻页——封存捕获成功时翻的是封存拷贝，与宿主租约脱钩），并入后按
 * `trustedMaxBytes` 淘汰最旧。所有渲染先归一、再 `</` 转义、
 * 后脱敏、末裁剪；完整性标记进 `degraded` 供审计与记录，说明行由提示装配按字典渲染。
 *
 * 第三路（design §3.2.2 queue 行）是待处理可信输入：回放 `agent/inbox/spliced` 取两份待处理
 * 清单里可信三类的消息正文，作为 `pending` 分节带出（不占可信名额、不受可信字节淘汰；资格恒
 * unverified）——审查中 queue 的限制／撤销在允许前对模型可见，程序不猜它是否相关。
 *
 * 脱敏是**隔离批次**（design §3.5.1）：三路的全部原始行并成一个批次交统一隔离执行器，在工作者
 * 线程内编译与替换——主线程不编译、不试跑、不执行配置正则；批次预算取装配截止的剩余时间（无
 * 护栏时用固定默认值）。任一行失败时该行换有界占位（不返回原文）并落 `redaction-failed`
 * 降级标记；裁剪始终在脱敏之后（先遮后截）。本函数因此是异步的——调用方是审查任务体的
 * 封存段（`lib/index.js` 的证据装配，§3.2.5：事实面预取与初始提取在武装的审查预算内执行），
 * gate 的装配竞速段（§4.3）不触碰本函数。
 * @param {{snapshotEvents?: Function} | undefined} session - 发起会话。
 * @param {object} cfg - `context` 配置。
 * @param {{deadlineAt?: number, signal?: {aborted?: boolean}, budget?: object, captureRefused?: boolean}} [guard] - 装配预算护栏
 *   （补取每页前复核并透传 `budget` 供 scannedEvents 实时预扣；截止同时是脱敏批次预算）；
 *   `captureRefused=true`＝封存层判定本会话捕获被共享账本拒绝（§3.2.5 步骤4 缺证形态）——
 *   全程不触碰会话快照，两路全空＋material-scope-incomplete 标记返回。
 * @param {{calls?: number, scannedEvents?: number, returnedEntries?: number}} [legacy] - 用户层
 *   显式旧补取正数的兼容上限（§6.1：字段缺席不材料化旧默认；生产路径传
 *   `migration.legacyHistoryCaps`，未提供时按 cfg 在场键值当显式——直调／测试形态）。
 * @param {{callId?: string, allowCrossTurn?: boolean, headerOf?: Function}} [turnMeta] - 轮次核验入参：`callId` 用于
 *   定位本次审批事件自带的 `data.turn`（宿主轮次核验），`allowCrossTurn` 为跨轮授权开关
 *   （design §3.2.2）；两项决定可信行的 `[eligibility: …]` 资格标注与结构化 `trusted.rows`。
 *   `headerOf` 是会话头查询（sessionId → 头），供原始会话身份分段（design §3.2.1 统一分段）
 *   逐层上数 fork 继承段的归属会话；缺席＝上级头不可观察，继承段身份按不可证（保守 null）处理。
 * @returns {Promise<{execution: object, trusted: object, pending: object, backfill: object, degraded: string[], currentTurn: number | null, captureRefused?: boolean}>} 采集结果
 *   （captureRefused＝封存捕获被拒的缺证旗标，随降级标记 material-scope-incomplete 一并返回）。
 */
export async function collectContext(session, cfg, guard = {}, legacy, turnMeta = {}) {
  const degraded = [];
  const maxEntries = finiteOr(cfg?.maxEntries, 40);
  const trustedMaxEntries = finiteOr(cfg?.trustedMaxEntries, 20);
  const trustedMaxBytes = finiteOr(cfg?.trustedMaxBytes, 8192);
  const maxEntryBytes = finiteOr(cfg?.maxEntryBytes, 4096);
  const maxTranscriptBytes = finiteOr(cfg?.maxTranscriptBytes, 24576);
  const emptyExecution = { text: '', entries: 0, truncated: false };
  if (maxEntries === 0) {
    // 总开关（design §3.2）：判定先于读取与服务检查——两路全关、不补取，主动关闭有专属标记。
    degraded.push(TRANSCRIPT_DISABLED);
    return { execution: emptyExecution, trusted: { text: '', entries: 0, disabled: true }, backfill: { outcome: 'none' }, degraded, transcriptDisabled: true };
  }
  if (guard.captureRefused === true) {
    // 封存捕获被共享账本拒绝（§3.2.5 步骤4/§3.6）：不触碰会话快照——不得以活会话重读
    // 替代未计量、未封存的新观察。初始采集按缺证处理：两路全空＋稳定标记，不冒充
    // 「会话本无事件」（区别于读取失败的 transcript-read-failed——读取并未失败，是
    // 捕获被拒）；captureRefused 旗标供证据说明行渲染预算到界语义。
    degraded.push(TRANSCRIPT_CAPTURE_REFUSED);
    return { execution: emptyExecution, trusted: { text: '', entries: 0 }, backfill: { outcome: 'none' }, degraded, captureRefused: true, currentTurn: null };
  }
  const events = readSnapshot(session);
  if (events === undefined) {
    // 初始采集只有一次快照读取，读取失败是两段共用的状态（design §3.2），也不触发补取。
    degraded.push(TRANSCRIPT_READ_FAILED);
    return { execution: emptyExecution, trusted: { text: '', entries: 0 }, backfill: { outcome: 'none' }, degraded, readFailed: true, currentTurn: null };
  }

  // —— 轮次核验（design §3.2.2）：当前动作轮次与完整边界表在同一次快照上推导 ——
  const currentTurn = deriveCurrentTurn(events, turnMeta.callId);
  const boundaries = turnBoundariesOf(events);
  const allowCrossTurn = turnMeta.allowCrossTurn === true;
  const eligibilityOf = (event, index) => allowEligibilityOf(turnOfEvent(event, index, boundaries), currentTurn, allowCrossTurn);
  // —— 原始会话身份分段（design §3.2.1 统一分段，单源原语）：标记表在本次快照上一次
  // 折叠（`session/end-seed`＋`data.inherited===true`＝fork 继承截断），供初始可信窗口、
  // 执行证据行、待处理输入与受限补取翻页共用；上级会话头经 turnMeta.headerOf 逐层上数
  // （缺席＝不可观察＝该段身份不可证，保守 null）。不再从当前会话头取单一委派旗标——
  // fork 继承前缀的派单正文不因当前头非委派而误判真人（继承污染来源）。
  const segmentMarkers = [];
  for (const event of events) {
    if (event?.type === 'session/end-seed' && event?.data?.inherited === true
      && Number.isSafeInteger(event?.seq)) segmentMarkers.push(event.seq);
  }
  const delegatedOf = originalSessionIdentityOf({
    markers: segmentMarkers,
    ownHeader: session?.header,
    headerOf: typeof turnMeta.headerOf === 'function' ? turnMeta.headerOf : undefined,
  }).delegatedContextOf;

  // —— 可信路（design §3.2.1/§3.2.2）：原始行收集（归一＋转义，不脱敏不裁剪）——
  let trustedRows = [];
  let backfill = { outcome: 'none', calls: 0, scanned: 0, added: 0 };
  let trustedDisabled = false;
  let omittedInfo;
  let totalTrusted = 0;
  if (trustedMaxEntries === 0) {
    degraded.push(TRUSTED_DISABLED);
    trustedDisabled = true;
  } else {
    const windowRows = [];
    let omittedCount = 0;
    let omittedOldestSeq;
    let omittedNewestSeq;
    let omittedSeqless = false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!isTrustedEvent(event, delegatedOf(event?.seq))) continue;
      totalTrusted += 1;
      if (windowRows.length < trustedMaxEntries) {
        windowRows.push(trustedRawRow(event, eligibilityOf(event, index), delegatedOf(event?.seq)));
        continue;
      }
      omittedCount += 1;
      if (Number.isFinite(event?.seq)) {
        if (omittedNewestSeq === undefined) omittedNewestSeq = event.seq;
        omittedOldestSeq = event.seq;
      } else {
        omittedSeqless = true;
      }
    }
    trustedRows = windowRows;
    if (omittedCount > 0) {
      // 受限补取（design §3.2.4）：确定性触发——存在条数省略即补；无 seq 锚点时无法定位，不补。
      const anchorSeq = windowRows.length > 0 ? windowRows[windowRows.length - 1].seq : undefined;
      if (anchorSeq !== Number.NEGATIVE_INFINITY && Number.isFinite(anchorSeq)) {
        const result = backfillTrusted(session, anchorSeq, cfg ?? {}, guard, degraded, legacy, boundaries, currentTurn, allowCrossTurn, delegatedOf);
        backfill = { outcome: result.outcome, calls: result.calls, scanned: result.scanned, added: result.added };
        if (result.rows.length > 0) trustedRows = windowRows.concat(result.rows);
      }
    }
    // 工作区指令未核验降级标记（design §3.2.1）：逐事件核验失败（含核验面缺失）按原因 token
    // 计入 degraded，原因可观测；同原因只记一次（行级重复不叠加）。
    const unverifiedReasons = new Set(trustedRows.map((row) => row.unverifiedReason).filter((reason) => reason !== undefined));
    for (const reason of unverifiedReasons) degraded.push(`instruction-unverified:${reason}`);
    // 省略是否解除：仅 `ok`（翻到日志起点、已并入全部更早可信事件）且补取并入条数覆盖初始
    // 已知省略计数时视为补齐（design §3.2.4）——seq 缺失的可信事件进不了分页区间，计入省略
    // 却不可能被补回，此时不解除标记；`no-match` 与初始快照可见更早可信事件矛盾时同样不解除，
    // 缺多少以初始计数为准。行内容在此时尚未脱敏，计数口径不受脱敏结局影响。
    const resolved = omittedCount > 0 && backfill.outcome === 'ok' && backfill.added >= omittedCount;
    if (omittedCount > 0 && !resolved) {
      if (backfill.added > 0) {
        // 部分并入后仍有未覆盖：剩余计数已知（可信总数－保留数），seq 范围未知。
        omittedInfo = { count: Math.max(0, totalTrusted - trustedRows.length), known: false };
      } else {
        // 未并入任何事件：剩余＝初始省略，seq 界限沿用初始快照口径（已知或未知）。
        omittedInfo = omissionInfo(omittedCount, omittedOldestSeq, omittedNewestSeq, omittedSeqless);
      }
    }
    if (omittedCount > 0 && !resolved) degraded.push(TRUSTED_ENTRIES_OMITTED);
  }

  // —— 待处理输入路（design §3.2.2 queue 行）：待处理可信输入正文进限制核对面 ——
  // 与可信行分节呈现（不占 trustedMaxEntries 名额、不受 trustedMaxBytes 淘汰）；资格恒
  // unverified——不算本轮允许依据（design §3.2.1 splice 行）。超上限按最旧淘汰（队列序淘汰，
  // 机械预算规则，不按内容猜相关性），省略计数进结构化 omitted 与降级标记。
  const pendingAll = pendingTrustedInputsOf(events);
  const pendingRows = pendingAll.length > PENDING_MAX_ENTRIES ? pendingAll.slice(-PENDING_MAX_ENTRIES) : pendingAll;
  const pendingOmittedCount = pendingAll.length - pendingRows.length;
  if (pendingOmittedCount > 0) degraded.push(PENDING_ENTRIES_OMITTED);
  const pendingRawRows = pendingRows.map((entry) => pendingRawRow(entry, delegatedOf(entry.seq)));
  // 待处理 agent-instructions 未核验降级标记：与可信路同 token 族，原因可观测（去重）。
  const pendingUnverifiedReasons = new Set(pendingRawRows.map((row) => row.unverifiedReason).filter((reason) => reason !== undefined));
  for (const reason of pendingUnverifiedReasons) degraded.push(`instruction-unverified:${reason}`);

  // —— 执行路（design §3.2/§3.2.2 窗口规则）：原始行收集（归一＋转义，不脱敏不裁剪）——
  const execRaw = [];
  let execCount = 0;
  let firstUnprocessed;
  for (let index = events.length - 1; index >= 0 && execCount < maxEntries; index -= 1) {
    const event = events[index];
    if (!CONTEXT_EVENT_TYPES.has(event?.type)) continue;
    const rendered = renderEvent(event, cfg ?? {}, delegatedOf(event?.seq));
    if (rendered === undefined) continue;
    const line = normalizeSingleLine(rendered);
    execRaw.push({ type: event.type, escaped: line.replace(/<\//gu, '<\\/') });
    if (!isTrustedEvent(event, delegatedOf(event?.seq))) execCount += 1;
    firstUnprocessed = index - 1 >= 0 ? index - 1 : undefined;
  }
  // 普通执行事件的条数省略（requirements §3.1.2）：非可信事件满额且窗口外仍有可呈现事件时
  // 标记（可信事件不占本名额，其省略在可信路独立标记）；计数与 seq 界限已知。
  let execOmitted;
  if (execCount >= maxEntries && firstUnprocessed !== undefined) {
    let count = 0;
    let oldestSeq;
    let newestSeq;
    let sawSeqless = false;
    for (let index = firstUnprocessed; index >= 0; index -= 1) {
      const event = events[index];
      if (!CONTEXT_EVENT_TYPES.has(event?.type)) continue;
      if (renderEvent(event, cfg ?? {}, delegatedOf(event?.seq)) === undefined) continue;
      count += 1;
      if (Number.isFinite(event?.seq)) {
        if (newestSeq === undefined) newestSeq = event.seq;
        oldestSeq = event.seq;
      } else {
        sawSeqless = true;
      }
    }
    if (count > 0) {
      degraded.push(ENTRIES_OMITTED);
      execOmitted = omissionInfo(count, oldestSeq, newestSeq, sawSeqless);
    }
  }

  // —— 统一隔离脱敏批次（design §3.5.1）——
  // 两路全部原始行并成一个批次：一次批量调用、内部按 1 MiB 输入上限分成若干串行隔离
  // 作业完成整份清单的顺序替换（条目不跨作业拆分，共享同批截止与计量），批次预算取装配截止的
  // 剩余时间（无护栏调用方用固定默认值）。清单为空时直通（不派发工作者）。
  const batch = [
    ...(trustedDisabled ? [] : trustedRows.map((row, index) => ({ id: `t${index}`, text: row.escaped }))),
    ...pendingRawRows.map((row, index) => ({ id: `p${index}`, text: row.escaped })),
    ...execRaw.map((row, index) => ({ id: `e${index}`, text: row.escaped })),
  ];
  const budgetMs = Number.isFinite(guard?.deadlineAt)
    ? Math.max(0, guard.deadlineAt - Date.now())
    : REDACTION_BUDGET_DEFAULT_MS;
  const redacted = await redactLinesIsolated(batch, cfg?.redactPatterns, { budgetMs, signal: guard?.signal });
  // 降级二分（design §4.6 降级词汇表）：执行失败（可补）与边界歧义（永久不可补）分标——
  // 歧义行同样换占位、行恒不完整，但不是执行失败，重读不可补齐。
  if (redacted.failed) degraded.push(REDACTION_FAILED);
  if (redacted.ambiguous) degraded.push(REDACTION_AMBIGUOUS);
  // 完整送达旗标（design §3.2.2 整事件记账，按行传导）：受裁剪或**该行自身**脱敏失败换占位
  // 的行不构成覆盖——占位文本不是该事件的脱敏原文，seq 引用须待 history_read 补齐后才可
  // 依据；同批其他行的失败不影响本行（观察面降级标记是批级的，行完整性是行级的）。

  // —— 可信路收尾：逐行裁剪（先遮后截）→ 字节淘汰 → 组装——
  let trusted;
  if (trustedDisabled) {
    trusted = { text: '', entries: 0, disabled: true };
  } else {
    const rows = trustedRows.map((row, index) => {
      const clipped = truncateKeepEnds(redacted.texts[index], maxEntryBytes);
      if (clipped.truncated) degraded.push(`trusted-entry:${row.type}`);
      return {
        seq: row.seq,
        type: row.type,
        kind: row.kind,
        sourceVerified: row.sourceVerified === true,
        ...(row.instruction === true ? { instruction: true } : {}),
        line: clipped.text,
        bytes: Buffer.byteLength(clipped.text, 'utf8'),
        eligibility: row.eligibility,
        complete: clipped.truncated !== true && redacted.oks[index] === true,
        ...(row.unverifiedReason !== undefined ? { unverifiedReason: row.unverifiedReason } : {}),
        ...(Array.isArray(row.segments) && row.segments.length > 0
          ? { segments: row.segments.map((segment) => ({ ...segment })) }
          : {}),
        ...(Array.isArray(row.designatablePaths) && row.designatablePaths.length > 0
          ? { designatablePaths: [...row.designatablePaths] }
          : {}),
      };
    });
    // 归并为 seq 升序（无 seq 者按最旧稳定排序），装配层按 trustedMaxBytes 淘汰最旧（design §3.2.2）。
    const combined = rows.slice().sort((left, right) => left.seq - right.seq);
    const totalBytes = (candidates) => candidates.reduce((sum, row) => sum + row.bytes, 0) + Math.max(0, candidates.length - 1);
    let evicted = 0;
    let evictedOldestSeq;
    let evictedNewestSeq;
    while (combined.length > 1 && trustedMaxBytes > 0 && totalBytes(combined) > trustedMaxBytes) {
      const dropped = combined.shift();
      const seq = Number.isFinite(dropped.seq) ? dropped.seq : undefined;
      if (evicted === 0) evictedOldestSeq = seq;
      evictedNewestSeq = seq;
      evicted += 1;
    }
    const overBudget = trustedMaxBytes > 0 && totalBytes(combined) > trustedMaxBytes;
    if (evicted > 0 || overBudget) degraded.push(TRUSTED_BYTES_TRUNCATED);
    const finiteSeq = (value) => (Number.isFinite(value) && value !== Number.NEGATIVE_INFINITY ? value : undefined);
    trusted = {
      text: combined.map((row) => row.line).join('\n'),
      entries: combined.length,
      // 结构化行资格表（依据核验的机器可读面，design §3.2.2）：与渲染行同源计算，逐行携带 seq／类型／
      // 允许资格四值与完整送达旗标（complete——受裁剪或脱敏失败换占位的行 false，seq 引用
      // 不得依据，design §3.2.2）；text＝该行送出正文（design §4.6 seq 引用的引文承载面）；
      // 来源类别 kind 与识别判定 sourceVerified 同源随行（design §3.2.2 登记段——seq 引用
      // 执行与 ref 引用同一闭集与识别核验，投影缺席＝不可证、fail-closed 拒绝）；指令身份
      // 旗标 instruction 恒随指令事件行在场（识别失败、片段清单为空的形态同样携带）；工作区
      // 指令未核验行另带 unverifiedReason 原因 token
      // （design §3.2.1）与可指定片段路径 designatablePaths（designated 关联的程序核对面；
      // 不改变本行资格）。被字节预算淘汰或条数省略的行不在表内（未采信即未引用）。
      rows: combined.map((row) => ({
        seq: row.seq,
        type: row.type,
        kind: row.kind,
        sourceVerified: row.sourceVerified === true,
        ...(row.instruction === true ? { instruction: true } : {}),
        // 送出正文（design §4.6 seq 承载面）：该行的脱敏＋裁剪后送出形态（与 text 同源、
        // complete 行不截断），授权引文核对以其为比对基准——换行转义（字面 \n）等送出
        // 形态原样携带，不还原。
        text: row.line,
        eligibility: row.eligibility,
        complete: row.complete === true,
        ...(row.unverifiedReason !== undefined ? { unverifiedReason: row.unverifiedReason } : {}),
        ...(Array.isArray(row.segments) && row.segments.length > 0
          ? { segments: row.segments.map((segment) => ({ ...segment })) }
          : {}),
        ...(Array.isArray(row.designatablePaths) && row.designatablePaths.length > 0
          ? { designatablePaths: [...row.designatablePaths] }
          : {}),
      })),
      ...(omittedInfo !== undefined ? { omitted: omittedInfo } : {}),
      ...(evicted > 0
        ? {
            evicted: {
              count: evicted,
              known: finiteSeq(evictedOldestSeq) !== undefined && finiteSeq(evictedNewestSeq) !== undefined,
              ...(finiteSeq(evictedOldestSeq) !== undefined && finiteSeq(evictedNewestSeq) !== undefined
                ? { oldestSeq: finiteSeq(evictedOldestSeq), newestSeq: finiteSeq(evictedNewestSeq) }
                : {}),
            },
          }
        : {}),
      overBudget,
    };
  }

  // —— 待处理输入路收尾：逐行裁剪（先遮后截，批次内位于可信行之后）→ 组装——
  const pendingTextOffset = (trustedDisabled ? 0 : trustedRows.length);
  const pending = {
    text: pendingRawRows.map((row, index) => {
      const rowClipped = truncateKeepEnds(redacted.texts[pendingTextOffset + index], maxEntryBytes);
      if (rowClipped.truncated) degraded.push(`pending-entry:${row.type}`);
      return rowClipped.text;
    }).join('\n'),
    entries: pendingRawRows.length,
    // 结构化行表：与渲染行同源；资格恒 unverified（待处理输入不建立本轮允许），
    // 消费方（依据核验）不把它当可信行资格表用；inputIndex 供逐输入提供核验构造
    // 初始集（§3.2.2「已提供」初始在场通道按 (seq,inputIndex) 注入）。
    rows: pendingRawRows.map((row) => ({
      seq: row.seq,
      type: row.type,
      kind: row.kind,
      messageId: row.messageId,
      target: row.target,
      ...(Number.isSafeInteger(row.inputIndex) ? { inputIndex: row.inputIndex } : {}),
      eligibility: 'unverified',
      ...(row.unverifiedReason !== undefined ? { unverifiedReason: row.unverifiedReason } : {}),
    })),
    ...(pendingOmittedCount > 0 ? { omitted: { count: pendingOmittedCount, known: false } } : {}),
  };

  // —— 执行路收尾：逐行裁剪（先遮后截）→ 拼接 → 整体预算——
  const lines = [];
  execRaw.forEach((row, index) => {
    const clipped = truncateKeepEnds(redacted.texts[pendingTextOffset + pendingRawRows.length + index], maxEntryBytes);
    if (clipped.truncated) degraded.push(`entry:${row.type}`);
    lines.push(clipped.text);
  });
  const joined = lines.reverse().join('\n');
  const clipped = truncateKeepEnds(joined, maxTranscriptBytes);
  if (clipped.truncated) degraded.push(TRANSCRIPT_TRUNCATED);
  return {
    execution: { text: clipped.text, entries: lines.length, truncated: clipped.truncated, ...(execOmitted !== undefined ? { omitted: execOmitted } : {}) },
    trusted,
    // 待处理可信输入（design §3.2.2 queue 行）：正文进限制核对面，资格恒 unverified；
    // 采集失败路径不带（下游按可复核缺失处理）。
    pending,
    backfill,
    degraded,
    // 本次动作的宿主核验当前轮次（宿主轮次核验）：null＝取不到（回退链耗尽），下游据此把全部
    // 行资格判为 unverified——不伪造轮次（requirements §3.1.4）。
    currentTurn,
    // 证据快照的有效性版本与未消费输入投影（design §4.5 步骤2）：同一份快照上算出、随
    // 记录保留（兼容读取）；固定范围封存后允许出口不再按版本比对作废重判——封存后到达的
    // 更正／撤销属后续请求的材料（§3.2.5）。采集失败路径不带（下游按可复核缺失处理）。
    version: evidenceVersionOf(events, session?.id),
    pendingDigest: pendingInboxDigestOf(events),
  };
}

/**
 * 从会话尾部取最近上下文，按预算截断并脱敏（兼容入口：执行块文本＋全部完整性标记）。
 * @param {{snapshotEvents?: () => readonly object[]} | undefined} session - 发起会话。
 * @param {object} cfg - `context` 配置。
 * @returns {Promise<{text: string, entries: number, truncated: boolean, degraded: string[]}>} 证据文本。
 */
export async function collectEvidence(session, cfg) {
  const result = await collectContext(session, cfg);
  return { text: result.execution.text, entries: result.execution.entries, truncated: result.execution.truncated, degraded: result.degraded };
}
