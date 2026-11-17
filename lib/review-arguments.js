/**
 * dsh-approve-for-me — 审查请求的取证装配（design §3.2/§4：历史工具在审查请求中可用）。
 *
 * 职责：为一次受审请求装配专用历史工具——按 §3.2.4 的暴露形态，三个工具只进**送模工具表**
 * （`llm.stream({ tools })`，与只读工具同表），不进入宿主工具目录和审批流程。绑定的三个
 * 时点如实区分（§3.4）：(1) **配置快照在请求入口绑定**——生效配置与脱敏清单自此冻结，
 * 后来的配置不能扩权；(2) **材料封存与 scope 签发在取得执行位之后**——排队等待不预取
 * 正文、不签发历史 ref，委派相关来源经 `buildDelegationRelation` 逐边证明后才
 * `grantScope`，证不出的边记不足、不整类授权；(3) **目录根身份只在首次本地取证时注册**
 * ——装配期只解析工作目录（`confirmedRoot`），本地证据首次确保（`local-evidence`
 * `ensureOnce`）才登记根，此前不存在「已注册根」。请求结束 `dispose()` 清空 scope／ref／
 * 游标与送出体缓存。
 *
 * 宿主事实面按 `lib/history-sources.js` 头注契约以注入接口抽象，分两层：
 * - `sessionFactsOf`：仅发起会话（header＋`snapshotEvents()` 一次性映射，§3.2「一次
 *   不可变观察」）——直调／测试形态；
 * - `hostSessionFacts`：生产事实访问面——发起会话为委派子会话时，沿 header 父链逐层经
 *   宿主 `sessionQuery.observeSession` 取一次不可变观察（header＋events，只读租约用后
 *   释放）进 facts 缓存；`initialMessageId`／`relaySender`
 *   从子会话事件的正式来源（`agent-message/relay` 的 `senderSessionId` 与消息 `id`，
 *   rc.5 实测形态）提供证明面，`buildDelegationRelation` 据此逐边证明后 grantScope。
 *   tool-call 与异步作业两形态并非「仅 relay 或缺证」：会话目录（catalog）提供的派出边
 *   可直接证明——`history-sources` 按 `childId` 命中 catalog 边即认 tool-call／async-job
 *   形态的派出关系；真实缺口是**异步作业与其原工具轮的细粒度关联**（async-job 作业与
 *   触发它的工具调用 turn 之间无持久关联材料），该边走 relay 形态证明或如实记不足，
 *   不虚构；宿主接口缺面（sessionQuery 缺席／观察失败）＝只查本会话＋
 *   `delegation-unavailable:<原因>` 降级标记，不阻塞审查。
 *
 * 判定与脱敏次序（design §3.2.4 惰性送出边界）：事实面捕获**未脱敏原文**（§3.6 捕获四键
 * 按原文落账），判定面（识别、片段核验、关系核验）在装配层消费原文；装配只建立视图
 * 结构、scope 与 materialScope 元数据——**不预脱敏、不派发任何隔离脱敏作业**。脱敏只在
 * 送出边界：三个工具返回前对本页入选条目一次批量脱敏（`deps.redactBatch` 页批通道——
 * 一次批量调用，内部按 1 MiB 输入上限分成若干串行隔离作业，失败换占位不回原文；仅注入
 * `deps.redactText` 时按页并发退化；两者
 * 皆缺＝原文即送出面，直调／测试形态）。送出体按 scope 条目分桶缓存（键 seq＋inputIndex，
 * 同事件跨工具复用＝单次脱敏，随 dispose 清空）；事件内容哈希取自脱敏产物——宿主原
 * sha1 一律置 null，不得沿用原文字节摘要；脱敏成本不与捕获预扣混计。
 *
 * 旧补取兼容上限（§6.1）：调用与扫描折进 `evidence.*` 预算键（迁移层完成），返回事件
 * 无对应账本项——由本层按请求计数执行，达到后后续调用按 exhausted 返回（不是「没有授权」）。
 * @module dsh-approve-for-me/review-arguments
 */
import { createHash } from 'node:crypto';
import { agentT } from './agent-texts.js';
import { redactionPlaceholder } from './isolation.mjs';
import {
  buildDelegationRelation,
  historyViewOf,
  instructionFaceOf,
  isDelegatedHeader,
  kindBySource,
  originalSessionIdentityOf,
} from './history-sources.js';
import { createHistoryToolkit, HISTORY_SOURCE_KINDS, HISTORY_TOOLS } from './history-tools.js';
import { consumedUserMessageAnchorsOf, turnBoundariesOf, turnOfEvent } from './transcript.js';

/** 历史工具送模 schema 的两语描述（结构、字段名与上限两语一致，正文取字典式常量）。 */
const SCHEMA_TEXTS = {
  zh: {
    search:
      '在已授予 scope 的会话历史中做字面搜索（空 query＝按来源列举）。不解释正则、不执行表达式。单页至多 100 条，用 nextCursor 翻页；返回 ref 供 history_read/history_context 定位。',
    read: '按 ref 分段读取事件原文（默认 16 KiB、单次至多 64 KiB）。ref 由本插件签发，绑定内容哈希；内容变更返回 stale，须重新搜索定位。',
    context:
      '取 ref 邻域事件（默认前后各 5 条、单页合计至多 100 条）。includeToolResults=false 时不返回工具结果正文并标注关闭。',
    scope: '已授予的 scope token（见证据段的 HISTORY SCOPES 清单；跨请求/旧视图复用返回 stale）。',
    query: '字面搜索文本（至多 4096 UTF-8 字节；空串＝按来源列举）。',
    sourceKinds: '来源类别过滤（user/delegation-brief/assistant/developer/tool/system/plugin/agent/unknown 的非空子集；delegation-brief＝委派会话初始派单正文，非授权来源；unknown＝来源缺失或未经正面判定）。',
    turnFrom: '起始轮次（含）。',
    turnTo: '结束轮次（含）。',
    limit: '单页条数（1–100，默认 20）。',
    ignoreCase: '是否忽略大小写（默认 true）。',
    cursor: '翻页游标（响应的 nextCursor 原样回传；只可来自同一工具同一次分页，跨工具或跨分页复用返回 stale）。',
    ref: '本插件签发的事件引用 token（history_search 返回）。',
    offsetBytes: '起始字节偏移（与 cursor 互斥）。偏移须落在 UTF-8 字符边界上：落在字符内时返回 invalid-offset，并在 coverage 给出 previousValidOffset／nextValidOffset 供修正。',
    lengthBytes: '本次读取字节数（1–65536，默认 16384）。',
    before: '锚点前事件条数。',
    after: '锚点后事件条数。',
    includeToolResults: '是否包含工具结果正文（默认 true）。',
  },
  en: {
    search:
      'Literal search over the session history covered by a granted scope (empty query = list by source). No regex, no expressions. At most 100 items per page; page with nextCursor. Returns refs for history_read/history_context.',
    read:
      'Read event content in segments by ref (default 16 KiB, at most 64 KiB per call). Refs are issued by this plugin and bound to a content hash; changed content returns stale — re-locate by search.',
    context:
      'Neighbouring events around a ref (default 5 before/after, at most 100 events per page). includeToolResults=false omits tool-result bodies and states so.',
    scope: 'Granted scope token (see the HISTORY SCOPES list in the evidence section); reuse across requests or views returns stale.',
    query: 'Literal query text (at most 4096 UTF-8 bytes; empty = list by source).',
    sourceKinds: 'Source-kind filter (non-empty subset of user/delegation-brief/assistant/developer/tool/system/plugin/agent/unknown; delegation-brief = the parent agent\'s dispatch brief in a delegated session, not an authorization source; unknown = source missing or not positively determined).',
    turnFrom: 'Starting turn (inclusive).',
    turnTo: 'Ending turn (inclusive).',
    limit: 'Items per page (1-100, default 20).',
    ignoreCase: 'Case-insensitive match (default true).',
    cursor: 'Paging cursor (pass back the response nextCursor verbatim; it must come from the same tool and the same paging sequence — reuse across tools or pages returns stale).',
    ref: 'Plugin-issued event reference token (returned by history_search).',
    offsetBytes: 'Starting byte offset (mutually exclusive with cursor). The offset must land on a UTF-8 character boundary: an offset inside a character returns invalid-offset, with coverage reporting previousValidOffset/nextValidOffset for correction.',
    lengthBytes: 'Bytes to read this call (1-65536, default 16384).',
    before: 'Events before the anchor.',
    after: 'Events after the anchor.',
    includeToolResults: 'Include tool-result bodies (default true).',
  },
};

/**
 * 工具结果正文排除说明（design §3.2.4/§6.1；成对字典按请求快照语言渲染——§7.5 detail
 * 同源原则）：配置级 `context.includeToolResults=false` 时随 scopeNote 附带一行。说明
 * 本体两语成对维护；HISTORY SCOPES 头与 scope token 行是协议标识，不翻译。
 */
const TOOL_RESULTS_EXCLUDED_NOTE = Object.freeze({
  zh: '历史结果不包含工具结果正文。',
  en: 'tool-result bodies are excluded from history results.',
});

/**
 * 三个历史工具的送模 schema（§3.2.4 表；参数闭集与 `lib/history-tools.js` 校验层一致）。
 * @param {string} [lang='zh'] - 描述语言（zh/en）。
 * @returns {object[]} schema 数组（新对象，可安全并入 tools 表）。
 */
