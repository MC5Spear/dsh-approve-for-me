/**
 * 审批运行时（design §7、§8；需求 §4）——把 W1 的 gate 与调度、人工、结算、通知、审计和记录接起来。
 *
 * `createRuntime` 以依赖注入接收配置读取门、宿主服务读取器、生命周期、审查端口（W5）、材料装配端口（W2）、
 * 路由解析端口（W5）、通知投递与出口处理，内部建立：
 * - 调度器（三窗与队列，design §7.4）；
 * - 人工通道（卡片生命周期、两种计时、抢答，design §7.2）；
 * - 通知器（结构化两语文案，design §7.7）；
 * - 审计出口与记录存储（design §8.2、§8.4—§8.6）；
 * - gate（`lib/gate.js`），其 `review`／`humanHandoff`／`outlets` 端口由本模块实现。
 *
 * 状态机（design §7.1）：gate 完成 `intake → screened`（绑定、目标上限、H1—H3）后调用本模块的
 * 审查端口；端口按 `queued → assembling → reviewing` 推进，必要时与人工抢答竞速；未取得允许且 `fallback=ask`
 * 时 gate 调用人工转交端口进入 `waiting-human`；gate 结算返回终态后，本模块写记录、审计并**在结算后**发送通知。
 * 唯一结算仍由 gate 的结算令牌保证；本模块结合 gate 的结构化出口条目与端口观察落账，不重复判定终态。
 *
 * 人工卡片在 `queued` 之后才出现：排队中即可作答；未排队的请求在取得运行位后出现，仍早于审查开始。
 * 审查中作答与转人工使用同一审批 id 和同一状态源（design §7.2）。
 *
 * 审批有终态即交宿主，记录行、审计与通知在结算出口登记后由各出口自行完成，不等写入（ISS-639）。
 * 执行位在审批的工作静止后才释放：模型流与工具调用、人工等待（gate 返回前）结束后，没有残留占位的请求
 * 在记录写入静止后（结算后有界等待）才 `release`。审查端口报告模型流未确认退出时，本模块保留全局/会话/路由位
 * 并把请求登记为残留：新请求继续等待，流实际退出后追加 `exited-late` 记录并归还；宿主/插件停止时尽力收尾，
 * 仍无结局的随残留报告交出（design §7.4、§8.4）。
 *
 * 结算与归还运行位是两件事（design §7.1）：人工有效答复先到时立即结算并交宿主，不等审查任务返回，也不等
 * 记录写入；位按 `review-stream-pending` 保留到审查任务返回或保留上界，再按模型流退出与调查残留判定归还。
 * 调查子进程未确认退出按三态
 * `exited-late`／`residual`／`unconfirmed` 登记：复核窗口内继续占位，窗口耗尽归还位并计入有上限的未知残留计数，
 * 之后每笔新审批取得运行位时探测一次，追踪时限到期即停止追踪（design §7.4）。
 *
 * 路由在请求进入时解析并绑定到请求（`binding.route`／`job.route`）：调度按它限流，审查端口只校验这一条，
 * 记录的 requested（回退前的选择层目标）与 actual（实际调用）都取自同一条路由快照；排队期间的模型选择变化
 * 只作用于后续请求。解析本身在入队前受审查预算的原截止与原请求取消约束（ISS-616）：挂起或取消时请求在入队前结算，
 * 不申请运行位、不启动模型工作，端口每请求只调用一次。
 *
 * 与 gate 的接口约定（整合方注意）：gate 的 `outlets.notify` 传的是结构化条目
 * `{kind, source, rule, stage, reason, risk, language, binding}`；本模块暂存到结算后再发送。
 * gate 当前在模型拒绝时只走拒绝分支（不进入人工转交），本模块在 `fallback=ask` 且可转人工时把模型拒绝
 * 折成 `failure` 并标 `modelDeny`，让 gate 走转交分支；记录与通知仍按模型拒绝／人工作答落账。
 *
 * 本模块不修改 `lib/index.js`；整合方用返回的监听器登记宿主入口，并调用
 * `reconfigure()`／`onRetentionChanged()`／`onConcurrencyChanged()`／`stop()`。
 * @module dsh-approve-for-me/runtime
 */
import { appendFile as fsAppendFile, mkdir as fsMkdir, open as fsOpen, readFile as fsReadFile, readdir as fsReaddir, stat as fsStat, unlink as fsUnlink, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createGate } from '../gate.js';
import { createScheduler, routeKeyOf } from './scheduler.js';
import { createHumanChannel } from './human-channel.js';
import { createNotifier, NOTIFY_KINDS } from './notify.js';
import { createAuditSink, formatAuditLine, AUDIT_VERSION } from './audit.js';
import { createTraceStore } from './trace-store.js';
import * as traceStoreModule from './trace-store.js';
import { createTimeline, decisionSourceOf, failureCategoryOf, limitFactOf, FAILURE_CATEGORIES } from './stages.js';
import { decisionText } from '../core/decision-texts.js';
import { monotonicNowMs } from '../monotonic-clock.js';
import { humanFallbackAllowed } from '../core/session-kind.js';
import { defaultStopBudgets, probePids, UNCONFIRMED_RESIDUAL_MAX, UNCONFIRMED_STREAM_MAX, STREAM_SUSPEND_THRESHOLD } from '../core/local-exec.js';
import { STREAM_EXIT_WAIT_MS } from '../core/reviewer.js';
import { normalizeModelChoice, parentModelOf } from '../core/review-model.js';

/**
 * 结算后等待记录写入静止的上限：只决定没有残留占位时执行位何时归还，不在交给宿主应答的路径上；
 * 磁盘卡住到期即归还，未写完的行留在未持久化缓冲区由停止收尾继续。
 */
const RECORD_WAIT_MS = 1500;

/**
 * 停止收尾等待登记工作（记录写入、通知、清扫）的上限（ISS-621）：普通停止在期限内排空；I/O 停顿时到期返回，
 * 如实报告仍在途的数量，不无限等待卡住停用或重载。
 */
const STOP_DRAIN_MS = 2000;

/** 停止收尾等待审计出口落定的上限；到期时未写出的行随报告交出（可能丢失）。 */
const AUDIT_FLUSH_WAIT_MS = 1000;

/**
 * 调查残留的复核窗口与追踪时限（design §7.4）：窗口沿用停止预算（250 毫秒间隔、5 秒上限，约 20 次），
 * 窗口内 `residual`／`unconfirmed` 继续占用原执行位；窗口耗尽后归还位并计入未知残留，
 * 之后只在每笔新审批取得运行位时探测一次，追踪时限到期即放弃。
 */
const RESIDUAL_POLL_MS = defaultStopBudgets.residualPollMs;
const RESIDUAL_MAX_MS = defaultStopBudgets.residualMaxMs;
const RESIDUAL_TRACK_MS = defaultStopBudgets.residualTrackMs;

/**
 * 审查任务（`reviewWork`）尚未返回时人工先答的保留原因（design §7.1）：位按“退出未确认”保留，
 * 但该保留不超过审查端口的有界等待（`REVIEW_STREAM_PENDING_HOLD_MS`：模型流退出等待 `STREAM_EXIT_WAIT_MS`
 * ＋调查停止预算 `totalMs`，正是端口在 abort 后最长的自身等待）；到点后不再以该原因占位，
 * 转由模型流退出未确认与调查残留规则处理——有可等待退出路径时占位到实际退出，没有时不占位。
 */
export const REVIEW_STREAM_PENDING_HOLD_MS = STREAM_EXIT_WAIT_MS + defaultStopBudgets.totalMs;

/**
 * 进程级未确认模型流残留登记表（design §7.4）：停用、重载、配置刷新和外层运行时实例更换不清零，
 * 只有宿主进程重启（或显式删除这个符号）才清空。旧运行时停止报告与新运行时接管都读同一份计数。
 * 表内只保存有界元数据（路由计数、在途标识、退出观察器、待投递的晚到事件），不保存模型正文、
 * 推理、工具参数或请求绑定。
 */
const STREAM_REGISTRY_KEY = Symbol.for('approve-for-me.stream-residual-registry');

/** 端口已确认模型流退出的结局（design 6.5）：这些不登记残留；保留上界到点已登记的残留据此转迟到退出。 */
const CONFIRMED_STREAM_EXITS = Object.freeze(new Set(['returned', 'completed', 'rejected']));

/**
 * 进程级按文件写队列（design §8.5「路径」条）由 trace-store 持有：残留审计行的追加与审计文件的轮转、旧文件删除
 * 都经 `runWithFileWriteQueue` 排入同一路径队列串行化，运行时正常写者与登记表残留事件写者都是队列提交者；
 * `fileWritersSnapshot()` 读出未空闲项供 `getState.delivery.fileWriters` 与停用报告使用。
 */

/** 队首操作类型归一为 `append`／`rotate`／`delete`（`audit-append`、`record-append` 都按追加）。 */
const headOperationOf = (operation) => {
  const text = typeof operation === 'string' ? operation.trim().toLowerCase() : '';
  if (text === 'rotate' || text.endsWith('-rotate')) return 'rotate';
  if (text === 'delete' || text.endsWith('-delete')) return 'delete';
  return 'append';
};

const routeLabelOf = (route) => (route !== null && typeof route === 'object' && typeof route.provider === 'string' && typeof route.model === 'string'
  ? `${route.provider}/${route.model}`
  : (typeof route === 'string' && route.length > 0 ? route : '-'));


// ── 进程级残留登记表（design 第七版方向）：登记表是记录更新与审计的唯一交付者 ─────────────────────
// 每条待交付事项（初始 unconfirmed 更新行与 stream-exit-unconfirmed 审计、exited-late 更新行与
// stream-exited-late 审计、route-suspended/route-resumed/stream-residual-limit 审计）都进入登记表
// 队列；由当前活跃运行时的 worker 领取并交付，行与审计都交付后才移除。领取带令牌并在完成的同一个
// promise 里更新交付状态，停用后的旧 worker 不再领取新事项，已领取的写由新实例等待其结清，不重复写。
const STREAM_RESIDUAL_RECOVERY = '未确认调用确认退出后自动恢复原选择，否则需重启 DSH。';
const STREAM_RESIDUAL_CONCURRENCY_NOTE = '供应商实际处理的请求数可能暂时超过你设置的上限。';

const createV7StreamRegistry = (previous) => {
  const registry = {
    version: 3,
    routes: new Map(),
    pending: new Map(),
    records: [],
    /** 路由键 → Map<reservationId, reservation>：停用转存的保留位按路由分组（没有路由键的记在 `''` 下）。 */
    reservedSlots: new Map(),
    /** reservationId → 保留位：三层扣除、按 id 释放与保留位计时都从这里查。 */
    reservedAll: new Map(),
    /** reservationId → 持位记录：运行时的持位登记（每笔审查从取得路由位起到位归还止），进程级。 */
    holds: new Map(),
    callKeys: new Map(),
    eventKeys: new Set(),
    eventSeq: 0,
    overflowed: 0,
    overflowedAt: undefined,
    limitAudited: false,
    deliveries: [],
    failures: [],
    failuresOverflowed: 0,
    fileQueues: new Map(),
    workers: new Set(),
    wakeListeners: new Set(),
    /** 各运行时实例登记的清扫重查请求（design §8.5：残留事件到终态、保留位释放后重新检查被保护的文件）。 */
    sweepListeners: new Set(),
    seq: 0,
    // 进程级随机源：审查器的调用键 `{source}:{reviewId}:{callSeq}` 取自这里；登记表重建（版本升级）时沿用旧来源，
    // 审查器先于登记表建立时（单独运行）也沿用它在同一位置登记的来源，调用键的来源在进程内不重置。
    token: typeof previous?.token === 'string' && previous.token.length > 0 ? previous.token : `afr-${Math.random().toString(36).slice(2, 10)}`,
    /** 最近一个运行时实例交给登记表的计时器与时钟（保留位计时用）；没有实例时用宿主全局计时器。 */
    timers: undefined,
    now: undefined,
  };
  /**
   * 登记表快照（装配层与清扫程序直接读，不经过运行时实例）：并发读数（含 `capMax`、`globalReserved`、
   * `sessionReserved`、逐笔 `pendingReviews`）与交付读数（含带 `sessionId` 的未终态 `residualEvents`）合并成一份。
   * 活跃实例更换期间没有实例可问时，读数仍来自进程级登记表。
   */
  registry.snapshot = () => ({ ...registryConcurrencySnapshot(registry), ...registryDeliverySnapshot(registry) });
  return registry;
};

const v7RegistryOf = () => {
  let registry = globalThis[STREAM_REGISTRY_KEY];
  if (registry === undefined || registry === null || registry.version !== 3) {
    registry = createV7StreamRegistry(registry);
    globalThis[STREAM_REGISTRY_KEY] = registry;
  }
  return registry;
};

/** 文件故障不随插件重载清空；只保存有界摘要，不保留旧实例。 */
export function sharedAuditFailures() {
  const registry = v7RegistryOf();
  return registry.auditFailures ??= { failures: [], failureOverflowed: 0 };
}

/** 测试用：模拟宿主进程重启，清空进程级登记表（生产不发此调用）。 */
export function resetResidualRegistry() {
  delete globalThis[STREAM_REGISTRY_KEY];
}

/** 进程级单调来源：事件、认领、保留位与残留 id 都由同一登记表生成，重载不重置。 */
const nextRegistrySeq = (registry, prefix) => `${prefix}-${registry.token}-${(registry.seq += 1).toString(36)}`;

/**
 * 按文件写入队列（design 第八版 §8.5）：每个绝对路径一个 FIFO 队列，队首同时只有一个追加操作。
 * 运行时正常写者（经 trace-store 的 fs 包装）与登记表残留事件写者共用同一份进程级队列；
 * 旧实例已提交的在途追加仍占队首，新实例/登记表后续追加排在其后，只等实际会写同一文件的前序操作。
 */
const fileQueueOf = (registry, path) => {
  let queue = registry.fileQueues.get(path);
  if (queue === undefined) {
    queue = {
      path,
      active: undefined,
      jobs: [],
      pendingSeparator: false,
    };
    registry.fileQueues.set(path, queue);
  }
  return queue;
};

const pumpFileQueue = (registry, queue) => {
  if (queue.active !== undefined) return;
  const job = queue.jobs.shift();
  if (job === undefined) return;
  queue.active = job;
  Promise.resolve()
    .then(() => job.task())
    .then(
      (value) => job.resolve(value),
      (error) => job.reject(error),
    )
    .finally(() => {
      queue.active = undefined;
      if (queue.jobs.length > 0) pumpFileQueue(registry, queue);
      else if (!queue.pendingSeparator && registry.fileQueues.get(queue.path) === queue) registry.fileQueues.delete(queue.path);
    });
};

/** 入队一个文件操作；返回在队列内实际执行时才开始的 Promise。 */
const submitFileOperation = (registry, path, op, task) => {
  const queue = fileQueueOf(registry, path);
  return new Promise((resolve, reject) => {
    queue.jobs.push({ op, task, resolve, reject });
    pumpFileQueue(registry, queue);
  });
};

/**
 * 未空闲文件写队列快照（getState.delivery.fileWriters / 停用报告 fileWriters）：登记表内层队列（残留行与更新行）
 * 与进程级按文件写队列（审计文件的追加/轮转/删除、记录文件）合并，`headOperation` 为 `append`／`rotate`／`delete`，
 * 同一路径只列一次。旧字段 `head`／`operation` 保留给仍按旧形状读取的调用方。
 */
const registryFileWriters = (registry) => {
  const out = [];
  const seen = new Set();
  for (const queue of registry.fileQueues.values()) {
    const head = queue.active ?? queue.jobs[0];
    if (head === undefined) continue;
    const waiting = queue.active === undefined ? Math.max(0, queue.jobs.length - 1) : queue.jobs.length;
    seen.add(queue.path);
    out.push({ path: queue.path, head: head.op, operation: head.op, headOperation: headOperationOf(head.op), queued: waiting });
  }
  for (const writer of traceStoreModule.fileWritersSnapshot()) {
    if (seen.has(writer.path)) continue;
    seen.add(writer.path);
    out.push({ path: writer.path, head: writer.headOperation, operation: writer.headOperation, headOperation: writer.headOperation, queued: writer.queued });
  }
  out.sort((left, right) => left.path.localeCompare(right.path));
  return out;
};

