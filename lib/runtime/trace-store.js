/**
 * 审查记录存储（design §8.4、§8.5、§8.6；需求 §7）。
 *
 * 事实源是插件自有 JSONL：`<dir>/<sessionId>.jsonl`（生产由装配方注入 `$DSH_HOME/approve-for-me/reviews`），
 * 一行一个 JSON 对象，按 `reviewId+kind` 去重；每次审批写 `kind='review'`（结论与摘要，可能没有最终结果）
 * 与 `kind='settle'`（唯一最终结果与结算来源）两类行。不写宿主会话事件。
 *
 * - 写入：先入内存队列，再按会话串行异步追加。写失败时保留内存副本并标 `persisted=false`／`writeError`，
 *   界面显示未持久化；停止时尽力完成已有写入（有界等待）并回报可能丢失的未持久化数量。写失败不回滚审批。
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
 * - 损坏行：解析失败的行跳过并标「部分可读」，不覆盖原文件，不用其他会话补缺。读取结果按三态报告完整度
 *   （ISS-562）：`complete` 整文件读到且无损坏，某审批缺结算行即确认未记录；`partial` 读到但有损坏行或末行不全，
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

/** 采集档闭集。 */
export const CAPTURES = Object.freeze(['off', 'summary', 'full']);

/** 全文字段：仅 `capture=full` 且实际取得时写。 */
const FULL_FIELDS = Object.freeze(['prompt', 'input', 'reasoning', 'output']);

/** 读取时按 `maxBytes` 裁剪的字符串字段（§8.5：只影响显示）。 */
const CLIPPED_FIELDS = Object.freeze(['requestReason', 'toolArgsSummary', 'rationale', 'decisionReason', 'usedSummary', 'writeError', 'missingScope', 'unverifiedFact', ...FULL_FIELDS]);

/**
 * 写入前的摘要长度上限（ISS-668）：先按出口规则处理，再按此长度裁剪。记录里的参数摘要
 * 由完整命令文本构成，若在构成摘要时先截断，跨越截断点的敏感值只剩前缀，出口规则匹配
 * 不到，默认摘要与磁盘记录都会留下原文片段。
 */
const SUMMARY_WRITE_CHARS = 240;

/** 按字符（而非 UTF-8 字节）裁剪并加省略号，保持既有摘要的显示长度。 */
const clipChars = (text, maxChars) => (text.length <= maxChars ? text : `${Array.from(text).slice(0, maxChars).join('')}…`);

/** 按出口规则处理的正文字段（§8.1）：内存行、回读与落盘三处共用同一清单，只处理字符串。 */
const OUTLET_FIELDS = Object.freeze(['requestReason', 'toolArgsSummary', 'rationale', 'decisionReason', 'usedSummary', 'cwd', 'missingScope', 'unverifiedFact', ...FULL_FIELDS]);

/**
 * 对象型出口字段（ISS-651）：这些字段内部可能含读取失败原因、工具结果或停止摘要里的自由文本。
 * 顶层字符串的出口处理不覆盖它们；按字段递归处理字符串叶子，其余值保持原类型。
 * 白名单是记录 schema 的当前事实，新增对象字段时必须同步加入（测试断言覆盖）。
 */
