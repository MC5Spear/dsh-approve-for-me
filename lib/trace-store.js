/**
 * dsh-approve-for-me — 审查记录的存储与查询（design §8.3「自有存储与保留」）。
 *
 * 事实源是插件自有 JSONL：`$DSH_HOME/approve-for-me/reviews/<sessionId>.jsonl`（DSH_HOME 优先、
 * 缺省回落 `~/.dsh`；生产由 index 的 reviewsDir 注入），一行一条 JSON；
 * 内存只维护「回读窗口」（每会话最近 `maxRecords` 条）。不写会话事件：宿主的持久化读路径拒绝
 * 未标 `ignorable` 的未知事件类型，自造事件会让该会话在重启后读不出来（design §6.3／§8.5，不写会话事件）。
 *
 * 本模块承接的六类边界（归纳自 design §8.2／§8.3／§8.5，逐条落实）：
 * - 事实源：JSONL 唯一；`maxRecords` 是回读窗口，不是磁盘保留量——磁盘保留由按会话分片 +
 *   单文件行数上限（`maxRecords × 4`，超限重写只留窗口）控制。
 * - 重启可见性：首次访问某会话时从 JSONL 重放窗口；文件缺失按空处理；末行撕裂（写方被打断的
 *   短写残迹）跳过该行并审计一行、撕裂后的首次追加前补写换行分隔，中部坏行只丢该行，都不抛错。
 * - `reviewId` 稳定：`${sessionId}:${callId ?? '-'}:${kind}:${approvalId}`（design §8.3）。
 *   `kind` 与审批实例 id 都进主键：审查记录与结算记录不互撞，同一审批同类记录只一条（去重键即 reviewId）。
 *   审批实例 id（approvalId）由 gate 在应答者入口生成（先于接管判定），任何产生记录的路径都持有。
 *   旧格式行（无 `kind` 与 `approvalId` 字段，第三段是审批事件序号或开始时刻）按字段缺失判定：
 *   读取路径按自身 reviewId 合成 approvalId、独立成行、不合并、不写回磁盘（design §8.3 旧格式行兼容）。
 * - 并发写：每会话一条串行写队列（Promise 链），同一时刻只有一个 append 在飞；不做锁、不做跨进程协调。
 * - 会话分叉归属：文件名＝会话 id，分叉会话读自己的（初始为空）文件，不做分叉继承。
 * - 键约束（根内）：会话键归一后必须是安全单段文件名——含分隔符／冒号／控制字符或
 *   `.`／`..` 的键，读取与写入两个方向都按无数据／拒绝处理，不越出记录根。
 * - 清理与降级：行数超限重写留窗口；`reviews/` 文件数超 `maxSessions` 删最旧；读失败返回
 *   空列表并审计一行；写失败不抛给调用方（记录留在内存窗口，审批不回滚）并审计一行。
 *   **双实例共享同一目录不受支持**：轮转（整文件重写）只在「本进程是唯一写者」的前提下安全。
 * @module dsh-approve-for-me/trace-store
 */