/** 保守判断文件尾是否需要补换行（结果不确定后的下一次追加前调用）。 */
const fileNeedsSeparator = async (fs, path) => {
  try {
    if (typeof fs?.stat !== 'function') return false;
    const info = await fs.stat(path);
    if (!info || !(info.size > 0)) return false;
    if (typeof fs.open === 'function') {
      try {
        const handle = await fs.open(path, 'r');
        try {
          const buffer = Buffer.alloc(1);
          const read = await handle.read(buffer, 0, 1, info.size - 1);
          return read?.bytesRead === 1 && buffer[0] !== 10;
        } finally {
          await handle.close?.();
        }
      } catch {
        // 回退到读取小切片。
      }
    }
    if (typeof fs.readFile === 'function') {
      const content = await fs.readFile(path);
      const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      return buffer.length > 0 && buffer[buffer.length - 1] !== 10;
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * 在队列内追加一次字节串并分类结果：
 * - `done`：确认完整写入；
 * - `failed`：明确确认没有接受任何字节（打开失败、写入报告 0 字节）；
 * - `uncertain`：已接受部分/全部字节但结果报错或无法取得结果。
 * 确认未追加时可按 `retryConfirmedNone` 在同一队首原地重试（不写出第二条完整行）。
 */
const appendBytesClassified = async (fs, path, bytes, registry, queue, preferAppendFile = false) => {
  const writeOnce = async (data) => {
    const openFn = !preferAppendFile && typeof fs.open === 'function' ? fs.open.bind(fs) : undefined;
    if (openFn === undefined) {
      const appendFn = typeof fs.appendFile === 'function' ? fs.appendFile.bind(fs) : fsAppendFile;
      try {
        const result = await appendFn(path, data);
        if (result === false) return { status: 'failed', bytesWritten: 0, error: 'append returned false' };
        if (result !== null && typeof result === 'object') {
          if (result.ok === false && result.error !== undefined) {
            const bw = typeof result.bytesWritten === 'number' ? result.bytesWritten : undefined;
            return { status: bw === 0 ? 'failed' : 'uncertain', ...(bw === undefined ? {} : { bytesWritten: bw }), error: String(result.error?.message ?? result.error) };
          }
          if (typeof result.bytesWritten === 'number') {
            if (result.bytesWritten === 0) return { status: 'failed', bytesWritten: 0, error: 'append reported 0 bytes' };
            if (result.bytesWritten < data.length) return { status: 'uncertain', bytesWritten: result.bytesWritten, error: 'append reported partial bytes' };
            return { status: 'done', bytesWritten: result.bytesWritten };
          }
        }
        return { status: 'done', bytesWritten: data.length };
      } catch (error) {
        if (error?.bytesWritten === 0 || error?.appendState === 'failed') {
          return { status: 'failed', bytesWritten: 0, error: String(error?.message ?? error) };
        }
        return { status: 'uncertain', ...(typeof error?.bytesWritten === 'number' ? { bytesWritten: error.bytesWritten } : {}), error: String(error?.message ?? error) };
      }
    }
    let handle;
    try {
      handle = await openFn(path, 'a');
    } catch (error) {
      return { status: 'failed', bytesWritten: 0, error: String(error?.message ?? error) };
    }
    let written = 0;
    try {
      while (written < data.length) {
        const result = await handle.write(data, written, data.length - written);
        const count = result?.bytesWritten;
        if (!Number.isSafeInteger(count) || count < 0 || count > data.length - written) throw new Error('invalid bytesWritten');
        if (count === 0) {
          await handle.close?.();
          return { status: written === 0 ? 'failed' : 'uncertain', bytesWritten: written, error: written === 0 ? 'write reported 0 bytes' : 'write stalled after partial bytes' };
        }
        written += count;
      }
      await handle.close?.();
      return { status: 'done', bytesWritten: written };
    } catch (error) {
      await handle.close?.().catch?.(() => {});
      if (typeof error?.bytesWritten === 'number') {
        if (written === 0 && error.bytesWritten === 0) return { status: 'failed', bytesWritten: 0, error: String(error?.message ?? error) };
        return { status: 'uncertain', bytesWritten: error.bytesWritten, error: String(error?.message ?? error) };
      }
      if (written === 0 && error?.appendState === 'failed') {
        return { status: 'failed', bytesWritten: 0, error: String(error?.message ?? error) };
      }
      return { status: 'uncertain', bytesWritten: written, error: String(error?.message ?? error) };
    }
  };
  queue.PENDING = true;
  let prefix = '';
  if (queue.pendingSeparator === true) {
    try {
      if (await fileNeedsSeparator(fs, path)) prefix = '\n';
    } catch {
      // 无法检查文件尾时按不需要分隔处理，避免为不确定结果额外写字节。
    }
  }
  const payload = prefix.length > 0 ? Buffer.concat([Buffer.from(prefix, 'utf8'), bytes]) : bytes;
  return writeOnce(payload);
};

/**
 * 受控的文件追加：在进程级按文件队列内执行，确认未追加（打开失败/0 字节）时按 `retries` 原地重试。
 * 返回本次追加的分类结果和实际尝试次数，供登记表出口判断 failed/uncertain；普通记录写入
 * 以抛出错误的方式让 trace-store 按既有未持久化缓冲处理。
 */
const queuedAppendBytes = (registry, path, data, { fs, op = 'record', retries = 0, ensureDir = false, preferAppendFile = false } = {}) => {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const queue = fileQueueOf(registry, path);
  const append = async () => {
    let attempts = 0;
    let outcome;
    for (;;) {
      attempts += 1;
      if (ensureDir === true) {
        try {
          const mkdirFn = typeof fs?.mkdir === 'function' ? fs.mkdir.bind(fs) : fsMkdir;
          await mkdirFn(dirname(path), { recursive: true });
        } catch (error) {
          outcome = { status: 'failed', bytesWritten: 0, error: String(error?.message ?? error) };
          if (attempts <= retries) continue;
          return { ...outcome, attempts };
        }
      }
      outcome = await appendBytesClassified(fs, path, bytes, registry, queue, preferAppendFile);
      outcome.attempts = attempts;
      if (outcome.status === 'done') {
        queue.pendingSeparator = false;
        return outcome;
      }
      if (outcome.status === 'uncertain') {
        queue.pendingSeparator = true;
        return outcome;
      }
      // 确认未追加：可在队首重试（至多三次：首次加两次）。
      if (attempts <= retries) continue;
      return outcome;
    }
  };
  // 审计追加已在与轮转共用的文件队首执行。
  if (op !== 'audit') return submitFileOperation(registry, path, op, append);
  return append().finally(() => {
    if (!queue.pendingSeparator && registry.fileQueues.get(path) === queue) registry.fileQueues.delete(path);
  });
};

/** 普通审计也可能紧接在残缺行之后；只在同一文件队首检查。 */
export async function appendOrdinaryAudit(path, line, fs = baseFsOf()) {
  const registry = v7RegistryOf();
  const queue = fileQueueOf(registry, path);
  const prefix = queue.pendingSeparator && await fileNeedsSeparator(fs, path) ? '\n' : '';
  const data = `${prefix}${line}\n`;
  queue.pendingSeparator = true;
  const result = await fs.appendFile(path, data, 'utf8');
  if (result === false || result?.bytesWritten === 0) throw Object.assign(new Error('append reported 0 bytes'), { bytesWritten: 0 });
  if (result?.ok === false || (result?.bytesWritten !== undefined && result.bytesWritten !== Buffer.byteLength(data))) {
    throw new Error('audit append not confirmed');
  }
  queue.pendingSeparator = false;
  if (registry.fileQueues.get(path) === queue) registry.fileQueues.delete(path);
}

/** 从注入 fs 或 node:fs/promises 取默认文件系统对象。 */
const baseFsOf = (fs) => (fs !== undefined && fs !== null ? fs : {
  appendFile: fsAppendFile,
  mkdir: fsMkdir,
  open: fsOpen,
  readFile: fsReadFile,
  readdir: fsReaddir,
  stat: fsStat,
  unlink: fsUnlink,
  writeFile: fsWriteFile,
});

/** 供 trace-store 的 fs 包装：每次追加都排入进程级按文件队列，队首 Promise 未决时后续追加等待。 */
const queuedFsFor = (registry, injectedFs, onQueue) => {
  const base = baseFsOf(injectedFs);
  const fs = { ...base };
  fs.appendFile = (path, data, encoding) => {
    const resolved = String(path);
    const text = typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    // 正常 trace-store 写入：确认未追加时在队首重试至多三次（首次加两次），仍失败才交给未持久化缓冲。
    // 注入的 fs 可能只替换了 appendFile 来模拟故障：有注入时走其 appendFile，不用其未替换的 open。
    return queuedAppendBytes(registry, resolved, text, { fs: base, op: 'record', retries: 2, preferAppendFile: injectedFs !== undefined }).then((outcome) => {
      if (outcome.status === 'done') return undefined;
      const error = new Error(outcome.error ?? 'append failed');
      error.bytesWritten = outcome.bytesWritten ?? 0;
      error.appendState = outcome.status;
      error.attempts = outcome.attempts;
      throw error;
    });
  };
  onQueue?.(fs);
  return fs;
};

const wakeRegistryQueues = (registry) => {
  for (const wake of registry.wakeListeners) {
    try {
      wake();
    } catch {
      // 某个实例的队列唤醒失败不影响其他实例。
    }
  }
};

/** 清扫保护判定依据变化（残留登记、退出、交付到终态、保留位释放）后请各实例重新检查清扫（design §8.5）。 */
const requestRegistrySweep = (registry) => {
  for (const request of registry.sweepListeners ?? []) {
    try {
      request();
    } catch {
      // 清扫重查失败只影响磁盘回收，不改变登记表状态。
    }
  }
};

const reservationSummary = (reservation) => ({
  reservationId: reservation.reservationId,
  callKey: reservation.callKey,
  callSeq: reservation.callSeq,
  ...(reservation.reviewId === undefined ? {} : { reviewId: reservation.reviewId }),
  ...(reservation.attempt === undefined ? {} : { attempt: reservation.attempt }),
  ...(reservation.approvalId === undefined ? {} : { approvalId: reservation.approvalId }),
  ...(reservation.sessionId === undefined ? {} : { sessionId: reservation.sessionId }),
  ...(reservation.recordKey === undefined ? {} : { recordKey: reservation.recordKey }),
  ...(reservation.route === undefined ? {} : { route: { ...reservation.route } }),
  // 取得路由位时该路由的有效上限（design §7.4）：迟到返回转残留时沿用，不重读当前配置。
  ...(Number.isSafeInteger(reservation.admittedCap) ? { admittedCap: reservation.admittedCap } : {}),
  residualId: reservation.residualId ?? null,
  status: 'reserved',
});

/** 全部停用转存、仍在等待旧任务返回的路由保留位（扁平副本，读后不改登记表）。 */
const registryReservations = (registry) => [...registry.reservedAll.values()].map(reservationSummary);

/** 保留位的路由键（没有路由的保留位记在 `''` 下，不占路由容量）。 */
const reservationRouteKey = (reservation) => (reservation.route === undefined ? '' : `${reservation.route.provider}/${reservation.route.model}`);

/**
 * 停用转存（design §7.4「停用时转存的保留位与三层扣除」）：一条持位记录按 `reservationId` 转成登记表保留位，
 * 占用路由、全局与会话三层。同一 `reservationId` 重复转存（顶层 disposer 同步段先转、`runtime.stop()` 稍后兜底）
 * 返回已有条目，不重复占用。
 * `callKey` 是任务当前在等的那次实际调用，任务停在两轮之间时为 `null`；`pendingSince` 是占位创建时刻
 * （与实例内 `review-stream-pending` 占位同一时间线），转存时占位尚未创建就留空、由占位创建时回填。
 */
const reserveRouteSlot = (registry, input) => {
  const existing = registry.reservedAll.get(input.reservationId);
  if (existing !== undefined) return existing;
  const route = input.route !== null && typeof input.route === 'object' && typeof input.route.provider === 'string' && typeof input.route.model === 'string'
    ? { provider: input.route.provider, model: input.route.model }
    : undefined;
  const reservation = {
    reservationId: input.reservationId,
    call: input.call,
    callKey: typeof input.callKey === 'string' && input.callKey.length > 0 ? input.callKey : null,
    callSeq: Number.isSafeInteger(input.callSeq) ? input.callSeq : 0,
    reviewId: input.reviewId,
    attempt: input.attempt,
    approvalId: input.approvalId,
    sessionId: input.sessionId,
    recordKey: input.recordKey ?? input.sessionId,
    callId: input.callId,
    tool: input.tool,
    stage: input.stage,
    route,
    admittedCap: input.admittedCap,
    residualId: input.residualId ?? null,
    status: 'reserved',
    pendingSince: Number.isFinite(input.pendingSince) ? input.pendingSince : undefined,
    // 保留上界到点登记 `unavailable` 残留时要写的初始更新行模板（审批尚未结算时留空，占位创建时回填）。
    rowTemplate: input.rowTemplate,
    // 到点回调：持有占位的实例登记 unavailable 并记下 holdExpiredResidualId（见 expireReservedHold）；没有占位时留空。
    expireHold: typeof input.expireHold === 'function' ? input.expireHold : undefined,
    timer: undefined,
    cancelTimer: undefined,
  };
  const routeKey = reservationRouteKey(reservation);
  let byReservation = registry.reservedSlots.get(routeKey);
  if (byReservation === undefined) {
    byReservation = new Map();
    registry.reservedSlots.set(routeKey, byReservation);
  }
  byReservation.set(reservation.reservationId, reservation);
  registry.reservedAll.set(reservation.reservationId, reservation);
  armHoldTimer(registry, reservation);
  return reservation;
};

/** 取得路由位时分配保留位 id：与残留 id、事件 id 同一进程级来源，由作业持有到返回。 */
const allocateReservationId = (registry) => nextRegistrySeq(registry, 'rsv');

const cancelHoldTimer = (registry, reservation) => {
  if (reservation.timer === undefined) return;
  const timer = reservation.timer;
  const cancel = reservation.cancelTimer;
  reservation.timer = undefined;
  reservation.cancelTimer = undefined;
  try {
    cancel?.(timer);
  } catch {
    // 取消失败只可能让到点回调多跑一次，它按 reservationId 幂等跳过。
  }
};

/**
 * 释放保留位：只按作业持有的 `reservationId`，不按返回时的当前 `callKey` 反查。旧任务确认退出、未发起模型调用
 * 或转为残留的同一同步步骤里调用；释放后唤醒各实例的等待队列（三层扣除的读数随之变化）。
 */
const releaseReservedSlot = (registry, reservationId, related = undefined) => {
  if (reservationId === undefined) return false;
  const reservation = registry.reservedAll.get(reservationId);
  if (reservation === undefined) return false;
  cancelHoldTimer(registry, reservation);
  if (related !== undefined) {
    if (related.residualId !== undefined) reservation.residualId = related.residualId;
    if (typeof related.callKey === 'string' && related.callKey.length > 0) reservation.callKey = related.callKey;
  }
  registry.reservedAll.delete(reservationId);
  const routeKey = reservationRouteKey(reservation);
  const byReservation = registry.reservedSlots.get(routeKey);
  if (byReservation !== undefined) {
    byReservation.delete(reservationId);
    if (byReservation.size === 0) registry.reservedSlots.delete(routeKey);
  }
  wakeRegistryQueues(registry);
  // 保留位是清扫保护的依据之一（任务未返回的待决审查仍可能写该会话的记录）：释放后安排一次重查。
  requestRegistrySweep(registry);
  return true;
};

/**
 * 回填保留位的计时起点（design §7.1「保留位也有计时上界」）：转存时审批尚未结算、占位尚未创建的保留位，
 * 在随后 `lifecycle.stop` 中止触发的 `cancelled`（或人工先答）结算创建占位时补上起点与更新行模板，并开始计时。
 */
const backfillReservationHold = (registry, reservationId, input) => {
  const reservation = registry.reservedAll.get(reservationId);
  if (reservation === undefined || reservation.status !== 'reserved') return false;
  if (Number.isFinite(input?.pendingSince)) reservation.pendingSince = input.pendingSince;
  if (input?.rowTemplate !== undefined) reservation.rowTemplate = input.rowTemplate;
  if (typeof input?.callKey === 'string' && input.callKey.length > 0) reservation.callKey = input.callKey;
  if (Number.isSafeInteger(input?.callSeq)) reservation.callSeq = input.callSeq;
  // 到点回调交给持有占位的旧实例（见 expireReservedHold）：占位仍在就沿实例内路径登记，占位已离开返回 null。
  if (typeof input?.expireHold === 'function') reservation.expireHold = input.expireHold;
  armHoldTimer(registry, reservation);
  return true;
};

const hostTimers = {
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  cancel: (timer) => clearTimeout(timer),
};

/**
 * 保留位的计时上界（design §7.1）：从占位创建时刻起算 `REVIEW_STREAM_PENDING_HOLD_MS`，与实例内占位同一时长。
 * 起点尚未回填时不计时。计时器用登记表最近一次拿到的实例计时器（测试的可控时钟），没有实例时用宿主全局计时器。
 * 与实例内计时器幂等：先到点者登记残留并释放保留位，后到点者发现保留位已不存在就跳过。
 */
const armHoldTimer = (registry, reservation) => {
  cancelHoldTimer(registry, reservation);
  if (reservation.status !== 'reserved' || !Number.isFinite(reservation.pendingSince)) return;
  const timers = registry.timers ?? hostTimers;
  const now = registry.now ?? Date.now;
  const due = reservation.pendingSince + REVIEW_STREAM_PENDING_HOLD_MS;
  reservation.timer = timers.schedule(() => expireReservedHold(registry, reservation.reservationId), Math.max(0, due - now()));
  reservation.cancelTimer = timers.cancel;
};

/**
 * 保留位到点仍未返回（design §7.1「保留位也有计时上界」、§7.4）：同一同步步骤里按所带 `callKey` 登记
 * `exitPath:'unavailable'`、`waitResult:'unavailable'` 的残留（加一、判熔断），再释放三层保留位并唤醒队列；
 * `callKey` 为 `null`（任务停在两轮之间、没有在等的模型调用）时只释放。这是 `unavailable` 的第二来源：
 * 到点后任务才返回并确认退出的，同一 `residualId` 按迟到退出转 `exited-late` 并减一。
 * 保留位已不存在（旧任务先返回、或实例内计时器先到点）就按 `reservationId` 幂等跳过，不二次登记。
 */
const expireReservedHold = (registry, reservationId) => {
  const reservation = registry.reservedAll.get(reservationId);
  if (reservation === undefined || reservation.status !== 'reserved') return undefined;
  let residualId;
  if (reservation.callKey !== null) {
    // 旧实例的占位仍在（任务未返回）时走实例内到点的同一路径：它记下 `holdExpiredResidualId`，任务之后才返回并
    // 确认退出时同一 residualId 才能转 exited-late；占位已离开（`null`）或旧实例没有登记回调时按保留位自带的字段登记。
    const viaHold = typeof reservation.expireHold === 'function' ? reservation.expireHold() : null;
    if (viaHold !== null) {
      residualId = viaHold;
    } else {
      const result = registerV7Residual(registry, {
        call: reservation.call,
        callKey: reservation.callKey,
        callSeq: reservation.callSeq,
        attempt: reservation.attempt,
        reviewId: reservation.reviewId,
        approvalId: reservation.approvalId,
        sessionId: reservation.sessionId,
        recordKey: reservation.recordKey,
        callId: reservation.callId,
        tool: reservation.tool,
        stage: reservation.stage,
        route: reservation.route,
        waitedMs: REVIEW_STREAM_PENDING_HOLD_MS,
        exitPath: 'unavailable',
        registeredAt: (registry.now ?? Date.now)(),
        rowTemplate: reservation.rowTemplate,
        admittedCap: reservation.admittedCap,
      });
      residualId = result.id;
    }
  }
  // 先加一、判熔断，再释放保留位：同一个同步步骤里完成，中间没有 await。
  releaseReservedSlot(registry, reservationId, { residualId });
  return residualId;
};

const registryGlobalReserved = (registry) => registry.reservedAll.size;

const registrySessionReserved = (registry, sessionId) => {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return 0;
  let count = 0;
  for (const reservation of registry.reservedAll.values()) if (reservation.sessionId === sessionId) count += 1;
  return count;
};

/**
 * 路由的 `CapMax_R`（design §7.4「调用键、`callSeq` 与 `CapMax_R`」）：当前仍相关的在途审查（持位记录）、
 * 停用转存的保留位与已登记残留所带 `admittedCap` 的最大值；三类条目都清空后为 0。配置收紧时上界以收紧前的
 * 上限为界，所以只看条目自带的值，不读当前配置。
 */
const registryCapMaxOf = (registry, routeKey) => {
  let capMax = 0;
  const take = (route, admittedCap) => {
    if (route === undefined || `${route.provider}/${route.model}` !== routeKey) return;
    if (Number.isSafeInteger(admittedCap) && admittedCap > capMax) capMax = admittedCap;
  };
  for (const hold of registry.holds.values()) take(hold.route, hold.admittedCap);
  for (const reservation of registry.reservedAll.values()) take(reservation.route, reservation.admittedCap);
  for (const entry of registry.pending.values()) take(entry.route, entry.admittedCap);
  return capMax;
};

/** 各路由当前的 `CapMax_R`（只列仍相关条目清零前的路由；`getState.concurrency.capMax` 形状）。 */
const registryCapMax = (registry) => {
  const out = [];
  const routeKeys = new Set();
  for (const hold of registry.holds.values()) if (hold.route !== undefined) routeKeys.add(`${hold.route.provider}/${hold.route.model}`);
  for (const reservation of registry.reservedAll.values()) if (reservation.route !== undefined) routeKeys.add(`${reservation.route.provider}/${reservation.route.model}`);
  for (const entry of registry.pending.values()) if (entry.route !== undefined) routeKeys.add(entry.routeKey);
  for (const routeKey of routeKeys) {
    const capMax = registryCapMaxOf(registry, routeKey);
    if (capMax <= 0) continue;
    const slash = routeKey.indexOf('/');
    out.push({ provider: routeKey.slice(0, slash), model: routeKey.slice(slash + 1), capMax });
  }
  return out;
};

const registryRouteLabel = (route) => routeLabelOf(route);

const registryAuditBase = (entry, routeOverride = undefined) => {
  const route = routeOverride ?? entry.route;
  return {
    phase: 'review',
    sid: entry.sessionId,
    id: entry.approvalId ?? '-',
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.tool === undefined ? {} : { tool: entry.tool }),
    ...(entry.stage === undefined ? {} : { stage: entry.stage }),
    ...(route === undefined ? {} : { route: registryRouteLabel(route), model: route.model }),
    residualId: entry.id,
    holdsSlot: false,
  };
};

const initialUnconfirmedAudit = (entry, count) => {
  const route = entry.route;
  return {
    ...registryAuditBase(entry),
    action: 'stream-exit-unconfirmed',
    eventKind: 'stream-exit-unconfirmed',
    exitPath: entry.exitPath,
    waitedMs: entry.waitedMs,
    reason: `模型流未确认退出（wait ${entry.waitedMs}ms；exitPath ${entry.exitPath}）；执行位归还（slotReleased${route === undefined ? '' : `，本路由未确认在途数 ${count ?? 1}`}），不写成已清理。${STREAM_RESIDUAL_CONCURRENCY_NOTE}原因 unconfirmed-outstanding；恢复条件 unconfirmed-exit-or-host-restart：${STREAM_RESIDUAL_RECOVERY}`,
  };
};

const routeSuspendedAudit = (route, count) => ({
  phase: 'error',
  ...(route === undefined ? {} : { route: registryRouteLabel(route), model: route.model }),
  action: 'route-suspended',
  eventKind: 'route-suspended',
  resumeReason: undefined,
  reason: `未确认在途数达到阈值 ${STREAM_SUSPEND_THRESHOLD}（当前 ${count} 条）；路由 ${registryRouteLabel(route)} 已暂停发起审查。原因 unconfirmed-outstanding；恢复条件 unconfirmed-exit-or-host-restart：${STREAM_RESIDUAL_RECOVERY}${STREAM_RESIDUAL_CONCURRENCY_NOTE}`,
});

const routeResumedAudit = (entry, route, count) => ({
  phase: 'review',
  ...(route === undefined ? {} : { route: registryRouteLabel(route), model: route.model }),
  ...(entry === undefined ? {} : { sid: entry.sessionId, id: entry.approvalId ?? '-', residualId: entry.id }),
  action: 'route-resumed',
  eventKind: 'route-resumed',
  resumeReason: 'residual-exited',
  reason: `未确认在途数降至 ${count}（低于阈值 ${STREAM_SUSPEND_THRESHOLD}），路由恢复；resumeReason residual-exited。`,
});

const streamLimitAudit = (max, overflowed, entry) => ({
  phase: 'error',
  action: 'stream-residual-limit',
  eventKind: 'stream-residual-limit',
  ...(entry === undefined ? {} : { residualId: entry.id }),
  reason: `未确认模型流完整记录超过上限 ${max} 条，已溢出 ${overflowed} 条；路由计数、熔断与退出观察器仍保留，溢出条目不写逐条呈现。`,
});

const lateExitAudit = (entry, late, overflowed) => {
  const error = late.error === undefined ? undefined : String(late.error?.message ?? late.error);
  return {
    ...registryAuditBase(entry),
    action: 'stream-exited-late',
    eventKind: 'stream-exited-late',
    exitPath: entry.exitPath,
    waitedMs: late.waitedMs,
    lateChunksDropped: late.lateChunksDropped === 1 ? 1 : 0,
    reason: `模型流在未确认后实际退出（总等待 ${late.waitedMs}ms${error === undefined ? '' : `，退出路径报错：${error}`}${late.lateChunksDropped === 1 ? '；迟到数据块已丢弃（至多一块）' : ''}）；slotReleased: true${overflowed === true ? '；该条完整记录已溢出，仍写退出更新行' : ''}。${STREAM_RESIDUAL_CONCURRENCY_NOTE}`,
  };
};

const removeRegistryDelivery = (registry, item) => {
  if (item.removed === true) return;
  item.removed = true;
  registry.eventKeys.delete(item.dedupeKey);
  item.status = 'done';
  item.claimToken = undefined;
  item.rowClaimToken = undefined;
  item.auditClaimToken = undefined;
  const index = registry.deliveries.indexOf(item);
  if (index >= 0) registry.deliveries.splice(index, 1);
  // 两个出口都到终态：该会话的「无在途写入」保护可能解除，安排一次清扫重查（design §8.5）。
  requestRegistrySweep(registry);
};

const OUTLET_TERMINAL = new Set(['done', 'failed', 'uncertain']);
const MAX_OUTLET_ATTEMPTS = 3;

const recordDeliveryFailure = (registry, item, outlet, error) => {
  const text = String(error?.message ?? error ?? 'write-failed');
  const entry = {
    eventId: item.eventId,
    residualId: item.residueId,
    residueId: item.residueId,
    eventKind: item.type,
    type: item.type,
    outlet: outlet === 'row' ? 'record' : outlet,
    attempts: outlet === 'row' ? item.rowAttempts : item.auditAttempts,
    state: outlet === 'row' ? item.rowState : item.auditState,
    lastError: text,
  };
  registry.failures = registry.failures.filter((itemFailure) => !(itemFailure.eventId === entry.eventId && itemFailure.outlet === entry.outlet));
  registry.failures.push(entry);
  if (registry.failures.length > 32) {
    registry.failures.shift();
    registry.failuresOverflowed += 1;
  }
};

/** 取一个活跃 worker；没有活跃实例（停用/重载间隙）时事项留在队列等新实例接管。 */
const activeRegistryWorker = (registry) => {
  for (const worker of registry.workers) if (worker.active === true) return worker;
  return undefined;
};

/**
 * 分发待交付事件（design 第八版 §7.4）：事件按 eventId 顺序 FIFO；记录出口与审计出口分别认领、
 * 分别记状态与 claimToken，一个出口未交付不占住另一个出口或后续事件的另一出口。记录出口在
 * 等待结算行时、审计出口在异步脱敏时都不能让后续事件越过。两个出口均到终态后移出活动队列。
 */
const dispatchRegistryDeliveries = (registry) => {
  let guard = 0;
  let loop = true;
  while (loop && guard < 1000) {
    guard += 1;
    loop = false;
    const worker = activeRegistryWorker(registry);
    if (worker === undefined) return;
    const auditHead = registry.deliveries.find((item) => !item.removed && !OUTLET_TERMINAL.has(item.auditState));
    const rowHead = registry.deliveries.find((item) => !item.removed && !OUTLET_TERMINAL.has(item.rowState));
    for (const item of [...registry.deliveries]) {
      if (item.removed === true) continue;
      if (item === auditHead && item.auditFields !== undefined && item.auditClaim === undefined) {
        const token = nextRegistrySeq(registry, 'claim');
        item.auditState = 'writing';
        item.auditClaim = { worker: worker.id, token };
        item.auditClaimToken = token;
        item.claimToken = token;
        item.status = 'writing';
        const finishAudit = (result) => {
          if (item.removed || item.auditClaimToken !== token) return;
          const delivered = result !== null && typeof result === 'object' && 'delivered' in result ? result.delivered === true : result !== false;
          const state = result !== null && typeof result === 'object' ? result.state : undefined;
          const bump = result !== null && typeof result === 'object' && Number.isSafeInteger(result.attempts) ? Math.max(1, result.attempts) : 1;
          const errorText = result !== null && typeof result === 'object' ? result.error : undefined;
          if (delivered) {
            item.auditState = 'done';
            item.auditDone = true;
          } else {
            item.auditAttempts = (item.auditAttempts ?? 0) + bump;
            item.auditLastError = String(errorText ?? item.auditLastError ?? 'write-failed');
            if (state === 'uncertain') {
              item.auditState = 'uncertain';
              recordDeliveryFailure(registry, item, 'audit', item.auditLastError);
            } else if (item.auditAttempts >= MAX_OUTLET_ATTEMPTS) {
              item.auditState = 'failed';
              recordDeliveryFailure(registry, item, 'audit', item.auditLastError);
            } else {
              item.auditState = 'pending';
            }
          }
          item.auditClaimPromise = undefined;
          item.auditClaim = undefined;
          item.auditClaimToken = undefined;
          if (OUTLET_TERMINAL.has(item.auditState) && OUTLET_TERMINAL.has(item.rowState)) removeRegistryDelivery(registry, item);
          else item.status = OUTLET_TERMINAL.has(item.auditState) || OUTLET_TERMINAL.has(item.rowState) ? 'partial' : 'pending';
          dispatchRegistryDeliveries(registry);
        };
        let auditResult;
        try {
          auditResult = worker.audit(item.auditFields);
        } catch (error) {
          auditResult = { delivered: false, state: 'uncertain', attempts: 1, error: String(error?.message ?? error) };
        }
        if (auditResult !== null && typeof auditResult === 'object' && typeof auditResult.then === 'function') {
          item.auditClaimPromise = Promise.resolve(auditResult).then(
            (value) => finishAudit(value),
            (error) => finishAudit({ delivered: false, state: 'uncertain', attempts: 1, error: String(error?.message ?? error) }),
          );
        } else {
          finishAudit(auditResult);
          loop = true;
        }
      }
      if (item === rowHead && item.rowEntry !== undefined && item.rowClaim === undefined && item.afterWritePending !== true) {
        if (item.rowTemplateMissing) {
          item.rowState = 'failed';
          item.rowLastError = 'settlement record unavailable';
          recordDeliveryFailure(registry, item, 'row', item.rowLastError);
          loop = true;
        } else {
          if (worker.hasStore !== true || worker.active !== true) {
            if (worker.hasStore !== true) {
              item.rowState = 'done';
              item.rowDone = true;
              loop = true;
            }
          } else {
            const token = nextRegistrySeq(registry, 'claim');
            item.rowState = 'writing';
            item.rowClaim = { worker: worker.id, token };
            item.rowClaimToken = token;
            item.claimToken = token;
            item.status = 'writing';
            let pending;
            try {
              pending = worker.storeRecord(item.rowEntry);
            } catch (error) {
              pending = Promise.reject(error);
            }
            if (pending === undefined) {
              item.rowState = 'done';
              item.rowDone = true;
              item.rowClaim = undefined;
              item.rowClaimToken = undefined;
              loop = true;
            } else {
              const ownsClaim = () => !item.removed && item.rowClaimToken === token;
              item.rowClaimPromise = Promise.resolve(pending).then((delivered) => {
                if (!ownsClaim()) return;
                const value = delivered !== null && typeof delivered === 'object' ? delivered : { delivered: delivered !== false };
                if (value.delivered === true) {
                  item.rowState = 'done';
                  item.rowDone = true;
                } else {
                  const bump = Number.isSafeInteger(value.attempts) ? Math.max(1, value.attempts) : 1;
                  item.rowAttempts = (item.rowAttempts ?? 0) + bump;
                  item.rowLastError = String(value.error ?? item.rowLastError ?? 'write-failed');
                  if (value.state === 'uncertain') {
                    item.rowState = 'uncertain';
                    recordDeliveryFailure(registry, item, 'row', item.rowLastError);
                  } else {
                    item.rowState = 'failed';
                    recordDeliveryFailure(registry, item, 'row', item.rowLastError);
                  }
                }
              }, (error) => {
                if (!ownsClaim()) return;
                item.rowAttempts = (item.rowAttempts ?? 0) + 1;
                item.rowLastError = String(error?.message ?? error);
                item.rowState = 'uncertain';
                recordDeliveryFailure(registry, item, 'row', item.rowLastError);
              }).then(() => {
                if (!ownsClaim()) return;
                item.rowClaimPromise = undefined;
                item.rowClaim = undefined;
                item.rowClaimToken = undefined;
                if (OUTLET_TERMINAL.has(item.auditState) && OUTLET_TERMINAL.has(item.rowState)) removeRegistryDelivery(registry, item);
                else item.status = OUTLET_TERMINAL.has(item.auditState) || OUTLET_TERMINAL.has(item.rowState) ? 'partial' : 'pending';
                dispatchRegistryDeliveries(registry);
              });
            }
          }
        }
      }
      if (OUTLET_TERMINAL.has(item.auditState) && OUTLET_TERMINAL.has(item.rowState)) {
        removeRegistryDelivery(registry, item);
        loop = true;
        continue;
      }
      if (item.rowClaim === undefined && item.auditClaim === undefined) {
        item.claimToken = undefined;
        if (item.status === 'writing') item.status = 'pending';
      }
    }
  }
};

/**
 * 把一项登记表交付（审计、更新行或二者）排入队列。更新行要排在本请求结算行之后落盘（design §8.4
 * 「读取以最新行为准」）：旧实例停用后，结算行由它的记录存储写，更新行可能由新实例的出口写，两条写链
 * 互不排序；先等结算写入落定（有界之外仍按出口重试）再认领更新行。
 * @param {object} registry
 * @param {object} input - `afterWrite` 是已知的结算写入承诺；`awaitTemplate` 表示更新行要等结算行模板。
 * @param {object} [awaitJob] - 结算行尚未写出的提前登记所属作业：交付项不引用作业，只把等待回调登记到
 *   作业侧（`templateAwaiters`），由 `releaseAwaitingTemplate` 兑现；作业已兑现时直接按其结算写入订阅。
 */
const enqueueRegistryDelivery = (registry, input, awaitJob) => {
  const dedupeKey = input.dedupeKey ?? (input.transitionId !== undefined
    ? `${input.residueId ?? '-|'}:${input.type}:${input.transitionId}`
    : `${input.residueId ?? '-'}:${input.type}:${input.eventKind ?? input.auditFields?.eventKind ?? ''}`);
  if (registry.eventKeys.has(dedupeKey)) return undefined;
  registry.eventKeys.add(dedupeKey);
  registry.eventSeq = (registry.eventSeq ?? 0) + 1;
  const item = {
    eventId: nextRegistrySeq(registry, 'evt'),
    order: registry.eventSeq,
    dedupeKey,
    type: input.type,
    residueId: input.residueId,
    // 事件所属会话：清扫保护据此判定该会话是否仍有未到终态的交付（design §8.5）。
    sessionId: typeof input.sessionId === 'string' && input.sessionId.length > 0
      ? input.sessionId
      : (input.auditFields?.sid ?? input.rowEntry?.sessionId),
    status: 'pending',
    claimToken: undefined,
    transitionId: input.transitionId,
    auditFields: input.auditFields === undefined || input.transitionId === undefined
      ? input.auditFields
      : { ...input.auditFields, transitionId: input.transitionId },
    rowEntry: input.rowEntry,
    auditState: input.auditFields === undefined ? 'done' : 'pending',
    rowState: input.rowEntry === undefined ? 'done' : 'pending',
    auditDone: input.auditFields === undefined,
    rowDone: input.rowEntry === undefined,
    auditClaim: undefined,
    rowClaim: undefined,
    auditClaimToken: undefined,
    rowClaimToken: undefined,
    auditAttempts: 0,
    rowAttempts: 0,
    auditLastError: undefined,
    rowLastError: undefined,
    rowClaimPromise: undefined,
    removed: false,
  };
  registry.deliveries.push(item);
  const settled = (template) => {
    if (input.awaitTemplate) {
      if (template?.kind === 'settle') item.rowEntry = { ...template, ...item.rowEntry };
      else item.rowTemplateMissing = true;
    }
    item.afterWritePending = false;
    if (item.removed !== true) dispatchRegistryDeliveries(registry);
  };
  /** 直接在结算写入上订阅：写入落定或失败后兑现，与结算路径登记的更新行落在同一轮微任务。 */
  const subscribeSettleWrites = (writes, template) => {
    item.afterWritePending = true;
    if (writes === undefined) Promise.resolve().then(() => settled(template));
    else Promise.resolve(writes).then(() => settled(template), () => settled(template));
  };
  if (input.awaitTemplate === true && awaitJob !== undefined) {
    // 结算行尚未写出：此刻没有可等的写入承诺，等待回调登记到作业侧，结算出口写出结算行后兑现
    // （见 releaseAwaitingTemplate）。作业已兑现才到的迟到更新行只取模板与结算写入，不留作业引用。
    if (awaitJob.templateReleased === true) {
      subscribeSettleWrites(awaitJob.settleWrites, awaitJob.settleTemplate);
    } else {
      item.afterWritePending = true;
      (awaitJob.templateAwaiters ??= new Set()).add(settled);
    }
  } else if (input.afterWrite !== undefined && typeof input.afterWrite.then === 'function') {
    subscribeSettleWrites(input.afterWrite, undefined);
  }
  dispatchRegistryDeliveries(registry);
  return item;
};

/**
 * 登记表条目的残留摘要（停用报告 `residuals` 与诊断读数）。平铺字段保持既有形状；`stream.wait` 嵌套形状
 * 按端口 `stream.wait` 结算结果的口径给出等待结局（`status`）、已等待时长、退出路径是否可等待（`waitPath`）
 * 与迟到数据块数，供停用日志与设置页区分「仍在等」「等不到结局」「路径不可等待」。
 */
const streamRecordSummaryFromEntry = (entry) => ({
  kind: 'stream',
  residualId: entry.id,
  ...(entry.reviewId === undefined ? {} : { reviewId: entry.reviewId }),
  approvalId: entry.approvalId,
  sessionId: entry.sessionId,
  ...(entry.tool === undefined ? {} : { tool: entry.tool }),
  ...(entry.callId === undefined ? {} : { callId: entry.callId }),
  ...(entry.stage === undefined ? {} : { stage: entry.stage }),
  status: entry.status,
  ...(entry.callKey === undefined ? {} : { callKey: entry.callKey }),
  ...(entry.callSeq === undefined ? {} : { callSeq: entry.callSeq }),
  ...(entry.recordKey === undefined ? {} : { recordKey: entry.recordKey }),
  ...(entry.route === undefined ? {} : { route: { ...entry.route } }),
  ...(Number.isSafeInteger(entry.admittedCap) ? { admittedCap: entry.admittedCap } : {}),
  waitedMs: entry.waitedMs,
  exitPath: entry.exitPath,
  ...(entry.waitResult === undefined ? {} : { waitResult: entry.waitResult }),
  ...(entry.lateChunksDropped === 1 ? { lateChunksDropped: 1 } : {}),
  stream: {
    wait: {
      status: entry.waitResult ?? 'unavailable',
      waitedMs: entry.waitedMs,
      waitPath: entry.waitPath ?? (entry.wait === undefined ? 'unavailable' : 'waitable'),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      lateChunksDropped: entry.lateChunksDropped === 1 ? 1 : 0,
    },
  },
  holdsSlot: false,
  slotReleased: true,
});

/**
 * 残留更新行（design §8.4「读取以最新行为准」）：复制本请求的结算行模板，再附 `residualId` 与退出事实。
 * @param {object|undefined} template - 不含正文的结算行模板（提前登记条目在结算行写出后由交付项并入）；没有模板时不写行。
 * @param {string} residualId
 * @param {object} streamExit
 * @returns {object|undefined}
 */
const residualRowEntryOf = (template, residualId, streamExit) => (
  template === undefined ? undefined : { ...template, residualId, streamExit, update: true }
);

const settleRegistryEntry = (registry, entry, outcome, options = {}) => {
  if (entry.waitSettled === true) return;
  entry.waitSettled = true;
  const lateInput = outcome !== null && typeof outcome === 'object' ? outcome : { status: 'unconfirmed' };
  const status = typeof lateInput.status === 'string' ? lateInput.status : 'unconfirmed';
  // 退出更新行同样排在本请求结算行之后：登记时带的写入承诺在迟到退出（可能就在结算的同一轮）时仍然适用。
  const afterWrite = options.afterWrite ?? entry.afterWrite;
  entry.wait = undefined;
  if (status === 'unconfirmed') {
    // 退出路径本身未能确认结束：不减计数、不解除熔断、不写 exited-late、不再观察；残留保留到宿主重启。
    // exitPath 保持登记时的路径（window-elapsed/unavailable），只记 waitResult 为 unconfirmed。
    // stream-exit-unconfirmed 只在首次登记写一次，这里不再补写第二条。
    entry.waitResult = 'unconfirmed';
    entry.status = 'unconfirmed';
    return;
  }
  const error = lateInput.error === undefined ? undefined : String(lateInput.error?.message ?? lateInput.error);
  const late = {
    status,
    waitedMs: Number.isFinite(lateInput.waitedMs) ? Math.max(0, Math.round(lateInput.waitedMs)) : entry.waitedMs,
    lateChunksDropped: lateInput.lateChunksDropped === 1 ? 1 : 0,
    ...(error === undefined ? {} : { error }),
  };
  entry.status = 'exited-late';
  entry.waitResult = status;
  entry.lateChunksDropped = late.lateChunksDropped;
  entry.lateWaitedMs = late.waitedMs;
  entry.call.ended = true;
  if (registry.callKeys.get(entry.callKey) === entry.id) registry.callKeys.delete(entry.callKey);
  registry.pending.delete(entry.id);
  if (entry.overflowed !== true) {
    const index = registry.records.indexOf(entry);
    if (index >= 0) registry.records.splice(index, 1);
  }
  const template = entry.rowTemplate;
  entry.rowTemplate = undefined;
  let resumed = false;
  let countAfter;
  const routeState = entry.routeKey === undefined ? undefined : registry.routes.get(entry.routeKey);
  if (routeState !== undefined) {
    routeState.outstanding = Math.max(0, routeState.outstanding - 1);
    countAfter = routeState.outstanding;
    if (routeState.suspended === true && routeState.outstanding < STREAM_SUSPEND_THRESHOLD) {
      routeState.suspended = false;
      resumed = true;
    }
    if (routeState.outstanding === 0 && routeState.suspended !== true) registry.routes.delete(entry.routeKey);
  }
  const rowEntry = residualRowEntryOf(template, entry.id, {
    status: 'exited-late',
    waitedMs: late.waitedMs,
    lateChunksDropped: late.lateChunksDropped,
    ...(error === undefined ? {} : { error }),
  });
  const awaitJob = entry.awaitTemplate === true ? entry.awaitJob : undefined;
  enqueueRegistryDelivery(registry, {
    type: 'stream-exited-late',
    residueId: entry.id,
    auditFields: lateExitAudit(entry, late, entry.overflowed === true),
    rowEntry,
    awaitTemplate: entry.awaitTemplate,
    ...(afterWrite === undefined ? {} : { afterWrite }),
  }, awaitJob);
  // 条目离开登记表：解除它与作业的临时关联（等待回调已登记到作业侧，兑现时直接取模板）。
  if (awaitJob !== undefined) awaitJob.templateAwaitingEntries?.delete(entry);
  entry.awaitJob = undefined;
  if (resumed === true) {
    enqueueRegistryDelivery(registry, {
      type: 'route-resumed',
      residueId: entry.id,
      transitionId: `${entry.id}:resume:${countAfter}`,
      auditFields: routeResumedAudit(entry, entry.route, countAfter),
    });
  }
  // 条目离开登记表：相关会话的清扫保护可能解除，安排一次重查。
  requestRegistrySweep(registry);
};

/**
 * 把仍在途的退出结局挂到已登记条目上继续观察（design §7.4「调用键、`callSeq` 与 `CapMax_R`」）：
 * 保留位到点已按 `unavailable` 登记、端口随后移交同一 `callKey` 的 `stream.wait` 时，条目与计数保留、
 * 挂上观察器等真实退出再按迟到退出减一，`exitPath` 保持登记时的 `unavailable` 不改。只挂一次；
 * 条目已结算或已不再观察（`stream.wait` 以 `unconfirmed` 结束）时不改。
 */
const attachRegistryWait = (registry, entry, wait) => {
  if (entry === undefined || entry.waitSettled === true || entry.wait !== undefined || typeof wait?.then !== 'function') return false;
  entry.wait = wait;
  entry.waitResult = 'pending';
  entry.waitPath = 'waitable';
  Promise.resolve(wait).then(
    (outcome) => settleRegistryEntry(registry, entry, outcome),
    (error) => settleRegistryEntry(registry, entry, { status: 'rejected', error }),
  );
  return true;
};

const registerV7Residual = (registry, input) => {
  // 只有实际发起点创建调用状态。旧回调持有原状态，不能凭过期字符串重建已退出的调用。
  const { call, callKey } = input;
  if (!call || call.key !== callKey || call.ended) return { duplicate: true, id: call?.id };
  if (call.id !== undefined) {
    const existing = registry.pending.get(call.id);
    if (existing !== undefined) attachRegistryWait(registry, existing, input.wait);
    return { duplicate: true, entry: existing, id: call.id };
  }
  const id = nextRegistrySeq(registry, 'res');
  call.id = id;
  registry.callKeys.set(callKey, id);
  const route = input.route !== null && typeof input.route === 'object' && typeof input.route.provider === 'string' && typeof input.route.model === 'string'
    ? { provider: input.route.provider, model: input.route.model }
    : undefined;
  const routeKey = route === undefined ? undefined : `${route.provider}/${route.model}`;
  const registeredAt = Number.isFinite(input.registeredAt) ? input.registeredAt : Date.now();
  const waitedMs = Number.isFinite(input.waitedMs) ? Math.max(0, Math.round(input.waitedMs)) : 0;
  const entry = {
    id,
    call,
    callKey,
    callSeq: Number.isSafeInteger(input.callSeq) ? input.callSeq : undefined,
    reviewId: input.reviewId,
    recordKey: input.recordKey ?? input.sessionId,
    approvalId: input.approvalId,
    sessionId: input.sessionId,
    callId: input.callId,
    tool: input.tool,
    stage: input.stage,
    route,
    routeKey,
    // 取得路由位时该路由的有效上限（design §7.4）：迟到返回转残留时沿用保留位所带的值，不重读当前配置。
    admittedCap: Number.isSafeInteger(input.admittedCap) ? input.admittedCap : undefined,
    waitedMs,
    exitPath: input.exitPath,
    waitResult: typeof input.wait?.then === 'function' ? 'pending' : 'unavailable',
    // 登记时退出路径是否可等待：有 stream.wait 的是 `waitable`；端口拿不到可等待退出对象、或保留上界到点
    // 先行登记的是 `unavailable`（之后端口移交同一 callKey 的 stream.wait 时只挂观察器，不改这里）。
    waitPath: typeof input.wait?.then === 'function' ? 'waitable' : 'unavailable',
    status: 'unconfirmed',
    registeredAt,
    overflowed: false,
    waitSettled: false,
    wait: typeof input.wait?.then === 'function' ? input.wait : undefined,
    rowTemplate: input.rowTemplate,
    // 本请求结算行的写入承诺：初始更新行与之后的退出更新行都排在它之后落盘。
    awaitTemplate: input.awaitTemplate,
    // 结算行尚未写出时的临时关联：兑现（releaseAwaitingTemplate）后清除，条目只留模板与结算写入承诺。
    awaitJob: input.awaitTemplate === true ? input.awaitJob : undefined,
    afterWrite: typeof input.afterWrite?.then === 'function' ? input.afterWrite : undefined,
  };
  let countAfter;
  if (routeKey !== undefined) {
    let routeState = registry.routes.get(routeKey);
    if (routeState === undefined) {
      routeState = { provider: route.provider, model: route.model, outstanding: 0, suspended: false };
      registry.routes.set(routeKey, routeState);
    }
    routeState.outstanding += 1;
    countAfter = routeState.outstanding;
    entry.suspendedNow = routeState.suspended;
  }
  if (registry.records.length >= UNCONFIRMED_STREAM_MAX) {
    const evicted = registry.records.shift();
    if (evicted !== undefined) {
      evicted.overflowed = true;
      // 完整展示摘要移出 `records`，但登记项保留写更新行所需的固定模板与元数据；迟到退出仍写 exited-late 更新行。
      registry.overflowed += 1;
      if (registry.overflowedAt === undefined) registry.overflowedAt = registeredAt;
      if (registry.limitAudited !== true) {
        registry.limitAudited = true;
        enqueueRegistryDelivery(registry, {
          type: 'stream-residual-limit',
          residueId: evicted.id,
          transitionId: `limit:${registry.overflowed}`,
          auditFields: streamLimitAudit(UNCONFIRMED_STREAM_MAX, registry.overflowed, evicted),
        });
      }
    }
  }
  registry.records.push(entry);
  registry.pending.set(entry.id, entry);
  if (entry.awaitJob !== undefined) (entry.awaitJob.templateAwaitingEntries ??= new Set()).add(entry);
  const initialRowEntry = residualRowEntryOf(input.rowTemplate, entry.id, { status: 'unconfirmed', waitedMs, exitPath: entry.exitPath });
  enqueueRegistryDelivery(registry, {
    type: 'stream-exit-unconfirmed',
    residueId: entry.id,
    auditFields: initialUnconfirmedAudit(entry, countAfter),
    rowEntry: initialRowEntry,
    awaitTemplate: entry.awaitTemplate,
    ...(entry.afterWrite === undefined ? {} : { afterWrite: entry.afterWrite }),
  }, entry.awaitJob);
  if (routeKey !== undefined && entry.suspendedNow !== true) {
    const routeState = registry.routes.get(routeKey);
    if (routeState !== undefined && routeState.outstanding >= STREAM_SUSPEND_THRESHOLD) {
      routeState.suspended = true;
      enqueueRegistryDelivery(registry, {
        type: 'route-suspended',
        residueId: entry.id,
        transitionId: `${entry.id}:suspend:${routeState.outstanding}`,
        auditFields: routeSuspendedAudit(route, routeState.outstanding),
      });
    }
  }
  if (entry.wait !== undefined) {
    Promise.resolve(entry.wait).then(
      (outcome) => settleRegistryEntry(registry, entry, outcome),
      (error) => settleRegistryEntry(registry, entry, { status: 'rejected', error }),
    );
  }
  // 残留条目进入登记表改变路由的 CapMax_R 与清扫保护判定：安排一次清扫重查（受保护的文件不会被删）。
  requestRegistrySweep(registry);
  return { duplicate: false, entry, id };
};

const attachRegistryWorker = (registry, worker) => {
  registry.workers.add(worker);
  dispatchRegistryDeliveries(registry);
};

const detachRegistryWorker = (registry, worker) => {
  worker.active = false;
  registry.workers.delete(worker);
  dispatchRegistryDeliveries(registry);
};

const registryReservedByRoute = (registry) => {
  const counts = {};
  for (const [routeKey, byReservation] of registry.reservedSlots) {
    if (routeKey === '') continue;
    counts[routeKey] = byReservation.size;
  }
  return counts;
};

/**
 * 按路由的保留位数（getState.concurrency.reservedSlots / 停用报告 reservedSlots 形状）：`count` 是该路由仍在等
 * 旧任务返回的保留位数，`admittedCap` 是它们取得路由位时有效上限的最大值（design §7.4 的 `CapMax_R` 来源之一），
 * `reservations` 逐笔列出（带 `sessionId`，清扫保护按会话查）。
 */
const registryReservedRouteCounts = (registry) => {
  const out = [];
  for (const [routeKey, byReservation] of registry.reservedSlots) {
    if (routeKey === '' || byReservation.size === 0) continue;
    const reservations = [...byReservation.values()].map(reservationSummary);
    const route = reservations.find((reservation) => reservation.route !== undefined)?.route
      ?? (() => {
        const slash = routeKey.indexOf('/');
        return { provider: routeKey.slice(0, slash), model: routeKey.slice(slash + 1) };
      })();
    const caps = reservations.map((reservation) => reservation.admittedCap).filter((cap) => Number.isSafeInteger(cap));
    out.push({
      provider: route.provider,
      model: route.model,
      count: byReservation.size,
      ...(caps.length === 0 ? {} : { admittedCap: Math.max(...caps) }),
      reservations,
    });
  }
  return out;
};

/** 各会话仍在等旧任务返回的保留位数（会话层扣除与清扫保护的按会话读数）。 */
const registrySessionReservedCounts = (registry) => {
  const counts = {};
  for (const reservation of registry.reservedAll.values()) {
    if (typeof reservation.sessionId !== 'string' || reservation.sessionId.length === 0) continue;
    counts[reservation.sessionId] = (counts[reservation.sessionId] ?? 0) + 1;
  }
  return counts;
};

const registryEventsSnapshot = (registry) => registry.deliveries.map((item) => ({
  eventId: item.eventId,
  residualId: item.residueId,
  residueId: item.residueId,
  eventKind: item.type,
  type: item.type,
  ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
  state: item.status,
  ...(item.transitionId === undefined ? {} : { transitionId: item.transitionId }),
  auditState: item.auditState,
  recordState: item.rowState,
  auditDone: item.auditDone === true || item.auditState === 'done',
  recordDone: item.rowDone === true || item.rowState === 'done',
  auditAttempts: item.auditAttempts ?? 0,
  recordAttempts: item.rowAttempts ?? 0,
  auditClaimToken: item.auditClaimToken,
  recordClaimToken: item.rowClaimToken,
  writingOutlets: [item.auditState === 'writing' ? 'audit' : undefined, item.rowState === 'writing' ? 'record' : undefined].filter(Boolean),
  ...(item.auditLastError === undefined ? {} : { auditLastError: item.auditLastError }),
  ...(item.rowLastError === undefined ? {} : { recordLastError: item.rowLastError }),
}));

const registryDeliverySnapshot = (registry) => ({
  events: registryEventsSnapshot(registry),
  failures: registry.failures.map((failure) => ({ ...failure, residualId: failure.residualId ?? failure.residueId })),
  failuresOverflowed: registry.failuresOverflowed,
  failureOverflowed: registry.failuresOverflowed,
  fileWriters: registryFileWriters(registry),
  residualEvents: registryEventsSnapshot(registry),
  activeEvents: registry.deliveries.length,
});

const registryConcurrencySnapshot = (registry) => {
  const routeSuspended = [];
  let unconfirmedStreams = 0;
  for (const routeState of registry.routes.values()) {
    unconfirmedStreams += routeState.outstanding;
    if (routeState.suspended === true) {
      routeSuspended.push({ provider: routeState.provider, model: routeState.model, unconfirmedOutstanding: routeState.outstanding });
    }
  }
  return {
    unconfirmedStreams,
    unconfirmedStreamsOverflowed: registry.overflowed,
    unconfirmedStreamsOverflowedAt: registry.overflowedAt,
    routeSuspended,
    streamSuspendThreshold: STREAM_SUSPEND_THRESHOLD,
    reservedSlots: registryReservedRouteCounts(registry),
    reservedByRoute: registryReservedByRoute(registry),
    // 三层扣除里的全局层：停用转存的保留位总数；会话层按会话各自扣除（`sessionReserved`）。
    globalReserved: registryGlobalReserved(registry),
    sessionReserved: registrySessionReservedCounts(registry),
    pendingReviews: registryReservations(registry),
    // 各路由当前的 CapMax_R（design §7.4）：相关条目取得路由位期间的最大有效上限，条目清空后不再列出。
    capMax: registryCapMax(registry),
  };
};

const HUMAN_KINDS = Object.freeze(['human-allow', 'human-deny']);
const REVIEW_KINDS = Object.freeze(['model-allow', 'model-deny', 'timeout', 'failure']);

/** 安全取数。 */
const safe = (fn, fallback = undefined) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/**
 * 参数摘要：只取命令文本与键名，不复制全文（design §8.4）。
 *
 * 这里不裁剪命令文本（ISS-668）：记录出口先按出口规则处理敏感内容，再按显示长度裁剪。
 * 若在这里先截断，跨越截断点的敏感值只剩前半段，出口规则就匹配不到，默认摘要与磁盘记录
 * 都会留下原文片段。
 * @param {unknown} args - 工具参数。
 * @returns {string|undefined}
 */
export function argsSummaryOf(args) {
  if (args === null || typeof args !== 'object') return typeof args === 'string' ? args : undefined;
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '';
  const keys = Object.keys(args).slice(0, 16).join(',');
  return command ? `${command} [${keys}]` : `[${keys}]`;
}

/** 来源标注：未提供就是未提供，不从结果倒推。 */
const sourceText = (value) => (typeof value === 'string' && value.length > 0 ? value : 'not-provided');

/** 审查尝试次数：W5 返回逐次明细数组，旧端口返回数字；两者都如实换算为次数。 */
const attemptsOf = (verdict) => (Array.isArray(verdict?.attempts)
  ? verdict.attempts.length
  : Number.isSafeInteger(verdict?.attempts) ? verdict.attempts : undefined);

/**
 * 请求进入时生效配置里的模型侧语言（`language.agent`，默认 `en`）。审查端口的超时／排队／装配／故障原因、
 * 通知与审查提示都按它取词，不读发送时的实时配置：一次申请中途改语言不改变本条请求的任何文案
 * （需求 §6.4.6「使用请求进入时的 language.agent」）。
 * @param {object} [cfg] - 请求进入时的配置快照（`job.cfg`）。
 * @returns {'zh' | 'en'}
 */
const agentLanguageOf = (cfg) => (cfg?.language?.agent === 'zh' ? 'zh' : 'en');

/**
 * 装配环节预算耗尽的审查结论（需求 §4.2）。`whileQueued` 为真说明预算实际是在排队期间耗尽的，按装配环节超时
 * 结算并说明发生在排队；入队前已耗尽、或未排队就取得执行位时只说装配前已耗尽，不提排队。
 * @param {'zh' | 'en'} language - 请求进入时的 `language.agent`；原因文案与结论外框同语。
 * @param {boolean} whileQueued - 预算是否在排队期间耗尽。
 * @param {object} [extra] - 附加字段（如排队等待时长）。
 * @returns {{kind: 'timeout', reason: string, failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, occurredWhileQueued?: true}}
 */
const assembleTimeoutVerdict = (language, whileQueued, extra = {}) => (whileQueued
  ? { kind: 'timeout', reason: decisionText(language, 'assemble-timeout-queued'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, occurredWhileQueued: true, ...extra }
  : { kind: 'timeout', reason: decisionText(language, 'assemble-timeout-before-queue'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, expiredBeforeQueue: true, ...extra });

/**
 * 建立运行时。
 * @param {object} deps
 * @param {{read: Function}} deps.config - 配置读取门（`createConfigGate`）。
 * @param {Record<string, () => unknown>} [deps.services] - 宿主服务读取器。
 * @param {object} deps.lifecycle - 生命周期句柄。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal, deadlineAt?: number, remainingMs?: number, approvalId?: string, route?: object, language?: string}) => Promise<object>} [deps.review] - W5 审查端口。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal}) => Promise<object|undefined>} [deps.assemble] - W2 材料装配端口（取得运行位后调用）。
 * @param {(binding: object, cfg: object, ctx: {signal: AbortSignal}) => Promise<object|undefined>|object|undefined} [deps.resolveRoute] - W5 路由快照端口：`{provider, model, effort, layer, fallbackReason}`。
 *   `ctx.signal` 在审查预算到点或原请求取消时中止，端口应把它传给宿主的目录读取；结果迟到时运行时不再使用。
 * @param {(agent: object, text: string) => void|Promise<void>} [deps.deliver] - 通知投递（`agent.inject`）。
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [deps.redact] - 出口敏感内容处理（隔离实现由装配方注入）。
 * @param {(agent: object, info: object) => unknown} [deps.registerIdentity] - H4 身份登记端口（透传 gate）。
 * @param {string} [deps.recordsDir] - 记录目录；缺省不建存储（两个 trace 端点返回 `failed` 且 `readState: 'unreadable'`）。
 * @param {object} [deps.fs] - 记录存储的文件系统注入。
 * @param {(sessionId: string) => boolean} [deps.isSessionLive] - 清扫时判断会话是否仍存活。
 * @param {(pid: number) => boolean} [deps.isPidAlive]
 * @param {(line: string) => void} [deps.writeAudit] - 审计落点（缺省 stderr）。
 * @param {{warn: Function}} [deps.log]
 * @param {() => number} [deps.now] - 墙钟。
 * @param {() => number} [deps.monotonicNow] - 单调时钟。
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @param {Function} [deps.createGate] - 测试注入。
 * @returns {object} 运行时句柄。
 */
export function createRuntime(deps = {}) {
  const config = deps.config;
  const lifecycle = deps.lifecycle;
  const now = deps.now ?? Date.now;
  const mono = deps.monotonicNow ?? monotonicNowMs;
  const log = deps.log ?? { warn: () => {} };
  const gateFactory = deps.createGate ?? createGate;
  const schedule = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  /** 未知残留存活探测的 `kill(pid, 0)` 实现（测试注入；缺省 Node `process.kill`），不启动子进程。 */
  const probeKill = deps.kill ?? ((pid, sig) => process.kill(pid, sig));
  const readCfg = () => safe(() => config?.read(), undefined) ?? { ok: false };

  // ── 出口：审计、记录、通知 ────────────────────────────────────────────────
  const streamRegistry = v7RegistryOf();
  // 保留位计时与登记表时钟用本实例的（测试注入可控时钟）；实例更换后以最近一个实例为准。
  streamRegistry.timers = { schedule, cancel: cancelTimer };
  streamRegistry.now = now;
  /** 本实例持位记录的归属标记（Symbol 比较，不进任何输出）。 */
  const instanceId = Symbol('approve-for-me.runtime');
  const redactOutlet = typeof deps.redact === 'function' ? deps.redact : undefined;
  /** 出口处理：按消费时点的规则清单处理文本；失败时返回占位。 */
  const redactText = async (text) => {
    if (typeof redactOutlet !== 'function') return text;
    const read = readCfg();
    const patterns = read.ok && Array.isArray(read.cfg?.context?.redactPatterns) ? read.cfg.context.redactPatterns : [];
    if (patterns.length === 0) return text;
    const value = await redactOutlet(text, patterns);
    return typeof value === 'string' ? value : '[redaction-unavailable]';
  };

  const audit = createAuditSink({
    settings: () => {
      const read = readCfg();
      const cfg = read.ok ? read.cfg : {};
      return {
        enabled: cfg.audit?.enabled,
        includePrompt: cfg.audit?.includePrompt,
        includeRaw: cfg.audit?.includeRaw,
        maxLineBytes: cfg.audit?.maxLineBytes,
        redactPatterns: cfg.context?.redactPatterns,
        auditEverySkip: cfg.trigger?.auditEverySkip,
      };
    },
    write: deps.writeAudit,
    redact: redactOutlet,
    now,
  });

  const store = deps.recordsDir
    ? createTraceStore({
        dir: deps.recordsDir,
        fs: queuedFsFor(streamRegistry, deps.fs),
        now,
        isSessionLive: deps.isSessionLive,
        isPidAlive: deps.isPidAlive,
        redact: redactText,
        onDegrade: (event) => audit.record({ phase: 'error', sid: event.sessionId, action: 'store-degraded', reason: `${event.degraded}: ${event.reason ?? ''}` }),
        // 延迟清扫与闲后重查经运行时同一套计时器：测试用可控时钟驱动，生产用宿主全局计时器。
        setTimeout: schedule,
        clearTimeout: cancelTimer,
        // 每轮清扫前按当前配置刷新磁盘保留参数（design §9.2「清扫时生效」）。
        beforeSweep: refreshRetention,
      })
    : undefined;

  /** 安装状态端口（W7 RPC）：读取在 `lib/runtime/install-state.js`，此处只转发。 */
  const installState = deps.installState;

  const notifier = createNotifier({
    settings: () => {
      const read = readCfg();
      const cfg = read.ok ? read.cfg : {};
      return { inject: cfg.ui?.inject, injectMaxBytes: cfg.ui?.injectMaxBytes, language: cfg.language?.agent, redactPatterns: cfg.context?.redactPatterns };
    },
    redact: redactOutlet,
    deliver: deps.deliver,
    onResult: (info) => audit.record({ phase: 'notice', id: info.approvalId, inject: info.result === 'sent' || info.result === 'redact-failed-partial' ? 'yes' : 'no', reason: info.result }),
    now,
  });

  const scheduler = createScheduler({
    now: mono,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    // 停用转存的保留位（design §7.4 三层扣除）：每次准入现读进程级登记表，不缓存；旧实例停用期间
    // 新实例的路由、全局与会话容量都要先扣掉这些仍在等旧任务返回的位。
    reserved: {
      route: (routeKey) => streamRegistry.reservedSlots.get(routeKey)?.size ?? 0,
      global: () => registryGlobalReserved(streamRegistry),
      session: (sessionId) => registrySessionReserved(streamRegistry, sessionId),
    },
  });
  const human = createHumanChannel({ now: mono, wallNow: now, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout });

  /** 按生效配置重算容量与记录参数（设置保存后调用；每次请求进入时也会重算容量）。 */
  function reconfigure() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update({ max: concurrency.max, perSession: concurrency.perSession, models: concurrency.models, queueMax: concurrency.queueMax });
    store?.reconfigure({
      capture: cfg.ui?.trace?.capture,
      maxRecords: cfg.ui?.trace?.maxRecords,
      maxBytes: cfg.ui?.trace?.maxBytes,
      diskKeepSessions: cfg.ui?.trace?.diskKeepSessions,
      diskMaxBytes: cfg.ui?.trace?.diskMaxBytes,
      redact: redactText,
    });
  }

  /**
   * 读取前按当前配置重算读取类参数（design §9.2：`maxRecords`／`maxBytes` 读取时生效），设置页保存后不经
   * `reconfigure()` 也对下一次列表与详情读取生效。只重算这两项：采集档按请求进入时的快照落在行上（design §9.1），
   * 不随读取改变；磁盘保留参数由 `refreshRetention` 在每轮清扫前刷新。读取记录不是清扫的触发点，这里不安排清扫（相关缺陷）。
   */
  function refreshReadPlan() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.setReadLimits({ maxRecords: cfg.ui?.trace?.maxRecords, maxBytes: cfg.ui?.trace?.maxBytes });
  }

  /**
   * 清扫开始前按当前配置刷新磁盘保留参数（design §9.2：`diskKeepSessions`／`diskMaxBytes` 清扫时生效）。
   * 设置页保存不经过 `reconfigure()`：没有这一步，存储会一直按启动时的保留值清扫——用户把维度改回 `0`
   * 停止清扫后，下一次清扫仍按旧值删除记录（相关缺陷）。只刷新参数、不安排清扫，由调用它的那轮清扫接着判断。
   */
  function refreshRetention() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.setRetention({ diskKeepSessions: cfg.ui?.trace?.diskKeepSessions, diskMaxBytes: cfg.ui?.trace?.diskMaxBytes });
  }

  /**
   * 设置保存只改了磁盘保留参数时调用（宿主对 volatile 字段原地更新、不重启插件，经 `loader/volatile-update` 通知，由入口接线）：
   * 按当前配置刷新两个保留维度并安排一次延迟清扫（design §8.5「设置保存后重新检查」）。启动时 0/0 不安排清扫，用户之后
   * 打开保留，没有这一步就要等下一次写入、会话结束或停止才收敛（相关缺陷）。删除仍由延迟清扫按保护规则执行：这里不立即
   * 清扫，也不碰读取类参数与采集档（它们按请求进入时的快照或读取时生效）。
   */
  function onRetentionChanged() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.reconfigure({ diskKeepSessions: cfg.ui?.trace?.diskKeepSessions, diskMaxBytes: cfg.ui?.trace?.diskMaxBytes });
  }

  /**
   * 设置保存只改了并发容量三维时调用（宿主对 volatile 字段原地更新、不重启插件，经 `loader/volatile-update` 通知，
   * 由入口接线）：按当前配置重算全局、单会话与模型路由容量，并让调度器立刻重查队列（design §7.4「放宽容量后主动
   * 唤醒队列」；ISS-614）。只更新这三项容量：不重配记录参数、不安排清扫，也不改动队列容量与在途审查的计时——
   * 调度器的 `update()` 只启动此刻能启动的等待者，收紧容量不抢占、不中断在途审查。
   */
  function onConcurrencyChanged() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update({ max: concurrency.max, perSession: concurrency.perSession, models: concurrency.models });
  }

  // ── 在途结算后工作（通知、记录）与请求登记 ────────────────────────────────
  /** @type {Set<Promise>} */
  const extras = new Set();
  /** 登记一项结算后工作：永不 reject；停用时由生命周期等待。 */
  function track(promise) {
    const wrapped = Promise.resolve(promise).catch(() => undefined);
    extras.add(wrapped);
    wrapped.then(() => extras.delete(wrapped));
    lifecycle.enter(wrapped);
    return wrapped;
  }
  /** 等待所有登记工作落定；测试与收尾用。 */
  async function idle() {
    while (extras.size > 0) await Promise.all([...extras]);
  }

  /** 有界等待：`promise` 先落定返回 `true`，到点返回 `false`；到点不取消 promise 本身。 */
  async function settlesWithin(promise, ms) {
    if (!(ms > 0)) return false;
    let timer;
    const bounded = new Promise((resolve) => {
      timer = schedule(() => resolve(false), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([Promise.resolve(promise).then(() => true, () => true), bounded]);
    } finally {
      cancelTimer(timer);
    }
  }

  /**
   * 在 `ms` 内排空登记工作（ISS-621）：等待期间新登记的工作也一并等待；到期返回 `drained=false` 与仍在途的数量，
   * 不无限等待——记录写入、通知或清扫卡住时，停用与重载仍能返回并如实报告残留。
   * @param {number} ms
   * @returns {Promise<{drained: boolean, pendingExtras: number}>}
   */
  async function drainExtrasWithin(ms) {
    const deadline = mono() + ms;
    for (;;) {
      const pending = [...extras];
      if (pending.length === 0) return { drained: true, pendingExtras: 0 };
      const left = deadline - mono();
      if (left <= 0) return { drained: false, pendingExtras: extras.size };
      await settlesWithin(Promise.allSettled(pending), left);
    }
  }

  /** @type {Map<string, object[]>} 会话 id → 尚未被端口认领的请求登记（先进先出）。 */
  const unclaimedBySession = new Map();
  /**
   * 审批 id → 已认领登记。gate 会依次调用审查端口与人工转交端口；两个端口必须拿到同一登记
   * （同一时间线、同一卡片、同一代理），不能在第二次调用时另建一份。
   * @type {Map<string, object>}
   */
  const claimedJobs = new Map();
  /** @type {Set<object>} 在途登记。 */
  const jobs = new Set();

  const sessionKeyOf = (binding) => (typeof binding?.sessionId === 'string' && binding.sessionId.length > 0 ? binding.sessionId : typeof binding?.sessionInfo?.id === 'string' ? binding.sessionInfo.id : '');

  /**
   * 端口首次调用时认领请求登记：优先 callId 精确匹配，否则按会话先进先出。
   * 没有登记时建一个没有代理的登记（通知按代理不可用记录）。
   */
  const claimJob = (binding) => {
    const approvalId = typeof binding?.approvalId === 'string' && binding.approvalId.length > 0 ? binding.approvalId : undefined;
    // 同一审批的多个端口（审查 → 人工转交）复用第一次认领的登记；否则第二次会丢失时间线、
    // 卡片与发起代理，人工待决便无法出现（设计 §7.2）。
    if (approvalId !== undefined) {
      const claimed = claimedJobs.get(approvalId);
      if (claimed !== undefined) {
        claimed.binding = binding;
        return claimed;
      }
    }
    const sessionId = sessionKeyOf(binding);
    const callId = typeof binding?.callId === 'string' && binding.callId.length > 0 ? binding.callId : undefined;
    const list = unclaimedBySession.get(sessionId) ?? [];
    let index = callId === undefined ? 0 : list.findIndex((job) => job.callId === callId);
    if (index < 0) index = 0;
    let job = list[index];
    if (job !== undefined) {
      list.splice(index, 1);
      if (list.length === 0) unclaimedBySession.delete(sessionId);
    } else {
      const read = readCfg();
      job = { agent: undefined, callId, sessionId, cfg: read.ok ? read.cfg : {}, t0Mono: mono(), t0Wall: now(), claimed: false, timeline: undefined };
      jobs.add(job);
    }
    job.claimed = true;
    job.approvalId = approvalId;
    if (approvalId !== undefined) claimedJobs.set(approvalId, job);
    job.binding = binding;
    if (binding !== null && typeof binding === 'object') {
      if (binding.requester === undefined) binding.requester = job.agent;
      if (binding.ceiling === undefined) binding.ceiling = job.cfg?.allowEscalationTo;
    }
    return job;
  };

  const ensureTimeline = (job) => {
    if (job.timeline === undefined) job.timeline = createTimeline({ now: mono, queueCountsTowardReview: job.cfg?.concurrency?.queueCountsTowardReview === true, t0: job.t0Mono });
    return job.timeline;
  };

  // ── 残留模型流与执行位（design §7.4、§8.4、§13.3；ISS-599） ────────────────
  /**
   * 已结算但模型流未确认退出的请求登记。它的全局位、会话位与路由位继续占用：结果产生不等于工作退出，
   * 位只在流实际退出后归还；宿主/插件停止时尽力收尾，仍无结局的随残留报告交出（不写成已清理）。
   * @type {Set<object>}
   */
  const residualStreams = new Set();

  /**
   * 未知残留计数（design §7.4）：复核窗口耗尽后仍未确认退出的调查项，`status` 为 `residual` 或 `unconfirmed`。
   * 计数达到 `UNCONFIRMED_RESIDUAL_MAX` 时新的 `process_list` 被拒；确认全部 PID 消失或追踪到期即移出。
   * 它只是一个有界的状态，不占执行位——窗口耗尽的项不得继续挡住无关正常审批。
   * @type {Set<object>}
   */
  const unknownResiduals = new Set();

  /**
   * 进程级未确认模型流登记表（design §7.4）：创建实例时接管，计数、熔断、健康行与停用报告都从这里读。
   * 观察器由登记表持有；实例停止时注销事件监听，之后到达的退出事件留在队列等新实例补记。
   */
  const auditLogPath = typeof deps.auditLogPath === 'string' && deps.auditLogPath.length > 0
    ? deps.auditLogPath
    : typeof deps.auditPath === 'string' && deps.auditPath.length > 0
      ? deps.auditPath
      : undefined;
  const auditQueuePath = auditLogPath ?? '(audit.log)';

  /** 残留审计行：按消费时点的规则处理文本并裁剪，再由受控写者/按文件队列写出。 */
  const residualAuditLineOf = async (fields) => {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const patterns = Array.isArray(cfg.context?.redactPatterns) ? cfg.context.redactPatterns : [];
    if (cfg.audit?.enabled === false) return undefined;
    const out = { ...fields };
    if (redactOutlet !== undefined && patterns.length > 0) {
      for (const key of ['reason', 'tool', 'route', 'model']) {
        if (typeof out[key] !== 'string' || out[key].length === 0) continue;
        try {
          const value = await redactOutlet(out[key], patterns);
          out[key] = typeof value === 'string' ? value : (key === 'reason' ? '[redaction-unavailable]' : '-');
        } catch {
          out[key] = key === 'reason' ? '[redaction-unavailable]' : '-';
        }
      }
    }
    let { line } = formatAuditLine(out, { now: now() });
    const max = Number.isSafeInteger(cfg.audit?.maxLineBytes) && cfg.audit.maxLineBytes >= 0 ? cfg.audit.maxLineBytes : 4096;
    if (max > 0 && Buffer.byteLength(line, 'utf8') > max) {
      const short = formatAuditLine({ ...out, reason: '', truncated: true }, { now: now() }).line;
      if (Buffer.byteLength(short, 'utf8') <= max) line = short;
      else {
        const compact = `[approve-for-me] v=${AUDIT_VERSION} ts=${new Date(now()).toISOString()} id=${String(out.id ?? '-')} truncated=true`;
        line = Buffer.byteLength(compact, 'utf8') <= max ? compact : Buffer.from(compact, 'utf8').subarray(0, max).toString('utf8');
      }
    }
    return line;
  };

  /**
   * 残留审计出口（与记录出口独立）：仅确认未追加（0 字节/打开失败）在同一队首重试至多三次；
   * 结果不确定不重试，标 uncertain，避免 audit.log 出现第二条完整行。
   * 追加排在审计文件的进程级按文件写队列上（design §8.5）：与正常审计的轮转、旧文件删除串行，一次追加要么落在
   * 轮转之前（计入旧文件），要么落在之后（写入新文件），不会插在改名与新建之间丢失；2 MiB 的计数由审计文件
   * 每次写出前 stat 取实际大小，残留行因此同样计入。
   */
  const writeResidualAudit = (line) => {
    if (line === undefined) return { delivered: true };
    if (auditLogPath !== undefined) {
      deps.mirrorResidualAudit?.(line);
      const fs = baseFsOf(deps.auditFs);
      const append = () => queuedAppendBytes(streamRegistry, auditLogPath, `${line}\n`, {
        fs, op: 'audit', retries: MAX_OUTLET_ATTEMPTS - 1, ensureDir: true, preferAppendFile: typeof fs.open !== 'function',
      }).then((outcome) => {
        if (outcome.status === 'done') return { delivered: true };
        return {
          delivered: false,
          state: outcome.status === 'uncertain' ? 'uncertain' : 'failed',
          attempts: outcome.attempts ?? (outcome.status === 'uncertain' ? 1 : MAX_OUTLET_ATTEMPTS),
          error: outcome.error ?? 'write-failed',
        };
      });
      if (deps.auditFile?.writeResidual) return deps.auditFile.writeResidual(line, append);
      return traceStoreModule.runWithFileWriteQueue(auditLogPath, append, 'append');
    }
    const writer = typeof deps.writeAudit === 'function'
      ? deps.writeAudit
      : (text) => { process.stderr.write(`${text}\n`); };
    return submitFileOperation(streamRegistry, auditQueuePath, 'audit', async () => {
      const expected = Buffer.byteLength(`${line}\n`, 'utf8');
      let attempts = 0;
      let lastError = 'write-failed';
      while (attempts < MAX_OUTLET_ATTEMPTS) {
        attempts += 1;
        try {
          const result = await writer(line);
          if (result === false) {
            lastError = 'write returned false';
            continue;
          }
          if (result !== null && typeof result === 'object' && typeof result.bytesWritten === 'number') {
            if (result.bytesWritten === 0) {
              lastError = result.error === undefined ? 'write reported 0 bytes' : String(result.error?.message ?? result.error);
              continue;
            }
            if (result.bytesWritten < expected) {
              return { delivered: false, state: 'uncertain', attempts, error: 'write reported partial bytes' };
            }
            return { delivered: true };
          }
          return { delivered: true };
        } catch (error) {
          if (error?.bytesWritten === 0 || error?.appendState === 'failed') {
            lastError = String(error?.message ?? error);
            continue;
          }
          return { delivered: false, state: 'uncertain', attempts, error: String(error?.message ?? error) };
        }
      }
      return { delivered: false, state: 'failed', attempts: MAX_OUTLET_ATTEMPTS, error: lastError };
    });
  };

  const residualWorker = {
    id: `runtime-${(streamRegistry.seq += 1)}`,
    active: true,
    hasStore: store !== undefined,
    audit: (fields) => track(residualAuditLineOf(fields).then((line) => writeResidualAudit(line)).catch((error) => ({
      delivered: false,
      state: 'uncertain',
      attempts: 1,
      error: String(error?.message ?? error),
    }))),
    storeRecord: (entry) => {
      if (store === undefined) return undefined;
      // 只读取本次追加的结果，不借用同路径其他写入的状态。明确未写的重试已在文件队首完成。
      let failure;
      return track(store.record(entry, (error) => { failure = error; })).then((delivered) => {
        if (delivered === true) return { delivered: true };
        return {
          delivered: false,
          state: failure?.appendState === 'uncertain' ? 'uncertain' : 'failed',
          attempts: failure?.attempts ?? 1,
          error: failure?.message ?? 'record not written',
        };
      });
    },
  };
  let runtimeStopping = false;

  attachRegistryWorker(streamRegistry, residualWorker);
  const wakeSchedulerForReservations = () => scheduler.wake?.();
  streamRegistry.wakeListeners.add(wakeSchedulerForReservations);
  /**
   * 清扫重查请求（design §8.5）：登记表的交付到终态、残留登记或退出、保留位释放都会改变「该会话无在途写入」
   * 的判定，清扫程序据此重新检查被保护的会话文件；清扫自身在删除前复核，不依赖这里再次判断。
   */
  const requestSweepForRegistry = () => {
    if (store === undefined) return;
    try {
      Promise.resolve(store.sweep()).catch(() => {});
    } catch {
      // 清扫重查失败只影响磁盘回收，下次写入或保护期到期仍会重查。
    }
  };
  streamRegistry.sweepListeners.add(requestSweepForRegistry);

  /** 停止时注销 worker，之后到达的登记与退出留在登记表队列由新实例补记（旧实例不再写出）。 */
  const detachStreamRegistry = () => {
    runtimeStopping = true;
    streamRegistry.wakeListeners.delete(wakeSchedulerForReservations);
    streamRegistry.sweepListeners.delete(requestSweepForRegistry);
    detachRegistryWorker(streamRegistry, residualWorker);
  };

  /**
   * 从审查端口的结论里取模型流退出结局。`unconfirmed` 时把剩余退出 promise 交给残留登记；
   * 已确认（returned/completed）或报错（rejected）的退出只记录，不占位。
   * @param {object} job
   * @param {object | undefined} verdict
   */
  const captureStreamExit = (job, verdict) => {
    let exit = verdict?.streamExit;
    const streamWait = verdict?.streamWait;
    if ((exit === null || exit === undefined || typeof exit !== 'object' || typeof exit.status !== 'string')
      && streamWait !== null && streamWait !== undefined && typeof streamWait === 'object') {
      // 越过实际发起点但拿不到可等待退出对象：waitPath 为 unavailable，按未确认退出登记且不挂观察器。
      if (streamWait.waitPath === 'unavailable' || streamWait.status === 'unavailable') {
        exit = {
          status: streamWait.status === 'unconfirmed' ? 'unconfirmed' : 'unconfirmed',
          waitedMs: typeof streamWait.waitedMs === 'number' ? streamWait.waitedMs : 0,
          ...(streamWait.error === undefined ? {} : { error: streamWait.error }),
        };
        job.streamExitPath = 'unavailable';
      }
    }
    if (exit === null || exit === undefined || typeof exit !== 'object' || typeof exit.status !== 'string') return;
    const wait = verdict.streamExitWait;
    job.streamExit = {
      status: exit.status,
      ...(typeof exit.waitedMs === 'number' && Number.isFinite(exit.waitedMs) ? { waitedMs: Math.max(0, Math.round(exit.waitedMs)) } : {}),
      ...(exit.error === undefined ? {} : { error: String(exit.error?.message ?? exit.error) }),
      ...(typeof verdict?.streamCallId === 'string' && verdict.streamCallId.length > 0 ? { streamCallId: verdict.streamCallId } : {}),
      ...(job.streamExitPath === undefined ? {} : { exitPath: job.streamExitPath }),
      wait: typeof wait?.then === 'function' ? wait : undefined,
    };
  };

  const modelCallStartedOf = (job) => job.modelCallStarted === true || job.timeline?.stage === 'reviewing';

  /**
   * 旧任务返回时释放停用转存的保留位（与残留登记同一步调用）：只按作业持有的 `reservationId`，不按返回时的
   * 当前 `callKey` 反查（design §7.4）。没有转存过的作业（正常路径、或转存前就已返回）没有保留位，什么都不做。
   */
  const releaseJobReservation = (job, related = undefined) => {
    if (job.reservationId === undefined) return;
    const id = job.reservationId;
    job.reservationId = undefined;
    releaseReservedSlot(streamRegistry, id, related);
  };

  /**
   * 持位登记（design §7.4「停用时转存的保留位与三层扣除」）：每笔审查从取得路由位起、到执行位归还止，按
   * `reservationId` 在进程级登记表索引一条记录——三层占用（路由／全局／会话）、当前在等的那次调用（`callKey`、
   * `callSeq`，停在两轮之间时 `callKey` 为 `null`）、取得路由位时该路由的有效上限（`admittedCap`）与审查标识。
   * 不依赖 `jobs` 集合：gate 返回时登记已移出 `jobs`，人工先答或取消后挂着的审查不在其中。
   * 停用时 `reserveInFlightRouteSlotsSync()` 同步遍历本实例的持位记录转存保留位；`CapMax_R` 从在途审查的记录读上限。
   * @param {object} job
   * @param {{provider: string, model: string}} route - 实际取得位的路由（回退后的目标）。
   */
  const openHold = (job, route) => {
    const binding = job.binding ?? {};
    const sessionId = sessionKeyOf(binding) || binding.sessionInfo?.id;
    const approvalId = job.approvalId ?? binding.approvalId;
    const hold = {
      reservationId: job.reservationId,
      owner: instanceId,
      job,
      callKey: null,
      callSeq: 0,
      route: route !== undefined && route !== null && typeof route.provider === 'string' && typeof route.model === 'string'
        ? { provider: route.provider, model: route.model }
        : undefined,
      sessionId,
      recordKey: sessionId,
      admittedCap: job.admittedCap,
      reviewId: approvalId,
      approvalId,
      attempt: job.attempt,
    };
    job.hold = hold;
    streamRegistry.holds.set(hold.reservationId, hold);
    return hold;
  };

  /** 持位结束（执行位归还）：从登记表移除；保留位（若已转存）不受影响，由旧任务返回时按 `reservationId` 释放。 */
  const closeHold = (job) => {
    const hold = job.hold;
    if (hold === undefined) return;
    job.hold = undefined;
    if (streamRegistry.holds.get(hold.reservationId) === hold) streamRegistry.holds.delete(hold.reservationId);
  };

  /** 模型调用发起或结束时更新持位记录的在等调用（design §7.4：条目带的是当前在等的那次调用）。 */
  const syncHoldCall = (job, callKey, callSeq) => {
    if (job.hold === undefined) return;
    job.hold.call = job.call;
    job.hold.callKey = typeof callKey === 'string' && callKey.length > 0 ? callKey : null;
    if (Number.isSafeInteger(callSeq)) job.hold.callSeq = callSeq;
  };

  /**
   * 从审查端口的结论里取调查子进程的未确认残留（ISS-629）。`localResidualWaits` 只存在于终态返回值，
   * 不写入记录 meta；运行时据此在结算后继续占用执行位，直到残留实际退出或插件停止。
   * @param {object} job
   * @param {object | undefined} verdict
   */
  const captureInvestigationResiduals = (job, verdict) => {
    const waits = Array.isArray(verdict?.localResidualWaits) ? verdict.localResidualWaits : [];
    job.investigationResiduals = waits.filter((item) => typeof item?.wait?.then === 'function');
  };

  /**
   * 记录的 `streamExit` 字段（design §8.4）：模型流已确认退出（returned/completed/rejected）不写；
   * 只有未确认退出记 `unconfirmed` 与当时的等待时长，其后实际退出由 `exited-late` 更新行覆盖。
   */
  const streamExitOf = (job) => {
    if (job.streamExit === undefined || job.streamExit.status !== 'unconfirmed') return undefined;
    return {
      status: 'unconfirmed',
      ...(job.streamExit.waitedMs === undefined ? {} : { waitedMs: job.streamExit.waitedMs }),
      ...(job.streamExit.error === undefined ? {} : { error: job.streamExit.error }),
      ...(job.streamExit.exitPath === undefined ? {} : { exitPath: job.streamExit.exitPath }),
    };
  };

  /**
   * 残留报告条目：类型、状态、等待时长与退出路径；不把未确认写成已清理。
   * 调查残留按三态如实报告：`exited-late`／`residual`／`unconfirmed`，追踪到期的条目保持 `unconfirmed`
   * 并带 `tracking: 'expired'`（design §7.4）；`checks` 是已复核次数，`slotReleased` 是位是否已归还
   * （所有占位残留都带：`review-stream-pending` 的人工先答占位归还位时同样如实报告）。
   */
  const residualEntryOf = (record, options = {}) => {
    if (record.overflowed !== undefined && record.kind === undefined) {
      // 登记表条目：状态、等待结局与退出路径按登记表如实报告（`exitPath` 是登记路径，`waitResult` 是等待结局）。
      const summary = streamRecordSummaryFromEntry(record);
      return options.stopUnconfirmed === true ? { ...summary, stopUnconfirmed: true } : summary;
    }
    const investigation = record.kind === 'investigation';
    const isStream = record.kind === 'stream' || record.kind === undefined;
    const status = investigation ? record.status : (record.released === true ? 'exited-late' : 'unconfirmed');
    return {
      kind: record.kind ?? 'stream',
      ...(record.residualId === undefined ? {} : { residualId: record.residualId }),
      approvalId: record.approvalId,
      sessionId: record.sessionId,
      ...(record.tool === undefined ? {} : { tool: record.tool }),
      status,
      ...(record.tracking === undefined ? {} : { tracking: record.tracking }),
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      ...(record.method === undefined ? {} : { method: record.method }),
      ...(record.direct === undefined ? {} : { direct: record.direct }),
      ...(record.descendants === undefined ? {} : { descendants: record.descendants }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
      ...(Array.isArray(record.pids) && record.pids.length > 0 ? { pids: record.pids } : {}),
      ...(isStream && record.route !== undefined ? { route: { ...record.route } } : {}),
      ...(isStream && record.lateChunksDropped !== undefined ? { lateChunksDropped: record.lateChunksDropped } : {}),
      waitedMs: record.waitedMs,
      ...(record.exitPath === undefined ? {} : { exitPath: record.exitPath }),
      ...(record.waitResult === undefined ? {} : { waitResult: record.waitResult }),
      ...(record.stopUnconfirmed === true ? { stopUnconfirmed: true } : {}),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(investigation ? { checks: record.checks ?? 0 } : {}),
      slotReleased: record.holdsSlot !== true,
      ...(options.stopUnconfirmed === true && isStream ? { stopUnconfirmed: true } : {}),
    };
  };

  /**
   * 退出后追加 `exited-late` 更新行（design §8.2：每条残留至多补一条）：只更新结算行
   * （它已展开审查字段，详情合并以它为准），不更新审查行以免同一残留出现两条更新行。
   */
  const updateResidualRows = (job, streamExit) => {
    if (store === undefined || !Array.isArray(job.recordRows)) return Promise.resolve();
    const rows = job.recordRows;
    const settleRow = rows.find((row) => row?.kind === 'settle') ?? rows[rows.length - 1];
    if (settleRow === undefined) return Promise.resolve();
    return Promise.resolve(track(store.record({ ...settleRow, streamExit, update: true })));
  };

  /** 登记表条目只带固定元数据：晚到退出由新实例补写更新行时使用这份不含正文的模板。 */
  const streamRowTemplateOf = (job) => {
    const rows = Array.isArray(job.recordRows) ? job.recordRows : [];
    const settleRow = rows.find((row) => row?.kind === 'settle') ?? rows[rows.length - 1];
    if (settleRow === undefined) return undefined;
    const { prompt, input, reasoning, output, ...rest } = settleRow;
    return rest;
  };

  /** 已写出的结算行（人工先答、取消时它先于审查任务返回写出，行上还不知道模型流是否退出）。 */
  const writtenSettleRowOf = (job) => {
    const rows = Array.isArray(job.recordRows) ? job.recordRows : [];
    return rows.find((row) => row?.kind === 'settle') ?? rows[rows.length - 1];
  };

  /**
   * 兑现提前登记的模型流残留所等的结算行模板（design §8.4「更新行排在结算行之后」）。审查任务先于结算返回时
   * 条目与交付项拿不到结算行，只在作业上临时登记等待；审批处理函数收尾走到这里时结算行已写出（或本次没有
   * 结算行）：把模板直接交给各等待回调并改为在本请求结算写入上订阅——写入落定或失败都兑现，与结算路径登记
   * 的更新行落在同一轮微任务；仍登记在案的条目改持模板与结算写入承诺。随后清除作业上的全部关联：登记表
   * 不长期持有作业，之后迟到的更新行只取模板与结算写入。没有结算行（没有记录存储、未结算就退出）按缺模板
   * 处理：只交付审计，更新行按「结算记录不可用」记失败。幂等，重复收尾不重复兑现。
   * @param {object} job
   */
  const releaseAwaitingTemplate = (job) => {
    if (job.templateReleased === true) return;
    job.templateReleased = true;
    const template = streamRowTemplateOf(job);
    const writes = job.settleWrites;
    // 迟到的更新行（兑现后才退出、才认领）只取这两项，不引用作业。
    job.settleTemplate = template;
    for (const entry of job.templateAwaitingEntries ?? []) {
      entry.rowTemplate = template;
      entry.awaitTemplate = false;
      entry.awaitJob = undefined;
      entry.afterWrite = writes;
    }
    job.templateAwaitingEntries = undefined;
    const awaiters = job.templateAwaiters;
    job.templateAwaiters = undefined;
    for (const settled of awaiters ?? []) {
      if (writes === undefined) Promise.resolve().then(() => settled(template));
      else Promise.resolve(writes).then(() => settled(template), () => settled(template));
    }
  };

  /**
   * 审查任务已返回、端口报告模型流等过退出窗口仍未确认退出时的提前登记（design §7.4「全局位、会话位与
   * 路由位在端口等过退出上限后一并归还」）：残留此刻登记、观察并计数，不等 gate 的人工等待与结算——
   * 否则同会话下一笔申请会为一条插件已无工作可推进的流排队到超时。此时结算行尚未写出，登记走提前登记
   * 路径：更新行等结算出口写出结算行、结算写入落定后再写（见 holdStreamResidualSlot 的 awaitTemplate）。
   * 调查子进程仍在运行时位对应实际运行的工作，保留到结算后的复核窗口判定（holdInvestigationResiduals），
   * 这里只登记流残留、不归还。
   * @param {object} job
   */
  const holdStreamResidualBeforeSettle = (job) => {
    if (job.streamExit?.status !== 'unconfirmed') return;
    const toolsRunning = (Array.isArray(job.investigationResiduals) ? job.investigationResiduals : []).length > 0;
    holdStreamResidualSlot(job);
    if (toolsRunning) return;
    if (job.streamSlotPendingRelease === true && job.holdSlot !== true
      && ![...residualStreams].some((item) => item !== undefined && item.job === job && item.holdsSlot === true)) {
      releaseJobSlot(job);
    }
  };

  /** 实际调用的路由（actual*）取自端口报告与路由快照。 */
  const calledRouteOf = (job) => {
    const verdict = job.reviewVerdict ?? {};
    const route = job.route ?? {};
    const provider = typeof verdict.provider === 'string' ? verdict.provider : (typeof route.provider === 'string' ? route.provider : undefined);
    const model = typeof verdict.model === 'string' ? verdict.model : (typeof route.model === 'string' ? route.model : undefined);
    return provider !== undefined && model !== undefined ? { provider, model } : undefined;
  };

  /**
   * 调查残留状态变化后的更新行：只更新调查摘要的停止记录，不改审批结论。
   * 详情按 `tool`／`direct`／`descendants` 与登记时相同的条目匹配，写入三态 `status`、追踪到期标记
   * `tracking`、已复核次数 `checks` 与 `slotReleased`；汇总的 `unconfirmed`／`residual` 按详情重算。
   * @param {object} job
   * @param {object} record - 残留登记
   * @param {{status: string, tracking?: string, checks?: number, slotReleased: boolean, waitedMs?: number}} change
   */
  const updateInvestigationRows = (job, record, change) => {
    if (store === undefined || !Array.isArray(job.recordRows)) return Promise.resolve();
    const investigation = job.reviewVerdict?.investigation;
    if (investigation?.stop === undefined) return Promise.resolve();
    const details = Array.isArray(investigation.stop.details)
      ? investigation.stop.details.map((detail) => {
        const same = detail?.tool === record.tool && detail?.direct === record.direct && detail?.descendants === record.descendants;
        if (!same) return detail;
        const next = { ...detail, status: change.status, checks: change.checks ?? record.checks ?? 0, slotReleased: change.slotReleased };
        if (change.waitedMs !== undefined) next.waitedMs = change.waitedMs;
        if (change.tracking !== undefined) next.tracking = change.tracking; else delete next.tracking;
        return next;
      })
      : undefined;
    const list = details ?? [];
    const unconfirmed = list.filter((detail) => detail?.status !== 'exited-late').length;
    const residual = list.filter((detail) => detail?.status === 'residual').length;
    const next = {
      ...investigation,
      stop: {
        ...investigation.stop,
        unconfirmed,
        residual,
        ...(details === undefined ? {} : { details }),
      },
    };
    return Promise.all(job.recordRows.map((row) => track(store.record({ ...row, investigation: next, update: true }))));
  };

  /** 归还执行位（幂等）；只在流实际退出、或停止时把仍无结局的残留交出后调用。位归还即持位登记结束。 */
  const releaseJobSlot = (job) => {
    job.holdSlot = false;
    job.slotReleasedByResidual = true;
    closeHold(job);
    try {
      job.slot?.release?.();
    } catch {
      // 释放失败不影响已返回的结果。
    }
  };

  /**
   * 一条占位残留不再占位：同一请求没有其它占位残留时归还执行位。不从 `residualStreams` 删除登记——
   * 窗口耗尽的调查残留归还位后仍需留在登记里供停用报告与后续探测，实际退出／停止收尾时才移除。
   */
  const releaseResidualRecord = (job, record) => {
    if (record.holdsSlot !== true) return;
    record.holdsSlot = false;
    if (![...residualStreams].some((item) => item !== record && item.job === job && item.holdsSlot === true)) releaseJobSlot(job);
  };

  /** 残留收尾：实际退出后补记更新行并归还执行位；`undefined` 表示退出路径本身无法确认。 */
  const finishResidual = (job, record, streamExit) => {
    if (record.stopped === true) {
      residualStreams.delete(record);
      record.finished = Promise.resolve();
      return record.finished;
    }
    if (streamExit === undefined) {
      record.exitPath = record.exitPath ?? 'unconfirmed';
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      record.finished = Promise.resolve();
      return record.finished;
    }
    record.status = 'exited-late';
    record.released = true;
    if (record.kind === 'investigation') {
      record.waitedMs = typeof streamExit.waitedMs === 'number' ? streamExit.waitedMs : record.waitedMs;
      cancelResidualTracking(record);
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      unknownResiduals.delete(record);
      record.finished = updateInvestigationRows(job, record, { status: 'exited-late', slotReleased: true, waitedMs: record.waitedMs }).then(() => undefined, () => undefined);
      return record.finished;
    }
    job.streamExit = { ...job.streamExit, ...streamExit, wait: undefined };
    // 位只等模型流实际退出：退出已确认就归还执行位；更新记录异步补写，停顿在记录出口时不倒拖占位。
    releaseResidualRecord(job, record);
    residualStreams.delete(record);
    record.finished = updateResidualRows(job, streamExit).then(() => undefined, () => undefined);
    return record.finished;
  };

  /**
   * 结算后按 streamExit 决定是否保留执行位（design §7.4）：未确认退出且仍有可等待的退出 promise 时
   * 占用三维执行位，注册残留并在实际退出后追加更新行、归还；没有退出路径时不能为等一个永不出现的结局
   * 永久占位——如实登记后按正常路径归还。
   * `options.hold=false`：审查任务在 `review-stream-pending` 保留上界之后才返回，位已归还，只登记不占位。
   * 保留上界到点已按 `unavailable` 登记过的（`holdExpiredResidualId`）：任务迟到确认退出时把同一 `residualId`
   * 转迟到退出（`exited-late` 更新行与审计、路由计数减一）；以 `unconfirmed` 迟到返回时登记按 `callKey` 去重
   * 返回同一 `residualId`，`stream.wait` 挂到该条目上继续观察，`exitPath` 保持 `unavailable`（design §7.1）。
   * @param {object} job
   * @param {{hold?: boolean}} [options]
   */
  const holdStreamResidualSlot = (job, options = {}) => {
    if (job.streamResidualId !== undefined) return;
    const stream = job.streamExit;
    const expired = typeof job.holdExpiredResidualId === 'string' ? streamRegistry.pending.get(job.holdExpiredResidualId) : undefined;
    if (stream === undefined || stream.status !== 'unconfirmed') {
      // 确认退出或根本没有在等的调用：不登记；保留上界到点已登记 unavailable 残留的，同一 residualId 转迟到退出并减一。
      if (expired !== undefined && stream !== undefined && CONFIRMED_STREAM_EXITS.has(stream.status)) {
        settleRegistryEntry(streamRegistry, expired, {
          status: stream.status,
          waitedMs: stream.waitedMs,
          ...(stream.error === undefined ? {} : { error: stream.error }),
        }, { afterWrite: job.settleWrites });
      }
      return;
    }
    const binding = job.binding ?? {};
    const sessionId = sessionKeyOf(binding) || binding.sessionInfo?.id;
    const waitedMs = typeof stream.waitedMs === 'number' && Number.isFinite(stream.waitedMs) ? Math.max(0, Math.round(stream.waitedMs)) : 0;
    const route = calledRouteOf(job) ?? job.modelRoute ?? (typeof job.route?.provider === 'string' && typeof job.route?.model === 'string' ? job.route : undefined);
    const canWait = typeof stream.wait?.then === 'function';
    const exitPath = canWait ? 'window-elapsed' : (stream.exitPath === 'unavailable' ? 'unavailable' : 'unavailable');
    const callKey = job.call?.key;
    if (callKey === undefined || job.call.ended || (stream.streamCallId && stream.streamCallId !== callKey)) return;
    // 登记、路由计数加一、熔断标记与观察器注册在同一个同步步骤里完成；初始审计/更新行与熔断审计
    // 都作为登记表待交付事项，由活跃 worker 交付（停用后由新实例补交付）。随后才归还执行位。
    // 取消或转人工等待都会让审查先于结算返回。立即登记并计数，记录出口单独等结算模板与原行写入。
    const template = streamRowTemplateOf(job);
    const early = store !== undefined && template === undefined && job.decision === undefined;
    const result = registerV7Residual(streamRegistry, {
      call: job.call,
      callKey,
      callSeq: job.callSeq,
      attempt: job.attempt,
      reviewId: writtenSettleRowOf(job)?.approvalId ?? job.approvalId ?? binding.approvalId,
      approvalId: job.approvalId ?? binding.approvalId,
      sessionId,
      recordKey: sessionId,
      callId: binding.callId,
      tool: binding.toolName,
      stage: job.timeline?.stage,
      route,
      waitedMs,
      exitPath,
      registeredAt: now(),
      wait: stream.wait,
      rowTemplate: early ? { sessionId } : template,
      admittedCap: job.admittedCap,
      awaitTemplate: early,
      awaitJob: early ? job : undefined,
      afterWrite: early ? undefined : job.settleWrites,
    });
    const residualId = result.id;
    if (residualId !== undefined) job.streamResidualId = residualId;
    job.streamSlotPendingRelease = true;
    // 停用转存的保留位与残留登记/熔断在同一同步步骤里释放（先加一/判熔断再减保留位）。
    releaseJobReservation(job, { callKey, residualId });
    if (result.duplicate === true) return;
    // 人工先答后结算先于审查任务返回时，结算行写入时还不知道模型流是否退出：初始 unconfirmed
    // 更新行与 stream-exit-unconfirmed 审计由登记表交付（见 registerV7Residual）。
  };

  /** 审计一条调查残留事件（三态与追踪到期共用同一字段集）。 */
  const auditInvestigation = (job, record, action, reason) => {
    audit.record({
      phase: 'review',
      sid: record.sessionId,
      id: record.approvalId ?? '-',
      callId: job.binding?.callId,
      tool: job.binding?.toolName,
      stage: job.timeline?.stage,
      action,
      reason,
    });
  };

  /** 毫秒取整；非有限值保留原值。 */
  const msOf = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback);

  /**
   * 窗口耗尽后把一项调查残留计入未知残留计数：归还执行位、保留登记供停用报告，并登记追踪到期计时。
   * 没有可核 PID 集合的项不做存活探测（空集合对“全部消失”恒真），保持 `unconfirmed` 直到追踪时限到期。
   */
  const admitUnknownResidual = (job, record, status, reason) => {
    record.status = status;
    record.exitPath = record.exitPath ?? (status === 'residual' ? 'still-running' : 'unconfirmed');
    releaseResidualRecord(job, record);
    unknownResiduals.add(record);
    auditInvestigation(job, record, 'investigation-exit-unconfirmed', reason);
    // 追踪时限自登记起算：到期仍不能确认退出就放弃追踪（见 expireResidualTracking）。
    if (record.trackTimer === undefined) {
      record.trackTimer = schedule(() => expireResidualTracking(job, record), RESIDUAL_TRACK_MS);
      record.trackTimer.unref?.();
    }
    record.finished = updateInvestigationRows(job, record, {
      status,
      slotReleased: true,
      waitedMs: record.waitedMs,
    }).then(() => undefined, () => undefined);
  };

  /** 一条调查残留离开追踪：取消追踪到期计时器；停止收尾时同样调用，不留悬挂计时器。 */
  const cancelResidualTracking = (record) => {
    if (record?.trackTimer !== undefined) {
      cancelTimer(record.trackTimer);
      record.trackTimer = undefined;
    }
  };

  /** 追踪时限到期：放弃追踪，不是确认退出——保持 `unconfirmed`，另记 `tracking: 'expired'`，移出计数、停止探测。 */
  const expireResidualTracking = (job, record) => {
    record.trackTimer = undefined;
    if (record.tracking === 'expired' || record.released === true) return;
    record.tracking = 'expired';
    record.status = 'unconfirmed';
    unknownResiduals.delete(record);
    auditInvestigation(job, record, 'investigation-exit-unconfirmed', `调查残留追踪到期（${record.tool}，${RESIDUAL_TRACK_MS}ms）：已停止追踪，仍未确认退出`);
    record.finished = updateInvestigationRows(job, record, { status: 'unconfirmed', tracking: 'expired', slotReleased: true }).then(() => undefined, () => undefined);
  };

  /**
   * 未知残留的存活探测（design §7.4）：每笔新审批取得运行位时对计数内的项各探测一次，只用
   * `process.kill(pid, 0)`，不启动子进程、不比对启动时间。全部 PID 探测为不存在即追加 `exited-late`
   * 更新行并移出计数；探测为存在（含 Windows `EPERM`）保持原状；无法核实按原状，不按存活也不按退出。
   * 没有 PID 集合的项不参与探测。
   */
  const probeUnknownResiduals = () => {
    for (const record of [...unknownResiduals]) {
      if (record.tracking === 'expired' || record.released === true || record.job?.recordRows === undefined) {
        cancelResidualTracking(record);
        unknownResiduals.delete(record);
        continue;
      }
      const probe = probePids(record.pids, probeKill);
      if (probe !== 'gone') continue;
      record.status = 'exited-late';
      record.released = true;
      unknownResiduals.delete(record);
      residualStreams.delete(record);
      cancelResidualTracking(record);
      auditInvestigation(record.job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，追踪期探测 ${record.checks ?? 0} 次）`);
      record.finished = updateInvestigationRows(record.job, record, { status: 'exited-late', slotReleased: true }).then(() => undefined, () => undefined);
    }
  };

  /**
   * 未确认退出的调查子进程（design §4.5、§7.4、§8.4）：每项按核实结果处于三态之一。
   * - `exited-late`：停止阶段直接确认，或复核窗口内再核期间确认；
   * - `residual`：复核时进程仍存活；
   * - `unconfirmed`：无法核实（Windows 快照失败没有可核的 PID 集合、探测报错或没有退出路径）。
   *
   * `residual` 与 `unconfirmed` 都继续占用该审批原来的全局、会话与路由位，进入复核窗口
   * （`RESIDUAL_POLL_MS` 间隔、`RESIDUAL_MAX_MS` 上限）；每次复核确认退出即归还位并追加 `exited-late` 更新行。
   * 没有可等待退出路径的 `unconfirmed` 在登记时窗口即视为耗尽。窗口耗尽时两者都归还位并计入未知残留计数
   * （`unknownResiduals`），之后由 `probeUnknownResiduals` 在每笔新审批取得运行位时探测，
   * 由 `RESIDUAL_TRACK_MS` 追踪时限截止。已结算的结果不因残留改写。
   * `options.hold=false`：审查任务在 `review-stream-pending` 保留上界之后才返回，位已归还，残留只登记不占位。
   * @param {object} job
   * @param {{hold?: boolean}} [options]
   */
  const holdInvestigationResiduals = (job, options = {}) => {
    const waits = Array.isArray(job.investigationResiduals) ? job.investigationResiduals : [];
    for (const item of waits) {
      const record = {
        kind: 'investigation',
        job,
        approvalId: job.approvalId,
        sessionId: sessionKeyOf(job.binding) || job.binding?.sessionInfo?.id,
        tool: typeof item.tool === 'string' ? item.tool : 'unknown',
        reason: typeof item.reason === 'string' ? item.reason : undefined,
        method: typeof item.method === 'string' ? item.method : undefined,
        direct: typeof item.direct === 'string' ? item.direct : undefined,
        descendants: typeof item.descendants === 'string' ? item.descendants : undefined,
        outcome: typeof item.outcome === 'string' ? item.outcome : undefined,
        pids: Array.isArray(item.pids) ? item.pids.filter((pid) => Number.isInteger(pid) && pid > 0) : undefined,
        waitedMs: msOf(item.waitedMs, 0),
        status: 'unconfirmed',
        checks: 0,
        wait: item.wait,
        at: now(),
      };
      residualStreams.add(record);
      const hasWaitPath = typeof item.wait?.then === 'function';
      if (!hasWaitPath) {
        // 没有可等待的退出路径：登记时窗口即耗尽，不为一个不会到来的结局占位。
        auditInvestigation(job, record, 'investigation-exit-unconfirmed', `调查子进程未确认退出且没有可等待的退出路径（${record.tool}）；窗口耗尽，执行位归还，计入未知残留`);
        admitUnknownResidual(job, record, 'unconfirmed', `调查子进程未确认退出且没有可等待的退出路径（${record.tool}）`);
        continue;
      }
      // 窗口内继续占位：位对应实际仍在运行的工作。保留上界已过（hold=false）时位已归还，只登记不占位。
      if (options?.hold !== false) {
        job.holdSlot = true;
        record.holdsSlot = true;
      }
      auditInvestigation(job, record, 'investigation-exit-unconfirmed', options?.hold === false
        ? `调查子进程未确认退出（${record.tool}，wait ${record.waitedMs}ms）；审查任务在保留上界后返回，执行位已归还，只登记不占位`
        : `调查子进程未确认退出（${record.tool}，wait ${record.waitedMs}ms）；执行位保留到复核窗口结束`);
      Promise.resolve(item.wait).then((outcome) => {
        const late = outcome !== null && typeof outcome === 'object' ? outcome : { status: 'unconfirmed' };
        record.checks += 1;
        record.waitedMs = msOf(late.waitedMs, record.waitedMs);
        if (late.status === 'exited-late') {
          // 复核窗口内确认退出：归还位并追加更新行。
          auditInvestigation(job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，总等待 ${record.waitedMs}ms）；执行位归还`);
          finishResidual(job, record, { status: 'exited-late', waitedMs: record.waitedMs });
          return;
        }
        // 窗口耗尽仍无结局：按此刻探测结果区分仍存活与无法核实，两者都归还位并计入未知残留。
        const probe = probePids(record.pids, probeKill);
        if (probe === 'gone') {
          // 复核路径报不出结局，但 PID 已全部不存在：同样按确认退出处理。
          record.status = 'exited-late';
          record.released = true;
          auditInvestigation(job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，窗口耗尽时探测全部不存在）`);
          finishResidual(job, record, { status: 'exited-late', waitedMs: record.waitedMs });
          return;
        }
        const status = probe === 'alive' ? 'residual' : 'unconfirmed';
        admitUnknownResidual(job, record, status, status === 'residual'
          ? `调查子进程在复核窗口耗尽时仍存活（${record.tool}，${record.waitedMs}ms）；执行位归还，计入未知残留`
          : `调查子进程在复核窗口耗尽后仍无法核实（${record.tool}）；执行位归还，计入未知残留`);
      }, (error) => {
        record.checks += 1;
        record.error = String(error?.message ?? error);
        record.exitPath = 'failed';
        admitUnknownResidual(job, record, 'unconfirmed', `调查子进程退出路径报错：${record.error}；执行位归还，计入未知残留`);
      });
    }
  };

/**
 * 结算后按流退出与调查残留决定是否保留执行位（design §7.4、§13.3；ISS-599、ISS-629）。
 * `hold=false` 用于审查任务在 `review-stream-pending` 保留上界之后才返回的情形：位已归还，
 * 残留只登记、不再占位（有可等待退出路径的调查项仍按复核窗口写 `exited-late`，但不重新占位）。
 * @param {object} job
 * @param {{hold?: boolean}} [options]
 */
  const holdResidualSlot = (job, options = {}) => {
    holdStreamResidualSlot(job, options);
    holdInvestigationResiduals(job, options);
    // 模型流残留登记后，没有调查残留继续占位就同步归还执行位（design §7.4：无调查残留时立即归还）。
    if (job.streamSlotPendingRelease === true && job.holdSlot !== true
      && ![...residualStreams].some((item) => item !== undefined && item.job === job && item.holdsSlot === true)) {
      releaseJobSlot(job);
    }
  };

  /**
   * 审查任务（`reviewWork`）尚未返回时的占位（design §7.1「结算与归还运行位是两件事」）：人工有效答复
   * 到达即结算，不等模型流或调查返回；审批位按“退出未确认”保留，原因记 `review-stream-pending`。
   *
   * 保留有上界（design §7.1「保留位也有计时上界」）：不超过审查端口的有界等待（模型流退出等待 + 调查停止预算，
   * `REVIEW_STREAM_PENDING_HOLD_MS`）。审查任务在界内返回：按 6.5 判定模型流退出、按 7.4 判定调查残留，把占位移交给
   * 相应的残留登记（有可等待退出路径的继续占位到实际退出，没有的归还位），并记 `slotReleased`。
   * 界内未返回：到点的同一同步步骤里按当前在等的调用键登记 `exitPath: 'unavailable'`、`waitResult: 'unavailable'`
   * 的残留（加一、判熔断）并归还位；任务迟到返回并确认退出时，同一 `residualId` 转迟到退出（`exited-late`、减一），
   * 以 `unconfirmed` 迟到返回时把 `stream.wait` 挂到该条目上继续观察。占位创建时刻是计时起点；停用转存的保留位
   * 由登记表按同一起点与时长计时（`backfillReservationHold`），实例内不再另设计时器，两者按同一
   * `reservationId`／`callKey` 幂等。迟到的模型结果一律丢弃，不改变已提交的人工结果。
   * @param {object} job
   * @param {Promise<object>} reviewWork - 审查任务（可能迟到返回）
   * @param {object} binding
   */
  const holdReviewStreamPending = (job, reviewWork, binding) => {
    const pendingRoute = calledRouteOf(job) ?? job.modelRoute
      ?? (typeof job.route?.provider === 'string' && typeof job.route?.model === 'string' ? job.route : undefined);
    const transferred = job.reservationTransferred === true;
    const record = {
      kind: 'stream',
      reason: 'review-stream-pending',
      job,
      approvalId: job.approvalId,
      sessionId: sessionKeyOf(job.binding) || job.binding?.sessionInfo?.id,
      ...(pendingRoute === undefined ? {} : { route: pendingRoute }),
      callKey: job.callKey,
      attempt: job.attempt,
      waitedMs: 0,
      status: 'unconfirmed',
      at: now(),
      // 停用转存的审查：实例的执行位在转存时已归还，三层占用由登记表保留位持有。
      holdsSlot: !transferred,
    };
    job.holdSlot = !transferred;
    residualStreams.add(record);
    let pendingAuditSeq = 0;
    const auditPending = (action, reason) => {
      pendingAuditSeq += 1;
      // 占位不是登记表残留、不计路由数；审计仍走登记表交付队列，旧实例停用后由新实例补记。
      enqueueRegistryDelivery(streamRegistry, {
        type: 'review-stream-pending',
        residueId: `${job.approvalId ?? 'pending'}:pending:${pendingAuditSeq}`,
        auditFields: {
          phase: 'review',
          sid: record.sessionId,
          id: record.approvalId ?? '-',
          callId: binding?.callId,
          tool: binding?.toolName,
          stage: job.timeline?.stage,
          action,
          reason,
        },
      });
    };
    auditPending('review-stream-pending', `审批已结算（人工先答、取消或停用）而审查任务未返回（review-stream-pending）；${transferred ? '三层占用由登记表保留位持有到' : '执行位保留到'}任务返回或保留上界 ${REVIEW_STREAM_PENDING_HOLD_MS}ms`);
    let boundedOut = false;
    const expire = () => {
      if (record.released === true) return;
      boundedOut = true;
      record.exitPath = 'unavailable';
      const residualId = expireStreamHold(job, record);
      auditPending('review-stream-pending', residualId === undefined
        ? `审查任务在保留上界 ${REVIEW_STREAM_PENDING_HOLD_MS}ms 后仍未返回，且没有在等的模型调用；执行位归还，等待任务返回（hold=false）`
        : `审查任务在保留上界 ${REVIEW_STREAM_PENDING_HOLD_MS}ms 后仍未返回；同一同步步骤登记 unavailable 残留（residualId ${residualId}）并归还执行位，任务迟到确认退出时转 exited-late`);
    };
    let bound;
    if (transferred) {
      // 停用转存的保留位：占位此刻才创建，回填计时起点与更新行模板，由登记表计时器到点登记并释放。
      backfillReservationHold(streamRegistry, job.reservationId, {
        pendingSince: record.at,
        rowTemplate: streamRowTemplateOf(job),
        callKey: job.callKey,
        callSeq: job.callSeq,
        expireHold: () => (record.released === true ? null : expireStreamHold(job, record)),
      });
    } else {
      bound = schedule(expire, REVIEW_STREAM_PENDING_HOLD_MS);
      bound.unref?.();
      record.boundTimer = bound;
    }
    const settleWork = (late) => {
      if (bound !== undefined) {
        cancelTimer(bound);
        record.boundTimer = undefined;
      }
      record.released = true;
      const hold = !boundedOut;
      // 审查任务的迟到结论只用于判定退出与残留，不改已结算的人工结果。
      if (late !== null && late !== undefined && typeof late === 'object') {
        captureStreamExit(job, late);
        captureInvestigationResiduals(job, late);
      }
      // 先登记会继续占位的残留（它们各自 holdsSlot），再让本占位离开：同一请求没有其它占位残留时才归还位。
      holdResidualSlot(job, { hold });
      // 没有成为模型流残留（确认退出/未发起调用）时只释放停用转存的保留位；成为残留时已在
      // holdStreamResidualSlot 的同一同步步骤里先加一、判熔断再释放。
      releaseJobReservation(job);
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      auditPending('review-stream-pending', hold
        ? '审查任务已返回；模型流残留已登记（slotReleased），执行位按实际残留判定归还'
        : '审查任务在保留上界后迟到返回；只登记残留，不重新占位（slotReleased），stream.wait 仍观察并计数');
    };
    record.finished = Promise.resolve(reviewWork).then(settleWork, () => settleWork(undefined));
    return record;
  };

  /**
   * 保留上界到点（design §7.1「保留位也有计时上界」、§7.4，`unavailable` 的第二来源）：同一同步步骤里按当前在等的
   * 调用键登记 `exitPath:'unavailable'`、`waitResult:'unavailable'` 的残留（加一、判熔断），再归还实例内的占位。
   * 没有在等的模型调用（任务停在两轮之间，或根本未越过发起点）时只归还。任务之后才返回并确认退出的，
   * `holdStreamResidualSlot` 按这里记下的 `holdExpiredResidualId` 转迟到退出并减一；以 `unconfirmed` 迟到返回的
   * 把 `stream.wait` 挂到同一 `residualId` 上继续观察。重复登记按 `callKey` 幂等，不二次计数。
   * @returns {string|undefined} 登记的残留 id；只归还没登记时为 `undefined`。
   */
  const expireStreamHold = (job, record) => {
    const callKey = typeof job.callKey === 'string' && job.callKey.length > 0 ? job.callKey : undefined;
    let residualId;
    if (callKey !== undefined && modelCallStartedOf(job)) {
      const result = registerV7Residual(streamRegistry, {
        call: job.call,
        callKey,
        callSeq: job.callSeq,
        attempt: job.attempt,
        reviewId: writtenSettleRowOf(job)?.approvalId ?? job.approvalId ?? job.binding?.approvalId,
        approvalId: job.approvalId ?? job.binding?.approvalId,
        sessionId: record.sessionId,
        recordKey: record.sessionId,
        callId: job.binding?.callId,
        tool: job.binding?.toolName,
        stage: job.timeline?.stage,
        route: record.route ?? calledRouteOf(job) ?? job.modelRoute ?? job.route,
        waitedMs: REVIEW_STREAM_PENDING_HOLD_MS,
        exitPath: 'unavailable',
        registeredAt: now(),
        rowTemplate: streamRowTemplateOf(job),
        admittedCap: job.admittedCap,
        afterWrite: job.settleWrites,
      });
      residualId = result.id;
      if (residualId !== undefined) job.holdExpiredResidualId = residualId;
    }
    record.exitPath = 'unavailable';
    // 先加一、判熔断，再归还占位：同一个同步步骤里完成，中间没有 await。
    releaseResidualRecord(job, record);
    return residualId;
  };

  /**
   * 停用时转存在途审查的路由、全局与会话位（design §7.4「停用时转存的保留位与三层扣除」）。同步、幂等：
   * 插件顶层 disposer 在 `await lifecycle.stop(...)` 之前调用一次（停用钩子与在途等待会让旧实例停在那里，
   * 而 Cordis 已允许重新启用新实例），`runtime.stop()` 再调用一次作兜底；两次都按 `reservationId` 查重，
   * 不重复转存、计数或释放。遍历的是持位登记而不是 `jobs` 集合：gate 返回时登记已移出 `jobs`，
   * 人工先答或取消后挂着的审查不在其中。
   *
   * 只转存 `callSeq ≥ 1`（已发起过至少一次实际模型调用）的审查；`callSeq` 为 0 的不转存、不进 `reservedSlots`，
   * 停用后也不再发起 `llm.stream`（审查器在发起点前核对停止信号）。本实例的执行位随之归还，三层占用改由
   * 登记表保留位持有，新实例每次准入现读登记表扣除。
   */
  function reserveInFlightRouteSlotsSync() {
    store?.stopSweeping();
    for (const hold of [...streamRegistry.holds.values()]) {
      if (hold.owner !== instanceId) continue;
      const job = hold.job;
      closeHold(job);
      // 任务已返回的审查走结算路径自行处理（登记残留或释放），不转存。
      if (job.reviewWorkSettled === true) continue;
      const placeholder = [...residualStreams].find((item) => item.job === job && item.reason === 'review-stream-pending');
      // 实例的执行位与占位计时器随之交出：占位的三层占用改由保留位持有，计时起点与时长不变。
      if (placeholder !== undefined) {
        if (placeholder.boundTimer !== undefined) {
          cancelTimer(placeholder.boundTimer);
          placeholder.boundTimer = undefined;
        }
        placeholder.holdsSlot = false;
      }
      job.holdSlot = false;
      releaseJobSlot(job);
      if (hold.callSeq < 1 || !modelCallStartedOf(job)) continue;
      reserveRouteSlot(streamRegistry, {
        reservationId: hold.reservationId,
        call: hold.call,
        callKey: hold.callKey,
        callSeq: hold.callSeq,
        reviewId: hold.reviewId,
        attempt: hold.attempt,
        approvalId: hold.approvalId,
        sessionId: hold.sessionId,
        recordKey: hold.recordKey,
        callId: job.binding?.callId,
        tool: job.binding?.toolName,
        stage: job.timeline?.stage,
        route: hold.route,
        admittedCap: hold.admittedCap,
        residualId: hold.call?.id,
        pendingSince: placeholder?.at,
        // 占位已存在说明审批已结算：到点登记 unavailable 残留时要补初始更新行的模板取自已写出的结算行，到点走占位所属实例的同一路径。
        rowTemplate: placeholder !== undefined ? streamRowTemplateOf(job) : undefined,
        expireHold: placeholder !== undefined ? () => (placeholder.released === true ? null : expireStreamHold(job, placeholder)) : undefined,
      });
      job.reservationTransferred = true;
    }
  }

  /**
   * 停止时收尾残留流：先同步转存在途审查的保留位，再有界等待本地调查残留的复核窗口，仍无结局的如实报告并交出
   * （插件已停止，不再接收新请求；不把未确认写成已清理）。模型流残留与待决审查只在登记表里，停用报告在
   * `stop()` 末尾读它的快照；补记的更新行由 `stop()` 按登记工作有界等待。
   * @returns {Promise<object[]>}
   */
  async function flushResidualStreams() {
    reserveInFlightRouteSlotsSync();
    const pending = [...residualStreams];
    // 模型流登记表属于宿主进程：停用不等待在途审查返回，也不等待登记表条目的退出观察；
    // 迟到的登记/退出由登记表唯一交付队列继续处理，停用报告只读快照（design §7.4）。
    // 本地仅调查残留需要按自身复核窗口有界等待；review-stream-pending 占位立即释放执行位并取消保留计时器。
    const waits = pending
      .filter((record) => record.kind === 'investigation')
      .map((record) => record.finished ?? record.wait)
      .filter((value) => typeof value?.then === 'function');
    if (waits.length > 0) {
      let timer;
      const bounded = new Promise((resolve) => {
        timer = schedule(resolve, RECORD_WAIT_MS);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.allSettled(waits), bounded]);
      } finally {
        cancelTimer(timer);
      }
    }
    const report = [];
    for (const record of pending) {
      if (record.kind !== 'investigation') {
        // `review-stream-pending` 占位不是登记表残留：停用转存在 reserveInFlightRouteSlotsSync() 中同步完成
        // （不计入未确认数、不写 streamExit/审计）。迟到任务返回时在 settleWork 里释放保留位或登记残留
        // （先加一/判熔断再释放）。
        continue;
      }
      if (record.released !== true && residualStreams.has(record)) {
        // 调查残留沿用停止时如实报告并交出执行位；不写成已清理。
        record.stopped = true;
        // `stop-unconfirmed` 是停用报告/快照字段（`stopUnconfirmed`），不是退出路径（design §7.4）：`exitPath` 保持登记路径——
        // 端口等过退出上限后登记的是 `window-elapsed`，退出路径不可等待时登记的是 `unavailable`；等待结局另记 `waitResult`。
        // 与 P1 合并时保留此语义（exitPath 为登记路径、stopUnconfirmed:true、waitResult:'pending'）。
        record.stopUnconfirmed = true;
        record.exitPath = record.exitPath ?? 'window-elapsed';
        record.waitResult = record.waitResult ?? 'pending';
        residualStreams.delete(record);
        unknownResiduals.delete(record);
        cancelResidualTracking(record);
        record.holdsSlot = false;
        try {
          record.job.holdSlot = false;
          record.job?.slot?.release?.();
        } catch {
          // 停止时的释放失败不改变已交出的残留报告。
        }
      }
      report.push(residualEntryOf(record));
    }
    // 模型流残留不清空、不标终结：停用报告在 stop() 末尾从登记表读取快照（带 stopUnconfirmed 报告字段）。
    return report;
  }

  // 初始容量与记录参数；存储初始化与多写者检测异步进行，结果只进审计。
  reconfigure();
  if (store !== undefined) {
    track(store.init()).then((result) => {
      if (result?.ok === false) audit.record({ phase: 'error', action: 'store-init-failed', reason: result.reason });
      if (result?.multiWriter === true) audit.record({ phase: 'error', action: 'multi-writer', reason: 'another live writer holds the records dir' });
    });
  }
  lifecycle.onStop(() => {
    human.stopAll('plugin-stopped');
    scheduler.drain('cancelled');
  });

  // ── 审查端口（gate 在 screened 之后调用） ──────────────────────────────────
  /**
   * @param {object} binding
   * @param {{cfg: object, signal: AbortSignal}} ctx
   * @returns {Promise<{kind: string, reason?: string}>} `model-allow`｜`model-deny`｜`timeout`｜`failure`｜`cancelled`。
   */
  async function reviewPort(binding, ctx) {
    const job = claimJob(binding);
    const { cfg, signal } = ctx;
    // 端口自产的排队／超时／装配／故障原因按请求进入时的 `language.agent` 取两语键（ISS-513），
    // 与 gate 外框、记录理由和通知同语；用户、模型与宿主原话经 `{detail}` 原样带入，不翻译。
    const say = (key, params) => decisionText(agentLanguageOf(job.cfg), key, params);
    const concurrency = cfg.concurrency ?? {};
    const queueCounts = concurrency.queueCountsTowardReview === true;
    const reviewTimeoutMs = Number.isSafeInteger(cfg.reviewer?.timeoutMs) ? cfg.reviewer.timeoutMs : 180000;
    const timeline = ensureTimeline(job);
    if (timeline.queueCountsTowardReview !== queueCounts) job.timeline = createTimeline({ now: mono, queueCountsTowardReview: queueCounts, t0: job.t0Mono });
    job.timeline.enter('screened');
    const sessionId = sessionKeyOf(binding) || `session-${binding?.sessionInfo?.id ?? 'unknown'}`;
    const reviewDeadlineAt = queueCounts ? job.t0Mono + reviewTimeoutMs : undefined;
    const abortEarly = new AbortController();
    // 路由熔断回退以请求进入时的全局默认/父模型快照为准（design §7.4、§6.1）：排队期间改配置不影响已入队请求。
    const routeEntrySnapshot = {
      globalDefault: (() => {
        const choice = normalizeModelChoice(cfg.reviewer?.model);
        return choice?.kind === 'set'
          ? { provider: choice.provider, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) }
          : undefined;
      })(),
      parentModel: (() => {
        try {
          const parent = parentModelOf(binding?.requester);
          return parent === undefined ? undefined : { provider: parent.provider, model: parent.model };
        } catch {
          return undefined;
        }
      })(),
    };
    job.routeEntrySnapshot = routeEntrySnapshot;
    const routeStateSuspendedOf = (candidate) => {
      const key = routeKeyOf(candidate);
      if (key === undefined) return undefined;
      const routeState = streamRegistry.routes.get(key);
      return routeState?.suspended === true ? routeState : undefined;
    };
    const sameRouteChoice = (left, right) => left !== undefined && right !== undefined
      && left.provider === right.provider && left.model === right.model;
    const routeSourceLabel = (layer) => (layer === 'follow-parent'
      ? (languageOfJob === 'zh' ? '跟随执行模型' : 'execution model')
      : (languageOfJob === 'zh' ? '全局默认' : 'global default'));
    const languageOfJob = agentLanguageOf(job.cfg);
    const routeSuspendedNotice = (blocked, routeState, actual, sourceLayer) => ({
      model: routeLabelOf(blocked),
      count: routeState.outstanding,
      threshold: STREAM_SUSPEND_THRESHOLD,
      fallback: actual !== undefined,
      ...(actual === undefined ? {} : { actual: routeLabelOf(actual), source: routeSourceLabel(sourceLayer) }),
    });
    const routeSuspendedSentence = (info) => {
      if (languageOfJob === 'zh') {
        return info.fallback === true
          ? `审查模型 ${info.model} 仍有 ${info.count} 个模型调用未确认退出，已暂停向它发起审查；本次改用 ${info.actual}（${info.source}）。未确认的模型调用减少到低于 ${info.threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。请检查模型服务。`
          : `审查模型 ${info.model} 仍有 ${info.count} 个模型调用未确认退出，已暂停向它发起审查，本次没有其他可用的审查模型。未确认的模型调用减少到低于 ${info.threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。请检查模型服务。`;
      }
      return info.fallback === true
        ? `Review model ${info.model} still has ${info.count} model calls with unconfirmed exit; sending new reviews to it is paused. This review uses ${info.actual} (${info.source}) instead. Your original choice is restored automatically once fewer than ${info.threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH. Check the model service.`
        : `Review model ${info.model} still has ${info.count} model calls with unconfirmed exit; sending new reviews to it is paused, and no other review model is available for this review. Your original choice is restored automatically once fewer than ${info.threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH. Check the model service.`;
    };
    const fallbackRouteFrom = (target, sourceLayer, blocked, requested) => ({
      provider: target.provider,
      model: target.model,
      layer: sourceLayer,
      requestedProvider: requested.provider,
      requestedModel: requested.model,
      fallbackReason: 'route-suspended',
      fallbackRecovery: 'unconfirmed-exit-or-host-restart',
      ...(typeof target.effort === 'string' && target.effort.length > 0 ? { effort: target.effort } : {}),
    });
    /**
     * 已熔断路由视为不可用，按 §6.1 的既有路径回退：先试进入时的全局默认快照；全局默认为空才跟随执行模型；
     * 全局默认或跟随执行模型自身熔断时不换别的模型，按既有失败码结束。回退只改本次请求的接收方。
     */
    const admitRouteForSuspension = () => {
      const current = route;
      if (current === null || current === undefined || typeof current !== 'object'
        || typeof current.provider !== 'string' || typeof current.model !== 'string') return { kind: 'keep' };
      const state = routeStateSuspendedOf(current);
      if (state === undefined) return { kind: 'keep' };
      const blocked = { provider: current.provider, model: current.model };
      const requested = {
        provider: typeof current.requestedProvider === 'string' ? current.requestedProvider : blocked.provider,
        model: typeof current.requestedModel === 'string' ? current.requestedModel : blocked.model,
      };
      const declaredLayer = current.layer;
      const effectiveLayer = declaredLayer
        ?? (sameRouteChoice(routeEntrySnapshot.globalDefault, blocked) ? 'global'
          : (sameRouteChoice(routeEntrySnapshot.parentModel, blocked) ? 'follow-parent' : 'session'));
      const fail = (failureCode, sourceLayer) => {
        const failureRoute = {
          requestedProvider: requested.provider,
          requestedModel: requested.model,
          layer: sourceLayer ?? effectiveLayer,
          modelSource: sourceLayer ?? effectiveLayer,
          fallbackReason: 'route-suspended',
          fallbackRecovery: 'unconfirmed-exit-or-host-restart',
        };
        route = failureRoute;
        job.route = failureRoute;
        binding.route = failureRoute;
        job.routeSuspended = routeSuspendedNotice(blocked, state, undefined, sourceLayer);
        return {
          kind: 'failure',
          failureCode,
          reason: '',
        };
      };
      if (effectiveLayer === 'global') return fail('global-model-unavailable', 'global');
      if (effectiveLayer === 'follow-parent') return fail('execution-model-unavailable', 'follow-parent');
      const global = routeEntrySnapshot.globalDefault;
      if (global !== undefined) {
        if (sameRouteChoice(global, blocked) || routeStateSuspendedOf(global) !== undefined) return fail('global-model-unavailable', 'global');
        const next = fallbackRouteFrom(global, 'global', blocked, requested);
        route = next;
        job.route = next;
        binding.route = next;
        job.routeSuspended = routeSuspendedNotice(blocked, state, global, 'global');
        return { kind: 'fallback', route: next };
      }
      const parent = routeEntrySnapshot.parentModel;
      if (parent === undefined) return fail('no-model-configured', effectiveLayer);
      if (routeStateSuspendedOf(parent) !== undefined) return fail('execution-model-unavailable', 'follow-parent');
      const next = fallbackRouteFrom(parent, 'follow-parent', blocked, requested);
      route = next;
      job.route = next;
      binding.route = next;
      job.routeSuspended = routeSuspendedNotice(blocked, state, parent, 'follow-parent');
      return { kind: 'fallback', route: next };
    };
    const routeSuspendedFailureVerdict = (failureCode, stage) => ({
      kind: 'failure',
      reason: job.routeSuspended === undefined ? '' : routeSuspendedSentence(job.routeSuspended),
      failureCode,
      failureCategory: 'review-failed',
      stage,
      attempts: 0,
    });

    /**
     * 人工抢答判定（design §7.2）：人工结果折成 gate 能理解的端口类别，结算时再由
     * `job.humanResult` 还原为 `human-allow`／`human-deny`；模型未给出结论时不伪造模型结论。
     */
    const earlyVerdictOf = (answer) => {
      job.earlyAnswer = answer;
      // 人工作答即最终人工结果；结算时 `inferDecision` 据此还原 human-allow／human-deny。
      job.humanResult = answer;
      if (answer?.kind === 'human-allow') {
        job.reviewVerdict = { kind: 'model-allow', humanAnswered: true, reason: answer.note ?? '', stage: 'reviewing', human: answer };
      } else if (answer?.kind === 'human-deny') {
        job.reviewVerdict = { kind: 'model-deny', humanAnswered: true, reason: answer.note ?? '', stage: 'reviewing', human: answer };
      } else {
        job.reviewVerdict = {
          kind: 'failure',
          humanAnswered: true,
          humanClosed: answer?.kind,
          reason: say('human-answered-first', { kind: String(answer?.kind) }),
          failureCategory: 'human-answered',
          stage: 'reviewing',
          human: answer,
        };
      }
      // 只保留抢答前已发出的尝试，不等模型返回，也不采纳迟到的结论。
      if (job.modelCallStarted) Object.assign(job.reviewVerdict, job.modelRoute, { attempts: job.attempt ?? 1 });
      return job.reviewVerdict;
    };

    // 审查预算为 0：立即到点，不开始模型尝试（design §6.6）。
    if (reviewTimeoutMs === 0) {
      job.reviewVerdict = { kind: 'timeout', reason: say('review-timeout-zero'), failureCategory: 'review-budget', stage: 'screened', attempts: 0 };
      return job.reviewVerdict;
    }

    // 审查中可作答卡片：主会话与分叉在审查期间显示（design §7.2）；首次出现不早于 queued。
    // 不依赖 fallback：fallback=reject 时用户仍可在审查中直接作答，使用有效人工结果并停止自动审查。
    const humanCfg = cfg.human ?? {};
    const humanTimeoutMs = Number.isSafeInteger(humanCfg.timeoutMs) ? humanCfg.timeoutMs : 300000;
    const canCard = humanFallbackAllowed(binding?.sessionInfo) && cfg.ui?.humanCardDuringReview !== false && humanTimeoutMs > 0;
    let earlyAnswer;
    /** 已兑现的人工答复（用于竞速中「槽位先到但人工已经收到」的情形）。 */
    let humanAnswer;
    job.reviewStarted = false;

    /**
     * 打开/更新审查期间的可作答卡片（design §7.2）。首次出现不早于 `queued`；已存在的登记
     * 只更新阶段与审查显示截止，不更换审批 id。
     * @param {string} stage
     * @param {{deadlineMono?: number, deadlineAt?: number}} [reviewDeadline] - 审查预算截止（design §7.5、§10.4）；
     *   排队默认不消耗审查预算时未知，取得执行位后才确定。
     */
    const openCard = (stage, reviewDeadline) => {
      if (!canCard) return;
      // 已登记（排队段已显示）时只更新阶段；新建时下面 open 以同一阶段登记。
      human.markStage(binding.approvalId, stage);
      if (earlyAnswer !== undefined) return;
      const opened = human.open({
        approvalId: binding.approvalId,
        sessionId,
        agent: job.agent,
        binding,
        t0Mono: job.t0Mono,
        t0Wall: job.t0Wall,
        timeoutMs: humanTimeoutMs,
        timeoutFrom: humanCfg.timeoutFrom ?? 'request',
        stage,
        reviewDeadlineMono: reviewDeadline?.deadlineMono,
        reviewDeadlineAt: reviewDeadline?.deadlineAt,
      });
      if (opened?.kind !== 'opened') return;
      earlyAnswer = human.awaitAnswer(binding.approvalId);
      if (earlyAnswer !== undefined) {
        job.cardDuringReview = true;
        earlyAnswer.then((value) => { humanAnswer = value; });
      }
    };

    // 排队段的审查显示截止：只有排队计入审查预算时登记即知（design §7.5）。
    const queuedReviewDeadline = queueCounts && Number.isFinite(reviewDeadlineAt) && Number.isFinite(job.t0Wall)
      ? { deadlineMono: reviewDeadlineAt, deadlineAt: job.t0Wall + reviewTimeoutMs }
      : undefined;

    /**
     * 入队前结算（ISS-616）：原请求已取消按取消结算，阶段留在 `screened`；否则是审查预算在入队前（路由解析期间）
     * 耗尽，与调度器的入队前到期同一口径（ISS-586）：阶段从 `screened` 直接到 `assembling`、不写 `queued`、不提排队。
     * 两者都不申请运行位、不启动模型工作。
     * @param {boolean} cancelled
     * @returns {object} 端口结论
     */
    const entrySettlement = (cancelled) => {
      if (cancelled) return { kind: 'cancelled', reason: say('cancelled'), stage: 'screened' };
      job.timeline.enter('assembling');
      human.endReviewPhase(binding.approvalId, 'assembling');
      return assembleTimeoutVerdict(agentLanguageOf(job.cfg), false);
    };

    // 路由快照（请求进入时绑定；调度按路由限流）。解析在入队前进行，两种排队计时下都不属于排队时间，因此受审查预算的
    // 原截止（t0 + reviewer.timeoutMs）与原请求取消约束（ISS-616）：解析挂起时按「入队前预算耗尽」结算，取消时按取消结算，
    // 两者都不进入调度、不启动模型工作；解析端口每请求最多调用一次，迟到结果丢弃，端口收到同一取消信号。
    let route;
    if (typeof deps.resolveRoute === 'function') {
      const entryLeft = job.t0Mono + reviewTimeoutMs - mono();
      if (signal.aborted === true || entryLeft <= 0) {
        job.reviewVerdict = entrySettlement(signal.aborted === true);
        return job.reviewVerdict;
      }
      const routeController = new AbortController();
      let wake = () => {};
      const woken = new Promise((resolve) => { wake = resolve; });
      const onAbort = () => {
        routeController.abort(signal.reason ?? new Error('aborted'));
        wake();
      };
      signal.addEventListener?.('abort', onAbort, { once: true });
      let routeTimedOut = false;
      const timer = schedule(() => {
        routeTimedOut = true;
        routeController.abort(new Error('review budget exhausted while resolving route'));
        wake();
      }, entryLeft);
      timer.unref?.();
      /** 端口结果：`{route}` 或 `{failed}`（抛错按解析失败）；被打断时不再读取。 */
      let outcome;
      const routeWork = Promise.resolve()
        .then(() => deps.resolveRoute(binding, cfg, { signal: routeController.signal }))
        .then((value) => { outcome = { route: value }; }, (error) => { outcome = { failed: String(error?.message ?? error) }; });
      try {
        await Promise.race([routeWork, woken]);
      } finally {
        cancelTimer(timer);
        signal.removeEventListener?.('abort', onAbort);
      }
      if (signal.aborted === true || routeTimedOut === true) {
        job.reviewVerdict = entrySettlement(signal.aborted === true);
        return job.reviewVerdict;
      }
      route = outcome?.failed === undefined ? outcome?.route : { fallbackReason: `resolve-route-failed: ${outcome.failed}` };
      if (route !== null && route !== undefined && typeof route === 'object') {
        binding.route = route;
        job.route = route;
      }
    }
    const routeAdmission = admitRouteForSuspension();
    if (routeAdmission.kind === 'failure') {
      job.reviewVerdict = routeSuspendedFailureVerdict(routeAdmission.failureCode, job.queued ? 'queued' : 'screened');
      return job.reviewVerdict;
    }
    const routeKey = routeKeyOf(route);

    // 申请运行位：排队期间也能被抢答或取消。卡片在进入排队阶段（或取得运行位）后出现；没有队列名额而随即结束的
    // 请求（queueMax>0 名额占满按 queue-full，queueMax=0 不建立等待队列按 queue-timeout）也进入排队阶段——阶段、卡片与
    // 通知都按排队呈现，记录以 failureCategory 区分“队列已满”与排队超时。
    const queueSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, abortEarly.signal].filter((item) => item !== undefined)) : signal;
    const acquireSlot = (targetRouteKey) => scheduler.acquire({
      sessionId,
      route: targetRouteKey,
      signal: queueSignal,
      queueTimeoutMs: Number.isSafeInteger(concurrency.queueTimeoutMs) ? concurrency.queueTimeoutMs : 30000,
      reviewDeadlineAt,
      onQueueing: () => {
        job.timeline.enter('queued');
        job.queued = true;
        openCard('queued', queuedReviewDeadline);
      },
    });
    let slot;
    for (;;) {
      const slotPromise = acquireSlot(routeKeyOf(route));
      if (earlyAnswer === undefined) {
        slot = await slotPromise;
      } else {
        const raced = await Promise.race([
          slotPromise.then((value) => ({ side: 'slot', value })),
          earlyAnswer.then((value) => ({ side: 'human', value })),
        ]);
        if (raced.side === 'human') {
          abortEarly.abort(new Error('human answered during queue'));
          human.endReviewPhase(binding.approvalId, job.queued ? 'queued' : 'screened');
          // 运行位若在抢答后才到位，立即归还，不占位。
          slotPromise.then((late) => { if (late.ok === true) late.release(); });
          return earlyVerdictOf(raced.value);
        }
        slot = raced.value;
        // 槽位先到但人工答复已经兑现：人工接收时刻在截止前，仍按人工结果（先认领者生效）。
        if (slot.ok === true && humanAnswer !== undefined) {
          slot.release();
          human.endReviewPhase(binding.approvalId, job.queued ? 'queued' : 'screened');
          return earlyVerdictOf(humanAnswer);
        }
      }
      if (slot.ok !== true) break;
      job.slot = slot;
      // 取得运行位时再次核对目标路由（连同回退后的目标）：已熔断则同步归还已取得的位，再回退或失败，
      // 不向熔断路由发起模型调用（design §7.4）。
      const recheck = admitRouteForSuspension();
      if (recheck.kind === 'failure') {
        slot.release();
        job.slot = undefined;
        human.endReviewPhase(binding.approvalId, job.queued ? 'queued' : 'screened');
        job.reviewVerdict = routeSuspendedFailureVerdict(recheck.failureCode, job.queued ? 'queued' : 'screened');
        return job.reviewVerdict;
      }
      if (recheck.kind === 'fallback') {
        slot.release();
        job.slot = undefined;
        continue;
      }
      break;
    }
    job.slot = slot.ok === true ? slot : undefined;
    if (slot.ok !== true) {
      // 审查预算在入队前已耗尽（调度器带 expiredBeforeQueue，请求没有进过队列）：阶段从 screened 直接到 assembling，
      // 不写 queued；结论与取得执行位后发现预算已耗尽且未排队（下方 `left <= 0`）同一口径（ISS-586）。
      const expiredBeforeQueue = slot.reason === 'review-budget' && slot.expiredBeforeQueue === true;
      const stage = expiredBeforeQueue ? 'assembling'
        : slot.reason === 'cancelled' ? (job.queued ? 'queued' : 'screened') : 'queued';
      job.timeline.enter(stage);
      let verdict;
      if (slot.reason === 'cancelled') {
        verdict = { kind: 'cancelled', reason: say('cancelled-while-queued'), stage };
      } else if (slot.reason === 'review-budget') {
        // 需求 §4.2：审查预算在排队期间耗尽按装配环节超时结算，并说明实际发生在排队；只有 queueTimeoutMs 自身先到
        // 才是排队超时。入队前已耗尽则不说“发生在排队”——它严格早于入队时刻，调度器没有让请求进队列。
        // 排队中到期：queued → assembling；入队前到期已在 assembling，重复进入不记空段。
        job.timeline.enter('assembling');
        verdict = assembleTimeoutVerdict(agentLanguageOf(job.cfg), !expiredBeforeQueue, { waitedMs: slot.waitedMs });
      } else {
        // queueMax=0 不建立等待队列（design §9.2）：无槽位是立即排队超时，不记“队列已满”；队列已满只在 queueMax>0 且名额占满时出现。
        const reason = slot.reason === 'queue-full'
          ? say('queue-full', { queueMax: concurrency.queueMax ?? 8 })
          : slot.noQueue === true
            ? say('queue-timeout-no-queue')
            : say('queue-timeout', { waitedMs: Math.round(slot.waitedMs) });
        verdict = { kind: 'timeout', reason, failureCategory: FAILURE_CATEGORIES.includes(slot.reason) ? slot.reason : 'queue-timeout', stage: 'queued', waitedMs: slot.waitedMs, attempts: 0 };
      }
      job.reviewVerdict = verdict;
      human.endReviewPhase(binding.approvalId, verdict.stage);
      return verdict;
    }
    // 持位登记（design §7.4）：取得路由位即分配 reservationId，登记路由／全局／会话三层占用与取得时该路由的
    // 有效上限；执行位归还前它一直在登记表里——停用时据此同步转存保留位，新实例每次准入都扣除。
    job.reservationId = allocateReservationId(streamRegistry);
    job.admittedCap = slot.admittedCap;
    openHold(job, route);
    // 每笔新审批取得运行位时对未知残留探测一次（design §7.4）：只用 process.kill(pid, 0)，不启动子进程。
    probeUnknownResiduals();
    job.reviewStarted = true;
    job.timeline.enter('assembling');
    const queueMs = job.timeline.queueMs;
    const budgetLeft = () => (queueCounts ? reviewDeadlineAt - mono() : reviewTimeoutMs - (mono() - job.t0Mono - queueMs));
    const left = budgetLeft();
    if (left <= 0) {
      // 取得执行位时预算已到：排过队说明耗尽发生在排队，没排队就是装配前已耗尽。
      job.reviewVerdict = assembleTimeoutVerdict(agentLanguageOf(job.cfg), job.queued === true);
      human.endReviewPhase(binding.approvalId, 'assembling');
      return job.reviewVerdict;
    }
    const deadlineAt = mono() + left;
    // 取得执行位后审查截止确定（design §7.5、§10.4）：排队段已显示的卡片改按审查剩余倒计时，
    // 尚未显示时随装配开始登记。审查预算到点仍由本端口的计时器中止，不交给人工通道。
    const reviewDeadline = {
      deadlineMono: deadlineAt,
      deadlineAt: queueCounts && queuedReviewDeadline !== undefined ? queuedReviewDeadline.deadlineAt : now() + left,
    };
    human.setReviewDeadline(binding.approvalId, reviewDeadline);
    openCard('assembling', reviewDeadline);
    // 审查信号：请求信号（gate 已融合生命周期）+ 抢答中止 + 总时限。
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason ?? new Error('aborted'));
    if (signal.aborted === true) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    /** 总时限到点：装配与模型阶段要据此区分「超时」与普通失败。 */
    let timedOut = false;
    const timer = schedule(() => {
      timedOut = true;
      controller.abort(new Error('review budget exhausted'));
    }, Math.max(0, left));
    timer.unref?.();
    const reviewSignal = controller.signal;
    const wallDeadlineAt = now() + left;
    const reviewCtx = {
      cfg,
      humanDuringReview: job.cardDuringReview === true && humanAnswer === undefined,
      humanAfterReview: cfg.fallback === 'ask' && humanFallbackAllowed(binding?.sessionInfo) && humanTimeoutMs > 0,
      signal: reviewSignal,
      deadlineAt: wallDeadlineAt,
      deadlineMono: deadlineAt,
      remainingMs: left,
      approvalId: binding.approvalId,
      route,
      language: cfg.language?.agent ?? 'en',
      onStage: (stage) => {
        if (typeof stage !== 'string' || stage.length === 0) return;
        job.timeline.enter(stage);
        human.markStage(binding.approvalId, stage);
      },
      onModelCall: (info) => {
        if (info === null || info === undefined || typeof info !== 'object') return;
        // 调用键 `{source}:{reviewId}:{callSeq}`（design §7.4）：每次实际发起 llm.stream 一个新键，登记表按它去重；
        // 端口没带调用号时按每次上报即一次实际发起累加。
        const seq = Number.isSafeInteger(info.callSeq) ? info.callSeq : (job.callSeq ?? 0) + 1;
        if (job.reviewWorkSettled || seq <= (job.callSeq ?? 0) || (job.call && job.call.key === info.callKey)) return;
        job.modelCallStarted = true;
        job.callSeq = seq;
        job.callKey = typeof info.callKey === 'string' && info.callKey.length > 0 ? info.callKey : nextRegistrySeq(streamRegistry, 'call');
        job.call = { key: job.callKey, ended: false };
        if (Number.isSafeInteger(info.attempt)) job.attempt = info.attempt;
        if (typeof info.provider === 'string' && typeof info.model === 'string') job.modelRoute = { provider: info.provider, model: info.model };
        else if (typeof job.route?.provider === 'string' && typeof job.route?.model === 'string') job.modelRoute = { provider: job.route.provider, model: job.route.model };
        // 这次调用现在是在等的那一次：持位登记随之更新（停用转存的条目带的就是它）；路由按实际调用的记
        // （模型中继会改写路由表，请求进入时的快照不一定是实际调用的那条）。
        if (job.hold !== undefined && job.modelRoute !== undefined) job.hold.route = { ...job.modelRoute };
        syncHoldCall(job, job.callKey, job.callSeq);
      },
      onModelCallEnd: (info) => {
        // 端口报告这次调用确认结束（自然结束或中止后已取得 returned/completed/rejected）：任务若停在两轮之间，
        // 持位登记的 callKey 回到 null——此时停用不转存、不发起新调用；未确认退出的调用端口不上报，条目保持不变。
        if (info === null || info === undefined || typeof info !== 'object') return;
        if (typeof info.callKey === 'string' && info.callKey.length > 0 && info.callKey !== job.callKey) return;
        if (!job.call || job.call.ended || !CONFIRMED_STREAM_EXITS.has(info.status)) return;
        const active = streamRegistry.pending.get(job.call.id);
        if (active) settleRegistryEntry(streamRegistry, active, { status: info.status, waitedMs: info.waitedMs });
        else job.call.ended = true;
        job.callKey = null;
        syncHoldCall(job, null, job.callSeq);
      },
    };
    const reviewWork = (async () => {
      try {
        if (typeof deps.assemble === 'function') {
          const materials = await deps.assemble(binding, { cfg, signal: reviewSignal });
          if (materials !== null && materials !== undefined && typeof materials === 'object') binding.materials = materials;
          job.assembled = true;
          const inspectFailure = binding?.materials?.permissionInspectFailure;
          if (inspectFailure !== undefined && inspectFailure !== null) {
            const code = typeof inspectFailure.code === 'string' && inspectFailure.code.length > 0 ? inspectFailure.code : 'inspect-failed';
            audit.record({
              phase: 'decide',
              sid: sessionKeyOf(binding),
              id: binding.approvalId,
              callId: binding.callId,
              tool: binding.toolName,
              action: 'inspect-failed',
              reason: code,
            });
          }
        }
      } catch (error) {
        if (timedOut) return { kind: 'timeout', reason: say('assemble-timeout'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0 };
        // 装配抛出的宿主错误经 `{detail}` 原样带入（外部错误不翻译），前缀按请求语言取词。
        return { kind: 'failure', reason: say('assemble-failed', { detail: String(error?.message ?? error) }), failureCategory: 'assemble-failed', stage: 'assembling', attempts: 0 };
      }
      // 不在此进入 `reviewing`：真实装配在审查端口内完成，端口经 `reviewCtx.onStage` 上报装配结束与
      // 模型请求开始（design §7.1），这样 assembleMs 才是真实装配耗时，装配失败也落在 `assembling`。
      // 端口结论不带 stage 时 `normalizeVerdict` 按此刻时间线的阶段补齐。
      try {
        const verdict = normalizeVerdict(await deps.review(binding, reviewCtx), binding, cfg, job);
        return verdict;
      } catch (error) {
        // 端口抛错时按端口最后上报的阶段归类：装配中抛错是装配失败/装配超时，不是审查故障。
        const at = job.timeline?.stage ?? 'reviewing';
        const assembling = at === 'assembling';
        if (timedOut) {
          return { kind: 'timeout', reason: assembling ? say('assemble-timeout') : say('review-timeout'), failureCategory: assembling ? 'assemble-timeout' : 'review-timeout', stage: at };
        }
        return { kind: 'failure', reason: say('port-review-threw', { detail: String(error?.message ?? error) }), failureCategory: assembling ? 'assemble-failed' : 'review-failed', stage: at };
      }
    })();
    job.reviewWork = reviewWork;
    reviewWork.then(() => { job.reviewWorkSettled = true; }, () => { job.reviewWorkSettled = true; });
    let verdict;
    // 原请求取消（design §7.6）：立即交回取消、不等审查任务返回（模型流或调查可能仍在退出），
    // 位同样按 review-stream-pending 保留到任务返回或保留上界；gate 据此结算 cancelled。
    let onWoken;
    const woken = new Promise((resolve) => { onWoken = resolve; });
    const onReviewAbort = () => onWoken({ side: 'aborted' });
    if (signal.aborted === true) onReviewAbort();
    else signal.addEventListener?.('abort', onReviewAbort, { once: true });
    try {
      if (earlyAnswer === undefined) {
        const raced = await Promise.race([reviewWork.then((value) => ({ side: 'review', value })), woken]);
        if (raced.side === 'aborted') {
          holdReviewStreamPending(job, reviewWork, binding);
          human.endReviewPhase(binding.approvalId, 'reviewing');
          return { kind: 'cancelled', reason: say('cancelled'), stage: job.timeline?.stage ?? 'reviewing' };
        }
        verdict = raced.value;
      } else {
        const raced = await Promise.race([reviewWork.then((value) => ({ side: 'review', value })), earlyAnswer.then((value) => ({ side: 'human', value })), woken]);
        if (raced.side === 'aborted') {
          // 原请求取消先到：按取消交回，人工卡与审查任务都收尾；迟到的人工答复无效（design §7.2）。
          human.endReviewPhase(binding.approvalId, 'reviewing');
          holdReviewStreamPending(job, reviewWork, binding);
          return { kind: 'cancelled', reason: say('cancelled'), stage: job.timeline?.stage ?? 'reviewing' };
        }
        if (raced.side === 'human') {
          // 人工作答先到（design §7.1、§7.2）：立即采用人工结果并结算，中止模型流，不等审查任务返回。
          // 结算与归还运行位是两件事：位按 review-stream-pending 保留到审查任务返回或保留上界，
          // 任务返回后再按模型流退出与调查残留判定归还（见 holdReviewStreamPending）。
          controller.abort(new Error('human answered during review'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          holdReviewStreamPending(job, reviewWork, binding);
          return earlyVerdictOf(raced.value);
        }
        verdict = raced.value;
        // 模型结论先兑现但人工答复也已经收到：人工结果优先（design §7.2「人工作答先到」），
        // 接收时刻由人工通道在 RPC 进入时记录，不因 Promise 回调顺序改变结论。
        if (humanAnswer !== undefined) {
          // 审查任务已经返回：直接按它报告的退出与残留判定位，不需要 review-stream-pending 占位。
          controller.abort(new Error('human answered before settlement'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          captureStreamExit(job, verdict);
          captureInvestigationResiduals(job, verdict);
          return earlyVerdictOf(humanAnswer);
        }
        human.endReviewPhase(binding.approvalId, 'reviewing');
      }
    } finally {
      cancelTimer(timer);
      signal.removeEventListener?.('abort', onAbort);
      signal.removeEventListener?.('abort', onReviewAbort);
    }
    // 模型流退出结局：未确认退出时执行位保留到流实际退出（design §7.4）。
    captureStreamExit(job, verdict);
    // 调查子进程的未确认残留同样在结算后占用执行位（ISS-629）。
    captureInvestigationResiduals(job, verdict);
    // 审查任务已返回而模型流仍未确认退出：残留此刻登记（计数、熔断判定与观察器），没有调查子进程仍在运行时
    // 一并归还执行位，不等 gate 的人工等待与结算（design §7.4）；更新行仍排在结算行之后。登记条目的路由取
    // 端口报告的实际调用路由，先把结论挂到作业上（到点改写后再按同一对象重新赋值）。
    job.reviewVerdict = verdict;
    holdStreamResidualBeforeSettle(job);
    // 真实 W5 在外部 abort 时返回 cancelled/failure，而不是抛错；本端口自己到点时必须按 timeout 归类，
    // 不能把审查预算耗尽记成故障或用户取消。模型已给出的明确允许/拒绝仍以模型结论为准。
    // 到点时所处的阶段以端口上报为准（结论自带 stage 时优先）：装配中到点是装配超时，不是审查超时。
    // 端口对中止后模型流退出未确认／报错的说明（streamExitNote）是残留报告，改写原因时保留。
    // 到点时把未取得允许的类别改写为超时，保留已有的 `decisionReason`。
    if (timedOut === true && verdict.kind !== 'model-allow' && verdict.kind !== 'model-deny') {
      const timeoutStage = typeof verdict.stage === 'string' ? verdict.stage : (job.timeline?.stage ?? 'reviewing');
      // 原因按请求进入时的语言取两语键（ISS-513）；端口的残留说明（streamExitNote）已是同语，分隔符随语言。
      const base = timeoutStage === 'assembling' ? say('assemble-timeout') : say('review-timeout');
      verdict = {
        ...verdict,
        kind: 'timeout',
        reason: typeof verdict.streamExitNote === 'string' && verdict.streamExitNote.length > 0
          ? `${base}${agentLanguageOf(job.cfg) === 'zh' ? '；' : '; '}${verdict.streamExitNote}`
          : base,
        ...(typeof verdict.decisionReason === 'string' && verdict.decisionReason.length > 0 ? { decisionReason: verdict.decisionReason } : {}),
        failureCategory: timeoutStage === 'assembling' ? 'assemble-timeout' : 'review-timeout',
        stage: timeoutStage,
        timedOut: true,
        // 到点时还停在筛选/排队/装配阶段，尚未发起模型请求；明确记 0，详情才能确认没有调用。
        ...(attemptsOf(verdict) === undefined && ['screened', 'queued', 'assembling'].includes(timeoutStage) ? { attempts: 0 } : {}),
      };
    }
    job.reviewVerdict = verdict;
    return verdict;
  }

  /**
   * 把 W5 返回的判定折成端口契约；未知类别按 failure（不产生允许）。
   * 模型拒绝且 `fallback=ask` 可转人工时折成 `failure` 并标 `modelDeny`，让 gate 走转交分支（见模块头注）。
   *
   * 超时与故障结论不带 `stage` 时按端口最后上报的当前阶段补齐（W5 的 `failure()`/`timeout()` 不自带 stage；
   * 阶段是运行时的时间线事实，不由 W5 猜测），gate 的拒绝出口与通知据此说明实际发生于装配、排队、审查还是
   * 人工等待（需求 §4.3）；不带 `failureCategory` 时按补齐后的阶段归类，装配中失败记 `assemble-failed` 而非 `review-failed`。
   * 结论自带 `stage` 时优先（与到点改写路径同一口径）。
   */
  function normalizeVerdict(verdict, binding, cfg, job) {
    const lang = agentLanguageOf(job?.cfg);
    let next;
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') next = { kind: 'failure', reason: decisionText(lang, 'port-invalid-verdict', { kind: 'undefined' }), failureCategory: 'invalid-verdict' };
    else if (!REVIEW_KINDS.includes(verdict.kind)) next = { ...verdict, kind: 'failure', reason: decisionText(lang, 'port-invalid-verdict', { kind: String(verdict.kind) }), failureCategory: 'invalid-verdict' };
    else next = verdict;
    if ((next.kind === 'timeout' || next.kind === 'failure') && (typeof next.stage !== 'string' || next.stage.length === 0)) {
      next = { ...next, stage: job?.timeline?.stage ?? 'reviewing' };
    }
    if (next.kind === 'timeout' && next.failureCategory === undefined) next = { ...next, failureCategory: failureCategoryOf({ kind: 'timeout' }, next.stage) };
    if (next.kind === 'failure' && next.failureCategory === undefined) next = { ...next, failureCategory: failureCategoryOf({ kind: 'failure' }, next.stage) };
    // 人工已先作答时不折成转交：人工结果已是本次审批的有效结论，不再开第二张卡。
    if (next.kind === 'model-deny' && next.humanAnswered !== true && cfg?.fallback === 'ask' && humanFallbackAllowed(binding?.sessionInfo)) {
      next = { ...next, kind: 'failure', modelDeny: true, failureCategory: 'model-deny', stage: 'reviewing' };
    }
    return next;
  }

  // ── 人工转交端口（gate 在未取得允许且 fallback=ask 时调用） ─────────────────
  /**
   * 模型结论的结构化快照（ISS-608）：拒绝原因只由这些字段推导，不解析已拼好的理由文本。
   * `policyLoaded` 取真实策略加载状态；`prohibitedScope`／`scope`／`denyCause` 只在端口给出结构化字段时带入。
   * 变化复核的缺项与续核位置（需求 §4.3、§6.4.4 第 542 行）也按端口给出的结构化字段带入，卡片不必解析原因文本；
   * 没有对应字段时不带该键（不是空数组、也不补造）。
   * @param {object} [verdict]
   * @returns {object|undefined}
   */
  function conclusionOf(verdict) {
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') return undefined;
    return {
      risk: verdict.risk,
      authorization: verdict.authorization,
      // 模型实报理由；`reason` 是插件拼好的结论说明，不能拿来当理由。
      rationale: typeof verdict.rationale === 'string' ? verdict.rationale : undefined,
      riskSource: verdict.riskSource,
      authorizationSource: verdict.authorizationSource,
      rationaleSource: verdict.rationaleSource,
      policyLoaded: verdict.policy?.status === 'applied',
      ...(typeof verdict.prohibitedScope === 'string' && verdict.prohibitedScope.length > 0 ? { prohibitedScope: verdict.prohibitedScope } : {}),
      ...(typeof verdict.missingScope === 'string' && verdict.missingScope.length > 0 ? { missingScope: verdict.missingScope } : {}),
      ...(typeof verdict.scope === 'string' && verdict.scope.length > 0 ? { scope: verdict.scope } : {}),
      // 已核实的撤销：卡片据此把撤销原因作为结论行显示，而不是「仍需核对」。
      ...(verdict.revoked === true ? { revoked: true } : {}),
      ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
      ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
    };
  }

  /**
   * 本次故障的定位事实（ISS-606）：真实字段、请求进入时的生效上限（含单位）、本次用量、来源与缺失项。
   * 记录与卡片共用；没有对应上限的故障返回 `adjustable:'none'` 且不编造字段。
   * @param {object} job
   * @param {string|undefined} category - `failureCategory`。
   * @returns {object|undefined}
   */
  function limitFactFor(job, category) {
    if (category === undefined) return undefined;
    const cfg = job.cfg ?? {};
    const verdict = job.humanResult === undefined ? (job.reviewVerdict ?? {}) : {};
    return limitFactOf({
      category,
      failureCode: typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined,
      reason: typeof verdict.reason === 'string' ? verdict.reason : undefined,
      cfg,
      route: job.route ?? {},
      noQueue: category === 'queue-timeout' && cfg.concurrency?.queueMax === 0,
      queueDepth: safe(() => scheduler.stats().queued),
      elapsedMs: job.timeline?.elapsedMs,
      waitedMs: typeof verdict.waitedMs === 'number' ? verdict.waitedMs : job.timeline?.queueMs,
      humanWaitMs: job.timeline?.humanWaitMs,
      estimatedInput: verdict.estimatedInput,
    });
  }

  /**
   * 转人工端口（ISS-608／ISS-606）：卡片数据带模型结论的结构化字段与本次故障的定位事实。
   * 通知文案仍由 gate 结算后统一发送；这里只补卡片需要的字段。
   */
  async function humanHandoffPort(binding, ctx) {
    const job = claimJob(binding);
    const { cfg, review } = ctx;
    const humanCfg = cfg.human ?? {};
    const sessionId = sessionKeyOf(binding) || `session-${binding?.sessionInfo?.id ?? 'unknown'}`;
    // 审查中（或排队中）已抢答：直接使用人工结果，不重新计时。
    if (job.earlyAnswer !== undefined) {
      const answer = job.earlyAnswer;
      job.humanResult = answer;
      return { kind: answer.kind, reason: answer.note ?? '', outcome: answer.outcome, stage: answer.stage ?? 'reviewing' };
    }
    let cause = 'error';
    if (review?.modelDeny === true || review?.kind === 'model-deny') cause = 'deny';
    else if (review?.kind === 'timeout') {
      if (review.failureCategory === 'assemble-timeout'
        || (review.failureCategory === 'review-budget' && review.stage === 'screened')) cause = 'assemble-timeout';
      // 队列已满与排队到点是两种不同条件（需求 §6.4.4 第 543 行）：保留真实类别，客户端不必再按
      // `limit.category` 推断；`queue-timeout` 仍只表示排队等待时限到点。
      else if (review.failureCategory === 'queue-full') cause = 'queue-full';
      else if (review.failureCategory === 'queue-timeout') cause = 'queue-timeout';
      else cause = 'timeout';
    }
    const modelDenied = review?.modelDeny === true || review?.kind === 'model-deny';
    // 卡片、结算记录与通知共用转交时的用量，人工等待不计入自动审查。
    job.reviewFailure = modelDenied ? undefined : reviewFailureOf(job, review);
    const handoffLimit = job.reviewFailure?.limit;
    ensureTimeline(job).enter('waiting-human');
    // 缺事实／续核位置不一定伴随模型拒绝（如 `recheck-incomplete` 故障）：只要有结构化字段就随卡片给出，
    // 没有模型等级时不补造等级，客户端只渲染实有的「仍需核对」行（需求 §6.4.4 第 542 行）。
    const hasGap = review?.unverifiedFact !== undefined || review?.continueFrom !== undefined;
    const handoffConclusion = modelDenied || hasGap ? conclusionOf(review) : undefined;
    // 故障码与记录详情同源同值（ISS-606）；没有故障码时不带该键，不补空串。
    const handoffFailureCode = typeof review?.failureCode === 'string' ? review.failureCode : undefined;
    const { opened, result } = human.handoff({
      approvalId: binding.approvalId,
      sessionId,
      agent: job.agent,
      binding,
      t0Mono: job.t0Mono,
      t0Wall: job.t0Wall,
      timeoutMs: humanCfg.timeoutMs,
      timeoutFrom: humanCfg.timeoutFrom ?? 'request',
      stage: 'waiting-human',
      cause,
      reason: review?.reason ?? '',
      ...(handoffLimit === undefined ? {} : { limit: handoffLimit }),
      ...(handoffConclusion === undefined ? {} : { conclusion: handoffConclusion }),
      ...(handoffFailureCode === undefined ? {} : { failureCode: handoffFailureCode }),
    });
    if (opened) {
      // 人工待决通知（design §7.7）：卡片实际出现后发送；不写成最终拒绝。
      const remaining = human.pendingState(sessionId).entries.find((entry) => entry.approvalId === binding.approvalId)?.remainingMs;
      audit.record({ phase: 'handoff', sid: sessionId, id: binding.approvalId, callId: binding.callId, tool: binding.toolName, stage: 'waiting-human', reason: cause });
      job.humanPendingNotify = track(notifier.notify({ kind: 'human-pending', binding, agent: job.agent, language: agentLanguageOf(job.cfg), stage: 'waiting-human', cause, remainingMs: remaining, decision: { reason: review?.reason ?? '' } }));
    }
    const settled = await new Promise((resolve) => {
      let done = false;
      const signal = ctx?.signal;
      const finish = (value) => {
        if (done) return;
        done = true;
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => {
        if (lifecycle.signal?.aborted) {
          human.release(binding.approvalId, 'plugin-stopped');
          finish({ kind: 'closed', reason: 'plugin-stopped', stage: 'waiting-human' });
          return;
        }
        // 原请求已取消：立即撤回卡片并释放人工等待，不拖到 human.timeoutMs。
        human.release(binding.approvalId, 'cancelled');
        finish({ kind: 'cancelled', reason: decisionText(agentLanguageOf(job.cfg), 'cancelled-while-human-wait'), stage: 'waiting-human' });
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      result.then(
        (value) => finish(value),
        (error) => finish({ kind: 'failure', reason: decisionText(agentLanguageOf(job.cfg), 'port-human-handoff-failed', { detail: String(error?.message ?? error) }), stage: 'waiting-human' }),
      );
    });
    job.humanResult = settled;
    return settled;
  }

  // ── gate 的出口：审计直通；通知先暂存，结算后发送 ───────────────────────────
  const gateOutlets = {
    /** gate 的结构化审计条目进入统一异步审计队列（enabled/maxLineBytes/脱敏都生效）。 */
    audit: (line, entry) => {
      const fields = entry !== null && typeof entry === 'object' ? entry : {};
      audit.record({
        phase: fields.phase ?? 'screen',
        sid: fields.sid,
        id: fields.approvalId ?? fields.id,
        callId: fields.callId,
        tool: fields.tool,
        stage: fields.stage,
        source: fields.source,
        outcome: fields.outcome,
        action: fields.action,
        reason: fields.reason ?? line,
      });
    },
    /**
     * gate 的通知出口是结构化条目（design §7.7）：
     * `{kind, source, rule, stage, reason, risk, language, binding}`。这里只暂存，不发送；
     * 结算成功后才由 {@link settle} 交给通知器，避免在唯一终态前通知。
     */
    notify: (payload, binding) => {
      const job = claimJob(binding);
      // 端口前直拒（规则/上限/未知动作）没有时间线，才补记 screened；端口后的结算通知
      // 不得把已经到达的 reviewing/waiting-human 阶段倒回 screened。
      if (job.timeline === undefined) ensureTimeline(job).enter('screened');
      job.gateNotice = payload !== null && typeof payload === 'object'
        ? payload
        : { kind: 'failure', reason: String(payload ?? '') };
    },
  };

  /**
   * 把 gate 结构化条目折成通知规格（design §7.7 表）。人工直接作答与取消不通知；
   * 规则命中不套安全拒绝文案，模型拒绝才附英文约束。没有 gate 条目时退回按端口观察选句。
   * @returns {{kind: string, rule?: unknown, stage: string, reason?: string, risk?: unknown, source?: string}|undefined}
   */
  function noticeOf(job, binding) {
    const notice = job.gateNotice;
    if (notice !== undefined) {
      const stage = typeof notice.stage === 'string' && notice.stage.length > 0 ? notice.stage : (job.timeline?.stage ?? 'reviewing');
      const verdictOfJob = job.reviewVerdict ?? {};
      const mapped = {
        hard: 'rule-deny',
        ceiling: 'rule-deny',
        'unknown-subject': 'rule-deny',
        'model-allow': 'allowed',
        'model-deny': 'model-deny',
        timeout: 'timeout',
        failure: 'failure',
        'plugin-stopped': 'stopped',
      }[notice.kind];
      if (mapped === undefined) return undefined; // human-allow/human-deny/cancelled：不因开关额外通知。
      return {
        kind: mapped,
        rule: notice.rule,
        stage,
        reason: typeof notice.reason === 'string' ? notice.reason : '',
        risk: notice.risk,
        source: typeof notice.source === 'string' ? notice.source : undefined,
        ...(typeof notice.missingScope === 'string' && notice.missingScope.length > 0
          ? { missingScope: notice.missingScope }
          : typeof verdictOfJob.missingScope === 'string' && verdictOfJob.missingScope.length > 0
            ? { missingScope: verdictOfJob.missingScope }
            : {}),
        ...(notice.humanExpired === true ? { humanExpired: true } : {}),
        ...(notice.humanUnavailable === true ? { humanUnavailable: true } : {}),
        ...(notice.failureCategory === 'human-unavailable' ? { humanUnavailable: true } : {}),
        ...(notice.unverifiedFact === undefined ? {} : { unverifiedFact: notice.unverifiedFact }),
        ...(verdictOfJob.unverifiedFact === undefined ? {} : { unverifiedFact: verdictOfJob.unverifiedFact }),
        ...(job.routeSuspended === undefined ? {} : { routeSuspended: job.routeSuspended }),
      };
    }
    if (binding?.hardDeny?.hit === true) return { kind: 'rule-deny', rule: binding.hardDeny.rule ?? 'H', stage: 'screened' };
    if (binding?.target === undefined) return { kind: 'rule-deny', rule: 'unknown-subject', stage: 'screened' };
    if (job.reviewVerdict === undefined) return { kind: 'rule-deny', rule: 'ceiling', stage: 'screened' };
    const verdict = job.reviewVerdict;
    if (verdict.kind === 'model-deny' || verdict.modelDeny === true) return { kind: 'model-deny', stage: 'reviewing' };
    if (verdict.kind === 'timeout') return { kind: 'timeout', stage: verdict.stage ?? 'reviewing' };
    return { kind: 'failure', stage: verdict.stage ?? 'reviewing' };
  }

  const gate = gateFactory({
    lifecycle,
    config,
    services: deps.services ?? {},
    review: reviewPort,
    humanHandoff: humanHandoffPort,
    registerIdentity: deps.registerIdentity,
    rememberRoot: deps.rememberRoot,
    loadIdentities: deps.loadIdentities,
    outlets: gateOutlets,
    log,
    now,
  });

  // ── 结算：记录、审计、通知 ────────────────────────────────────────────────
  /** 审查行（结论与摘要，design §8.4）。 */
  const reviewRowOf = (job) => {
    const binding = job.binding ?? {};
    const verdict = job.reviewVerdict ?? {};
    // requested 取请求进入时绑定的快照；actual 取审查端口实际调用的路由（顶层 provider/model），
    // 端口没有报告时才退回快照。两者同源时一致；进入时未解析成功的请求 requested 为空、actual 如实。
    const route = job.route ?? {};
    const verdictRoute = verdict.route !== null && typeof verdict.route === 'object' ? verdict.route : {};
    // 实际调用者只取有调用证据的事实（需求 §6.4.5 第 624 行）：端口报告了本次实际路由，或确有一次
    // 尝试；纯规则拒绝没有调用模型时，不把请求进入时选定的路由列成「实际调用的模型」（ISS-665）。
    const called = typeof verdict.provider === 'string' || typeof verdict.model === 'string' || (attemptsOf(verdict) ?? 0) > 0;
    const provider = called ? (typeof verdict.provider === 'string' ? verdict.provider : route.provider) : undefined;
    const model = called ? (typeof verdict.model === 'string' ? verdict.model : route.model) : undefined;
    // 人工抢答时没有模型结论：不从人工结果倒推模型等级或结论（design §5.5「记录区分」）。
    // 0 次模型调用（装配超时、排队超时、队列满、reviewer.timeoutMs=0）没有模型结论，
    // 不把端口类别写成 `modelOutcome: 'timeout'/'failure'`，否则列表会显示「模型结论：已超时」。
    const attempts = attemptsOf(verdict);
    const modelOutcome = typeof verdict.modelOutcome === 'string'
      ? verdict.modelOutcome
      : verdict.humanAnswered === true ? undefined
        : verdict.modelDeny === true || verdict.kind === 'model-deny' ? 'deny'
          : verdict.kind === 'model-allow' ? 'allow'
            : (verdict.kind === 'timeout' || verdict.kind === 'failure')
              ? (attempts === 0 ? undefined : verdict.kind)
              : undefined;
    const systemFailure = modelOutcome !== 'deny' && (verdict.kind === 'failure' || verdict.kind === 'timeout');
    // 自动阶段以故障或超时结束并转人工（design §8.4「转人工前的事实」）：转交前的故障类别、阶段与定位事实
    // 由结算行的 `reviewFailure` 分列，模型理由仍只记模型实报——没有模型理由就留空，不拿系统原因占位，
    // 否则界面会把插件自产的超时句标成「模型未提供」。未转人工时系统原因仍随结论说明（既有口径）。
    const handedOffFailure = systemFailure && job.humanResult !== undefined && verdict.humanAnswered !== true;
    return {
      kind: 'review',
      sessionId: sessionKeyOf(binding) || binding.sessionInfo?.id,
      approvalId: job.approvalId,
      callId: binding.callId,
      toolName: binding.toolName,
      origin: binding.sessionInfo?.kind,
      delegationDepth: binding.sessionInfo?.delegationDepth,
      preset: binding.preset,
      requestedMode: binding.escalation?.mode,
      escalation: binding.target,
      cwd: binding.cwd,
      cwdKnown: binding.cwdKnown,
      // 本次审查读到的 `reviewer.allowShareReads`（design §4.4、§8.4）：以审查端口交回的读数为准，人工抢答没有模型
      // 结论时取请求进入时的同一份配置快照；配置读不到时记 null，不倒推。
      shareReads: typeof verdict.shareReads === 'boolean'
        ? verdict.shareReads
        : (job.cfg === null || job.cfg === undefined ? null : job.cfg.reviewer?.allowShareReads === true),
      requestReason: binding.requestReason,
      toolArgsSummary: argsSummaryOf(binding.arguments),
      startedAt: job.t0Wall,
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof verdict.toolMs === 'number' && Number.isFinite(verdict.toolMs) ? verdict.toolMs : undefined,
      stage: job.timeline?.stage,
      attempts: attemptsOf(verdict),
      modelOutcome,
      risk: verdict.risk,
      authorization: verdict.authorization,
      // 直接拒绝与转人工前的拒绝都只记模型实报理由。只有系统故障和超时使用系统原因；转人工后的
      // 故障或超时不再把系统原因写进模型理由（事实进 `reviewFailure`）。
      rationale: verdict.humanAnswered === true
        ? (verdict.human?.note || undefined)
        : verdict.rationale ?? (systemFailure && !handedOffFailure ? verdict.reason : undefined),
      riskSource: sourceText(verdict.riskSource),
      authorizationSource: sourceText(verdict.authorizationSource),
      rationaleSource: verdict.humanAnswered === true && verdict.human?.note ? 'human' : sourceText(verdict.rationaleSource),
      ...(verdict.missingScope === undefined ? {} : { missingScope: verdict.missingScope }),
      ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
      // `rationaleTruncated` 不由审查结论带出（design §5.5、ISS-580）：解析不裁理由，记录出口先按完整内容
      // 脱敏再按 4000 字符限长，实际只保存了部分理由时由记录侧标记并随行落盘。
      // requested 取进入时快照里选择层给出的目标（回退前）；没有快照目标时才与 actual 同源，
      // 不把回退后的实际路由补写成 requested（design §8.4；相关缺陷）。
      requestedProvider: route.requestedProvider ?? route.provider,
      requestedModel: route.requestedModel ?? route.model,
      actualProvider: provider,
      actualModel: model,
      effort: typeof verdict.effort === 'string' ? verdict.effort : (route.effort ?? verdictRoute.effort),
      routeLayer: route.layer ?? verdictRoute.layer,
      modelSource: route.modelSource ?? verdict.modelSource ?? route.layer ?? verdictRoute.layer,
      fallbackReason: route.fallbackReason ?? verdict.fallbackReason,
      ...(route.fallbackRecovery === undefined && verdict.fallbackRecovery === undefined
        ? {}
        : { fallbackRecovery: route.fallbackRecovery ?? verdict.fallbackRecovery }),
      contextSources: verdict.contextSources,
      contextOmissions: verdict.contextOmissions,
      contextGaps: verdict.contextGaps,
      usedSummary: verdict.usedSummary,
      pendingInputs: verdict.pendingInputs,
      investigation: verdict.investigation,
      stages: job.timeline?.snapshot(),
      estimatedInput: verdict.estimatedInput,
      usage: verdict.usage,
      finishReason: verdict.finishReason,
      truncated: verdict.truncated,
      providerWaitMs: verdict.providerWaitMs,
      // 采集档按请求进入时的配置快照落盘（design §9.2）；存储投影以行上的值为准。
      capture: job.cfg?.ui?.trace?.capture,
      prompt: typeof verdict.prompt === 'string' ? verdict.prompt : undefined,
      input: typeof verdict.input === 'string' ? verdict.input : undefined,
      reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined,
      output: typeof verdict.output === 'string' ? verdict.output : undefined,
      // 结算行不带等待中的 unconfirmed；未确认登记与迟到退出分别由登记表交付带 residualId 的更新行（design §8.4）。
    };
  };

  /**
   * 转人工前自动阶段的故障或超时事实（design §8.4「转人工前的事实」）：固定当时的 `failureCategory`、
   * `failureStage`、`failureCode` 与适用的 `limit`，随结算行写入，即使原阶段行不在回读窗口也能分辨。
   * 模型拒绝时没有这份事实（模型结论字段已保留拒绝与理由）；等待结束不改原值。
   * @param {object} job
   * @param {object} verdict - 审查端口结论（转交前的故障或超时）。
   * @returns {object|undefined}
   */
  const reviewFailureOf = (job, verdict) => {
    const stage = typeof verdict.stage === 'string' && verdict.stage.length > 0 ? verdict.stage : (job.timeline?.stage ?? 'reviewing');
    const category = FAILURE_CATEGORIES.includes(verdict.failureCategory)
      ? verdict.failureCategory
      : failureCategoryOf({ kind: verdict.kind }, stage);
    if (category === undefined) return undefined;
    return {
      failureCategory: category,
      failureStage: stage,
      ...(typeof verdict.failureCode === 'string' && verdict.failureCode.length > 0 ? { failureCode: verdict.failureCode } : {}),
      limit: limitFactFor(job, category),
    };
  };

  /** 结算行（唯一最终结果）。 */
  const settleRowOf = (job, decision) => {
    const stage = job.timeline?.stage ?? 'settled';
    const category = failureCategoryOf(decision, stage);
    const verdict = job.reviewVerdict ?? {};
    const review = reviewRowOf(job);
    const human = HUMAN_KINDS.includes(decision.kind);
    // 真实转人工（自动阶段已结束，不是审查期间的抢答）：最终决定来自人工等待、到点或通道不可用，
    // 转交前的故障码与系统原因不沿用到最终结果，分列进 `reviewFailure`。
    const handoff = job.humanResult !== undefined && verdict.humanAnswered !== true;
    const failureCode = !handoff && category !== undefined && typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined;
    // 结算沿用审查行的模型结论和理由，缺失时不从通知补写（设计 §8.4）。
    const reviewed = review.modelOutcome === 'deny' || review.modelOutcome === 'allow';
    const note = human && typeof job.humanResult?.note === 'string' && job.humanResult.note.length > 0 ? job.humanResult.note : undefined;
    const reviewFailure = job.reviewFailure;
    return {
      ...review,
      kind: 'settle',
      stage,
      endedAt: now(),
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof job.reviewVerdict?.toolMs === 'number' && Number.isFinite(job.reviewVerdict.toolMs) ? job.reviewVerdict.toolMs : undefined,
      humanWaitMs: job.timeline?.humanWaitMs,
      finalOutcome: decision.outcome,
      decisionSource: decisionSourceOf(decision.kind),
      failureCategory: category,
      failureCode,
      failureStage: category === undefined ? undefined : stage,
      // 故障定位事实（ISS-606）：字段、当时上限（含单位）、用量、来源与缺失项随记录保存。
      limit: limitFactFor(job, category),
      // 转人工前的自动阶段故障/超时事实分列（design §8.4）；模型拒绝时为空，模型结论字段已保留。
      ...(reviewFailure === undefined ? {} : { reviewFailure }),
      // 人工作答只决定最终结果。转人工前的模型理由归模型，人工备注另列；抢答时没有模型结论。
      // 转人工后自动阶段没有模型理由（故障或超时）就不填系统原因：那份事实在 `reviewFailure`，
      // 不让插件自产句子冒充模型理由或被人工无备注的拒绝覆盖成空串；模型确有实报理由时照常保留。
      rationale: reviewed || verdict.humanAnswered === true || handoff ? review.rationale : (decision.reason ?? review.rationale),
      // 人工备注只在有效人工允许或拒绝确有备注时单列（design §8.4「人工备注」）：包括模型拒绝后与故障后作答；
      // 抢答沿用既有口径（备注随判断理由展示、来源标 human），不重复成两段。
      ...(note && (reviewed || handoff) ? { decisionReason: note } : {}),
      // 规则拒绝的类别（需求 §6.4.5 第 622 行）：H1—H3 是专项规则；旧记录的规则判断类别只回读。
      // H1—H3 的 `rationale` 是规则句而不是模型实报理由，来源标成 `rule`，不留下 `not-provided`
      // 让界面写成「模型未提供」（需求 §6.4.5 第 617 行；design §8.4 来源标注）。
      // 超过获准档位与无法辨认动作同样是规则判断而非 H1—H3 专项规则，理由句由规则给出，
      // 来源标成 `rule`，不落成「模型未提供」。
      ...(decisionSourceOf(decision.kind) === 'rule'
        ? (decision.kind === 'hard' || decision.kind === 'deny-pattern' ? { decisionRuleKind: 'hard', rationaleSource: 'rule' }
          : decision.kind === 'ceiling' || decision.kind === 'unknown-subject' ? { decisionRuleKind: 'guard', rationaleSource: 'rule' } : {})
        : {}),
    };
  };

  /** gate 终态类别闭集（`gate.stats.lastDecision` 的冒号后段）；`error` 已折成 failure。 */
  const GATE_KINDS = Object.freeze([
    'hard', 'deny-pattern', 'ceiling', 'unknown-subject', 'model-allow', 'model-deny',
    'human-allow', 'human-deny', 'timeout', 'failure', 'plugin-stopped', 'cancelled', 'unavailable',
  ]);

  /**
   * 从 gate 终态与端口观察推断判定类别（design §8.4 `decisionSource`）。
   * gate 的 `lastDecision` 带审批 id，能唯一对应时作为主要依据；人工结果、模型拒绝折转交与
   * 规则命中按端口事实修正。
   *
   * 转人工后（design §7.2、§8.4「结果」行）：人工等待到点与通道不可用都不是人工作答，分别按
   * `timeout`／`human-timeout` 与 `failure`／`human-unavailable` 结算，阶段为 `waiting-human`，不沿用
   * 转交前的模型来源或故障码；转交前的模型拒绝或自动阶段故障由结算行的模型字段与 `reviewFailure`
   * 保留，不因人工阶段的结局改写。
   */
  function inferDecision(job, outcome, lastDecision) {
    const binding = job.binding ?? {};
    const verdict = job.reviewVerdict ?? {};
    const human = job.humanResult;
    const match = typeof lastDecision === 'string' ? /^(.+):([a-z-]+)$/u.exec(lastDecision) : null;
    const gateKind = match !== null && match[1] === job.approvalId
      ? (match[2] === 'error' ? 'failure' : match[2])
      : undefined;
    const notice = noticeOf(job, binding);
    let kind;
    if (outcome === 'cancelled') kind = 'cancelled';
    else if (human?.kind === 'human-allow' || human?.kind === 'human-deny') kind = human.kind;
    // 人工等待到点：无论转交原因是模型拒绝还是自动阶段故障，最终按人工等待超时结算。
    else if (human?.kind === 'timeout') kind = 'timeout';
    // 人工通道不可用（端口缺席、抛错或无效结果）：按故障结算，不写成模型拒绝或自动阶段的故障码。
    else if (human?.kind === 'failure') kind = 'failure';
    else if (human?.kind === 'closed') kind = human.reason === 'plugin-stopped' ? 'plugin-stopped' : (GATE_KINDS.includes(gateKind) ? gateKind : 'failure');
    else if (verdict.modelDeny === true) kind = 'model-deny';
    else if (GATE_KINDS.includes(gateKind)) kind = gateKind;
    else if (outcome === 'allowed-once') kind = 'model-allow';
    else if (outcome === 'unavailable') kind = 'unavailable';
    else if (verdict.kind === 'model-deny') kind = 'model-deny';
    else if (verdict.kind === 'timeout' || verdict.kind === 'failure') kind = verdict.kind;
    else if (notice?.kind === 'rule-deny') {
      const rule = notice.rule;
      kind = rule !== null && typeof rule === 'object' ? 'deny-pattern'
        : typeof rule === 'string' && rule.startsWith('H') ? 'hard'
          : rule === 'ceiling' ? 'ceiling' : rule === 'unknown-subject' ? 'unknown-subject' : 'failure';
    } else kind = 'failure';
    const reason = kind === 'human-deny'
      ? (human?.note ?? '')
      : (notice?.reason || verdict.reason || job.gateNotice?.reason || '');
    const stage = notice?.stage ?? human?.stage ?? verdict.stage ?? job.timeline?.stage;
    /** @type {string|undefined} */
    let failureCategory;
    if (kind === 'plugin-stopped') {
      // 插件停止是独立口径；审查端口可能因中止先返回 failure，不能用它覆盖真实停止原因。
      failureCategory = 'plugin-stopped';
    } else if (kind === 'timeout' || kind === 'failure') {
      // 人工到点与通道不可用单独归类，不沿用转交前的模型来源或故障码；其余按审查端口与阶段口径。
      failureCategory = human?.kind === 'timeout'
        ? 'human-timeout'
        : human?.kind === 'failure'
          ? 'human-unavailable'
          : (verdict.failureCategory ?? failureCategoryOf({ kind }, stage ?? 'settled'));
    }
    return { kind, reason, outcome, stage, failureCategory };
  }

  /**
   * 结算后的统一出口：登记记录与审计、发送通知，按模型流退出与调查残留判定执行位是否保留，返回判定类别。
   * 同步完成：记录行一经登记进写链，调用方就把结果交宿主，不等写入（ISS-639，design §7.1）；写入慢或失败
   * 只影响记录的持久化状态（design §8.5），不改变已交宿主的结果。执行位的归还在写入静止后另行进行。
   */
  function settle(job, outcome, lastDecision) {
    const decision = inferDecision(job, outcome, lastDecision);
    job.decision = decision;
    job.timeline?.settle();
    const binding = job.binding ?? {};
    const sessionId = sessionKeyOf(binding) || binding.sessionInfo?.id;
    const route = job.route ?? {};
    const verdict = job.reviewVerdict ?? {};
    const stage = job.timeline?.stage;
    // 通知规格（design §7.7）：人工直接作答与取消不通知；规则命中不套安全拒绝文案。
    // 通知语言固定为请求进入时的 `language.agent`（需求 §6.4.6）：结算是本条申请的最后一次出口，
    // 不能因申请期间改了语言而换语；通知器只在规格不带语言时才回退到实时配置。
    const notice = noticeOf(job, binding);
    const category = failureCategoryOf(decision, stage ?? 'settled');
    const noticeLanguage = agentLanguageOf(job.cfg);
    let spec;
    if (decision.kind === 'cancelled' || HUMAN_KINDS.includes(decision.kind)) spec = undefined;
    else if (decision.kind === 'model-allow') {
      spec = {
        kind: 'allowed',
        conclusion: conclusionOf(verdict),
        binding,
        agent: job.agent,
        language: noticeLanguage,
        decision,
        stage,
        risk: notice?.risk,
        ...(job.routeSuspended === undefined ? {} : { routeSuspended: job.routeSuspended }),
      };
    } else if (decision.kind === 'plugin-stopped') {
      spec = { kind: 'stopped', binding, agent: job.agent, language: noticeLanguage, decision, stage };
    } else {
      // 转交原因是模型拒绝时，人工到点或通道不可用后的结算通知仍说明原模型拒绝及理由（design §7.7
      // 「转人工后的通知」），再由 `humanExpired`／`humanUnavailable` 附人工阶段的结束句；最终决定来源
      // 另按上面的判定写记录，不互相代替。
      const modelDenied = decision.kind === 'model-deny' || verdict.modelDeny === true || verdict.kind === 'model-deny';
      const original = job.reviewFailure;
      const noticeCategory = original?.failureCategory ?? category;
      const kind = modelDenied
        ? 'model-deny'
        : notice?.kind ?? (decision.kind === 'timeout' || decision.kind === 'failure' ? decision.kind : 'rule-deny');
      spec = {
        kind: NOTIFY_KINDS.includes(kind) && kind !== 'allowed' && kind !== 'human-pending' ? kind : 'failure',
        language: noticeLanguage,
        rule: notice?.rule,
        binding,
        agent: job.agent,
        decision: { kind: decision.kind, reason: original ? verdict.reason : decision.reason, rule: notice?.rule },
        stage: original?.failureStage ?? decision.stage ?? stage,
        attempts: attemptsOf(verdict),
        // 通知里的“已用”是预算口径（含装配、不含排队），与记录里分列的模型审查 reviewMs 不同。
        elapsedMs: job.timeline?.elapsedMs,
        failureCategory: noticeCategory ?? verdict.failureCategory,
        failureCode: typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined,
        ...(job.routeSuspended === undefined ? {} : { routeSuspended: job.routeSuspended }),
        // 限流处置要写实际等待窗口与供应商（需求 §6.4.6）：只从结构化字段透传，取不到就不写。
        ...(Number.isFinite(verdict.providerWaitMs) && verdict.providerWaitMs > 0 ? { providerWaitMs: verdict.providerWaitMs } : {}),
        ...(typeof verdict.provider === 'string' ? { provider: verdict.provider } : {}),
        occurredWhileQueued: verdict.occurredWhileQueued === true,
        expiredBeforeQueue: verdict.expiredBeforeQueue === true,
        risk: notice?.risk ?? verdict.risk,
        source: notice?.source,
        // ISS-608：模型拒绝的原因只从结构化字段推导；ISS-606：故障附带本次真实上限与用量。
        ...(modelDenied ? { conclusion: conclusionOf(verdict) } : {}),
        ...(typeof verdict.denyCause === 'string' ? { cause: verdict.denyCause } : {}),
        ...(modelDenied ? {} : { limit: original ? original.limit : limitFactFor(job, category) }),
        // 变化复核缺项与续核位置（需求 §4.3）：只在审查端口给出时随规格交给通知，由通知器按请求语言取词。
        ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
        ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
        // 模型给出的范围与事实（design §5.2、§7.7）：从结论的结构化字段带入通知。
        ...(typeof verdict.missingScope === 'string' && verdict.missingScope.length > 0 ? { missingScope: verdict.missingScope } : {}),
        ...(typeof verdict.scope === 'string' && verdict.scope.length > 0 ? { scope: verdict.scope } : {}),
        ...(category === 'human-timeout' || notice?.humanExpired === true ? { humanExpired: true } : {}),
        ...(category === 'human-unavailable' || notice?.humanUnavailable === true ? { humanUnavailable: true } : {}),
        ...(noticeCategory === 'queue-timeout' || noticeCategory === 'queue-full' ? { queueDepth: safe(() => scheduler.stats().queued) } : {}),
        ...(noticeCategory === 'queue-timeout' ? { noQueue: job.cfg?.concurrency?.queueMax === 0 } : {}),
      };
    }
    // 审计里的路由写实际调用的 provider/model；端口未报告时才写进入时绑定的快照。
    const actualRoute = typeof verdict.provider === 'string' ? `${verdict.provider}/${verdict.model ?? ''}`
      : typeof route.provider === 'string' ? `${route.provider}/${route.model ?? ''}` : verdict.model;
    const writes = [];
    if (store !== undefined && typeof job.approvalId === 'string' && sessionId) {
      // 规则直拒没有审查端口，但仍需一条可回读的 review 行，与 settle 行成对。
      const ruleNotice = ['hard', 'deny-pattern', 'ceiling', 'unknown-subject'].includes(job.gateNotice?.kind);
      const traceRows = [];
      if (job.reviewStarted === true || ruleNotice) {
        const reviewRow = reviewRowOf(job);
        traceRows.push(reviewRow);
        writes.push(track(store.record(reviewRow)));
      }
      const settleRow = settleRowOf(job, decision);
      traceRows.push(settleRow);
      writes.push(track(store.record(settleRow)));
      // 残留流实际退出后按同一 `reviewId+kind` 追加更新行（design §8.4）；更新行排在这些结算行落盘之后。
      job.recordRows = traceRows;
      job.settleWrites = writes.length > 0 ? Promise.all(writes) : undefined;
    }
    audit.record({
      phase: 'decide',
      sid: sessionId,
      id: job.approvalId ?? '-',
      callId: binding.callId,
      tool: binding.toolName,
      stage,
      source: decisionSourceOf(decision.kind),
      outcome,
      category: category ?? '-',
      attempts: attemptsOf(verdict),
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof verdict.toolMs === 'number' && Number.isFinite(verdict.toolMs) ? verdict.toolMs : undefined,
      humanMs: job.timeline?.humanWaitMs,
      route: actualRoute,
      model: verdict.model ?? route.model,
      effort: verdict.effort ?? route.effort,
      inject: spec === undefined ? 'no' : 'yes',
      reason: decision.reason,
    });
    // 审计的提示/原始回复入口：只在采集实际取得文本时入队，出口再按 includePrompt/includeRaw
    // 与单行上限过滤，不因为记录档位而绕过显式开关。
    if (typeof verdict.prompt === 'string' && verdict.prompt.length > 0) {
      audit.record({ phase: 'prompt', sid: sessionId, id: job.approvalId ?? '-', callId: binding.callId, tool: binding.toolName, stage, reason: verdict.prompt });
    }
    const rawText = typeof verdict.output === 'string' && verdict.output.length > 0
      ? verdict.output
      : typeof verdict.reasoning === 'string' && verdict.reasoning.length > 0 ? verdict.reasoning : undefined;
    if (rawText !== undefined) {
      audit.record({ phase: 'raw', sid: sessionId, id: job.approvalId ?? '-', callId: binding.callId, tool: binding.toolName, stage, reason: rawText });
    }
    if (spec !== undefined) {
      job.notifyPromise = track(notifier.notify(spec).then((result) => {
        job.notifyResult = result;
        return result;
      }));
    }
    // 结果已结算不等于工作退出：模型流未确认退出时，全局限流位、会话位与路由位继续占用到流实际退出。
    holdResidualSlot(job);
    // 确认退出、未发起模型调用或调查残留不转存时，结算路径同样只释放停用转存的路由保留位；
    // 审查任务尚未返回（人工先答、取消或停用后的占位）时保留位继续等任务返回，由占位的 settleWork 释放——
    // 结算本身不是任务返回，提前释放会让新实例漏扣仍在途的位（design §7.4）。
    if (job.reviewWorkSettled === true) releaseJobReservation(job);
    // 没有残留占位时，执行位在记录写入静止后归还（有界）：磁盘卡住不无限占位，超时未写完的由停止收尾继续。
    // 这段等待不在交给宿主的路径上；归还前再次核对占位标记，等待期间若出现新的残留占位则交给该登记归还。
    if (job.holdSlot !== true) {
      const releaseIfUnheld = () => {
        if (job.holdSlot !== true) releaseJobSlot(job);
      };
      quiesceWrites(writes).then(releaseIfUnheld, releaseIfUnheld);
    }
    return decision;
  }

  /** 有界等待已登记的记录写入静止：到期不取消写入本身，未写完的行留在未持久化缓冲区由停止收尾继续。 */
  async function quiesceWrites(writes) {
    if (writes.length === 0) return;
    let timer;
    const bounded = new Promise((resolve) => {
      timer = schedule(resolve, RECORD_WAIT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.all(writes), bounded]);
    } finally {
      cancelTimer(timer);
    }
  }

  // ── 宿主入口 ─────────────────────────────────────────────────────────────
  /**
   * `approval/request`：包住 gate 的入口，登记请求，结算后登记记录与通知，并按残留与写入静止归还执行位。
   * gate 返回终态后立即把同一结果交宿主（ISS-639）：结算与交给宿主之间不夹记录写入，这期间原请求取消、
   * 迟到的人工答复或模型结果都不改写已交出的结果，记录行与宿主收到的结果同源。
   */
  async function onApprovalRequest(req, next) {
    const read = readCfg();
    const sessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : '';
    const job = {
      agent: req?.agent,
      callId: typeof req?.callId === 'string' ? req.callId : undefined,
      sessionId,
      cfg: read.ok ? read.cfg : {},
      t0Mono: mono(),
      t0Wall: now(),
      claimed: false,
      timeline: undefined,
    };
    jobs.add(job);
    const list = unclaimedBySession.get(sessionId) ?? [];
    list.push(job);
    unclaimedBySession.set(sessionId, list);
    /** 从会话的未认领列表移除本请求（不接管或 gate 在端口前结算时）。 */
    const unqueueJob = () => {
      const current = unclaimedBySession.get(sessionId);
      if (current === undefined) return;
      const index = current.indexOf(job);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) unclaimedBySession.delete(sessionId);
    };
    // 每次请求进入时重算容量：设置保存后即使没人调用 reconfigure，新请求也按新容量排队并唤醒。
    scheduler.update({ max: job.cfg.concurrency?.max, perSession: job.cfg.concurrency?.perSession, models: job.cfg.concurrency?.models, queueMax: job.cfg.concurrency?.queueMax });
    /** 结算出口自身出错只记审计：gate 已认领的终态照常交宿主，记录侧故障不改变审批结算（需求 §7.2）。 */
    const settleSafely = (outcomeValue, lastDecision) => {
      try {
        settle(job, outcomeValue, lastDecision);
      } catch (error) {
        audit.record({ phase: 'error', sid: sessionId, id: job.approvalId ?? '-', action: 'settle-failed', reason: String(error?.message ?? error) });
        // 结算出口在登记“写入静止后归还”之前同步抛出时，执行位再没有别的归还路径（全局位与会话位会占到停用）：
        // 这里按同一条件补归还。已有残留占位的仍由残留登记在实际退出或窗口耗尽后归还（design §7.4）。
        if (job.holdSlot !== true) releaseJobSlot(job);
      }
    };
    try {
      let outcome;
      try {
        outcome = await gate.onApprovalRequest(req, next);
      } catch (error) {
        // gate 自身承诺不抛；宿主 `next()` 抛出等意外仍不得越过插件入口（design §2.10）。
        const reason = `approval handler threw: ${String(error?.message ?? error)}`;
        audit.record({ phase: 'error', sid: sessionId, action: 'handler-threw', reason });
        if (job.claimed && job.timeline !== undefined) {
          settleSafely('unavailable', undefined);
        }
        return 'unavailable';
      }
      const lastDecision = gate.stats.lastDecision;
      if (job.claimed) {
        settleSafely(outcome, lastDecision);
      } else if (typeof lastDecision === 'string' && !lastDecision.startsWith('passthrough') && lastDecision !== 'cancelled') {
        // gate 在端口前已结算（绑定前故障等）：没有审批 id，只留审计。
        audit.record({ phase: 'decide', sid: sessionId, id: '-', stage: 'intake', source: 'unknown', outcome: String(outcome), reason: `settled before binding: ${lastDecision}` });
      }
      return outcome;
    } finally {
      // 执行位不在这里归还：没有残留占位时由结算出口在记录写入静止后归还，未确认退出的模型流与复核
      // 窗口内的调查残留由残留登记在实际退出或窗口耗尽后归还（design §7.4）。
      try {
        unqueueJob();
        if (job.claimed && typeof job.approvalId === 'string') {
          claimedJobs.delete(job.approvalId);
          human.release(job.approvalId, 'settled');
        }
      } catch {
        // 释放失败不影响已返回的结果。
      }
      // 提前登记的模型流残留此刻才有结算行（或确认本次没有结算行）：兑现等待中的更新行并清除作业上的关联。
      // 取消、停用排空、结算写失败与记录关闭都经这里收尾，等待不会悬挂到作业之外。
      releaseAwaitingTemplate(job);
      jobs.delete(job);
    }
  }

  /**
   * `agent/disposed`：先让 gate 清理旁路缓存与身份登记，再释放该会话的记录内存视图（design §8.5、ISS-593），
   * 并触发一次清扫重查——会话结束也是保护判定与闲后重查的时点，不依赖之后再出现新写入。
   * 监听器不等待长任务：释放同步完成（或登记待释放），清扫只登记而不阻塞事件分发。
   */
  function onAgentDisposed(payload) {
    try {
      gate.onAgentDisposed(payload);
    } finally {
      const sessionId = payload?.agent?.session?.id;
      if (typeof sessionId === 'string' && sessionId.length > 0 && store !== undefined) {
        try {
          store.release(sessionId);
        } catch {
          // 释放失败只影响内存回收，不改变会话结束或审批结果。
        }
        try {
          track(store.sweep());
        } catch {
          // 清扫触发失败只影响磁盘回收，不阻断事件分发。
        }
      }
    }
  }

  return {
    gate,
    scheduler,
    human,
    notifier,
    audit,
    store,
    onApprovalRequest,
    onPreExecute: gate.onPreExecute,
    onToolResult: gate.onToolResult,
    onAgentDisposed,
    onAgentCreated: gate.onAgentCreated,
    /** 委派子会话的同步覆盖（design §2.4、§2.8）：宿主 `subagent/start` 事件，参数 `(info, root)`。 */
    onSubagentStart: gate.onSubagentStart,
    /** 首次装配前的兜底覆盖（design §2.8）：同步写，宿主随后生成审批上下文。 */
    coverAtAssembly: gate.coverAtAssembly,
    /** 根会话预设切换后跟随更新已覆盖的子会话（design §2.4）。 */
    onSessionEventForPresets: gate.onSessionEventForPresets,
    /**
     * 装载枚举（design §2.8 第 1 步）：对所有存活的委派子会话按四类核对覆盖；由入口在就绪回调里调用一次。
     * 不抛错；`agents` 服务缺失时返回空表。
     */
    enumerateSubagents: gate.enumerateSubagents,
    /** 子会话状态句（design §2.4）：`covered` | `uncovered` | `undefined`。 */
    subagentStatusOf: gate.statusOf,
    /** 设置保存后调用：重算容量与记录参数。 */
    reconfigure,
    /** 设置保存只改了磁盘保留参数时调用：按当前配置刷新保留维度并安排一次延迟清扫，不立即清扫。 */
    onRetentionChanged,
    /** 设置保存只改了并发容量三维时调用：按当前配置重算容量并唤醒队列，收紧不抢占在途审查。 */
    onConcurrencyChanged,
    /** 卡片状态（design §7.2）。 */
    pendingState: (sessionId) => human.pendingState(sessionId),
    /**
     * 卡片完整动作文本（design §10.1、§10.4）：审批不存在、参数无可展示文本或结算已超过
     * 30 秒宽限期时返回 `not-found`；只服务同一会话。
     * @returns {{status: 'ok'|'not-found', approvalId: string, command: string|null, commandDigest: string|null, commandBytes: number|null, reason?: string}}
     */
    pendingCommand: ({ sessionId, approvalId } = {}) => human.pendingCommand(sessionId, approvalId),
    /** 侧栏待决标记。 */
    pendingSessions: (sessionIds) => human.pendingSessions(sessionIds),
    /**
     * 人工应答：接收时刻在进入时用单调时钟记录。
     * @returns {{status: 'answered'|'no-pending'|'not-answerable', late?: boolean}}
     */
    answerPending: ({ sessionId, approvalId, outcome, note }) => {
      const receivedAtMono = mono();
      const result = human.answer({ sessionId, approvalId, outcome, note, receivedAtMono });
      audit.record({ phase: 'handoff', sid: sessionId, id: approvalId, action: `answer:${outcome}:${result.status}${result.late === true ? ':late' : ''}` });
      return result;
    },
    /**
     * 记录列表与详情（design §8.6）；`maxRecords`／`maxBytes` 每次读取按当前配置生效（design §9.2）。
     * 结果带读取完整度三态 `readState`（ISS-562）：存储未接入时什么都读不到，按 `unreadable` 报告，
     * 不与「确认未记录」混淆；存储自身的三态判据见 trace-store。
     */
    traceRecords: (sessionId) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', records: [], hasUnpersisted: false, reason: 'store-unavailable' };
      refreshReadPlan();
      return store.list(sessionId);
    },
    traceRecord: (sessionId, approvalId) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', record: null, reason: 'store-unavailable' };
      refreshReadPlan();
      return store.detail(sessionId, approvalId);
    },
    /** 安装状态读取（design §9.5、§11.5）；未注入端口时如实报告不可用。0.3.0 线没有迁移接受状态。 */
    installStateOf: () => (installState === undefined
      ? { status: 'unknown', reason: 'install-state-unavailable' }
      : installState.view()),
    /**
     * 停用时同步转存在途审查的路由／全局／会话位（design §7.4）。插件顶层 disposer 在 `await lifecycle.stop(...)`
     * 之前调用一次——停用钩子与在途等待会让旧实例停在那里，而宿主已允许重新启用新实例，新实例第一次准入核对
     * 必须已经扣掉这些位；`stop()` 再调用一次作兜底。幂等：按 `reservationId` 查重，不重复转存、计数或释放。
     * 只转存已发起过模型调用（`callSeq ≥ 1`）的审查；没有的不转存、停用后也不再发起模型调用。
     * @returns {number} 转存后登记表里仍在等旧任务返回的保留位总数（全部实例）。
     */
    reserveInFlightRouteSlotsSync() {
      reserveInFlightRouteSlotsSync();
      return registryGlobalReserved(streamRegistry);
    },
    /**
     * 停止收尾：在期限内排空登记工作、等待记录落定并清扫；返回未持久化数量与仍无结局的残留模型流报告。可重复调用。
     * 每段等待都有界（ISS-621）：记录写入、通知或清扫停顿时到期返回，`drained=false` 并以 `pendingExtras` 如实报告
     * 仍在途的登记工作；`unpersisted`／`sessions` 是可能丢失的未持久化记录行数与涉及的会话数。审计出口同样有界：
     * `auditFlushed=false` 表示有审计行尚未写出（随进程退出可能丢失）；`auditQueued` 只计尚未开始写出的排队行，
     * 正在出口处理中的那一行不计入。普通停止在期限内自然排空，不因限期丢弃已成功的写入。
     */
    async stop() {
      // design §7.4：转存必须在停用处理开始、第一个 await 之前同步完成（顶层 disposer 已调用过时此处幂等）。
      reserveInFlightRouteSlotsSync();
      human.stopAll('plugin-stopped');
      scheduler.drain('cancelled');
      const first = await drainExtrasWithin(STOP_DRAIN_MS);
      // 未确认退出的模型流：有界等待实际退出；仍无结局的留在登记表，报告只读快照。
      const investigationReport = await flushResidualStreams();
      // 残留流实际退出后补记的更新行同样是登记工作：按同一上限等待。
      const second = await drainExtrasWithin(STOP_DRAIN_MS);
      // 停止收尾完成后注销本实例的登记表 worker：此后迟到登记/退出只进入共享登记表队列，
      // 由新实例接管并补记，旧实例不再独立写出残留更新行或审计。
      detachStreamRegistry();
      // `records` 是普通记录的有界暂存读数（design §8.5 第 5 条）：存储未接入时也按进程登记表交出，不报零。
      const flushed = store === undefined ? { ok: true, unpersisted: 0, sessions: 0, records: traceStoreModule.recordBufferSnapshot() } : await store.flush();
      const auditFlushed = await settlesWithin(audit.flush(), AUDIT_FLUSH_WAIT_MS);
      const auditStats = audit.stats();
      const concurrency = registryConcurrencySnapshot(streamRegistry);
      const streamReport = streamRegistry.records.map((entry) => ({
        ...streamRecordSummaryFromEntry(entry),
        stopUnconfirmed: true,
      }));
      const residualsReport = [...investigationReport, ...streamReport];
      const investigationResiduals = residualsReport.filter((entry) => entry.kind === 'investigation');
      const delivery = registryDeliverySnapshot(streamRegistry);
      return {
        ...flushed,
        drained: first.drained && second.drained && auditFlushed,
        pendingExtras: extras.size,
        auditQueued: auditStats.queued,
        // ISS-631：已开始写出、尚在出口处理中的那一行不在 queued 里；单独报告，停用告警才能说明
        // “最后一条在途审计”可能随进程退出丢失。
        auditWriting: auditStats.writing,
        auditFlushed,
        scheduler: scheduler.stats(),
        human: human.stats(),
        // 模型流残留与调查残留都从进程级登记表/本地登记如实交出，读后不清除、不写成已清理。
        residuals: residualsReport,
        unconfirmedStreams: concurrency.unconfirmedStreams,
        unconfirmedStreamsOverflowed: concurrency.unconfirmedStreamsOverflowed,
        routeSuspended: concurrency.routeSuspended,
        streamSuspendThreshold: concurrency.streamSuspendThreshold,
        reservedSlots: concurrency.reservedSlots,
        pendingReviews: concurrency.pendingReviews,
        // 三层扣除的读数（design §7.4）：全局保留位总数、各会话保留位数与各路由的 CapMax_R。
        globalReserved: concurrency.globalReserved,
        sessionReserved: concurrency.sessionReserved,
        capMax: concurrency.capMax,
        residualEvents: delivery.residualEvents,
        deliveryFailures: delivery.failures,
        deliveryFailuresOverflowed: delivery.failuresOverflowed,
        failureOverflowed: delivery.failuresOverflowed,
        fileWriters: delivery.fileWriters,
        unconfirmedStreamsNote: STREAM_RESIDUAL_CONCURRENCY_NOTE,
        // ISS-629：未确认退出的调查子进程单独列出，停用日志据此写 pid 与审批标识；
        // 每项带三态 status、追踪到期标记 tracking、复核次数 checks 与位是否已归还 slotReleased。
        investigationResiduals,
        // 停止时仍在未知残留计数里的项数（design §7.4）：计数有上限，停止后清零。
        unknownResiduals: 0,
      };
    },
    idle,
    /**
     * 残留登记（诊断与测试）：本地占位/调查残留 + 登记表保留位（按待决审查列出）+ 有界保留的模型流残留摘要。
     * 占位只列本实例仍在等任务返回的（已转存为保留位的由保留位条目代表，不重复列）。
     */
    residualStreams: () => [
      ...[...residualStreams]
        .filter((record) => record.kind === 'investigation'
          || (record.reason === 'review-stream-pending' && record.reservationTransferred !== true && record.job?.reservationTransferred !== true))
        .map(residualEntryOf),
      ...registryReservations(streamRegistry).map((reservation) => ({
        kind: 'stream',
        reason: 'review-stream-pending',
        ...reservation,
        status: 'reserved',
        approvalId: reservation.approvalId,
        sessionId: reservation.sessionId,
        slotReleased: false,
        holdsSlot: true,
      })),
      ...streamRegistry.records.map(streamRecordSummaryFromEntry),
    ],
    /** 模型流健康状态（design §10.2 getState.concurrency 的进程级读数；供入口/P2/P3 转发）。 */
    streamConcurrency: () => ({ ...registryConcurrencySnapshot(streamRegistry) }),
    /** 进程级保留位与待交付事件快照（给入口/P2/P3 的 getState 与停用报告使用）。 */
    reservedSlots: () => registryReservedRouteCounts(streamRegistry),
    pendingReviews: () => registryReservations(streamRegistry),
    deliveryState: () => registryDeliverySnapshot(streamRegistry),
    /** 调查子进程残留（诊断与测试）：三态、tracking、checks、slotReleased 同停用报告。 */
    investigationResiduals: () => [...residualStreams].filter((record) => record.kind === 'investigation').map(residualEntryOf),
    /**
     * 未知残留计数（design §7.4）：交给调查工具集，`limitReached()` 为真时新的 `process_list` 在启动子进程前
     * 返回 `PROCESS_RESIDUAL_LIMIT`；`size`／`max` 供诊断。
     */
    residuals: {
      limitReached: () => unknownResiduals.size >= UNCONFIRMED_RESIDUAL_MAX,
      size: () => unknownResiduals.size,
      max: UNCONFIRMED_RESIDUAL_MAX,
    },
    /** 诊断快照。 */
    stats: () => {
      const conc = registryConcurrencySnapshot(streamRegistry);
      return {
        gate: gate.stats,
        scheduler: scheduler.stats(),
        human: human.stats(),
        audit: audit.stats(),
        store: store?.stats() ?? null,
        jobs: jobs.size,
        pendingExtras: extras.size,
        residualStreams: [...residualStreams].filter((record) => record.kind === 'investigation' || record.reason === 'review-stream-pending').length + streamRegistry.records.length,
        investigationResiduals: [...residualStreams].filter((record) => record.kind === 'investigation').length,
        // 未知残留计数（design §7.4）：复核窗口耗尽后仍未确认退出的调查项数，上限 UNCONFIRMED_RESIDUAL_MAX。
        unknownResiduals: unknownResiduals.size,
        // 模型流残留（design §7.4）：全部从进程级登记表读取，不随实例重建归零。
        unconfirmedStreams: conc.unconfirmedStreams,
        unconfirmedStreamsOverflowed: conc.unconfirmedStreamsOverflowed,
        routeSuspended: conc.routeSuspended,
        streamSuspendThreshold: conc.streamSuspendThreshold,
        concurrency: conc,
      };
    },
  };
}

export default createRuntime;
