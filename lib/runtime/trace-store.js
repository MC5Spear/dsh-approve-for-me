/**
 * 审查记录存储（design §8.4、§8.5、§8.6；需求 §7）。
 *
 * 事实源是插件自有 JSONL：`<dir>/<sessionId>.jsonl`（生产由装配方注入 `$DSH_HOME/approve-for-me/reviews`），
 * 一行一个 JSON 对象，按 `reviewId+kind` 去重；每次审批写 `kind='review'`（结论与摘要，可能没有最终结果）
 * 与 `kind='settle'`（唯一最终结果与结算来源）两类行。不写宿主会话事件。
 *
 * - 写入：先入内存队列，再按会话串行异步追加。宿主结算不等落盘。未持久化的行在进程级有界暂存里
 *   （design §8.5「普通记录写入、故障暂存与恢复」：所有会话与新旧运行时合计 1024 行、32 MiB，其中 256 行、2 MiB
 *   只留给不含正文的结算行），容量不足先缩减全文附加与阶段详情、再淘汰最早的未写阶段行与基础行，基本结果最后淘汰。
 *   写失败时保留内存副本并标 `persisted=false`／`writeError`，并区分确认未追加（可重试）与结果不确定（不重试）；
 *   停止时尽力完成已有写入（有界等待）并回报可能丢失的未持久化数量与暂存读数。写失败不回滚审批。
 *   健康路径写全：不用暂存容量裁剪正常写入，超大全文在健康磁盘上按段完整写出。
 * - 出口规则：理由、参数摘要与全文等正文字段在内存、回读与落盘三处都按消费时点的规则处理；内存行在处理
 *   完成前不持有原文，处理失败的字段写固定占位（design §8.1）。
 * - 读取：列表读取最近 `maxRecords` 条（`0`＝不读历史），详情按审批 id 读取；单字段详情长度受 `maxBytes`
 *   （`0` 不裁剪）约束——只在读取详情时裁剪，不截断写入、不改变磁盘内容。
 * - 内存驻留：每个会话只驻留最近 `maxRecords` 个审批（加全部未持久化行），其余行连同去重键一起释放，整文件
 *   只在读取瞬间经过；没有在途写入和未持久化行的登记项在超量、久未触碰或会话结束后回收，下次读取从磁盘重放。
 *   会话结束由运行时 `agent/disposed` 监听调用 `release(sessionId)`：写入静止且无未持久化行时立即释放，
 *   否则登记待释放并在写链排空时完成。默认不清磁盘不是内存无限增长的许可。
 * - 磁盘保留：`diskKeepSessions` 与 `diskMaxBytes` 两个独立维度；`0` 表示关闭该维度的自动清扫，不是删到零。
 *   只删除已结束、最久未写入的会话文件；活跃写入、最近重新开始写入、新记录与仍存活会话受保护；
 *   删除前复核扫描后是否重新写入，保护期挡住清扫而仍超量时安排闲后重查，没有后续写入也会收敛。
 *   两个维度在每轮清扫开始前经装配方给的 `beforeSweep` 按当前设置刷新（清扫时生效）；读取记录不触发清扫
 *   （`setReadLimits` 只改读取上限），读取类设置另在读取时生效。
 * - 采集档：`capture=off` 只保留基础结果；`summary` 保存结果、理由、来源与调查摘要；`full` 才写提示／输入／
 *   推理／原始回复（实际取得的部分）。减少采集不删除已存在记录。
 * - 损坏行：解析失败的行跳过并标「部分可读」，不覆盖原文件，不用其他会话补缺。读取结果按三态报告完整度：`complete` 整文件读到且无损坏，某审批缺结算行即确认未记录；`partial` 读到但有损坏行或末行不全，
 *   缺席只能说无法确认（已读到的模型结论、阶段、时间等照常保留，并列出无法确认的部分）；`unreadable` 整文件读不到。
 *   读不到不在登记项里缓存，下一次读取重试，恢复后按实况报告。
 * - 旧版本记录：无 `schemaVersion` 的旧行能解析的已知字段照常显示（按固定映射到新字段名），未知字段忽略并
 *   标 `legacy`；退役字段不显示、不写。
 * - 同进程内新旧运行时的存储实例按文件串行追加（design §7.4）；其他存活写者不接管他人文件，启动时只报告风险。
 *
 * 文件系统子集与时钟可注入；本模块不接触宿主。
 * @module dsh-approve-for-me/runtime/trace-store
 */
import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { SCHEMA_VERSION } from '../core/constants.js';
import { RATIONALE_MAX_CHARS } from '../core/output-contract.js';

/** 采集档闭集。 */
export const CAPTURES = Object.freeze(['off', 'summary', 'full']);

/** 全文字段：仅 `capture=full` 且实际取得时写。 */
const FULL_FIELDS = Object.freeze(['prompt', 'input', 'reasoning', 'output']);

/** 读取时按 `maxBytes` 裁剪的字符串字段（§8.5：只影响显示）。 */
const CLIPPED_FIELDS = Object.freeze(['requestReason', 'toolArgsSummary', 'rationale', 'decisionReason', 'usedSummary', 'writeError', 'missingScope', 'unverifiedFact', ...FULL_FIELDS]);

/**
 * 写入前的摘要长度上限：先按出口规则处理，再按此长度裁剪。记录里的参数摘要
 * 由完整命令文本构成，若在构成摘要时先截断，跨越截断点的敏感值只剩前缀，出口规则匹配
 * 不到，默认摘要与磁盘记录都会留下原文片段。
 */
const SUMMARY_WRITE_CHARS = 240;

/** 按字符（而非 UTF-8 字节）裁剪并加省略号，保持既有摘要的显示长度。 */
const clipChars = (text, maxChars) => (text.length <= maxChars ? text : `${Array.from(text).slice(0, maxChars).join('')}…`);

/** 按出口规则处理的正文字段（§8.1）：内存行、回读与落盘三处共用同一清单，只处理字符串。 */
export const OUTLET_FIELDS = Object.freeze(['requestReason', 'toolArgsSummary', 'rationale', 'decisionReason', 'usedSummary', 'cwd', 'missingScope', 'unverifiedFact', ...FULL_FIELDS]);

/**
 * 对象型出口字段：这些字段内部可能含读取失败原因、工具结果或停止摘要里的自由文本。
 * 顶层字符串的出口处理不覆盖它们；按字段递归处理字符串叶子，其余值保持原类型。
 * 白名单是记录 schema 的当前事实，新增对象字段时必须同步加入（测试断言覆盖）。
 */
export const OUTLET_OBJECT_FIELDS = Object.freeze([
  'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'investigation', 'stages', 'limit', 'streamExit',
  // 转人工前自动阶段的故障/超时事实（design §8.4「转人工前的事实」）：内含类别、阶段、失败码与定位事实。
  'reviewFailure',
  // 专项规则命中事实（design §8.4「专项规则命中事实」、§5.3）：规则名、形态码、参数键路径与包装层数。
  'ruleHit',
]);

/** 旧字段名 → 新字段名（§8.4；旧记录只读兼容，不回写）。 */
const LEGACY_FIELD_MAP = Object.freeze({
  decision: 'modelOutcome',
  outcome: 'finalOutcome',
  source: 'decisionSource',
  model: 'actualModel',
  auth: 'authorization',
  subject: 'toolArgsSummary',
  escalation: 'escalation',
  reason: 'rationale',
  layer: 'routeLayer',
  tokens: 'usage',
});

/** 新记录允许落盘的字段白名单（§8.4 表）。退役字段不在其中，不会再写。 */
export const RECORD_FIELDS = Object.freeze([
  'reviewId', 'kind', 'approvalId', 'sessionId', 'callId', 'toolName', 'origin', 'delegationDepth', 'preset',
  'requestedMode', 'cwd', 'cwdKnown', 'shareReads', 'requestReason', 'toolArgsSummary',
  'startedAt', 'endedAt', 'queueMs', 'assembleMs', 'reviewMs', 'toolMs', 'humanWaitMs', 'stage', 'attempts',
  'finalOutcome', 'decisionSource', 'failureCategory', 'failureStage',
  'modelOutcome', 'risk', 'authorization', 'rationale', 'missingScope', 'unverifiedFact', 'riskSource', 'authorizationSource', 'rationaleSource',
  'requestedProvider', 'requestedModel', 'actualProvider', 'actualModel', 'effort', 'routeLayer', 'fallbackReason',
  // 路由熔断回退（design §8.4、§7.4）：来源、恢复条件键与实际路由/原路由同快照；模型流相关事实随行落盘。
  'modelSource', 'fallbackRecovery',
  // 被接管子代理会话的来源标识（design §8.4、§8.5）：父会话、根会话与本行所属记录文件；
  // 根会话文件里的指针行带 `recordSessionId`，读取时据此取子会话文件里的完整行。
  'rootSessionId', 'parentSessionId', 'recordSessionId',
  'contextSources', 'contextOmissions', 'contextGaps', 'usedSummary', 'pendingInputs', 'investigation', 'stages',
  'estimatedInput', 'usage', 'finishReason', 'truncated', 'rationaleTruncated', 'providerWaitMs', 'executionTimeMs',
  // 故障定位事实：本次真实字段、当时上限（含单位）、用量、来源与缺失项；失败码用于选原因句。
  'failureCode', 'limit',
  // 转人工前自动阶段的故障/超时事实（design §8.4「转人工前的事实」）：类别、阶段、失败码与适用的定位事实，
  // 随结算行保存，不因人工等待的结局改写。
  'reviewFailure',
  // 专项规则命中事实（design §8.4「专项规则命中事实」、§5.3）：只在 decisionRuleKind='hard' 的结算行保存，
  // 取自判定器的同一组事实，不含命令正文。
  'ruleHit',
  // 结算时单独保存规则原因或人工备注，按 decisionSource 区分，不覆盖模型理由。
  'decisionReason',
  // 规则拒绝的类别（需求 §6.4.5 第 622 行）：`hard`＝H1—H3 专项规则，`guard`＝已有模型允许建议
  // 但规则核对未通过。界面据此显示「专项规则」或「规则判断」并附规则原因，不把核对标成 H1—H3。
  'decisionRuleKind',
  'capture', 'prompt', 'input', 'reasoning', 'output',
  'escalation',
  // 存储字段（design §8.4）：`persisted` 在落盘成功后为 true；失败行只在内存中带 false/writeError。
  'persisted',
  // 容量不足时按 §8.5 第 3 条缩减掉的完整字段名（§8.4「因存储容量只留下部分内容的行另带缺失类别」）；
  // 只列实际去掉的字段，不改写 `capture`，不把故障写成用户未开启全文。
  'contentDropped',
  // 残留模型流（design §8.4、§7.4）：审查端口返回时未确认退出记 `unconfirmed` 与等待时长；
  // 之后实际退出时以同一 `reviewId+kind` 追加 `exited-late` 更新行，读取以最新行为准。
  'streamExit',
  // 残留更新行带进程唯一 `residualId`，摄取端按 `(residualId, eventKind)` 去重（design §7.4、§8.4）。
  'residualId',
]);

/** 列表投影字段（§8.6）。 */
export const LIST_FIELDS = Object.freeze([
  'approvalId', 'sessionId', 'toolName', 'origin', 'escalation', 'startedAt', 'endedAt', 'queueMs', 'assembleMs', 'reviewMs', 'toolMs', 'humanWaitMs',
  'finalOutcome', 'decisionSource', 'modelOutcome', 'actualModel', 'effort', 'risk', 'riskSource', 'authorization', 'authorizationSource', 'failureCategory',
  // 规则拒绝的类别（需求 §6.4.5 第 622 行）：列表与详情都要能区分「专项规则」与「规则判断」。
  'decisionRuleKind',
  // 委派子代理行在根会话视图里的来源标记（design §8.5、§8.6）：详情与列表据此标明来源会话与指向的子会话记录。
  'recordSessionId', 'rootSessionId', 'parentSessionId',
]);

/** 活跃写入保护：最后一次写入后这段时间内的文件不清扫（「最近重新开始写入」）。 */
const ACTIVE_GRACE_MS = 5 * 60 * 1000;
/** 新文件保护：创建后这段时间内不清扫（「新记录」）。 */
const NEW_FILE_GRACE_MS = 10 * 60 * 1000;

/**
 * 归一化会话 id 为安全单段文件名；越出记录根的形态返回 `undefined`。
 * @param {unknown} sessionId
 * @returns {string|undefined}
 */
export function keyOf(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  const text = sessionId.trim();
  if (text.length === 0) return undefined;
  const prefix = 'session-';
  const key = text.startsWith(prefix) && text.length > prefix.length ? text.slice(prefix.length) : text;
  const unsafe = key === '.' || key === '..' || key.includes('/') || key.includes('\\') || key.includes(':') || /[\u0000-\u001f]/u.test(key);
  return unsafe ? undefined : key;
}

/**
 * 行主键：`<key>:<callId|->:<kind>:<approvalId>`。
 */
export function reviewIdOf(sessionKey, callId, kind, approvalId) {
  const call = typeof callId === 'string' && callId.length > 0 ? callId : '-';
  return `${sessionKey}:${call}:${kind}:${String(approvalId)}`;
}