import { appendFile, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 单文件行数上限相对窗口的倍数（design §8.3「事实源」：`maxRecords × 4`）。 */
export const LINE_CAP_FACTOR = 4;

/** `capture` 缺省档（与 `ui.trace.capture` 的 schema 默认一致）。 */
export const DEFAULT_CAPTURE = 'summary';

/** 每会话回读窗口缺省大小（与 `ui.trace.maxRecords` 的默认一致）。 */
export const DEFAULT_MAX_RECORDS = 200;

/** `full` 档单字段字节上限缺省值（与 `ui.trace.maxBytes` 的默认一致）。 */
export const DEFAULT_MAX_BYTES = 8192;

/** `reviews/` 下会话文件数缺省上限。 */
export const DEFAULT_MAX_SESSIONS = 50;

/** 摘要字段（design §8.2 摘要字段词汇表）：产品字段白名单，不依赖 `capture`，恒落盘。
 *  存储行另含存储内部字段（行主键 reviewId、会话键、落盘时刻 recordedAt），不进产品投影。 */
const SUMMARY_FIELDS = Object.freeze([
  'kind',
  'approvalId',
  'callId',
  'toolName',
  'origin',
  'escalation',
  'preset',
  'startedAt',
  'endedAt',
  'queueMs',
  'reviewMs',
  'humanWaitMs',
  'decision',
  'outcome',
  'source',
  'stage',
  'model',
  'effort',
  'layer',
  'tokens',
  'attempts',
  'reason',
  'risk',
  'auth',
  'fieldsDefaulted',
  'subject',
  'evidence',
  'trusted',
  // 待处理输入分节摘要（design §3.2.2 queue 行）：竞速窗口撤销的复盘面（与 trusted 同管线）。
  'pending',
  'backfill',
  // 默认摘要的可复盘投影（design §8.2 摘要字段合同；requirements §7.1/§9「来源、轮次、
  // 授权模式、查询覆盖与允许前复核在默认摘要可核对」——默认档记录的定位是复盘合同本身）：
  // 来源轮次概要、授权模式、依据结论（refs 落逐条身份绑定，旧计数形态只按旧记录兼容读取）、
  // 取证查询观测、按 scope 聚合的查询覆盖、材料范围与结算检查投影、账本用量摘要与允许前
  // 复核结论——标识、计数与枚举为主（excerpt／查询词先脱敏再按固定字节界截断），不依赖
  // capture 档、恒落盘，不受 4096 单条文本预算约束。
  'evidenceSources',
  'authorizationMode',
  'authorizationBasis',
  // designated 结算再核结果（design §4.5 步骤 4／§8.2 designatedRecheck 接口形状）：
  // {allPassed, perToken:[{token, passed, reason, anchoredBy}]}（anchoredBy＝关联来源，
  // 旧记录缺字段按 model 兼容解释）——恒落盘（标识与枚举为主，无正文）。
  'designatedRecheck',
  'evidenceQueries',
  'evidenceQueriesOmitted',
  'coverage',
  'materialScope',
  'settlementChecks',
  'budgetUsage',
  'revalidated',
  'revalidateBaseline',
  'revalidateFailed',
  'probes',
  'tools',
  'capture',
  'degraded',
  'configTag',
  'policyTag',
  'truncated',
]);

/** 详情字段：仅 `capture=full` 落盘（先脱敏、再按 `maxBytes` 截断）。 */
const DETAIL_FIELDS = Object.freeze(['prompt', 'input', 'reasoning', 'output']);

/**
 * 归一化会话 id：去掉单层 `session-` 前缀，`session-<uuid>` 与 `<uuid>` 指向同一文件
 * （客户端带前缀、宿主不带，与 `lib/session-store.js` 同一套归一化）。
 *
 * 归一结果必须是安全单段文件名（根内约束）：含路径分隔符（`/` 与 `\`）、冒号（盘符
 * 与 NTFS 备用流都会借道冒号）、C0 控制字符，或整体为 `.`／`..` 的键返回 `undefined`。
 * 这类键经 `join(root, …)` 拼文件名会越出记录根（`..` 段被路径规范化消化）或指向非预期
 * 对象；各入口把 `undefined` 按「无数据／拒绝写入」处理，读取与写入两个方向同时被拒。
 * 校验在归一化之后执行，`session-../x` 一类带前缀的穿越同样被拦；正常会话 id
 * （uuid 等单段形态）不受影响。
 * @param {unknown} sessionId - 会话 id。
 * @returns {string | undefined} 文件键；空值或越出记录根的形态返回 `undefined`。
 */
function keyOf(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  const text = sessionId.trim();
  if (text.length === 0) return undefined;
  const prefix = 'session-';
  const key = text.startsWith(prefix) && text.length > prefix.length ? text.slice(prefix.length) : text;
  const unsafe =
    key === '.' ||
    key === '..' ||
    key.includes('/') ||
    key.includes('\\') ||
    key.includes(':') ||
    /[\u0000-\u001f]/.test(key);
  return unsafe ? undefined : key;
}

/**
 * 组装 reviewId：`${sessionId}:${callId ?? '-'}:${kind}:${approvalId}`（design §8.3 存储行主键）。
 * `kind` 进键让审查记录（`review`）与结算记录（`settle`）不互撞；`approvalId` 进键保证同一审批
 * 同类记录只一条（去重键即 reviewId）。`approvalId` 缺失时回退 `startedAt`（毫秒数字串），
 * 只出现在未接线的旧路径上。
 * @param {string} sessionId - 会话 id（归一化后，作文件键与 id 首段）。
 * @param {string | null | undefined} callId - 工具调用 id；缺失用 `-`。
 * @param {string} kind - 存储行类别（`review` / `settle`）。
 * @param {string | number | null | undefined} approvalId - 审批实例 id；缺失回退 `startedAt`。
 * @param {number} [startedAt] - `approvalId` 缺失时的回退键（整数毫秒）。
 * @returns {string} reviewId。
 */
export function reviewIdOf(sessionId, callId, kind, approvalId, startedAt = 0) {
  const call = typeof callId === 'string' && callId.length > 0 ? callId : '-';
  const tail =
    approvalId !== undefined && approvalId !== null && approvalId !== '' ? String(approvalId) : String(startedAt);
  return `${sessionId}:${call}:${kind}:${tail}`;
}

/**
 * 判定一行是否旧格式并合成其审批实例 id（design §8.3 旧格式行兼容）：按**字段缺失**判定
 * （无 `kind` 与 `approvalId` 即旧格式，不按 reviewId 的段数或第三段含义识别——旧记录的
 * 第三段可能是审批事件序号，也可能是开始时刻）。合成 `approvalId` 取该行自身 `reviewId`
 * 全文，仅读取时使用、不落盘。
 * @param {object} row - 存储行。
 * @returns {boolean} 是否旧格式行。
 */
function isLegacyRow(row) {
  return row?.kind === undefined && row?.approvalId === undefined;
}

/**
 * 按字节上限截断文本（design §8.2 落盘裁剪合同）：判定看**切割点右侧**字节是否 UTF-8 后续
 * 字节（10xxxxxx）——右侧是后续字节＝切点落在多字节字符内部，退过后续字节再越过首字节、
 * 回到前一完整边界；右侧不是后续字节（含预算恰落在字符完整结束处，右侧是下一字符首字节）
 * ＝切点已是完整边界，保留该字符不误退。放不下首个多字节字符时结果为空串、仍置 `truncated`；
 * 切入内部放弃整字符、不产出替换字符；ASCII 与多字节混排逐字节判定无特判。结果实际字节数
 * 不超预算，`truncated` 只在真实截断为真（预算未超时原文原样）。
 * @param {string} text - 原文（已脱敏）。
 * @param {number} maxBytes - 字节上限。
 * @returns {{text: string, truncated: boolean}} 截断结果。
 */
function clampText(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = Math.min(maxBytes, bytes.length);
  if ((bytes[end] & 0xc0) === 0x80) {
    // 退过切点右侧字符的后续字节，再退其首字节：落到前一完整字符边界。
    while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * 创建审查记录存储。
 *
 * `record` 返回的 Promise 永不 reject：写失败按「记录留在内存 + 一行降级审计」处理，
 * 调用方（审批主流程）不感知存储问题。
 * @param {object} [options] - 选项。
 * @param {string} [options.dir] - JSONL 根目录；缺省 `~/.dsh/approve-for-me/reviews`（测试注入临时目录）。
 * @param {'off' | 'summary' | 'full'} [options.capture] - 采集档；`off`/`summary` 只落摘要字段，`full` 另落详情全文。
 * @param {number} [options.maxRecords] - 每会话回读窗口大小，默认 200；磁盘行数上限＝它 × 4。
 * @param {number} [options.maxBytes] - `full` 档单字段字节上限，超出截断并置 `truncated`。
 * @param {number} [options.maxSessions] - `reviews/` 下会话文件数上限，超限删最旧，默认 50。
 * @param {(text: string) => string | Promise<string>} [options.redact] - 详情字段的脱敏函数
 *   （截断前套用，每次整形现读——记录出口按消费时点生效清单脱敏）；同步返回与 Promise 都收，
 *   Promise 在该会话的串行写队列任务体内等待，注入拒绝时该字段换固定占位（不落未脱敏原文、
 *   不丢整条记录）。可经 `reconfigure` 换发（传入函数即替换、不传保持）。
 * @param {() => number} [options.now] - 时间源（毫秒），默认 `Date.now`。
 * @param {(fields: {phase: string, action: string, source: string, degraded: string, sessionId?: string, reviewId?: string, reason: string}) => void} [options.onDegrade]
 *   - 降级回调（一行审计）；`degraded` 取 `read-failed` | `torn-line` | `file-store-failed`。
 * @returns {{record: (entry: object) => Promise<boolean>, reconfigure: (options: {capture?: unknown, maxRecords?: unknown, maxBytes?: unknown, redact?: (text: string) => string | Promise<string>}) => void, list: (sessionId: string) => object[], approval: (sessionId: string, approvalId: string) => ({review?: object, settle?: object, legacy?: object} | null), degraded: (sessionId: string) => boolean, writeFailed: (sessionId: string) => boolean, flush: () => Promise<void>}} 存储实例。
 */
export function createTraceStore({
  dir,
  capture = DEFAULT_CAPTURE,
  maxRecords = DEFAULT_MAX_RECORDS,
  maxBytes = DEFAULT_MAX_BYTES,
  maxSessions = DEFAULT_MAX_SESSIONS,
  redact,
  now = Date.now,
  onDegrade,
} = {}) {
  const root = typeof dir === 'string' && dir.length > 0 ? dir : join(homedir(), '.dsh', 'approve-for-me', 'reviews');
  // 采集档与窗口派生值为可重配项（reconfigure 原地重配）：整形与写入路径每次现读，热改即时生效。
  let captureLevel = capture;
  let limit = Number.isFinite(maxRecords) && maxRecords > 0 ? Math.floor(maxRecords) : DEFAULT_MAX_RECORDS;
  let byteLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_BYTES;
  const sessionLimit =
    Number.isFinite(maxSessions) && maxSessions > 0 ? Math.floor(maxSessions) : DEFAULT_MAX_SESSIONS;
  let lineCap = limit * LINE_CAP_FACTOR;
  // 脱敏读取器是可重配项（reconfigure 传入即换发）：整形路径每次现读 redactReader——
  // 记录出口按消费时点生效清单脱敏，不冻结构造时清单。
  let redactReader = redact;

  /** 会话键 → 窗口记录数组（旧在前）；内存环只是 JSONL 的回读窗口。 */
  const windows = new Map();
  /** 会话键 → 文件当前行数；重写成功后回落到窗口大小。 */
  const lineCounts = new Map();
  /** 已完成首次重放的会话键；读失败也标记，避免每次查询都重复失败与审计。 */
  const loadedKeys = new Set();
  /** 重放时发现末行撕裂的会话键；下次追加前先补一个换行，避免新记录粘进残行。 */
  const tornTails = new Set();
  /**
   * 读取处于降级的会话键（design §8.3）：重放时读失败或末行撕裂即置位——窗口可能不完整，
   * 页面据此提示「列表可能不完整」；整文件重写成功（撕裂残迹一并消掉）后清除。文件缺失是
   * 合法的「没有历史」，不置位。
   */
  const readFailed = new Set();
  /** 会话键 → 写队列尾；同一会话同一时刻只有一个 append 在飞。 */
  const queues = new Map();
  /**
   * 待收敛登记（design §8.3 清扫协调）：写入发起时（appendFile 前）登记，覆盖并发首写与
   * 追加；直到写队列全空的收敛轮才全体解除。非收敛轮的清扫把这些键排除在删除候选外，
   * 保护偏宽无害。
   */
  const pendingConverge = new Set();
  /** 本轮清扫的发起键：清扫决策始终排除（含收敛轮），轮内消化。 */
  const sweepTriggers = new Set();
  /** 清扫串行链状态（design §8.3）：同一存储实例内至多一个清扫在飞，期间到达的请求合并为一轮补跑。 */
  let sweepRunning = false;
  let sweepQueued = false;
  /** 清扫串行链尾（含待跑补跑）；flush 与收尾等待用。 */
  let sweepTail = Promise.resolve();
  /** 建目录的可复用 Promise；失败不缓存，下次写入重试。 */
  let dirReady;

  /**
   * 写一行降级审计；回调自身异常不得牵连存储主流程。
   * @param {string} degraded - 降级类别。
   * @param {string | undefined} sessionId - 会话键（可缺）。
   * @param {string | undefined} reviewId - 相关记录（可缺）。
   * @param {unknown} reason - 失败原因。
   * @returns {void}
   */
  function degrade(degraded, sessionId, reviewId, reason) {
    try {
      onDegrade?.({
        phase: 'trace',
        action: 'skip',
        source: 'trace',
        degraded,
        sessionId,
        reviewId,
        reason: String(reason?.message ?? reason ?? ''),
      });
    } catch {
      // 降级回调失败＝审计通道失败，没有下一级承接，只能吞掉。
    }
  }

  /**
   * 首次访问某会话时从 JSONL 重放窗口（重启可见性）。
   * 文件缺失＝没有历史（合法）；读失败按空窗口降级；末行撕裂跳过并审计。
   * @param {string} key - 会话键。
   * @returns {void}
   */
  function ensureLoaded(key) {
    if (loadedKeys.has(key)) return;
    loadedKeys.add(key);
    let text;
    try {
      text = readFileSync(join(root, `${key}.jsonl`), 'utf8');
    } catch (error) {
      // 文件缺失＝没有历史（合法）；读失败按空窗口降级并标记读取降级。
      if (error?.code !== 'ENOENT') {
        readFailed.add(key);
        degrade('read-failed', key, undefined, error);
      }
      return;
    }
    const lines = text.split('\n');
    let lastNonEmpty = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].trim().length > 0) {
        lastNonEmpty = i;
        break;
      }
    }
    const window = [];
    let count = 0;
    for (let i = 0; i <= lastNonEmpty; i += 1) {
      const line = lines[i];
      if (line.trim().length === 0) continue;
      count += 1;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        // 只有末行按撕裂处理（跨进程短写被打断的残迹）；中部坏行是既成损坏，丢该行不丢整个文件。
        if (i === lastNonEmpty) {
          readFailed.add(key);
          degrade('torn-line', key, undefined, line.slice(0, 64));
          tornTails.add(key);
        }
        continue;
      }
      if (value === null || typeof value !== 'object' || typeof value.reviewId !== 'string') continue;
      window.push(value);
      if (window.length > limit) window.shift();
    }
    windows.set(key, window);
    lineCounts.set(key, count);
  }

  /**
   * 建根目录（懒建，成功后复用）；失败时清缓存让下次写入重试。
   * @returns {Promise<void>} 完成或拒绝。
   */
  function ensureDir() {
    if (dirReady === undefined) {
      dirReady = mkdir(root, { recursive: true }).catch((error) => {
        dirReady = undefined;
        throw error;
      });
    }
    return dirReady;
  }

  /**
   * 按 `capture` 档裁剪一条待落盘记录：摘要字段（产品字段白名单＝design §8.2 词汇表）恒留；
   * `full` 档另落脱敏 + 截断后的详情。记录自带的 `truncated`（生产侧摘要裁剪已置真）并入场级标记。
   * `plan` 是本条记录的采集计划（design §8.2 在飞请求配置快照）：`capture`/`maxBytes` 有效值覆盖
   * 构造值，缺省回退构造值；白名单外的控制字段（如 `tracePlan`）不落盘。
   * 详情脱敏在写队列任务体内等待注入结果（design §3.5.1：trace 存储先等待对应脱敏结果，
   * 不以未清理原文先发后修）：注入返回 string 或其 Promise 都收——Promise 在本函数内等待，
   * 等待期间该会话的后续写入照常在队列中排队；注入拒绝按该字段脱敏失败处理（固定占位，
   * 不落未脱敏原文、不丢整条记录）。
   * @param {string} key - 会话键。
   * @param {object} entry - 调用方给的原始字段。
   * @param {string} reviewId - 组装好的 reviewId。
   * @param {{capture?: unknown, maxBytes?: unknown}} [plan] - 本条记录的采集计划（请求快照）。
   * @returns {Promise<object>} 待落盘记录。
   */
  async function shapeRecord(key, entry, reviewId, plan) {
    const shaped = { reviewId, truncated: entry?.truncated === true };
    for (const field of SUMMARY_FIELDS) {
      if (field === 'truncated') continue;
      if (entry[field] !== undefined) shaped[field] = entry[field];
    }
    if (shaped.startedAt === undefined) shaped.startedAt = now();
    const planCapture =
      plan?.capture === 'off' || plan?.capture === 'summary' || plan?.capture === 'full' ? plan.capture : undefined;
    const planBytes = plan !== undefined && Number.isFinite(plan.maxBytes) && plan.maxBytes > 0
      ? Math.floor(plan.maxBytes)
      : undefined;
    if ((planCapture ?? captureLevel) === 'full') {
      for (const field of DETAIL_FIELDS) {
        const value = entry[field];
        if (value === undefined || value === null) continue;
        let text = String(value);
        if (typeof redactReader === 'function') {
          try {
            text = await redactReader(text);
          } catch {
            // 注入通道故障：该字段换固定占位（不落未脱敏原文），记录照常落盘——脱敏失败
            // 不升级成整条丢失（design §3.5.1 有界失败占位）。
            text = '[redaction-unavailable]';
          }
        }
        const clamped = clampText(text, planBytes ?? byteLimit);
        if (clamped.truncated) shaped.truncated = true;
        shaped[field] = clamped.text;
      }
    }
    shaped.recordedAt = now();
    shaped.sessionId = key;
    return shaped;
  }

  /**
   * 行数超限后整文件重写、只留窗口（磁盘保留边界）。只在「本进程是唯一写者」的前提下安全
   * （模块头：双实例共享同一目录不受支持）；重写失败时不入账行数，下次写入仍会触发重写
   * 并从窗口复原（writeFile 非原子，极端写失败可能留下部分内容，同样由下次重写复原）。
   * 重写成功时整窗口（含此前写失败、暂存内存的行）完整落盘：窗口行的未持久化标记随之清除
   * （design §8.3 消除路径一）；`persisted` 是内存态字段，不随重写落盘。
   * @param {string} key - 会话键。
   * @param {object[]} window - 窗口记录。
   * @returns {Promise<boolean>} 是否重写成功。
   */
  async function rewrite(key, window) {
    try {
      const body = window.map((row) => {
        const { persisted, ...rest } = row;
        return JSON.stringify(rest);
      }).join('\n');
      await writeFile(join(root, `${key}.jsonl`), body.length === 0 ? '' : `${body}\n`, 'utf8');
      lineCounts.set(key, window.length);
      tornTails.delete(key); // 重写只落窗口内已解析的行，撕裂残迹一并消掉。
      readFailed.delete(key); // 重写成功＝文件内容回到已知完整状态，读取降级解除。
      for (const row of window) delete row.persisted; // 整窗口已完整落盘，未持久化标记随之解除。
      return true;
    } catch (error) {
      degrade('file-store-failed', key, undefined, error);
      return false;
    }
  }

  /**
   * 发起一次清扫请求（design §8.3 清扫协调）：由写任务落定、写队列摘除该键之后调用（不在
   * 写任务体内等待）。同一存储实例内至多一个清扫在飞，期间到达的请求合并为一轮补跑；返回
   * 清扫串行链尾（含待跑补跑），发起不等清扫完成。链的继续条件＝新到达请求（`sweepQueued`）
   * 或补跑条件（`followUp`：该轮按快照扣除实际删除后仍超上限，且不属于唯一停止形态——
   * 收敛轮、实际删除为零、存在删除失败）。
   * @param {string} triggerKey - 触发清扫的会话键（新建会话文件首行落定的键）。
   * @returns {Promise<void>} 清扫串行链尾。
   */
  function requestSweep(triggerKey) {
    sweepTriggers.add(triggerKey);
    if (sweepRunning) {
      sweepQueued = true;
      return sweepTail;
    }
    sweepRunning = true;
    sweepTail = (async () => {
      try {
        let result = { converge: true, removed: 0, unlinkFailed: false, stillOverLimit: false };
        do {
          sweepQueued = false;
          result = await runSweepOnce();
        } while (sweepQueued || followUp(result));
      } finally {
        sweepRunning = false;
      }
    })();
    // 承接意外拒绝（design §8.3「清扫链永不 reject」）：runSweepOnce 的抛错路径均已自承接，
    // 这里承接未来改动漏接时的链拒绝，只避免未处理拒绝告警；flush 侧另有 catch 保持其语义。
    sweepTail.catch(() => {});
    return sweepTail;
  }

  /**
   * 补跑条件（design §8.3 收敛、补跑与终止）：该轮按快照（stat 成功文件集）扣除实际删除后仍
   * 超上限，且不属于唯一停止形态——收敛轮 ∧ 实际删除为零 ∧ 存在删除失败（静置下重试只会
   * 在同一批文件上重复失败，停止即如实少删，留待下一次首写按新快照重算）。三类轮继续补跑：
   * 删了但没删足的收敛轮（补跑轮触发键为空、删足）；仍非收敛的轮（在飞写落定后下一轮自然
   * 成收敛轮——覆盖追加与清扫交错，链以真实目录读写步进）；候选全被触发键保护的收敛轮
   * （其补跑轮触发键为空，必然删足或转入停止形态，至多连续出现一轮）。
   * @param {{converge: boolean, removed: number, unlinkFailed: boolean, stillOverLimit: boolean}} result 单轮回传。
   * @returns {boolean} 是否补跑。
   */
  const followUp = (result) =>
    result.stillOverLimit && !(result.converge && result.removed === 0 && result.unlinkFailed);

  /**
   * 单轮清扫（design §8.3）：按当时的目录快照决策，删除数量＝快照文件数−上限；从非保护
   * 候选按 mtime、同毫秒按名字序删最旧，候选不足（或复查跳过）时如实少删、残留由下一轮
   * 收敛。保护名单：本轮发起键始终排除（含收敛轮——它刚落定，定义上是最新文件；NTFS 同
   * 毫秒批次里 mtime 相同，名字序可把刚落定的文件排成最旧）；待收敛键非收敛轮排除、收敛轮
   * 开始时全体解除（此时所有登记键均已落定且不在飞，回归 mtime 决策；其后到达的新写入重新
   * 登记，由逐项删除前的复查保护——复查按当时登记、不按轮初快照）。删除本身经各键的串行写
   * 队列执行并在任务体内二次复查（登记＋mtime 对照轮初快照）：与该键的追加互斥，删除前重新
   * 开始写入的会话被保护——登记或 mtime 已变则本轮少删，排队在删除之后的追加写入重建文件、
   * 新记录不随删除丢失（requirements §7.3 交错保护；允许暂时超限，由后续轮按新快照收敛）。
   * unlink 失败保留文件并审计、已删不恢复；stat 失败不排序不删；目录读不到本轮放弃（补跑
   * 照常）。内存登记同步：实际删除成功的键按执行时登记复查后连同窗口、行数、撕裂、读取降级
   * 一并移除。
   * 轮结束回传四项（是否收敛轮、实际删除数、是否存在删除失败、按快照扣除实际删除后是否
   * 仍超上限），由协调方（`requestSweep` 的 `followUp`）在链内判定补跑；一切提前返回的轮
   * ——读目录失败、名单不超上限、快照不超上限——一律按零删除、无失败、不超上限回传，不
   * 触发补跑（快照口径＝本轮 stat 成功文件集，与超限量计算同源）。
   * @returns {Promise<{converge: boolean, removed: number, unlinkFailed: boolean, stillOverLimit: boolean}>} 单轮结果。
   */
  async function runSweepOnce() {
    // 本轮决策用的触发键快照在轮启动即消化：早退轮（未超限）同样清账——触发键保护只针对
    // 本轮删除决策，早退轮无决策、无需延续，跨轮累积会把历史触发键全部保护住、清扫失效。
    const triggers = new Set(sweepTriggers);
    sweepTriggers.clear();
    // 收敛轮判定（design §8.3）：清扫开始时写队列全空＝所有待收敛键均已落定且不在飞——登记
    // 全体解除，这些键回归 mtime 决策；其后到达的新写入重新登记、由删除前复查保护。判定取
    // 轮启动时刻（先于任何 await），不受本轮 readdir/stat 间隙的新写入影响。
    const converge = queues.size === 0;
    if (converge) pendingConverge.clear();
    let names;
    try {
      names = (await readdir(root)).filter((name) => name.endsWith('.jsonl'));
    } catch {
      return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false }; // 目录读不到（还没建）＝没有可清理的。
    }
    if (names.length <= sessionLimit) return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false };
    const stamped = [];
    for (const name of names) {
      try {
        const info = await stat(join(root, name));
        stamped.push({ name, mtimeMs: info.mtimeMs });
      } catch {
        // stat 失败的文件不参与本次排序。
      }
    }
    if (stamped.length <= sessionLimit) return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false };
    stamped.sort((left, right) => left.mtimeMs - right.mtimeMs || (left.name < right.name ? -1 : 1));
    const excess = stamped.length - sessionLimit;
    let removed = 0;
    let failure;
    let auditKey;
    for (const item of stamped) {
      if (removed >= excess) break;
      const base = item.name.slice(0, -'.jsonl'.length);
      if (triggers.has(base)) continue;
      if (pendingConverge.has(base)) continue; // 在飞/待收敛保护与删除前复查共用同一登记快查
      auditKey ??= base;
      // 删除经该键的串行写队列执行（requirements §7.3 交错保护）：追加与删除在同一队列上互斥，
      // 排队在前的追加先落定、队列任务内复查随即看到新登记或新 mtime 而跳过；排队在后的追加
      // 在 unlink 之后落定、新行写入重建的文件，记录不丢。任务体内按当时登记复查（触发键／待
      // 收敛）并核对 mtime 与轮初快照一致——快照后该文件又被写过的，本轮保护少删、残留由下一
      // 轮按新快照收敛（允许暂时超限）。
      const deleted = await new Promise((resolve) => {
        const run = (queues.get(base) ?? Promise.resolve())
          .then(async () => {
            if (triggers.has(base) || pendingConverge.has(base)) return false;
            try {
              const info = await stat(join(root, item.name));
              if (info.mtimeMs !== item.mtimeMs) return false;
            } catch {
              return false; // stat 失败＝文件已不在或不可达，按未删处理。
            }
            try {
              await unlink(join(root, item.name));
              return true;
            } catch (error) {
              failure = error;
              return false;
            }
          })
          .catch(() => false);
        const task = run.finally(() => {
          if (queues.get(base) === task) queues.delete(base);
        });
        queues.set(base, task);
        task.then(resolve, () => resolve(false));
      });
      if (!deleted) continue;
      removed += 1;
      if (!pendingConverge.has(base)) {
        windows.delete(base);
        lineCounts.delete(base);
        loadedKeys.delete(base);
        readFailed.delete(base);
        tornTails.delete(base);
      }
    }
    if (failure !== undefined) degrade('file-store-failed', auditKey, undefined, failure);
    // 回传四项（design §8.3 单轮决策与回传）：stillOverLimit 按快照口径（stat 成功集
    // 扣除实际删除）；stat 部分失败的轮可能按快照删足而实际仍超限，链终止于该形态、留待
    // 下一次首写按新快照重算（design §8.3 收敛、补跑与终止）。
    return { converge, removed, unlinkFailed: failure !== undefined, stillOverLimit: stamped.length - removed > sessionLimit };
  }

  /**
   * 队列任务体：重放 → 去重 → 落一条 JSONL 行 → 维护窗口、行数。`reviews/` 清扫与内存键数
   * 回收不在本函数等待：清扫请求由 record 的队列摘除之后发起（design §8.3 清扫协调），内存
   * 回收由 sweepMemory 承担。
   * @param {string} key - 会话键。
   * @param {object} entry - 原始字段。
   * @returns {Promise<{appended: boolean, firstFile: boolean}>} `appended`＝是否真的追加了
   *   （去重或失败为 `false`）；`firstFile`＝本条是否使磁盘新建了会话文件——全新会话的首行
   *   与删除后重建的首行都是文件数增长的时机，同为清扫触发信号（函数开头的重建识别）。
   */
  async function appendOne(key, entry, plan) {
    // 删除后重建识别（requirements §7.3 收敛）：追加与该键的清扫删除任务在同一串行队列上
    // 互斥——任务启动时文件已不存在而内存登记仍在（清扫因待收敛登记保留了该键的内存态）＝
    // 排在前的删除已落定、本条将重建文件。磁盘旧行已随正常淘汰消失，内存窗口/行数不再代表
    // 磁盘；重置为首写口径，本条按首行触发新一轮清扫，文件数回到收敛路径，而不是沿用旧行数
    // 漏掉补扫、停在上限加 1 等待无关会话的首写。窗口存在未持久化暂存行（写失败遗留）的键
    // 不重置——该形态的文件缺失来自写失败占位等异常路径而非淘汰，窗口仍要承载整窗重写的
    // 救援语义（重写由旧行数触发），按既有行为继续。非 ENOENT 的 stat 失败不当作重建。
    if (loadedKeys.has(key)) {
      try {
        await stat(join(root, `${key}.jsonl`));
      } catch (error) {
        if (error?.code === 'ENOENT'
          && !(windows.get(key) ?? []).some((row) => row?.persisted === false)) {
          windows.delete(key);
          lineCounts.delete(key);
          loadedKeys.delete(key);
          readFailed.delete(key);
          tornTails.delete(key);
        }
      }
    }
    ensureLoaded(key);
    const window = windows.get(key) ?? [];
    windows.set(key, window);
    const startedAt = Number.isFinite(entry?.startedAt) ? entry.startedAt : now();
    // 存储行主键（design §8.3）：kind 与 approvalId 都进键——审查记录与结算记录不互撞、同类只一条。
    const kind = entry?.kind === 'settle' ? 'settle' : 'review';
    const reviewId = reviewIdOf(key, entry?.callId, kind, entry?.approvalId, startedAt);
    if (window.some((row) => row.reviewId === reviewId)) return { appended: false, firstFile: false };
    // 脱敏注入位在此等待（shapeRecord 为异步）：详情字段的脱敏结果落定前不写盘，同一会话
    // 的后续写入在队列中排队（design §3.5.1 不以未清理原文先发后修）。
    const shaped = await shapeRecord(key, entry ?? {}, reviewId, plan);
    try {
      await ensureDir();
      // 单行 JSON 整行追加，进程内经每会话串行写队列同一时刻只有一个在飞（不做锁、跨进程无协调）。
      // 上次重放发现末行撕裂时先补写换行分隔，保证本条独占一行。
      const heal = tornTails.has(key) ? '\n' : '';
      await appendFile(join(root, `${key}.jsonl`), `${heal}${JSON.stringify(shaped)}\n`, 'utf8');
      tornTails.delete(key);
    } catch (error) {
      // 写失败不回滚已完成的审批：记录留在内存窗口（重启即丢）并带行级未持久化标记
      // （design §8.3 写失败未持久化状态——消除只有轮转重写成功或行滚出窗口两条路径，
      // 后续写成功不消除），只审计一行。`persisted` 是内存态字段，不落盘。
      shaped.persisted = false;
      window.push(shaped);
      if (window.length > limit) window.shift();
      degrade('file-store-failed', key, reviewId, error);
      return { appended: false, firstFile: false };
    }
    window.push(shaped);
    if (window.length > limit) window.shift();
    const lines = (lineCounts.get(key) ?? 0) + 1;
    lineCounts.set(key, lines);
    if (lines > lineCap) await rewrite(key, window);
    sweepMemory(); // 内存侧会话键数与磁盘侧保持一致
    return { appended: true, firstFile: lines === 1 };
  }

  /**
   * 内存侧会话键数与磁盘侧 `maxSessions` 保持一致（design §8.3）：windows/lineCounts/loadedKeys
   * 同步淘汰最旧会话键（Map/Set 迭代序＝插入序）；`queues` 中仍有在飞写入的键本轮跳过、留待下轮。
   * tornTails 不在清扫范围：它随重写与补换行两条路径各自清理（窗口重写丢键、追加前补分隔）。被淘汰的键下次访问会经
   * `ensureLoaded` 从 JSONL 惰性重放，正确性不受影响（内存环只是回读窗口）。
   * @returns {void}
   */
  function sweepMemory() {
    if (loadedKeys.size <= sessionLimit) return;
    for (const key of loadedKeys) {
      if (loadedKeys.size <= sessionLimit) break;
      if (queues.has(key)) continue;
      loadedKeys.delete(key);
      windows.delete(key);
      lineCounts.delete(key);
    }
  }

  return {
    /**
     * 原地重配（单实例长存策略，design §8.3）：窗口与字节预算按与构造参数同款的归一规则
     * 更新——maxRecords/maxBytes 缺省或非法时回落默认值；capture 原样赋值，缺省为 undefined、
     * 按非 full 处理，与构造默认行为等价。窗口上限收缩时
     * 已加载窗口即时裁剪（读路径立刻看到新窗口）；行数上限收缩不主动重写文件，由下次写入的
     * 超限检查触发整文件重写（写路径串行，避免在读取中途动磁盘）。放大只影响后续加载与写入，
     * 已加载窗口不自动回补更多历史行。
     * `redact` 可选：传入函数即替换现值、不传保持现值（向后兼容——旧调用方只重配
     * capture/容量）。脱敏读取器的消费时点语义：**记录出口按消费时点生效清单脱敏**——
     * 整形路径每次现读当前读取器，读取器自身现读生效配置；存储根稳定的跨代复用与所有者
     * 变更（配置签名变化）时，调用方应重发当前代的读取器闭包，使共享实例的后续写入按新代
     * 清单脱敏；旧代迟到的重配由调用方以 isCurrent 守卫拦下，不得覆盖新代读取器
     * （lib/index.js createTraceStoreProvider）。
     * @param {{capture?: unknown, maxRecords?: unknown, maxBytes?: unknown, redact?: (text: string) => string | Promise<string>}} [options] - 新配置值。
     * @returns {void}
     */
    reconfigure(options = {}) {
      captureLevel = options.capture;
      limit = Number.isFinite(options.maxRecords) && options.maxRecords > 0
        ? Math.floor(options.maxRecords)
        : DEFAULT_MAX_RECORDS;
      byteLimit = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_BYTES;
      lineCap = limit * LINE_CAP_FACTOR;
      if (typeof options.redact === 'function') redactReader = options.redact;
      for (const window of windows.values()) {
        if (window.length > limit) window.splice(0, window.length - limit);
      }
    },

    /**
     * 落一条审查或结算记录（每会话串行）。
     * @param {object} entry - 记录字段：`sessionId` 必填；`kind`（`review`/`settle`，缺省按 `review`）
     *   与 `approvalId` 组成去重键；摘要字段与（`full` 档）`prompt`/`input`/`reasoning`/`output`
     *   按存在取用。entry 上的 `tracePlan` 控制字段不落盘（白名单剥离）。
     * @param {{capture?: 'off' | 'summary' | 'full', maxBytes?: number}} [plan] - 本条记录的采集计划
     *   （design §8.2 在飞请求配置快照）：有效值覆盖构造值，缺省回退构造值；生产路径由 index 的
     *   请求级记录回调透传（entry.tracePlan），在飞请求的采集档不被后续配置改写。
     * @returns {Promise<boolean>} 是否追加了新行；重复 `reviewId`、参数非法或写失败为 `false`（永不 reject）。
     */
    record(entry, plan) {
      const key = keyOf(entry?.sessionId);
      if (key === undefined) return Promise.resolve(false);
      // 待收敛登记（design §8.3）：写入发起时（appendFile 前）登记，先于任务入队——关闭
      // 「文件已可见而登记未及」竞态；直到写队列全空的收敛轮才解除。
      pendingConverge.add(key);
      let firstFile = false;
      const task = (queues.get(key) ?? Promise.resolve())
        .then(() => appendOne(key, entry, plan))
        .then((result) => {
          firstFile = result?.firstFile === true;
          return result?.appended === true;
        })
        .catch(() => false) // 任务体内部已自承接，这里只防队列链断裂。
        .finally(() => {
          // 队列尾落定即摘除（仍是尾才删，避免误删后续任务）：queues 因此与在飞写一一对应，
          // sweepMemory 据此识别「在飞写入的键本轮不淘汰」。
          if (queues.get(key) === task) queues.delete(key);
          // 清扫请求由写任务落定、队列摘除该键之后发起（design §8.3 清扫协调）：新建会话文件
          // 的首行是文件数唯一增长的时机；发起不等清扫完成——record 返回不阻塞在清扫上。
          if (firstFile) requestSweep(key);
        });
      queues.set(key, task);
      return task;
    },

    /**
     * 列出某会话窗口内的存储行（旧在前）。旧格式行（无 `kind` 与 `approvalId`）按 design §8.3 在副本上
     * 合成 `approvalId`（取该行自身 `reviewId` 全文），独立成行、不合并、不写回磁盘。
     * @param {string} sessionId - 会话 id（带或不带 `session-` 前缀）。
     * @returns {object[]} 记录副本数组；无文件或读失败时为空。
     */
    list(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return [];
      ensureLoaded(key);
      return (windows.get(key) ?? []).map((row) =>
        isLegacyRow(row) ? { ...row, approvalId: row.reviewId } : { ...row },
      );
    },

    /**
     * 按审批实例 id 取该审批两类记录的原始行（design §8.3/§8.5：详情端点按 `approvalId` 返回合并详情，
     * 不按存储行主键单查）。旧格式行的合成 `approvalId` 与查询口径一致。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id（旧格式行为其自身 `reviewId` 全文）。
     * @returns {{review?: object, settle?: object, legacy?: object} | null} 两类记录的原始行副本；
     *   旧格式行以 `legacy` 返回；窗口内找不到时 `null`。
     */
    approval(sessionId, approvalId) {
      const key = keyOf(sessionId);
      if (key === undefined || typeof approvalId !== 'string' || approvalId.length === 0) return null;
      ensureLoaded(key);
      const result = {};
      for (const row of windows.get(key) ?? []) {
        if (isLegacyRow(row)) {
          if (row.reviewId === approvalId) result.legacy = { ...row, approvalId: row.reviewId };
          continue;
        }
        if (row.approvalId === approvalId) {
          if (row.kind === 'settle') result.settle = { ...row };
          else result.review = { ...row };
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    },

    /**
     * 某会话的记录读取是否处于降级：读失败或末行撕裂即真（窗口可能不完整）；
     * 文件缺失（没有历史）与正常读取为假。
     * @param {string} sessionId - 会话 id。
     * @returns {boolean} 是否降级。
     */
    degraded(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return false;
      ensureLoaded(key);
      return readFailed.has(key);
    },

    /**
     * 某会话是否存在未持久化的记录行（design §8.3 写失败未持久化状态）：由窗口内是否存在
     * 带行级未持久化标记的行**推导**，无独立状态集合；后续写成功不消除，消除只有轮转重写
     * 成功或该行滚出窗口两条路径。重启后内存清零、状态与这些记录一并消失。文件缺失或
     * 正常读取为假。
     * @param {string} sessionId - 会话 id（带或不带 `session-` 前缀）。
     * @returns {boolean} 是否存在未持久化行。
     */
    writeFailed(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return false;
      ensureLoaded(key);
      return (windows.get(key) ?? []).some((row) => row.persisted === false);
    },

    /**
     * 等全部在飞的写任务与清扫串行链（含待跑补跑）落定（测试与收尾用）：清扫移出写任务体
     * 后，只等写队列会在清扫在飞时提前返回——验证与收尾以同一语义判定落定（design §8.3）。
     * @returns {Promise<void>} 完成即止；队列与清扫链永不 reject。
     */
    async flush() {
      await Promise.all([...queues.values()]);
      await sweepTail.catch(() => {});
    },
  };
}

export default createTraceStore;