const OUTLET_OBJECT_FIELDS = Object.freeze([
  'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'investigation', 'stages', 'limit', 'streamExit',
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
  'contextSources', 'contextOmissions', 'contextGaps', 'usedSummary', 'pendingInputs', 'investigation', 'stages',
  'estimatedInput', 'usage', 'finishReason', 'truncated', 'rationaleTruncated', 'providerWaitMs', 'executionTimeMs',
  // 故障定位事实（ISS-606）：本次真实字段、当时上限（含单位）、用量、来源与缺失项；失败码用于选原因句。
  'failureCode', 'limit',
  // 结算时单独保存规则原因或人工备注，按 decisionSource 区分，不覆盖模型理由。
  'decisionReason',
  // 规则拒绝的类别（需求 §6.4.5 第 622 行）：`hard`＝H1—H3 专项规则，`guard`＝已有模型允许建议
  // 但规则核对未通过。界面据此显示「专项规则」或「规则判断」并附规则原因，不把核对标成 H1—H3。
  'decisionRuleKind',
  'capture', 'prompt', 'input', 'reasoning', 'output',
  'escalation',
  // 存储字段（design §8.4）：`persisted` 在落盘成功后为 true；失败行只在内存中带 false/writeError。
  'persisted',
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
   * 会话登记项。`rows`／`seen` 只覆盖最近 `windowSize` 个审批（加上全部未持久化行），不再整文件驻留（ISS-593）；
   * `pending` 是尚未落定的写链段数，`lastTouchAt` 供空闲回收判断。`degraded`／`damagedLines`／`tornAtRead` 是最近一次
   * 读取观察到的完整度事实（ISS-562），与供追加补分隔用的 `torn` 分开。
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

  const sessionOf = (key, create = true) => {
    let entry = sessions.get(key);
    if (entry === undefined && create) {
      entry = { rows: [], seen: new Set(), unpersisted: new Set(), persistedThrough: new Map(), ordinal: 0, degraded: undefined, damagedLines: 0, tornAtRead: false, loaded: false, loading: null, chain: Promise.resolve(), lastWriteAt: 0, writing: false, torn: false, pending: 0, lastTouchAt: now(), trimmed: false, windowSize: 0, deleting: false, deleted: null, resolveDeleted: null, fileGeneration: 0, releaseRequested: false, residualEvents: new Set(), residualOrder: [], residualPending: new Map() };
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
   * 删除锁（相关缺陷）：清扫删某会话文件期间，该会话的新写入在 `appendRow` 里等删除结束再追加，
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
   * 消费时点的出口规则处理（相关缺陷），不改写磁盘。本进程已登记的行以内存为准，不重复登记。
   *
   * 读失败不缓存（ISS-562 重读恢复）：除「文件不存在」外，读不到的登记项不标 `loaded`，下一次读取重试；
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
   * 空闲会话回收（ISS-593）：没有在途写入、没有未持久化行的登记项只是磁盘的缓存，可随时丢弃并在下次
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
   * 命中时也必须保持原值，否则详情中的 Typert 枚举校验会失败，客户端也无法判断状态
   * （ISS-651）。停止摘要的 `method`／`direct`／`descendants`／`outcome` 是闭集码，同样保持原值；
   * 同一摘要里的 `reason` 不在此列，它按自由文本处理。
   */
  const STABLE_VALUE_KEYS = new Set(['key', 'code', 'kind', 'role', 'sessionId', 'status', 'stage', 'adjustable', 'method', 'direct', 'descendants', 'outcome']);

  /**
   * 对象字段递归处理（ISS-651）：数组与普通对象逐项/逐键处理，自由文本叶子调用出口规则；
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

  /** 摘要显示长度裁剪（ISS-668）：只在出口规则处理之后调用，先遮后截。 */
  const clipSummary = (row) => {
    if (typeof row?.toolArgsSummary !== 'string') return row;
    const clipped = clipChars(row.toolArgsSummary, SUMMARY_WRITE_CHARS);
    return clipped === row.toolArgsSummary ? row : { ...row, toolArgsSummary: clipped };
  };

  /** 出口处理：字符串字段直接处理；对象字段递归处理，失败字段换固定占位。 */
  const redactEntry = async (row) => {
    if (typeof redact !== 'function') return clipSummary(row);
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
        // 对象字段的严格 schema 不是字符串；遍历失败时删掉该字段，其余基础结果保留
        //（ISS-651）。客户端看到字段缺席，而不是类型错误的占位字符串。
        delete out[field];
      }
    }
    // 摘要的显示长度在出口规则之后裁剪（ISS-668）：先遮后截，跨界敏感值不会只剩原文前缀。
    return clipSummary(out);
  };

  /**
   * 内存行的出口纪律（相关缺陷、ISS-651）：记录先把正文字段与对象字段留空登记，链内按消费时点规则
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
      for (const field of ['rationale', 'usedSummary', 'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'investigation', 'stages', 'estimatedInput', 'usage', 'finishReason', 'providerWaitMs', 'toolArgsSummary', 'requestReason']) delete out[field];
    }
    return out;
  };

  /** 追加一行到会话文件（串行队列内执行）。写失败：保留内存副本并标未持久化。 */
  const appendRow = async (key, entry, row) => {
    // 清扫正在删这个会话的文件：等它删完再写，新记录进新文件，不随旧文件一起消失（相关缺陷）。
    while (entry.deleting === true) await entry.deleted;
    entry.writing = true;
    const path = `${dir}/${key}.jsonl`;
    try {
      // 全新 home 的首条记录可能早于异步 init；追加前自行保证目录存在，避免首条 ENOENT 丢行。
      await fs.mkdir(dir, { recursive: true });
      if (entry.torn) {
        // 末行撕裂：追加前先补换行分隔，残迹留在原处不覆盖。
        await fs.appendFile(path, '\n');
        entry.torn = false;
      }
      await fs.appendFile(path, `${JSON.stringify(row)}\n`, 'utf8');
      entry.lastWriteAt = now();
      counters.written += 1;
      return true;
    } catch (error) {
      counters.writeFailed += 1;
      return String(error?.message ?? error);
    } finally {
      entry.writing = false;
    }
  };

  /** 以行级 `persisted=false` 标记重算会话的未持久化键集（同一 reviewId 的更新行可能有多条未持久化）。 */
  const refreshUnpersisted = (entry) => {
    entry.unpersisted.clear();
    for (const row of entry.rows) {
      if (row.persisted === false) entry.unpersisted.add(row.reviewId);
    }
    // persistedThrough 只服务于“旧失败行是否已被更晚持久化行取代”；没有未持久化行的键不再需要，
    // 否则长会话每写一条记录就多一个 Map 项，违背 ISS-593 的驻留承诺。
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
      }
    }
  };

  /**
   * 已受理但写失败的残留更新行重试（design §7.4）：同一 `(residualId, eventKind)` 的重试不新增内存行，
   * 由登记表保留 claim 后调用；仍失败返回 false，成功返回 true。
   */
  const retryPendingResidual = (key, entry, residualKey, memoryRow) => {
    entry.pending += 1;
    const run = async () => {
      try {
        if (entry.loaded !== true) await loadSession(key);
        if (entry.loaded !== true) {
          memoryRow.persisted = false;
          memoryRow.writeError = 'read-failed';
          refreshUnpersisted(entry);
          return false;
        }
        if (!entry.rows.includes(memoryRow)) {
          entry.residualPending.delete(residualKey);
          return true;
        }
        await retryUnpersisted(key, entry, undefined);
        refreshUnpersisted(entry);
        if (memoryRow.persisted === true) {
          entry.residualPending.delete(residualKey);
          return true;
        }
        return false;
      } catch (error) {
        counters.writeFailed += 1;
        memoryRow.persisted = false;
        memoryRow.writeError = String(error?.message ?? error);
        refreshUnpersisted(entry);
        degrade({ degraded: 'file-store-failed', sessionId: key, reviewId: memoryRow.reviewId, reason: memoryRow.writeError });
        return false;
      }
    };
    const priorChain = entry.chain;
    const chained = runWithFileWriteQueue(`${dir}/${key}.jsonl`, () => priorChain.then(run, run));
    entry.chain = chained.then(() => {
      entry.pending -= 1;
      collectIdle({ settled: true });
    }, () => {
      entry.pending -= 1;
      collectIdle({ settled: true });
    });
    return chained;
  };

  /**
   * 写失败行的最小重试（design §8.5「每次后续写入前重试」）：按行顺序重试该会话此前的未持久化行。
   * 成功即改为已持久化；失败继续留在缓冲并更新 `writeError`。只重试已处理的记录对象，不重新读取原文，
   * 也不因重试失败丢弃当前行。
   */
  const retryUnpersisted = async (key, entry, currentRow) => {
    // 只重试“确实尝试过并失败”的行：排队但尚未执行的后续行没有 writeError，不能在这里提前写盘，
    // 否则正常 review+settle 会多写一条缺摘要的行（ISS-599/§8.5）。
    const rows = entry.rows.filter((row) => row !== currentRow && row.persisted === false && row.writeError !== undefined);
    for (const row of rows) {
      // 同 reviewId+kind 已有更晚的持久化行时，旧失败行已被取代：写入只能追加，再补写旧行会让
      // 重启/ release 后按最新行读取时退回旧状态（design §8.4）。用跨窗口的 ordinal 判断，不能只看
      // 当前内存窗口——maxRecords=0/1 或缩窗会把已持久化的更新行移出窗口，但它的序号仍在。
      const index = entry.rows.indexOf(row);
      const persistedOrdinal = entry.persistedThrough.get(row.reviewId);
      const superseded = persistedOrdinal !== undefined && typeof row.ordinal === 'number' && persistedOrdinal > row.ordinal;
      if (superseded) {
        if (index >= 0) entry.rows.splice(index, 1);
        continue;
      }
      const retryRow = { ...row, persisted: true };
      delete retryRow.writeError;
      const failure = await appendRow(key, entry, retryRow);
      if (failure === true) {
        row.persisted = true;
        delete row.writeError;
        if (typeof row.ordinal === 'number') entry.persistedThrough.set(row.reviewId, row.ordinal);
        pruneSupersededRows(entry, row.reviewId, row.ordinal);
      } else {
        row.writeError = failure;
      }
    }
    refreshUnpersisted(entry);
  };

  /**
   * 清扫（design §8.5）。两个维度为 0 时都不清扫；只删已结束、最久未写入的文件。
   *
   * 与写入交错（相关缺陷）：扫描时的保护判定不是删除依据——每删一个文件前都加删除锁并复核登记项是否在扫描后
   * 重新开始写入（新排队、正在写或 `lastWriteAt` 推进）且重新 `stat` 比对大小与 mtime，有任何变化就跳过；
   * 锁后到达的写入等删除结束再追加，新记录进新文件。保护期挡住清扫而仍超量时安排闲后重查（按最早到期的
   * 保护时刻），没有后续写入也能收敛。
   *
   * 开始前先经 `beforeSweep` 刷新保留参数（design §9.2「清扫时生效」）：写入完成、会话结束、保护到期重查与停止收尾
   * 触发的每一轮都按当时的设置判断两个维度，设置页把维度改回 `0` 后不会再按旧值删除（相关缺陷）。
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
            const rewritten = current.pending > 0 || current.writing === true || current.lastWriteAt >= at;
            // 队首复核登记表：扫描后才到达的残留交付事件或停用转存的保留位同样保护该文件（design §8.5）。
            if (registryHolds(registryHeldSessions(), file.key)) return 'protected';
            let latest;
            try {
              latest = await fs.stat(file.path);
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
              return 'missing';
            }
            if (rewritten || latest.size !== file.size || latest.mtimeMs !== file.mtimeMs) return 'protected';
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
    return row;
  };

  const detailView = (pair, maxFieldBytes) => {
    const merged = pair.legacy ?? mergePair(pair.review, pair.settle);
    const row = listViewRow(pair);
    const detailFields = [
      'stage', 'stages', 'attempts', 'investigation', 'contextSources', 'contextOmissions', 'contextGaps', 'pendingInputs', 'usedSummary',
      'requestedProvider', 'requestedModel', 'actualProvider', 'actualModel', 'routeLayer', 'fallbackReason', 'modelSource', 'fallbackRecovery',
      'estimatedInput', 'executionTimeMs', 'usage', 'finishReason', 'truncated', 'rationaleTruncated', 'providerWaitMs', 'capture', 'persisted', 'writeError', 'recordedAt', 'schemaVersion', 'rationale', 'rationaleSource', 'decisionReason', 'decisionRuleKind', 'missingScope', 'unverifiedFact',
      'preset', 'delegationDepth', 'cwd', 'cwdKnown', 'shareReads', 'requestReason', 'toolArgsSummary', 'callId', 'reviewId', 'failureStage', 'failureCode', 'limit', 'decisionSource', 'streamExit', 'residualId',
    ];
    for (const field of detailFields) {
      if (merged[field] === undefined) continue;
      const value = merged[field];
      row[field] = typeof value === 'string' && CLIPPED_FIELDS.includes(field) ? clipText(value, maxFieldBytes) : value;
    }
    if (merged.capture === 'full' || captureTier === 'full') {
      for (const field of FULL_FIELDS) if (typeof merged[field] === 'string' && merged[field].length > 0) row[field] = clipText(merged[field], maxFieldBytes);
    }
    if (pair.legacy !== undefined) row.legacy = true;
    return row;
  };

  /**
   * 读取完整度报告（ISS-562）。三态判据：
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
   * 该审批里缺席、且因读取不完整而无法确认是否记过的部分（ISS-562）。只有 `partial`／`unreadable` 下缺席才是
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

  return {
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
    record(entry) {
      const key = keyOf(entry?.sessionId);
      if (key === undefined || typeof entry?.approvalId !== 'string' || (entry.kind !== 'review' && entry.kind !== 'settle')) return Promise.resolve(false);
      const session = sessionOf(key);
      const reviewId = reviewIdOf(key, entry.callId, entry.kind, entry.approvalId);
      const residualKey = residualKeyOf(entry);
      if (residualKey !== undefined && session.residualEvents.has(residualKey)) {
        const pendingRow = session.residualPending.get(residualKey);
        if (pendingRow !== undefined && pendingRow.persisted === false) {
          return retryPendingResidual(key, session, residualKey, pendingRow);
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
      // 内存先登记为未持久化；写成功后改为已持久化。正文字段在出口处理完成前不进入内存（相关缺陷）：
      // 此前内存行直接持有原文，当前进程的详情 RPC 会返回规则本应遮蔽的内容，即使磁盘已遮蔽。
      const memoryRow = { ...withholdOutletFields(row), persisted: false, ordinal };
      session.rows.push(memoryRow);
      if (residualKey !== undefined) session.residualPending.set(residualKey, memoryRow);
      session.unpersisted.add(reviewId);
      // 排队即计入在途：清扫据此保护文件，不必等到真正开始写（交错窗口）。
      session.pending += 1;
      trimWindow(session);
      const run = async () => {
        try {
          // 先完成出口处理再读盘：详情在写入在途时可以返回不含正文字段的未持久化行，但不能因首次
          // 读取等待而把已经处理好的结构化字段（如 stages）漏成缺席。
          const redacted = await redactEntry(row);
          // 内存行与落盘行取同一份处理结果；原文 `row` 随本闭包结束释放。
          fillOutletFields(memoryRow, redacted);
          // ISS-680：首次写入先按实际读取判断末行是否撕裂；读失败（非 ENOENT）不盲目追加，
          // 未持久化行留在内存缓冲，待下一次写入或读取恢复后再落盘。
          if (session.loaded !== true) {
            await loadSession(key);
          }
          if (session.loaded !== true) {
            const reason = 'read-failed';
            memoryRow.persisted = false;
            memoryRow.writeError = reason;
            refreshUnpersisted(session);
            degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason });
            return false;
          }
          // 后续写入前先重试该会话此前的写失败行（design §8.5）；失败继续留在缓冲，不阻塞当前行。
          await retryUnpersisted(key, session, memoryRow);
          const failure = await appendRow(key, session, redacted);
          if (failure === true) {
            memoryRow.persisted = true;
            delete memoryRow.writeError;
            if (residualKey !== undefined && session.residualPending.get(residualKey) === memoryRow) {
              session.residualPending.delete(residualKey);
            }
            session.persistedThrough.set(reviewId, ordinal);
            pruneSupersededRows(session, reviewId, ordinal);
            refreshUnpersisted(session);
            scheduleSweep();
            return true;
          }
          memoryRow.persisted = false;
          memoryRow.writeError = failure;
          refreshUnpersisted(session);
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: failure });
        } catch (error) {
          counters.writeFailed += 1;
          memoryRow.persisted = false;
          memoryRow.writeError = String(error?.message ?? error);
          refreshUnpersisted(session);
          degrade({ degraded: 'file-store-failed', sessionId: key, reviewId, reason: memoryRow.writeError });
        }
        return false;
      };
      const priorChain = session.chain;
      const chained = runWithFileWriteQueue(`${dir}/${key}.jsonl`, () => priorChain.then(run, run));
      session.chain = chained.then(() => {
        session.pending -= 1;
        collectIdle({ settled: true });
      }, () => {
        session.pending -= 1;
        collectIdle({ settled: true });
      });
      return chained;
    },
    /**
     * 只设置读取类上限（design §9.2：`maxRecords`／`maxBytes` 读取时生效）。与 `reconfigure` 共享窗口收敛逻辑，
     * 但不安排清扫、不碰采集档、磁盘保留与出口处理：读取记录不是清扫的触发点（相关缺陷）。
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
     * 会话结束回收（design §8.5；ISS-593）。写入静止且无未持久化行时立即释放该会话的内存视图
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
    /** 列表（§8.6）：最近 `maxRecords` 个审批；读取失败不显示为空。三态完整度随结果给出（ISS-562）。 */
    async list(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-session-id' };
      // ISS-666：读取上限 maxRecords=0 时不读文件；只返回内存里尚未持久化的行，完整度按“没有读失败”报 complete。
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
    /** 详情（§8.6）：窗口内没有时重读完整文件核对，区分 `not-found` 与 `failed`／`partial`；结果带三态与缺失项（ISS-562）。 */
    async detail(sessionId, approvalId) {
      const key = keyOf(sessionId);
      if (key === undefined || typeof approvalId !== 'string' || approvalId.length === 0) return { status: 'failed', record: null, reason: 'invalid-arguments' };
      const entry = await loadSession(key);
      collectIdle();
      let pair = pairsOf(entry).get(approvalId);
      // 窗口外重读自行观察到的损坏：与登记项的读取事实合并后只用于本次响应。
      const observed = { damagedLines: 0, tornLastLine: false };
      if (pair === undefined) {
        // 目标不在窗口内：完整重读文件核对（不改窗口）；回读同样走出口规则（相关缺陷）。损坏行同样跳过并计数。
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
    lastSweep: () => lastSweepReport,
    /**
     * 收尾：有界等待写入落定，回报未持久化数量。随后的清扫同样有界（ISS-621）：目录 I/O 停顿时不再等待，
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
      return { ok: unpersisted === 0, unpersisted, sessions: sessionsAffected };
    },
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
    }),
    get capture() {
      return captureTier;
    },
  };
}