export function historySchemasOf(lang = 'zh') {
  const t = SCHEMA_TEXTS[lang === 'en' ? 'en' : 'zh'];
  return [
    {
      name: 'history_search',
      description: t.search,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', description: t.scope },
          query: { type: 'string', description: t.query },
          sourceKinds: { type: 'array', items: { type: 'string', enum: [...HISTORY_SOURCE_KINDS] }, description: t.sourceKinds },
          turnFrom: { type: 'integer', minimum: 0, description: t.turnFrom },
          turnTo: { type: 'integer', minimum: 0, description: t.turnTo },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: t.limit },
          ignoreCase: { type: 'boolean', description: t.ignoreCase },
          cursor: { type: 'string', description: t.cursor },
        },
        required: ['scope', 'query'],
      },
    },
    {
      name: 'history_read',
      description: t.read,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string', description: t.ref },
          offsetBytes: { type: 'integer', minimum: 0, description: t.offsetBytes },
          lengthBytes: { type: 'integer', minimum: 1, maximum: 65536, description: t.lengthBytes },
          cursor: { type: 'string', description: t.cursor },
        },
        required: ['ref'],
      },
    },
    {
      name: 'history_context',
      description: t.context,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string', description: t.ref },
          before: { type: 'integer', minimum: 0, description: t.before },
          after: { type: 'integer', minimum: 0, description: t.after },
          includeToolResults: { type: 'boolean', description: t.includeToolResults },
          cursor: { type: 'string', description: t.cursor },
        },
        required: ['ref'],
      },
    },
  ];
}

/**
 * 提取**单条消息**的 content 文本块正文（design §3.2.2 逐输入投影）：一条消息的正文只由
 * 其自身的 content 文本块（无文本块退 `text` 字段）构成——绝不与任何其他消息的正文拼接，
 * 跨消息拼接会把两条输入拼成一条不存在的正文（检索与引文核对都会被拼接伪影误导）。
 * @param {object} message - 消息本体（spliced 的 `inserted[]` 条目或普通消息形态）。
 * @returns {string|null} 正文（无正文为 null）。
 */
const messageTextOf = (message) => {
  const blocks = Array.isArray(message?.content) ? message.content : null;
  if (blocks !== null) {
    const parts = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text);
    if (parts.length > 0) return parts.join('\n');
  }
  return typeof message?.text === 'string' ? message.text : null;
};

/**
 * 提取事件正文：rc.5 真实形态的 developer/message、assistant/message、tool/result
 * 正文在 `data.message.content` 文本块数组；user/message 的旧形态正文在 `data.content`；
 * 均无文本块时退 `data.text`。`agent/inbox/spliced` 无事件级正文——正文载体是
 * `data.inserted[]` 各消息，逐条独立成条由 `mapEvents` 展开（各自的正文用
 * `messageTextOf` 提取，不跨消息拼接）；本函数对 spliced 恒 null，纯删除/取消
 * （inserted 空）同样无逐输入条目。
 * @param {object} event - 宿主事件。
 * @returns {string|null} 正文（无正文为 null）。
 */
const textOf = (event) => {
  const data = event?.data;
  if (event?.type === 'agent/inbox/spliced') return null;
  // message.content 优先（rc.5 宿主消息形态）；同为文本块数组时两者兼容。
  for (const blocks of [data?.message?.content, data?.content]) {
    if (Array.isArray(blocks)) {
      const parts = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text);
      if (parts.length > 0) return parts.join('\n');
    }
  }
  return typeof data?.text === 'string' ? data.text : null;
};

/**
 * 捕获计量（design §3.6 捕获预扣；§3.2.5 逐输入投影）：计量面与物化视图同粒度——
 * 普通事件按 1 条、事件正文（未脱敏原文）字节计；`agent/inbox/spliced` 按**逐输入
 * 条目**计——条数＝`inserted[]` 条目数（纯删除／取消计 0），字节＝各条消息正文
 * （`messageTextOf` 提取）字节之和（无正文条目字节计 0、条数仍计 1——行仍物化）。
 * 事件级压平（spliced 按事件计 1 条、字节 0）会把待处理输入正文排除在预算外。
 * @param {object[]} events - 已物化的原始事件数组。
 * @returns {{entries: number, bodyBytes: number}} 逐输入口径的条数与正文字节数。
 */
const captureMeasureOf = (events) => {
  let entries = 0;
  let bodyBytes = 0;
  for (const event of events) {
    if (event?.type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(event?.data?.inserted) ? event.data.inserted : [];
      for (const message of inserted) {
        entries += 1;
        const text = messageTextOf(message);
        if (typeof text === 'string') bodyBytes += Buffer.byteLength(text, 'utf8');
      }
      continue;
    }
    entries += 1;
    const text = textOf(event);
    if (typeof text === 'string') bodyBytes += Buffer.byteLength(text, 'utf8');
  }
  return { entries, bodyBytes };
};

/**
 * 提取事件的生产者来源（§3.2.1）：user/message 的来源在 `data.source`（消息即 data），
 * rc.5 消息形态的来源在 `data.message.source`（消息本体字段）；无来源对象为 null。
 * `agent/inbox/spliced` 事件本体**没有**事件级来源——来源载体是 `data.inserted[]` 各
 * 消息（各自的完整来源对象，含 kind 与 rpcId 等身份字段），由 `mapEvents` 逐输入展开
 * 时逐消息取用；不再折叠成事件级共享 kind（折叠会把混合来源伪装成单一来源、丢弃逐
 * 消息身份），本函数对 spliced 恒 null。
 * @param {object} data - 宿主事件 data。
 * @param {string} [type] - 宿主事件类型（spliced 分支使用）。
 * @returns {object|null} 来源对象。
 */
const sourceOf = (data, type) => {
  if (data === null || typeof data !== 'object') return null;
  if (type === 'agent/inbox/spliced') return null;
  if (data.source !== null && typeof data.source === 'object') return data.source;
  if (data.message !== null && typeof data.message === 'object'
    && data.message.source !== null && typeof data.message.source === 'object') {
    return data.message.source;
  }
  return null;
};

/**
 * 映射一轮宿主事件快照为协议事件（`lib/history-sources.js` 的 `historyViewOf` 消费形态）。
 * 轮次与初始采集共用同一推导实现（design §3.2.2：`turnBoundariesOf`＋`turnOfEvent`，
 * 含开放轮归属）：宿主 `user/message` 常无自带 `data.turn`，历史通道只认自带字段会把
 * 大量行判成无轮次——两通道对同一事件判定不一致按缺陷处理。
 * `agent/inbox/spliced` 按**逐输入展开**（design §3.2.2 逐输入投影）：事件体不再作为
 * 单条正文投影，`data.inserted[]` 每条插入消息独立成条——同 seq、各自的 `inputIndex`；
 * 正文只取该消息自身文本块（`messageTextOf`，不跨消息拼接）；来源取该消息完整来源
 * 对象（不折叠成事件级共享 kind）；消费状态按消息 id 与已落正文 user/message 行的关联
 * 判定（`consumedUserMessageAnchorsOf`），已消费取关联行轮次、未消费恒 null（待处理
 * 输入消费前不取得任何轮次资格，`turnOfEvent` 对 spliced 恒 null）。纯删除/取消
 * （inserted 空）无逐输入条目。
 * @param {object[]} raw - `snapshotEvents()` 或 sessionQuery 观察的事件数组。
 * @param {boolean} includeToolResults - 是否保留工具结果正文。
 * @returns {object[]} 协议事件（升序 seq；同 seq 的逐输入条目按 inputIndex 升序）。
 */
const mapEvents = (raw, includeToolResults) => {
  const source = Array.isArray(raw) ? raw : [];
  const boundaries = turnBoundariesOf(source);
  const consumedAnchors = consumedUserMessageAnchorsOf(source, boundaries);
  const mapped = [];
  source.forEach((event, index) => {
    const seq = Number.isSafeInteger(event?.seq) && event.seq >= 0 ? event.seq : index;
    const type = typeof event?.type === 'string' ? event.type : 'unknown';
    if (type === 'agent/inbox/spliced') {
      const data = event?.data;
      const inserted = Array.isArray(data?.inserted) ? data.inserted : [];
      const target = data?.target === 'next-turn' || data?.target === 'next-step' ? data.target : null;
      inserted.forEach((message, inputIndex) => {
        const id = typeof message?.id === 'string' && message.id.length > 0 ? message.id : null;
        const anchor = id !== null ? consumedAnchors.get(id) : undefined;
        mapped.push({
          seq,
          turn: anchor?.turn ?? null,
          type,
          inputIndex,
          messageId: id,
          pendingTarget: target,
          consumed: anchor !== undefined,
          ...(anchor !== undefined && anchor.seq !== undefined ? { consumedSeq: anchor.seq } : {}),
          source: message?.source !== null && typeof message?.source === 'object' ? message.source : null,
          text: messageTextOf(message),
          toolResult: null,
          sha1: null,
        });
      });
      return;
    }
    // 协议契约（§3.2.3）：普通事件正文在 `text`；工具结果事件正文只在 `toolResult`、
    // `text` 恒 null——search 按正文检索、read/context 按 toolResult 取文，
    // includeToolResults=false 时把 toolResult 置 null 即全文面不可见，事件仍计数在场。
    const body = textOf(event);
    const isToolResult = type === 'tool/result';
    // 至少保留 kind 串供视图按 (type, source.kind) 映射协议类别与 producer 回显，
    // 不凭事件类型整类标 user。
    mapped.push({
      seq,
      turn: turnOfEvent(event, index, boundaries),
      type,
      source: sourceOf(event?.data, type),
      // 继承截断标记（宿主 buildForkSeed：`session/end-seed`＋`data.inherited`，seq＝
      // inheritedEventCount）：保留旗标供视图按事件原始会话身份分段分类（design §3.2.1）；
      // 其余事件无此字段。
      ...(type === 'session/end-seed' && event?.data?.inherited === true
        ? { endSeedInherited: true }
        : {}),
      text: isToolResult ? null : body,
      toolResult: isToolResult && includeToolResults ? body : null,
      sha1: typeof event?.sha1 === 'string' ? event.sha1 : null,
    });
  });
  mapped.sort((a, b) => a.seq - b.seq);
  return mapped;
};

