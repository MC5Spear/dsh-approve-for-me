// lib/core/history-tools.js — 按需历史读取（design §3.6）：history_search / history_page。
// 服务端把范围限定在本次审批的会话与祖先链：current、parent（即 ancestor:1）、root（链末一级）与 ancestor:N，
// 不接受任意会话 id，不返回模型派生摘要。每级只读接件依据里自己的 throughSeq：链上没有该级、N 超出已核实层数、
// 该级没有可确认的上界都写明级别与原因，不回退到相邻一级；当前会话没有已核实的上界时同样写明缺项，
// 任何来源都不以最新历史补齐；写法不合法按参数错误返回。
// 同一审批内同一来源的宿主日志只物化一次：首次读取取得的事件切片缓存在本次请求的侧表里，按 sessionId 加
// throughSeq 索引；之后的搜索、翻页与单条读取都从切片定位，只有切片缺少所需位置才重取并记 sourceRefetch。
// 侧表随请求结算释放，不写进接件依据，也不跨审批保留。
// 搜索从最晚事件向更早扫描：到界（命中上限、事件上限、取消、总时限）或扫到起点为止，未查完时交回未查范围与
// `nextBeforeSeq`（本批实际查过的最小序号）；模型用 `beforeSeq` 从该处继续同一查询，不重复搜索已查事件。
// 只返回已进入任务上下文的内容（design §3.2）：队列操作里的正文、未追加到模型表面的消息不作为材料；
// 被压缩遮蔽的旧消息按历史证据返回并标注。
// `history_page` 还可按 `eventSeq` 从来源取单条事件，用 `offset`/`maxChars` 分段读正文：材料预览只保留正文开头，
// 分段读取不依赖该预览或先前页结果，返回 total/hasMore/nextOffset 供无缝续读。

import { classifyEvent, messageOf, textOf, parseRelation, relationOf, roleOfDepth, sourceContext, sourceFacts, askQuestionContextOf, createAskCallIndex, indexAskCall } from './sources.js';
import { errorOf, aborted, eventIdentityOf } from './session-read.js';
import { refusalNoteOf } from './decision-sources.js';
import { controlCandidate, controlIndex } from './goal-plan.js';
import { WINDOW_DEFAULT_TURN_WINDOW, sliceMessages, GAP_SCAN_LIMITS } from './session-read.js';

/** 查询字符串上限。 */
export const HISTORY_QUERY_MAX_CHARS = 256;
/** 命中/分页默认与上限。 */
export const HISTORY_LIMIT_DEFAULT = 10;
export const HISTORY_LIMIT_MAX = 50;
/** 每扫描多少条事件让出一次事件循环并检查取消/时限。 */
export const SCAN_CHUNK = 200;
/** 单条摘录字符上限。 */
export const EXCERPT_CHARS = 400;
/** 单条事件正文按偏移读取的默认与最大字符数。 */
export const HISTORY_TEXT_DEFAULT_CHARS = 8000;
export const HISTORY_TEXT_MAX_CHARS = 16384;

/**
 * 按 Unicode 码点切出 `[offset, offset + maxChars)` 窗口，不把整份正文展开成数组。
 * 返回窗口文本与全文码点总数；只分配窗口本身和计数，长文本不产生第二份全文。
 * @param {string} text
 * @param {number} offset
 * @param {number} maxChars
 * @returns {{text: string, total: number}}
 */
function codePointWindowOf(text, offset, maxChars) {
  if (typeof text !== 'string') return { text: '', total: 0 };
  let total = 0;
  let window = '';
  for (const ch of text) {
    if (total >= offset && total < offset + maxChars) window += ch;
    total += 1;
  }
  return { text: window, total };
}

/** 只数已交付窗口的码点数，不展开整份材料。 */
function codePointCountOf(text) {
  if (typeof text !== 'string') return 0;
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}
/** 本地扫描的事件数上限（超过即标不完整，不无限扫描）。 */
export const SCAN_MAX_EVENTS = 100000;
/** 切片首次取得时最多翻的页数；超过即视为没有覆盖到起点。 */
export const SCAN_MAX_PAGES = 512;
/** 同一切片最多重取的次数：最新端与会话回放各一次，最早端扩展至多一次，避免同一请求里反复重读。 */
const SLICE_REFETCH_MAX = 2;

/** 两个历史工具共用的 scope 规则与进入上下文边界说明（两语）。 */
const SCOPE_RULES = Object.freeze({
  en: 'scope: current, parent (= ancestor:1), root or ancestor:N. N must be a positive integer (INVALID_ARGUMENTS otherwise). Missing level or cut: SCOPE_UNAVAILABLE with level and reason.',
  zh: 'scope：current、parent（等同 ancestor:1）、root（链末一级）或 ancestor:N（N 为实际链内的正整数，每级用自己接件时的上界）。该级不存在、N 超出已核实层数 或没有可确认的上界返回 SCOPE_UNAVAILABLE 并写明级别与原因；N 不是正整数返回 INVALID_ARGUMENTS。',
});
const BOUNDARY_RULES = Object.freeze({
  en: 'Only material that entered the task context is returned (queued inbox bodies and non-appended messages never are); compaction-shadowed older messages carry shadowed: true.',
  zh: '只返回已进入任务上下文的内容（队列正文与未追加的消息不返回）；被压缩遮蔽的旧消息带 shadowed: true 返回。',
});
const SCOPE_PARAMETER = Object.freeze({
  description: 'Which session of the approval chain: current, parent (= ancestor:1), root (the last level) or ancestor:N (N is a positive integer within the verified chain).',
  descriptionZh: '审批链中的哪个会话：current、parent（等同 ancestor:1）、root（链末一级）或 ancestor:N（N 为实际链内的正整数）。',
});

/**
 * 工具定义（参数 schema 与实现同源）。
 * `description` 是英文原文，`descriptionZh` 是同义的中文说明（工具与参数的正式名称不翻译）；
 * 发给模型的 schema 按当次审查语言在两者之间选择（`review-tools.js` 的 `toolSchemaOf`）。
 */
export const HISTORY_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'history_search',
    description: `Search earlier session material by fixed string. ${SCOPE_RULES.en} Scans from the newest event towards older history and stops at the hit limit, the event cap, cancellation, the deadline or the start of history; results are excerpts with seq/type/source. A truncated result carries nextBeforeSeq (the oldest seq examined in this batch, not a hit) and the unchecked range: call again with the same query and scope plus beforeSeq = nextBeforeSeq to continue without searching covered events again. After a cursor change or a failed continuation, retry with the last nextBeforeSeq, not from the cut (throughSeq + 1), which would rescan covered events. ${BOUNDARY_RULES.en} An empty result proves nothing.`,
    descriptionZh: `按固定字符串搜索较早的会话材料。${SCOPE_RULES.zh} 从最晚事件向更早扫描，到命中上限、事件上限、取消、总时限或历史起点为止；结果是带 seq／type／source 的摘录。结果被截断时带有 nextBeforeSeq（本批实际查过的最小序号，不是命中位置）与未查范围：用相同的 query 与 scope 加 beforeSeq = nextBeforeSeq 再次调用，继续查更早的材料，不重复搜索已查事件。游标变化或续查失败后，沿用上次的 nextBeforeSeq 重试，不要改用接件上界加一从头再查，那会重扫已查范围。${BOUNDARY_RULES.zh}空结果不构成任何证明。`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: HISTORY_QUERY_MAX_CHARS, description: 'Fixed string (not a regular expression); matched case-insensitively in message text and tool arguments/results.', descriptionZh: '固定字符串（不是正则表达式）；在消息文本与工具参数／结果中匹配，不区分大小写。' },
        scope: { type: 'string', minLength: 1, ...SCOPE_PARAMETER },
        source: { type: 'string', enum: ['user'], description: 'Set to user to search only user messages and associated questions and answers; omit for all readable sources.', descriptionZh: '设为 user 时只查用户原话和相关问答；省略时查所有可读来源。' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum hits (default ${HISTORY_LIMIT_DEFAULT}).`, descriptionZh: `最大命中数（默认 ${HISTORY_LIMIT_DEFAULT}）。` },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Continue position from a truncated result (nextBeforeSeq): only events with seq lower than this value are searched. Omit to start at the newest event.', descriptionZh: '截断结果的续查位置（nextBeforeSeq）：只搜索 seq 小于该值的事件。省略则从最晚事件开始。' },
      },
      required: ['query', 'scope'],
      additionalProperties: false,
    },
  },
  {
    name: 'history_page',
    description: `Page backwards through raw events and source categories. ${SCOPE_RULES.en} ${BOUNDARY_RULES.en} For hasMore, pass nextBeforeSeq as beforeSeq; see the unchecked range. For one original event, pass eventSeq with offset and maxChars. The segment comes from the source, not a preview. Use total, hasMore and nextOffset to resume. Default segment ${HISTORY_TEXT_DEFAULT_CHARS} characters, maximum ${HISTORY_TEXT_MAX_CHARS}; then beforeSeq and maxMessages do not apply.`,
    descriptionZh: `从审批链的一个会话读取一页较早的原始事件。${SCOPE_RULES.zh}只向更早翻页；返回带来源类别的原始事件，不返回派生摘要。${BOUNDARY_RULES.zh} hasMore 时给出 nextBeforeSeq（原样作为 beforeSeq 传入）与未查范围。要按位置读单条事件的正文，传入 eventSeq（材料中显示的 seq）与 offset、maxChars：该事件从会话来源重新读取，不依赖先前的摘录、页结果或预览；结果带本段正文、总长度、hasMore 与 nextOffset，相邻两段无缝衔接。默认每段 ${HISTORY_TEXT_DEFAULT_CHARS} 个字符，最多 ${HISTORY_TEXT_MAX_CHARS}；此时 beforeSeq 与 maxMessages 不生效。`,
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, ...SCOPE_PARAMETER },
        source: { type: 'string', enum: ['user'], description: 'Set to user to page only user messages and associated questions and answers; omit for all readable sources.', descriptionZh: '设为 user 时只翻用户原话和相关问答；省略时查所有可读来源。' },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Read events with seq lower than this value; omit to read the latest window at the approval cut.', descriptionZh: '读取 seq 小于该值的事件；省略则读取截至审批切点的最新窗口。' },
        maxMessages: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum message events per page (default ${HISTORY_LIMIT_DEFAULT}).`, descriptionZh: `每页最多返回的消息事件数（默认 ${HISTORY_LIMIT_DEFAULT}）。` },
        eventSeq: { type: 'integer', minimum: 0, description: 'Seq of one event shown in the material; switches to reading that single event\'s text. Ignored with beforeSeq/maxMessages.', descriptionZh: '材料中某条事件的序号；给出后改为读取该单条事件的正文，beforeSeq／maxMessages 不再适用。' },
        offset: { type: 'integer', minimum: 0, description: 'With eventSeq: first character of the event text to read (default 0). Use nextOffset from a truncated segment to continue.', descriptionZh: '与 eventSeq 同用：从该事件正文的第几个字符开始读（默认 0）。该段还有更多时，用返回的 nextOffset 续读。' },
        maxChars: { type: 'integer', minimum: 1, maximum: HISTORY_TEXT_MAX_CHARS, description: `With eventSeq: characters to read (default ${HISTORY_TEXT_DEFAULT_CHARS}, maximum ${HISTORY_TEXT_MAX_CHARS}).`, descriptionZh: `与 eventSeq 同用：读取的字符数（默认 ${HISTORY_TEXT_DEFAULT_CHARS}，最大 ${HISTORY_TEXT_MAX_CHARS}）。` },
        part: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque short identifier issued in this approval for one piece of material of this event. With eventSeq: reads that material instead of the event text; beforeSeq/maxMessages must be omitted. Bound to this approval, source, event and material version; never a path or storage key.', descriptionZh: '本次申请内为这一事件的某份材料签发的不透明短标识。与 eventSeq 同用：读取该份材料而非事件正文；此时不得另传 beforeSeq／maxMessages。绑定本次申请、来源、事件与材料版本，不是路径或存储键。' },
      },
      required: ['scope'],
      additionalProperties: false,
    },
  },
]);

/** 事件的检索文本：消息内容 + 工具参数/结果。 */
function searchableTextOf(event) {
  const message = messageOf(event);
  const parts = [];
  if (message !== undefined) parts.push(textOf(message.content));
  const data = event.data;
  if (data !== null && data !== undefined && typeof data === 'object') {
    if (data.arguments != null) parts.push(typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments));
    if (typeof data.summary !== 'undefined' && Array.isArray(data.summary)) parts.push(textOf(data.summary));
    if (typeof data.name === 'string') parts.push(data.name);
  }
  return parts.join('\n');
}

