/**
 * dsh-approve-for-me — 审查记录的存储与查询（design §8.3「自有存储与保留」）。
 *
 * 事实源是插件自有 JSONL：`$DSH_HOME/approve-for-me/reviews/<sessionId>.jsonl`（DSH_HOME 优先、
 * 缺省回落 `~/.dsh`；生产由 index 的 reviewsDir 注入），一行一条 JSON；
 * 内存只维护「回读窗口」（每会话最近 `maxRecords` 条）。不写会话事件：宿主的持久化读路径拒绝
 * 未标 `ignorable` 的未知事件类型，自造事件会让该会话在重启后读不出来（design §6.3／§8.5，不写会话事件）。
 *
 * 本模块承接的六类边界（归纳自 design §8.2／§8.3／§8.5 与 design B §3「独立读窗与磁盘保留」，逐条落实）：
 * - 事实源：JSONL 唯一；`maxRecords` 是回读窗口，不是磁盘保留量——磁盘保留三轴独立配置：
 *   单文件行数阈值 `fileMaxLines`（超过才轮转）、轮转保留常量 `fileKeepLines` 行（取磁盘尾部，
 *   不取读窗、不从失败缓存重建，design B §3「轮转取磁盘行」）、会话文件数上限 `diskKeepSessions`
 *   （`0`＝关闭该维度的自动清扫，不删除任何已结束会话）；写入去重与行计数不依赖读窗大小
 *   （独立有界 reviewId 集合核实）。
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
 * - 清理与降级：行数超 `fileMaxLines` 才轮转、保留最新 `fileKeepLines` 行；`reviews/` 文件数超
 *   `diskKeepSessions` 删最旧（`0`＝关闭该维度，不是删到零）；总占用软上限 `SOFT_TOTAL_BYTES_CAP` 本轮只计量（`usage()`）、
 *   不因总量超限删文件（design B §3：用户确认前不启用总量删除）；读失败返回
 *   空列表并审计一行，后续查询复核读取、磁盘恢复可读即解除降级；解析失败的中间坏行只丢该行，
 *   落在回读窗口跨度内时同样置读取降级，窗口外时只由详情完整文件核对呈现 partial
 *   （`corrupt-lines`），不凭有效行数宣称全量通过；写失败不抛给调用方
 *   （记录留在内存窗口，审批不回滚）并审计一行，详情读取并入窗口内这些未持久化的行。
 *   **双实例共享同一目录不受支持**：轮转（整文件重写）只在「本进程是唯一写者」的前提下安全。
 * @module dsh-approve-for-me/trace-store
 */