/**
 * 映射宿主会话头为 facts 契约头。委派身份判据统一为 §2.2 口径
 * （`isDelegatedHeader`：parentSession＋delegationDepth≥1）：宿主头写有 origin 时原样
 * 透传（显式值不被映射分支丢弃），缺失且按 §2.2 判据确为委派时才补 'subagent'；其余字段
 * 原样透传（isSeeded 保留，供 seed 前缀原文的归属还原；delegationDepth 同步保留，供关系
 * 记录按深度核对链身）。
 * @param {string} sessionId - 会话 id。
 * @param {object} header - 宿主会话头。
 * @returns {object} 映射后头。
 */
const mapHeader = (sessionId, header) => {
  const delegatedByDepth = typeof header.parentSession === 'string' && header.parentSession.length > 0
    && typeof header.delegationDepth === 'number' && header.delegationDepth >= 1;
  const origin = header.origin !== undefined
    ? header.origin
    : (delegatedByDepth ? 'subagent' : undefined);
  return {
    id: sessionId,
    ...(origin !== undefined ? { origin } : {}),
    ...(header.isSeeded === true ? { isSeeded: true } : {}),
    ...(typeof header.parentSession === 'string' && header.parentSession.length > 0
      ? { parentSession: header.parentSession }
      : {}),
    ...(Number.isSafeInteger(header.delegationDepth) && header.delegationDepth >= 0
      ? { delegationDepth: header.delegationDepth }
      : {}),
    ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
  };
};

/**
 * 判定面视图的**送出包装**（design §3.2.4 惰性送出边界）：装配只建立视图结构——本包装
 * 保留封存**原文**引用（匹配与判定面消费原文，脱敏不在装配期执行、装配不派发任何隔离
 * 作业），仅履行既有不变式：宿主原 `sha1` 一律置 null——送出正文的内容哈希只能取自
 * 工具层在送出边界产出的脱敏产物（按 scope 分桶缓存，键 seq＋inputIndex），不得沿用
 * 宿主原文字节的 sha1。识别/片段元数据（`kind`／`sourceVerified`／`segments`／
 * `designatablePaths`）原样保留——脱敏改写正文不改写判定面元数据。
 * @param {object} view - `perInputViewOf` 产物（判定面视图＋逐输入展开）。
 * @returns {object} 送出形态视图（结构/evidenceVersion/describe 不变，sha1 置 null）。
 */
const sendViewOf = (view) => ({
  ...view,
  events() {
    const out = [];
    for (const event of view.events()) out.push({ ...event, sha1: null });
    return out[Symbol.iterator]();
  },
  readAt(seq, inputIndex) {
    const raw = Number.isSafeInteger(inputIndex) ? view.readAt(seq, inputIndex) : view.readAt(seq);
    if (raw === null || raw === undefined) return null;
    return { bytes: raw.bytes, sha1: null };
  },
});

/**
 * 待处理输入的**逐输入视图包装**（design §3.2.2 逐输入投影）：`historyViewOf` 按 seq
 * 折叠同 seq 条目并保留最后一条（日志代际重放形态）——同事件展开出的逐输入条目会被
 * 折叠回单条；本包装在视图之上按协议事件（`mapEvents` 已展开的形态）重展开：同一
 * splice seq 的每条插入消息恢复为独立视图条目，携带各自的 `inputIndex`、类别（`kindBySource`
 * 同一原语按该消息自身来源判定）、来源原文（producer）、正文与待处理标注
 * `pendingInput`（消息 id、目标、消费状态、已消费时的关联行 seq）。`readAt` 以
 * seq＋inputIndex 定位逐输入正文；无 inputIndex 的读取对 splice seq 恒 null（同 seq
 * 多条正文，无单值可言，不猜）。类别判定用的会话身份分段与 `historyViewOf` 共用同一
 * 原语与输入（`originalSessionIdentityOf`，标记取协议事件的 `endSeedInherited`）；
 * 判定面输入同为未脱敏原文（脱敏只发生在其外的送出边界包装）。
 * @param {object} view - `historyViewOf` 产物（判定面视图）。
 * @param {object[]} protocolEvents - 该会话的协议事件（`mapEvents` 产物，含逐输入条目）。
 * @param {object} facts - 事实访问面（`sessionHeader` 查询）。
 * @param {string} sessionId - 会话 id。
 * @returns {object} 包装视图（evidenceVersion 不变；events/readAt/describe 重定义）。
 */
const perInputViewOf = (view, protocolEvents, facts, sessionId) => {
  const splicedBySeq = new Map();
  for (const event of Array.isArray(protocolEvents) ? protocolEvents : []) {
    if (event?.type !== 'agent/inbox/spliced' || Number.isSafeInteger(event.seq) !== true) continue;
    const list = splicedBySeq.get(event.seq) ?? [];
    list.push(event);
    splicedBySeq.set(event.seq, list);
  }
  if (splicedBySeq.size === 0) return view;
  const markers = [];
  for (const event of protocolEvents) {
    if (event?.type === 'session/end-seed' && event?.endSeedInherited === true
      && Number.isSafeInteger(event.seq)) markers.push(event.seq);
  }
  const { delegatedContextOf } = originalSessionIdentityOf({
    markers,
    ownHeader: facts.sessionHeader?.(sessionId),
    headerOf: (id) => facts.sessionHeader?.(id),
  });
  const expanded = new Map();
  for (const [seq, entries] of splicedBySeq) {
    entries.sort((left, right) => (left.inputIndex ?? 0) - (right.inputIndex ?? 0));
    expanded.set(seq, entries.map((event) => {
      const source = event.source !== null && typeof event.source === 'object' ? event.source : null;
      const sourceKind = typeof source?.kind === 'string' ? source.kind : null;
      const face = sourceKind === 'agent-instructions'
        ? instructionFaceOf({ source, text: event.text })
        : null;
      return {
        seq,
        turn: Number.isSafeInteger(event.turn) ? event.turn : null,
        kind: kindBySource(
          'agent/inbox/spliced',
          sourceKind,
          face === null ? null : { source, text: event.text },
          { delegated: delegatedContextOf(seq), source },
        ),
        producer: sourceKind,
        ...(face !== null ? { sourceVerified: face.sourceVerified === true } : {}),
        text: typeof event.text === 'string' ? event.text : null,
        toolResult: null,
        sha1: null,
        inputIndex: Number.isSafeInteger(event.inputIndex) ? event.inputIndex : 0,
        pendingInput: {
          messageId: typeof event.messageId === 'string' ? event.messageId : null,
          target: typeof event.pendingTarget === 'string' ? event.pendingTarget : null,
          consumed: event.consumed === true,
          ...(event.consumedSeq !== undefined ? { consumedSeq: event.consumedSeq } : {}),
        },
      };
    }));
  }
  const encoder = new TextEncoder();
  return {
    ...view,
    events() {
      const out = [];
      for (const event of view.events()) {
        const list = expanded.get(event.seq);
        if (list !== undefined) out.push(...list);
        else out.push(event);
      }
      return out[Symbol.iterator]();
    },
    readAt(seq, inputIndex) {
      if (expanded.has(seq)) {
        if (Number.isSafeInteger(inputIndex) !== true) return null;
        const entry = expanded.get(seq).find((candidate) => candidate.inputIndex === inputIndex);
        if (entry === undefined) return null;
        const bytes = encoder.encode(entry.toolResult ?? entry.text ?? '');
        return { bytes, sha1: entry.sha1 ?? null };
      }
      return view.readAt(seq);
    },
    describe() {
      let total = 0;
      for (const event of view.events()) {
        total += expanded.has(event.seq) ? expanded.get(event.seq).length : 1;
      }
      const base = view.describe?.() ?? {};
      return { ...base, totalEvents: total };
    },
  };
};

/**
 * ctx 会话／事件事实适配层：把 `request.agent.session` 的 header 与 `snapshotEvents()`
 * 映射为 `lib/history-sources.js` 头注契约的事实访问面。事件按会话**一次性映射并缓存**
 * （§3.2 一次不可变观察——同一请求内多次取数不重读宿主，也不受后续事件影响）；父会话
 * 头与事件当前无取数通道，`sessionHeader`/`eventsOf` 对发起会话以外的 id 返回
 * undefined/null，委派边由 `buildDelegationRelation` 记不足、不上溯。
 * @param {object} input - 输入。
 * @param {object} input.session - 发起会话（`{id, header, snapshotEvents()}`）。
 * @param {boolean} [input.includeToolResults=true] - 是否保留工具结果正文（§6.1：
 *   `context.includeToolResults=false` 时初始执行块与历史 context/search/read 均不返回
 *   工具结果正文——事件保留在场与计数、正文置空并标注）。
 * @param {object[]} [input.snapshot] - 直调测试注入的原始事件快照（未脱敏原文；提供时
 *   不再调用 `snapshotEvents()`，事件一律以快照为准——生产路径不传：事实面经
 *   `hostSessionFacts` 建立，脱敏只在历史视图的送出边界执行）。
 * @returns {object|null} 事实访问面；会话形态不可用（缺 id／header／snapshotEvents）为 null。
 */