/** 按字节上限截断文本（退到完整 UTF-8 边界）；`maxBytes<=0` 不裁剪。 */
export function clipText(text, maxBytes) {
  if (typeof text !== 'string') return text;
  if (!(maxBytes > 0)) return text;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // 预算小于省略号的 3 字节时，省略号本身会超名义界；用等长 ASCII 点保留可见的截断提示。
  if (maxBytes < 3) return '.'.repeat(maxBytes);
  if (maxBytes === 3) return '…';
  // 省略号占 3 字节：预算包含省略号，保证结果总字节不超上限。
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

/** 默认文件系统（node:fs/promises 子集）。 */
const defaultFs = { mkdir, appendFile, readFile, readdir, stat, unlink, writeFile };

// 同一宿主进程内新旧运行时可能各自持有存储实例；同一文件的追加写入仍须串行，新实例的普通写入
// 等待旧实例已认领残留写入落盘后再进入文件（design §7.4、§8.5）。队列挂在进程共享的 globalThis 键上，
// 同一进程内模块重载/重建仍共用一条队列；`fileWritersSnapshot()` 供 getState.delivery 与停用报告读取。
export const FILE_WRITE_QUEUE_KEY = Symbol.for('approve-for-me.file-write-queues');
const fileWriteQueues = () => {
  let queues = globalThis[FILE_WRITE_QUEUE_KEY];
  if (!(queues instanceof Map)) {
    queues = new Map();
    globalThis[FILE_WRITE_QUEUE_KEY] = queues;
  }
  return queues;
};
/**
 * 按绝对路径把一次文件写/删排入进程级 FIFO 队列。队首操作结束前后续同文件操作不开始；
 * 队列元数据（队首操作类型、排队数）随 `fileWritersSnapshot()` 暴露，空闲后自动清掉。
 * 操作类型在快照里归一为 `append`/`rotate`/`delete`（`audit-append`、`record-append` 等都按追加）。
 * @param {string} path
 * @param {() => Promise<any>|any} task
 * @param {'append'|'rotate'|'delete'|string} [operation]
 */
export function runWithFileWriteQueue(path, task, operation = 'append') {
  const queues = fileWriteQueues();
  let queue = queues.get(path);
  if (queue === undefined) {
    queue = { tail: Promise.resolve(), entries: [], head: null };
    queues.set(path, queue);
  }
  const item = { operation: String(operation) };
  queue.entries.push(item);
  if (queue.head === null) queue.head = item.operation;
  // 一次追加可能需要先轮转。持有同一队首直到写完，只切换诊断中的操作类型。
  const start = () => task((phase) => {
    if (queue.entries[0] === item) queue.head = item.operation = phase;
  });
  const current = queue.tail.then(start, start).finally(() => {
    const index = queue.entries.indexOf(item);
    if (index >= 0) queue.entries.splice(index, 1);
    queue.head = queue.entries.length > 0 ? queue.entries[0].operation : null;
    if (queue.entries.length === 0 && queues.get(path) === queue) queues.delete(path);
  });
  queue.tail = current.then(() => undefined, () => undefined);
  return current;
}

/**
 * 普通记录的有界暂存（design §8.5「普通记录写入、故障暂存与恢复」）：以宿主进程为单位，所有会话与新旧
 * 运行时合计最多暂存 1024 行、32 MiB，任一到限即无余量；其中 256 行、2 MiB 只留给不含正文的结算行。
 * 挂在进程共享的 globalThis 键上，模块重载或运行时更替不重置，否则新旧实例各建一份就绕开了总量。
 * 这是故障与排队的工程容量，不是配置项；行数与字节按实际待写的 UTF-8 行字节计。
 */
export const RECORD_BUFFER_KEY = Symbol.for('approve-for-me.record-buffer');
export const RECORD_BUFFER_LIMITS = Object.freeze({ rows: 1024, bytes: 32 * 1024 * 1024, reservedRows: 256, reservedBytes: 2 * 1024 * 1024, bigRowSegmentBytes: 64 * 1024, bigRowWriters: 2, bigRowWaiters: 16 });
/** 大行写者名额满时的单次有界等待；到期仍未取得名额的角色按 `busy` 暂存并进入有限退避重试（design §8.5 第 2、4 条）。 */
export const RECORD_BIG_ROW_WAIT_MS = 2000;
/** 已确认未追加／等待名额失败行的自动重试退避：按原序重试，间隔翻倍封顶，成功或转为不确定后停止（design §8.5 第 4 条）。 */
export const RECORD_RETRY_DELAY_MS = Object.freeze({ base: 100, max: 2000 });
/** 已确认丢弃的最近受影响项上限（§8.5 第 5 条）：最多 512 项、合计 256 KiB，超出只累计遗漏数。 */
export const RECORD_LOST_LIMITS = Object.freeze({ items: 512, bytes: 256 * 1024 });

/**
 * 进程级暂存登记表。`held` 是当前暂存行的预留字节（按 reviewId+ordinal 登记，便于释放）；`rows`／`bytes`
 * 是当前合计；`dropped` 是因容量不足分别未能留下的详情、阶段行与最终行计数；`uncertain` 是写入结果
 * 不确定的当前行数；`lost` 是最近受影响项的有界清单（会话、审批、行种类与缺失类别，不含正文）。
 * @returns {{rows: number, bytes: number, held: Map<string, number>, dropped: {detail: number, stage: number, base: number}, uncertain: number, lost: {items: object[], bytes: number, overflowed: number}, bigWriters: number, bigWaiters: Set<object>}}
 */
export function recordBuffer() {
  let buffer = globalThis[RECORD_BUFFER_KEY];
  if (buffer === null || typeof buffer !== 'object') {
    buffer = { rows: 0, bytes: 0, held: new Map(), dropped: { detail: 0, stage: 0, base: 0 }, uncertain: 0, lost: { items: [], bytes: 0, overflowed: 0 }, bigWriters: 0, bigWaiters: new Set(), nextOwnerId: 0 };
    globalThis[RECORD_BUFFER_KEY] = buffer;
  }
  if (!(buffer.bigWaiters instanceof Set)) buffer.bigWaiters = new Set();
  return buffer;
}

/** 测试用：模拟宿主进程重启，清空进程级暂存登记表（生产不发此调用）。 */
export function resetRecordBuffer() {
  delete globalThis[RECORD_BUFFER_KEY];
}

/** 存储句柄被回收时释放其 owner 前缀下的预留；登记表已被重置时按新登记表处理（没有该前缀即无事）。 */
const RECORD_BUFFER_FINALIZERS = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry((id) => {
    const buffer = globalThis[RECORD_BUFFER_KEY];
    if (buffer === null || typeof buffer !== 'object') return;
    for (const key of [...buffer.held.keys()]) {
      if (!key.startsWith(`${id}\u0000`)) continue;
      const held = buffer.held.get(key);
      buffer.held.delete(key);
      buffer.rows -= 1;
      buffer.bytes -= held.bytes;
      if (held.uncertain === true) buffer.uncertain = Math.max(0, buffer.uncertain - 1);
    }
  })
  : undefined;

/**
 * `getState.delivery.records` 与停用报告共用的普通记录暂存读数（§8.5 第 5 条）：只传有限摘要，不复制正文。
 * `lost` 只列最近受影响项，超出上限的以 `lostOverflowed` 累计；`dropped` 是随进程保留的累计丢失计数，
 * 与当前待写为零无关。`limits` 是报告用的上界，缺省为生产值；测试缩小上界时传入同一份。
 */
export function recordBufferSnapshot(limits = RECORD_BUFFER_LIMITS) {
  const buffer = recordBuffer();
  return {
    rows: buffer.rows,
    bytes: buffer.bytes,
    maxRows: limits.rows,
    maxBytes: limits.bytes,
    reservedRows: limits.reservedRows,
    reservedBytes: limits.reservedBytes,
    uncertain: buffer.uncertain,
    pendingWriters: buffer.bigWriters,
    dropped: { ...buffer.dropped },
    lost: buffer.lost.items.map((item) => ({ ...item })),
    lostOverflowed: buffer.lost.overflowed,
  };
}

/**
 * 追加写入的结果分类（design §8.5「残留交付出口的写入与失败」与「正常路径写全」）：
 * - `written`：确认完整追加；
 * - `not-appended`：确认没有接受任何字节（打开失败一类错误码，或写入结果明示 `bytesWritten === 0`），
 *   可在后续写入前重试；
 * - `uncertain`：已接受部分或全部字节但结果报错、无法取得结果，不重试，避免出现第二条完整行；
 * - `torn`：分段写出中途失败，末行未写完整，按末行分隔规则处理，不重发、不拼接。
 * `appendFile` 通常只给出错误码，拿不到 `bytesWritten`；只有打开阶段的错误码能确认一个字节都没写入，
 * 其余（空间不足、I/O 错误、超时）都按不确定处理，宁可少写也不冒充确定丢失或确定未写。
 */
const OPEN_FAILURE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EBUSY', 'EROFS', 'ENAMETOOLONG']);
export function classifyAppendError(error) {
  const code = typeof error?.code === 'string' ? error.code.toUpperCase() : '';
  const confirmedEmpty = error?.bytesWritten === 0;
  return { state: confirmedEmpty || OPEN_FAILURE_CODES.has(code) ? 'not-appended' : 'uncertain', error: String(error?.message ?? error) };
}

/** 队首操作类型归一：`rotate`/`delete` 及其 `*-rotate`/`*-delete` 变体保留，其余一律按追加。 */
function headOperationOf(operation) {
  const text = typeof operation === 'string' ? operation.trim().toLowerCase() : '';
  if (text === 'rotate' || text.endsWith('-rotate')) return 'rotate';
  if (text === 'delete' || text.endsWith('-delete')) return 'delete';
  return 'append';
}

/**
 * 文件写队列未空闲项（design §8.5、§8.2）：路径、队首操作类型（`append`/`rotate`/`delete`）、排队数（不含队首）。
 * @returns {{path: string, headOperation: 'append' | 'rotate' | 'delete', queued: number}[]}
 */
export function fileWritersSnapshot() {
  const writers = [];
  for (const [path, queue] of fileWriteQueues()) {
    if (queue.entries.length === 0) continue;
    writers.push({
      path,
      headOperation: headOperationOf(queue.head ?? queue.entries[0].operation),
      queued: Math.max(0, queue.entries.length - 1),
    });
  }
  writers.sort((left, right) => left.path.localeCompare(right.path));
  return writers;
}

/** 进程级残留登记表在 globalThis 上的固定键（design §7.4）；与 bridge 读的是同一个对象。 */
export const RESIDUAL_REGISTRY_KEY = Symbol.for('approve-for-me.stream-residual-registry');
const TERMINAL_DELIVERY_STATES = new Set(['done', 'failed', 'uncertain']);

/**
 * 读登记表里仍未结项的会话（design §8.5「清扫程序」）：未到终态的残留交付事件（某条残留的更新行还在
 * `pending`/`writing`）与停用转存、任务未返回的保留位——这些会话之后还可能写初始 `streamExit` 或 `exited-late`
 * 更新行，列为候选会让删除先于那次写入。登记表由运行时提供：事件与逐笔保留位按 `sessionId` 可查，保留位另有
 * `sessionReserved` 映射；这里兼容快照函数与直接属性两种形态。读不到或形态不识别时返回空集并标 `read=false`，
 * 清扫只按现有保护规则处理，不猜测登记表内容。
 * @returns {{sessions: Set<string>, read: boolean}}
 */
function registryHeldSessions() {
  const empty = { sessions: new Set(), read: false };
  const registry = globalThis[RESIDUAL_REGISTRY_KEY];
  if (registry === null || typeof registry !== 'object') return empty;
  let snapshot = registry;
  if (typeof registry.snapshot === 'function') {
    try {
      snapshot = registry.snapshot();
    } catch {
      return empty;
    }
  }
  if (snapshot === null || typeof snapshot !== 'object') return empty;
  const sessions = new Set();
  const sessionIdOf = (entry) => {
    const id = entry?.sessionId ?? entry?.session ?? entry?.recordKey;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  };
  const add = (entry) => {
    const id = sessionIdOf(entry);
    if (id !== undefined) sessions.add(id);
  };
  const collect = (value, visit) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, undefined);
      return;
    }
    if (value instanceof Map) {
      for (const [key, entry] of value.entries()) visit(entry, key);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) visit(entry, key);
    }
  };
  const outletState = (entry, outlet) => entry[`${outlet}State`] ?? entry.outlets?.[outlet]?.state
    ?? (typeof entry.outlets?.[outlet] === 'string' ? entry.outlets[outlet] : undefined);
  collect(snapshot.events ?? snapshot.residualEvents, (entry) => {
    if (entry === null || typeof entry !== 'object') return;
    if (TERMINAL_DELIVERY_STATES.has(entry.state)) return;
    if ((entry.recordDone === true && entry.auditDone === true)) return;
    if (TERMINAL_DELIVERY_STATES.has(outletState(entry, 'record')) && TERMINAL_DELIVERY_STATES.has(outletState(entry, 'audit'))) return;
    add(entry);
  });
  collect(snapshot.reservedSlots, (entry) => {
    if (entry === null || typeof entry !== 'object') return;
    if (Array.isArray(entry.reservations)) {
      for (const item of entry.reservations) add(item);
      return;
    }
    add(entry);
  });
  collect(snapshot.sessionReserved, (entry, key) => {
    const count = Number.isFinite(entry) ? entry : entry?.count ?? 1;
    if (count > 0 && typeof key === 'string' && key.length > 0) sessions.add(key);
  });
  collect(snapshot.pendingReviews, add);
  return { sessions, read: true };
}

/** 会话键在登记表里是否仍有未结项（会话 id 带 `session-` 前缀的形态一并核对）。 */
const registryHolds = (held, key) => held.sessions.has(key) || held.sessions.has(`session-${key}`);

/**
 * 建立记录存储。
 * @param {object} [options]
 * @param {string} [options.dir]
 * @param {object} [options.fs]
 * @param {'off'|'summary'|'full'} [options.capture]
 * @param {number} [options.maxRecords]
 * @param {number} [options.maxBytes]
 * @param {number} [options.diskKeepSessions]
 * @param {number} [options.diskMaxBytes]
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [options.redact]
 * @param {() => number} [options.now]
 * @param {(sessionId: string) => boolean} [options.isSessionLive]
 * @param {(event: object) => void} [options.onDegrade]
 * @param {(pid: number) => boolean} [options.isPidAlive]
 * @param {number} [options.maxResidentSessions] - 同时驻留内存的会话登记上限（默认 32）；只淘汰无在途写入、无未持久化行的登记。
 * @param {number} [options.idleEvictMs] - 登记项无触碰超过该时长即回收（默认 10 分钟）。
 * @param {number} [options.activeGraceMs] - 清扫的活跃写入保护期（默认 5 分钟）。
 * @param {number} [options.newFileGraceMs] - 清扫的新文件保护期（默认 10 分钟）。
 * @param {number} [options.sweepDelayMs] - 写入后延迟清扫的合并窗口（默认 2 秒）。
 * @param {Function} [options.setTimeout] - 计时器注入（测试用可控时钟）。
 * @param {Function} [options.clearTimeout]
 * @param {() => void} [options.beforeSweep] - 每轮清扫开始前调用（装配方借此按当前设置刷新保留参数，design §9.2「清扫时生效」）；
 *   抛错只影响本轮采用的参数新旧，不阻断清扫，也不会因此再安排清扫。
 * @param {object} [options.bufferLimits] - 测试用：按比例缩小普通记录暂存的行数／字节上界与结算行保留量（design §8.5）；生产不传。
 * @returns {object} 存储句柄。
 */