import { appendFile, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { lstatSync, statSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 轮转保留常量（design B §3：设计常量，不是配置键）：单文件行数超过 `ui.trace.fileMaxLines`
 * 才轮转，轮转保留最新 `FILE_KEEP_LINES` 行（读磁盘尾部，不取读窗）。
 */
export const FILE_KEEP_LINES = 200;

/** 单文件行数阈值缺省（与 `ui.trace.fileMaxLines` 的默认一致；旧缺省数值等值 `200 × 4`）。 */
export const DEFAULT_FILE_MAX_LINES = 800;

/** `capture` 缺省档（与 `ui.trace.capture` 的 schema 默认一致）。 */
export const DEFAULT_CAPTURE = 'summary';

/** 每会话回读窗口缺省大小（与 `ui.trace.maxRecords` 的默认一致；显式 0 回退本值，不另设磁盘含义）。 */
export const DEFAULT_MAX_RECORDS = 200;

/** `full` 档单字段字节上限缺省值（与 `ui.trace.maxBytes` 的默认一致）。 */
export const DEFAULT_MAX_BYTES = 8192;

/**
 * 会话文件数缺省上限（与 `ui.trace.diskKeepSessions` 的默认一致）。
 * 批准前临时生效值为 `0`＝关闭按会话数的自动清扫，保留已结束会话；不是「删到仅活会话」。
 */
export const DEFAULT_DISK_KEEP_SESSIONS = 0;

/**
 * 总占用软上限（design B §3：候选值 64 MiB，本轮只计量不删除）：`usage()` 如实报告是否越限，
 * 清扫决策不因总量超限删文件；启用总量删除须待需求 §9 真实样本比较并经用户确认。
 */
export const SOFT_TOTAL_BYTES_CAP = 64 * 1024 * 1024;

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
  // 评分投影来源区分：模型实报／未提供／协议值非法与插件补写的逐字段来源（enums）随记录恒落盘，
  // 旧行缺字段按未知兼容；模型原 outcome 与程序否决路径的模型原理由（modelReason）分列，
  // 与插件结算理由 reason 不混放。
  'riskStatus',
  'authStatus',
  'reasonStatus',
  'riskSource',
  'authSource',
  'reasonSource',
  'reportedOutcome',
  'modelReason',
  // 非通道否决稳定分类（风险规则矛盾否决×连续故障冷却）：与通道故障 error 区分，供记录复盘调度计数口径。
  'nonChannelVeto',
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
  // A-2 必要检查登记表摘要（design §A-2）：{basis:'required-work', status, requiredIncomplete}
  // ——恒落盘（标识与枚举为主，无正文）；not-applicable 空表在审查器侧已不携带。
  'requiredWork',
  'evidenceQueries',
  'evidenceQueriesOmitted',
  'coverage',
  'materialScope',
  'settlementChecks',
  'budgetUsage',
  // 模型回复停流细因（design A-3）：原因码、账本项、上限与已计入量、来源层与内容分项
  // ——纯标识与数值，无模型正文；恒落盘，详情按 `replyStopCauseOf` 归因选句。
  'modelReplyStop',
  'revalidated',
  'revalidateBaseline',
  'revalidateFailed',
  'probes',
  'tools',
  'capture',
  'degraded',
  // 送审例外记录摘要（design §8.2.1 第一段）：{contentPolicy, modes, failures, asked,
  // decisions?, recipient, delivery}——标识、枚举与来源为主（无正文），恒落盘；旧记录缺
  // 字段按消费端兼容解释。
  'reviewData',
  // 原文送审传输账本（原文专用路由准入，design §6.2.1）：{route, binding, dispatchState, handed}
  // ——纯标识与枚举（无正文），恒落盘；缺席＝脱敏路径（旧记录兼容）。
  'transport',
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
 * @param {number} [options.maxRecords] - 每会话回读窗口大小，默认 200；显式 0 回退 200。只属回读，不参与磁盘策略（design B §3）。
 * @param {number} [options.fileMaxLines] - 单文件行数轮转阈值，默认 800；须为严格大于 `FILE_KEEP_LINES`（200）
 *   的正整数——构造期非法回退默认，重配期非法维持上次有效策略（可见拒绝由宿主校验层承担）。
 * @param {number} [options.diskKeepSessions] - `reviews/` 下会话文件数上限，超限删最旧；默认 `0`＝关闭该维度的自动清扫（不是删到零）。
 * @param {number} [options.maxBytes] - `full` 档单字段字节上限，超出截断并置 `truncated`。
 * @param {(text: string) => string | Promise<string>} [options.redact] - 详情字段的脱敏函数
 *   （截断前套用，每次整形现读——记录出口按消费时点生效清单脱敏）；同步返回与 Promise 都收，
 *   Promise 在该会话的串行写队列任务体内等待，注入拒绝时该字段换固定占位（不落未脱敏原文、
 *   不丢整条记录）。可经 `reconfigure` 换发（传入函数即替换、不传保持）。
 * @param {() => boolean} [options.beforeDestroy] - 破坏性动作（轮转 rename、清扫 unlink）提交
 *   前的所有权终查（design B §3 L87「所有权不能仅在调用入口校验」）：返回 false 即放弃该次
 *   操作；由装配方注入代次/租约判据，store 不自持所有权状态。
 * @param {() => number} [options.now] - 时间源（毫秒），默认 `Date.now`。
 * @param {(fields: {phase: string, action: string, source: string, degraded: string, sessionId?: string, reviewId?: string, reason: string}) => void} [options.onDegrade]
 *   - 降级回调（一行审计）；`degraded` 取 `read-failed` | `torn-line` | `file-store-failed`。
 *     `torn-line` 的 `reason` 只有固定码与元数据（行号、残迹字节数），不含坏行行文。
 * @returns {{record: (entry: object) => Promise<boolean>, reconfigure: (options: {capture?: unknown, maxRecords?: unknown, maxBytes?: unknown, redact?: (text: string) => string | Promise<string>}) => void, list: (sessionId: string) => object[], approval: (sessionId: string, approvalId: string) => ({review?: object, settle?: object, legacy?: object} | null), detail: (sessionId: string, approvalId: string) => {status: 'ok' | 'partial' | 'failed' | 'not-found', pair: {review?: object, settle?: object, legacy?: object} | null, reason?: string}, degraded: (sessionId: string) => boolean, writeFailed: (sessionId: string) => boolean, barrierVersion: () => number, flush: () => Promise<{ok: boolean, reason?: string, unpersisted: number, sessions: number}>}} 存储实例。
 */
export function createTraceStore({
  dir,
  capture = DEFAULT_CAPTURE,
  maxRecords = DEFAULT_MAX_RECORDS,
  fileMaxLines = DEFAULT_FILE_MAX_LINES,
  diskKeepSessions = DEFAULT_DISK_KEEP_SESSIONS,
  maxBytes = DEFAULT_MAX_BYTES,
  redact,
  activeSessionsOf,
  beforeDestroy,
  now = Date.now,
  onDegrade,
} = {}) {
  const root = typeof dir === 'string' && dir.length > 0 ? dir : join(homedir(), '.dsh', 'approve-for-me', 'reviews');
  // 活表探针可重配换发（跨代共享实例，design B §3）：旧代创建的 store 在新代 reconfigure 时
  // 换发新代探针——清除代闭包后活表取值回到当前代，新代清扫不按旧代活表误删。
  // 活表探针可重配换发（跨代共享实例，design B §3）：旧代创建的 store 在新代 reconfigure 时
  // 换发新代探针——清除代闭包后活表取值回到当前代，新代清扫不按旧代活表误删。
  let liveProbe = typeof activeSessionsOf === 'function' ? activeSessionsOf : undefined;
  // 破坏性动作所有权终查（design B §3 L87「所有权不能仅在调用入口校验」）：rename/unlink 提交
  // 前现调——本进程代次/租约已失效即放弃；由装配方注入（代次判据），store 不自持所有权状态。
  // 与活表探针同款可重配换发（跨代共享实例）：新代 reconfigure 换发新代判据——首代闭包不再
  // 决定二代的破坏性操作（否则二代持有共享 store 时被首代 isCurrent=false 误拒）。
  let destroyProbe = typeof beforeDestroy === 'function' ? beforeDestroy : undefined;
  // 记录根实体身份（design B §3 L87「复核根」，协调器签发）：生产实例由协调器在签发租约
  // 前 mkdir+stat 并经 `bindRootTag` 注入 birthtime|ino 标签——store 不自认首见实体（首见
  // 可能晚于租约签发，其间根可能已被整只替换；协调器登记的是旧实体，首见的新实体不算数）。
  // 核验一律 fail-closed：标签不可得（null）＝身份不明＝拒做破坏性动作，不把空结果当通过。
  // 无签发（直接构造的测试实例）保持自见回退：首次成功到达时绑定，此后固定。
  let rootEntityTag = null;
  let rootTagBound = false;
  let rootTagRequestor = null;
  // 标签口径与协调器 directoryIdentity 同款（BigInt dev/ino 的 base36 组合）：64 位文件索引
  // 精确表示，NTFS 上比 birthtime 更权威（同卷重建目录索引必变）。
  const rootTagOf = (info) => `${info.dev.toString(36)}:${info.ino.toString(36)}`;
  const rootTagOfSync = () => {
    const info = statSync(root, { bigint: true, throwIfNoEntry: false });
    return info === undefined || !info.isDirectory() ? null : rootTagOf(info);
  };
  // 按需重签（design B §3 L87 待定占用的实体化提升）：协调器签发 null 时注入同步重签探针
  // ——持有缓存实例的 provider 不再经 acquire，实体化提升由破坏性动作前的重签探针完成
  // （协调器中介、同步 statSync，成功即绑定为签发标签，不回落自见首实体）。
  const tryReissueRootTag = () => {
    if (rootEntityTag === null && typeof rootTagRequestor === 'function') {
      try {
        const tag = rootTagRequestor();
        // 仅真实体标签可绑定；'AFM_ANCHOR_OK' 是「锚核通过、授权建根」的标记不是标签。
        if (typeof tag === 'string' && tag.length > 0 && tag !== 'AFM_ANCHOR_OK') {
          rootEntityTag = tag;
          rootTagBound = true;
        }
      } catch {
        // 重签失败：维持身份不明（fail-closed）。
      }
    }
  };
  const ensureRootTag = async () => {
    tryReissueRootTag();
    if (!rootTagBound) {
      // 自见回退（仅无签发的直接构造实例）：与终查同一次观测口径。
      const tagNow = rootTagOfSync();
      if (tagNow !== null) {
        rootEntityTag = tagNow;
        rootTagBound = true;
      }
    }
    return rootEntityTag;
  };
  /** 同步验证段的根核（design B §3 L87）：终查链内零 await——标签不可得即 false（拒删）。 */
  const rootTagMatchesNow = (expected) => {
    tryReissueRootTag();
    return expected !== null && rootTagOfSync() === expected;
  };
  // 采集档与窗口派生值为可重配项（reconfigure 原地重配）：整形与写入路径每次现读，热改即时生效。
  let captureLevel = capture;
  // 整数边界（design B L82「表单、宿主校验及重配入口均验证可精确表示的整数」）：构造与重配
  // 两入口对 maxRecords/maxBytes 一致取 `Number.isSafeInteger` 且 >0——非整数（1.5 不静默取整）
  // 与超安全域大数一律回落默认，不再 `Math.floor` 吞掉分数。
  let limit = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? maxRecords : DEFAULT_MAX_RECORDS;
  let byteLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
  // 磁盘保留三轴（design B §3）：阈值与文件数上限均为可重配项；重配非法时维持上次有效策略。
  // 阈值须严格大于保留常量——构造期非法回退默认，重配期非法整体跳过该键；整数口径与其余
  // 两轴一致取 `Number.isSafeInteger`（可精确表示，design B L82）。
  let fileCap =
    Number.isSafeInteger(fileMaxLines) && fileMaxLines > FILE_KEEP_LINES
      ? fileMaxLines
      : DEFAULT_FILE_MAX_LINES;
  let sessionCap =
    Number.isSafeInteger(diskKeepSessions) && diskKeepSessions >= 0
      ? diskKeepSessions
      : DEFAULT_DISK_KEEP_SESSIONS;
  let lineCap = fileCap;
  // 脱敏读取器是可重配项（reconfigure 传入即换发）：整形路径每次现读 redactReader——
  // 记录出口按消费时点生效清单脱敏，不冻结构造时清单。
  let redactReader = redact;

  /** 会话键 → 窗口记录数组（旧在前）；内存环只是 JSONL 的回读窗口。 */
  const windows = new Map();
  /**
   * 会话键 → 磁盘现存行 reviewId 集合（design B §3「写入去重不依赖读窗」）：ensureLoaded 按
   * 完整文件构建、追加成功入集、轮转按实际保留行重算、清扫删除与删除后重建时重置——集合大小
   * 以磁盘保留为界，是独立有界的写入状态，窗口大小变化不改变去重口径。
   */
  const diskIds = new Map();
  /** 会话键 → 文件当前行数；重写成功后回落到窗口大小。 */
  const lineCounts = new Map();
  /**
   * 已建立窗口登记的会话键。首次重放读失败的键同样在册（窗口为空），是否重读由
   * `readFaults` 决定；写路径据本集合判定追加在途期间是否被重放过。
   */
  const loadedKeys = new Set();
  /** 重放时发现末行撕裂的会话键；下次追加前先补一个换行，避免新记录粘进残行。 */
  const tornTails = new Set();
  /**
   * 读取处于降级的会话键（design §8.3）：重放时读失败或末行撕裂即置位——窗口可能不完整，
   * 页面据此提示「列表可能不完整」；读失败的键在复核读取成功后清除，末行撕裂在整文件
   * 重写成功（撕裂残迹一并消掉）后清除。文件缺失是合法的「没有历史」，不置位。
   */
  const readFailed = new Set();
  /**
   * 重放读失败的会话键 → 最近一次失败的核对串。在册的键每次查询复核读取一次：读成功即
   * 出册并解除读取降级，仍失败则维持降级——核对串未变不重复审计（首次失败已留痕，原因
   * 变化才是新信息）。末行撕裂不在册：其降级仍只在整文件重写成功后解除。
   */
  const readFaults = new Map();
  /**
   * 会话键 → 最近一次完整重放得到的文件行事实：`valid`＝文件内可解析记录行数，
   * `corruptBefore`＝按文件顺序每个坏行之前已读到的有效记录行数（升序；坏行含解析失败与
   * 可解析但非记录的行）。窗口保留最后 `limit` 条有效记录，坏行之前有效行数 ≥ 窗口起点
   * 即在窗口跨度内——两者结合区分「坏行被窗口丢弃后窗口仍宣称完整」与「坏行本就在窗口
   * 跨度外」，让降级与详情共用同一份实际读取范围。重放、轮转重写与成功追加维护；读失败后
   * 留待复核重建，清掉旧行事实避免用过期跨度判定窗口覆盖。
   */
  const fileShape = new Map();
  /** 会话键 → 写队列尾；同一会话同一时刻只有一个 append 在飞。 */
  const queues = new Map();
  /**
   * 写入屏障版本（design §8.3 根切换收尾）：本实例每发起一次写入递增，单调不回退。
   * `flush()` 只等它发起那一刻已在队列里的写任务，等待期间新发起的写入不在其屏障内——
   * 协调器在收尾 flush 前后各读一次（`barrierVersion()`），版本前进即该次屏障结果不对应当前
   * 写入状态，不据此注销旧根。
   */
  let writeSeq = 0;
  /**
   * 待收敛登记（design §8.3 清扫协调）：写入发起时（appendFile 前）登记，覆盖并发首写与
   * 追加；直到写队列全空的收敛轮才全体解除。非收敛轮的清扫把这些键排除在删除候选外，
   * 保护偏宽无害。
   */
  const pendingConverge = new Set();
  /** 清扫串行链状态（design §8.3）：同一存储实例内至多一个清扫在飞，期间到达的请求合并为一轮补跑。 */
  let sweepRunning = false;
  let sweepQueued = false;
  /** 清扫串行链尾（含待跑补跑）；flush 与收尾等待用。 */
  let sweepTail = Promise.resolve();
  /** 建目录的可复用 Promise；失败不缓存，下次写入重试。 */
  let dirReady;

  /**
   * 宿主活表现读（design B §3「清扫取实际占用」）：探针缺席、抛错或返回非数组都视为活表
   * 不可得（返回 `null`）——会话状态无法可靠确认时不删，不把未知当作已关闭；返回在场键集
   * （键经 `keyOf` 归一，与存储键同形态比对）。探针同步调用（rc.1–rc.5 的
   * `ctx.get('sessions').list()` 为同步接口）。
   * @returns {Set<string> | null} 活跃会话键集；不可得为 `null`。
   */
  function activeKeys() {
    if (typeof liveProbe !== 'function') return null;
    try {
      const list = liveProbe();
      if (!Array.isArray(list)) return null;
      const keys = new Set();
      for (const item of list) {
        const key = keyOf(typeof item === 'string' ? item : item?.id);
        if (key !== undefined) keys.add(key);
      }
      return keys;
    } catch {
      return null;
    }
  }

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
   * 登记一次重放读失败：置读取降级并记下本次失败的核对串，供后续查询复核与审计去重。
   * 核对串与在册相同（复核仍失败、原因未变）不重复审计——首次失败已留痕，原因变化才是新信息。
   * @param {string} key - 会话键。
   * @param {unknown} error - 读取错误。
   * @returns {void}
   */
  function markReadFault(key, error) {
    readFailed.add(key);
    const fault = `${error?.code ?? ''}:${String(error?.message ?? error ?? '')}`;
    if (readFaults.get(key) !== fault) degrade('read-failed', key, undefined, error);
    readFaults.set(key, fault);
  }

  /**
   * 清除会话键的读取降级：降级标记与在册的读失败核对串一并清除——两者同进退，不留
   * 「标记已清、键仍在复核名册」的半清状态。
   * @param {string} key - 会话键。
   * @returns {void}
   */
  function readFailuresClear(key) {
    readFailed.delete(key);
    readFaults.delete(key);
  }

  /**
   * 判断最近一次重放发现的坏行是否落在现行回读窗口的跨度内（读取降级口径）。
   * 窗口跨度＝最后 `limit` 条有效记录覆盖的区域：坏行之前已读到的有效行数 ≥ 窗口起点
   * （第 `valid - limit + 1` 条，1 基）即在跨度内；小于窗口起点＝坏行位于窗口跨度之前，
   * 窗口内的记录本身完整。文件没有有效记录时窗口为空，读到的坏行使窗口无法给出完整事实，
   * 按跨度内处理。`corruptBefore` 升序，末项即最靠后的坏行。
   * @param {string} key - 会话键。
   * @returns {boolean} 是否存在落在窗口跨度内的坏行。
   */
  function corruptInWindow(key) {
    const shape = fileShape.get(key);
    if (shape === undefined || shape.corruptBefore.length === 0) return false;
    if (shape.valid <= 0) return true;
    const start = Math.max(1, shape.valid - limit + 1);
    return shape.corruptBefore[shape.corruptBefore.length - 1] >= start;
  }

  /**
   * 首次访问某会话时从 JSONL 重放窗口（重启可见性）。
   * 文件缺失＝没有历史（合法）；读失败按空窗口降级；末行撕裂跳过并审计。
   *
   * 读失败不锁死：`readFaults` 在册的键每次调用复核读取一次——每次调用至多一次读，不循环、
   * 不等待。读成功即按本次文件重建窗口、去重集合与行数并解除读取降级，降级期间写失败、
   * 只在内存的暂存行按 reviewId 并回窗口（不落盘、不计行数）；文件已不在则回到「没有历史」；
   * 仍失败则维持降级。末行撕裂的降级不走复核，仍只在整文件重写成功后解除。
   * 重放同时记下文件行事实（有效记录数与每个坏行的位置），供降级与详情按实际读取范围判定。
   * @param {string} key - 会话键。
   * @returns {void}
   */
  function ensureLoaded(key) {
    if (loadedKeys.has(key) && !readFaults.has(key)) return;
    loadedKeys.add(key);
    let text;
    try {
      text = readFileSync(join(root, `${key}.jsonl`), 'utf8');
    } catch (error) {
      // 文件缺失＝没有历史（合法）；读失败按空窗口降级并标记读取降级。两种形态都无法确认
      // 文件行事实，清掉上一次重放留下的跨度信息。
      fileShape.delete(key);
      if (error?.code !== 'ENOENT') {
        markReadFault(key, error);
      } else {
        // 复核时文件已不在：回到「没有历史」的合法状态，读失败降级随之解除。
        readFailuresClear(key);
      }
      return;
    }
    const recheck = readFaults.has(key);
    const memoryOnly = recheck ? (windows.get(key) ?? []).filter((row) => row?.persisted === false) : [];
    readFaults.delete(key);
    const lines = text.split('\n');
    let lastNonEmpty = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].trim().length > 0) {
        lastNonEmpty = i;
        break;
      }
    }
    const window = [];
    const ids = new Set();
    let count = 0;
    let validCount = 0;
    const corruptBefore = [];
    let torn = false;
    for (let i = 0; i <= lastNonEmpty; i += 1) {
      const line = lines[i];
      if (line.trim().length === 0) continue;
      count += 1;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        // 只有末行按撕裂处理（跨进程短写被打断的残迹）；中部坏行是既成损坏，丢该行不丢整个文件。
        // 坏行位置按此前有效记录数记下：窗口保留最后 `limit` 条有效记录，位置与窗口起点比较
        // 即可判断它是否落在窗口跨度内（降级口径）。
        corruptBefore.push(validCount);
        if (i === lastNonEmpty) {
          torn = true;
          readFailed.add(key);
          // 审计只报固定码与元数据（物理行号、残迹字节数），不携带任何行文：撕裂残迹是写方
          // 被打断前已序列化的记录前缀——摘要字段（reason／subject／evidence 等）不经本存储的
          // 详情脱敏通道，残迹写到了哪个字段存储侧无从核对，一律按可能含原文处理；引擎的解析
          // 错误消息同样会引用输入片段（「"…" is not valid JSON」），一并不采用。
          degrade(
            'torn-line',
            key,
            undefined,
            `json-parse-failed; line=${i + 1}; bytes=${Buffer.byteLength(line, 'utf8')}`,
          );
          tornTails.add(key);
        }
        continue;
      }
      if (value === null || typeof value !== 'object' || typeof value.reviewId !== 'string') {
        // 可解析但不是记录行：同样进不了窗口，按坏行计入实际读取范围；不触发撕裂补行。
        corruptBefore.push(validCount);
        continue;
      }
      ids.add(value.reviewId);
      window.push(value);
      validCount += 1;
      if (window.length > limit) window.shift();
    }
    fileShape.set(key, { valid: validCount, corruptBefore });
    // 复核重建只含磁盘行：降级期间写失败的暂存行按 reviewId 并回窗口尾部（不落盘、不计行数），
    // 与追加路径重读后的合流同口径；磁盘已有同 reviewId 的行时以磁盘行为准。
    for (const row of memoryOnly) {
      if (!window.some((r) => r?.reviewId === row.reviewId)) window.push(row);
    }
    if (window.length > limit) window.splice(0, window.length - limit);
    windows.set(key, window);
    diskIds.set(key, ids);
    lineCounts.set(key, count);
    // 复核读成功且末行完整：读失败降级解除。末行仍撕裂则维持降级，转入撕裂口径
    //（只在整文件重写成功后解除）；非复核的重读（追加后重计数）不改变既有降级标记。
    if (recheck && !torn) readFailed.delete(key);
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
   * 行数超阈值后按磁盘尾部轮转（design B §3「轮转取磁盘行，不取读窗」）：在**本会话串行写队列
   * 内**读取磁盘尾部、临时文件原子替换并核对保留行数——保留最新 `FILE_KEEP_LINES` 行原始行文，
   * 不从当前页面、读窗或失败缓存重建文件（旧「失败行随轮转补写」已解除：未持久化暂存行不再由
   * 轮转落盘，只按未持久化标记留在内存窗口）。只在「本进程是唯一写者」的前提下安全（模块头：
   * 双实例共享同一目录不受支持）。替换失败时旧文件仍在、行数不入账，下次写入仍会触发轮转重试；
   * 残留 temp 由下次轮转覆盖或失败路径清理。
   * 轮转成功后同步内存索引与缓存（design B §3「保留与可见性一致」）：去重集合按实际保留行重算，
   * 窗口内已滚出磁盘的持久化行移除；未持久化暂存行保留（仍明确标为未持久化）。
   * @param {string} key - 会话键。
   * @returns {Promise<boolean>} 是否轮转成功。
   */
  async function rewrite(key) {
    const file = join(root, `${key}.jsonl`);
    const temp = join(root, `${key}.jsonl.tmp`);
    try {
      let text;
      /** 源文件身份快照（design B §3 L87「复核文件身份」）：身份与内容取自**同一打开句柄**
       * ——readFile 期间路径被整只替换时，句柄读到的仍是旧实体、快照记的也是旧实体身份；
       * 终查按路径重开比对三元（mtime+size+birthtime），替换后的新实体必然不匹配，不用
       * 「旧内容＋新身份」的错配快照自证。 */
      let sourceMtimeMs;
      let sourceSize;
      let sourceBirthtimeMs;
      try {
        const handle = await open(file, 'r');
        try {
          text = await handle.readFile('utf8');
          const info = await handle.stat();
          sourceMtimeMs = info.mtimeMs;
          sourceSize = info.size;
          sourceBirthtimeMs = info.birthtimeMs;
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error?.code === 'ENOENT') return false; // 文件已不在：无从轮转，留待下次写入重建。
        throw error;
      }
      const lines = text.split('\n').filter((line) => line.trim().length > 0);
      const kept = lines.slice(Math.max(0, lines.length - FILE_KEEP_LINES));
      // 核对保留行数（design B §3）：保留量＝min(实际行数, FILE_KEEP_LINES)，异常即按失败处理。
      if (kept.length !== Math.min(lines.length, FILE_KEEP_LINES)) return false;
      const body = kept.join('\n');
      const rootSnap = await ensureRootTag();
      await writeFile(temp, body.length === 0 ? '' : `${body}\n`, 'utf8');
      // 先核实际落盘产物与保留行集一致（design B §3）：短写残件不得顶替好文件。
      try {
        const written = await readFile(temp, 'utf8');
        if (written.split('\n').filter((line) => line.trim().length > 0).length !== kept.length) {
          await unlink(temp).catch(() => {});
          return false;
        }
      } catch {
        await unlink(temp).catch(() => {});
        return false;
      }
      // 替换前复核（design B §3 L87「每次原子替换前…复核当前策略、文件身份、根与所有权」）：
      // **同步验证段**——文件身份、根实体、所有权、现行阈值四项全部在同一同步段内核验
      // （statSync 零 await：await 核验互相开窗——A 项核验的 Promise 等待间隙里 B 项事实可能
      // 已被替换），核验通过到 rename 之间只有本同步段自身的 native 调用，无事件循环窗口。
      // 任一变化即放弃替换（原文件完整保留，行数不回滚——追加已按新行数入账）。
      let identityNowSync;
      try {
        identityNowSync = statSync(file);
      } catch {
        identityNowSync = null;
      }
      if (
        identityNowSync === null
        || identityNowSync.mtimeMs !== sourceMtimeMs
        || identityNowSync.size !== sourceSize
        || identityNowSync.birthtimeMs !== sourceBirthtimeMs
        || rootTagMatchesNow(rootSnap) !== true
        || destroyProbe !== undefined && destroyProbe() !== true
      ) {
        await unlink(temp).catch(() => {});
        return false;
      }
      if (lines.length <= lineCap) {
        await unlink(temp).catch(() => {});
        return false;
      }
      await rename(temp, file); // 同目录 rename 覆盖＝原子替换；清扫按 `.jsonl` 后缀过滤，temp 不入候选。
      const ids = new Set();
      const keptShape = { valid: 0, corruptBefore: [] };
      let corrupt = false;
      for (const line of kept) {
        try {
          const value = JSON.parse(line);
          if (value !== null && typeof value === 'object' && typeof value.reviewId === 'string') {
            ids.add(value.reviewId);
            keptShape.valid += 1;
          } else {
            corrupt = true;
            keptShape.corruptBefore.push(keptShape.valid);
          }
        } catch {
          corrupt = true; // 保留行里的既成损坏：行文照留（磁盘事实），撕裂/降级标记不冒充已修复。
          keptShape.corruptBefore.push(keptShape.valid);
        }
      }
      // 轮转后磁盘行集已变：按实际保留行重算行事实（坏行位置随之落到新文件的坐标）。
      fileShape.set(key, keptShape);
      diskIds.set(key, ids);
      lineCounts.set(key, kept.length);
      if (corrupt !== true) {
        tornTails.delete(key);
        readFailuresClear(key); // 保留行全部可解析＝文件内容回到已知完整状态，读取降级解除。
      }
      const window = windows.get(key);
      if (window !== undefined) {
        for (let i = window.length - 1; i >= 0; i -= 1) {
          if (!ids.has(window[i]?.reviewId) && window[i]?.persisted !== false) window.splice(i, 1);
        }
      }
      return true;
    } catch (error) {
      await unlink(temp).catch(() => {}); // 失败清理残留 temp；旧文件未被替换、内容不变。
      degrade('file-store-failed', key, undefined, error);
      return false;
    }
  }

  /**
   * 发起一次清扫请求（design §8.3 清扫协调）：由写任务落定、写队列摘除该键之后调用（不在
   * 写任务体内等待）。同一存储实例内至多一个清扫在飞，期间到达的请求合并为一轮补跑；返回
   * 清扫串行链尾（含待跑补跑），发起不等清扫完成。链的继续条件＝新到达请求（`sweepQueued`）
   * 或补跑条件（`followUp`：该轮按快照扣除实际删除后仍超上限，且不属于唯一停止形态——
   * 收敛轮、实际删除为零、存在删除失败）。触发键不再获得删除豁免（design B §3 迁移项：
   * 解除仅因发起清扫而保护该会话的旧特例，新写入会话由活表在场与待收敛登记保护）。
   * @returns {Promise<void>} 清扫串行链尾。
   */
  function requestSweep() {
    if (sweepRunning) {
      sweepQueued = true;
      return sweepTail;
    }
    sweepRunning = true;
    sweepTail = (async () => {
      try {
        let result = { converge: true, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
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
   * 补跑条件（design §8.3 收敛、补跑与终止；design B §3 diskKeepSessions=0 扩展）：该轮按快照
   * （stat 成功文件集）扣除实际删除后仍超上限，且不属于停止形态——收敛轮 ∧ 实际删除为零 ∧
   * 存在删除失败（静置下重试只会重复失败，停止即如实少删）；或收敛轮 ∧ 实际删除为零 ∧ 无删除
   * 失败也无临时保护跳过（剩余候选全部落在永久保护上——如 `diskKeepSessions=0` 的活跃会话
   * 近似：重试不可能取得进展，停止并如实保留）。三类轮继续补跑：删了但没删足的收敛轮
   * （补跑轮触发键为空、删足）；仍非收敛的轮（在飞写落定后下一轮自然成收敛轮——覆盖追加与
   * 清扫交错，链以真实目录读写步进）；候选全被触发键／待收敛登记临时保护的收敛轮（其补跑轮
   * 临时保护解除，必然删足或转入停止形态，至多连续出现一轮）。
   * @param {{converge: boolean, removed: number, unlinkFailed: boolean, stillOverLimit: boolean, transientSkipped: boolean}} result 单轮回传。
   * @returns {boolean} 是否补跑。
   */
  const followUp = (result) =>
    result.stillOverLimit
    && !(result.converge && result.removed === 0 && (result.unlinkFailed || result.transientSkipped !== true));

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
   * @returns {Promise<{converge: boolean, removed: number, unlinkFailed: boolean, stillOverLimit: boolean, transientSkipped: boolean}>} 单轮结果。
   */
  async function runSweepOnce() {
    // 收敛轮判定（design §8.3）：清扫开始时写队列全空＝所有待收敛键均已落定且不在飞——登记
    // 全体解除，这些键回归 mtime 决策；其后到达的新写入重新登记、由删除前复查保护。判定取
    // 轮启动时刻（先于任何 await），不受本轮 readdir/stat 间隙的新写入影响。
    const converge = queues.size === 0;
    if (converge) pendingConverge.clear();
    // `diskKeepSessions=0` 是关闭该维度的自动清扫（design §6.6、§9.2）：不删除任何已结束会话，
    // 不是「清扫至仅受保护会话」。总字节维度由新运行时存储单独控制；旧存储只计量不删除。
    if (sessionCap === 0) return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
    let names;
    // 根实体身份（design B §3 L87「复核根」，早绑定）：**轮首、readdir 之前**绑定——候选
    // 读取先于根绑定的形态（绑定前换根并移入候选）不再可能；根不可核（null）＝本轮安全不删
    // （fail-closed，不把空结果当通过）。
    const sweepRootSnap = await ensureRootTag();
    if (sweepRootSnap === null) {
      return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
    }
    try {
      names = (await readdir(root)).filter((name) => name.endsWith('.jsonl'));
    } catch {
      return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false }; // 目录读不到（还没建）＝没有可清理的。
    }
    if (names.length <= sessionCap) return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
    const stamped = [];
    for (const name of names) {
      try {
        const info = await stat(join(root, name));
        // 身份取 mtime+size+birthtime 三元（design B §3「删除还须重新确认」）：同毫秒追加在
        // Windows 粗粒度 mtime 下可能不推进时间戳，size 变化补足内容对照；birthtime 补足实体
        // 对照——路径上整只替换的新文件创建时间必然不同，mtime+size 恰好一致也拦下。
        stamped.push({ name, mtimeMs: info.mtimeMs, size: info.size, birthtimeMs: info.birthtimeMs });
      } catch {
        // stat 失败的文件不参与本次排序。
      }
    }
    if (stamped.length <= sessionCap) return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
    stamped.sort((left, right) => left.mtimeMs - right.mtimeMs || (left.name < right.name ? -1 : 1));
    // 活表判定（design B §3「清扫取实际占用」）：只从「可信完整活表确认已关闭且不受保护」的
    // 会话中删除——活表不可得＝会话状态未知，本轮不删、失败留痕（不把未知当作已关闭）；仅因
    // 发起清扫而保护该会话的旧触发键特例已按 §3「迁移如实说明」解除，新写入会话由活表在场与
    // 待收敛登记保护。
    const live = activeKeys();
    if (live === null) {
      degrade('live-table-unavailable', undefined, undefined, 'sessions live table unavailable; sweep skipped');
      return { converge, removed: 0, unlinkFailed: false, stillOverLimit: false, transientSkipped: false };
    }
    // 删除量随现行上限动态收敛（design B §3）：excess 不在轮初固化——循环与删除任务的 await
    // 间隙里上限可能被放宽（保存改宽），按每一步的现行 sessionCap 重判「仍超限」才继续删；
    // 收紧同理（多删以新上限为准）。
    let removed = 0;
    let failure;
    let auditKey;
    // 临时保护跳过标记（followUp 停止形态判定）：待收敛登记是轮内临时保护，补跑轮（收敛轮）
    // 解除后可再删；活表在场是持续事实而非临时保护，跳过不计入 transientSkipped——全部候选
    // 落在活表保护上时补跑不可能取得进展，按停止形态收尾。
    let transientSkipped = false;
    for (const item of stamped) {
      if (stamped.length - removed <= sessionCap) break; // 现行上限已容纳快照扣除已删：不再删。
      const base = item.name.slice(0, -'.jsonl'.length);
      if (live.has(base)) continue; // 活跃会话（活表在场）不删（design B §3）。
      if (pendingConverge.has(base)) {
        transientSkipped = true; // 在飞/待收敛保护与删除前复查共用同一登记快查
        continue;
      }
      auditKey ??= base;
      // 删除经该键的串行写队列执行（requirements §7.3 交错保护）：追加与删除在同一队列上互斥，
      // 排队在前的追加先落定、队列任务内复查随即看到新登记或新 mtime 而跳过；排队在后的追加
      // 在 unlink 之后落定、新行写入重建的文件，记录不丢。任务体内按当时登记复查（待收敛）并
      // 核对文件身份与轮初快照一致——快照后该文件又被写过的，本轮保护少删、残留由下一轮按新
      // 快照收敛（允许暂时超限）。
      const deleted = await new Promise((resolve) => {
        const run = (queues.get(base) ?? Promise.resolve())
          .then(async () => {
            if (pendingConverge.has(base)) return false;
            // unlink 前终查（design B §3「删除还须重新确认」；**同步验证段**）：文件身份
            // （mtime+size+birthtime 三元——同毫秒追加以 size 捕获、整只替换以 birthtime
            // 捕获）、根实体（fail-closed：标签不可核＝不删，不把空结果当通过）、当前所有者
            // （destroyProbe）、待收敛登记、活表（会话复活或活表不可得——未知不是已关闭）、
            // 现行上限，全部在同一同步段内核验（statSync 零 await：await 核验互相开窗——一项
            // 核验的 Promise 等待间隙里另一项事实可能已被替换），核验通过到 unlink 之间只有
            // 本同步段自身的 native 调用。任一变化即保护少删，残留由下一轮按新快照收敛。
            let info;
            try {
              info = statSync(join(root, item.name));
            } catch {
              return false; // stat 失败＝文件已不在或不可达，按未删处理。
            }
            if (info.mtimeMs !== item.mtimeMs || info.size !== item.size || info.birthtimeMs !== item.birthtimeMs) return false;
            if (rootTagMatchesNow(sweepRootSnap) !== true) return false;
            if (destroyProbe !== undefined && destroyProbe() !== true) return false;
            if (pendingConverge.has(base)) return false;
            const currentLive = activeKeys();
            if (currentLive === null || currentLive.has(base)) return false;
            if (stamped.length - removed <= sessionCap) return false;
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
        readFailuresClear(base);
        tornTails.delete(base);
        diskIds.delete(base);
        fileShape.delete(base);
      }
    }
    if (failure !== undefined) degrade('file-store-failed', auditKey, undefined, failure);
    // 回传五项（design §8.3 单轮决策与回传＋design B §3 永久保护停止形态）：stillOverLimit 按
    // 快照口径（stat 成功集扣除实际删除）；stat 部分失败的轮可能按快照删足而实际仍超限，链终止
    // 于该形态、留待下一次首写按新快照重算。
    return {
      converge,
      removed,
      unlinkFailed: failure !== undefined,
      stillOverLimit: stamped.length - removed > sessionCap,
      transientSkipped,
    };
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
          readFailuresClear(key);
          tornTails.delete(key);
          diskIds.delete(key);
          fileShape.delete(key);
        }
      }
    }
    ensureLoaded(key);
    const startedAt = Number.isFinite(entry?.startedAt) ? entry.startedAt : now();
    // 存储行主键（design §8.3）：kind 与 approvalId 都进键——审查记录与结算记录不互撞、同类只一条。
    const kind = entry?.kind === 'settle' ? 'settle' : 'review';
    const reviewId = reviewIdOf(key, entry?.callId, kind, entry?.approvalId, startedAt);
    // 去重按磁盘现存行核实（design B §3：写入去重不依赖读窗大小）——窗口收窄不改变去重口径。
    if (diskIds.get(key)?.has(reviewId)) return { appended: false, firstFile: false };
    // 脱敏注入位在此等待（shapeRecord 为异步）：详情字段的脱敏结果落定前不写盘，同一会话
    // 的后续写入在队列中排队（design §3.5.1 不以未清理原文先发后修）。
    const shaped = await shapeRecord(key, entry ?? {}, reviewId, plan);
    // 放宽读窗的丢弃竞态（design B §9 磁盘独立性）：脱敏等待期间 reconfigure 可能因窗口
    // 放大丢弃本键（loadedKeys 摘除）——等待返回后按现状重新合流：被丢弃的键先重放磁盘
    // 既有行（以磁盘为准），窗口引用与去重集合随之回到完整口径；未被丢弃的键走原路径。
    if (!loadedKeys.has(key)) ensureLoaded(key);
    const liveWindow = windows.get(key) ?? [];
    windows.set(key, liveWindow);
    if (diskIds.get(key)?.has(reviewId)) return { appended: false, firstFile: false };
    // 撕裂补行标志在 try 外声明（成功路径行数计数在块外使用，避免块级作用域引用失联）。
    let healLine = false;
    // 首写判定取磁盘事实（design §8.3 首写触发清扫，try 外声明同理）：追加前文件无内容
    // （不存在或零字节残壳）而本条成功＝新建会话文件——不依赖内存行数推算：上次零字节失败
    // 留下的撕裂标记会把 heal 权重计入行数，真实首写被误判为非首写、cap 下漏触发清扫。
    let fileHadContent = false;
    try {
      // 写路径预核（design B §3 L87 写入与破坏同口径）：已签发实体标签的实例在 ensureDir 前
      // 预核根仍在——已签发根消失不允许借 ensureDir 静默重建同名根（实体没了≠重建权），直接
      // 按失败拒写；待定（null 签发）实例根缺失时**先经协调器核锚授权才建根**（原祖锚被整只
      // 替换后本租约不再覆盖该位置——不产生越根 mkdir），协调器明确拒绝即拒写。未经协调器
      // 签发的直接构造实例（无 bound）保持自见回退，不在此核。
      if (rootTagBound && rootEntityTag === null && rootTagOfSync() === null) {
        if (typeof rootTagRequestor === 'function') {
          let verdict;
          try {
            verdict = rootTagRequestor();
          } catch {
            verdict = null;
          }
          if (verdict === null) {
            const noAnchorError = new Error('trace-store: pending root anchor not verifiable for append');
            noAnchorError.code = 'AFM_ROOT_UNVERIFIED';
            throw noAnchorError;
          }
        }
      } else if (rootTagBound && rootEntityTag !== null && rootTagOfSync() === null) {
        const goneError = new Error('trace-store: leased root vanished for append');
        goneError.code = 'AFM_ROOT_UNVERIFIED';
        throw goneError;
      }
      await ensureDir();
      // 单行 JSON 整行追加，进程内经每会话串行写队列同一时刻只有一个在飞（不做锁、跨进程无协调）。
      // 上次重放发现末行撕裂时先补写换行分隔，保证本条独占一行。
      const heal = tornTails.has(key) ? '\n' : '';
      healLine = heal !== '';
      try {
        fileHadContent = (await stat(join(root, `${key}.jsonl`))).size > 0;
      } catch {
        fileHadContent = false; // 不存在或不可达：按无内容处理，本条成功即首写。
      }
      // 写前最终根核（design B §3 L87「最后一次异步等待之后重新校验」）：**同步验证段**——
      // 上面 ensureDir／候选 stat 的 await 间隙里根可能已被替换（junction 指向他域根），此处
      // 在 appendFile 前一刻重取并比对：待定（无标签）先按需重签（协调器核锚＋精确位置＋
      // 占用——重签失败即身份不明），重签/签发后的标签必须与**此刻**根实体一致才写。已持
      // 租约只覆盖原根，不沿重定向进入另一域的根。候选文件本身是符号链接时同样拒写（链接
      // 目标在租约根之外，追加会越过根边界）。未经协调器签发的直接构造实例不受影响。
      if (rootTagBound) {
        tryReissueRootTag();
        const tagFinal = rootTagOfSync();
        if (rootEntityTag === null || tagFinal === null || tagFinal !== rootEntityTag) {
          const leaseError = new Error('trace-store: root lease not verifiable for append');
          leaseError.code = 'AFM_ROOT_UNVERIFIED';
          throw leaseError;
        }
        try {
          const fileLstat = lstatSync(join(root, `${key}.jsonl`), { throwIfNoEntry: false });
          if (fileLstat !== undefined && fileLstat.isSymbolicLink()) {
            const linkError = new Error('trace-store: append target is a symbolic link');
            linkError.code = 'AFM_ROOT_UNVERIFIED';
            throw linkError;
          }
        } catch (probeError) {
          if (probeError?.code === 'AFM_ROOT_UNVERIFIED') throw probeError;
          // 仅「确证不存在」（ENOENT）按首写口径放行；EACCES／EPERM／EIO 等可达性错误
          // 一律拒写——不可核不当作不存在。
          if (probeError?.code !== 'ENOENT') {
            const accessError = new Error('trace-store: append target not verifiable');
            accessError.code = 'AFM_ROOT_UNVERIFIED';
            throw accessError;
          }
        }
      }
      await appendFile(join(root, `${key}.jsonl`), `${heal}${JSON.stringify(shaped)}\n`, 'utf8');
      tornTails.delete(key);
    } catch (error) {
      // 写失败不回滚已完成的审批：记录留在内存窗口（重启即丢）并带行级未持久化标记
      // （design §8.3 写失败未持久化状态——消除只有轮转重写成功或行滚出窗口两条路径，
      // 后续写成功不消除），只审计一行。`persisted` 是内存态字段，不落盘。失败时磁盘可能
      // 已落半行（短写）——置撕裂标记，下次追加先补换行分隔（补在完整文件尾也无害：空行
      // 在重放中被过滤），不把残行粘进新记录。
      shaped.persisted = false;
      tornTails.add(key);
      // appendFile 等待期间的窗口合流（design B §9 磁盘独立性）：等待中 reconfigure 可能
      // 重配窗口（放宽丢弃本键、收紧重建数组）——恢复后按现状重新合流再入窗，不写进已被
      // 淘汰的旧数组引用（否则记录落了内存态却从回读中消失）。
      // 未持久化暂存行保活（design §8.3）：重放窗口只含磁盘行——重配丢弃与重读都会把只在
      // 内存的失败行抹掉，合流时按 reviewId 并回窗口尾部，未持久化标记不因合流消失。
      const failureMemoryOnly = (windows.get(key) ?? []).filter((row) => row?.persisted === false);
      if (!loadedKeys.has(key)) ensureLoaded(key);
      const failureWindow = windows.get(key) ?? [];
      for (const row of failureMemoryOnly) {
        if (!failureWindow.some((r) => r?.reviewId === row.reviewId)) failureWindow.push(row);
      }
      windows.set(key, failureWindow);
      // 失败行未落盘（重放不含它），但同 id 已在窗口时（极端交错）不再重复入窗。
      if (!failureWindow.some((row) => row?.reviewId === reviewId)) {
        failureWindow.push(shaped);
      }
      if (failureWindow.length > limit) failureWindow.splice(0, failureWindow.length - limit);
      degrade('file-store-failed', key, reviewId, error);
      // 失败也可能已把文件建出来（零字节或半行短写，design B §3 触发和复核）：按失败后的
      // 磁盘事实回报文件增长——文件数超限的收敛（空文件/残壳按最旧删除）交给清扫复查，
      // 不因「写入失败」漏掉文件增长这一触发。
      let failureFileExists = false;
      try {
        await stat(join(root, `${key}.jsonl`));
        failureFileExists = true;
      } catch {
      }
      return { appended: false, firstFile: !fileHadContent && failureFileExists };
    }
    // appendFile 等待期间的窗口合流（同上，成功路径）：与脱敏等待后的合流同款——写盘完成
    // 与内存入窗之间，窗口引用可能已被重配替换；合流保证「追加成功即可回读」（design B §9）
    // 不因写盘等待的间隙破缺。被重配丢弃的键此处经 ensureLoaded 从磁盘重放（新行已落盘）。
    // 重放去重（design B §9）：重放窗口与去重集合已含本行（按 reviewId）——磁盘重放已是事实
    // 源口径，再 push／再计数会把同一行复制成两行；行数与窗口都以重放结果为准，不重复入账。
    // 未持久化暂存行保活同上（design §8.3）：合流与重读都不抹内存态行。
    const successMemoryOnly = (windows.get(key) ?? []).filter((row) => row?.persisted === false);
    const replayedInFlight = !loadedKeys.has(key);
    if (replayedInFlight) ensureLoaded(key);
    let freshWindow = windows.get(key) ?? [];
    for (const row of successMemoryOnly) {
      if (!freshWindow.some((r) => r?.reviewId === row.reviewId)) freshWindow.push(row);
    }
    if (!freshWindow.some((row) => row?.reviewId === reviewId)) freshWindow.push(shaped);
    if (freshWindow.length > limit) freshWindow.splice(0, freshWindow.length - limit);
    windows.set(key, freshWindow);
    const ids = diskIds.get(key) ?? new Set();
    // 追加在途期间的重放已读入本行（list／放宽后的按需重读）：`ids` 已含本行说明磁盘事实
    // 与计数都已覆盖它——不再 +1，只调读窗不触发伪超限轮转 I/O（design B §3 L84
    // 「仅调窗口不得改变追加和轮转行为」）。
    const alreadyCounted = ids.has(reviewId);
    diskIds.set(key, ids);
    ids.add(reviewId);
    // 行数口径（design B §3 轮转取磁盘行）：重放路径的 lineCounts 已按磁盘现值（含本行）
    // 重建，不再 +1；补分隔（heal）路径同样以磁盘重读为准——上次失败可能只落了零字节或
    // 半行，权重推算（+2）无法区分，重读把半行截除后给出准确行数（新行已在盘上）。重读
    // 同样按 reviewId 并回未持久化暂存行（不落盘、不计行数）。
    const needRecount = replayedInFlight || healLine;
    if (needRecount) {
      const keepMemoryOnly = freshWindow.filter((row) => row?.persisted === false);
      loadedKeys.delete(key);
      ensureLoaded(key); // 重读后窗口/去重集/行数都回到磁盘事实（新行已在窗口，判重不重复入窗）。
      const replayWindow = windows.get(key) ?? [];
      for (const row of keepMemoryOnly) {
        if (!replayWindow.some((r) => r?.reviewId === row.reviewId)) replayWindow.push(row);
      }
      if (replayWindow.length > limit) replayWindow.splice(0, replayWindow.length - limit);
      windows.set(key, replayWindow);
    }
    const lines = (lineCounts.get(key) ?? 0) + (needRecount || alreadyCounted ? 0 : 1);
    lineCounts.set(key, lines);
    // 文件行事实随成功追加前移（降级/详情口径）：本条可解析记录进入窗口，窗口起点按新的有效
    // 记录数前移；重读或在途重放路径已按磁盘重建行事实，不再重复累加。读失败期间行事实不明，
    // 留待复核重读重建。
    if (!needRecount && !alreadyCounted && !readFailed.has(key)) {
      const shape = fileShape.get(key);
      if (shape !== undefined) shape.valid += 1;
    }
    if (lines > lineCap) await rewrite(key);
    sweepMemory(); // 内存侧会话键数与磁盘侧保持一致
    // 首写判定取行数事实（design B §3 触发和复核）：重读口径下 lines===1 即文件首次拥有
    // 完整行——零字节与半行失败都建过文件但都不含完整行，下次成功写入仍是首写、照常触发
    // 文件增长复查；stat 的 size>0 无法区分「完整行」与「残壳」，不再作为判定依据。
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
    // `diskKeepSessions=0` 关闭该维度的自动清扫（含内存登记）：不按会话数淘汰任何窗口。
    if (sessionCap === 0) return;
    // 活跃会话的内存登记不淘汰（design B §3「保留与可见性一致」）：内存键集与磁盘保留范围
    // 一致——活表在场的会话磁盘保留，内存窗口同样保留。
    const live = activeKeys();
    let keep = sessionCap;
    if (live !== null) {
      let liveInLoaded = 0;
      for (const key of loadedKeys) if (live.has(key)) liveInLoaded += 1;
      keep = Math.max(sessionCap, liveInLoaded);
    }
    for (const key of loadedKeys) {
      if (loadedKeys.size <= keep) break;
      if ((live !== null && live.has(key)) || queues.has(key)) continue;
      loadedKeys.delete(key);
      windows.delete(key);
      lineCounts.delete(key);
      diskIds.delete(key);
      fileShape.delete(key);
    }
  }

  return {
    /**
     * 签发根实体标签（design B §3 L87「使用协调器签发的身份，不自认首见」）：协调器在签发
     * 租约前 mkdir+stat 取得 birthtime|ino 并注入——此后轮转与清扫的根核验都以该标签为期望，
     * store 首次自见（可能晚于租约、其间根可能已被替换）不再作为绑定依据。非空字符串即绑定
     * （一次签发一次绑定，覆盖仅以再次签发为准）；null 表示签发时根不可核——不再自见，
     * 破坏性动作按身份不明拒做（fail-closed）。
     * @param {string | null} tag 协调器签发的根实体标签。
     * @returns {void}
     */
    bindRootTag(tag) {
      if (typeof tag === 'string' && tag.length > 0) {
        rootEntityTag = tag;
        rootTagBound = true;
      } else {
        // null／非字符串签发：身份不明——固定为「无标签」（不回落自见），拒做破坏性动作。
        rootEntityTag = null;
        rootTagBound = true;
      }
    },
    /**
     * 注入按需重签探针（design B §3 L87 待定占用的实体化提升）：协调器签发 null 时注入
     * 同步回调——持有缓存实例的 provider 不再经申请入口，提升由破坏性动作前的重签完成
     * （协调器中介 statSync，成功即绑定为签发标签；返回 null 维持身份不明）。
     * @param {() => string | null} requestor 同步重签回调。
     * @returns {void}
     */
    bindRootTagRequestor(requestor) {
      if (typeof requestor === 'function') rootTagRequestor = requestor;
    },
    /**
     * 发起一次清扫（design B §3 清扫时机）：暴露内部 requestSweep 供所有者侧外部触发——
     * 就绪扫描（存储首次创建）、配置收紧后的即时清扫与会话释放（session/disposed）钩子
     * 经 lib/index.js 的 sweepIfOwned 调用。语义与写路径触发的清扫完全一致：活表门控、
     * 待收敛保护、至多一飞合并补跑；发起不等清扫完成。
     * @returns {Promise<void>} 清扫串行链尾（永不 reject）。
     */
    sweep() {
      return requestSweep();
    },
    /**
     * 原地重配（单实例长存策略，design §8.3）：窗口与字节预算按与构造参数同款的归一规则
     * 更新——maxRecords/maxBytes 缺省或非法时回落默认值；capture 原样赋值，缺省为 undefined、
     * 按非 full 处理，与构造默认行为等价。窗口上限收缩时
     * 已加载窗口即时裁剪（读路径立刻看到新窗口）；行数上限收缩不主动重写文件，由下次写入的
     * 超限检查触发整文件重写（写路径串行，避免在读取中途动磁盘）。放大只影响后续加载与写入，
     * 已加载窗口不自动回补更多历史行。
     * `redact`/`activeSessionsOf`/`beforeDestroy` 可选：传入函数即替换现值、不传保持现值
     * （向后兼容——旧调用方只重配 capture/容量）。脱敏读取器的消费时点语义：**记录出口按
     * 消费时点生效清单脱敏**——整形路径每次现读当前读取器，读取器自身现读生效配置；存储根
     * 稳定的跨代复用与所有者变更（配置签名变化）时，调用方应重发当前代的读取器与探针闭包，
     * 使共享实例的后续写入按新代清单脱敏、破坏性终查按新代所有权判定；旧代迟到的重配由
     * 调用方以 isCurrent 守卫拦下，不得覆盖新代读取器与探针（lib/index.js createTraceStoreProvider）。
     * @param {{capture?: unknown, maxRecords?: unknown, maxBytes?: unknown, redact?: (text: string) => string | Promise<string>, activeSessionsOf?: () => string[] | null, beforeDestroy?: () => boolean}} [options] - 新配置值。
     * @returns {void}
     */
    reconfigure(options = {}) {
      captureLevel = options.capture;
      // 活表探针换发（跨代共享实例，design B §3）：存储根稳定的跨代复用时，新代 reconfigure
      // 携带自己的探针闭包——旧代闭包不再决定清扫保护口径（新代活表看不到旧代视角）。
      if (typeof options.activeSessionsOf === 'function') liveProbe = options.activeSessionsOf;
      // 所有权终查换发（同款跨代语义，design B §3 L87）：新代成为共享实例所有者时换发新代
      // 判据——首代闭包的 isCurrent 已 false，不再误拒二代的合法轮转与清扫。
      if (typeof options.beforeDestroy === 'function') destroyProbe = options.beforeDestroy;
      // 整数边界与构造同口径（design B L82）：`Number.isSafeInteger` 且 >0——非整数不静默
      // 取整（1.5 落默认而非 1）、超安全域大数落默认；显式 0 同属非法回默认。
      const nextLimit = Number.isSafeInteger(options.maxRecords) && options.maxRecords > 0
        ? options.maxRecords
        : DEFAULT_MAX_RECORDS;
      const limitGrew = nextLimit > limit;
      limit = nextLimit;
      byteLimit = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : DEFAULT_MAX_BYTES;
      // 磁盘保留重配（design B §3「存储重配失败维持上次有效策略」）：非法显式值跳过该键、
      // 维持上次有效值（可见拒绝由宿主校验层承担），合法值原地热生效——阈值收紧后由下次写入
      // 的超限检查按同会话写入顺序复查轮转；仅改读窗（maxRecords）不触发任何删除。
      if (
        Number.isFinite(options.fileMaxLines)
        && Number.isSafeInteger(options.fileMaxLines)
        && options.fileMaxLines > FILE_KEEP_LINES
      ) {
        fileCap = options.fileMaxLines;
        lineCap = fileCap;
      }
      let capTightened = false;
      if (
        Number.isFinite(options.diskKeepSessions)
        && Number.isSafeInteger(options.diskKeepSessions)
        && options.diskKeepSessions >= 0
      ) {
        capTightened = options.diskKeepSessions < sessionCap;
        sessionCap = options.diskKeepSessions;
      }
      if (typeof options.redact === 'function') redactReader = options.redact;
      for (const window of windows.values()) {
        if (window.length > limit) window.splice(0, window.length - limit);
      }
      if (limitGrew) {
        // 扩大窗口可从仍保留的文件按需重读（design B §3）：丢弃已加载窗口、下次访问重放完整
        // 文件；含未持久化暂存行的会话跳过——这些行只存在于内存，重放会抹掉未持久化状态。
        for (const key of [...loadedKeys]) {
          if ((windows.get(key) ?? []).some((row) => row?.persisted === false)) continue;
          windows.delete(key);
          lineCounts.delete(key);
          diskIds.delete(key);
          loadedKeys.delete(key);
          readFailuresClear(key);
          tornTails.delete(key);
          fileShape.delete(key);
        }
      }
      // 内存侧随新上限与活表现况收敛（design B §3「保留与可见性一致」）。
      sweepMemory();
      // 保留策略收紧即触发复查（design B §3「触发和复核」）：不等待新会话首写，清扫链按现行
      // 活表与保护登记收敛；放宽不触发删除。发起不阻塞重配返回（清扫链自承接拒绝）。
      if (capTightened) requestSweep();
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
      // 写入屏障版本与入队在同一段同步代码内更新（见 writeSeq）：协调器 flush 前读到的版本
      // 与 flush 的队列快照因此保持一致——版本已含的写入必在快照内，快照之后新发起的写入
      // 必使版本前进，不会出现「写入已发起却既不在屏障内也不被版本认出」的错位。
      writeSeq += 1;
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
          if (firstFile) requestSweep();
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
     * 按审批实例 id 做完整文件核对的详情读取（design B §4：详情端点须区分「确认无保留记录」
     * 与「读取失败」，配对行只在读窗外时由详情补齐）。状态闭集：
     * - `ok`：目标配对已从完整保留文件核对到，且无损坏行；
     * - `partial`：读到了实际内容但完整性不可证（文件有坏行、读失败只剩窗口内存行、或目标
     *   未见但文件部分损坏——不凭部分读取确认缺失）；`pair` 携带实际取得的部分，可能为 null；
     * - `failed`：读取失败且无任何可用内容（含参数非法——`reason: 'invalid-arguments'`）；
     * - `not-found`：完整读取保留文件且确认无该审批的任何行（文件缺失＝没有历史，同判）。
     * 窗口命中且窗口无损覆盖全部保留行时直接以内存判定 `ok`：有效记录数未超读窗、窗口仍
     * 含全部磁盘记录（未持久化暂存行未把旧记录挤出）、且文件没有坏行；否则重读完整持久
     * 文件逐行核对 `review` 与 `settle`（写队列串行，文件与窗口同源）——坏行落在窗口跨度外
     * 时窗口本身完整，但全量核对仍须由重读确认，不能报 `ok`。旧格式行按 `approval` 同口径
     * 合成 `approvalId`。损坏行（解析失败、非记录行与末行撕裂）跳过并计入 `corrupt`——
     * 任何损坏行都使完整性与「确认缺失」不可证。
     *
     * 重读文件时，窗口内未持久化的行（`persisted: false`——写失败后只在内存，文件里读不到）
     * 按类别并入 `pair`：磁盘已有同类行时以磁盘为准，否则取窗口行并保留行级标记。与
     * `approval()` 返回的行同口径——只在内存的结算行既不报成缺失，也不报成已持久化。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id（旧格式行为其自身 `reviewId` 全文）。
     * @returns {{status: 'ok'|'partial'|'failed'|'not-found', pair: {review?: object, settle?: object, legacy?: object} | null, reason?: string}}
     *   状态、实际取得的配对（无则为 null）与失败/部分原因。
     */
    detail(sessionId, approvalId) {
      const key = keyOf(sessionId);
      if (key === undefined || typeof approvalId !== 'string' || approvalId.length === 0) {
        return { status: 'failed', reason: 'invalid-arguments', pair: null };
      }
      ensureLoaded(key);
      const fromWindow = {};
      for (const row of windows.get(key) ?? []) {
        if (isLegacyRow(row)) {
          if (row.reviewId === approvalId) fromWindow.legacy = { ...row, approvalId: row.reviewId };
          continue;
        }
        if (row.approvalId === approvalId) {
          if (row.kind === 'settle') fromWindow.settle = { ...row };
          else fromWindow.review = { ...row };
        }
      }
      const windowHit = Object.keys(fromWindow).length > 0;
      // 窗口覆盖文件的判据取实际读取到的事实：文件没有坏行、有效记录数未超读窗、且窗口里
      // 仍保留全部磁盘记录。只看非空行数会把被窗口丢弃的坏行算成覆盖，从而在文件已损坏时
      // 误报全量 ok；未持久化暂存行把旧记录挤出窗口时同样不能凭窗口断言完整。
      const shape = fileShape.get(key);
      const windowDiskRows = (windows.get(key) ?? []).filter((row) => row?.persisted !== false).length;
      const windowCoversFile =
        shape !== undefined
        && shape.corruptBefore.length === 0
        && shape.valid <= limit
        && windowDiskRows === shape.valid;
      if (windowHit && windowCoversFile && readFailed.has(key) !== true) {
        return { status: 'ok', pair: fromWindow };
      }
      let text;
      try {
        text = readFileSync(join(root, `${key}.jsonl`), 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          // 文件缺失＝确认无保留记录（没有历史，不是读取失败）；窗口残留的内存行如实按部分呈现。
          return windowHit
            ? { status: 'partial', reason: 'file-missing-window-remainder', pair: fromWindow }
            : { status: 'not-found', pair: null };
        }
        return windowHit
          ? { status: 'partial', reason: 'read-failed', pair: fromWindow }
          : { status: 'failed', reason: 'read-failed', pair: null };
      }
      const pair = {};
      let corrupt = 0;
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue;
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          corrupt += 1;
          continue;
        }
        if (value === null || typeof value !== 'object' || typeof value.reviewId !== 'string') {
          corrupt += 1; // 可解析但不可用为记录：与窗口重放同口径计入损坏行。
          continue;
        }
        if (isLegacyRow(value)) {
          if (value.reviewId === approvalId) pair.legacy = { ...value, approvalId: value.reviewId };
          continue;
        }
        if (value.approvalId === approvalId) {
          if (value.kind === 'settle') pair.settle = { ...value };
          else pair.review = { ...value };
        }
      }
      // 窗口内未持久化的行只在内存，完整文件里读不到：磁盘缺该类行时取窗口行（保留行级标记）。
      for (const kind of ['legacy', 'review', 'settle']) {
        if (pair[kind] === undefined && fromWindow[kind]?.persisted === false) pair[kind] = fromWindow[kind];
      }
      const hit = Object.keys(pair).length > 0;
      if (hit) return corrupt > 0 ? { status: 'partial', reason: 'corrupt-lines', pair } : { status: 'ok', pair };
      return corrupt > 0
        ? { status: 'partial', reason: 'corrupt-lines', pair: null }
        : { status: 'not-found', pair: null };
    },

    /**
     * 某会话的记录读取是否处于降级（窗口可能不完整）：读失败、末行撕裂，或回读窗口跨度内
     * 存在坏行（解析失败或非记录行）即真——窗口内的记录少了坏行，列表可能缺条目。坏行
     * 位于窗口跨度之前时窗口本身完整，不置本标记；此时详情完整文件核对仍会报 partial，
     * 不凭窗口宣称全量通过。文件缺失（没有历史）与正常读取为假。读失败的键在后续查询时
     * 复核读取，磁盘恢复可读即解除；末行撕裂仍只在整文件重写成功后解除。
     * @param {string} sessionId - 会话 id。
     * @returns {boolean} 是否降级。
     */
    degraded(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined) return false;
      ensureLoaded(key);
      if (readFailed.has(key)) return true;
      return corruptInWindow(key);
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
     * 写入屏障版本（design §8.3 根切换收尾）：本实例已发起的写入次数，单调递增、不回退。
     * 协调器的根切换收尾在 `flush()` 前后各读一次——flush 只等它发起那一刻已在队列里的
     * 写任务，等待期间新发起的写入不在其屏障内；版本前进即该次屏障结果过期，不据此注销
     * 旧根（A→B→A→C 交错里旧收尾迟到返回的情形）。
     * @returns {number} 已发起的写入次数。
     */
    barrierVersion() {
      return writeSeq;
    },

    /**
     * 等全部在飞的写任务与清扫串行链（含待跑补跑）落定（测试与收尾用），并回报持久化屏障：
     * 清扫移出写任务体后，只等写队列会在清扫在飞时提前返回——验证与收尾以同一语义判定落定
     * （design §8.3）。落定本身不构成「已持久化」：屏障如实报告本实例是否仍持有只在内存的
     * 记录行（写失败后带未持久化标记的窗口行，design §8.3 写失败未持久化状态——后续写成功
     * 不消除，这些行随实例丢弃即永久丢失），有则 `ok=false`，持有方（协调器的根切换收尾）
     * 据此不注销旧根。队列与清扫链永不 reject。
     * @returns {Promise<{ok: boolean, reason?: string, unpersisted: number, sessions: number}>}
     *   `ok`＝没有未持久化行；`unpersisted`／`sessions`＝未持久化行数与涉及会话数；有未持久化
     *   行时 `reason`＝`unpersisted-records`。
     */
    async flush() {
      await Promise.all([...queues.values()]);
      await sweepTail.catch(() => {});
      let unpersisted = 0;
      let sessions = 0;
      for (const window of windows.values()) {
        let rows = 0;
        for (const row of window) {
          if (row?.persisted === false) rows += 1;
        }
        if (rows > 0) {
          unpersisted += rows;
          sessions += 1;
        }
      }
      return unpersisted === 0
        ? { ok: true, unpersisted: 0, sessions: 0 }
        : { ok: false, reason: 'unpersisted-records', unpersisted, sessions };
    },

    /**
     * 总占用计量（design B §3：64 MiB 软上限本轮只计量不删除）：统计 `reviews/` 下 JSONL 文件
     * 数与实际字节数并对照软上限如实报告；清扫决策不因总量超限删文件（`deletesOnOverCap`
     * 恒 `false`，启用总量删除须待需求 §9 真实样本比较并经用户确认）。
     * @returns {Promise<{ok: boolean, files: number, bytes: number, softCapBytes: number, overSoftCap: boolean, deletesOnOverCap: boolean, reason?: string}>} 计量结果。
     */
    async usage() {
      try {
        const names = (await readdir(root)).filter((name) => name.endsWith('.jsonl'));
        let files = 0;
        let bytes = 0;
        for (const name of names) {
          try {
            const info = await stat(join(root, name));
            files += 1;
            bytes += info.size;
          } catch {
            // stat 失败的文件不参与本次计量；计量只读，不因此触发任何清理。
          }
        }
        return {
          ok: true,
          files,
          bytes,
          softCapBytes: SOFT_TOTAL_BYTES_CAP,
          overSoftCap: bytes > SOFT_TOTAL_BYTES_CAP,
          deletesOnOverCap: false,
        };
      } catch (error) {
        return {
          ok: false,
          files: 0,
          bytes: 0,
          softCapBytes: SOFT_TOTAL_BYTES_CAP,
          overSoftCap: false,
          deletesOnOverCap: false,
          reason: String(error?.message ?? error ?? ''),
        };
      }
    },
  };
}

export default createTraceStore;