export function sessionFactsOf({ session, includeToolResults = true, snapshot } = {}) {
  const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null;
  const header = session?.header;
  const hasSnapshot = Array.isArray(snapshot);
  if (id === null || header === null || typeof header !== 'object'
    || (!hasSnapshot && typeof session.snapshotEvents !== 'function')) {
    return null;
  }
  /** 会话 id → 已映射的协议事件（一次映射，之后不可变）。 */
  const eventsBySession = new Map();
  const eventsOf = (sessionId) => {
    if (sessionId !== id) return null;
    let events = eventsBySession.get(sessionId);
    if (events === undefined) {
      let raw;
      if (hasSnapshot) {
        raw = snapshot;
      } else {
        try {
          raw = session.snapshotEvents();
        } catch {
          raw = [];
        }
      }
      events = mapEvents(raw, includeToolResults);
      eventsBySession.set(sessionId, events);
    }
    return events;
  };
  const sessionHeader = (sessionId) => (sessionId === id ? mapHeader(sessionId, header) : undefined);
  return {
    sessionHeader,
    eventsOf,
    describe: () => ({ adapter: 'ctx-session', coveredSessions: [id], includeToolResults }),
  };
}

/**
 * 从一轮已观察的原始事件提取委派投递记录：首个正式来源为 `agent-message`／`relay` 的
 * user/message（rc.5 实测形态：初始任务与 send_message 投递的 `data.source` 携
 * `senderSessionId`，消息 `data.id` 即初始消息 id；正文无关——脱敏不改动这两个字段）。
 * @param {object[]} raw - 已观察（可已脱敏）事件数组。
 * @returns {{senderId: string, inputId: string|null}|undefined} 投递记录；无 relay 来源为 undefined。
 */
const relayDeliveryOf = (raw) => {
  for (const event of Array.isArray(raw) ? raw : []) {
    if (event?.type !== 'user/message') continue;
    const source = sourceOf(event?.data, event?.type);
    if (source?.kind !== 'agent-message' || source?.form !== 'relay') continue;
    if (typeof source.senderSessionId !== 'string' || source.senderSessionId.length === 0) continue;
    const inputId = typeof event?.data?.id === 'string' && event.data.id.length > 0 ? event.data.id : null;
    return { senderId: source.senderSessionId, inputId };
  }
  return undefined;
};

/**
 * 从父会话原始事件提取 catalog 目录条目（design §3.2.3「标准创建——catalog 边」）：
 * `subagent/catalog` 事件（rc.5 establishCatalogChild 在初始派单获准后同步写入父日志）
 * 的 `data.childId` 即子会话 id；seq 供派出轮定位（§3.2.2 同一边界推导经映射事件取轮）。
 * 脱敏不改 `data.childId`／`data.id`（正文位之外原样保留）。
 * @param {object[]} raw - 已观察（可已脱敏）事件数组。
 * @returns {{childId: string, seq: number}[]} 目录条目（无 childId 或 seq 非安全整数的跳过）。
 */
const catalogEntriesOf = (raw) => {
  const entries = [];
  for (const event of Array.isArray(raw) ? raw : []) {
    if (event?.type !== 'subagent/catalog') continue;
    const childId = event?.data?.childId;
    if (typeof childId !== 'string' || childId.length === 0) continue;
    if (Number.isSafeInteger(event?.seq) !== true) continue;
    entries.push({ childId, seq: event.seq });
  }
  return entries;
};

/**
 * 子会话初始消息 id（design §3.2.3 输入关联）：首个 `user/message` 的 `data.id`——
 * relay 投递（agent-message/relay 来源）与 startLocal 派单（裸 `{kind:'user'}` 形态）
 * 都在首条 user 消息携带。relay 投递在场时以投递消息为准（缺 id 如实 undefined，
 * 不取后续别的消息冒充）。
 * @param {object[]} raw - 已观察（可已脱敏）事件数组。
 * @returns {string | undefined} 初始消息 id。
 */
const firstMessageIdOf = (raw) => {
  const delivery = relayDeliveryOf(raw);
  if (delivery !== undefined) return delivery.inputId ?? undefined;
  for (const event of Array.isArray(raw) ? raw : []) {
    if (event?.type !== 'user/message') continue;
    // 首个 user/message 即初始消息：其 id 缺席＝初始消息 id 不可证，如实 undefined，
    // 不取后续消息的 id 冒充（后续 id 属别的消息，不得顶替参与委派边证明）。
    return typeof event?.data?.id === 'string' && event.data.id.length > 0 ? event.data.id : undefined;
  }
  return undefined;
};

/**
 * 生产事实访问面（design §3.2.3「会话范围与委派来源」；§3.2.4 判定与脱敏次序）：
 * 发起会话为委派子会话时，沿 header 父链逐层经宿主
 * `sessionQuery.observeSession(id,{signal,projectionMode:'none'})` 取**一次不可变观察**
 * （header＋events，观察租约拷贝快照后即释放），**未脱敏原文**进 facts 缓存（判定面在
 * 装配层消费原文；脱敏移至送出边界——`assembleHistoryForRequest` 的 `deps.redactText`）；
 * `initialMessageId`／`relaySender` 从子会话事件的正式来源提供证明面，`catalogChildren`
 * 从父会话事件提取 `subagent/catalog` 目录（标准创建的宿主结构化材料——catalog 边由
 * `buildDelegationRelation` 证明，工具委派与异步 startLocal 同形可证）。仍缺的是把子会话
 * 关联回父会话**原工具调用轮**的细粒度持久材料（tool-call result 的子 id 与异步作业关系
 * 只在展示文本里，本访问面无结构化事实），不提供、不虚构，该边证不出即如实记不足。预取沿 header 父链有界进行（maxDepth＋已见集合防环），
 * **预取不等于授权**：grantScope 仍只对已证明边执行（`assembleHistoryForRequest`）；
 * 到达非委派头（主会话／普通分叉）即停——分叉为边界，不越到分叉祖先。
 * 宿主接口缺面＝只查本会话＋`delegation-unavailable:<原因>` 降级标记，不阻塞审查。
 * @param {object} input - 输入。
 * @param {object} input.session - 发起会话（`request.agent.session`）。
 * @param {boolean} [input.includeToolResults=true] - 是否保留工具结果正文（同 {@link sessionFactsOf}）。
 * @param {object|() => object} [input.sessionQuery] - 宿主 sessionQuery 服务（或其读取器）；
 *   缺席时委派上级不可查（降级标记）。
 * @param {object} [input.signal] - 请求中止信号（透传给冷源观察）。
 * @param {number} [input.maxDepth=16] - 上溯预取深度上限（防环；与 buildDelegationRelation 同界）。
 * @param {object} [input.budget] - 共享账本（design §3.6 捕获预扣；可缺省——直调／禁用时
 *   保持现行行为：照常捕获、不设界也不崩）。
 * @returns {Promise<{facts: object|null, markers: string[], own: {readFailed: boolean, captured: boolean}}>} 事实访问面与降级标记
 *   （`delegation-unavailable:session-query-absent`／`delegation-unavailable:observe-failed:<id>`／
 *   `budget-exhausted:<项>`——捕获预算到界时该渠道不捕获、不预脱敏，如实登记不冒充全量）；
 *   会话形态不可用（缺 id／header／snapshotEvents）时 facts 为 null 且 own.readFailed=true。
 *   own 语义：readFailed＝读取失败／接口缺面（封存层可回退原会话，collectContext 亲自撞见
 *   失败）；readFailed=false 且 captured=false＝读取成功但捕获被共享账本拒绝——封存层
 *   按缺证处理，不得以原会话活读替代（未计量、未封存的新观察）。
 */