export function createTraceStore({
  dir,
  fs = defaultFs,
  capture = 'summary',
  maxRecords = 200,
  maxBytes = 8192,
  diskKeepSessions = 0,
  diskMaxBytes = 0,
  redact,
  now = Date.now,
  isSessionLive,
  onDegrade,
  isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
  maxResidentSessions = 32,
  idleEvictMs = 10 * 60 * 1000,
  activeGraceMs = ACTIVE_GRACE_MS,
  newFileGraceMs = NEW_FILE_GRACE_MS,
  sweepDelayMs = 2000,
  setTimeout: scheduleTimer = globalThis.setTimeout,
  clearTimeout: cancelTimer = globalThis.clearTimeout,
  beforeSweep,
  bufferLimits,
} = {}) {
  let captureTier = CAPTURES.includes(capture) ? capture : 'summary';
  let windowSize = Number.isSafeInteger(maxRecords) && maxRecords >= 0 ? maxRecords : 200;
  let detailMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : 8192;
  let keepSessions = Number.isSafeInteger(diskKeepSessions) && diskKeepSessions >= 0 ? diskKeepSessions : 0;
  let maxDiskBytes = Number.isSafeInteger(diskMaxBytes) && diskMaxBytes >= 0 ? diskMaxBytes : 0;
  const residentLimit = Number.isSafeInteger(maxResidentSessions) && maxResidentSessions > 0 ? maxResidentSessions : 32;
  const idleLimit = Number.isSafeInteger(idleEvictMs) && idleEvictMs >= 0 ? idleEvictMs : 10 * 60 * 1000;
  const graceActive = Number.isSafeInteger(activeGraceMs) && activeGraceMs >= 0 ? activeGraceMs : ACTIVE_GRACE_MS;
  const graceNewFile = Number.isSafeInteger(newFileGraceMs) && newFileGraceMs >= 0 ? newFileGraceMs : NEW_FILE_GRACE_MS;
  const sweepDelay = Number.isSafeInteger(sweepDelayMs) && sweepDelayMs >= 0 ? sweepDelayMs : 2000;
  /**
   * 会话登记项。`rows`／`seen` 只覆盖最近 `windowSize` 个审批（加上全部未持久化行），不再整文件驻留；
   * `pending` 是尚未落定的写链段数，`lastTouchAt` 供空闲回收判断。`degraded`／`damagedLines`／`tornAtRead` 是最近一次
   * 读取观察到的完整度事实，与供追加补分隔用的 `torn` 分开。
   * @type {Map<string, {rows: object[], seen: Set<string>, unpersisted: Set<string>, degraded: string|undefined, damagedLines: number, tornAtRead: boolean, loaded: boolean, loading: Promise|null, chain: Promise<void>, lastWriteAt: number, writing: boolean, torn: boolean, pending: number, lastTouchAt: number, releaseRequested: boolean}>}
   */
  const sessions = new Map();
  const counters = { written: 0, writeFailed: 0, duplicate: 0, corruptLines: 0, swept: 0, sweepErrors: 0, evicted: 0, updated: 0 };
  /** 残留更新行的摄取去重键：`(residualId, eventKind)`；eventKind 取显式字段或 `streamExit.status`。 */
  const residualKeyOf = (row) => {
    const residualId = row?.residualId;
    if (typeof residualId !== 'string' || residualId.length === 0) return undefined;
    const explicit = typeof row?.eventKind === 'string' && row.eventKind.length > 0 ? row.eventKind : undefined;
    const status = typeof row?.streamExit?.status === 'string' && row.streamExit.status.length > 0 ? row.streamExit.status : undefined;
    const eventKind = explicit ?? status;
    return eventKind === undefined ? undefined : `${residualId}\u0000${eventKind}`;
  };
  /**
   * 残留更新行：带 `residualId` 的模型流更新行（初始 `unconfirmed` 与迟到 `exited-late` 各带同一
   * `residualId`），以及缺少标识的旧版 `streamExit` 行。这些行只由登记表唯一交付队列确认与重试，
   * 普通写入路径不得重放其结果未落定的行。
   */
  const isResidualUpdateRow = (row) => residualKeyOf(row) !== undefined || row?.streamExit !== undefined;
  const rememberResidualKey = (entry, key) => {
    if (typeof key !== 'string') return;
    if (entry.residualEvents.has(key)) return;
    entry.residualEvents.add(key);
    entry.residualOrder.push(key);
    if (entry.residualOrder.length > 2048) {
      const oldest = entry.residualOrder.shift();
      entry.residualEvents.delete(oldest);
    }
  };
  let lastSweepReport;
  let sweepingStopped = false;
  let initialized = null;
  let multiWriter = false;
  const writerFile = () => `${dir}/.writer.json`;

  const degrade = (event) => {
    try {
      onDegrade?.(event);
    } catch {
      // 降级回调失败不影响存储。
    }
  };

  // ── 普通记录的有界暂存（design §8.5「普通记录写入、故障暂存与恢复」）────────────────
  // 容量以宿主进程为单位在 recordBuffer() 里合计；本实例只负责为自己的行预留与释放，并在入队前
  // 先腾出容量。行在登记时预留一份估计字节，写出时按实际序列化字节调整；写出成功、被缩减或被淘汰时释放。
  // 预留按本实例的 owner 前缀登记：实例句柄被回收后由 FinalizationRegistry 释放它仍占着的预留，避免旧实例
  // 被丢弃后虚拟占用永远计入进程总量；测试可用 resetRecordBuffer() 确定性地清空。
  const buffer = recordBuffer();
  // 上限是工程容量而不是配置；`bufferLimits` 仅供测试按比例缩小后核对到限行为，生产不传。
  const limits = { ...RECORD_BUFFER_LIMITS, ...(bufferLimits ?? {}) };
  const ownerId = `store-${(buffer.nextOwnerId = (buffer.nextOwnerId ?? 0) + 1)}`;
  const rowKeyOf = (row) => `${ownerId}\u0000${row.reviewId}\u0000${String(row.ordinal)}`;
  /** 行的 UTF-8 字节估计：以当前内存行序列化计，落盘行形成后再按实际值调整。 */
  const rowBytesOf = (row) => {
    try {
      return Buffer.byteLength(JSON.stringify(row), 'utf8');
    } catch {
      return undefined;
    }
  };
  /**
   * 完整投影行的字节估计：整体不可序列化时（循环引用等，出口处理时会删掉该字段）按可序列化的
   * 顶层字段分别计后相加，保证仍留出与实际写出同一量级的容量；所有字段都不可序列化时按 0 计，写出前再按实际值调整。
   */
  const estimateRowBytes = (row) => {
    const whole = rowBytesOf(row);
    if (whole !== undefined) return whole;
    let total = 2;
    for (const [key, value] of Object.entries(row)) {
      const size = rowBytesOf({ [key]: value });
      if (size !== undefined) total += size;
    }
    return total;
  };
  const reserveBytes = (row, bytes) => {
    const key = rowKeyOf(row);
    const prior = buffer.held.get(key);
    const next = { bytes, uncertain: row.writeState === 'uncertain' || prior?.uncertain === true };
    buffer.held.set(key, next);
    if (prior === undefined) buffer.rows += 1;
    else buffer.bytes -= prior.bytes;
    buffer.bytes += bytes;
  };
  const releaseBytes = (row) => {
    const key = rowKeyOf(row);
    const prior = buffer.held.get(key);
    if (prior === undefined) return;
    buffer.held.delete(key);
    buffer.rows -= 1;
    buffer.bytes -= prior.bytes;
    if (prior.uncertain === true) buffer.uncertain = Math.max(0, buffer.uncertain - 1);
  };
  const heldBytesOf = (row) => buffer.held.get(rowKeyOf(row))?.bytes ?? 0;
  /** 把一条已登记的行标为结果不确定（§8.5 第 4 条）：计数随预留条目走，释放时一并撤回，不重复累加。 */
  const markUncertain = (row) => {
    row.writeState = 'uncertain';
    const held = buffer.held.get(rowKeyOf(row));
    if (held !== undefined && held.uncertain !== true) {
      held.uncertain = true;
      buffer.uncertain += 1;
    }
  };
  /** 不含正文的结算行可进保留容量（§8.5 第 3 条）：这里只按行种类判，正文已在缩减时去掉。 */
  const isBasicSettle = (row) => row.kind === 'settle';
  /**
   * 把某行的预留改为 `finalBytes` 后，其余暂存内容加上本行是否仍在总量内（本行若尚未登记则 `heldBytesOf` 为 0，
   * 行数与字节都按登记后的形态计）。
   */
  const fitsTotal = (row, finalBytes) => buffer.rows - (heldBytesOf(row) > 0 ? 1 : 0) + 1 <= limits.rows && buffer.bytes - heldBytesOf(row) + finalBytes <= limits.bytes;
  /** 非保留容量是否已被其他行占满（本行按当前预留计入）：此时只有不含正文的结算行还能进入。 */
  const unreservedFull = (row) => buffer.rows - (heldBytesOf(row) > 0 ? 1 : 0) >= limits.rows - limits.reservedRows || buffer.bytes - heldBytesOf(row) >= limits.bytes - limits.reservedBytes;
  /** 总量是否已被其他行占满（本行按当前预留计入）：此时任何新行都不能再进入，除非先淘汰。 */
  const totalFull = (row) => buffer.rows - (heldBytesOf(row) > 0 ? 1 : 0) >= limits.rows || buffer.bytes - heldBytesOf(row) >= limits.bytes;
  /**
   * 记一次确认未能保留的内容（§8.5 第 5 条）：`detail`（缩减掉的全文附加或阶段详情）、`stage`（淘汰的未写阶段行）、
   * `base`（淘汰的未写基础行）分别计数，最近受影响项按会话与审批定位，不含正文；清单有界，超出只累计遗漏数。
   */
  const recordLost = (kind, row, missing) => {
    buffer.dropped[kind] += 1;
    const item = { sessionId: row.sessionId, reviewId: row.reviewId, approvalId: row.approvalId, kind: row.kind, missing, bytes: heldBytesOf(row) };
    buffer.lost.items.push(item);
    buffer.lost.bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
    while (buffer.lost.items.length > RECORD_LOST_LIMITS.items || buffer.lost.bytes > RECORD_LOST_LIMITS.bytes) {
      const removed = buffer.lost.items.shift();
      buffer.lost.bytes -= Buffer.byteLength(JSON.stringify(removed), 'utf8');
      buffer.lost.overflowed += 1;
    }
  };
  const removeRow = (session, row) => {
    const index = session.rows.indexOf(row);
    if (index >= 0) session.rows.splice(index, 1);
    session.seen.delete(row.reviewId);
    const residualKey = residualKeyOf(row);
    if (residualKey !== undefined && session.residualPending.get(residualKey) === row) session.residualPending.delete(residualKey);
    releaseBytes(row);
    refreshUnpersisted(session);
  };
  /**
   * 缩减一行以腾出容量（§8.5 第 3 条）：先去掉未交给写者的全文附加内容，再去掉可省略的阶段详情与调查摘要，
   * 优先保留同笔申请的标识、工具、时间、模型结论与最终结果及各自来源，放得下时保留原有理由。缩减以完整字段为单位，
   * 留下当时采集档，去掉的字段名记入 `contentDropped`（§8.4「缺失类别」），不把故障写成用户未开启全文。
   * 只改传入的完整投影行并返回去掉的字段；字节预留由调用方按缩减后的行重新登记。
   */
  const FULL_EXTRAS = ['prompt', 'input', 'reasoning', 'output'];
  const STAGE_DETAILS = ['stages', 'investigation', 'contextSources', 'contextOmissions', 'contextGaps', 'usedSummary', 'estimatedInput', 'usage', 'finishReason', 'providerWaitMs', 'executionTimeMs'];
  const shrinkRow = (row) => {
    const missing = [];
    for (const field of FULL_EXTRAS) {
      if (row[field] !== undefined) { delete row[field]; missing.push(field); }
    }
    for (const field of STAGE_DETAILS) {
      if (row[field] !== undefined) { delete row[field]; missing.push(field); }
    }
    if (missing.length > 0) row.contentDropped = [...(Array.isArray(row.contentDropped) ? row.contentDropped : []), ...missing];
    return missing;
  };
  /** 落盘行去掉排队期间被缩减的字段：内存行与落盘行只带缩减后的内容，`contentDropped` 本身保留。 */
  const dropFields = (row, fields) => {
    const out = { ...row };
    for (const field of fields) delete out[field];
    return out;
  };
  /**
   * 本实例里可淘汰的未写行（§8.5 第 3 条）：结果不确定的行保留可读副本、正在写出的队首行不能抢占，
   * 其余尚未写出的行按最早优先淘汰。队首行按该会话最早一条未持久化行识别（写入按入队顺序串行）。
   */
  const evictableRowsOf = (entry) => {
    let head = null;
    for (const row of entry.rows) {
      if (row.persisted === false) { head = row; break; }
    }
    return entry.rows.filter((row) => row.persisted === false && row !== head && row.writeState !== 'uncertain');
  };
  /**
   * 容量准入（§8.5 第 1、3 条）。入队前调用；`row` 是完整投影行，`memoryRow` 是它在内存里的未持久化副本，字节已按完整行预留。
   * 有余量直接放行；非保留容量已满时先缩减本行可去掉的内容，放得下即放行；仍放不下时结算行可用保留容量；
   * 其他行先淘汰本实例最早的未写阶段行、再淘汰最早的未写基础行，淘汰后放得下才放行，否则本行不能暂存。
   * 返回 `true` 表示已受理，否则返回不能暂存的原因。
   */
  const admitRow = (session, memoryRow, row) => {
    const shrinkAndFit = () => {
      const missing = shrinkRow(row);
      if (missing.length === 0) return false;
      memoryRow.contentDropped = row.contentDropped;
      reserveBytes(memoryRow, estimateRowBytes(row) + 1);
      recordLost('detail', memoryRow, missing);
      return true;
    };
    if (!unreservedFull(memoryRow) && fitsTotal(memoryRow, heldBytesOf(memoryRow))) return true;
    if (shrinkAndFit() && !unreservedFull(memoryRow) && fitsTotal(memoryRow, heldBytesOf(memoryRow))) return true;
    // 不含正文的结算行：总量未满即可进保留容量。
    if (isBasicSettle(row) && fitsTotal(memoryRow, heldBytesOf(memoryRow))) return true;
    if (evictForCapacity(memoryRow)) return true;
    if (isBasicSettle(row) && fitsTotal(memoryRow, heldBytesOf(memoryRow))) return true;
    return 'record-buffer-full';
  };
  /**
   * 为本行淘汰本实例最早的未写阶段行（`review` 等非结算行），不够再淘汰最早的未写基础行。
   * 淘汰以本行缩减后的字节为目标：本行是结算基础行时只要总量放得下即可，否则还要回到非保留容量内。
   * 返回本行淘汰后是否放得下。
   */
  const evictForCapacity = (memoryRow) => {
    const needed = heldBytesOf(memoryRow);
    const target = () => (!unreservedFull(memoryRow) || isBasicSettle(memoryRow)) && fitsTotal(memoryRow, needed);
    const tryEvict = (stageOnly) => {
      const candidates = [];
      for (const [key, entry] of sessions) {
        for (const row of evictableRowsOf(entry)) candidates.push({ key, entry, row, isStage: row.kind !== 'settle' });
      }
      candidates.sort((left, right) => left.row.ordinal - right.row.ordinal);
      for (const { key, entry, row, isStage } of candidates) {
        if (target()) return true;
        if (stageOnly && !isStage) continue;
        removeRow(entry, row);
        recordLost(isStage ? 'stage' : 'base', row, ['row']);
        degrade({ degraded: 'record-dropped', sessionId: key, reviewId: row.reviewId, reason: isStage ? 'stage-row-evicted' : 'base-row-evicted' });
      }
      return target();
    };
    if (tryEvict(true)) return true;
    return tryEvict(false);
  };

  const sessionOf = (key, create = true) => {
    let entry = sessions.get(key);
    if (entry === undefined && create) {
      entry = { rows: [], seen: new Set(), unpersisted: new Set(), persistedThrough: new Map(), ordinal: 0, degraded: undefined, damagedLines: 0, tornAtRead: false, loaded: false, loading: null, chain: Promise.resolve(), lastWriteAt: 0, writing: false, torn: false, pending: 0, lastTouchAt: now(), trimmed: false, windowSize: 0, deleting: false, deleted: null, resolveDeleted: null, fileGeneration: 0, releaseRequested: false, retryTimer: null, retryDelay: RECORD_RETRY_DELAY_MS.base, residualEvents: new Set(), residualOrder: [], residualPending: new Map() };
      sessions.set(key, entry);
    }
    if (entry !== undefined) entry.lastTouchAt = now();
    return entry;
  };

  /** 解析一行；返回 `{row}` 或 `{corrupt: true}`。 */
  const parseLine = (text) => {
    if (text.trim().length === 0) return { empty: true };
    try {
      const row = JSON.parse(text);
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return { corrupt: true };
      return { row };
    } catch {
      return { corrupt: true };
    }
  };

  /** 旧行映射：无 `schemaVersion` 的行按固定表映射已知字段；其余字段原样保留供详情忽略。 */
  const normalizeRow = (row) => {
    if (row.schemaVersion !== undefined) return row;
    const out = { ...row, legacy: true };
    for (const [oldName, newName] of Object.entries(LEGACY_FIELD_MAP)) {
      if (row[oldName] !== undefined && row[newName] === undefined) out[newName] = row[oldName];
    }
    if (typeof row.approvalId !== 'string' || row.approvalId.length === 0) out.approvalId = typeof row.reviewId === 'string' ? row.reviewId : out.approvalId;
    return out;
  };

  /** 行所属审批 id（与 `pairsOf` 同口径）。 */
  const approvalIdOf = (row) => (typeof row.approvalId === 'string' && row.approvalId.length > 0 ? row.approvalId : row.reviewId);

  /**
   * 把内存行收敛到窗口：从最新往回数 `windowSize` 个审批，窗口外且已持久化的行连同其去重键一并释放。
   * 未持久化的行无论落在哪都保留（不得因回收丢新记录或伪称已保存）。窗口按审批配对计数，与列表口径一致。
   */
  const trimWindow = (entry) => {
    entry.windowSize = windowSize;
    const keep = new Set();
    for (let index = entry.rows.length - 1; index >= 0 && keep.size < windowSize; index -= 1) {
      keep.add(approvalIdOf(entry.rows[index]));
    }
    if (keep.size < windowSize) return;
    const kept = [];
    for (const row of entry.rows) {
      if (keep.has(approvalIdOf(row)) || row.persisted === false) kept.push(row);
      else entry.seen.delete(row.reviewId);
    }
    if (kept.length !== entry.rows.length) {
      entry.rows = kept;
      entry.trimmed = true;
    }
  };

  /**
   * 读取类上限（design §9.2：`maxRecords`／`maxBytes` 读取时生效）。缩小立即释放；放大不能凭空补行，登记项保留原窗口
   * 标记，由下次读取按新窗口重放。`reconfigure` 与 `setReadLimits` 共用，本身不安排清扫。
   * @param {{maxRecords?: number, maxBytes?: number}} next
   */
  const applyReadLimits = (next = {}) => {
    if (Number.isSafeInteger(next.maxRecords) && next.maxRecords >= 0) {
      if (next.maxRecords < windowSize) {
        windowSize = next.maxRecords;
        for (const entry of sessions.values()) trimWindow(entry);
      } else {
        windowSize = next.maxRecords;
      }
    }
    if (Number.isSafeInteger(next.maxBytes) && next.maxBytes >= 0) detailMaxBytes = next.maxBytes;
  };

  /**
   * 磁盘保留参数（design §9.2：`diskKeepSessions`／`diskMaxBytes` 清扫时生效）。只改参数，不安排清扫——
   * `reconfigure` 在设置保存后另行安排，`beforeSweep` 在每轮清扫前调用它刷新。
   * @param {{diskKeepSessions?: number, diskMaxBytes?: number}} next
   */
  const applyRetention = (next = {}) => {
    if (Number.isSafeInteger(next.diskKeepSessions) && next.diskKeepSessions >= 0) keepSessions = next.diskKeepSessions;
    if (Number.isSafeInteger(next.diskMaxBytes) && next.diskMaxBytes >= 0) maxDiskBytes = next.diskMaxBytes;
  };

  /** 磁盘文件已被清扫：丢掉对它的缓存行（下次读取按磁盘实况重放），只留未持久化的内存行。 */
  const dropPersistedRows = (entry) => {
    entry.rows = entry.rows.filter((row) => row.persisted === false);
    const kept = new Set(entry.rows.map((row) => row.reviewId));
    entry.seen = new Set([...entry.seen].filter((rid) => kept.has(rid)));
    const keptResiduals = new Set();
    for (const row of entry.rows) {
      const residualKey = residualKeyOf(row);
      if (residualKey !== undefined) keptResiduals.add(residualKey);
    }
    entry.residualEvents = keptResiduals;
    entry.residualOrder = [...keptResiduals];
    for (const key of [...entry.residualPending.keys()]) {
      if (!keptResiduals.has(key)) entry.residualPending.delete(key);
    }
    entry.loaded = false;
    entry.loading = null;
  };

  /**
   * 删除锁：清扫删某会话文件期间，该会话的新写入在 `appendRow` 里等删除结束再追加，
   * 新记录进入新文件而不随旧文件一起被删；锁后才到达的写入按「删除后重新开始」处理。
   */
  const beginDelete = (entry) => {
    entry.deleting = true;
    entry.deleted = new Promise((resolve) => {
      entry.resolveDeleted = resolve;
    });
  };
  const endDelete = (entry) => {
    entry.deleting = false;
    entry.resolveDeleted?.();
    entry.resolveDeleted = null;
    entry.deleted = null;
  };

  /** 清掉最近一次读取的完整度事实：每次真正读到文件（或确认文件不存在）时按本次观察重算。 */
  const clearReadFacts = (entry) => {
    entry.degraded = undefined;
    entry.damagedLines = 0;
    entry.tornAtRead = false;
  };

  /**
   * 从磁盘重放某会话文件到内存窗口：整文件只在本次读取期间经过，解析后只保留窗口内的行；回读同样按
   * 消费时点的出口规则处理，不改写磁盘。本进程已登记的行以内存为准，不重复登记。
   *
   * 读失败不缓存（重读可恢复）：除「文件不存在」外，读不到的登记项不标 `loaded`，下一次读取重试；
   * 失败标记只在某次读取真正成功后清除，期间列表与详情都按 `unreadable` 报告。
   */
  const loadSession = (key) => {
    const entry = sessionOf(key);
    if (entry.loaded) return Promise.resolve(entry);
    if (entry.loading !== null) return entry.loading;
    const path = `${dir}/${key}.jsonl`;
    const generation = entry.fileGeneration;
    const loading = (async () => {
      let text;
      try {
        text = await fs.readFile(path, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          // 文件不存在是合法的「没有记录」：按空会话驻留，上次读取的失败标记不再沿用。
          clearReadFacts(entry);
          entry.loaded = true;
          return entry;
        }
        entry.degraded = 'read-failed';
        degrade({ degraded: 'read-failed', sessionId: key, reason: String(error?.message ?? error) });
        return entry;
      }
      // 读到了：损坏事实按本次读取重算，不沿用上次的失败或损坏标记。
      clearReadFacts(entry);
      if (text.length > 0 && !text.endsWith('\n')) {
        entry.torn = true;
        entry.tornAtRead = true;
      }
      const lines = text.split('\n');
      const diskRows = [];
      for (let index = 0; index < lines.length; index += 1) {
        const parsed = parseLine(lines[index]);
        if (parsed.empty) continue;
        if (parsed.corrupt) {
          entry.degraded = 'corrupt-lines';
          entry.damagedLines += 1;
          counters.corruptLines += 1;
          degrade({ degraded: 'corrupt-lines', sessionId: key, reason: `line ${index + 1}` });
          continue;
        }
        const row = normalizeRow(parsed.row);
        const residualKey = residualKeyOf(row);
        if (residualKey !== undefined && entry.residualEvents.has(residualKey)) {
          // 同一残留事件的重复更新行（新旧写者重叠或重试）在摄取端只保留一行（design §7.4、§8.4）。
          counters.duplicate += 1;
          continue;
        }
        const rid = typeof row.reviewId === 'string' ? row.reviewId : reviewIdOf(key, row.callId, row.kind ?? 'legacy', row.approvalId);
        if (entry.seen.has(rid)) {
          // 同一 `reviewId+kind` 的更新行（`exited-late`）以最新行为准：替换本次已读到的同键行；
          // 内存里先登记的行仍优先于磁盘行（它是同进程更新的已处理版本）。
          const index = diskRows.findIndex((candidate) => {
            const candidateRid = typeof candidate.reviewId === 'string'
              ? candidate.reviewId
              : reviewIdOf(key, candidate.callId, candidate.kind ?? 'legacy', candidate.approvalId);
            return candidateRid === rid;
          });
          if (index >= 0) diskRows[index] = row;
          continue;
        }
        entry.seen.add(rid);
        rememberResidualKey(entry, residualKey);
        diskRows.push(row);
      }
      text = undefined;
      lines.length = 0;
      const redacted = await Promise.all(diskRows.map((row) => redactEntry(row)));
      // 读取期间文件被清扫删掉：刚读到的磁盘行已不存在，丢弃并让下次读取按实况重放。
      if (entry.fileGeneration !== generation) {
        for (const row of redacted) entry.seen.delete(row.reviewId);
        return entry;
      }
      // 磁盘行早于加载期间新登记的内存行：放在前面，窗口按时间取尾。
      entry.rows = [...redacted, ...entry.rows];
      entry.loaded = true;
      trimWindow(entry);
      if (entry.tornAtRead) {
        entry.degraded = entry.degraded ?? 'torn-line';
        degrade({ degraded: 'torn-line', sessionId: key });
      }
      return entry;
    })();
    entry.loading = loading;
    loading.then(() => {
      entry.loading = null;
    }, () => {
      entry.loading = null;
    });
    return loading;
  };

  /**
   * 空闲会话回收：没有在途写入、没有未持久化行的登记项只是磁盘的缓存，可随时丢弃并在下次
   * 读取时重放。登记项数超过 `residentLimit` 时按最久未触碰淘汰；超过 `idleEvictMs` 未触碰的也淘汰。
   * 写链落定时（`settled`）再看会话是否已不存活：装配方给出 `isSessionLive` 且会话已结束即回收
   * （「会话结束后的回收」）；读取路径不按存活判断，避免刚为回看重放的登记项被同一次读取丢掉。
   */
  const evictable = (entry) => entry.pending === 0 && entry.writing !== true && entry.deleting !== true && entry.unpersisted.size === 0;
  /**
   * 会话结束释放的条件（design §8.5）：写入静止、写链排空、没有未持久化行，也未处于清扫删除锁中。
   * 满足时内存视图只是磁盘缓存，可以立即丢弃并在下次读取时重放。
   */
  const releasableNow = (entry) => evictable(entry);
  const evict = (key) => {
    const entry = sessions.get(key);
    if (entry !== undefined && entry.retryTimer !== null && entry.retryTimer !== undefined) {
      cancelTimer(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (sessions.delete(key)) counters.evicted += 1;
  };
  const collectIdle = ({ settled = false } = {}) => {
    const at = now();
    for (const [key, entry] of sessions) {
      if (!evictable(entry)) continue;
      // 会话结束登记待释放：写链排空后无条件释放，不依赖 isSessionLive（事件本身已说明会话结束）。
      if (entry.releaseRequested === true) {
        evict(key);
        continue;
      }
      const ended = settled && isSessionLive !== undefined && isSessionLive(key) !== true && isSessionLive(`session-${key}`) !== true;
      if (ended || at - entry.lastTouchAt >= idleLimit) evict(key);
    }
    let excess = sessions.size - residentLimit;
    if (excess <= 0) return;
    const candidates = [...sessions].filter(([, entry]) => evictable(entry)).sort((a, b) => a[1].lastTouchAt - b[1].lastTouchAt);
    for (const [key] of candidates) {
      if (excess <= 0) break;
      evict(key);
      excess -= 1;
    }
  };

  /** 单个字符串叶子的出口处理；处理失败只替换该叶子，不放弃同一对象的其他叶子。 */
  const redactLeaf = async (value) => {
    try {
      const processed = await redact(value);
      return typeof processed === 'string' ? processed : '[redaction-unavailable]';
    } catch {
      return '[redaction-unavailable]';
    }
  };

  /**
   * 记录 schema 的稳定码/枚举键：这些叶子的值是状态、类别或标识，不是自由文本；脱敏模式
   * 命中时也必须保持原值，否则详情中的 Typert 枚举校验会失败，客户端也无法判断状态。
   * 停止摘要的 `method`／`direct`／`descendants`／`outcome` 是闭集码，同样保持原值；
   * 同一摘要里的 `reason` 不在此列，它按自由文本处理。转人工前事实的类别、阶段与失败码同样是闭集码。
   * 专项规则命中事实的 `rule`、`form` 是闭集码（`lib/policy.js` 的 `HARD_DENY_FORMS` 登记表），与
   * `key` 一样保持原值：被换成占位符后页面只能回退到理由原文。
   */
  const STABLE_VALUE_KEYS = new Set(['key', 'code', 'kind', 'role', 'sessionId', 'status', 'stage', 'adjustable', 'method', 'direct', 'descendants', 'outcome', 'failureCategory', 'failureStage', 'failureCode', 'rule', 'form']);

  /**
   * 对象字段递归处理：数组与普通对象逐项/逐键处理，自由文本叶子调用出口规则；
   * 稳定码/枚举、数字、布尔、null 与键名不变。循环引用与整体遍历失败由调用方删除该字段，
   * 不以字符串替换整个对象（Typert 的严格对象/枚举不能被换型）。
   */
  const redactValue = async (value, seen = new WeakSet(), parentKey = undefined) => {
    if (typeof value === 'string') {
      return STABLE_VALUE_KEYS.has(parentKey) ? value : redactLeaf(value);
    }
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) throw new Error('cyclic record field');
    seen.add(value);
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) out.push(await redactValue(item, seen, parentKey));
      seen.delete(value);
      return out;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = await redactValue(item, seen, key);
    seen.delete(value);
    return out;
  };

  /** 摘要显示长度裁剪：只在出口规则处理之后调用，先遮后截。 */
  const clipSummary = (row) => {
    if (typeof row?.toolArgsSummary !== 'string') return row;
    const clipped = clipChars(row.toolArgsSummary, SUMMARY_WRITE_CHARS);
    return clipped === row.toolArgsSummary ? row : { ...row, toolArgsSummary: clipped };
  };

  /**
   * 理由的记录侧限长（design §5.5）：只在出口规则处理之后调用，先按完整内容脱敏、再裁剪，
   * 跨出 4000 字符边界的敏感值不会只剩原文前缀。处理后的理由仍超过 `RATIONALE_MAX_CHARS` 且这里实际
   * 只保存了其中一部分时才标 `rationaleTruncated`，结论仍按有效采用；未超长、未采集理由（`capture=off`
   * 在投影时已去掉 `rationale`）或完全未能保存时都不标。通知与页面显示被截短不影响本标记。
   */
  const clipRationale = (row) => {
    if (typeof row?.rationale !== 'string') return row;
    if (Array.from(row.rationale).length <= RATIONALE_MAX_CHARS) return row;
    return { ...row, rationale: clipChars(row.rationale, RATIONALE_MAX_CHARS), rationaleTruncated: true };
  };

  /** 出口处理：字符串字段直接处理；对象字段递归处理，失败字段换固定占位。 */
  const redactEntry = async (row) => {
    if (typeof redact !== 'function') return clipRationale(clipSummary(row));
    const out = { ...row };
    for (const field of OUTLET_FIELDS) {
      if (typeof out[field] !== 'string' || out[field].length === 0) continue;
      try {
        const value = await redact(out[field]);
        if (typeof value === 'string') out[field] = value;
        else out[field] = '[redaction-unavailable]';
      } catch {
        out[field] = '[redaction-unavailable]';
      }
    }
    for (const field of OUTLET_OBJECT_FIELDS) {
      if (out[field] === undefined) continue;
      try {
        out[field] = await redactValue(out[field]);
      } catch {
        // 对象字段的严格 schema 不是字符串；遍历失败时删掉该字段，其余基础结果保留。
        // 客户端看到字段缺席，而不是类型错误的占位字符串。
        delete out[field];
      }
    }
    // 摘要与理由的长度都在出口规则之后裁剪：先遮后截，跨界敏感值不会只剩原文前缀。
    return clipRationale(clipSummary(out));
  };

  /**
   * 内存行的出口纪律：记录先把正文字段与对象字段留空登记，链内按消费时点规则
   * 处理后才填回，使内存、回读与落盘三处看到的是同一份处理结果；原文只在写链闭包里短期持有。
   * 填回只覆盖出口字段，不改 `persisted`／`writeError` 等写入状态，迟到填回不覆盖更新的状态。
   */
  const outletFieldNames = (row) => [...OUTLET_FIELDS, ...OUTLET_OBJECT_FIELDS]
    .filter((field) => row?.[field] !== undefined && (typeof row[field] === 'string' || (row[field] !== null && typeof row[field] === 'object')));
  const withholdOutletFields = (row) => {
    const out = { ...row };
    for (const field of outletFieldNames(row)) delete out[field];
    return out;
  };
  const fillOutletFields = (target, source) => {
    for (const field of outletFieldNames(source)) {
      if (target[field] === undefined) target[field] = source[field];
    }
    // `rationaleTruncated` 是理由经出口处理后才确定的事实：与处理后的理由一同填回内存行，
    // 使详情 RPC 与落盘行一致。它不是正文字段，不在 `withholdOutletFields` 的扣留范围内。
    if (source.rationaleTruncated === true && target.rationaleTruncated === undefined) target.rationaleTruncated = true;
  };

  /** 按采集档与白名单投影落盘行。 */
  const projectRow = (row) => {
    // 采集档按请求进入时的快照走（design §8.4/§9.2）：运行时在行上带 `capture` 时以它为准；
    // 写入方未带才使用存储当前档。缺省值不改变其他字段。
    const tier = CAPTURES.includes(row.capture) ? row.capture : captureTier;
    const out = {};
    for (const field of RECORD_FIELDS) {
      if (row[field] === undefined) continue;
      if (FULL_FIELDS.includes(field) && (tier !== 'full' || row[field] === '')) continue;
      out[field] = row[field];
    }
    out.schemaVersion = SCHEMA_VERSION;
    out.capture = tier;
    // 落盘行表示「已持久化」；写失败只在内存副本上改为 false 并补 writeError，
    // 不把未持久化内容当作已写成功。
    out.persisted = true;
    if (tier === 'off') {
      // off 只保留基础结果：去掉理由、上下文、调查与用量等摘要项。
      if (out.decisionSource === 'human') delete out.decisionReason;
      for (const field of ['rationale', 'usedSummary', 'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'investigation', 'stages', 'estimatedInput', 'usage', 'finishReason', 'providerWaitMs', 'toolArgsSummary', 'requestReason', 'missingScope', 'unverifiedFact']) delete out[field];
    }
    return out;
  };

  /**
   * 取得大行写者名额（design §8.5 第 2 条）：有空位直接占用；满额时最多登记有限数量的等待者，
   * 在原写者释出名额时按 FIFO 把名额转交给最早等待者，等待超过 `RECORD_BIG_ROW_WAIT_MS` 返回 false。
   * 名额转交期间 `bigWriters` 计数不变（旧写者退出、新写者接替），并把写者持有的整行文本复制上界保持在
   * `bigRowWriters` 个内；等待者只持有已计入暂存缓冲的行对象，不提前序列化整行副本。
   */
  const acquireBigWriterSlot = () => new Promise((resolve) => {
    const writerLimit = Number.isSafeInteger(limits.bigRowWriters) && limits.bigRowWriters > 0 ? limits.bigRowWriters : RECORD_BUFFER_LIMITS.bigRowWriters;
    const waiterLimit = Number.isSafeInteger(limits.bigRowWaiters) && limits.bigRowWaiters > 0 ? limits.bigRowWaiters : RECORD_BUFFER_LIMITS.bigRowWaiters;
    if (buffer.bigWriters < writerLimit) {
      buffer.bigWriters += 1;
      resolve(true);
      return;
    }
    const waiters = buffer.bigWaiters instanceof Set ? buffer.bigWaiters : (buffer.bigWaiters = new Set());
    if (waiters.size >= waiterLimit) {
      resolve(false);
      return;
    }
    let settled = false;
    const waiter = {
      timer: null,
      finish(granted) {
        if (settled) return;
        settled = true;
        waiters.delete(waiter);
        if (waiter.timer !== null) {
          cancelTimer(waiter.timer);
          waiter.timer = null;
        }
        resolve(granted);
      },
    };
    waiter.timer = scheduleTimer(() => waiter.finish(false), RECORD_BIG_ROW_WAIT_MS);
    waiter.timer.unref?.();
    waiters.add(waiter);
  });

  /** 释放大行写者名额：有等待者时把名额直接转交给队首等待者，否则归还计数。 */
  const releaseBigWriterSlot = () => {
    const waiters = buffer.bigWaiters;
    if (waiters instanceof Set && waiters.size > 0) {
      const waiter = waiters.values().next().value;
      waiters.delete(waiter);
      waiter.finish(true);
      return;
    }
    buffer.bigWriters = Math.max(0, buffer.bigWriters - 1);
  };

  /**
   * 追加一行到会话文件（串行队列内执行）。返回 `{state}`：`written` 确认完整追加；`not-appended` 确认一个字节
   * 都没写入，可在队首重试；`busy` 大行写者名额已满且本次有界等待未取得名额，按可重试的未持久化行暂存；
   * `uncertain` 已接受部分或全部字节但结果报错，不重试（design §8.5）。
   * 大行分段写出（§8.5 第 2 条）：序列化后超过一段（64 KiB）的行按 JSON 转义后的文本分段追加，每段写完即释放，
   * 进程同时最多 `RECORD_BUFFER_LIMITS.bigRowWriters` 个这样的大行写者；某段失败按未写完整的行处理，不重发、不拼接。
   * 名额满时有界等待前先按已预留字节判断是否大行，等待者不提前构造整行序列化副本。
   */
  const appendRow = async (key, entry, row, onFailure, estimateBytes) => {
    // 清扫正在删这个会话的文件：等它删完再写，新记录进新文件，不随旧文件一起消失。
    while (entry.deleting === true) await entry.deleted;
    entry.writing = true;
    const path = `${dir}/${key}.jsonl`;
    const segmentBytes = Number.isSafeInteger(limits.bigRowSegmentBytes) && limits.bigRowSegmentBytes > 0 ? limits.bigRowSegmentBytes : RECORD_BUFFER_LIMITS.bigRowSegmentBytes;
    const estimated = Number.isSafeInteger(estimateBytes) && estimateBytes >= 0 ? estimateBytes : undefined;
    let text;
    let bytes;
    let segmented = false;
    let bigWriter = false;
    try {
      // 全新 home 的首条记录可能早于异步 init；追加前自行保证目录存在，避免首条 ENOENT 丢行。
      await fs.mkdir(dir, { recursive: true });
      if (entry.torn) {
        // 末行撕裂：追加前先补换行分隔，残迹留在原处不覆盖。
        await fs.appendFile(path, '\n');
        entry.torn = false;
      }
      const serialize = () => {
        text = `${JSON.stringify(row)}\n`;
        bytes = Buffer.byteLength(text, 'utf8');
        segmented = bytes > segmentBytes;
      };
      if (estimated !== undefined && estimated > segmentBytes) {
        // 大行先等名额，避免等待中的整行序列化副本堆积；等不到按 busy 暂存，稍后有限退避重试。
        if (!(await acquireBigWriterSlot())) return { state: 'busy', error: 'big-row-writers-full', bytes: estimated };
        bigWriter = true;
        serialize();
        if (segmented) await appendSegmented(path, text, segmentBytes);
        else await fs.appendFile(path, text, 'utf8');
      } else {
        serialize();
        if (!segmented) {
          await fs.appendFile(path, text, 'utf8');
        } else {
          if (!(await acquireBigWriterSlot())) return { state: 'busy', error: 'big-row-writers-full', bytes };
          bigWriter = true;
          await appendSegmented(path, text, segmentBytes);
        }
      }
      entry.lastWriteAt = now();
      counters.written += 1;
      return { state: 'written', bytes };
    } catch (error) {
      counters.writeFailed += 1;
      onFailure?.(error);
      return { ...classifyAppendError(error), bytes: bytes ?? estimated, ...(segmented ? { torn: true } : {}) };
    } finally {
      if (bigWriter) releaseBigWriterSlot();
      entry.writing = false;
    }
  };

  /**
   * 分段追加一行（design §8.5 第 2 条）：按 UTF-8 字节边界切成不超过一段的片段依次 `appendFile`，末尾带换行；
   * 不先构造整行的额外副本，只持有当前一段。任一段失败即抛出，由调用方按未写完整的行处理。
   */
  const appendSegmented = async (path, text, segmentBytes = limits.bigRowSegmentBytes) => {
    const total = Buffer.byteLength(text, 'utf8');
    if (total <= segmentBytes) {
      await fs.appendFile(path, text, 'utf8');
      return;
    }
    const bytes = Buffer.from(text, 'utf8');
    text = undefined;
    let offset = 0;
    while (offset < bytes.length) {
      let end = Math.min(bytes.length, offset + segmentBytes);
      // 不在 UTF-8 多字节序列中间切断：回退到字符边界（JSON 转义后的文本只含 ASCII 与合法 UTF-8 序列）。
      while (end < bytes.length && end > offset && (bytes[end] & 0xc0) === 0x80) end -= 1;
      const chunk = bytes.subarray(offset, end);
      await fs.appendFile(path, chunk, 'utf8');
      offset = end;
    }
  };

  /** 以行级 `persisted=false` 标记重算会话的未持久化键集（同一 reviewId 的更新行可能有多条未持久化）。 */
  const refreshUnpersisted = (entry) => {
    entry.unpersisted.clear();
    for (const row of entry.rows) {
      if (row.persisted === false) entry.unpersisted.add(row.reviewId);
    }
    // persistedThrough 只服务于“旧失败行是否已被更晚持久化行取代”；没有未持久化行的键不再需要，
    // 否则长会话每写一条记录就多一个 Map 项，违背登记项的驻留上界。
    for (const key of entry.persistedThrough.keys()) {
      if (!entry.unpersisted.has(key)) entry.persistedThrough.delete(key);
    }
  };

  /** 删除同 reviewId 中序号更早、仍未持久化的失败行：更晚的行已经落盘，它们不再需要补写。 */
  const pruneSupersededRows = (entry, reviewId, ordinal) => {
    for (let index = entry.rows.length - 1; index >= 0; index -= 1) {
      const row = entry.rows[index];
      if (row.reviewId === reviewId && row.persisted === false && typeof row.ordinal === 'number' && row.ordinal < ordinal) {
        entry.rows.splice(index, 1);
        const residualKey = residualKeyOf(row);
        if (residualKey !== undefined && entry.residualPending.get(residualKey) === row) {
          entry.residualPending.delete(residualKey);
        }
        releaseBytes(row);
      }
    }
  };

  /**
   * 写失败行的最小重试（design §8.5「每次后续写入前重试」与第 4 条）：按行顺序重试该会话此前的未持久化行。
   * 只重试确认未追加（`not-appended`）或大行名额已满被暂存（`busy`）的行；结果不确定（`uncertain`）或分段
   * 写出中途失败（`torn`）的行不重试，避免同一行出现第二条完整行或拼接残片。成功即改为已持久化；失败继续留在
   * 缓冲并更新 `writeError`。`autoOnly` 供退避唤醒使用：首次读取失败的行仍按既有约定等后续写入或读取恢复，
   * 不在后台自行追加；残留更新行只由登记表在原文件队首确认与重试。
   * 只重试已处理的记录对象，不重新读取原文，也不因重试失败丢弃当前行。
   * @returns {Promise<boolean>} 本次是否至少补写了一行。
   */
  const RETRYABLE_STATES = new Set(['not-appended', 'busy']);
  const autoRetryableRow = (row) => row.persisted === false && row.writeError !== undefined && row.writeError !== 'read-failed'
    && !isResidualUpdateRow(row) && RETRYABLE_STATES.has(row.writeState);
  const hasAutoRetryableRow = (entry) => entry.rows.some((row) => autoRetryableRow(row));
  const retryUnpersisted = async (key, entry, currentRow, { autoOnly = false } = {}) => {
    // 只重试“确实尝试过并失败”的行：排队但尚未执行的后续行没有 writeError，不能在这里提前写盘，
    // 否则正常 review+settle 会多写一条缺摘要的行（§8.5）。
    // 残留更新行只由登记表在原文件队首确认并重试。后续普通写入不得重放结果不确定的追加。
    let wrote = false;
    const rows = entry.rows.filter((row) => row !== currentRow && row.persisted === false && row.writeError !== undefined
      && !isResidualUpdateRow(row) && RETRYABLE_STATES.has(row.writeState) && (!autoOnly || autoRetryableRow(row)));
    for (const row of rows) {
      // 同 reviewId+kind 已有更晚的持久化行时，旧失败行已被取代：写入只能追加，再补写旧行会让
      // 重启/ release 后按最新行读取时退回旧状态（design §8.4）。用跨窗口的 ordinal 判断，不能只看
      // 当前内存窗口——maxRecords=0/1 或缩窗会把已持久化的更新行移出窗口，但它的序号仍在。
      const index = entry.rows.indexOf(row);
      const persistedOrdinal = entry.persistedThrough.get(row.reviewId);
      const superseded = persistedOrdinal !== undefined && typeof row.ordinal === 'number' && persistedOrdinal > row.ordinal;
      if (superseded) {
        if (index >= 0) entry.rows.splice(index, 1);
        releaseBytes(row);
        continue;
      }
      const retryRow = { ...row, persisted: true };
      delete retryRow.writeError;
      delete retryRow.writeState;
      const outcome = await appendRow(key, entry, retryRow, undefined, heldBytesOf(row));
      reserveBytes(row, outcome.bytes ?? estimateRowBytes(row));
      if (outcome.state === 'written') {
        row.persisted = true;
        delete row.writeError;
        delete row.writeState;
        if (typeof row.ordinal === 'number') entry.persistedThrough.set(row.reviewId, row.ordinal);
        releaseBytes(row);
        pruneSupersededRows(entry, row.reviewId, row.ordinal);
        wrote = true;
      } else {
        row.writeError = outcome.error;
        row.writeState = outcome.state;
        if (outcome.state === 'uncertain' || outcome.torn === true) markUncertain(row);
      }
    }
    refreshUnpersisted(entry);
    return wrote;
  };

  /** 取消该会话当前的退避计时器（成功排空、被回收或不再可重试时）。 */
  const clearRetryTimer = (entry) => {
    if (entry.retryTimer !== null && entry.retryTimer !== undefined) {
      cancelTimer(entry.retryTimer);
      entry.retryTimer = null;
    }
  };

  /**
   * 有限退避重试唤醒（design §8.5 第 4 条）：每个会话只安排一个计时器，间隔从 base 起翻倍、封顶 max；
   * 有写链在途时合并到该会话的串行链尾部，不并发重试；成功或转为不确定后清除计时器并重置间隔。
   */
  function queueSessionRetry(key, entry) {
    if (sessions.get(key) !== entry || !hasAutoRetryableRow(entry)) {
      if (sessions.get(key) === entry) {
        clearRetryTimer(entry);
        entry.retryDelay = RECORD_RETRY_DELAY_MS.base;
      }
      return;
    }
    if (entry.retryTimer !== null && entry.retryTimer !== undefined) return;
    const rawDelay = Number.isFinite(entry.retryDelay) ? entry.retryDelay : RECORD_RETRY_DELAY_MS.base;
    const delay = Math.min(RECORD_RETRY_DELAY_MS.max, Math.max(RECORD_RETRY_DELAY_MS.base, rawDelay));
    entry.retryDelay = Math.min(RECORD_RETRY_DELAY_MS.max, Math.max(RECORD_RETRY_DELAY_MS.base, delay * 2));
    const timer = scheduleTimer(() => {
      entry.retryTimer = null;
      if (sessions.get(key) !== entry || !hasAutoRetryableRow(entry)) {
        if (sessions.get(key) === entry) entry.retryDelay = RECORD_RETRY_DELAY_MS.base;
        return;
      }
      enqueueSessionRetry(key, entry);
    }, delay);
    timer.unref?.();
    entry.retryTimer = timer;
  }

  /** 退避唤醒后在会话串行链尾部补写可重试行（每次只跑一个任务，与后续普通写入共用文件写队列）。 */
  function enqueueSessionRetry(key, entry) {
    entry.pending += 1;
    const run = async () => {
      if (entry.loaded !== true) await loadSession(key);
      if (entry.loaded !== true) {
        refreshUnpersisted(entry);
        return;
      }
      const wrote = await retryUnpersisted(key, entry, undefined, { autoOnly: true });
      if (wrote) scheduleSweep();
    };
    const priorChain = entry.chain;
    const chained = runWithFileWriteQueue(`${dir}/${key}.jsonl`, () => priorChain.then(run, run));
    const settle = () => {
      entry.pending = Math.max(0, entry.pending - 1);
      queueSessionRetry(key, entry);
      collectIdle({ settled: true });
    };
    entry.chain = chained.then(settle, settle);
  }

  /**
   * 清扫（design §8.5）。两个维度为 0 时都不清扫；只删已结束、最久未写入的文件。
   *
   * 与写入交错：扫描时的保护判定不是删除依据——每删一个文件前都加删除锁并复核登记项是否在扫描后
   * 重新开始写入（新排队、正在写或 `lastWriteAt` 推进）且重新 `stat` 比对大小与 mtime，有任何变化就跳过；
   * 锁后到达的写入等删除结束再追加，新记录进新文件。保护期挡住清扫而仍超量时安排闲后重查（按最早到期的
   * 保护时刻），没有后续写入也能收敛。
   *
   * 开始前先经 `beforeSweep` 刷新保留参数（design §9.2「清扫时生效」）：写入完成、会话结束、保护到期重查与停止收尾
   * 触发的每一轮都按当时的设置判断两个维度，设置页把维度改回 `0` 后不会再按旧值删除。
   */
  async function runSweep() {
    try {
      beforeSweep?.();
    } catch {
      // 刷新失败只影响本轮采用的参数新旧，按现有参数继续，不阻断清扫。
    }
    if (keepSessions === 0 && maxDiskBytes === 0) {
      lastSweepReport = { ran: false, reason: 'disabled', deleted: [], bytes: 0, files: 0 };
      return lastSweepReport;
    }
    const report = { ran: true, deleted: [], bytes: 0, files: 0, protected: 0, skipped: 0, overshoot: false, registryProtected: 0, at: now() };
    const at = now();
    let followUpAt;
    try {
      // 每轮清扫开始时读一次登记表；删除在队首复核时再读一次（扫描后可能新增该会话的残留事件或保留位）。
      const held = registryHeldSessions();
      report.registryRead = held.read;
      await fs.mkdir(dir, { recursive: true });
      const names = await fs.readdir(dir);
      const files = [];
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const path = `${dir}/${name}`;
        const info = await fs.stat(path);
        const key = name.slice(0, -'.jsonl'.length);
        const entry = sessions.get(key);
        const age = at - info.mtimeMs;
        const live = isSessionLive?.(key) === true || isSessionLive?.(`session-${key}`) === true;
        const activeUntil = entry === undefined ? undefined : entry.lastWriteAt + graceActive;
        const newUntil = info.mtimeMs + graceNewFile;
        // 登记表里该会话仍有未到终态的残留交付事件或停用转存的保留位：它之后还可能写更新行，不列为候选（design §8.5）。
        const heldByRegistry = registryHolds(held, key);
        const protectedFile = live || entry?.writing === true || (entry?.pending ?? 0) > 0 || (activeUntil !== undefined && at < activeUntil) || at < newUntil || heldByRegistry;
        if (protectedFile) {
          report.protected += 1;
          // 已知到期时刻取最早者；存活会话没有到期时刻，按新文件保护期做闲后重查。登记表保护没有可预知的到期时刻
          // （事件到终态时运行时会重新触发清扫），闲后重查不早于新文件保护期，避免为长驻的残留事件频繁轮询。
          const expiry = live
            ? newUntil + graceNewFile
            : Math.max(activeUntil ?? 0, newUntil, heldByRegistry ? at + graceNewFile : 0);
          if (heldByRegistry) report.registryProtected += 1;
          followUpAt = followUpAt === undefined ? expiry : Math.min(followUpAt, expiry);
        }
        files.push({ path, key, size: info.size, mtimeMs: info.mtimeMs, protected: protectedFile });
        report.bytes += info.size;
        report.files += 1;
      }
      const candidates = files.filter((file) => !file.protected).sort((a, b) => a.mtimeMs - b.mtimeMs);
      // 超量按磁盘实况算：受保护的文件也占着容量，只是此刻不能删。
      report.overshoot = (keepSessions > 0 && report.files > keepSessions) || (maxDiskBytes > 0 && report.bytes > maxDiskBytes);
      for (const file of candidates) {
        if (sweepingStopped) break;
        const remaining = candidates.filter((item) => !item.deleted).length;
        const overCount = keepSessions > 0 && remaining > keepSessions;
        const overBytes = maxDiskBytes > 0 && report.bytes > maxDiskBytes;
        if (!overCount && !overBytes) break;
        // 删除前复核并加删除锁：扫描后重新开始写入的文件不再是候选；锁后到达的写入会等删除结束再追加，
        // 新记录进入新文件而不随旧文件被删。
        const current = sessions.get(file.key) ?? sessionOf(file.key);
        if (current.deleting === true || current.pending > 0 || current.writing === true) {
          file.protected = true;
          report.skipped += 1;
          continue;
        }
        beginDelete(current);
        try {
          // 删除与同文件的追加共用进程级 FIFO 队列：队列已有旧写者队首在途时，删除排在它后面；
          // 删除任务在队列内复核待写计数与文件是否变化，避免和删除锁或新写入互相等待（design §8.5）。
          const outcome = await runWithFileWriteQueue(file.path, async () => {
            if (sweepingStopped) return 'protected';
            // 队首复核登记表：扫描后才到达的残留交付事件或停用转存的保留位同样保护该文件（design §8.5）。
            if (registryHolds(registryHeldSessions(), file.key)) return 'protected';
            let latest;
            try {
              latest = await fs.stat(file.path);
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
              return 'missing';
            }
            // 排队和 stat 期间都可能停用；提交删除前最后一次同步复核。
            if (sweepingStopped || current.pending > 0 || current.writing || current.lastWriteAt >= at
              || registryHolds(registryHeldSessions(), file.key) || latest.size !== file.size || latest.mtimeMs !== file.mtimeMs) return 'protected';
            try {
              await fs.unlink(file.path);
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
              return 'missing';
            }
            return 'deleted';
          }, 'delete');
          if (outcome === 'protected') {
            file.protected = true;
            report.skipped += 1;
            continue;
          }
          file.deleted = true;
          report.bytes -= file.size;
          report.files -= 1;
          if (outcome === 'missing') continue;
          report.deleted.push(file.key);
          counters.swept += 1;
          current.fileGeneration += 1;
          // 登记项若还有未持久化行或在等删除结束的写入，只丢掉对已删文件的缓存；否则整个回收。
          if (!evictable(current) || current.pending > 0) dropPersistedRows(current);
          else evict(file.key);
        } finally {
          endDelete(current);
        }
      }
    } catch (error) {
      counters.sweepErrors += 1;
      report.error = String(error?.message ?? error);
    }
    // 仍超量且有文件受保护：安排闲后重查，保护到期后无需新写入也会收敛。
    const stillOver = (keepSessions > 0 && report.files > keepSessions) || (maxDiskBytes > 0 && report.bytes > maxDiskBytes);
    if (stillOver && (report.protected > 0 || report.skipped > 0) && report.error === undefined) {
      const delay = Math.max(sweepDelay, (followUpAt ?? now() + graceNewFile) - now());
      report.followUpMs = delay;
      scheduleSweep(delay);
    }
    // 会话在清扫删除锁内登记待释放：删除结束后补做释放，不依赖之后是否有新写入。
    for (const [key, entry] of sessions) {
      if (entry.releaseRequested === true && evictable(entry)) evict(key);
    }
    lastSweepReport = report;
    return report;
  }

  let sweepInFlight = null;
  /** 清扫入口：同一时刻只跑一轮，并发调用（延迟清扫、收尾、设置变更）合并等待同一轮。 */
  function sweep() {
    if (sweepingStopped) return Promise.resolve({ ran: false, reason: 'stopped', deleted: [], bytes: 0, files: 0 });
    if (sweepInFlight !== null) return sweepInFlight;
    sweepInFlight = runSweep().finally(() => {
      sweepInFlight = null;
    });
    return sweepInFlight;
  }

  let sweepTimer = null;
  let sweepTimerDelay = 0;
  /** 延迟清扫（合并连续写入）；已有更早的清扫在排队时不重复安排。不等待。 */
  const scheduleSweep = (delay = sweepDelay) => {
    if (sweepingStopped) return;
    if (sweepTimer !== null) {
      if (sweepTimerDelay <= delay) return;
      cancelTimer(sweepTimer);
    }
    sweepTimerDelay = delay;
    sweepTimer = scheduleTimer(() => {
      sweepTimer = null;
      void sweep();
    }, delay);
    sweepTimer.unref?.();
  };

  const mergePair = (review, settle) => {
  /** 合并两类行为一条视图行：结算侧字段优先，审查侧字段补缺。 */
    const base = { ...(review ?? {}), ...(settle ?? {}) };
    if (review !== undefined && settle !== undefined) {
      if (Number.isFinite(review.startedAt) && Number.isFinite(settle.startedAt)) base.startedAt = Math.min(review.startedAt, settle.startedAt);
      base.endedAt = settle.endedAt ?? review.endedAt;
    }
    base.persisted = !(review?.persisted === false || settle?.persisted === false);
    base.unpersisted = base.persisted !== true;
    return base;
  };

  /** 读取窗口内的审批配对（按 approvalId）。 */
  const pairsOf = (entry) => {
    const pairs = new Map();
    for (const row of entry.rows) {
      const approvalId = typeof row.approvalId === 'string' && row.approvalId.length > 0 ? row.approvalId : row.reviewId;
      const pair = pairs.get(approvalId) ?? { approvalId };
      if (row.kind === 'settle') pair.settle = row;
      else if (row.kind === 'review') pair.review = row;
      else pair.legacy = row;
      pairs.set(approvalId, pair);
    }
    return pairs;
  };

  const listViewRow = (pair) => {
    const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
    const row = {};
    for (const field of LIST_FIELDS) row[field] = merged[field] ?? null;
    row.approvalId = pair.approvalId;
    row.unpersisted = merged.persisted === false;
    if (pair.legacy !== undefined) row.legacy = true;
    if (pair.review !== undefined || pair.settle !== undefined) {
      // 指针行的 `unpersisted`：自身未持久化，或内存里仍能找到对应原行且其未持久化时都为真（design §8.5）。
      const originalEntry = pointerOriginalEntryOf(merged);
      if (originalEntry !== undefined) {
        const original = originalEntry.rows.find((candidate) => candidate.reviewId === merged.reviewId && candidate.kind === merged.kind);
        if (original !== undefined && original.persisted === false) row.unpersisted = true;
      }
    }
    return row;
  };

  /** 指针行对应的原行所在登记项（design §8.5）：按 `recordSessionId` 与 `reviewId` 在内存里查找；不驻留或找不到返回 undefined。 */
  const pointerOriginalEntryOf = (row) => {
    if (typeof row?.recordSessionId !== 'string' || row.recordSessionId.length === 0) return undefined;
    const key = keyOf(row.recordSessionId);
    if (key === undefined) return undefined;
    return sessions.get(key);
  };

  /** 上下文来源条目导出投影（design §8.6）：去掉 `error`，按“条目有 `error` 或 `hostReason` 即失败、再看事件数是否大于 0”给 `sourceReadState`（`unreadable`/`partial`），有 `hostReason` 一并下发。 */
  const contextSourceViewOf = (sources) => {
    if (!Array.isArray(sources)) return undefined;
    return sources.map((source) => {
      if (source === null || typeof source !== 'object' || Array.isArray(source)) return source;
      const { error, ...rest } = source;
      const failed = (typeof error === 'string' && error.length > 0) || (typeof rest.hostReason === 'string' && rest.hostReason.length > 0);
      if (!failed) return rest;
      const events = typeof rest.events === 'number' && Number.isFinite(rest.events) ? rest.events : 0;
      rest.sourceReadState = events > 0 ? 'partial' : 'unreadable';
      return rest;
    });
  };

  const detailView = (pair, maxFieldBytes) => {
    const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
    const row = listViewRow(pair);
    const detailFields = [
      'stage', 'stages', 'attempts', 'investigation', 'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'usedSummary',
      'requestedProvider', 'requestedModel', 'actualProvider', 'actualModel', 'routeLayer', 'fallbackReason', 'modelSource', 'fallbackRecovery',
      'estimatedInput', 'executionTimeMs', 'usage', 'finishReason', 'truncated', 'rationaleTruncated', 'providerWaitMs', 'capture', 'persisted', 'writeError', 'recordedAt', 'schemaVersion', 'rationale', 'rationaleSource', 'decisionReason', 'decisionRuleKind', 'missingScope', 'unverifiedFact',
      'preset', 'delegationDepth', 'cwd', 'cwdKnown', 'shareReads', 'requestReason', 'toolArgsSummary', 'callId', 'reviewId', 'failureStage', 'failureCode', 'limit', 'decisionSource', 'streamExit', 'residualId',
      // 转人工前自动阶段的故障/超时事实（design §8.4、§10.5）：与最终结果的故障分列。
      'reviewFailure',
      // 专项规则命中事实（design §8.4「专项规则命中事实」、§10.5）：详情「判断理由」据界面语言组句。
      'ruleHit',
      // 容量不足时去掉的字段名（design §8.5 第 3 条）：详情据此并列实际保留部分与缺失原因（§10.5）。
      'contentDropped',
      // 被接管子代理会话的来源标识（design §8.6）：父会话、根会话与所属记录文件。
      'parentSessionId', 'rootSessionId', 'recordSessionId',
    ];
    for (const field of detailFields) {
      if (merged[field] === undefined) continue;
      const value = merged[field];
      row[field] = typeof value === 'string' && CLIPPED_FIELDS.includes(field) ? clipText(value, maxFieldBytes) : value;
    }
    if (row.contextSources !== undefined) {
      const projected = contextSourceViewOf(row.contextSources);
      if (projected !== undefined) row.contextSources = projected;
    }
    if (merged.capture === 'full' || captureTier === 'full') {
      for (const field of FULL_FIELDS) if (typeof merged[field] === 'string' && merged[field].length > 0) row[field] = clipText(merged[field], maxFieldBytes);
    }
    if (pair.legacy !== undefined) row.legacy = true;
    return row;
  };

  /**
   * 读取完整度报告。三态判据：
   * - `unreadable`：最近一次读取整文件读不到（`degraded === 'read-failed'`）；此时没有可报的损坏行数，`damagedLines`／`tornLastLine` 不在场。
   * - `partial`：读到了，但有解析失败的行（`damagedLines > 0`，含末行撕裂的残迹）或文件没有换行结尾（`tornLastLine`）。
   * - `complete`：读到了且两者皆无。
   * `status`／`reason`／`degraded` 沿用旧字段：`partial` 与 `complete` 的判据同源，不会一个说 ok 一个说 partial。
   * `observed` 是详情窗口外重读自行观察到的损坏，与登记项的事实合并后只用于本次响应，不改登记项。
   * @param {object} entry
   * @param {{damagedLines?: number, tornLastLine?: boolean}} [observed]
   */
  const readReportOf = (entry, observed = {}) => {
    if (entry.degraded === 'read-failed') return { status: 'failed', readState: 'unreadable', reason: 'read-failed', degraded: 'read-failed' };
    const damagedLines = Math.max(entry.damagedLines, observed.damagedLines ?? 0);
    const tornLastLine = entry.tornAtRead === true || observed.tornLastLine === true;
    const reason = entry.degraded ?? (damagedLines > 0 ? 'corrupt-lines' : tornLastLine ? 'torn-line' : undefined);
    if (reason === undefined) return { status: 'ok', readState: 'complete', damagedLines: 0, tornLastLine: false };
    return { status: 'partial', readState: 'partial', damagedLines, tornLastLine, reason, degraded: reason };
  };

  /**
   * 该审批里缺席、且因读取不完整而无法确认是否记过的部分。只有 `partial`／`unreadable` 下缺席才是
   * 「无法确认」；`complete` 下缺席就是确认未记录，返回空。旧行一类即整条，不区分两类。
   * @param {object} pair
   * @param {'complete'|'partial'|'unreadable'} readState
   * @returns {('review'|'settle')[]}
   */
  const missingPartsOf = (pair, readState) => {
    if (readState === 'complete' || pair.legacy !== undefined) return [];
    const missing = [];
    if (pair.review === undefined) missing.push('review');
    if (pair.settle === undefined) missing.push('settle');
    return missing;
  };

  /**
   * 根会话指针行的写入计划（design §8.5）：只有 `review`/`settle` 基础行（不含 update/streamExit 更新行）、
   * 明确带 `rootSessionId`、且根会话与子会话不同的行才写指针；补充行不写指针。
   * 指针行内容 = `LIST_FIELDS` 投影 + 标识、来源与记录字段，不含正文、理由、调查与上下文；
   * `reviewId` 沿用原行的值，不按根会话键重算。指针行的内存登记与写入在子文件写入完成后执行，
   * 与子文件各自记录 `persisted`/`writeError`，任一边失败不影响另一边。
   */
  const pointerPlanOf = (ownKey, reviewId, entry) => {
    if (entry?.update === true || entry?.streamExit?.status === 'exited-late') return undefined;
    const rootKey = keyOf(entry?.rootSessionId);
    const recordKey = keyOf(entry?.sessionId);
    if (rootKey === undefined || recordKey === undefined || rootKey === ownKey || rootKey === recordKey) return undefined;
    const tier = CAPTURES.includes(entry.capture) ? entry.capture : captureTier;
    const resolvedAt = now();
    const pointerFields = () => {
      const projected = projectRow(entry);
      const row = {};
      // 先按列表投影取值；标识与记录归属字段随后覆盖，避免投影里的空值擦掉 `recordSessionId`。
      for (const field of LIST_FIELDS) row[field] = projected[field] ?? null;
      Object.assign(row, {
        schemaVersion: projected.schemaVersion,
        capture: tier,
        kind: entry.kind,
        reviewId,
        approvalId: entry.approvalId,
        callId: entry.callId,
        sessionId: entry.sessionId,
        parentSessionId: typeof entry.parentSessionId === 'string' ? entry.parentSessionId : undefined,
        rootSessionId: typeof entry.rootSessionId === 'string' ? entry.rootSessionId : undefined,
        recordSessionId: entry.sessionId,
        recordedAt: resolvedAt,
        persisted: true,
      });
      return row;
    };
    /** 指针行的写入（由 `record()` 通过 `submit` 回调，在子文件写入完成后调用）。 */
    const submit = () => writePointerRow(rootKey, reviewId, entry, pointerFields);
    return { submit };
  };

  /**
   * 把指针行登记进根会话内存窗口并排队写入根文件（design §8.5）。指针行不走 `admitRow` 准入，
   * 直接预留字节后登记到内存缓冲；根文件与子文件各自一条写链，共用写入队列与重试口径，
   * 根文件写失败只改指针行自身状态。
   */
  const writePointerRow = (rootKey, reviewId, entry, pointerFields) => {
    const rootSession = sessionOf(rootKey);
    if (rootSession.seen.has(reviewId)) {
      counters.duplicate += 1;
      return undefined;
    }
    const rootOrdinal = rootSession.ordinal + 1;
    rootSession.ordinal = rootOrdinal;
    rootSession.seen.add(reviewId);
    const rootRow = pointerFields();
    const rootMemory = { ...rootRow, persisted: false, ordinal: rootOrdinal };
    // 入队前先留出容量（§8.5 第 1 条）：按完整投影行估计字节预留；指针行无正文字段，内存行与落盘行同一内容。
    reserveBytes(rootMemory, estimateRowBytes(rootRow) + 1);
    rootSession.rows.push(rootMemory);
    rootSession.unpersisted.add(reviewId);
    rootSession.pending += 1;
    trimWindow(rootSession);
    const writeRoot = async () => {
      let rootAttempted = false;
      try {
        if (rootSession.loaded !== true) await loadSession(rootKey);
        if (rootSession.loaded !== true) {
          rootMemory.persisted = false;
          rootMemory.writeError = 'read-failed';
          rootMemory.writeState = 'not-appended';
          refreshUnpersisted(rootSession);
          degrade({ degraded: 'file-store-failed', sessionId: rootKey, reviewId, reason: 'read-failed' });
          return;
        }
        await retryUnpersisted(rootKey, rootSession, rootMemory);
        rootAttempted = true;
        const rootOutcome = await appendRow(rootKey, rootSession, rootRow, undefined, heldBytesOf(rootMemory));
        if (rootOutcome.state === 'written') {
          rootMemory.persisted = true;
          delete rootMemory.writeError;
          delete rootMemory.writeState;
          rootSession.persistedThrough.set(reviewId, rootOrdinal);
          pruneSupersededRows(rootSession, reviewId, rootOrdinal);
          releaseBytes(rootMemory);
          refreshUnpersisted(rootSession);
          scheduleSweep();
          return;
        }
        reserveBytes(rootMemory, rootOutcome.bytes ?? estimateRowBytes(rootRow));
        rootMemory.persisted = false;
        rootMemory.writeError = rootOutcome.error;
        rootMemory.writeState = rootOutcome.state;
        if (rootOutcome.state === 'uncertain' || rootOutcome.torn === true) markUncertain(rootMemory);
        refreshUnpersisted(rootSession);
        degrade({ degraded: 'file-store-failed', sessionId: rootKey, reviewId, reason: rootOutcome.error });
      } catch (error) {
        counters.writeFailed += 1;
        rootMemory.persisted = false;
        rootMemory.writeError = String(error?.message ?? error);
        if (rootAttempted) markUncertain(rootMemory);
        else rootMemory.writeState = 'not-appended';
        refreshUnpersisted(rootSession);
        degrade({ degraded: 'file-store-failed', sessionId: rootKey, reviewId, reason: rootMemory.writeError });
      }
    };
    const rootPrev = rootSession.chain;
    const rootChained = runWithFileWriteQueue(`${dir}/${rootKey}.jsonl`, () => rootPrev.then(writeRoot, writeRoot));
    const rootSettle = () => {
      rootSession.pending = Math.max(0, rootSession.pending - 1);
      queueSessionRetry(rootKey, rootSession);
      collectIdle({ settled: true });
    };
    rootSession.chain = rootChained.then(rootSettle, rootSettle);
    // 标记根会话有新排队的写链，flush() 据此再等一轮（指针行在子行写完后才登记）。
    rootSession.pointerPending = true;
    return rootChained;
  };

  const handle = {
    /**
     * 初始化：建目录、检测多写者。可重复调用。
     * @returns {Promise<{ok: boolean, multiWriter: boolean, reason?: string}>}
     */
    async init() {
      if (initialized !== null) return initialized;
      initialized = (async () => {
        try {
          await fs.mkdir(dir, { recursive: true });
        } catch (error) {
          degrade({ degraded: 'dir-unavailable', reason: String(error?.message ?? error) });
          return { ok: false, multiWriter: false, reason: String(error?.message ?? error) };
        }
        multiWriter = false;
        try {
          const text = await fs.readFile(writerFile(), 'utf8');
          const parsed = JSON.parse(text);
          if (Number.isSafeInteger(parsed?.pid) && parsed.pid !== process.pid && isPidAlive(parsed.pid)) {
            multiWriter = true;
            degrade({ degraded: 'multi-writer', reason: `pid ${parsed.pid}` });
          }
        } catch {
          // 没有写者标记或标记不可读：按单写者处理。
        }
        try {
          await fs.writeFile(writerFile(), JSON.stringify({ pid: process.pid, startedAt: now() }));
        } catch {
          // 标记写不进去只影响多写者检测。
        }
        return { ok: true, multiWriter };
      })();
      return initialized;
    },
    /**
     * 记录一行。永不 reject；返回是否已受理。普通重复行返回 `false`；同一 `(residualId, eventKind)`
     * 的残留更新行已交付时返回 `true`（摄取端幂等去重，登记表据此结束该事件）。
     *
     * `reviewId+kind` 去重，但 `streamExit`／`update:true` 的残留更新行可追加两次（初始
     * `unconfirmed` 与迟到 `exited-late`）；读取以最新行为准（design §7.4、§8.4、§8.5）。
     * @param {object} entry - 至少含 `sessionId`、`approvalId`、`kind`；可选 `callId`。
     */
    record(entry, onFailure) {
      const key = keyOf(entry?.sessionId);
      if (key === undefined || typeof entry?.approvalId !== 'string' || (entry.kind !== 'review' && entry.kind !== 'settle')) return Promise.resolve(false);
      const session = sessionOf(key);
      const reviewId = reviewIdOf(key, entry.callId, entry.kind, entry.approvalId);
      const residualKey = residualKeyOf(entry);
      if (residualKey !== undefined && session.residualEvents.has(residualKey)) {
        const pendingRow = session.residualPending.get(residualKey);
        if (pendingRow !== undefined && pendingRow.persisted === false) {
          return Promise.resolve(false);
        }
        counters.duplicate += 1;
        return Promise.resolve(true);
      }
      const isUpdate = entry.update === true || entry.streamExit?.status === 'exited-late';
      if (session.seen.has(reviewId) && isUpdate !== true) {
        counters.duplicate += 1;
        return Promise.resolve(false);
      }
      if (isUpdate === true) counters.updated += 1;
      session.seen.add(reviewId);
      if (residualKey !== undefined) rememberResidualKey(session, residualKey);
      const ordinal = session.ordinal + 1;
      session.ordinal = ordinal;
      const recordedAt = now();
      const row = { ...projectRow(entry), reviewId, sessionId: entry.sessionId, approvalId: entry.approvalId, recordedAt };
      // 内存先登记为未持久化；写成功后改为已持久化。正文字段在出口处理完成前不进入内存：
      // 此前内存行直接持有原文，当前进程的详情 RPC 会返回规则本应遮蔽的内容，即使磁盘已遮蔽。
      const memoryRow = { ...withholdOutletFields(row), persisted: false, ordinal };
      // 入队前先留出容量（§8.5 第 1 条「入队前先留出容量」）：按完整投影行估计字节预留（内存行暂不含正文字段，
      // 但写出时会有）；总量到限时先缩减本行可去掉的内容、再淘汰本实例其他未写行；都不放得下时本行不能暂存，
      // 不把原始全文挂在排队闭包里。
      reserveBytes(memoryRow, estimateRowBytes(row) + 1);
      const admitted = admitRow(session, memoryRow, row);
      if (admitted !== true) {
        // 本行不能暂存（§8.5 第 3 条「若全部已在写或单条基础行仍过大」）：按最终行计数并定位，再释放预留。
        recordLost('base', memoryRow, ['row']);
        session.ordinal -= 1;
        session.seen.delete(reviewId);
        if (residualKey !== undefined) session.residualPending.delete(residualKey);
        releaseBytes(memoryRow);
        counters.writeFailed += 1;
        degrade({ degraded: 'record-buffer-full', sessionId: key, reviewId, reason: admitted });
        return Promise.resolve(false);
      }
      session.rows.push(memoryRow);
      if (residualKey !== undefined) session.residualPending.set(residualKey, memoryRow);
      session.unpersisted.add(reviewId);
      // 排队即计入在途：清扫据此保护文件，不必等到真正开始写（交错窗口）。
      session.pending += 1;
      trimWindow(session);
      // 指针行（design §8.5）：被接管委派子代理的 review/settle 基础行在子会话文件写完后，同一次 record
      // 内再向根会话文件追加该行指针；补充行（update/streamExit）不写指针；根会话不能确认或等于自身时不写。
      const pointerPlan = pointerPlanOf(key, reviewId, entry);
      const runPointer = async () => {
        if (pointerPlan === undefined) return;
        // 指针行写入失败只影响自身（design §8.5）：不能让异常从写链冒出、阻塞子会话文件写入完成。
        try {
          await pointerPlan.submit();
        } catch {
          // 根文件写入链异常不改变子行结果。
        }
      };
      const run = async () => {
        let appendAttempted = false;
        try {
          // 先完成出口处理再读盘：详情在写入在途时可以返回不含正文字段的未持久化行，但不能因首次
          // 读取等待而把已经处理好的结构化字段（如 stages）漏成缺席。
          let redacted = await redactEntry(row);
          // 原文 `row` 随本闭包结束释放；若行在排队期间被缩减，落盘行同样只带缩减后的字段。
          if (Array.isArray(memoryRow.contentDropped) && memoryRow.contentDropped.length > 0) {
            redacted = dropFields(redacted, memoryRow.contentDropped);
          }
          // 内存行与落盘行取同一份处理结果。
          fillOutletFields(memoryRow, redacted);
          // 按实际序列化字节调整预留（出口处理可能改变长度）。
          reserveBytes(memoryRow, estimateRowBytes(redacted) + 1);
          // 首次写入先按实际读取判断末行是否撕裂；读失败（非 ENOENT）不盲目追加，
          // 未持久化行留在内存缓冲，待下一次写入或读取恢复后再落盘。没有尝试追加，按确认未追加处理。
          if (session.loaded !== true) {
            await loadSession(key);
          }
          if (session.loaded !== true) {
            memoryRow.persisted = false;
            memoryRow.writeError = 'read-failed';
            memoryRow.writeState = 'not-appended';
            refreshUnpersisted(session);
            degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: 'read-failed' });
            return false;
          }
          // 后续写入前先重试该会话此前的写失败行（design §8.5）；失败继续留在缓冲，不阻塞当前行。
          const retried = await retryUnpersisted(key, session, memoryRow);
          if (retried) scheduleSweep();
          appendAttempted = true;
          const outcome = await appendRow(key, session, redacted, onFailure, heldBytesOf(memoryRow));
          if (outcome.state === 'written') {
            memoryRow.persisted = true;
            delete memoryRow.writeError;
            delete memoryRow.writeState;
            if (residualKey !== undefined && session.residualPending.get(residualKey) === memoryRow) {
              session.residualPending.delete(residualKey);
            }
            session.persistedThrough.set(reviewId, ordinal);
            pruneSupersededRows(session, reviewId, ordinal);
            releaseBytes(memoryRow);
            refreshUnpersisted(session);
            scheduleSweep();
            return true;
          }
          memoryRow.persisted = false;
          memoryRow.writeError = outcome.error;
          memoryRow.writeState = outcome.state;
          if (outcome.state === 'uncertain' || outcome.torn === true) {
            // 结果不确定或分段中途失败：不重试，保留可读副本并按不确定计数（§8.5 第 4 条）。
            markUncertain(memoryRow);
          }
          refreshUnpersisted(session);
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: outcome.error });
        } catch (error) {
          counters.writeFailed += 1;
          memoryRow.persisted = false;
          memoryRow.writeError = String(error?.message ?? error);
          // 追加开始前出错（出口处理、首次读取）时一个字节都没写入，按确认未追加处理；追加开始后才能是不确定。
          if (appendAttempted) markUncertain(memoryRow);
          else memoryRow.writeState = 'not-appended';
          refreshUnpersisted(session);
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: memoryRow.writeError });
        }
        return false;
      };
      const priorChain = session.chain;
      const chained = runWithFileWriteQueue(`${dir}/${key}.jsonl`, () => priorChain.then(run, run));
      const settle = () => {
        session.pending = Math.max(0, session.pending - 1);
        queueSessionRetry(key, session);
        collectIdle({ settled: true });
      };
      session.chain = chained.then(settle, settle);
      // 指针行在子文件写入完成后（同一 `record()` 内）排队写入根文件；根会话写链独立，任一方向失败互不影响。
      if (pointerPlan !== undefined) {
        void chained.then(runPointer, () => runPointer()).catch(() => {});
      }
      return chained;
    },
    /**
     * 只设置读取类上限（design §9.2：`maxRecords`／`maxBytes` 读取时生效）。与 `reconfigure` 共享窗口收敛逻辑，
     * 但不安排清扫、不碰采集档、磁盘保留与出口处理：读取记录不是清扫的触发点。
     * @param {{maxRecords?: number, maxBytes?: number}} next
     */
    setReadLimits(next = {}) {
      applyReadLimits(next);
    },
    /**
     * 只设置磁盘保留参数（design §9.2：清扫时生效），不安排清扫。供装配方在每轮清扫前按当前设置刷新；
     * 设置保存后的重查仍走 `reconfigure`。
     * @param {{diskKeepSessions?: number, diskMaxBytes?: number}} next
     */
    setRetention(next = {}) {
      applyRetention(next);
    },
    /** 重配（设置保存后生效）。窗口缩小时立即收敛驻留行；放大时各登记项在下次读取按新窗口重放。任一保留维度打开时安排一次清扫。 */
    reconfigure(next = {}) {
      if (CAPTURES.includes(next.capture)) captureTier = next.capture;
      applyReadLimits(next);
      applyRetention(next);
      if (typeof next.redact === 'function') redact = next.redact;
      if (keepSessions > 0 || maxDiskBytes > 0) scheduleSweep();
    },
    /**
     * 会话结束回收（design §8.5）。写入静止且无未持久化行时立即释放该会话的内存视图
     * （`rows`／`seen`／缓存）；否则登记待释放，在该会话写链排空或清扫删除锁解除后执行。
     * 磁盘是事实源，释放后列表与详情从磁盘重放，不删除任何记录。可重复调用。
     * @param {string} sessionId
     * @returns {boolean} 调用后该会话是否已不在内存中（无登记或已释放）；false 表示待释放。
     */
    release(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return false;
      const entry = sessions.get(key);
      if (entry === undefined) return true;
      entry.releaseRequested = true;
      if (releasableNow(entry)) {
        evict(key);
        return true;
      }
      return false;
    },
    /** 列表（§8.6）：最近 `maxRecords` 个审批；读取失败不显示为空。三态完整度随结果给出。 */
    async list(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-session-id' };
      // 读取上限 maxRecords=0 时不读文件；只返回内存里尚未持久化的行，完整度按“没有读失败”报 complete。
      if (windowSize === 0) {
        const entry = sessions.get(key);
        const pairs = entry === undefined ? new Map() : pairsOf(entry);
        const rows = [...pairs.values()].map(listViewRow).filter((row) => row.unpersisted === true);
        return {
          status: 'ok',
          readState: 'complete',
          damagedLines: 0,
          tornLastLine: false,
          records: rows,
          hasUnpersisted: entry !== undefined && (entry.unpersisted.size > 0 || entry.rows.some((row) => row.persisted === false)),
        };
      }
      let entry = await loadSession(key);
      collectIdle();
      // 窗口放大后驻留行不够：按新窗口重放（已驻留的行保留，只补回窗口内的旧行）。
      if (entry.trimmed && entry.windowSize < windowSize) {
        entry.loaded = false;
        entry = await loadSession(key);
      }
      const pairs = pairsOf(entry);
      const rows = windowSize > 0 ? [...pairs.values()].slice(-windowSize).map(listViewRow) : [];
      // 首次读取失败不能显示为空列表（design §8.6）：读取失败与部分可读分开。
      const report = readReportOf(entry);
      return {
        ...report,
        records: rows,
        hasUnpersisted: entry.unpersisted.size > 0 || entry.rows.some((row) => row.persisted === false),
      };
    },
    /** 详情（§8.6）：窗口内没有时重读完整文件核对，区分 `not-found` 与 `failed`／`partial`；结果带三态与缺失项。 */
    async detail(sessionId, approvalId) {
      const key = keyOf(sessionId);
      if (key === undefined || typeof approvalId !== 'string' || approvalId.length === 0) return { status: 'failed', record: null, reason: 'invalid-arguments' };
      const entry = await loadSession(key);
      collectIdle();
      let pair = pairsOf(entry).get(approvalId);
      // 窗口外重读自行观察到的损坏：与登记项的读取事实合并后只用于本次响应。
      const observed = { damagedLines: 0, tornLastLine: false };
      if (pair === undefined) {
        // 目标不在窗口内：完整重读文件核对（不改窗口）；回读同样走出口规则。损坏行同样跳过并计数。
        try {
          const text = await fs.readFile(`${dir}/${key}.jsonl`, 'utf8');
          observed.tornLastLine = text.length > 0 && !text.endsWith('\n');
          const parsed = text.split('\n').map(parseLine);
          observed.damagedLines = parsed.filter((item) => item.corrupt).length;
          const rows = await Promise.all(parsed.filter((item) => item.row !== undefined).map((item) => redactEntry(normalizeRow(item.row))));
          const found = rows.filter((row) => approvalIdOf(row) === approvalId);
          if (found.length > 0) {
            pair = { approvalId };
            for (const row of found) {
              if (row.kind === 'settle') pair.settle = row;
              else if (row.kind === 'review') pair.review = row;
              else pair.legacy = row;
            }
          }
        } catch (error) {
          if (error?.code === 'ENOENT') return { status: 'not-found', record: null };
          return { status: 'failed', record: null, reason: `read-failed: ${String(error?.message ?? error)}`, readState: 'unreadable' };
        }
      }
      const report = readReportOf(entry, observed);
      if (pair === undefined) {
        // 整文件读到且无损坏才确认缺失；有损坏时这条审批可能就在损坏行里，不能确认。
        if (report.readState === 'complete') return { status: 'not-found', record: null };
        const { status, readState, damagedLines, tornLastLine } = report;
        return { status, readState, ...(readState === 'unreadable' ? {} : { damagedLines, tornLastLine }), record: null, reason: report.reason };
      }
      // 指针行（design §8.5、§8.6）：根文件里只有指针行时，按 `recordSessionId` 读子会话文件里的完整行；
      // 子文件不存在或读不到时按子文件那次读取的结果返回，不用指针行的列表投影拼详情。
      const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
      if (typeof merged.recordSessionId === 'string' && merged.recordSessionId.length > 0 && keyOf(merged.recordSessionId) !== undefined
        && keyOf(merged.recordSessionId) !== key) {
        const recordKey = keyOf(merged.recordSessionId);
        const subEntry = await loadSession(recordKey);
        collectIdle();
        let subPair = pairsOf(subEntry).get(approvalId);
        const subObserved = { damagedLines: 0, tornLastLine: false };
        if (subPair === undefined) {
          try {
            const text = await fs.readFile(`${dir}/${recordKey}.jsonl`, 'utf8');
            subObserved.tornLastLine = text.length > 0 && !text.endsWith('\n');
            const parsedText = text.split('\n').map(parseLine);
            subObserved.damagedLines = parsedText.filter((item) => item.corrupt).length;
            const rows = await Promise.all(parsedText.filter((item) => item.row !== undefined).map((item) => redactEntry(normalizeRow(item.row))));
            const found = rows.filter((row) => approvalIdOf(row) === approvalId);
            if (found.length > 0) {
              subPair = { approvalId };
              for (const row of found) {
                if (row.kind === 'settle') subPair.settle = row;
                else if (row.kind === 'review') subPair.review = row;
                else subPair.legacy = row;
              }
            }
          } catch (error) {
            if (error?.code === 'ENOENT') return { status: 'not-found', record: null, recordSessionId: merged.recordSessionId };
            return { status: 'failed', record: null, reason: `read-failed: ${String(error?.message ?? error)}`, readState: 'unreadable', recordSessionId: merged.recordSessionId };
          }
        }
        const subReport = readReportOf(subEntry, subObserved);
        if (subPair === undefined) {
          if (subReport.readState === 'complete') return { status: 'not-found', record: null, recordSessionId: merged.recordSessionId };
          const { status, readState, damagedLines, tornLastLine } = subReport;
          return { status, readState, ...(readState === 'unreadable' ? {} : { damagedLines, tornLastLine }), record: null, reason: subReport.reason, recordSessionId: merged.recordSessionId };
        }
        return {
          ...subReport,
          record: detailView(subPair, detailMaxBytes),
          missing: missingPartsOf(subPair, subReport.readState),
          recordSessionId: merged.recordSessionId,
        };
      }
      return {
        ...report,
        record: detailView(pair, detailMaxBytes),
        missing: missingPartsOf(pair, report.readState),
      };
    },
    /** 该会话是否有未持久化行。 */
    hasUnpersisted(sessionId) {
      const key = keyOf(sessionId);
      return key !== undefined && (sessionOf(key, false)?.unpersisted.size ?? 0) > 0;
    },
    /** 磁盘占用。 */
    async usage() {
      try {
        const names = await fs.readdir(dir);
        let bytes = 0;
        let files = 0;
        for (const name of names) {
          if (!name.endsWith('.jsonl')) continue;
          const info = await fs.stat(`${dir}/${name}`);
          bytes += info.size;
          files += 1;
        }
        return { bytes, files };
      } catch (error) {
        return { bytes: 0, files: 0, error: String(error?.message ?? error) };
      }
    },
    sweep,
    // 停用后仍允许已认领的追加完成，但旧实例不再按原配置清理磁盘。
    stopSweeping() {
      sweepingStopped = true;
      if (sweepTimer !== null) cancelTimer(sweepTimer);
      sweepTimer = null;
    },
    lastSweep: () => lastSweepReport,
    /**
     * 收尾：有界等待写入落定，回报未持久化数量。随后的清扫同样有界：目录 I/O 停顿时不再等待，
     * 清扫留在后台按原逻辑结束或留待下次启动，不让停用或重载卡在收尾上。
     */
    async flush({ waitMs = 2000 } = {}) {
      if (sweepTimer !== null) {
        cancelTimer(sweepTimer);
        sweepTimer = null;
      }
      const pending = [...sessions.values()].map((entry) => entry.chain);
      let timer;
      const bounded = new Promise((resolve) => {
        timer = scheduleTimer(resolve, waitMs);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.allSettled(pending), bounded]);
      } finally {
        cancelTimer(timer);
      }
      // 指针行在子行写完后才登记到根会话的写链：等根会话新排队的写链落定（一次刷新即可收回它们）。
      if ([...sessions.values()].some((entry) => entry.pointerPending === true)) {
        for (const entry of sessions.values()) entry.pointerPending = false;
        const refresh = [...sessions.values()].map((entry) => entry.chain);
        let timerRefresh;
        const boundedRefresh = new Promise((resolve) => {
          timerRefresh = scheduleTimer(resolve, waitMs);
          timerRefresh.unref?.();
        });
        try {
          await Promise.race([Promise.allSettled(refresh), boundedRefresh]);
        } finally {
          cancelTimer(timerRefresh);
        }
      }
      let unpersisted = 0;
      let sessionsAffected = 0;
      for (const entry of sessions.values()) {
        if (entry.unpersisted.size > 0) {
          unpersisted += entry.unpersisted.size;
          sessionsAffected += 1;
        }
      }
      let sweepTimer2;
      const sweepBounded = new Promise((resolve) => {
        sweepTimer2 = scheduleTimer(resolve, waitMs);
        sweepTimer2.unref?.();
      });
      try {
        await Promise.race([sweep(), sweepBounded]);
      } finally {
        cancelTimer(sweepTimer2);
      }
      // 暂存读数随停止报告交出（§8.5 第 5 条）：仍暂存、可能丢失与已经未能保留的内容分别给出，
      // 不用当前待写为零推断从未发生损失。
      return { ok: unpersisted === 0, unpersisted, sessions: sessionsAffected, records: recordBufferSnapshot(limits) };
    },
    /** 普通记录暂存读数（§8.5 第 5 条）：供 getState.delivery.records 与停用报告使用，只传有限摘要。 */
    bufferState: () => recordBufferSnapshot(limits),
    stats: () => ({
      ...counters,
      sessions: sessions.size,
      residentRows: [...sessions.values()].reduce((total, entry) => total + entry.rows.length, 0),
      persistedKeys: [...sessions.values()].reduce((total, entry) => total + entry.persistedThrough.size, 0),
      residentLimit,
      idleEvictMs: idleLimit,
      capture: captureTier,
      windowSize,
      keepSessions,
      maxDiskBytes,
      multiWriter,
      recordBuffer: recordBufferSnapshot(limits),
    }),
    get capture() {
      return captureTier;
    },
  };
  // 句柄被回收（运行时更替后旧实例不再被引用）时释放它仍占着的预留：旧实例的行确实存在时就占着总量（§8.5），
  // 但实例已丢不能再让虚拟占用永久计入。登记表本身随进程退出清空；测试用 resetRecordBuffer()。
  if (typeof FinalizationRegistry === 'function') RECORD_BUFFER_FINALIZERS.register(handle, ownerId);
  return handle;
}