/**
 * 单条事件自身的可读正文，用于按偏移分段：消息事件取内容文本，压缩摘要取摘要正文，
 * 工具调用取参数文本，其余取数据的 JSON。与 `searchableTextOf` 不同，这里不并入用于匹配的
 * 额外字段，偏移因此对应模型在该事件里实际能读到的正文。
 */
function readableTextOf(event) {
  const message = messageOf(event);
  if (message !== undefined) return textOf(message.content);
  const data = event?.data;
  if (event?.type === 'compaction/summary') return textOf(data?.summary);
  if (data?.arguments != null) return typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments);
  if (typeof data?.content === 'string') return data.content;
  try {
    const text = JSON.stringify(data ?? null);
    return text === undefined ? '' : text;
  } catch {
    return '';
  }
}

/** 生成带上下文的摘录。 */
function excerptOf(text, needle) {
  const index = text.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return text.slice(0, EXCERPT_CHARS);
  const start = Math.max(0, index - Math.floor(EXCERPT_CHARS / 2));
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** 压缩摘要的 `shadowedSeqs` 合集：这些序号的消息进入过上下文，但已不在当前模型表面。 */
function shadowedSeqsOf(events) {
  const shadowed = new Set();
  for (const event of events) {
    if (event?.type !== 'compaction/summary' || !Array.isArray(event.data?.shadowedSeqs)) continue;
    for (const seq of event.data.shadowedSeqs) if (Number.isSafeInteger(seq)) shadowed.add(seq);
  }
  return shadowed;
}

/**
 * 建立历史工具执行器。
 * @param {object} input
 * @param {object} input.chain - 本次审批的会话链。`current` 必给；祖先各级优先读 `levels`
 *   （装配写出的 `[{sessionId, depth, relation, role, throughSeq}]`，`throughSeq` 为采样上界或 `null`），
 *   其次读 `ancestors`（按深度排列的会话 id），都没有时退化为 `parent` 与 `root` 两个槽位。
 * @param {object} input.reader - `createSessionReader` 实例（持有观察）。
 * @param {number} input.cutSeq - 当前会话固定切点（接件上界；`-1` 表示申请之前没有可读事件）。没有已核实的
 *   上界（缺失或不是整数）时当前会话按缺项处理，不读最新历史。
 * @param {string} [input.cutMissing] - 当前会话上界无法确认时的缺项说明，随 SCOPE_UNAVAILABLE 交给模型。
 * @param {Record<string, number>} [input.cutSeqs] - 各来源自己的接件上界（按 sessionId）。链上没有上界的来源一律按缺项处理。
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.deadline] - 返回剩余毫秒；`<=0` 即到点。
 * @param {() => Promise<void>} [input.yieldToLoop]
 * @param {any} [input.filterEvents] - 可选的 `sessionQuery.filterEvents`（无取消参数；本实现不使用，仅为如实报告）。
 */
export function createHistoryTools(input) {
  const { chain = {}, reader, cutSeq, signal } = input;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const yieldToLoop = input.yieldToLoop ?? (() => new Promise((resolve) => setImmediate(resolve)));
  const state = { calls: 0, searches: 0, pages: 0, reads: 0, cancelled: 0, timeouts: 0, failures: 0, refetches: 0, sourceRefetches: [] };
  /** 已由装配/当前扫描登记的正式询问调用；结果事件可能只有 toolCallId，不带 source.kind 或 data.name。 */
  const askCallIds = new Set((Array.isArray(input.askCalls) ? input.askCalls : [])
    .map((call) => call?.callId).filter((id) => typeof id === 'string' && id.length > 0));
  const askResultCallId = (event) => event?.type === 'tool/result' ? event.data?.message?.toolCallId
    : event?.type === 'tool/ptc-dispatch' ? event.data?.subCallId : undefined;
  /** 历史工具与初始装配共用同一份拒绝来源索引与注记逻辑（ISS-658）。 */
  const refusalLookup = typeof input.refusalLookup === 'function'
    ? input.refusalLookup
    : (typeof input.refusalIndex?.lookup === 'function' ? (sid, cid) => input.refusalIndex.lookup(sid, cid) : undefined);
  const refusalLanguage = input.language === 'zh' ? 'zh' : 'en';
  const now = input.now ?? Date.now;
  /** 本次申请内签发的材料 part 登记（Map、对象、数组或带 get/resolve 的提供者）；随审批结束撤销。 */
  const partRegistry = input.parts ?? input.materialParts;
  /** 可选的材料描述提供者：只给定位线索和绑定，不因此读取任何材料正文。 */
  const materialDescriber = typeof input.describeMaterials === 'function' ? input.describeMaterials
    : typeof input.materials?.describeMaterials === 'function' ? input.materials.describeMaterials
    : typeof input.materials?.describe === 'function' ? input.materials.describe : undefined;
  const materialsOf = async (sessionId, event, scope, bound) => {
    if (materialDescriber === undefined) return [];
    try {
      const list = await materialDescriber(sessionId, event, { scope, bound });
      return Array.isArray(list) ? list.filter((item) => item !== null && typeof item === 'object') : [];
    } catch {
      // 描述失败只影响材料定位提示，不影响历史检索结果本身。
      return [];
    }
  };
  const lookupPart = async (id) => {
    let record;
    try {
      if (typeof partRegistry === 'function') record = await partRegistry(id);
      else if (typeof partRegistry?.resolve === 'function') record = await partRegistry.resolve(id);
      else if (typeof partRegistry?.get === 'function') record = await partRegistry.get(id);
      else if (Array.isArray(partRegistry)) record = partRegistry.find((item) => item?.part === id || item?.id === id);
      else if (partRegistry !== null && typeof partRegistry === 'object') record = partRegistry[id];
    } catch (error) {
      throw { partError: true, code: typeof error?.code === 'string' ? error.code : 'PART_UNAVAILABLE', message: String(error?.message ?? error) };
    }
    if (record === undefined || record === null) throw { partError: true, code: 'PART_NOT_FOUND', message: '该 part 不在本次申请的材料登记中（可能未签发或审批已结束）' };
    if (typeof record !== 'object') throw { partError: true, code: 'PART_NOT_FOUND', message: '该 part 不在本次申请的材料登记中（可能未签发或审批已结束）' };
    return record;
  };
  /** 事件身份摘要与材料目录、观察器同一口径；键序不同但内容相同的同一事件不算替换。 */
  const eventVersionOf = (event) => eventIdentityOf(event);
  /**
   * 读取一份材料的窗口。`record.read` 的契约为：
   * - `{ok:true, text, total, windowed:true}`：`text` 已是按 `offset`/`maxChars` 切好的窗口，
   *   `total` 是全文码点数；调用方不再二次切片。
   * - 旧式 `{ok:true, text}`：`text` 是全文，调用方按 `offset`/`maxChars` 做一次码点切片。
   * 失败按 `ok:false` 或 `{code}` 交回；不在此读取其他对象或改发工具。
   * @param {object} record
   * @param {object} event
   * @param {{approvalId?: string, sessionId: string, eventSeq: number, part: string, offset: number, maxChars: number}} request
   * @returns {Promise<{text: string, kind: string, eventVersion: string, positioned?: true, windowed?: true, total?: number}>}
   */
  const materialTextOf = async (record, event, request) => {
    const id = typeof record.part === 'string' ? record.part : typeof record.id === 'string' ? record.id : undefined;
    if (id !== undefined && id !== request.part) throw { partError: true, code: 'PART_MISMATCH', message: 'part 登记的身份与本次传入的标识不一致' };
    if (typeof record.sessionId !== 'string' || typeof record.eventSeq !== 'number') {
      throw { partError: true, code: 'PART_MISMATCH', message: 'part 缺少来源或原事件绑定，不能跨来源或换事件使用' };
    }
    if (record.sessionId !== request.sessionId || record.eventSeq !== request.eventSeq) {
      throw { partError: true, code: 'PART_MISMATCH', message: 'part 绑定的来源或原事件与本次读取不一致' };
    }
    if (typeof record.approvalId === 'string') {
      if (input.approvalId !== undefined && record.approvalId !== input.approvalId) {
        throw { partError: true, code: 'PART_MISMATCH', message: 'part 不属于本次申请' };
      }
    }
    const stateName = typeof record.state === 'string' ? record.state : undefined;
    if (record.revoked === true || record.expired === true || stateName === 'expired' || stateName === 'cleaned' || stateName === 'revoked' || stateName === 'removed') {
      throw { partError: true, code: 'PART_EXPIRED', message: '该 part 已撤销、清理或过期' };
    }
    if (typeof record.expiresAt === 'number' && record.expiresAt <= now()) {
      throw { partError: true, code: 'PART_EXPIRED', message: '该 part 已过期' };
    }
    if (record.permitted === false) {
      throw { partError: true, code: 'PART_FORBIDDEN', message: '当前已无权读取该 part 的材料' };
    }
    if (record.current === false || stateName === 'changed') {
      throw { partError: true, code: 'PART_CHANGED', message: '该 part 指向的材料已改变；不能按旧版本读取' };
    }
    if (record.eventVersion === undefined) {
      throw { partError: true, code: 'PART_VERSION_UNVERIFIED', message: '该 part 未绑定原事件版本，不能核实材料仍对应原事件' };
    }
    const actualVersion = eventVersionOf(event);
    if (String(record.eventVersion) !== actualVersion) {
      throw { partError: true, code: 'PART_CHANGED', message: '原事件版本已变化；该 part 不再对应原事件' };
    }
    let text;
    let positionedTotal;
    let windowed = false;
    try {
      if (typeof record.text === 'string') text = record.text;
      else if (typeof record.materialText === 'string') text = record.materialText;
      else if (typeof record.read === 'function') {
        const read = await record.read({ event, part: record, offset: request.offset, maxChars: request.maxChars, signal, remaining: remaining() });
        if (read !== null && typeof read === 'object') {
          if (read.ok === false) throw { partError: true, code: typeof read.code === 'string' ? read.code : 'PART_UNAVAILABLE', message: typeof read.message === 'string' ? read.message : '材料读取失败' };
          if (typeof read.code === 'string' && read.text === undefined) throw { partError: true, code: read.code, message: typeof read.message === 'string' ? read.message : read.code };
          if (read.windowed === true) {
            if (!Number.isSafeInteger(read.total) || read.total < 0) {
              throw { partError: true, code: 'PART_UNAVAILABLE', message: '窗口读取未交回全文码点总数，不能计算续读位置' };
            }
            windowed = true;
            positionedTotal = read.total;
          }
          text = typeof read.text === 'string' ? read.text : read.text === undefined ? undefined : String(read.text);
        } else if (typeof read === 'string') text = read;
      } else if (record.event !== null && typeof record.event === 'object') {
        text = readableTextOf(record.event);
      }
    } catch (error) {
      if (error?.partError === true) throw error;
      throw { partError: true, code: typeof error?.code === 'string' ? error.code : 'PART_UNAVAILABLE', message: String(error?.message ?? error) };
    }
    if (typeof text !== 'string') throw { partError: true, code: 'PART_UNAVAILABLE', message: '无法从已核实的来源取得该 part 的文本；不读取其他对象或执行原工具' };
    return {
      text,
      kind: typeof record.kind === 'string' ? record.kind : 'material',
      eventVersion: String(record.eventVersion),
      ...(windowed ? { windowed: true, positioned: true, total: positionedTotal } : {}),
    };
  };
  /** 每个来源自己的接件上界（design §3.6）：祖先不能用当前会话序号，也不能读最新尾部。 */
  const cutSeqs = input.cutSeqs !== null && typeof input.cutSeqs === 'object' ? input.cutSeqs : undefined;
  const chainCurrent = typeof chain.current === 'string' ? chain.current : undefined;
  /** 当前会话上界无法确认时的缺项说明（装配写出的 `cutMissing`）。 */
  const cutMissing = typeof input.cutMissing === 'string' && input.cutMissing.length > 0 ? input.cutMissing : undefined;
  /**
   * 当前会话的已核实上界：`-1` 表示申请之前没有可读事件；装配写明缺项（`cutMissing`）或取值不是整数时
   * 一律视为没有上界。
   */
  const currentCut = cutMissing === undefined && Number.isSafeInteger(cutSeq) && cutSeq >= -1 ? cutSeq : undefined;
  const NO_CUT_TEXT = {
    en: `current session has no confirmed approval cut${cutMissing === undefined ? '' : ` (${cutMissing})`}; its history cannot be read for this approval and the latest history is not used instead`,
    zh: `current 会话没有可确认的接件上界${cutMissing === undefined ? '' : `（${cutMissing}）`}；本次审批不能读取该来源的历史材料，也不改用最新历史`,
  };
  const NO_ANCESTOR_CUT_TEXT = (role, depth) => ({
    en: `${role} (ancestor:${depth}) has no confirmed approval cut, so its material cannot be read for this approval`,
    zh: `${role}（ancestor:${depth}）没有可确认的接件上界，本次审批不能读取该来源的材料`,
  });

  /**
   * 链上各级（深度 1 起，直接上级在前）。`levels` 或 `ancestors` 给出每级的深度；只有 `parent`/`root`
   * 两个槽位时链末的实际深度未知，`ancestor:N`（N ≥ 2）不能猜它落在哪一级。
   * @returns {{levels: object[], perLevel: boolean}}
   */
  const ancestorLevels = () => {
    if (Array.isArray(chain.levels) && chain.levels.length > 0) {
      return { perLevel: true, levels: chain.levels.map((level, index) => ({
        sessionId: typeof level?.sessionId === 'string' ? level.sessionId : undefined,
        depth: level?.depth === null ? null : Number.isSafeInteger(level?.depth) ? level.depth : index + 1,
        throughSeq: level?.throughSeq,
        role: typeof level?.role === 'string' ? level.role : relationOf(index + 1),
      })) };
    }
    if (Array.isArray(chain.ancestors) && chain.ancestors.length > 0) {
      return { perLevel: true, levels: chain.ancestors.map((sessionId, index) => ({
        sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        depth: index + 1,
        throughSeq: undefined,
        role: roleOfDepth(index + 1, chain.root === sessionId || (chain.root === undefined && index === chain.ancestors.length - 1)),
      })) };
    }
    // 两个槽位：root 与 current 同一会话时只是 current 的别名，不算祖先级。
    const levels = [];
    if (typeof chain.parent === 'string') levels.push({ sessionId: chain.parent, depth: 1, throughSeq: undefined, role: 'parent' });
    if (typeof chain.root === 'string' && chain.root !== chain.parent && chain.root !== chainCurrent) levels.push({ sessionId: chain.root, depth: levels.length + 1, throughSeq: undefined, role: 'root' });
    return { perLevel: false, levels };
  };

  const scopeUnavailable = (scope, reason, fields, text) => ({ status: 'error', code: 'SCOPE_UNAVAILABLE', scope, reason, ...fields, message: text.en, note: text.zh });

  /**
   * 把 scope 落到链上的一级与其上界。写法不合法是 INVALID_ARGUMENTS；链上没有该级、N 超出已核实层数、该级没有
   * 可确认的上界都是 SCOPE_UNAVAILABLE，写明级别与原因，不回退到相邻一级。
   */
  const resolveScope = (scope) => {
    const relation = parseRelation(scope);
    if (relation.kind === 'ancestor' && relation.invalid === true) {
      state.failures += 1;
      return { ok: false, result: {
        status: 'error',
        code: 'INVALID_ARGUMENTS',
        scope,
        argument: 'scope',
        reason: 'invalid-ancestor-depth',
        message: `scope must be current, parent, root or ancestor:N with N a positive integer`,
        note: `scope 写法不合法：ancestor:N 的 N 必须是 正整数`,
      } };
    }
    if (relation.kind === 'unknown') {
      return { ok: false, result: scopeUnavailable(scope, 'unknown-scope', {}, {
        en: `scope "${String(scope)}" must be current, parent, root or ancestor:N`,
        zh: 'scope 只能是 current、parent、root 或 ancestor:N',
      }) };
    }
    const { levels, perLevel } = ancestorLevels();
    let level;
    let depth;
    let role;
    if (relation.kind === 'root') {
      level = chain.root === chainCurrent ? { sessionId: chainCurrent, depth: 0 }
        : levels.find(item => item.sessionId === chain.root) ?? (chain.root === undefined ? levels.find(item => item.role === 'root') : undefined);
      if (level === undefined || level.sessionId === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'beyond-chain', { level: null, chainDepth: levels.length }, {
          en: `root has no session above the current one: this approval chain has ${levels.length} ancestor level(s)`,
          zh: `root 在当前会话之上没有对应会话：本次审批的会话链只有 ${levels.length} 级`,
        }) };
      }
      ({ depth } = level);
      role = 'root';
    } else if (relation.kind === 'ancestor') {
      depth = relation.depth;
      // 只转发 parent／root 两个槽位时，链末的实际深度未知：不把链末猜成第 N 级。
      if (perLevel !== true && depth >= 2) {
        return { ok: false, result: scopeUnavailable(scope, 'depth-unknown', { level: depth, chainDepth: null }, {
          en: `ancestor:${depth} cannot be placed: this approval chain was handed over without per-level depth (only the direct ancestor and the last level are known); use parent for the direct ancestor or root for the last level`,
          zh: `ancestor:${depth} 无法定位：本次审批的会话链没有逐级深度信息（只知直接上级与链末）；直接上级用 parent，链末用 root`,
        }) };
      }
      level = levels.find(item => item.depth === depth);
      if (level === undefined || level.sessionId === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'beyond-chain', { level: depth, chainDepth: levels.length }, {
          en: `ancestor:${depth} does not exist: this approval chain has ${levels.length} ancestor level(s) above the current session`,
          zh: `ancestor:${depth} 不存在：本次审批的会话链在当前会话之上只有 ${levels.length} 级`,
        }) };
      }
      role = relation.alias === 'parent' ? 'parent' : level.role;
    } else {
      // 当前会话只按接件依据里已核实的上界读取；上界缺失（初次定位失败、账本与动作定位都没有位置）时写明缺项，
      // 不以最新历史补齐。
      if (currentCut === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', { level: 0, role: 'current' }, NO_CUT_TEXT) };
      }
      return { ok: true, scope, sessionId: chainCurrent, level: 0, role: 'current', bound: currentCut, basis: 'current' };
    }
    const { sessionId } = level;
    // 链末就是当前会话（主会话或普通分叉自身发起申请）：root 与 current 同一来源、同一上界。
    if (sessionId === chainCurrent) {
      if (currentCut === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', { level: 0, role: 'current' }, NO_CUT_TEXT) };
      }
      return { ok: true, scope, sessionId, level: 0, role: 'current', bound: currentCut, basis: 'current' };
    }
    const levelFields = { level: depth, role };
    if (level.throughSeq === null) {
      return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', levelFields, NO_ANCESTOR_CUT_TEXT(role, depth)) };
    }
    if (Number.isSafeInteger(level.throughSeq) && level.throughSeq >= -1) return { ok: true, scope, sessionId, ...levelFields, bound: level.throughSeq, basis: 'ancestor' };
    // 没有各级上界的来源一律按缺项处理：祖先没有可确认的接件位置时不按会话限定去读最新历史。
    const recorded = cutSeqs === undefined ? undefined : cutSeqs[sessionId];
    if (!Number.isSafeInteger(recorded) || recorded < -1) {
      return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', levelFields, NO_ANCESTOR_CUT_TEXT(role, depth)) };
    }
    return { ok: true, scope, sessionId, ...levelFields, bound: recorded, basis: 'ancestor' };
  };

  const stop = () => {
    if (aborted(signal)) return 'cancelled';
    if (remaining() <= 0) return 'timeout';
    return undefined;
  };

  /** 本次请求内的事件切片侧表：键为 sessionId 加 throughSeq；随请求结算释放。 */
  const contexts = new Map();
  const contextFor = (id, bound, events = []) => {
    if (!contexts.has(id)) {
      const context = { ...sourceContext(input.intake, id, bound), ...createAskCallIndex() };
      if (chain.lineage) {
        context.lineage = chain.lineage;
        const source = chain.lineage.find(item => item.sessionId === id);
        context.inherited ??= source?.inherited;
        context.from ??= source?.from;
      }
      for (const call of input.askCalls ?? []) if (call.sessionId === id && call.seq <= bound) indexAskCall(context, call.kind, call.callId, call.name, call.arguments, id, call.seq, call);
      contexts.set(id, context);
    }
    const context = contexts.get(id);
    if (events.length) {
      context.controlIndex ??= controlIndex(bound);
      context.controlIndex.add(events);
      context.facts = context.controlIndex.resolve();
    }
    for (const event of events) {
      if (event.type === 'plugin:timeline/import' && event.data?.continuation?.id) context.controls.add(event.data.continuation.id);
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        const start = event.type !== 'tool/call';
        indexAskCall(context, start ? 'start' : 'call', start ? event.data.subCallId : event.data.callId, event.data.name, event.data.arguments, id, event.seq, event.data);
      }
    }
    return context;
  };
  const facts = (event, id, bound, info) => {
    const context = contextFor(id, bound);
    const question = askQuestionContextOf(event, context);
    const pair = info.questionAnswer ?? question;
    // 用户自填文字可能很长。元数据仅提供原题位置与答复途径，正文由请求的分段返回。
    const compact = pair && JSON.stringify(pair).length > 400
      ? { callId: pair.callId, via: pair.via, questionSeq: pair.questionSeq, truncated: true } : pair;
    const refusal = event?.type === 'tool/result'
      ? refusalNoteOf(textOf(event.data?.message?.content), {
        sessionId: id,
        callId: event.data?.message?.toolCallId,
        isError: event.data?.message?.isError === true,
        lookup: refusalLookup,
        language: refusalLanguage,
      })
      : undefined;
    return { ...sourceFacts(event, context), source: info.sourceKind ?? 'unknown', category: info.category,
      ...(info.note ? { note: info.note } : {}),
      ...(refusal === undefined ? {} : { pluginNote: refusal.tag, refusalNote: refusal.note }),
      ...(info.questionAnswer ? { questionAnswer: compact } : question ? { question: compact } : {}) };
  };
  const slices = new Map();
  const sliceKey = (sessionId, bound) => `${sessionId}@${bound}`;
  const rangeOf = (events) => (events.length === 0 ? null : [events[0].seq, events.at(-1).seq]);

  /**
   * 从来源取得一份切片：优先一次观察（宿主一次物化整份日志，读取器内同一会话只观察一次），
   * 观察接口不可用时退回有界分页扫描。两条路径都只读不晚于接件上界的事件；没有已核实的上界时不读，
   * 由调用方按缺项返回。`beforeSeq` 只在有界扫描扩展更早范围时使用，`fresh` 绕过读取器的观察缓存
   * 重新物化（只在切片缺位置重取时使用）。
   */
  const fetchSlice = async (sessionId, bound, { beforeSeq, fresh = false } = {}) => {
    if (!Number.isSafeInteger(bound) || bound < -1) return { ok: false, error: { message: 'history read requires a confirmed approval cut' } };
    if (typeof reader.observe === 'function') {
      const observed = await reader.observe(sessionId, { projectionMode: 'none', ...(fresh ? { fresh: true } : {}) });
      if (observed.ok === true) {
        const context = contextFor(sessionId, bound);
        context.inherited ??= observed.inheritedEventCount;
        context.from ??= observed.header?.parentSession;
        const end = Math.min(beforeSeq ?? Infinity, bound + 1);
        let events;
        // 切片读取本身有界（最多 SCAN_MAX_EVENTS）；到点停下的判定留给调用方在扫描循环里按节流点报告 timeout，
        // 这样已有界地取到切片后仍能给出未查范围与续查位置，而不是把到点误写成来源不可用。
        try { events = observed.readRange ? await observed.readRange(-1, end, SCAN_MAX_EVENTS) : observed.events.filter(event => event.seq < end); }
        catch (error) { return { ok: false, cancelled: aborted(signal), error }; }
        const complete = !observed.readRange || events.length < SCAN_MAX_EVENTS || events[0]?.seq === 0;
        return { ok: true, via: 'observation', events, cursor: observed.cursor, complete, pages: 0 };
      }
      if (aborted(signal)) return { ok: false, cancelled: true, error: observed.error };
    }
    if (typeof reader.scan === 'function') {
      const ceiling = beforeSeq ?? bound + 1;
      const scanned = await reader.scan(sessionId, {
        afterSeq: -1,
        beforeSeq: ceiling, throughSeq: bound, deadline: remaining,
        maxEvents: SCAN_MAX_EVENTS,
        maxPages: SCAN_MAX_PAGES,
      });
      if (scanned.ok !== true) return { ok: false, cancelled: aborted(signal), error: scanned.error };
      return { ok: true, via: 'page', events: scanned.events, cursor: scanned.cursor, complete: scanned.complete === true, pages: scanned.pages ?? 0 };
    }
    return { ok: false, error: { message: 'session reader unavailable' } };
  };

  const recordRefetch = (slice, reason, previousRange) => {
    const record = { sessionId: slice.sessionId, throughSeq: slice.throughSeq, reason, previousRange, newRange: rangeOf(slice.events) };
    slice.refetches += 1;
    state.refetches += 1;
    state.sourceRefetches.push(record);
    return record;
  };

  /**
   * 切片是否覆盖本次需要的位置 `needed`（不大于 throughSeq）。不覆盖且来源游标当时落后于 throughSeq
   * （会话仍在回放、日志尚未到接件位置）时重取一次；有界扫描没到起点时向更早扩展一次。重取仍受同一
   * throughSeq 约束，并记一次 sourceRefetch。
   */
  const ensureCoverage = async (slice, needed) => {
    if (!Number.isSafeInteger(needed) || needed < 0) return { ok: true, slice };
    if (needed <= slice.latestSeq && (slice.complete || needed >= slice.earliestSeq)) return { ok: true, slice };
    const newestGap = slice.cursor < slice.throughSeq && needed > slice.latestSeq;
    const oldestGap = slice.complete !== true && needed < slice.earliestSeq;
    if ((!newestGap && !oldestGap) || (newestGap && slice.refetches >= SLICE_REFETCH_MAX)) return { ok: true, slice };
    const stopped = stop();
    if (stopped !== undefined) return { ok: true, slice, stopped };
    const previousRange = rangeOf(slice.events);
    const fetched = newestGap
      ? await fetchSlice(slice.sessionId, slice.throughSeq, { fresh: true })
      : await fetchSlice(slice.sessionId, slice.throughSeq, { beforeSeq: slice.earliestSeq });
    if (fetched.ok !== true) return { ok: true, slice };
    contextFor(slice.sessionId, slice.throughSeq, fetched.events);
    if (newestGap) {
      Object.assign(slice, { events: fetched.events, cursor: fetched.cursor, latestSeq: fetched.events.at(-1)?.seq ?? -1, earliestSeq: fetched.events[0]?.seq, complete: fetched.complete, via: fetched.via, pages: fetched.pages });
    } else {
      // 扩展只补更早的事件；已有的较新事件保留，切片整体是否到起点取决于这次扩展。
      slice.events = [...fetched.events, ...slice.events];
      slice.earliestSeq = slice.events[0]?.seq;
      slice.complete = fetched.complete === true;
    }
    const refetch = recordRefetch(slice, newestGap ? 'cursor-behind' : 'older-range', previousRange);
    if (oldestGap && slice.earliestSeq < previousRange[0] && needed < slice.earliestSeq && !slice.complete) return ensureCoverage(slice, needed);
    return { ok: true, slice, refetch };
  };

  /**
   * 取某来源在本次请求里的切片。首次取得后缓存在侧表；`needed` 是本次需要的不晚于 throughSeq 的位置。
   * `materialize: false` 时没有切片不为此物化整份日志（单条读取按位置取一页），只复用已有切片。
   * 读取失败不缓存：来源是否可读以每次实际结果为准。
   */
  const sourceOf = async (sessionId, bound, { needed, materialize = true } = {}) => {
    const key = sliceKey(sessionId, bound);
    const existing = slices.get(key);
    if (existing !== undefined) return ensureCoverage(existing, needed);
    if (materialize !== true) return { ok: true, slice: undefined };
    const fetched = await fetchSlice(sessionId, bound);
    if (fetched.ok !== true) return { ok: false, ...fetched };
    const slice = {
      key,
      sessionId,
      throughSeq: bound,
      events: fetched.events,
      cursor: fetched.cursor,
      latestSeq: fetched.events.at(-1)?.seq ?? -1,
      earliestSeq: fetched.events[0]?.seq,
      complete: fetched.complete === true,
      via: fetched.via,
      pages: fetched.pages,
      refetches: 0,
    };
    contextFor(sessionId, bound, slice.events);
    slices.set(key, slice);
    return ensureCoverage(slice, needed);
  };

  /**
   * 未查范围：停在哪条事件，序号更小的材料就都还没查；来源窗口没覆盖到起点、又没有任何已查事件时，
   * 整个可读窗口都算未查。序号从 0 起；`upperSeq` 小于 0 时可读窗口为空，不给范围。
   */
  const unscannedOf = (oldestSeq, upperSeq) => {
    if (typeof oldestSeq === 'number') return oldestSeq > 0 ? [{ range: [0, oldestSeq - 1] }] : [];
    return Number.isSafeInteger(upperSeq) && upperSeq >= 0 ? [{ range: [0, upperSeq] }] : [];
  };

  // ── 按来源浏览/查找用户原话（design §3.3、§3.4；requirements §6.6.3 `source=user`）───────────
  /** 来源目录由装配按已读事件登记；只含位置与正文首部，不是新的授权材料。 */
  const userSourceDirectory = input.userSourceDirectory ?? input.materials?.userSourceDirectory;
  /**
   * 目录是否尚未确认覆盖目标会话的最早一条。目录来自装配，`earliestVerified` 只描述当前会话；
   * 对祖先/root 不能沿用当前会话的结论，一律按未覆盖处理，由调用方给出 nextBeforeSeq 回落有界扫描。
   * @param {string} sessionId 目标会话
   * @returns {boolean}
   */
  const directoryIncompleteFor = (sessionId) => {
    if (userSourceDirectory === null || userSourceDirectory === undefined) return true;
    if (userSourceDirectory.earliestVerified !== true) return true;
    const current = userSourceDirectory.currentSessionId;
    return typeof current === 'string' && current.length > 0 ? sessionId !== current : false;
  };
  /** 目录或按类别补扫的单次上限：一次不会重读整段十万级历史。 */
  const USER_SOURCE_BROWSE_SCANNED = 20000;
  const USER_SOURCE_BROWSE_PAGES = 64;
  /** 来源缺口按类别扫描的预算；测试可经 `input.userSourceScanLimits` 显式缩小（仍按同一签名传给 scanTypes）。 */
  const userSourceScanLimits = () => {
    const override = input.userSourceScanLimits ?? {};
    const num = (key, fallback) => (Number.isSafeInteger(override?.[key]) && override[key] > 0 ? override[key] : fallback);
    return {
      maxExamined: num('maxExamined', GAP_SCAN_LIMITS.maxExamined),
      maxScanned: num('maxScanned', GAP_SCAN_LIMITS.maxScanned),
      maxPages: num('maxPages', GAP_SCAN_LIMITS.maxPages),
      pageMessages: num('pageMessages', GAP_SCAN_LIMITS.pageMessages),
      maxBytes: num('maxBytes', GAP_SCAN_LIMITS.maxBytes),
    };
  };
  /** 把区间列表归一成升序、互不相邻的闭区间，并裁到 `[0, upper-1]`。 */
  const normalizeRanges = (ranges, upper) => {
    const list = [];
    for (const raw of Array.isArray(ranges) ? ranges : []) {
      const range = Array.isArray(raw) ? raw : raw?.range;
      if (!Array.isArray(range) || range.length < 2) continue;
      let [a, b] = range;
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) continue;
      if (a > b) [a, b] = [b, a];
      a = Math.max(0, a);
      b = Math.min(upper - 1, b);
      if (a <= b) list.push([a, b]);
    }
    list.sort((left, right) => left[0] - right[0]);
    const merged = [];
    for (const range of list) {
      const last = merged.at(-1);
      if (last !== undefined && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    return merged;
  };
  /** 该会话在 `[0, upper-1]` 内已完整扫描过的区间；祖先不能沿用当前会话的覆盖结论。 */
  const coveredFor = (sessionId, upper) => {
    const dir = userSourceDirectory;
    if (dir === null || dir === undefined) return [];
    const bySession = dir.coveredBySession;
    const hasMeta = (bySession !== null && typeof bySession === 'object') || Array.isArray(dir.covered);
    if (!hasMeta) {
      // 旧目录没有覆盖区间元数据：仅在当前会话已确认最早一条时按已覆盖处理，不误扫整段历史。
      const current = dir.currentSessionId;
      return dir.earliestVerified === true && (typeof current !== 'string' || current.length === 0 || current === sessionId)
        ? normalizeRanges([[0, upper - 1]], upper)
        : [];
    }
    const current = Array.isArray(bySession?.[sessionId])
      ? bySession[sessionId]
      : (sessionId === dir.currentSessionId ? dir.covered : []);
    return normalizeRanges(current, upper);
  };
  /** 已知覆盖区间之外的缺口（升序）。 */
  const gapsOf = (covered, upper) => {
    const gaps = [];
    let cursor = 0;
    for (const [a, b] of covered) {
      if (a > cursor) gaps.push([cursor, a - 1]);
      cursor = Math.max(cursor, b + 1);
    }
    if (cursor <= upper - 1) gaps.push([cursor, upper - 1]);
    return gaps;
  };
  const dirDroppedRangesFor = (sessionId, upper) => normalizeRanges(
    (Array.isArray(userSourceDirectory?.dirDroppedRanges) ? userSourceDirectory.dirDroppedRanges : [])
      .filter((item) => item !== null && typeof item === 'object' && item.sessionId === sessionId && Array.isArray(item.range)),
    upper,
  );
  const mergeRanges = (lists) => {
    const all = [];
    for (const list of lists) for (const range of list ?? []) all.push([range[0], range[1]]);
    all.sort((left, right) => left[0] - right[0]);
    const merged = [];
    for (const range of all) {
      const last = merged.at(-1);
      if (last !== undefined && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    return merged;
  };
  /** 缺口 + 目录已裁区间（被 USER_SOURCE_ENTRY_MAX 裁掉的条目不在目录里，翻页经过时必须按类别重读）。 */
  const gapsWithDropped = (covered, dropped, upper) => mergeRanges([
    gapsOf(covered, upper),
    (dropped ?? []).filter(([a, b]) => a <= upper - 1).map(([a, b]) => [Math.max(0, a), Math.min(b, upper - 1)]).filter(([a, b]) => a <= b),
  ]);
  const userSourceEntriesOf = (sessionId, bound) => {
    const entries = Array.isArray(userSourceDirectory?.entries) ? userSourceDirectory.entries : [];
    return entries.filter((entry) => entry?.sessionId === sessionId && Number.isSafeInteger(entry.seq) && entry.seq <= bound);
  };
  /** `source` 参数校验：省略表示全部来源，只有明确的 user 才按用户来源筛选。 */
  const sourceFilterOf = (args) => {
    if (args.source === undefined) return { ok: true, userOnly: false };
    if (args.source !== 'user') {
      state.failures += 1;
      return { ok: false, result: { status: 'error', code: 'INVALID_ARGUMENTS', argument: 'source', message: 'source must be "user" when given' } };
    }
    return { ok: true, userOnly: true };
  };
  /** 原始事件是否可能承载用户原话或相关问答；分类与配对仍由 classifyEvent 完成。 */
  const userSourceCandidate = (event) => {
    if (event?.type === 'user/message') {
      const kind = messageOf(event)?.source?.kind ?? event.data?.source?.kind;
      return kind === 'user' || kind === 'user-question-reply';
    }
    if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch-start') return event.data?.name === 'ask_user_question';
    if (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch') {
      const resultCallId = askResultCallId(event);
      return event.data?.name === 'ask_user_question'
        || (typeof resultCallId === 'string' && askCallIds.has(resultCallId))
        || (typeof event.data?.message?.toolCallId === 'string' && event.data?.message?.source?.kind === 'ask-user-question');
    }
    return false;
  };
  /** 已分类事件是否属于用户原话或相关问答（用户自答/询问答复，含未核实但与提问配对的线索）。 */
  const userSourceClassified = (event, info) => {
    if (event?.type === 'user/message') {
      const kind = messageOf(event)?.source?.kind ?? event.data?.source?.kind;
      return kind === 'user' || kind === 'user-question-reply';
    }
    return info?.questionAnswer !== undefined || info?.sourceKind === 'ask-user-question'
      || (userSourceCandidate(event) && (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch'));
  };
  /**
   * 按来源浏览时的一条结果：优先读原事件（正文仍完整），失败时只退回目录里已核实的首部。
   * 不把目录首部说成全文。
   */
  const userSourceItemOf = async (sessionId, seq, bound, scope) => {
    const entry = userSourceEntriesOf(sessionId, bound).find((item) => item.seq === seq);
    const directoryItemOf = (note) => ({
      seq: entry.seq, time: entry.time, type: entry.type, source: entry.category,
      sourceKind: entry.sourceKind,
      text: entry.text,
      ...(entry.clipped === true ? { textClipped: true, chars: entry.chars, note: `目录只保留正文首部；完整原文用 history_page eventSeq=${entry.seq} 读取` } : {}),
      ...(note === undefined ? {} : { note }),
    });
    const fetched = await eventAt(sessionId, seq);
    if (fetched.ok === true && fetched.event !== undefined) {
      const event = fetched.event;
      const context = contextFor(sessionId, bound);
      const info = context.facts?.get(seq) ?? classifyEvent(event, context);
      if (!userSourceClassified(event, info)) {
        // 目录已有条目：重读后分类不符以目录条目回退并标注，不静默丢弃（ISS-619/620 7→5 漏项）。
        if (entry !== undefined) return { ...directoryItemOf(), note: 'reclassify-mismatch' };
        return undefined;
      }
      const materials = await materialsOf(sessionId, event, scope, bound);
      const shadowed = shadowedSeqsOf(sliceEvents.get(sessionId) ?? []);
      return {
        seq, time: event.time, type: event.type, ...facts(event, sessionId, bound, info), data: event.data,
        ...(materials.length === 0 ? {} : { materials }),
        ...(shadowed.has(seq) && info.category !== 'summary' ? { shadowed: true } : {}),
      };
    }
    if (fetched.cancelled === true) return { cancelled: true };
    if (entry === undefined) return undefined;
    // 重读失败：目录条目回退并标注重分类不符（保留已核实首部与位置）。
    return { ...directoryItemOf(), note: 'reclassify-mismatch' };
  };
  // 浏览时只用于判断遮蔽的最近事件位置；按需读取只取一条/一页，不整段倾倒。
  const sliceEvents = new Map();

  /**
   * `source=user` 的搜索：先查装配登记的来源目录（位置与正文首部），命中不足时按类别有界扫描
   * 补查未登记的位置。摘要只定位，不把目录当授权；截断时交回 nextBeforeSeq 继续更早位置。
   */
  async function searchUserSource({ args, scope, sessionId, bound, beforeSeq, limit }) {
    const upper = beforeSeq === undefined ? bound + 1 : Math.min(bound + 1, beforeSeq);
    const entries = userSourceEntriesOf(sessionId, bound)
      .filter((entry) => entry.seq < upper)
      .sort((a, b) => b.seq - a.seq);
    const remainingEntries = entries.slice();
    const needle = String(args.query).toLowerCase();
    const limits = userSourceScanLimits();
    // 没有来源目录时不能把整段历史物化成切片：从新到旧按类别有界扫描，先匹配用户原话/问答，
    // 未扫到的更早位置交回 nextBeforeSeq，由模型继续查。
    if (entries.length === 0) return searchUserSourceByScan({ args, scope, sessionId, bound, beforeSeq, upper, limit, needle });
    const context = contextFor(sessionId, bound);
    const droppedRanges = dirDroppedRangesFor(sessionId, upper);
    const hits = [];
    let covered = coveredFor(sessionId, upper);
    let examined = 0;
    let bytesUsed = 0;
    let lastExamined;
    let truncatedBy;
    let budgetEntry;
    let omittedByReclassify = 0;
    let scanStopSeq;
    let pos = upper;
    // 搜索也和翻页一样严格按位置从新到旧合并目录条目与未扫缺口（含目录被裁区间）：
    // 不能先穷尽全部目录条目、再扫描旧缺口，否则命中上限会先填满较旧条目而跳过更新的撤销。
    for (let guard = 0; guard < 100000 && hits.length < limit; guard += 1) {
      while (remainingEntries.length > 0 && remainingEntries[0].seq >= pos) remainingEntries.shift();
      const nextEntry = remainingEntries[0];
      const gaps = gapsWithDropped(covered, droppedRanges, upper)
        .map(([a, b]) => [a, Math.min(b, pos - 1)])
        .filter(([a, b]) => a <= b);
      const nextGap = gaps.at(-1);
      if (nextEntry !== undefined && (nextGap === undefined || nextEntry.seq > nextGap[1])) {
        examined += 1;
        lastExamined = nextEntry;
        pos = nextEntry.seq;
        remainingEntries.shift();
        let haystack = String(nextEntry.text ?? '');
        let matched = haystack.toLowerCase().includes(needle);
        if (!matched && nextEntry.clipped === true) {
          // 目录只留正文首部：首部未命中时经 eventAt 重读全文再搜，并计入字节预算（ISS-619）。
          const fetched = await eventAt(sessionId, nextEntry.seq);
          if (fetched.ok === true && fetched.event !== undefined) {
            const info = context.facts?.get(nextEntry.seq) ?? classifyEvent(fetched.event, context);
            const full = info.text ?? searchableTextOf(fetched.event);
            bytesUsed += Buffer.byteLength(full, 'utf8');
            if (bytesUsed > limits.maxBytes) { truncatedBy = 'search-budget'; budgetEntry = nextEntry; break; }
            haystack = full;
            matched = full.toLowerCase().includes(needle);
          } else {
            // 目录只有正文首部且全文重读失败：不能把“首部未命中”当作已查完继续向前。
            truncatedBy = 'unavailable';
            scanStopSeq = nextEntry.seq + 1;
            break;
          }
        }
        if (matched) {
          hits.push({
            seq: nextEntry.seq, type: nextEntry.type, source: nextEntry.category, sourceKind: nextEntry.sourceKind,
            excerpt: excerptOf(haystack, args.query),
            ...(nextEntry.clipped === true ? { textClipped: true, chars: nextEntry.chars, note: `目录只保留正文首部；未命中首部时已重读全文检索，仍需全文用 history_page eventSeq=${nextEntry.seq}` } : {}),
          });
        }
        if (examined % SCAN_CHUNK === 0) {
          const stopReason = stop();
          if (stopReason !== undefined) {
            return userSourceSearchResult({ args, scope, sessionId, bound, beforeSeq, upper, hits, examined, lastExamined, entries, truncatedBy: stopReason, partial: true, covered, omittedByReclassify });
          }
          await yieldToLoop();
        }
        continue;
      }
      if (nextGap === undefined) break;
      const gap = nextGap;
      if (typeof reader.scanTypes !== 'function') {
        truncatedBy = 'unavailable';
        // 失败/不可用的缺口是最新的未查位置：续查游标取该缺口上界（fail closed，不退回较旧条目跳过它）。
        scanStopSeq = gap[1] + 1;
        break;
      }
      const scanned = await reader.scanTypes(sessionId, {
        afterSeq: gap[0] - 1, beforeSeq: gap[1] + 1, keep: (event) => userSourceCandidate(event),
        ...limits, deadline: remaining,
      });
      if (scanned.ok !== true) {
        state.failures += 1;
        truncatedBy = 'unavailable';
        scanStopSeq = gap[1] + 1;
        break;
      }
      const scanEvents = (scanned.events ?? []).slice().sort((a, b) => b.seq - a.seq);
      let stoppedAtHit = false;
      for (const event of scanEvents) {
        examined += 1;
        lastExamined = { seq: event.seq, scan: true };
        pos = event.seq;
        const info = context.facts?.get(event.seq) ?? classifyEvent(event, context);
        if (!userSourceClassified(event, info)) { omittedByReclassify += 1; continue; }
        const hay = info.text ?? searchableTextOf(event);
        if (hay.toLowerCase().includes(needle)) {
          hits.push({ seq: event.seq, type: event.type, source: 'user', sourceKind: info.sourceKind ?? 'user', excerpt: excerptOf(hay, args.query) });
          if (hits.length >= limit) { stoppedAtHit = true; break; }
        }
      }
      const scanCovered = Array.isArray(scanned.covered) && scanned.covered.length >= 2 ? scanned.covered : null;
      if (stoppedAtHit) {
        // 扫描器可能已读到更旧事件，但命中达上限后不再交付；只把实际交付到命中处的上段并入覆盖，
        // 续查从当前命中位置之前继续，不能把未交付的更旧范围说成已查完。
        covered = normalizeRanges([...covered, [pos, gap[1]]], upper);
        truncatedBy = 'hit-limit';
        break;
      }
      if (scanned.complete === true) {
        covered = normalizeRanges([...covered, [gap[0], gap[1]]], upper);
        continue;
      }
      if (scanCovered !== null) covered = normalizeRanges([...covered, [scanCovered[0], gap[1]]], upper);
      truncatedBy = 'scan-incomplete';
      scanStopSeq = scanCovered?.[0] ?? gap[1];
      break;
    }
    // 扫描读取失败时保留 truncatedBy='unavailable'：未查到的缺口不能因一次读取失败而被谎报为已查完。
    const moreByHitLimit = truncatedBy === undefined && hits.length >= limit;
    hits.sort((a, b) => a.seq - b.seq);
    return userSourceSearchResult({
      args, scope, sessionId, bound, beforeSeq, upper, hits, examined, lastExamined, entries,
      truncatedBy: truncatedBy ?? (moreByHitLimit ? 'hit-limit' : undefined),
      covered, omittedByReclassify,
      ...(budgetEntry === undefined ? {} : { unsearchedAfterChar: String(budgetEntry.text ?? '').length, unsearchedSeq: budgetEntry.seq }),
      ...(scanStopSeq === undefined ? {} : { scanStopSeq }),
    });
  }

  function userSourceSearchResult({ args, scope, sessionId, bound, beforeSeq, upper, hits, examined, lastExamined, entries, truncatedBy, partial = false, covered, omittedByReclassify = 0, unsearchedAfterChar, unsearchedSeq, scanStopSeq }) {
    const oldestEntry = entries.at(-1);
    // 目录没确认覆盖最早一条时，最后的条目之后仍可能有未登记的用户原话；交回 beforeSeq 让下一次
    // 调用进入按类别有界扫描，不把「目录用尽」写成「历史查完」。
    const directoryIncomplete = directoryIncompleteFor(sessionId);
    const moreInDirectory = lastExamined !== undefined && entries.some((entry) => entry.seq < lastExamined.seq);
    const hasMore = truncatedBy !== undefined || moreInDirectory || (directoryIncomplete && lastExamined !== undefined && scanStopSeq === undefined);
    const nextBeforeSeq = (truncatedBy === 'scan-incomplete' || truncatedBy === 'unavailable') && scanStopSeq !== undefined
      ? scanStopSeq
      : (hasMore ? (lastExamined?.seq ?? oldestEntry?.seq) : undefined);
    const complete = truncatedBy === undefined && !moreInDirectory && !(directoryIncomplete && lastExamined !== undefined);
    const coveredRanges = Array.isArray(covered) ? covered : [];
    const unscannedRanges = hasMore ? gapsOf(coveredRanges, upper) : [];
    return {
      status: hits.length === 0 ? 'empty' : 'ok',
      source: 'user',
      scope, sessionId,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      scanned: examined,
      incomplete: directoryIncomplete,
      complete,
      cutSeq: bound,
      ...(partial ? { status: 'timeout' } : {}),
      ...(oldestEntry === undefined || lastExamined === undefined ? {} : { seqRange: [oldestEntry.seq, entries[0].seq] }),
      truncated: hasMore,
      hasMore,
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
      ...(hasMore ? { truncatedBy: truncatedBy ?? 'hit-limit', unscanned: unscannedOf(nextBeforeSeq, upper), ...(unscannedRanges.length === 0 ? {} : { unscannedRanges }) } : {}),
      ...(coveredRanges.length === 0 ? {} : { covered: coveredRanges }),
      ...(omittedByReclassify > 0 ? { omittedByReclassify } : { omittedByReclassify: 0 }),
      ...(unsearchedAfterChar === undefined ? {} : { unsearchedAfterChar, unsearchedSeq }),
      ...(directoryIncomplete ? { note: '用户来源目录尚未确认覆盖此会话的最早一条；空结果或用尽目录不证明没有限制或撤销，可用 history_page source=user 继续向更早翻页' } : {}),
      ...(hits.length === 0 ? { note: complete === true ? '用户来源中没有命中；这不证明没有限制或撤销' : '用户来源中尚未命中；仍有未查范围，这不证明没有限制或撤销' } : {}),
      total: hits.length,
      hits,
    };
  }

  /**
   * 没有来源目录时的 `source=user` 搜索：从新到旧按类别有界扫描，流水只计检查数；
   * 命中达到上限或预算用尽时交回 nextBeforeSeq 与未扫范围，不从头重查已查事件。
   */
  async function searchUserSourceByScan({ args, scope, sessionId, bound, beforeSeq, upper, limit, needle }) {
    if (typeof reader.scanTypes !== 'function') {
      return { status: 'unavailable', code: 'SCOPE_UNAVAILABLE', level: resolveScope(scope).level, scope, sessionId, reason: 'source=user search requires a session reader with scanTypes' };
    }
    const limits = userSourceScanLimits();
    const scanned = await reader.scanTypes(sessionId, {
      afterSeq: -1,
      beforeSeq: upper,
      keep: (event) => userSourceCandidate(event),
      ...limits,
      deadline: remaining,
    });
    if (scanned.ok !== true) {
      state.failures += 1;
      return { status: 'unavailable', code: 'SCOPE_UNAVAILABLE', scope, sessionId, reason: scanned.error?.message ?? 'scan-failed' };
    }
    const context = contextFor(sessionId, bound);
    const events = (scanned.events ?? []).slice().sort((a, b) => b.seq - a.seq);
    const hits = [];
    let lastExamined;
    let scannedCandidates = 0;
    for (const event of events) {
      const info = context.facts?.get(event.seq) ?? classifyEvent(event, context);
      if (!userSourceClassified(event, info)) continue;
      lastExamined = event;
      scannedCandidates += 1;
      const haystack = info.text ?? searchableTextOf(event);
      if (haystack.toLowerCase().includes(needle)) {
        const materials = await materialsOf(sessionId, event, scope, bound);
        const hit = { seq: event.seq, type: event.type, source: 'user', sourceKind: info.sourceKind ?? 'user', excerpt: excerptOf(haystack, args.query), ...(materials.length === 0 ? {} : { materials }) };
        hits.push(hit);
        if (hits.length >= limit) break;
      }
      if (scannedCandidates % SCAN_CHUNK === 0) await yieldToLoop();
    }
    hits.sort((a, b) => a.seq - b.seq);
    const complete = scanned.complete === true;
    const lowest = scanned.covered?.[0];
    const nextBeforeSeq = complete
      ? (lastExamined !== undefined ? lastExamined.seq : lowest)
      : (lowest ?? (lastExamined === undefined ? undefined : lastExamined.seq));
    const hasMore = complete !== true || hits.length >= limit;
    const coveredRanges = normalizeRanges(Array.isArray(scanned.covered) ? [scanned.covered] : [], upper);
    return {
      status: hits.length === 0 ? 'empty' : 'ok',
      source: 'user',
      scope, sessionId,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      scanned: scannedCandidates,
      incomplete: complete !== true,
      complete: complete === true && hits.length < limit,
      cutSeq: bound,
      truncated: hasMore,
      hasMore,
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
      ...(hasMore ? { truncatedBy: scanned.complete !== true ? 'scan-incomplete' : 'hit-limit', unscanned: unscannedOf(nextBeforeSeq, upper), ...(coveredRanges.length === 0 ? {} : { unscannedRanges: gapsOf(coveredRanges, upper) }) } : {}),
      ...(coveredRanges.length === 0 ? {} : { covered: coveredRanges }),
      omittedByReclassify: 0,
      ...(hits.length === 0 ? { note: '按来源的有界扫描没有命中；更早位置仍未查完时不证明没有限制或撤销' } : {}),
      total: hits.length,
      hits,
    };
  }

  /**
   * `source=user` 的翻页：从来源目录取较新的一批位置，逐条读原事件；目录没有的位置按类别有界补扫，
   * 一次最多检查 `USER_SOURCE_BROWSE_SCANNED` 条原始事件，翻页位置按实际交付的条目标出。
   */
  async function pageUserSource({ args, scope, sessionId, bound, maxMessages }) {
    const upper = typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) ? Math.min(bound + 1, args.beforeSeq) : bound + 1;
    const stopBefore = stop();
    if (stopBefore !== undefined) return { status: stopBefore, scope, sessionId, events: [], hasMore: false, source: 'user' };
    const entries = userSourceEntriesOf(sessionId, bound)
      .filter((entry) => entry.seq < upper)
      .sort((a, b) => b.seq - a.seq);
    let covered = coveredFor(sessionId, upper);
    const droppedRanges = dirDroppedRangesFor(sessionId, upper);
    const limits = userSourceScanLimits();
    const context = contextFor(sessionId, bound);
    const shown = [];
    let omittedByReclassify = 0;
    let truncatedBy;
    let nextBeforeSeq;
    let hasMore = false;
    let pos = upper;
    /** 当前 `pos` 以下仍需按类别重读的缺口（含目录已裁区间）。 */
    const gapFor = (limit) => gapsWithDropped(covered, droppedRanges.filter(([a, b]) => a <= limit - 1), limit);
    // 目录按覆盖区间与缺口统一向更早推进：区间内取目录条目；无条目处（含被裁区间）先按类别有界扫描缺口。
    for (let guard = 0; shown.length < maxMessages && guard < 100000; guard += 1) {
      const remainingEntries = entries.filter((entry) => entry.seq < pos);
      const nextEntry = remainingEntries[0];
      const gaps = gapFor(pos);
      const nextGap = gaps.at(-1);
      // 按位置从新到旧：缺口比最老的目录条目更新时先扫描缺口，避免跳过中段（ISS-620）。
      if (nextEntry !== undefined && (nextGap === undefined || nextEntry.seq > nextGap[1])) {
        const item = await userSourceItemOf(sessionId, nextEntry.seq, bound, scope);
        if (item?.cancelled === true) return { status: 'cancelled', scope, sessionId, events: [], hasMore: false, source: 'user' };
        if (item !== undefined) shown.push(item);
        pos = nextEntry.seq;
        continue;
      }
      if (nextGap === undefined) { hasMore = false; break; }
      if (typeof reader.scanTypes !== 'function') {
        return { status: 'unavailable', code: 'SCOPE_UNAVAILABLE', level: resolveScope(scope).level, scope, sessionId, reason: 'source=user browse requires a session reader with scanTypes' };
      }
      const gap = nextGap;
      const scanned = await reader.scanTypes(sessionId, {
        afterSeq: gap[0] - 1,
        beforeSeq: gap[1] + 1,
        keep: (event) => userSourceCandidate(event),
        ...limits,
        deadline: remaining,
      });
      if (scanned.ok !== true) {
        state.failures += 1;
        return { status: 'unavailable', code: 'SCOPE_UNAVAILABLE', scope, sessionId, reason: scanned.error?.message ?? 'scan-failed' };
      }
      const scanEvents = (scanned.events ?? []).slice().sort((a, b) => b.seq - a.seq);
      const scanCovered = Array.isArray(scanned.covered) && scanned.covered.length >= 2 ? scanned.covered : null;
      const classified = [];
      for (const event of scanEvents) {
        const info = context.facts?.get(event.seq) ?? classifyEvent(event, context);
        if (!userSourceClassified(event, info)) { omittedByReclassify += 1; continue; }
        classified.push(event);
      }
      let undelivered = false;
      for (const event of classified) {
        if (shown.length >= maxMessages) { undelivered = true; break; }
        const item = await userSourceItemOf(sessionId, event.seq, bound, scope);
        if (item?.cancelled === true) return { status: 'cancelled', scope, sessionId, events: [], hasMore: false, source: 'user' };
        if (item === undefined) { omittedByReclassify += 1; continue; }
        shown.push(item);
      }
      if (scanned.complete === true) {
        if (undelivered) {
          const lastSeq = shown.at(-1)?.seq;
          if (typeof lastSeq === 'number') {
            covered = normalizeRanges([...covered, [lastSeq, gap[1]]], upper);
            truncatedBy = 'page-limit';
            hasMore = true;
            nextBeforeSeq = lastSeq;
          } else {
            covered = normalizeRanges([...covered, [gap[0], gap[1]]], upper);
            pos = gap[0];
            continue;
          }
          break;
        }
        covered = normalizeRanges([...covered, [gap[0], gap[1]]], upper);
        pos = gap[0];
      } else {
        const stopSeq = scanCovered?.[0] ?? gap[1];
        const lastDelivered = shown.at(-1)?.seq;
        if (undelivered && typeof lastDelivered === 'number' && lastDelivered > stopSeq) {
          // 已扫描到更早位置但有候选未交付：只把已交付上沿并入覆盖，下次从最后交付位置继续，不跳过未交付候选。
          covered = normalizeRanges([...covered, [lastDelivered, gap[1]]], upper);
          nextBeforeSeq = lastDelivered;
          truncatedBy = 'page-limit';
        } else {
          covered = normalizeRanges([...covered, [stopSeq, gap[1]]], upper);
          nextBeforeSeq = stopSeq;
          truncatedBy = 'scan-incomplete';
        }
        hasMore = true;
        break;
      }
    }
    if (truncatedBy === undefined && shown.length >= maxMessages) {
      const remainingEntries = entries.some((entry) => entry.seq < pos);
      const gapsBelow = gapFor(pos);
      if (remainingEntries || gapsBelow.length > 0) {
        hasMore = true;
        nextBeforeSeq = shown.at(-1)?.seq ?? pos;
        truncatedBy = remainingEntries ? 'page-limit' : 'scan-incomplete';
      }
    }
    if (truncatedBy === undefined && shown.length === 0) {
      // 没有条目但仍有缺口：保留续查位置，避免空页被当成结束。
      const gapsLeft = gapFor(upper);
      if (gapsLeft.length > 0) {
        hasMore = true;
        nextBeforeSeq = gapsLeft.at(-1)[1] + 1 > 0 ? gapsLeft.at(-1)[1] + 1 : 0;
        truncatedBy = 'scan-incomplete';
      } else if (directoryIncompleteFor(sessionId) && Number.isSafeInteger(upper) && upper > 0) {
        hasMore = true;
        nextBeforeSeq = upper - 1 > 0 ? upper - 1 : 0;
      }
    }
    const directoryIncomplete = directoryIncompleteFor(sessionId);
    const shownEvents = shown.sort((a, b) => a.seq - b.seq);
    const ranges = normalizeRanges(covered, bound + 1);
    const unscannedRanges = gapsOf(ranges, upper);
    return {
      status: shownEvents.length === 0 ? 'empty' : 'ok',
      source: 'user',
      scope, sessionId,
      ...(args.beforeSeq === undefined ? {} : { beforeSeq: args.beforeSeq }),
      cutSeq: bound,
      seqRange: shownEvents.length === 0 ? null : [shownEvents[0].seq, shownEvents.at(-1).seq],
      hasMore,
      incomplete: directoryIncomplete || unscannedRanges.length > 0,
      truncated: hasMore,
      ...(truncatedBy === undefined ? {} : { truncatedBy }),
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
      ...(ranges.length === 0 ? {} : { covered: ranges }),
      unscannedRanges,
      dirDroppedRanges: droppedRanges,
      omittedByReclassify,
      events: shownEvents,
      ...(hasMore ? { note: '按来源翻页在当前预算内未到会话起点或仍有未查缺口；用 beforeSeq 继续，空结果不证明没有限制' } : {}),
    };
  }

  /** 来源不可读时的统一返回：不带正文，不写成空结果。 */
  const sourceUnavailable = (scope, sessionId, source) => ({ status: 'unavailable', code: 'SCOPE_UNAVAILABLE', level: resolveScope(scope).level, scope, sessionId, reason: source.error?.message ?? 'observe-failed' });

  /**
   * 搜索一次：从最晚事件向更早扫描，到界（命中上限、事件上限、取消、总时限）或扫到起点为止。
   * 未查完时交回未查范围与 `nextBeforeSeq`；真的扫到起点才明确 `truncated: false`。
   */
  async function search(args) {
    const query = typeof args.query === 'string' ? args.query : '';
    const scope = args.scope;
    const limit = clampInt(args.limit, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    if (query.trim().length === 0 || query.length > HISTORY_QUERY_MAX_CHARS) return { status: 'error', code: 'INVALID_QUERY', message: `query must be 1–${HISTORY_QUERY_MAX_CHARS} characters` };
    const sourceFilter = sourceFilterOf(args);
    if (sourceFilter.ok !== true) return sourceFilter.result;
    // 续查位置只能原样回填上次的 nextBeforeSeq；类型不对时不猜一个位置继续。
    let beforeSeq;
    if (args.beforeSeq !== undefined) {
      if (typeof args.beforeSeq !== 'number' || !Number.isInteger(args.beforeSeq) || args.beforeSeq < 0) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_BEFORE_SEQ', message: 'beforeSeq must be a non-negative integer copied from nextBeforeSeq' };
      }
      beforeSeq = args.beforeSeq;
    }
    const resolved = resolveScope(scope);
    if (resolved.ok !== true) return resolved.result;
    const { sessionId, bound } = resolved;
    // 每个来源的接件上界已知：晚于上界的续查位置读不到，也不退回成从头搜索。
    if (beforeSeq !== undefined && beforeSeq > bound + 1) {
      state.failures += 1;
      return { status: 'error', code: 'BEYOND_CUT', scope, sessionId, beforeSeq, message: `beforeSeq must be within the approval cut (<= ${bound + 1})` };
    }
    state.searches += 1;
    const sourceOnly = sourceFilter.userOnly === true;
    // 按来源查用户原话：装配已登记的来源目录直接定位；目录没有该会话位置时按类别有界扫描，
    // 始终不把整段历史物化成一个切片。
    if (sourceOnly) {
      return searchUserSource({ args, scope, sessionId, bound, beforeSeq, limit });
    }
    const upperSeq = beforeSeq === undefined ? bound : Math.min(bound, beforeSeq - 1);
    // 切片按 throughSeq 物化一次；续查位置只用于在切片内过滤，不触发新一轮整份读取。
    const source = await sourceOf(sessionId, bound, { needed: upperSeq });
    if (source.ok !== true) return sourceUnavailable(scope, sessionId, source);
    const slice = source.slice;
    const missingTail = slice.latestSeq < upperSeq;
    const incomplete = slice.complete !== true || missingTail;
    // 续查位置晚于来源当前最新事件说明那段材料已不在（压缩或替换），不能当成查完。
    if (beforeSeq !== undefined && Number.isFinite(slice.latestSeq) && beforeSeq > slice.latestSeq + 1) {
      state.failures += 1;
      return {
        status: 'error',
        code: 'CONTINUE_SEQ_LOST',
        scope,
        sessionId,
        beforeSeq,
        cursor: slice.latestSeq,
        message: `beforeSeq is later than the latest readable event (<= ${slice.latestSeq + 1}); that material is gone (history may have been compacted or replaced); run the search again without beforeSeq`,
        note: '续查位置失效不证明没有限制或撤销',
      };
    }
    const needle = query.toLowerCase();
    const shadowed = shadowedSeqsOf(slice.events);
    const events = slice.events.filter((event) => event.seq <= upperSeq);
    const hits = [];
    let scanned = 0;
    let lastIndex;
    let stopReason;
    let truncatedBy = incomplete ? 'scan-incomplete' : undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      lastIndex = index;
      scanned += 1;
      const context = contextFor(sessionId, bound);
      const info = context.facts?.get(event.seq) ?? classifyEvent(event, context);
      if (sourceOnly && !userSourceClassified(event, info)) continue;
      if (info.category !== 'skip') {
        const haystack = info.text ?? searchableTextOf(event);
        if (haystack.toLowerCase().includes(needle)) {
          const materials = await materialsOf(sessionId, event, scope, bound);
          const hit = { seq: event.seq, type: event.type, ...facts(event, sessionId, bound, info), excerpt: excerptOf(haystack, query), ...(shadowed.has(event.seq) && info.category !== 'summary' ? { shadowed: true } : {}) };
          if (materials.length > 0) hit.materials = materials;
          hits.push(hit);
          if (hits.length >= limit) {
            truncatedBy = 'hit-limit';
            break;
          }
        }
      }
      if (scanned >= SCAN_MAX_EVENTS) {
        truncatedBy = 'event-limit';
        break;
      }
      if (scanned % SCAN_CHUNK === 0) {
        stopReason = stop();
        if (stopReason !== undefined) break;
        await yieldToLoop();
      }
    }
    if (stopReason === undefined) stopReason = stop();
    hits.sort((a, b) => a.seq - b.seq);
    const oldestExamined = lastIndex === undefined ? undefined : events[lastIndex];
    // 只有来源窗口没覆盖到起点，或本次停在最早一条之前，才算还有更早的材料没查。
    const hasOlder = slice.complete !== true || (lastIndex !== undefined && lastIndex > 0);
    if (hasOlder && truncatedBy === undefined) truncatedBy = stopReason ?? 'scan-incomplete';
    if (!hasOlder) truncatedBy = undefined;
    const nextBeforeSeq = hasOlder && oldestExamined !== undefined ? oldestExamined.seq : undefined;
    const fields = {
      scope,
      sessionId,
      ...(sourceOnly ? { source: 'user' } : {}),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      scanned,
      incomplete,
      cutSeq: bound,
      ...(oldestExamined === undefined ? {} : { seqRange: [oldestExamined.seq, events[events.length - 1].seq] }),
      truncated: hasOlder,
      hasMore: nextBeforeSeq !== undefined,
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
      ...(hasOlder || missingTail ? { truncatedBy: missingTail && slice.cursor < upperSeq ? 'cursor-behind' : truncatedBy ?? 'scan-incomplete', unscanned: [
        ...(hasOlder ? unscannedOf(oldestExamined?.seq, upperSeq) : []),
        ...(missingTail ? [{ range: [slice.latestSeq + 1, upperSeq] }] : []),
      ] } : {}),
      ...(source.refetch === undefined ? {} : { sourceRefetch: source.refetch }),
    };
    if (stopReason === 'cancelled') {
      state.cancelled += 1;
      return { status: 'cancelled', ...fields, partialHits: hits };
    }
    if (stopReason === 'timeout') {
      state.timeouts += 1;
      return { status: 'timeout', ...fields, partialHits: hits };
    }
    if (hits.length === 0) {
      return { status: 'empty', ...fields, note: bound < 0 ? '接件上界为 -1：申请之前没有可读事件' : '空结果不证明没有限制或撤销' };
    }
    return { status: 'ok', ...fields, total: hits.length, hits };
  }

  /**
   * 按精确序号重新取一条来源事件：优先有界页（`beforeSeq = seq + 1`，页尾必含该事件），
   * 其次有界扫描，最后才用观察切片。前两条路径直接读源，不依赖先前返回的摘录或页结果。
   * @returns {Promise<{ok: true, event?: object} | {ok: false, cancelled?: true, error?: object}>}
   */
  async function eventAt(sessionId, seq) {
    if (typeof reader.window === 'function') {
      const result = await reader.window(sessionId, { cutSeq: seq, beforeSeq: seq + 1, maxMessages: 1, maxPages: 1 });
      if (result.ok === true) {
        const event = result.events.find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    if (typeof reader.scan === 'function') {
      const scanned = await reader.scan(sessionId, { throughSeq: seq, afterSeq: seq - 1, beforeSeq: seq + 1, maxEvents: 1, maxPages: 8 });
      if (scanned.ok === true) {
        const event = scanned.events.find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    if (typeof reader.observe === 'function') {
      const observed = await reader.observe(sessionId);
      if (observed.ok === true) {
        const event = (observed.readRange ? await observed.readRange(seq - 1, seq + 1) : observed.events).find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    return { ok: true, event: undefined };
  }

  /**
   * 按位置读取单条事件的正文：给定材料中显示的事件序号，重新从来源取该事件，按字符偏移与长度切片。
   * 返回该段正文、总长度、`hasMore` 与下一段起点 `nextOffset`；连续分段按 `nextOffset` 续读即可无缝拼回全文。
   * 不依赖先前摘录、页结果或材料预览：预览被截取或缓存被淘汰后，仍可按同一位置继续读取。
   * 按固定范围核对原题与遮蔽记录；已有切片时从切片定位。
   * 只返回已进入任务上下文的内容：队列操作与未追加的消息按位置不可读。
   */
  async function readEventText(args) {
    const scope = args.scope;
    const eventSeq = args.eventSeq;
    if (args.part !== undefined) {
      if (typeof args.part !== 'string' || args.part.length === 0 || args.part.length > 128) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_ARGUMENTS', argument: 'part', message: 'part must be a non-empty short identifier issued in this approval' };
      }
      if (args.beforeSeq !== undefined || args.maxMessages !== undefined) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_ARGUMENTS', argument: 'part', message: 'part 与 beforeSeq/maxMessages 互斥：读取材料时不能另传翻页条件' };
      }
      if (args.eventSeq === undefined) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_ARGUMENTS', argument: 'part', message: 'part 只能与 eventSeq 一起使用' };
      }
    }
    const resolved = resolveScope(scope);
    if (resolved.ok !== true) return resolved.result;
    const { sessionId, bound } = resolved;
    if (typeof eventSeq !== 'number' || !Number.isInteger(eventSeq) || eventSeq < 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_EVENT_SEQ', message: 'eventSeq must be a non-negative integer: the seq of one event shown in the material' };
    }
    const offset = args.offset === undefined ? 0 : args.offset;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', eventSeq, message: 'offset must be a non-negative integer' };
    }
    const maxChars = args.maxChars === undefined ? HISTORY_TEXT_DEFAULT_CHARS : args.maxChars;
    if (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > HISTORY_TEXT_MAX_CHARS) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_MAX_CHARS', eventSeq, message: `maxChars must be an integer from 1 to ${HISTORY_TEXT_MAX_CHARS}` };
    }
    const stopBefore = stop();
    if (stopBefore !== undefined) {
      if (stopBefore === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopBefore, scope, sessionId, eventSeq, offset, maxChars };
    }
    // 每个来源的接件上界固定：晚于上界的事件不读，也不退回到其他位置。
    if (eventSeq > bound) {
      state.failures += 1;
      return { status: 'error', code: 'BEYOND_CUT', scope, sessionId, eventSeq, message: `eventSeq must be within the approval cut (<= ${bound})` };
    }
    state.reads += 1;
    const source = await sourceOf(sessionId, bound, { needed: eventSeq, materialize: typeof reader.observe === 'function' || typeof reader.scan === 'function' });
    if (source.ok !== true) return sourceUnavailable(scope, sessionId, source);
    let event;
    let shadowed;
    let latest;
    if (source.slice !== undefined) {
      const slice = source.slice;
      event = slice.events.find((item) => item.seq === eventSeq);
      shadowed = shadowedSeqsOf(slice.events);
      latest = Math.min(bound, slice.cursor);
    } else {
      const location = typeof reader.locate === 'function' ? await reader.locate(sessionId) : undefined;
      if (location !== undefined && location.ok !== true) return sourceUnavailable(scope, sessionId, location);
      latest = location !== undefined && location.ok === true ? Math.min(bound, location.cursor) : bound;
      // 仅有控制记录的会话可能没有消息页；以同一来源的原始日志确认位置。
      if (eventSeq > latest && reader.observe) {
        const observed = await reader.observe(sessionId, { projectionMode: 'none' });
        if (observed.ok) latest = Math.min(bound, observed.cursor);
      }
    }
    if (Number.isFinite(latest) && eventSeq > latest) {
      state.failures += 1;
      return { status: 'error', code: 'EVENT_NOT_FOUND', scope, sessionId, eventSeq, cursor: latest, message: `eventSeq ${eventSeq} is later than the latest readable event (<= ${latest})` };
    }
    if (event === undefined && (source.slice === undefined || source.slice.complete !== true)) {
      const fetched = await eventAt(sessionId, eventSeq);
      if (fetched.ok !== true) {
        if (fetched.cancelled === true) {
          state.cancelled += 1;
          return { status: 'cancelled', scope, sessionId, eventSeq, offset, maxChars };
        }
        return sourceUnavailable(scope, sessionId, fetched);
      }
      event = fetched.event;
    }
    const notReadable = (note, message, extra = {}) => {
      state.failures += 1;
      return { status: 'error', code: 'EVENT_NOT_FOUND', scope, sessionId, eventSeq, note, message, ...extra };
    };
    if (event === undefined) {
      // 有界扫描没读到起点时，切片之外的更早位置只是本次未覆盖，不是不存在。
      const uncovered = source.slice !== undefined && source.slice.complete !== true && eventSeq < source.slice.earliestSeq;
      return notReadable(
        uncovered ? '该位置早于本次已读取的范围，向更早扩展后仍未取到；这不证明没有相关材料' : '该位置不可读不证明没有相关材料；请按材料中显示的事件序号重试或改查邻近位置',
        uncovered ? `seq ${eventSeq} lies before the range read so far (oldest read: ${source.slice.earliestSeq}) and could not be fetched` : `no event with seq ${eventSeq} is readable in this scope; it may have been compacted or replaced`,
        uncovered ? { incomplete: true } : {},
      );
    }
    if (!source.slice && controlCandidate(event)) await sourceOf(sessionId, bound, { needed: eventSeq });
    const context = contextFor(sessionId, bound);
    const info = context.facts?.get(event.seq) ?? classifyEvent(event, context);
    if (info.category === 'skip') {
      return notReadable('该位置是未进入任务上下文的队列操作或非追加消息，不作为材料；这不证明没有相关材料', `the event at seq ${eventSeq} never entered the task context (queued inbox entry or non-appended message); it is not returned as material`);
    }
    let body;
    let material;
    let materialTotal;
    if (args.part !== undefined) {
      try {
        const record = await lookupPart(args.part);
        const read = await materialTextOf(record, event, {
          approvalId: input.approvalId, sessionId, eventSeq, part: args.part, offset, maxChars,
        });
        body = read.text;
        material = { id: args.part, kind: read.kind, eventSeq, eventVersion: read.eventVersion };
        if (read.positioned === true) materialTotal = read.total;
      } catch (error) {
        state.failures += 1;
        const code = error?.partError === true && typeof error.code === 'string' ? error.code : 'PART_UNAVAILABLE';
        return {
          status: 'error', code, scope, sessionId, eventSeq, part: args.part,
          message: typeof error?.message === 'string' ? error.message : '无法读取该 part 的材料',
        };
      }
    } else {
      body = readableTextOf(event);
    }
    // 事件与每份材料分别按 Unicode 码点计数（design §3.4）；只有真正交付的段才推进 nextOffset。
    // 窗口式 record.read 直接交回已按 offset/maxChars 切好的段，不再二次切片；旧式全文读取才在此切片。
    let text;
    let total;
    if (materialTotal !== undefined) {
      total = materialTotal;
      const returnedChars = codePointCountOf(body);
      if (returnedChars > maxChars) {
        state.failures += 1;
        return {
          status: 'error', code: 'PART_UNAVAILABLE', scope, sessionId, eventSeq,
          ...(material === undefined ? {} : { part: args.part, material }),
          message: 'the material reader returned more than the requested window; the contract is not satisfied',
        };
      }
      text = body;
    } else {
      const window = codePointWindowOf(body, offset, maxChars);
      total = window.total;
      text = window.text;
    }
    if (total === 0 && offset !== 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', scope, sessionId, eventSeq, offset, total, ...(material === undefined ? {} : { part: args.part, material }), message: 'offset must be 0 because this event has no text body' };
    }
    if (total > 0 && offset >= total) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', scope, sessionId, eventSeq, offset, total, ...(material === undefined ? {} : { part: args.part, material }), message: `offset must be less than the text's total length ${total}` };
    }
    const chars = codePointCountOf(text);
    if (materialTotal !== undefined && offset < total && chars === 0) {
      state.failures += 1;
      return { status: 'error', code: 'PART_UNAVAILABLE', scope, sessionId, eventSeq, ...(material === undefined ? {} : { part: args.part, material }), message: 'the material reader returned an empty window before the end; continuation would not advance' };
    }
    const nextOffset = offset + chars;
    const hasMore = nextOffset < total;
    const stopAfter = stop();
    if (stopAfter !== undefined) {
      if (stopAfter === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopAfter, scope, sessionId, eventSeq, offset, maxChars };
    }
    const eventMaterials = await materialsOf(sessionId, event, scope, bound);
    return {
      status: 'ok',
      scope,
      sessionId,
      eventSeq,
      type: event.type,
      source: info.sourceKind ?? 'unknown', category: info.category, ...(info.note ? { note: info.note } : {}),
      ...(shadowed !== undefined && shadowed.has(eventSeq) && info.category !== 'summary' ? { shadowed: true } : {}),
      ...(material === undefined ? {} : { part: args.part, material }),
      ...(eventMaterials.length === 0 ? {} : { materials: eventMaterials }),
      offset,
      maxChars,
      chars,
      total,
      hasMore,
      truncated: hasMore,
      ...(hasMore ? { nextOffset } : {}),
      seqRange: [eventSeq, eventSeq],
      text,
      ...facts(event, sessionId, bound, info),
    };
  }

  /**
   * 翻一页较早的原始事件：从切片按 `beforeSeq` 与 `maxMessages` 取一页，只向更早翻。
   * 只返回已进入任务上下文的事件；被压缩遮蔽的旧消息带 `shadowed: true`。
   * `hasMore` 时给出 `nextBeforeSeq`（本页最早一条，排他）与未查范围，裁剪或续读都按这两个位置，不跳更早。
   */
  async function page(args) {
    // 给出单条事件序号时改为按位置分段读正文，不先取整页或整条事件。
    if (args.eventSeq !== undefined) return readEventText(args);
    if (args.part !== undefined) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', argument: 'part', message: 'part 只能与 eventSeq 一起使用：读取材料不能走翻页模式' };
    }

    const scope = args.scope;
    const maxMessages = clampInt(args.maxMessages, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    const sourceFilter = sourceFilterOf(args);
    if (sourceFilter.ok !== true) return sourceFilter.result;
    const resolved = resolveScope(scope);
    if (resolved.ok !== true) return resolved.result;
    const { sessionId, bound } = resolved;
    state.pages += 1;
    // 已取消或到点时不再调用宿主。
    const stopBefore = stop();
    if (stopBefore !== undefined) {
      if (stopBefore === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopBefore, scope, sessionId, events: [], hasMore: false };
    }
    if (args.beforeSeq !== undefined && (!Number.isSafeInteger(args.beforeSeq) || args.beforeSeq < 0)) return { status: 'error', code: 'INVALID_BEFORE_SEQ', scope };
    if (args.beforeSeq > bound + 1) return { status: 'error', code: 'BEYOND_CUT', scope };
    // 按来源浏览用户原话与问答：有来源目录时按位置读原事件，没有目录时按类别有界扫描。
    if (sourceFilter.userOnly === true) {
      return pageUserSource({ args, scope, sessionId, bound, maxMessages });
    }
    const source = await sourceOf(sessionId, bound, { needed: (args.beforeSeq ?? bound + 1) - 1 });
    if (source.ok !== true) return sourceUnavailable(scope, sessionId, source);
    const slice = source.slice;
    // cutSeq 始终报告接件上界；切片游标或已读日志较短只说明还有未扫范围，不能把上界缩小成查完。
    const cut = bound;
    if (args.beforeSeq !== undefined && args.beforeSeq > cut + 1) {
      return { status: 'error', code: 'BEYOND_CUT', scope, sessionId, beforeSeq: args.beforeSeq, message: `beforeSeq must be within the approval cut (<= ${cut + 1}); use history_search for later material` };
    }
    const before = typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) ? args.beforeSeq : cut + 1;
    const requestedUpper = before - 1;
    const inRange = slice.events.filter((event) => event.seq < before);
    const context = contextFor(sessionId, bound);
    const selected = sliceMessages(inRange, maxMessages, WINDOW_DEFAULT_TURN_WINDOW).events;
    if (!selected.length) selected.push(...inRange.filter(e => context.facts?.has(e.seq)).slice(-maxMessages));
    const stopReason = stop();
    if (stopReason !== undefined) {
      if (stopReason === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopReason, scope, sessionId, events: [], hasMore: false };
    }
    const shadowed = shadowedSeqsOf(slice.events);
    // 只返回已进入上下文的事件（队列操作与未追加的消息类别为 skip）；被压缩遮蔽的旧消息带 shadowed: true。
    const shown = (await Promise.all(selected
      .map(event => ({ event, info: context.facts?.get(event.seq) ?? classifyEvent(event, context) }))
      .filter(item => item.info.category !== 'skip' && (sourceFilter.userOnly !== true || userSourceClassified(item.event, item.info)))
      .map(async ({ event, info }) => {
        const materials = await materialsOf(sessionId, event, scope, bound);
        return { seq: event.seq, time: event.time, type: event.type, ...facts(event, sessionId, bound, info), data: event.data,
          ...(materials.length === 0 ? {} : { materials }),
          ...(shadowed.has(event.seq) && info.category !== 'summary' ? { shadowed: true } : {}) };
      })));
    const firstSeq = selected[0]?.seq;
    // 页首之前还有更早事件才算还有更早页；来源未到起点且本页没有条目时同样留下未扫范围。
    const olderUnread = firstSeq === undefined
      ? (slice.complete !== true && requestedUpper >= 0)
      : (slice.complete !== true || inRange.some((event) => event.seq < firstSeq));
    const hasMore = firstSeq !== undefined && olderUnread;
    const latest = Number.isSafeInteger(slice.latestSeq) ? slice.latestSeq : -1;
    const missingTail = latest < requestedUpper;
    const unscanned = [];
    if (olderUnread) unscanned.push(...unscannedOf(firstSeq, requestedUpper));
    if (missingTail) unscanned.push({ range: [Math.max(0, latest + 1), requestedUpper] });
    const incomplete = slice.complete !== true || missingTail;
    // 仅向更早翻页是正常分页；只有来源未读全或没有覆盖到本轮请求上界时才标 truncated。
    const truncatedBy = incomplete ? (missingTail && slice.cursor < requestedUpper ? 'cursor-behind' : 'scan-incomplete') : undefined;
    const truncated = truncatedBy !== undefined;
    const notes = [];
    if (bound < 0) notes.push('接件上界为 -1：申请之前没有可读事件');
    if (missingTail) {
      const from = Math.max(0, latest + 1);
      const reason = slice.cursor < requestedUpper
        ? `来源游标 ${slice.cursor} 落后于请求上界 ${requestedUpper}`
        : `已有切片止于 seq ${latest}，未达到请求上界 ${requestedUpper}`;
      notes.push(`接件上界为 ${bound}；${reason}，seq ${from}–${requestedUpper} 未扫：history_page 只向更早翻页，不能补齐这段；可在同一上界内用 history_search（beforeSeq=${before}）重查，或待来源恢复后重试，勿当作已查完`);
    }
    return {
      status: 'ok',
      scope,
      sessionId,
      ...(sourceFilter.userOnly === true ? { source: 'user' } : {}),
      ...(args.beforeSeq === undefined ? {} : { beforeSeq: args.beforeSeq }),
      cutSeq: cut,
      via: slice.via,
      pages: slice.pages,
      seqRange: shown.length === 0 ? null : [shown[0].seq, shown.at(-1).seq],
      hasMore,
      incomplete,
      truncated,
      ...(truncatedBy === undefined ? {} : { truncatedBy }),
      ...(notes.length === 0 ? {} : { note: notes.join('；') }),
      ...(unscanned.length === 0 ? {} : { unscanned }),
      ...(hasMore && firstSeq !== undefined ? { nextBeforeSeq: firstSeq } : {}),
      ...(source.refetch === undefined ? {} : { sourceRefetch: source.refetch }),
      events: shown,
    };
  }

  /** 执行一次工具调用；永不抛错，状态闭集见各分支。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      const definition = HISTORY_TOOL_DEFINITIONS.find((item) => item.name === name);
      if (definition === undefined) return { status: 'error', code: 'UNKNOWN_TOOL', message: `investigation tool ${String(name)} is not supported` };
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_ARGUMENTS', tool: name, message: 'arguments must be an object' };
      }
      const allowed = new Set(Object.keys(definition.parameters?.properties ?? {}));
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) {
          state.failures += 1;
          return { status: 'error', code: 'INVALID_ARGUMENTS', tool: name, argument: key, message: `unknown argument: ${key}` };
        }
      }
      if (name === 'history_search') return await search(args);
      if (name === 'history_page') return await page(args);
      return { status: 'error', code: 'UNKNOWN_TOOL', message: `investigation tool ${String(name)} is not supported` };
    } catch (error) {
      state.failures += 1;
      return { status: 'error', code: 'INTERNAL', message: errorOf(error).message };
    }
  }

  return { tools: HISTORY_TOOL_DEFINITIONS, execute, state };
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