export async function hostSessionFacts({
  session, includeToolResults = true, sessionQuery, signal, maxDepth = 16, budget,
} = {}) {
  const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null;
  const header = session?.header;
  if (id === null || header === null || typeof header !== 'object'
    || typeof session.snapshotEvents !== 'function') {
    return { facts: null, markers: [], own: { readFailed: true, captured: false } };
  }
  const markers = [];
  /** 观察缓存：会话 id → {header: 映射后头, raw: 未脱敏原始事件}（一次观察，之后不可变——判定面消费原文，§3.2.4）。 */
  const observed = new Map();
  /** 捕获预算项（design §3.6 捕获预扣）：条数（逐输入口径）计 captured／scanned 两项、正文字节（脱敏前原文，spliced 逐消息求和）计两项字节。 */
  const CAPTURE_ITEMS = Object.freeze(['capturedEvents', 'scannedEvents', 'capturedBytes', 'scannedBytes']);
  /** 标记去重入列。 */
  const markBudget = (item) => {
    const marker = `budget-exhausted:${item}`;
    if (markers.includes(marker) !== true) markers.push(marker);
    try {
      budget?.exhaust?.(marker);
    } catch { /* 计量通道故障不改变捕获判定 */ }
  };
  /**
   * 渠道捕获（design §3.6 捕获预扣；§3.2.4 判定与脱敏次序）：按逐输入计量的条数与
   * 正文字节（未脱敏原文，由 {@link captureMeasureOf} 按逐输入投影计算——spliced
   * 逐消息求和、条数逐输入计）预扣四项，完成后按同一实际量结清。
   * 捕获物＝**未脱敏原文**（判定面在装配层消费原文；脱敏只在工具返回前的送出边界按页
   * 批量执行，不与捕获预扣混计）。任一项到界即不捕获该渠道——正文不进 facts
   * （不截早期历史冒充全量）；已发生的快照扫描如实计量（宿主快照已物化，扫描不因
   * 拒绝捕获而消失）。账本缺席保持现行行为。
   * @param {object[]} rawEvents - 该渠道已物化的原始事件。
   * @returns {Promise<{ok: boolean, raw?: object[]}>} 是否捕获进 facts 缓存（成功时携带
   *   原文事件数组——脱离宿主租约的浅拷贝）。
   */
  const captureChannel = async (rawEvents) => {
    const events = Array.isArray(rawEvents) ? rawEvents : [];
    // 计量按逐输入投影（design §3.6）：spliced 逐消息求和、条数逐输入计——与物化视图
    // （pending 正文逐条保留）同粒度，也与历史工具侧 scannedEvents 的视图行口径一致。
    const { entries, bodyBytes } = captureMeasureOf(events);
    if (budget === undefined || budget === null) {
      return { ok: true, raw: [...events] };
    }
    const planned = [
      ['capturedEvents', entries],
      ['scannedEvents', entries],
      ['capturedBytes', bodyBytes],
      ['scannedBytes', bodyBytes],
    ];
    for (let index = 0; index < planned.length; index += 1) {
      const [item, amount] = planned[index];
      let reserved;
      try {
        reserved = budget.reserve?.(item, amount);
      } catch {
        reserved = undefined;
      }
      if (reserved === undefined || reserved.ok === true) continue;
      // 到界：归还本渠道已成的预扣（结清 0 只清预扣、不落账），已发生的扫描如实计量。
      for (let back = 0; back < index; back += 1) {
        try {
          budget.settle?.(planned[back][0], 0);
        } catch { /* 同上：计量通道故障不改变捕获判定 */ }
      }
      try {
        budget.meter?.('scannedEvents', entries);
        budget.meter?.('scannedBytes', bodyBytes);
      } catch { /* 同上 */ }
      markBudget(item);
      return { ok: false };
    }
    for (const [item, amount] of planned) {
      try {
        budget.settle?.(item, amount);
      } catch { /* 同上 */ }
    }
    return { ok: true, raw: [...events] };
  };
  /** 预取开始前的到界检查（design §3.6：任一捕获项已无余量即不再观察新渠道）。 */
  const closedCaptureItem = () => {
    if (budget === undefined || budget === null) return null;
    for (const item of CAPTURE_ITEMS) {
      let closed = false;
      try {
        closed = budget.atLimit?.(item) === true;
      } catch {
        closed = false;
      }
      if (closed === true) return item;
    }
    return null;
  };
  // 本会话读取失败（抛错）或返回非数组＝观察不可得：不捕获、不在 observed 登记，
  // own.readFailed 如实上报——封存层回退原会话，collectContext 的 readEvents 亲自撞见
  // 失败并记 transcript-read-failed，不拿空数组冒充成功读取。
  let ownRaw;
  let ownReadFailed = false;
  try {
    ownRaw = session.snapshotEvents();
  } catch {
    ownRaw = null;
    ownReadFailed = true;
  }
  if (Array.isArray(ownRaw) !== true) ownReadFailed = true;
  const ownHeader = mapHeader(id, header);
  let ownCaptured = false;
  if (Array.isArray(ownRaw) === true) {
    const ownCapture = await captureChannel(ownRaw);
    if (ownCapture.ok === true) {
      observed.set(id, { header: ownHeader, raw: ownCapture.raw });
      ownCaptured = true;
    }
  }
  const query = typeof sessionQuery === 'function' ? sessionQuery() : sessionQuery;
  const seen = new Set([id]);

  // seed 源观察（design §3.2.1 事件原始会话身份）：本会话非委派但带 isSeeded＋
  // parentSession（宿主 fork()／seed 续跑形态——不写 delegationDepth）时，日志前缀继承
  // 自源会话；观察源会话头一次供视图按原始会话身份分类（源不可得＝身份不可证，视图
  // 保守处理，不记委派降级——这不是委派链材料缺失）。只观察一层：分叉是委派上溯边界，
  // 不为归属还原越过分叉祖先；委派会话（isDelegatedHeader）的上级由下方预取覆盖
  //（parentSession 同源，不重复观察）。
  if (isDelegatedHeader(ownHeader) !== true && ownHeader.isSeeded === true) {
    const seedParentId = typeof ownHeader.parentSession === 'string' ? ownHeader.parentSession : '';
    const seedClosed = closedCaptureItem();
    if (seedParentId.length > 0 && !seen.has(seedParentId) && seedClosed === null
      && query !== null && query !== undefined && typeof query.observeSession === 'function') {
      let seedObservation;
      try {
        seedObservation = await query.observeSession(seedParentId, {
          ...(signal !== undefined && signal !== null ? { signal } : {}),
          projectionMode: 'none',
        });
      } catch {
        seedObservation = undefined; // 源会话不可观察：视图按身份不可证保守分类。
      }
      if (seedObservation !== undefined) {
        try {
          const seedEvents = Array.isArray(seedObservation?.events) ? [...seedObservation.events] : [];
          const seedCapture = await captureChannel(seedEvents);
          if (seedCapture.ok === true) {
            observed.set(seedParentId, {
              header: mapHeader(seedParentId, seedObservation?.header ?? {}),
              raw: seedCapture.raw,
            });
            seen.add(seedParentId);
          }
        } finally {
          try {
            seedObservation?.[Symbol.dispose]?.();
          } catch { /* 释放失败不影响已拷贝的快照 */ }
        }
      }
    }
  }

  // 委派上级预取：只在发起会话（或链上层）确为委派头（§2.2 判据）时进行；会话形态本身
  // 可用不受影响。seed 式委派照常上溯（isSeeded 不参与判据，只用于原文归属还原）。
  let current = ownHeader;
  for (let depth = 0; depth < maxDepth && isDelegatedHeader(current); depth += 1) {
    const parentId = current.parentSession;
    // 缺父或回到已见 id：链材料不再预取，由 buildDelegationRelation 按其不足口径记录。
    if (typeof parentId !== 'string' || parentId.length === 0 || seen.has(parentId)) break;
    // 捕获预算到界（0 值界或用满）：停止预取——不观察、不预脱敏已到界渠道（§3.6）。
    const closedItem = closedCaptureItem();
    if (closedItem !== null) {
      markBudget(closedItem);
      break;
    }
    if (query === null || query === undefined || typeof query.observeSession !== 'function') {
      if (markers.includes('delegation-unavailable:session-query-absent') !== true) {
        markers.push('delegation-unavailable:session-query-absent');
      }
      break;
    }
    let observation;
    try {
      observation = await query.observeSession(parentId, {
        ...(signal !== undefined && signal !== null ? { signal } : {}),
        projectionMode: 'none',
      });
    } catch {
      // 观察失败（会话不在场／冷读失败）＝该边材料不可得：只查本会话＋降级标记，
      // 已证明的下层边不受影响（buildDelegationRelation 在缓存上照常判定）。
      const marker = `delegation-unavailable:observe-failed:${parentId}`;
      if (markers.includes(marker) !== true) markers.push(marker);
      break;
    }
    try {
      // 租约内拷贝快照后即可释放；缓存存活不依赖租约（design §3.2.4「lease，用后释放」）。
      const events = Array.isArray(observation?.events) ? [...observation.events] : [];
      const parentCapture = await captureChannel(events);
      if (parentCapture.ok === true) {
        observed.set(parentId, {
          header: mapHeader(parentId, observation?.header ?? {}),
          raw: parentCapture.raw,
        });
        seen.add(parentId);
        current = observed.get(parentId).header;
      } else {
        // 该渠道捕获被预算拒绝：链在此截断，如实标记（不截早期历史冒充全量）。
        break;
      }
    } finally {
      try {
        observation?.[Symbol.dispose]?.();
      } catch { /* 释放失败不影响已拷贝的快照 */ }
    }
  }

  /** 会话 id → 已映射协议事件（一次映射，之后不可变）。 */
  const eventsBySession = new Map();
  const eventsOf = (sessionId) => {
    const entry = observed.get(sessionId);
    if (entry === undefined) return null;
    let events = eventsBySession.get(sessionId);
    if (events === undefined) {
      events = mapEvents(entry.raw, includeToolResults);
      eventsBySession.set(sessionId, events);
    }
    return events;
  };
  return {
    facts: {
      sessionHeader: (sessionId) => observed.get(sessionId)?.header,
      eventsOf,
      // 封存面访问（§3.2.5）：已捕获的未脱敏原文事件——初始采集封存、pending 投影与
      // materialScope 记录共用同一不可变快照（脱离宿主租约的拷贝）。未捕获会话为 null。
      rawEventsOf: (sessionId) => observed.get(sessionId)?.raw ?? null,
      // 证明面（rc.5 实测形态）：子会话事件提供 relay 投递与初始消息 id；父会话事件
      // 提供 catalog 目录（标准创建的宿主结构化材料）。
      initialMessageId: (childId) => firstMessageIdOf(observed.get(childId)?.raw),
      relaySender: (childId) => {
        const delivery = relayDeliveryOf(observed.get(childId)?.raw);
        if (delivery === undefined) return undefined;
        // user/message 无轮次字段（宿主形态）：turn 如实为 null，不从邻近事件猜。
        return { senderId: delivery.senderId, inputId: delivery.inputId, turn: null, originalTurn: null };
      },
      catalogChildren: (parentId) => catalogEntriesOf(observed.get(parentId)?.raw),
      describe: () => ({
        adapter: 'host-session-query',
        coveredSessions: [...observed.keys()],
        includeToolResults,
        delegationMarkers: [...markers],
      }),
    },
    markers,
    // 本会话捕获二态（封存层 §3.2.5 步骤4 缺证判别用）：readFailed＝读取失败／接口
    // 缺面（封存层可回退原会话——collectContext 亲自撞见失败）；readFailed=false 且
    // captured=false＝读取成功但捕获被共享账本拒绝（**不得**回退原会话活读——未计量、
    // 未封存的新观察不得充当初始证据，封存层按缺证处理）。
    own: { readFailed: ownReadFailed, captured: ownCaptured },
  };
}

/**
 * 历史工具关闭意图求值（design §3.2.4：先于事实装配判定——关闭渠道不取观察租约、不取
 * 原文、不预取父链）。三类关闭来源：迁移层关闭原因（§6.1 折算产物，含旧补取配置关闭）、
 * 上下文总开关 `context.maxEntries=0`（design §3.2 两路全关——历史工具同关，委派不可借此
 * 访问父链）、现行键 `evidence.history.enabled=false`。
 * @param {object} cfg - 生效配置快照。
 * @returns {string|null} 关闭原因串（透传给门面禁用态与工具结果）；null＝开放。
 */
export function historyClosedReasonOf(cfg) {
  const migration = cfg?.migration;
  const closedReasons = Array.isArray(migration?.historyClosedReasons) ? migration.historyClosedReasons : [];
  if (closedReasons.length > 0) return closedReasons.join(';');
  if (cfg?.context?.maxEntries === 0) return 'context.maxEntries=0';
  if (cfg?.evidence?.history?.enabled === false) return 'evidence.history.enabled=false';
  return null;
}

/**
 * 为一次受审请求装配历史工具门面（§3.2.4 暴露形态：工具表项＋scope 说明行＋请求级 run/dispose）。
 * 装配时机在审查开始后（§3.2.5 封存接线：初始内容提取与判定面输入建立在 start 回调之后、
 * 审查计时之内——排队等待不预取正文、不签发历史 ref）；`budget` 为该请求的共享账本
 * （§3.6），扫描量经工具协议的 usage 回调计量，返回字节与调用次数由审查循环在响应侧计量。
 * **异步**（§3.2.4 惰性送出边界：装配只建视图结构/scope/materialScope 元数据、不派发
 * 任何脱敏作业；三个工具在返回前对本页入选条目一次批量脱敏）。
 * @param {object} input - 输入。
 * @param {string} input.reviewId - 审批请求稳定 id（scope／游标绑定值）。
 * @param {object} input.session - 发起会话（`request.agent.session`）。
 * @param {object} input.cfg - 生效配置（含迁移层 `migration` 块；缺省按无迁移处理）。
 * @param {object} [input.budget] - 共享账本（可缺省——计量尽力而为）。
 * @param {object} [input.deps] - 注入点：facts（事实面；`hostSessionFacts` 的产物——判定面
 *   消费未脱敏原文）、delegationMarkers（委派上级装配的接口缺面降级标记，`hostSessionFacts`
 *   产出）、redactBatch（送出边界页批脱敏通道——生产注入，内部按 1 MiB 输入上限分成
 *   若干串行隔离作业）、redactText
 *   （异步单文本脱敏通道——仅注入它时按页并发退化，直调/测试形态；两者皆缺省不脱敏＝
 *   原文即送出面）、sha1Of、now、randomId、signal（请求中止信号）。
 *   另有 ownCaptureRefused（封存层判定：本会话读取成功但捕获被共享账本拒绝——§3.2.5
 *   步骤4 缺证形态；门面按 material-scope-incomplete 登记实际未完成来源）。
 * @returns {Promise<{enabled: boolean, degraded: string[], schemas: object[], scopeNote: string,
 *   run: Function, takeMarkers: Function, dispose: Function, describe: Function,
 *   refInfo: Function, provisionFailures: Function, deliveredTextOf: Function,
 *   ownScopeKey: Function, provenTurnOf: Function, materialScope: object}>} 门面
 *   （materialScope＝§3.2.5 固定范围封存记录，请求内可访问；落盘投影属另一包）。
 */
export async function assembleHistoryForRequest({ reviewId, session, cfg, budget, deps = {} } = {}) {
  const markers = [];
  const migration = cfg?.migration;
  // 结果说明语言（design §7.5）：与工具 schema 同一来源（deps.lang＝请求快照 language.agent），
  // 缺省按 en 回落（agentLangOf 对缺失配置的同一方向）。
  const lang = deps.lang === 'zh' ? 'zh' : 'en';
  /** 封套层 detail 渲染（`hist.*` 键＋占位符替换，与工具协议层同口径）。 */
  const detail = (key, params) => {
    let text;
    try {
      text = agentT(lang, key);
    } catch (error) {
      throw new Error(`history facade detail key missing: ${key} (${String(error?.message ?? error)})`);
    }
    if (params !== undefined && params !== null) {
      for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  };
  // 关闭意图先于事实装配（design §3.2.4 接线次序）：调用方按同一求值跳过事实装配，门面
  // 在此处按同一原因直接呈现禁用态——两侧判定必须同源，否则关闭渠道仍会装配事实面。
  const closedReason = historyClosedReasonOf(cfg);
  for (const marker of Array.isArray(migration?.degradedMarkers) ? migration.degradedMarkers : []) {
    markers.push(marker);
  }
  // 禁用门面：`reason` 是供 describe 的稳定诊断串（不进模型）；`detailText` 是回喂模型的
  // 说明（按请求语言渲染；缺省与 reason 同值——兼容直调不注入语言的旧形态）。
  // `scopeOverride`（§3.2.5 步骤4 缺证形态）：封存层已知的逐来源缺口行（如本会话捕获被
  // 预算拒绝——coverage 子形态 material-scope-incomplete）；缺省＝空 sources＋unavailable。
  const disabledFacade = (reason, detailText = reason, scopeOverride) => ({
    enabled: false,
    degraded: [...markers],
    schemas: [],
    scopeNote: '',
    // §3.2.5：未封存（关闭／事实面不可用／捕获被拒缺证）也如实记录——sources 与
    // coverage 按封存层已知结论携带，不冒充封存。
    materialScope: {
      sealedAt: typeof deps.now === 'function' ? deps.now() : null,
      reviewId,
      sources: Array.isArray(scopeOverride?.sources) ? scopeOverride.sources : [],
      coverage: typeof scopeOverride?.coverage === 'string' ? scopeOverride.coverage : 'unavailable',
      reason,
    },
    run: async () => ({ text: JSON.stringify({ status: 'disabled', detail: detailText, items: [], coverage: null, nextCursor: null, usage: {} }), isError: true }),
    takeMarkers: () => markers.splice(0, markers.length),
    refInfo: () => undefined,
    provisionFailures: () => [],
    /** 承载面已送达正文查询（design §4.6）：禁用态无已签发 ref，恒不可得（fail-closed 方向）。 */
    deliveredTextOf: () => undefined,
    ownScopeKey: () => undefined,
    provenTurnOf: () => undefined,
    dispose: () => {},
    describe: () => ({ enabled: false, reviewId, reason, markers: [...markers] }),
  });
  if (closedReason !== null) {
    // 关闭原因是配置键形态的稳定码（如 `context.maxEntries=0`、迁移层关闭原因）：作为
    // {reason} 占位符原值携带（协议数据不翻译），说明本体按请求语言渲染。
    return disabledFacade(closedReason, detail('hist.closedReason', { reason: closedReason }));
  }

  // facts 注入显式优先（undefined 才落内置适配层）：显式 null 表示调用方已判定事实面
  // 不可用（如封存层事实装配失败），按 history-unavailable 登记、不回退到绕过事实面的同步路径。
  const facts = deps.facts !== undefined ? deps.facts : sessionFactsOf({
    session,
    includeToolResults: cfg?.context?.includeToolResults !== false,
  });
  if (facts === null) {
    // 事实面不可用＝工具不可用，登记后不开放（§3.2.4：工具不可用与主动关闭分别登记）。
    markers.push('history-unavailable');
    return disabledFacade('session facts unavailable', detail('hist.factsUnavailable'));
  }
  // 委派上级装配的接口缺面降级标记（`hostSessionFacts` 产出，delegation-unavailable:<原因>）：
  // 只查本会话照常进行，缺面如实随降级清单并入记录与审计（不冒充已证明，也不阻塞审查）。
  for (const marker of Array.isArray(deps.delegationMarkers) ? deps.delegationMarkers : []) {
    if (typeof marker === 'string' && marker.length > 0 && markers.includes(marker) !== true) markers.push(marker);
  }

  /**
   * 共享账本扫描事件到界（§3.6 到界停止新增工作）：推降级标记（并入审查侧清单，去重）
   * 并在账本登记未完成原因（首因保留）；计量通道故障不外抛。
   * @returns {void}
   */
  const scanBudgetStop = () => {
    const marker = 'budget-exhausted:scannedEvents';
    if (markers.includes(marker) !== true) markers.push(marker);
    try {
      budget?.exhaust?.(marker);
    } catch { /* 计量通道故障不改变工具结果 */ }
  };

  /**
   * 送出边界页批脱敏通道（design §3.2.4 惰性送出边界）：工具返回前对本页入选条目一次
   * 批量脱敏——一次批量调用、内部按 1 MiB 输入上限分成若干串行隔离作业（条目不跨作业
   * 拆分，redactLinesIsolated 同族），失败换占位不回原文；送出
   * 体在工具层按 scope 条目分桶缓存（同事件跨工具复用＝单次脱敏），随门面 dispose 清空。
   * 通道适配：`deps.redactBatch` 优先（生产注入）；仅注入 `deps.redactText`（单文本通道）
   * 时按页并发退化（直调／旧测试形态——仍先脱敏后返回，只是逐条派发）；两者皆缺＝不
   * 脱敏（原文即送出面，直调形态）。适配层保证不拒收、逐条返回字符串（通道故障换占位）。
   *
   * 逐行脱敏状态（design §3.2.2 三分记账）随批量结果**原样透传**：生产通道
   * （transcript.js `redactBatchField`）在返回数组上挂不可枚举 `rows` 属性（与输入对齐的
   * `{ok, code}` 数组）——适配层重建数组时必须把 `rows` 一并重建，不得剥离；剥离会使
   * 失败行／边界歧义行按「成功＋占位文本＝已送达」记账，占位文本因此可冒充整事件送达
   * 并通过依据登记的完整性核验（占位冒充送达的逃逸防线）。`rows` 缺席（旧通道／单文本退化）
   * 保持既有「按成功兼容」读法；通道抛错与返回形态不符时按执行失败（可补桶）逐行透出，
   * 不按成功兼容。
   * @param {string[]} texts - 本页入选条目原文。
   * @returns {Promise<string[]>} 挂好 `rows` 的脱敏（或占位）文本数组。
   */
  const redactPage = (() => {
    /** 给适配后的数组挂逐行状态（与 transcript.js 的 withRowStatuses 同形态：不可枚举、不进 JSON）。 */
    const withRows = (texts, rows) => {
      Object.defineProperty(texts, 'rows', { value: rows, enumerable: false, writable: false, configurable: true });
      return texts;
    };
    if (typeof deps.redactBatch === 'function') {
      return async (texts) => {
        let out;
        try {
          out = await deps.redactBatch(texts);
        } catch {
          return withRows(
            texts.map(() => redactionPlaceholder('channel-error')),
            texts.map(() => ({ ok: false, code: 'channel-error' })),
          );
        }
        if (Array.isArray(out)) {
          return withRows(
            texts.map((_, index) => (typeof out[index] === 'string' ? out[index] : redactionPlaceholder('channel-error'))),
            texts.map((_, index) => {
              if (typeof out[index] !== 'string') return { ok: false, code: 'channel-error' };
              const row = Array.isArray(out.rows) ? out.rows[index] : undefined;
              if (row !== null && typeof row === 'object') {
                return { ok: row.ok === true, ...(typeof row.code === 'string' ? { code: row.code } : {}) };
              }
              return { ok: true };
            }),
          );
        }
        return withRows(
          texts.map(() => redactionPlaceholder('channel-error')),
          texts.map(() => ({ ok: false, code: 'channel-error' })),
        );
      };
    }
    if (typeof deps.redactText === 'function') {
      return async (texts) => Promise.all(texts.map(async (text) => {
        try {
          const out = await deps.redactText(text);
          return typeof out === 'string' ? out : redactionPlaceholder('channel-error');
        } catch {
          return redactionPlaceholder('channel-error');
        }
      }));
    }
    return null;
  })();

  const toolkit = createHistoryToolkit({
    reviewId,
    // 结果说明语言与 schema 同源（design §7.5：detail 按请求语言渲染）。
    lang,
    signal: deps.signal ?? null,
    sha1Of: deps.sha1Of ?? ((bytes) => createHash('sha1').update(bytes).digest('hex')),
    // 送出边界页批脱敏通道（design §3.2.4 惰性送出边界）：装配不派发任何脱敏作业，
    // 三个返回通道在返回前对本页入选条目一次批量脱敏（一次批量调用，内部按 1 MiB 输入
    // 上限分成若干串行隔离作业）并按 scope
    // 分桶缓存送出体；通道缺席＝原文即送出面（直调／测试形态）。
    ...(redactPage !== null ? { redactBatch: redactPage } : {}),
    now: deps.now,
    randomId: deps.randomId,
    // §3.6 共享账本：扫描事件由工具协议内部按批预扣-结清（首批被拒＝零进展 exhausted、
    // 中途被拒＝partial＋游标续页、结清越界＝exhausted 失败）；任一预算停止经
    // onScanExhausted 上报——推降级标记（并入审查侧清单，去重）并在账本登记未完成原因
    //（首因保留）。
    budget,
    onScanExhausted: scanBudgetStop,
    // usage 只作观测（重复扫描照常计数）；扫描量落账已由工具协议内预扣-结清承担，
    // 此处不再对 scannedEvents 重复落账。
    onUsage: () => {},
  });

  /**
   * 视图版本：会话 id＋事件数＋末事件 seq（一次不可变观察的内容指纹，供 scope 绑定）。
   * @param {string} sessionId - 会话 id。
   * @param {object[]} events - 已映射事件。
   * @returns {string} 版本串。
   */
  const evidenceVersionOf = (sessionId, events) => `${sessionId}@${events.length}:${events.length > 0 ? events[events.length - 1].seq : 0}`;

  // 工具结果生效采集状态（§3.2.4/§6.1）：优先采信事实面自身 describe——事实面已按
  // 配置剔除工具结果正文时如实向下传递（视图元数据 toolResultsIncluded），工具层据此
  // 标注排除状态，不得以调用参数冒充已取得正文。
  const factsToolResults = typeof facts.describe === 'function' ? facts.describe()?.includeToolResults : undefined;
  const toolResultsIncluded = typeof factsToolResults === 'boolean' ? factsToolResults : cfg?.context?.includeToolResults !== false;

  // 委派链逐边证明（§3.2.3）：证不出的边记不足并停止上溯；facts 覆盖面内的上级事件
  // （`hostSessionFacts` 预取层）按已证明边签发 scope——无事件材料的层不签发空视图冒充
  // 可查来源，链信息与不足原因保留在 describe 供审计观测。
  const relation = buildDelegationRelation({ sessionId: session.id, facts });
  const granted = [];
  /** 来源 scope → 已证明派出轮（design §3.2.2 会话内轮次空间；发起会话不在表内）。 */
  const provenByScope = new Map();
  /** §3.2.5 固定范围封存记录（materialScope）：逐来源的封存结论——截止标识（视图版本
   *  串＝会话 id＋事件数＋末事件 seq）、事件计数、覆盖结论与未覆盖原因。请求内可访问
   *  （结算复核与 §8.2 投影用）；本门面只建记录，不落盘。
   *  本会话来源覆盖结论无条件 coverage:'sealed' 的依据（dsh 0.2.1-rc.5 实测核验）：宿主的待处理输入队列本身就是会话日志的事件投影——
   *  `@deepseek-ai/dsh-agent-loop` 的 ReactLoopInbox 以 `session.append('agent/inbox/spliced')`
   *  落盘每一次接受/替换/撤销/消费（mutate 单入口；claim 消费同样落 splice 删除事件），
   *  在场队列读数即 `inboxProjectionDefinition` 对同一日志的折叠态，日志外不存在第二份
   *  队列存储。因此「封存数组回放＝截止时点接受未消费集合」不是假设而是同一状态机的
   *  同源重放，覆盖完整可证；不在此发 pending-unavailable（该形态保留给交接覆盖不可证
   *  的未来宿主形态）。 */
  const materialScope = {
    sealedAt: typeof deps.now === 'function' ? deps.now() : null,
    reviewId,
    sources: [],
  };
  const ownEvents = facts.eventsOf(session.id);
  if (Array.isArray(ownEvents)) {
    const version = evidenceVersionOf(session.id, ownEvents);
    // 判定面视图（原文判定：类别、识别、片段资格）→ 待处理输入逐输入重展开（§3.2.2：
    // historyViewOf 按 seq 折叠会把同事件逐输入条目折回单条）→ 送出包装（§3.2.4 惰性
    // 送出边界：保留封存原文供匹配与判定面消费，宿主原 sha1 置 null——脱敏与内容哈希
    // 都在工具返回前的送出边界按页批量产出并按 scope 分桶缓存）。
    const view = sendViewOf(
      perInputViewOf(
        historyViewOf({ sessionId: session.id, facts, evidenceVersion: version, toolResultsIncluded }),
        ownEvents,
        facts,
        session.id,
      ),
    );
    granted.push({ token: toolkit.grantScope(view, session.id), sessionId: session.id, origin: 'this-session', evidenceVersion: version, events: ownEvents.length });
    materialScope.sources.push({
      sessionId: session.id,
      origin: 'this-session',
      sealOrder: 0,
      evidenceVersion: version,
      capturedEvents: ownEvents.length,
      coverage: 'sealed',
      note: relation.ok === true ? null : (relation.insufficient ? relation.insufficient.missing.join('; ') : null),
    });
  } else {
    markers.push('history-unavailable');
    // §3.2.5 步骤4 缺证形态（生产路径）：本会话读取成功但捕获被共享账本拒绝
    //（deps.ownCaptureRefused，由封存层按 bundle.own 判定传入）——固定范围未建立，
    // 如实落 material-scope-incomplete 稳定标记（经门面 degraded 并入审查侧清单，
    // 进 settlementChecks 的 fixedVersion.reason 与 materialScope 覆盖子形态），
    // 记录实际未完成来源；读取失败形态（facts 覆盖面内本会话不可读）保持
    // history-unavailable 禁用态不变。
    if (deps.ownCaptureRefused === true) {
      markers.push('material-scope-incomplete');
      const budgetNote = markers
        .filter((marker) => marker.startsWith('budget-exhausted:'))
        .join(';');
      return disabledFacade('own session capture refused by budget', detail('hist.eventsUnreadable'), {
        coverage: 'incomplete',
        sources: [{
          sessionId: session.id,
          origin: 'this-session',
          sealOrder: 0,
          evidenceVersion: null,
          capturedEvents: null,
          coverage: 'material-scope-incomplete',
          ...(budgetNote.length > 0 ? { note: `capture refused: ${budgetNote}` } : { note: 'capture refused by shared evidence budget' }),
        }],
      });
    }
    return disabledFacade('session events unreadable', detail('hist.eventsUnreadable'));
  }
  let sealOrder = 1;
  for (const edge of relation.chain) {
    const parentEvents = facts.eventsOf(edge.parent);
    if (Array.isArray(parentEvents)) {
      const version = evidenceVersionOf(edge.parent, parentEvents);
      // 同上（§3.2.4 惰性送出边界）：父链视图同样只做送出包装（原文＋sha1 置 null），
      // 脱敏在工具返回前的送出边界按页批量执行。
      const view = sendViewOf(
        perInputViewOf(
          historyViewOf({ sessionId: edge.parent, facts, evidenceVersion: version, toolResultsIncluded }),
          parentEvents,
          facts,
          edge.parent,
        ),
      );
      const token = toolkit.grantScope(view, edge.parent);
      granted.push({ token, sessionId: edge.parent, origin: `delegated:${edge.form}`, evidenceVersion: version, events: parentEvents.length });
      materialScope.sources.push({
        sessionId: edge.parent,
        origin: `delegated:${edge.form}`,
        sealOrder,
        evidenceVersion: version,
        capturedEvents: parentEvents.length,
        coverage: 'sealed',
        note: null,
      });
      sealOrder += 1;
      // 派出轮随边记录（多层委派各层各取自己的派出边；relay 边 provenTurn 如实 null）。
      provenByScope.set(token, Number.isSafeInteger(edge.provenTurn) ? edge.provenTurn : null);
    }
  }

  // §6.1 旧补取返回事件兼容上限：达到后续调用按 exhausted 返回（不是「没有授权」）。
  const legacyEntriesCap = migration?.legacyHistoryCaps?.returnedEntries;
  let returnedEntries = 0;

  const scopeNote = [
    '>>> HISTORY SCOPES',
    ...granted.map((entry) => `scope ${entry.token} = ${entry.origin} (session ${entry.sessionId})`),
    // 排除说明按请求快照语言渲染（§7.5 与 detail/schema 同源；协议标识行不翻译）。
    ...(cfg?.context?.includeToolResults === false ? [TOOL_RESULTS_EXCLUDED_NOTE[lang]] : []),
  ].join('\n');

  return {
    enabled: true,
    degraded: [...markers],
    schemas: historySchemasOf(deps.lang),
    scopeNote,
    /** §3.2.5 固定范围封存记录（materialScope）：请求内只读投影——结算复核（引用都在
     *  固定范围内）与 §8.2 持久化投影共用；封存后不再更新（后续追加不并入）。 */
    materialScope,
    /**
     * 执行一次历史工具调用：协议响应序列化为正文回喂（failed 为错误结果；stale／exhausted
     * 等是协议状态、不是执行错误）；旧补取返回事件上限到界时以 exhausted 拦截。扫描预算
     * 的到界拦截由工具协议内首批预扣承担（exhausted＋明细点名 evidence.maxScannedEvents），
     * 本层不再做调用前预检占位。
     * @param {string} name - 工具名。
     * @param {object} args - 已解析参数。
     * @returns {Promise<{text: string, isError: boolean}>} 回喂结果。
     */
    run: async (name, args) => {
      if (HISTORY_TOOLS.includes(name) !== true) {
        return { text: detail('hist.unknownTool', { name }), isError: true };
      }
      if (legacyEntriesCap !== undefined && returnedEntries >= legacyEntriesCap) {
        if (markers.includes('history-exhausted') !== true) markers.push('history-exhausted');
        return {
          text: JSON.stringify({ status: 'exhausted', scope: '', evidenceVersion: null, items: [], coverage: null, nextCursor: null, usage: {}, detail: detail('hist.legacyCap', { n: legacyEntriesCap }) }),
          isError: false,
        };
      }
      // 送出边界脱敏通道在场时工具返回 Promise（§3.2.4 惰性送出边界：页批一次脱敏后
      // 返回）；缺席时同步返回。门面一律按 await 消费，两种形态同一回喂路径。
      const response = await toolkit.tools[name](args);
      if (typeof legacyEntriesCap === 'number' && Array.isArray(response.items) && response.status !== 'stale' && response.status !== 'failed') {
        returnedEntries += response.items.length;
      }
      return { text: JSON.stringify(response), isError: response?.status === 'failed' };
    },
    /** 取走装配与执行期积累的降级标记（审查循环并入记录与审计）。 */
    takeMarkers: () => markers.splice(0, markers.length),
    /**
     * 已签发 ref 的核验信息查询（`record_authorization_basis` 引用校验面）：
     * 委托 `lib/history-tools.js` 的 `describeRef`——未签发／已释放为 undefined。
     * @param {string} token - ref token。
     * @returns {object | undefined} 绑定信息。
     */
    refInfo: (token) => toolkit.describeRef(token),
    /**
     * 存活 ref token 查询（§3.2.2 补齐回喂的登记面数据源）：委托 `lib/history-tools.js`
     * 的 `refTokenOf`——该事件（scope＋seq，可选逐输入下标）首个绑定的 ref token。
     * @param {string} scopeKey - scope token。
     * @param {number} seq - 事件 seq。
     * @param {number} [inputIndex] - 逐输入条目下标。
     * @returns {string | null} ref token（无绑定＝null）。
     */
    refTokenOf: (scopeKey, seq, inputIndex) => toolkit.refTokenOf(scopeKey, seq, inputIndex),
    /**
     * 送达账本查询（§3.2.2 补齐回喂的登记面数据源）：委托 `lib/history-tools.js` 的
     * `deliveriesOf`——该事件送达键的已送达区间并集与总字节数。
     * @param {string} scopeKey - scope token。
     * @param {number} seq - 事件 seq。
     * @param {number} [inputIndex] - 逐输入条目下标。
     * @returns {{ranges: {start: number, end: number}[], totalBytes: number | null} | null} 记账查询。
     */
    deliveriesOf: (scopeKey, seq, inputIndex) => toolkit.deliveriesOf(scopeKey, seq, inputIndex),
    /**
     * 引用后可信变更的提供核验（design §3.2.2）：委托 `lib/history-tools.js` 的
     * `provisionFailures`——被引用 seq 之后同 scope 的闭集（user/developer）事件
     * 必须已提供（初始可信采集由 initiallyProvided 注入、或已列举、或已读取）；
     * 三通道统一按逐输入身份（普通事件 `String(seq)`、逐输入条目 `seq@inputIndex`）。
     * @param {{scopeKey: string, seq: number}[]} cited - 被引用事件集。
     * @param {Map<string, Set<string>>} [initiallyProvided] - 初始已提供身份键集（按 scope）。
     * @returns {string[]} 缺失说明（普通事件 `#seq`、逐输入条目 `#seq@inputIndex`；空数组＝全部已提供）。
     */
    provisionFailures: (cited, initiallyProvided) => toolkit.provisionFailures(cited, initiallyProvided),
    /**
     * 承载面已送达正文查询（design §4.6 授权引文核对）：委托 `lib/history-tools.js` 的
     * `deliveredTextOf`——ref 绑定事件已送达脱敏正文的拼接；完整性先决由依据门面的
     * 送达记账核验承担。未签发／已释放为 undefined。
     * @param {string} token - ref token。
     * @returns {string | undefined} 已送达正文拼接。
     */
    deliveredTextOf: (token) => toolkit.deliveredTextOf(token),
    /** 发起会话（this-session）scope token：seq 引用的提供核验按它定位同 scope。 */
    ownScopeKey: () => granted.find((entry) => entry.origin === 'this-session')?.token ?? undefined,
    /**
     * 已证明派出轮查询（design §3.2.2 会话内轮次空间）：来源 scope（委派上级）的
     * provenTurn＝该层派出边（catalog／作业所在轮，按边形态）的已证明派出轮，属来源
     * 会话轮次空间。发起会话（this-session）、未签发或边未证明的 scope 返回 undefined；
     * 边已证明但派出轮证不出（relay 无轮次字段）返回 null——两义都不可采用，缺项由
     * 依据门面按 §3.2.2 指明。
     * @param {string} token - scope token。
     * @returns {number | null | undefined} 派出轮（undefined＝scope 未知）。
     */
    provenTurnOf: (token) => provenByScope.get(token),
    /** 请求结束清空 scope／ref／游标（§3.2.4：此后一切复用返回 stale）。 */
    dispose: () => toolkit.dispose(),
    describe: () => ({
      enabled: true,
      reviewId,
      scopes: granted.map(({ token, sessionId, origin, evidenceVersion }) => ({ token, sessionId, origin, evidenceVersion })),
      chain: relation.chain.length,
      insufficient: relation.insufficient,
      markers: [...markers],
      legacyEntriesCap,
      returnedEntries,
      materialScope: { ...materialScope, sources: materialScope.sources.map((source) => ({ ...source })) },
      facts: typeof facts.describe === 'function' ? facts.describe() : undefined,
    }),
  };
}

export default assembleHistoryForRequest;
