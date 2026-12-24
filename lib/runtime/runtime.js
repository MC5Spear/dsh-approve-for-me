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
 * 审批有终态即交宿主，记录行、审计与通知在结算出口登记后由各出口自行完成，不等写入。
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
 * 只作用于后续请求。解析本身在入队前受审查预算的原截止与原请求取消约束：挂起或取消时请求在入队前结算，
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
import { unlinkSync as fsUnlinkSync } from 'node:fs';
import { appendFile as fsAppendFile, mkdir as fsMkdir, open as fsOpen, readFile as fsReadFile, readdir as fsReaddir, stat as fsStat, unlink as fsUnlink, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createGate } from '../gate.js';
import { FINISH_REASONS } from '../core/constants.js';
import { createScheduler, routeKeyOf } from './scheduler.js';
import { registryScope } from './registry-scope.js';
import { createHumanChannel, actionTextOf, actionSummaryOf } from './human-channel.js';
import { createNotifier, NOTIFY_KINDS } from './notify.js';
import { createAuditSink, formatAuditLine, AUDIT_VERSION } from './audit.js';
import { createTraceStore } from './trace-store.js';
import * as traceStoreModule from './trace-store.js';
import { createTimeline, decisionSourceOf, failureCategoryOf, limitFactOf, FAILURE_CATEGORIES } from './stages.js';
import { decisionText, denialKindOf } from '../core/decision-texts.js';
import { createUiLanguage, promptLanguageOf, resolveUiLanguage } from '../core/ui-language.js';
import { monotonicNowMs } from '../monotonic-clock.js';
import { humanFallbackAllowed } from '../core/session-kind.js';
import { defaultStopBudgets, UNCONFIRMED_RESIDUAL_MAX, UNCONFIRMED_STREAM_MAX, STREAM_SUSPEND_THRESHOLD } from '../core/local-exec.js';
import { STREAM_EXIT_WAIT_MS } from '../core/reviewer.js';
import { normalizeModelChoice, parentModelOf } from '../core/review-model.js';

/**
 * 结算后等待记录写入静止的上限：只决定没有残留占位时执行位何时归还，不在交给宿主应答的路径上；
 * 磁盘卡住到期即归还，未写完的行留在未持久化缓冲区由停止收尾继续。
 */


/**
 * 停止收尾等待登记工作（记录写入、通知、清扫）的上限：普通停止在期限内排空；I/O 停顿时到期返回，
 * 如实报告仍在途的数量，不无限等待卡住停用或重载。
 */
const STOP_DRAIN_MS = 2000;

/** 停止收尾等待审计出口落定的上限；到期时未写出的行随报告交出（可能丢失）。 */
const AUDIT_FLUSH_WAIT_MS = 1000;

// 只有仍在等待退出的模型调用适用这个时限，调查和宿主读取另等退出证据。
export const REVIEW_STREAM_PENDING_HOLD_MS = STREAM_EXIT_WAIT_MS;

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
   * `taskReserved`、逐笔 `pendingReviews`）与交付读数（含带 `sessionId` 的未终态 `residualEvents`）合并成一份。
   * 活跃实例更换期间没有实例可问时，读数仍来自进程级登记表。
   */
  registry.snapshot = () => ({ ...registryConcurrencySnapshot(registry), ...registryDeliverySnapshot(registry) });
  return registry;
};

const v7RegistryOf = () => {
  const scope = registryScope();
  let registry = scope[STREAM_REGISTRY_KEY];
  if (registry === undefined || registry === null || registry.version !== 3) {
    registry = createV7StreamRegistry(registry);
    scope[STREAM_REGISTRY_KEY] = registry;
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
  delete registryScope()[STREAM_REGISTRY_KEY];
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
  unlinkSync: fsUnlinkSync,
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
      if (typeof outcome.bytesWritten === 'number') error.bytesWritten = outcome.bytesWritten;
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
  holdReasons: [...reservation.holdReasons],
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
 * 占用路由、全局与会话三层。同一 `reservationId` 重复转存（顶层 disposer 同步段先转、`runtime.stop()` 稍后补写）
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
    holdReasons: input.holdReasons,
    callKey: typeof input.callKey === 'string' && input.callKey.length > 0 ? input.callKey : null,
    callSeq: Number.isSafeInteger(input.callSeq) ? input.callSeq : 0,
    reviewId: input.reviewId,
    attempt: input.attempt,
    approvalId: input.approvalId,
    sessionId: input.sessionId,
    rootSessionId: input.rootSessionId,
    taskKey: typeof input.taskKey === 'string' && input.taskKey.length > 0 ? input.taskKey : undefined,
    recordKey: input.recordKey ?? input.sessionId,
    callId: input.callId,
    tool: input.tool,
    stage: input.stage,
    route,
    admittedCap: input.admittedCap,
    residualId: input.residualId ?? null,
    status: 'reserved',
    pendingSince: Number.isFinite(input.pendingSince) ? input.pendingSince : undefined,
  };
  const routeKey = reservationRouteKey(reservation);
  let byReservation = registry.reservedSlots.get(routeKey);
  if (byReservation === undefined) {
    byReservation = new Map();
    registry.reservedSlots.set(routeKey, byReservation);
  }
  byReservation.set(reservation.reservationId, reservation);
  registry.reservedAll.set(reservation.reservationId, reservation);
  return reservation;
};

/** 取得路由位时分配保留位 id：与残留 id、事件 id 同一进程级来源，由作业持有到返回。 */
const allocateReservationId = (registry) => nextRegistrySeq(registry, 'rsv');

/**
 * 释放保留位：只按作业持有的 `reservationId`，不按返回时的当前 `callKey` 反查。旧任务确认退出、未发起模型调用
 * 或转为残留的同一同步步骤里调用；释放后唤醒各实例的等待队列（三层扣除的读数随之变化）。
 */
const releaseReservedSlot = (registry, reservationId, related = undefined) => {
  if (reservationId === undefined) return false;
  const reservation = registry.reservedAll.get(reservationId);
  if (reservation === undefined) return false;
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

// 一个宿主共用一个复核唤醒器。到期项发起复核后移出队列，取得结果才重新排期。
const scheduleRecheck = (registry, schedule, now, delay, run) => {
  const queue = registry.rechecks ??= [];
  queue.push({ due: now() + delay, run });
  queue.sort((a, b) => a.due - b.due);
  if (registry.recheckTimer && registry.recheckDue <= queue[0].due) return;
  registry.cancelRecheck?.();
  const wake = () => {
    registry.recheckTimer = undefined;
    registry.cancelRecheck = undefined;
    while (queue.length && queue[0].due <= now()) queue.shift().run();
    if (queue.length) arm();
  };
  const arm = () => {
    registry.recheckDue = queue[0].due;
    const timer = registry.recheckTimer = schedule(wake, Math.max(0, queue[0].due - now()));
    timer.unref?.();
    registry.cancelRecheck = () => clearTimeout(timer);
  };
  arm();
};

const registryGlobalReserved = (registry) => registry.reservedAll.size;

/** 生效并发配置 → 调度器 limits（design §4.4）：`max: ''`＝不限（`null`）；缺省字段不覆盖当前值。 */
export const concurrencyLimitsOf = (concurrency = {}) => ({
  ...(concurrency.max === '' || concurrency.max === null ? { max: null } : (Number.isSafeInteger(concurrency.max) && concurrency.max >= 1 ? { max: concurrency.max } : {})),
  ...(Number.isSafeInteger(concurrency.perTask) && concurrency.perTask >= 1 ? { perTask: concurrency.perTask } : {}),
  ...(Array.isArray(concurrency.models) ? { models: concurrency.models } : {}),
});

/** 登记表条目归属的任务键（design §4.1/§4.2）：任务键在登记时写入；旧实例热重载残留没有该字段时按根会话回退。 */
const entryTaskKeyOf = (entry) => (typeof entry?.taskKey === 'string' && entry.taskKey.length > 0
  ? entry.taskKey
  : (typeof entry?.rootSessionId === 'string' && entry.rootSessionId.length > 0 ? entry.rootSessionId : entry?.sessionId));

/** 某任务树仍在等旧任务返回的保留位数（任务层扣除）；旧条目按 `rootSessionId ?? sessionId` 匹配。 */
const registryTaskReserved = (registry, taskKey) => {
  if (typeof taskKey !== 'string' || taskKey.length === 0) return 0;
  let count = 0;
  for (const reservation of registry.reservedAll.values()) if (entryTaskKeyOf(reservation) === taskKey) count += 1;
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
  const slotReleased = entry.slotReleasedInitial === true;
  return {
    ...registryAuditBase(entry),
    action: 'stream-exit-unconfirmed',
    eventKind: 'stream-exit-unconfirmed',
    exitPath: entry.exitPath,
    waitedMs: entry.waitedMs,
    ...(slotReleased ? { slotReleased: true } : { slotReleased: false }),
    reason: `模型流未确认退出（wait ${entry.waitedMs}ms；exitPath ${entry.exitPath}）；${slotReleased ? '执行位归还' : '执行位仍被其他工作占用'}（slotReleased: ${slotReleased}${route === undefined ? '' : `，本路由未确认在途数 ${count ?? 1}`}），不写成已清理。${STREAM_RESIDUAL_CONCURRENCY_NOTE}原因 unconfirmed-outstanding；恢复条件 unconfirmed-exit-or-host-restart：${STREAM_RESIDUAL_RECOVERY}`,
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
  const slotReleased = late.slotReleased !== false;
  return {
    ...registryAuditBase(entry),
    action: 'stream-exited-late',
    eventKind: 'stream-exited-late',
    exitPath: entry.exitPath,
    waitedMs: late.waitedMs,
    lateChunksDropped: late.lateChunksDropped === 1 ? 1 : 0,
    ...(slotReleased ? {} : { slotReleased: false }),
    reason: `模型流在未确认后实际退出（总等待 ${late.waitedMs}ms${error === undefined ? '' : `，退出路径报错：${error}`}${late.lateChunksDropped === 1 ? '；迟到数据块已丢弃（至多一块）' : ''}）；slotReleased: ${slotReleased}${overflowed === true ? '；该条完整记录已溢出，仍写退出更新行' : ''}。${STREAM_RESIDUAL_CONCURRENCY_NOTE}`,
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
          const stopped = result !== null && typeof result === 'object' && result.stopped === true;
          const bump = result !== null && typeof result === 'object' && Number.isSafeInteger(result.attempts) && result.attempts >= 0 ? result.attempts : 1;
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
            } else if (stopped === true || item.auditAttempts >= MAX_OUTLET_ATTEMPTS) {
              // 停止原因（如审计轮转未完成）与可重试的追加失败分开：停止时未执行追加，不按次数推断，
              // 也不重新派发；attempts 如实保留实际发生的次数。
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
 * @param {object} [templateChannel] - 结算行尚未写出的提前登记所属作业：交付项不引用作业，只把等待回调登记到
 *   作业侧（`templateAwaiters`），由 `releaseAwaitingTemplate` 兑现；作业已兑现时直接按其结算写入订阅。
 */
const enqueueRegistryDelivery = (registry, input, templateChannel) => {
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
  if (input.awaitTemplate === true && templateChannel !== undefined) {
    // 结算行尚未写出：此刻没有可等的写入承诺，等待回调登记到作业侧，结算出口写出结算行后兑现
    // （见 releaseAwaitingTemplate）。作业已兑现才到的迟到更新行只取模板与结算写入，不留作业引用。
    if (templateChannel.templateReleased === true) {
      subscribeSettleWrites(templateChannel.settleWrites, templateChannel.settleTemplate);
    } else {
      item.afterWritePending = true;
      (templateChannel.templateAwaiters ??= new Set()).add(settled);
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
  slotReleased: entry.slotState === undefined ? true : entry.slotState.released === true,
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
  const slotState = entry.slotState;
  const slotReleased = slotState === undefined ? true : slotState.released === true;
  const late = {
    status,
    waitedMs: Number.isFinite(lateInput.waitedMs) ? Math.max(0, Math.round(lateInput.waitedMs)) : entry.waitedMs,
    lateChunksDropped: lateInput.lateChunksDropped === 1 ? 1 : 0,
    slotReleased,
    ...(error === undefined ? {} : { error }),
  };
  entry.status = 'exited-late';
  entry.waitResult = status;
  entry.lateChunksDropped = late.lateChunksDropped;
  entry.lateWaitedMs = late.waitedMs;
  entry.slotReleasedAtExit = slotReleased;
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
    slotReleased,
    ...(error === undefined ? {} : { error }),
  });
  const templateChannel = entry.awaitTemplate === true ? entry.templateChannel : undefined;
  enqueueRegistryDelivery(registry, {
    type: 'stream-exited-late',
    residueId: entry.id,
    auditFields: lateExitAudit(entry, late, entry.overflowed === true),
    rowEntry,
    awaitTemplate: entry.awaitTemplate,
    ...(afterWrite === undefined ? {} : { afterWrite }),
  }, templateChannel);
  // 条目离开登记表：解除它与作业的临时关联（等待回调已登记到作业侧，兑现时直接取模板）。
  if (templateChannel !== undefined) templateChannel.templateAwaitingEntries?.delete(entry);
  entry.templateChannel = undefined;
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
    templateChannel: input.awaitTemplate === true ? input.templateChannel : undefined,
    afterWrite: typeof input.afterWrite?.then === 'function' ? input.afterWrite : undefined,
    // 共享的“该作业执行位是否已归还”小对象：迟到退出时按当时状态填写 slotReleased，不持有作业上下文。
    slotState: input.slotState,
    slotReleasedInitial: input.slotReleased === true,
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
  if (entry.templateChannel !== undefined) (entry.templateChannel.templateAwaitingEntries ??= new Set()).add(entry);
  const initialRowEntry = residualRowEntryOf(input.rowTemplate, entry.id, {
    status: 'unconfirmed',
    waitedMs,
    exitPath: entry.exitPath,
    slotReleased: entry.slotReleasedInitial === true,
  });
  enqueueRegistryDelivery(registry, {
    type: 'stream-exit-unconfirmed',
    residueId: entry.id,
    auditFields: initialUnconfirmedAudit(entry, countAfter),
    rowEntry: initialRowEntry,
    awaitTemplate: entry.awaitTemplate,
    ...(entry.afterWrite === undefined ? {} : { afterWrite: entry.afterWrite }),
  }, entry.templateChannel);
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
      reasonCounts: Object.fromEntries(['model-wait', 'investigation', 'host-read', 'other-work'].map((reason) =>
        [reason, reservations.filter((entry) => entry.holdReasons.includes(reason)).length])),
      ...(caps.length === 0 ? {} : { admittedCap: Math.max(...caps) }),
      reservations,
    });
  }
  return out;
};

/** 各任务树仍在等旧任务返回的保留位数（任务层扣除与清扫保护的按任务读数）。 */
const registryTaskReservedCounts = (registry) => {
  const counts = {};
  for (const reservation of registry.reservedAll.values()) {
    const key = entryTaskKeyOf(reservation);
    if (typeof key !== 'string' || key.length === 0) continue;
    counts[key] = (counts[key] ?? 0) + 1;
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
    // 三层扣除里的全局层：停用转存的保留位总数；任务层按任务键各自扣除（`taskReserved`）。
    globalReserved: registryGlobalReserved(registry),
    taskReserved: registryTaskReservedCounts(registry),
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
 * 参数摘要：命令类取命令文本；非命令类取操作目标路径或简短说明，再附键名；不复制正文/代码/文件内容。
 *
 * 这里不裁剪命令文本或目标路径：记录出口先按出口规则处理敏感内容，再按显示长度裁剪。
 * 若在这里先截断，跨越截断点的敏感值只剩前半段，出口规则就匹配不到，默认摘要与磁盘记录
 * 都会留下原文片段。
 * @param {unknown} args - 工具参数。
 * @returns {string|undefined}
 */
export function argsSummaryOf(args) {
  if (args === null || typeof args !== 'object') return typeof args === 'string' ? args : undefined;
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '';
  const keys = Object.keys(args).slice(0, 16).join(',');
  if (command) return `${command} [${keys}]`;
  const firstString = (names) => {
    for (const name of names) {
      if (typeof args[name] === 'string' && args[name].length > 0) return { name, value: args[name] };
    }
    return undefined;
  };
  // 文件/目录类工具的目标路径是批准对象本身；说明字段（如 run_code 的 description）是可读的用途摘要。
  const target = firstString(['file_path', 'filePath', 'path', 'target', 'file', 'directory', 'dir']);
  if (target !== undefined) return `${target.name}=${target.value} [${keys}]`;
  const description = firstString(['description', 'title']);
  if (description !== undefined) return `${description.name}=${description.value} [${keys}]`;
  return `[${keys}]`;
}

/** 来源标注：未提供就是未提供，不从结果倒推。 */
const sourceText = (value) => (typeof value === 'string' && value.length > 0 ? value : 'not-provided');

/** 审查尝试次数：W5 返回逐次明细数组，旧端口返回数字；两者都如实换算为次数。 */
const attemptsOf = (verdict) => (Array.isArray(verdict?.attempts)
  ? verdict.attempts.length
  : Number.isSafeInteger(verdict?.attempts) ? verdict.attempts : undefined);

/**
 * 装配环节预算耗尽的审查结论（需求 §4.2）。`whileQueued` 为真说明预算实际是在排队期间耗尽的，按装配环节超时
 * 结算并说明发生在排队；入队前已耗尽、或未排队就取得执行位时只说装配前已耗尽，不提排队。
 * @param {'zh' | 'en'} language - 请求进入时解析的界面语言；原因文案与结论外框同语。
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
  // 拒绝来源索引（design §7）：结算行写完登记进内存索引，按 (sessionId, callId) 供审查装配查询；
  // 回读记录时也同步填充，覆盖重启后或采集关闭时的摘要字段。
  const refusalIndex = deps.refusalIndex;
  const indexRefusalRows = (value) => {
    const rows = Array.isArray(value) ? value : (Array.isArray(value?.records) ? value.records : []);
    if (typeof refusalIndex?.record === 'function') for (const row of rows) refusalIndex.record(row);
    return value;
  };
  const gateFactory = deps.createGate ?? createGate;
  const schedule = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  const readCfg = () => safe(() => config?.read(), undefined) ?? { ok: false };
  /** 界面语言解析器（需求 §5.4、design §10.3）：入口注入共享解析器；独立构造运行时用本地回退。 */
  const uiLanguageResolver = deps.uiLanguage !== null && deps.uiLanguage !== undefined && typeof deps.uiLanguage.resolve === 'function'
    ? deps.uiLanguage
    : createUiLanguage({ getConfig: () => { const read = readCfg(); return read.ok ? read.cfg : {}; } });
  /** 本次请求解析后的界面/用户可见文案语言。 */
  const uiLanguageOf = (cfg) => resolveUiLanguage(cfg, uiLanguageResolver);

  /** 配置层原样读取器（design §9.2）：与 `config.read()` 并排在请求进入时读一次；未注入时按读不到处理。 */
  const readConfigLayers = () => {
    if (typeof deps.readConfigLayers !== 'function') return { ok: false };
    const layers = safe(() => deps.readConfigLayers(), undefined);
    return layers !== null && typeof layers === 'object' && layers.ok === true ? layers : { ok: false };
  };

  // ── 出口：审计、记录、通知 ────────────────────────────────────────────────
  const streamRegistry = v7RegistryOf();
  // 保留位计时与登记表时钟用本实例的（测试注入可控时钟）；实例更换后以最近一个实例为准。
  const localHolds = new Map();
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
      return { inject: cfg.ui?.inject, language: uiLanguageOf(cfg), redactPatterns: cfg.context?.redactPatterns };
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
      task: (taskKey) => registryTaskReserved(streamRegistry, taskKey),
    },
    // 429 退避后重取全局/路由位时，路由若已熔断则按 `route-suspended` 结束（design §4.3）。
    routeSuspended: (routeKey) => streamRegistry.routes.get(routeKey)?.suspended === true,
  });
  const human = createHumanChannel({ now: mono, wallNow: now, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout });

  /** 按生效配置重算容量、记录采集档与磁盘保留参数（设置保存后调用；每次请求进入时也会重算容量）。 */
  function reconfigure() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update(concurrencyLimitsOf(concurrency));
    store?.reconfigure({
      capture: cfg.ui?.trace?.capture,
      diskKeepSessions: cfg.ui?.trace?.diskKeepSessions,
      diskMaxBytes: cfg.ui?.trace?.diskMaxBytes,
      redact: redactText,
    });
  }

  /**
   * 清扫开始前按当前配置刷新磁盘保留参数（design §9.2：`diskKeepSessions`／`diskMaxBytes` 清扫时生效）。
   * 设置页保存不经过 `reconfigure()`：没有这一步，存储会一直按启动时的保留值清扫——用户把维度改回 `0`
   * 停止清扫后，下一次清扫仍按旧值删除记录。只刷新参数、不安排清扫，由调用它的那轮清扫接着判断。
   */
  function refreshRetention() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.setRetention({ diskKeepSessions: cfg.ui?.trace?.diskKeepSessions, diskMaxBytes: cfg.ui?.trace?.diskMaxBytes });
  }

  /**
   * 设置保存只改了磁盘保留参数时调用（宿主对 volatile 字段原地更新、不重启插件，经 `loader/volatile-update` 通知，由入口接线）：
   * 按当前配置刷新两个保留维度并安排一次延迟清扫（design §8.5「设置保存后重新检查」）。启动时 0/0 不安排清扫，用户之后
   * 打开保留，没有这一步就要等下一次写入、会话结束或停止才收敛。删除仍由延迟清扫按保护规则执行：这里不立即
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
   * 唤醒队列」）。只更新这三项容量：不重配记录参数、不安排清扫，也不改动队列容量与在途审查的计时——
   * 调度器的 `update()` 只启动此刻能启动的等待者，收紧容量不抢占、不中断在途审查。
   */
  function onConcurrencyChanged() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update(concurrencyLimitsOf(concurrency));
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
   * 在 `ms` 内排空登记工作：等待期间新登记的工作也一并等待；到期返回 `drained=false` 与仍在途的数量，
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
   * 任务键（design §4.1）：根会话 id；委派子代理归根，普通分叉与主会话自身为根。
   * 根未解析的子代理绑定（正常 gate 在根不可核实时不接管）防御性回退自身会话 id 并标记
   * `root-unresolved`（结算记录的 `contextGaps.notes` 可见），不猜根。
   * @returns {{key: string, unresolved?: string}}
   */
  const taskKeyOf = (binding) => {
    const sessionId = sessionKeyOf(binding);
    if (typeof binding?.rootSessionId === 'string' && binding.rootSessionId.length > 0) return { key: binding.rootSessionId };
    if (binding?.sessionInfo?.kind === 'subagent') {
      return { key: sessionId, unresolved: typeof binding.rootUnresolvedReason === 'string' && binding.rootUnresolvedReason.length > 0 ? binding.rootUnresolvedReason : 'root-unresolved' };
    }
    return { key: sessionId };
  };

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
        const info = taskKeyOf(binding);
        if (claimed.taskKey === undefined) claimed.taskKey = info.key;
        if (binding !== null && typeof binding === 'object') {
          binding.taskKeyNote = info.unresolved === undefined ? undefined : { key: 'taskKey', code: 'root-unresolved', detail: info.unresolved };
        }
        return claimed;
      }
    }
    const sessionId = sessionKeyOf(binding);
    const taskInfo = taskKeyOf(binding);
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
      // 配置层原样只在这里与 `config.read()` 并排读一次（design §9.2）：作业翻出上限来源，失败时不重读。
      const cfgLayers = readConfigLayers();
      job = { agent: undefined, callId, sessionId, cfg: read.ok ? read.cfg : {}, cfgLayers, t0Mono: mono(), t0Wall: now(), claimed: false, timeline: undefined };
      job.uiLanguage = uiLanguageOf(job.cfg);
      jobs.add(job);
    }
    // 人工直接认领的卡片路径：登记项的配置层取自同一份现读配置（请求进入时读取；失败按读不到处理）。
    if (job.cfgLayers === undefined) job.cfgLayers = readConfigLayers();
    job.claimed = true;
    job.approvalId = approvalId;
    job.taskKey = job.taskKey ?? taskInfo.key;
    job.taskKeyUnresolved = job.taskKeyUnresolved ?? taskInfo.unresolved;
    if (approvalId !== undefined) claimedJobs.set(approvalId, job);
    job.binding = binding;
    if (binding !== null && typeof binding === 'object') {
      if (binding.requester === undefined) binding.requester = job.agent;
      if (binding.ceiling === undefined) binding.ceiling = job.cfg?.allowEscalationTo;
      // 根解析失败记入结算记录的 `contextGaps.notes`（design §4.1），reviewer 在建 gaps 时带上。
      binding.taskKeyNote = taskInfo.unresolved === undefined ? undefined : { key: 'taskKey', code: 'root-unresolved', detail: taskInfo.unresolved };
    }
    return job;
  };

  const ensureTimeline = (job) => {
    if (job.timeline === undefined) job.timeline = createTimeline({ now: mono, t0: job.t0Mono });
    return job.timeline;
  };

  // ── 残留模型流与执行位（design §7.4、§8.4、§13.3） ────────────────
  /**
   * 已结算但模型流未确认退出的请求登记。它的全局位、会话位与路由位继续占用：结果产生不等于工作退出，
   * 位只在流实际退出后归还；宿主/插件停止时尽力收尾，仍无结局的随残留报告交出（不写成已清理）。
   * @type {Set<object>}
   */
  const residualStreams = new Set();

  // 只共享调查编号，保留位和退出观察不因实例更换而重置。
  const unknownResiduals = streamRegistry.investigations ??= new Set();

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
      callKey: null,
      callSeq: 0,
      route: route !== undefined && route !== null && typeof route.provider === 'string' && typeof route.model === 'string'
        ? { provider: route.provider, model: route.model }
        : undefined,
      sessionId,
      rootSessionId: typeof binding.rootSessionId === 'string' && binding.rootSessionId.length > 0 ? binding.rootSessionId : undefined,
      taskKey: job.taskKey,
      recordKey: sessionId,
      admittedCap: job.admittedCap,
      reviewId: approvalId,
      approvalId,
      attempt: job.attempt,
    };
    job.hold = hold;
    localHolds.set(hold.reservationId, job);
    streamRegistry.holds.set(hold.reservationId, hold);
    return hold;
  };

  /** 持位结束（执行位归还）：从登记表移除；保留位（若已转存）不受影响，由旧任务返回时按 `reservationId` 释放。 */
  const closeHold = (job) => {
    const hold = job.hold;
    if (hold === undefined) return;
    localHolds.delete(hold.reservationId);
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
    const channel = job.templateChannel;
    if (!channel || channel.templateReleased) return;
    channel.templateReleased = true;
    const template = streamRowTemplateOf(job);
    const writes = job.settleWrites;
    // 迟到的更新行（兑现后才退出、才认领）只取这两项，不引用作业。
    channel.settleTemplate = template;
    channel.settleWrites = writes;
    for (const entry of channel.templateAwaitingEntries ?? []) {
      entry.rowTemplate = template;
      entry.awaitTemplate = false;
      entry.templateChannel = undefined;
      entry.afterWrite = writes;
    }
    channel.templateAwaitingEntries = undefined;
    const awaiters = channel.templateAwaiters;
    channel.templateAwaiters = undefined;
    for (const settled of awaiters ?? []) {
      if (writes === undefined) Promise.resolve().then(() => settled(template));
      else Promise.resolve(writes).then(() => settled(template), () => settled(template));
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
    if (store === undefined) return Promise.resolve();
    if (!job.recordRows) {
      (job.pendingUpdates ??= new Map()).set(record, change);
      return Promise.resolve();
    }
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
    job.reviewVerdict.investigation = next;
    return Promise.all(job.recordRows.map((row) => track(store.record({ ...row, investigation: next, update: true }))));
  };

  // 同一作业只有一份三维名额。停用只改变扣除名额的位置，不改变退出观察或计时起点。
  const releaseJobSlot = (job) => {
    if (job.slotReleasedByResidual) return;
    job.slotReleasedByResidual = true;
    const slotState = (job.slotState ??= { released: false });
    slotState.released = true;
    closeHold(job);
    if (job.reservationTransferred) releaseReservedSlot(streamRegistry, job.reservationId);
    else if (job.slot !== undefined) job.slot.release?.();
    else job.detachedSlot?.release?.();
  };

  const holdReasonsOf = (job) => {
    // 供应商等待重试期间已主动归还包括路由/全局/会话在内的槽位，不因尚未返回的审查协程继续占位。
    if (job.providerWaitDetached === true && job.reviewWorkSettled !== true) return [];
    const reasons = [];
    const modelWaiting = !job.reviewWorkSettled && !job.modelDetached && !job.providerWaitDetached && job.callKey && job.call
      && !job.call.ended && job.modelResidualRegistered !== true;
    if (modelWaiting) reasons.push('model-wait');
    if (job.activeInvestigations || job.pendingInvestigations?.size) reasons.push('investigation');
    if (!job.reviewWorkSettled && !job.modelDetached && !job.providerWaitDetached) {
      if (job.timeline?.stage === 'assembling') reasons.push('host-read');
      else if (reasons.length === 0) reasons.push('other-work');
    }
    return reasons;
  };

  const refreshSlot = (job) => {
    if (job.providerWaitDetached === true && job.reviewWorkSettled !== true) {
      job.holdSlot = false;
      return;
    }
    const reasons = holdReasonsOf(job);
    job.holdSlot = reasons.length > 0;
    if (!job.holdSlot) releaseJobSlot(job);
    else if (job.reservationTransferred) {
      const reserved = streamRegistry.reservedAll.get(job.reservationId);
      if (reserved) {
        reserved.holdReasons = reasons;
        reserved.callKey = reasons.includes('model-wait') ? job.callKey : null;
        reserved.residualId = job.call?.id ?? null;
      }
    }
  };

  /** 先登记模型流并检查路由是否暂停，再由 refreshSlot 核对其余工作。 */
  const holdStreamResidualSlot = (job) => {
    if (job.streamResidualId !== undefined) {
      const existing = streamRegistry.pending.get(job.streamResidualId);
      const stream = job.streamExit;
      if (existing === undefined) return;
      if (stream !== undefined && CONFIRMED_STREAM_EXITS.has(stream.status)) {
        settleRegistryEntry(streamRegistry, existing, {
          status: stream.status,
          waitedMs: stream.waitedMs,
          ...(stream.error === undefined ? {} : { error: stream.error }),
        }, { afterWrite: job.settleWrites });
      } else if (typeof stream?.wait?.then === 'function') {
        attachRegistryWait(streamRegistry, existing, stream.wait);
      }
      return;
    }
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
    const slotState = (job.slotState ??= { released: false });
    // 执行位是否在该登记后仍由其他工作占用：只适用模型等待之外的持位原因。
    const slotReleased = holdReasonsOf(job).filter((reason) => reason !== 'model-wait').length === 0;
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
      templateChannel: early ? (job.templateChannel ??= {}) : undefined,
      afterWrite: early ? undefined : job.settleWrites,
      slotState,
      slotReleased,
    });
    const residualId = result.id;
    if (residualId !== undefined) job.streamResidualId = residualId;
    job.modelResidualRegistered = true;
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

  // 一项调查最多一个待决复核。共享定时器只负责唤醒，不把超时或 PID 不存在当作整项退出。
  const observeInvestigation = (job, item) => {
    if (!item || job.slotReleasedByResidual) return;
    const key = item.wait ?? item;
    const seen = job.seenInvestigations ??= new Set();
    if (seen.has(key)) return;
    seen.add(key);
    const record = {
      kind: 'investigation', approvalId: job.approvalId, sessionId: job.sessionId,
      tool: item.tool ?? 'unknown', reason: item.reason, method: item.method, direct: item.direct,
      descendants: item.descendants, outcome: item.outcome, pids: item.pids,
      waitedMs: msOf(item.waitedMs, 0), status: 'unconfirmed', checks: 0, holdsSlot: true,
    };
    const id = nextRegistrySeq(streamRegistry, 'investigation');
    (job.pendingInvestigations ??= new Set()).add(record);
    residualStreams.add(record);
    unknownResiduals.add(id);
    refreshSlot(job);
    auditInvestigation(job, record, 'investigation-exit-unconfirmed', `调查未确认退出（${record.tool}），保留执行位`);
    let recheck = item.recheck;
    let delay = defaultStopBudgets.residualPollMs;
    const observed = (result) => {
      if (record.released) return;
      record.checks += 1;
      record.waitedMs = msOf(result?.waitedMs, record.waitedMs);
      if (typeof result?.recheck === 'function') recheck = result.recheck;
      const previous = record.status;
      if (result?.status === 'exited-late') {
        record.status = 'exited-late';
        record.released = true;
        record.holdsSlot = false;
        unknownResiduals.delete(id);
        residualStreams.delete(record);
        job.pendingInvestigations.delete(record);
        refreshSlot(job);
        auditInvestigation(job, record, 'investigation-exited-late', `调查已退出（${record.tool}），slotReleased: ${!job.holdSlot}`);
      } else {
        record.status = ['residual', 'still-running'].includes(result?.status) ? 'residual' : 'unconfirmed';
        record.exitPath = record.status === 'residual' ? 'still-running' : 'unconfirmed';
        if (typeof recheck === 'function') {
          scheduleRecheck(streamRegistry, schedule, now, delay, () => {
            Promise.resolve().then(recheck).then(observed, () => observed());
          });
          delay = Math.min(delay * 2, defaultStopBudgets.residualTrackMs);
        }
      }
      if (record.checks === 1 || previous !== record.status) {
        updateInvestigationRows(job, record, { status: record.status, waitedMs: record.waitedMs, slotReleased: !job.holdSlot });
      }
    };
    Promise.resolve(item.wait).then(observed, () => observed());
  };

  const finishReview = (job, verdict) => {
    if (job.observedReview) return;
    job.observedReview = true;
    if (job.pendingReview) {
      cancelTimer(job.pendingReview.timer);
      residualStreams.delete(job.pendingReview);
      job.pendingReview = undefined;
    }
    captureStreamExit(job, verdict);
    for (const item of verdict?.localResidualWaits ?? []) observeInvestigation(job, item);
    // 审查工作已经返回：模型等待之外若只剩调查占用，登记时如实写 slotReleased: false。
    job.reviewWorkSettled = true;
    holdStreamResidualSlot(job);
    refreshSlot(job);
  };

  // 只给确实发起且尚未结束的调用计时。转存后原观察器仍负责登记，避免实例和登记表各计一次。
  const holdReviewStreamPending = (job, reviewWork) => {
    const call = job.call;
    const waiting = job.callKey && call && !call.ended;
    const record = job.pendingReview = {
      kind: waiting ? 'stream' : 'work', reason: waiting ? 'review-stream-pending' : 'other-work',
      approvalId: job.approvalId, sessionId: job.sessionId, route: job.modelRoute, holdsSlot: true,
      reservationTransferred: job.reservationTransferred,
    };
    residualStreams.add(record);
    refreshSlot(job);
    if (waiting) {
      auditInvestigation(job, record, 'review-stream-pending', '中止后仍在等待模型调用退出');
      // 真实端口自行交出等待对象；只有拿不到退出路径的调用才需要这个计时器。
      if (!call.observable) {
        record.timer = schedule(() => {
          if (job.observedReview || job.call !== call || call.ended || job.callKey !== call.key) return;
          job.streamExit = { status: 'unconfirmed', waitedMs: REVIEW_STREAM_PENDING_HOLD_MS };
          holdStreamResidualSlot(job);
          job.holdExpiredResidualId = call.id;
          job.streamResidualId = undefined;
          job.modelDetached = true;
          residualStreams.delete(record);
          refreshSlot(job);
        }, Math.max(0, REVIEW_STREAM_PENDING_HOLD_MS - (now() - job.abortAt)));
        record.timer.unref?.();
      }
    }
    const finish = (late) => {
      finishReview(job, late);
      if (waiting) auditInvestigation(job, record, 'review-stream-finished', `审查已返回，slotReleased: ${!job.holdSlot}`);
    };
    reviewWork.then(finish, () => finish());
  };

  function reserveInFlightRouteSlotsSync() {
    store?.stopSweeping();
    for (const job of [...localHolds.values()]) {
      const hold = job.hold;
      const holdReasons = holdReasonsOf(job);
      if (!holdReasons.length) { releaseJobSlot(job); continue; }
      reserveRouteSlot(streamRegistry, {
        ...hold, holdReasons, callKey: holdReasons.includes('model-wait') ? job.callKey : null,
        residualId: job.call?.id, callId: job.binding?.callId, tool: job.binding?.toolName,
        stage: job.timeline?.stage, pendingSince: job.abortAt ?? now(),
      });
      job.reservationTransferred = true;
      if (job.pendingReview) job.pendingReview.reservationTransferred = true;
      closeHold(job);
      job.slot?.release?.();
      job.controller?.abort(new Error('plugin stopped'));
    }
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
    // 端口自产的排队／超时／装配／故障原因按请求进入时解析的界面语言取两语键，
    // 与 gate 外框、记录理由和通知同语；用户、模型与宿主原话经 `{detail}` 原样带入，不翻译。
    const say = (key, params) => decisionText(job.uiLanguage, key, params);
    const concurrency = cfg.concurrency ?? {};
    const reviewTimeoutMs = Number.isSafeInteger(cfg.reviewer?.timeoutMs) ? cfg.reviewer.timeoutMs : 180000;
    ensureTimeline(job);
    job.timeline.enter('screened');
    const sessionId = sessionKeyOf(binding) || `session-${binding?.sessionInfo?.id ?? 'unknown'}`;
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
    const languageOfJob = job.uiLanguage;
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
    // 审查中卡片始终存在（样式由 `ui.cardStyleDuringReview` 决定），不再读已退役的 `humanCardDuringReview`。
    const canCard = humanFallbackAllowed(binding?.sessionInfo) && humanTimeoutMs > 0;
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
        timeoutFrom: 'handoff',
        stage,
        reviewDeadlineMono: reviewDeadline?.deadlineMono,
        reviewDeadlineAt: reviewDeadline?.deadlineAt,
        model: (() => {
          const r = job.modelRoute ?? job.route;
          return typeof r?.provider === 'string' && typeof r?.model === 'string' ? { provider: r.provider, model: r.model } : null;
        })(),
        effort: typeof job.effort === 'string' && job.effort.length > 0 ? job.effort : null,
        queueAhead: () => (job.queued === true && job.timeline?.stage === 'queued' ? scheduler.queueAheadOf(binding.approvalId, job.taskKey) : null),
      });
      if (opened?.kind !== 'opened') return;
      earlyAnswer = human.awaitAnswer(binding.approvalId);
      if (earlyAnswer !== undefined) {
        job.cardDuringReview = true;
        earlyAnswer.then((value) => { humanAnswer = value; });
      }
    };

    /**
     * 入队前结算：原请求已取消按取消结算，阶段留在 `screened`；否则是审查预算在入队前（路由解析期间）
     * 耗尽，与调度器的入队前到期同一口径：阶段从 `screened` 直接到 `assembling`、不写 `queued`、不提排队。
     * 两者都不申请运行位、不启动模型工作。
     * @param {boolean} cancelled
     * @returns {object} 端口结论
     */
    const entrySettlement = (cancelled) => {
      if (cancelled) return { kind: 'cancelled', reason: say('cancelled'), stage: 'screened' };
      job.timeline.enter('assembling');
      human.endReviewPhase(binding.approvalId, 'assembling');
      return assembleTimeoutVerdict(job.uiLanguage, false);
    };

    // 申请运行位：排队期间也能被抢答或取消。卡片在进入排队阶段（或取得运行位）后出现；没有队列名额而随即结束的
    // 需要排队的请求都进入排队阶段——阶段、卡片与通知都按排队呈现（队列无长度上限，排队超时固定 180 秒）。
    const queueSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, abortEarly.signal].filter((item) => item !== undefined)) : signal;
    const onQueueing = () => {
      job.timeline.enter('queued');
      job.queued = true;
      openCard('queued');
      const queueDeadline = scheduler.queueDeadlineOf?.(binding.approvalId);
      if (Number.isFinite(queueDeadline)) human.setQueueDeadline?.(binding.approvalId, queueDeadline);
    };
    // 入队前先登记同任务的顺序占位：选模解析可能挂起，首件尚未进入调度器时，同任务后件也不能先取得任务位获批。
    const entryOrder = scheduler.reserveEntryOrder({ approvalId: binding.approvalId, taskKey: job.taskKey });
    let pendingEntryOrder = entryOrder;
    let route;
    let slot;
    try {
      // 路由快照（请求进入时绑定；调度按路由限流）。解析在入队前进行，两种排队计时下都不属于排队时间，因此受审查预算的
      // 原截止（t0 + reviewer.timeoutMs）与原请求取消约束：解析挂起时按「入队前预算耗尽」结算，取消时按取消结算，
      // 两者都不进入调度、不启动模型工作；解析端口每请求最多调用一次，迟到结果丢弃，端口收到同一取消信号。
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
      const acquireSlot = (targetRouteKey) => {
        const order = pendingEntryOrder;
        pendingEntryOrder = undefined;
        return scheduler.acquire({
          approvalId: binding.approvalId,
          taskKey: job.taskKey,
          routeKey: targetRouteKey,
          signal: queueSignal,
          onQueueing,
          ...(order === undefined ? {} : { entryOrder: order }),
        });
      };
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
        // 排队失败闭集：取消与排队上限（审查预算从出队起算，不在排队期判断）。
        const stage = slot.reason === 'cancelled' ? (job.queued ? 'queued' : 'screened') : 'queued';
        job.timeline.enter(stage);
        let verdict;
        if (slot.reason === 'cancelled') {
          verdict = { kind: 'cancelled', reason: say('cancelled-while-queued'), stage };
        } else if (slot.reason === 'review-budget') {
          job.timeline.enter('assembling');
          verdict = assembleTimeoutVerdict(job.uiLanguage, true, { waitedMs: slot.waitedMs });
        } else {
          const reason = say('queue-timeout', { waitedMs: Math.round(slot.waitedMs) });
          verdict = { kind: 'timeout', reason, failureCategory: 'queue-timeout', stage: 'queued', waitedMs: slot.waitedMs, attempts: 0 };
        }
        job.reviewVerdict = verdict;
        human.endReviewPhase(binding.approvalId, verdict.stage);
        return verdict;
      }
    } finally {
      // 路由解析失败、取消或到点提前结算时释放占位，让已排在其后的同任务请求继续。
      pendingEntryOrder?.release();
    }
    // 持位登记（design §7.4）：取得路由位即分配 reservationId，登记路由／全局／任务三层占用与取得时该路由的
    // 有效上限；执行位归还前它一直在登记表里——停用时据此同步转存保留位，新实例每次准入都扣除。
    job.reservationId = allocateReservationId(streamRegistry);
    job.admittedCap = slot.admittedCap;
    openHold(job, route);

    job.reviewStarted = true;
    job.timeline.enter('assembling');
    // 审查时限从出队（取得执行位）时刻起算（design §4.4）：排队不消耗审查预算。
    const reviewStartMono = mono();
    const budgetLeft = () => reviewTimeoutMs - (mono() - reviewStartMono);
    const left = budgetLeft();
    if (left <= 0) {
      job.reviewVerdict = assembleTimeoutVerdict(job.uiLanguage, false);
      human.endReviewPhase(binding.approvalId, 'assembling');
      return job.reviewVerdict;
    }
    const deadlineAt = mono() + left;
    job.reviewDeadlineMono = deadlineAt;
    // 取得执行位后审查截止确定（design §7.5、§10.4）：卡片改按审查剩余倒计时。
    // 审查预算到点仍由本端口的计时器中止，不交给人工通道。
    const reviewDeadline = {
      deadlineMono: deadlineAt,
      deadlineAt: now() + left,
    };
    human.setReviewDeadline(binding.approvalId, reviewDeadline);
    openCard('assembling', reviewDeadline);
    // 审查信号：请求信号（gate 已融合生命周期）+ 抢答中止 + 总时限。
    const controller = new AbortController();
    job.controller = controller;
    controller.signal.addEventListener('abort', () => { job.abortAt = now(); }, { once: true });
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
    // 自动允许的原子提交段以同一墙上时钟复核审查截止：审查端口刚返回时记录本次原截止，
    // 避免提交段与到点定时器之间出现放行窗口。
    if (Number.isFinite(wallDeadlineAt) && binding !== null && typeof binding === 'object') binding.reviewDeadlineAt = wallDeadlineAt;
    /**
     * 供应商等待期间归还本笔审查的三维槽位（design §6.6）：健康模型可以使用腾出的名额；
     * 等待不改路由、不重发调用，重试前仍须重新申请同一路由名额。
     */
    const detachSlotForProviderWait = () => {
      if (job.providerWaitDetached === true || job.reviewWorkSettled === true) return;
      job.providerWaitDetached = true;
      job.holdSlot = false;
      if (job.reservationTransferred === true) {
        releaseReservedSlot(streamRegistry, job.reservationId);
        job.reservationTransferred = false;
      }
      closeHold(job);
      const slot = job.slot;
      job.slot = undefined;
      // 供应商等待只让出全局/路由位，任务顺序位保留：同任务后交请求不能越过本次等待。
      // 无 yield 能力的旧句柄才整体释放；等待结束后按同一槽位 resume，不重新申请任务位。
      if (slot?.yieldGlobalAndRoute?.() === true) job.detachedSlot = slot;
      else slot?.release?.();
    };
    /** 重试前重新取得同一路由的槽位；遵守取消、队列上限与本次审查预算，不换模型。 */
    const reacquireSlotForRetry = async () => {
      if (job.providerWaitDetached !== true) return { ok: true };
      if (reviewSignal.aborted === true) return { ok: false, reason: 'cancelled' };
      if (job.reviewWorkSettled === true) return { ok: false, reason: 'cancelled' };
      if (job.slot !== undefined) {
        job.providerWaitDetached = false;
        openHold(job, job.modelRoute ?? route);
        refreshSlot(job);
        return { ok: true };
      }
      const actualRoute = job.modelRoute ?? route;
      // 供应商等待时保留了任务位：重新取得全局/路由位走同一句柄，不重新申请任务位，也不改变排队顺序。
      if (job.detachedSlot !== undefined) {
        const slot = job.detachedSlot;
        job.detachedSlot = undefined;
        // 重新取得全局/路由位也可能需要排队：卡片如实回到排队阶段，成功后再回到模型审查。
        human.markStage(binding.approvalId, 'queued');
        const result = await slot.resume({ signal: reviewSignal });
        if (result.ok !== true) return { ok: false, reason: result.reason, ...(typeof result.waitedMs === 'number' ? { waitedMs: result.waitedMs } : {}) };
        if (job.reviewWorkSettled === true || reviewSignal.aborted === true) {
          slot.release();
          return { ok: false, reason: 'cancelled' };
        }
        if (routeStateSuspendedOf(actualRoute) !== undefined) {
          slot.release();
          return { ok: false, reason: 'route-suspended' };
        }
        job.slot = slot;
        job.admittedCap = slot.admittedCap;
        job.providerWaitDetached = false;
        job.slotReleasedByResidual = false;
        job.slotState = { ...(job.slotState ?? {}), released: false };
        openHold(job, actualRoute);
        human.markStage(binding.approvalId, 'reviewing');
        if (reviewDeadline !== undefined) human.setReviewDeadline(binding.approvalId, reviewDeadline);
        job.timeline.enter('reviewing');
        refreshSlot(job);
        return { ok: true, waitedMs: result.waitedMs };
      }
      const slot = await scheduler.acquire({
        approvalId: binding.approvalId,
        taskKey: job.taskKey,
        routeKey: routeKeyOf(actualRoute),
        signal: reviewSignal,
        // 供应商等待重取遵守剩余审查时限（design §4.3 同语义）；排队上限固定 180 秒。
        reviewDeadlineAt: Number.isFinite(job.reviewDeadlineMono) ? job.reviewDeadlineMono : undefined,
        onQueueing,
      });
      if (slot.ok !== true) {
        return {
          ok: false,
          reason: slot.reason,
          ...(typeof slot.waitedMs === 'number' ? { waitedMs: slot.waitedMs } : {}),
        };
      }
      if (job.reviewWorkSettled === true || reviewSignal.aborted === true) {
        slot.release();
        return { ok: false, reason: 'cancelled' };
      }
      if (routeStateSuspendedOf(actualRoute) !== undefined) {
        slot.release();
        return { ok: false, reason: 'route-suspended' };
      }
      job.slot = slot;
      job.admittedCap = slot.admittedCap;
      job.providerWaitDetached = false;
      job.slotReleasedByResidual = false;
      job.slotState = { ...(job.slotState ?? {}), released: false };
      openHold(job, actualRoute);
      // 重新取得执行位后卡片回到审查阶段并恢复本次审查的显示截止（design §7.2、§7.5）：
      // reviewer 的 onStage('reviewing') 每次审查只上报一次，不能靠它把重试中的卡片改回来。
      human.markStage(binding.approvalId, 'reviewing');
      if (reviewDeadline !== undefined) human.setReviewDeadline(binding.approvalId, reviewDeadline);
      job.timeline.enter('reviewing');
      refreshSlot(job);
      return { ok: true, waitedMs: slot.waitedMs };
    };
    /**
     * 429 无 Retry-After 短退避（design §4.3、§5.3）：保留任务位，只让出全局位与路由位，
     * 退避结束后经 `resumeSlotAfterRateLimit` 重新排队取位；同任务其他请求仍受任务位阻塞不能插队。
     */
    const yieldSlotForRateLimit = () => {
      const slot = job.slot;
      if (slot === undefined || typeof slot.yieldGlobalAndRoute !== 'function') return false;
      const yielded = slot.yieldGlobalAndRoute();
      if (yielded === true) job.holdSlot = false;
      return yielded;
    };
    const resumeSlotAfterRateLimit = async () => {
      const slot = job.slot;
      if (slot === undefined || typeof slot.resume !== 'function') return { ok: false, reason: 'cancelled' };
      if (job.reviewWorkSettled === true || reviewSignal.aborted === true) return { ok: false, reason: 'cancelled' };
      const result = await slot.resume({ signal: reviewSignal });
      if (result.ok !== true) {
        job.slot = undefined;
        job.slotState = { ...(job.slotState ?? {}), released: true };
        return result;
      }
      job.providerWaitDetached = false;
      job.slotReleasedByResidual = false;
      job.slotState = { ...(job.slotState ?? {}), released: false };
      openHold(job, job.modelRoute ?? route);
      // 重新取得执行位后卡片回到审查阶段并恢复本次审查的显示截止。
      human.markStage(binding.approvalId, 'reviewing');
      if (reviewDeadline !== undefined) human.setReviewDeadline(binding.approvalId, reviewDeadline);
      job.timeline.enter('reviewing');
      refreshSlot(job);
      return result;
    };
    const reviewCtx = {
      reservationId: job.reservationId,
      detachSlotForProviderWait,
      reacquireSlotForRetry,
      yieldSlotForRateLimit,
      resumeSlotAfterRateLimit,
      onInvestigationResidual: (item) => observeInvestigation(job, item),
      onInvestigationStart: () => {
        job.activeInvestigations = (job.activeInvestigations ?? 0) + 1;
        refreshSlot(job);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          job.activeInvestigations -= 1;
          refreshSlot(job);
        };
      },
      cfg,
      humanDuringReview: job.cardDuringReview === true && humanAnswer === undefined,
      humanAfterReview: cfg.fallback === 'ask' && humanFallbackAllowed(binding?.sessionInfo) && humanTimeoutMs > 0,
      signal: reviewSignal,
      deadlineAt: wallDeadlineAt,
      deadlineMono: deadlineAt,
      remainingMs: left,
      approvalId: binding.approvalId,
      route,
      language: promptLanguageOf(cfg),
      uiLanguage: job.uiLanguage,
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
        job.modelResidualRegistered = false;
        job.streamResidualId = undefined;
        job.call = { key: job.callKey, ended: false, observable: info.observable === true };
        if (Number.isSafeInteger(info.attempt)) job.attempt = info.attempt;
        if (typeof info.provider === 'string' && typeof info.model === 'string') job.modelRoute = { provider: info.provider, model: info.model };
        else if (typeof job.route?.provider === 'string' && typeof job.route?.model === 'string') job.modelRoute = { provider: job.route.provider, model: job.route.model };
        // 这次调用现在是在等的那一次：持位登记随之更新（停用转存的条目带的就是它）；路由按实际调用的记
        // （模型中继会改写路由表，请求进入时的快照不一定是实际调用的那条）。
        if (job.hold !== undefined && job.modelRoute !== undefined) job.hold.route = { ...job.modelRoute };
        syncHoldCall(job, job.callKey, job.callSeq);
      },
      onModelCallEnd: (info) => {
        // 端口报告这次调用的结局（design §7.4）：窗口到期未确认或确认无可等待退出路径时立即登记残留，
        // 不等其他工作结束；确认退出（自然结束或中止后取得 returned/completed/rejected）时结算已有登记。
        if (info === null || info === undefined || typeof info !== 'object') return;
        if (typeof info.callKey === 'string' && info.callKey.length > 0 && info.callKey !== job.callKey) return;
        if (!job.call) return;
        const status = typeof info.status === 'string' ? info.status : '';
        const wait = typeof info.wait?.then === 'function'
          ? info.wait
          : (typeof info.streamExitWait?.then === 'function' ? info.streamExitWait : undefined);
        const waitedMs = typeof info.waitedMs === 'number' && Number.isFinite(info.waitedMs)
          ? Math.max(0, Math.round(info.waitedMs))
          : (typeof info.streamExit?.waitedMs === 'number' && Number.isFinite(info.streamExit.waitedMs) ? Math.max(0, Math.round(info.streamExit.waitedMs)) : 0);
        if (status === 'unconfirmed' || status === 'unavailable' || status === 'residual' || status === 'still-running') {
          if (job.modelResidualRegistered === true || job.call.ended) return;
          job.streamExit = {
            status: 'unconfirmed',
            waitedMs,
            ...(typeof job.callKey === 'string' ? { streamCallId: job.callKey } : {}),
            ...(wait === undefined ? { exitPath: 'unavailable', waitPath: 'unavailable' } : { wait }),
          };
          job.modelResidualRegistered = true;
          holdStreamResidualSlot(job);
          refreshSlot(job);
          return;
        }
        if (!CONFIRMED_STREAM_EXITS.has(status)) return;
        const active = job.call.id !== undefined ? streamRegistry.pending.get(job.call.id) : undefined;
        if (active !== undefined) {
          settleRegistryEntry(streamRegistry, active, {
            status,
            waitedMs,
            ...(info.error === undefined ? {} : { error: info.error }),
            ...(info.lateChunksDropped === 1 ? { lateChunksDropped: 1 } : {}),
          });
        }
        job.call.ended = true;
        job.callKey = null;
        job.modelResidualRegistered = false;
        syncHoldCall(job, null, job.callSeq);
        if (job.pendingReview) {
          job.pendingReview.kind = 'work';
          job.pendingReview.reason = 'other-work';
        }
        refreshSlot(job);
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
          finishReview(job, verdict);
          return earlyVerdictOf(humanAnswer);
        }
        human.endReviewPhase(binding.approvalId, 'reviewing');
      }
    } finally {
      cancelTimer(timer);
      signal.removeEventListener?.('abort', onAbort);
      signal.removeEventListener?.('abort', onReviewAbort);
    }
    job.reviewVerdict = verdict;
    finishReview(job, verdict);
    // 真实 W5 在外部 abort 时返回 cancelled/failure，而不是抛错；本端口自己到点时必须按 timeout 归类，
    // 不能把审查预算耗尽记成故障或用户取消。模型已给出的明确允许/拒绝仍以模型结论为准。
    // 到点时所处的阶段以端口上报为准（结论自带 stage 时优先）：装配中到点是装配超时，不是审查超时。
    // 端口对中止后模型流退出未确认／报错的说明（streamExitNote）是残留报告，改写原因时保留。
    // 到点时把未取得允许的类别改写为超时，保留已有的 `decisionReason`。
    if (timedOut === true && verdict.kind !== 'model-allow' && verdict.kind !== 'model-deny') {
      const timeoutStage = typeof verdict.stage === 'string' ? verdict.stage : (job.timeline?.stage ?? 'reviewing');
      // 原因按请求进入时的语言取两语键；端口的残留说明（streamExitNote）已是同语，分隔符随语言。
      const base = timeoutStage === 'assembling' ? say('assemble-timeout') : say('review-timeout');
      verdict = {
        ...verdict,
        kind: 'timeout',
        reason: typeof verdict.streamExitNote === 'string' && verdict.streamExitNote.length > 0
          ? `${base}${job.uiLanguage === 'zh' ? '；' : '; '}${verdict.streamExitNote}`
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
    const lang = job?.uiLanguage ?? uiLanguageOf(job?.cfg);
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
   * 模型结论的结构化快照：拒绝原因只由 `denial_kind` 选择通知，不从旧辅助字段或拼好的理由文本推断。
   * `policyLoaded` 取真实策略加载状态；有效的 `denialKind` 只在端口给出时带入。
   * 变化复核的缺项与续核位置（需求 §4.3、§6.4.4 第 542 行）按端口给出的结构化对象带入，旧字符串字段不传播；
   * 没有对应字段时不带该键（不是空数组、也不补造）。
   * @param {object} [verdict]
   * @returns {object|undefined}
   */
  function conclusionOf(verdict) {
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') return undefined;
    const denialKind = denialKindOf(verdict);
    const structuredFact = verdict.unverifiedFact !== null && typeof verdict.unverifiedFact === 'object';
    return {
      risk: verdict.risk,
      authorization: verdict.authorization,
      // 模型实报理由；`reason` 是插件拼好的结论说明，不能拿来当理由。
      rationale: typeof verdict.rationale === 'string' ? verdict.rationale : undefined,
      riskSource: verdict.riskSource,
      authorizationSource: verdict.authorizationSource,
      rationaleSource: verdict.rationaleSource,
      policyLoaded: verdict.policy?.status === 'applied',
      ...(denialKind === undefined ? {} : { denialKind }),
      // 已核实的撤销：卡片据此把撤销原因作为结论行显示，而不是「仍需核对」。
      ...(verdict.revoked === true ? { revoked: true } : {}),
      ...(structuredFact ? { unverifiedFact: verdict.unverifiedFact } : {}),
      ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
    };
  }

  /**
   * 本次故障的定位事实：真实字段、请求进入时的生效上限（含单位）、本次用量、来源与缺失项。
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
      elapsedMs: job.timeline?.elapsedMs,
      waitedMs: typeof verdict.waitedMs === 'number' ? verdict.waitedMs : job.timeline?.queueMs,
      humanWaitMs: job.timeline?.humanWaitMs,
      estimatedInput: verdict.estimatedInput,
      // 请求进入时并存下来的配置层原样（design §9.2）：`limitFactOf` 据此判定每个上限字段的来源；
      // 读不到时返回 `{ok:false}`，来源按 `unknown` 如实记录，失败时不重读。
      layers: job.cfgLayers,
    });
  }

  /**
   * 转人工端口：卡片数据带模型结论的结构化字段与本次故障的定位事实。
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
      // 排队到点与审查到点是两种不同条件：保留真实类别；`queue-timeout` 只表示排队等待时限到点。
      else if (review.failureCategory === 'queue-timeout') cause = 'queue-timeout';
      else cause = 'timeout';
    }
    const modelDenied = review?.modelDeny === true || review?.kind === 'model-deny';
    // 卡片、结算记录与通知共用转交时的用量，人工等待不计入自动审查。
    job.reviewFailure = modelDenied ? undefined : reviewFailureOf(job, review);
    const handoffLimit = job.reviewFailure?.limit;
    ensureTimeline(job).enter('waiting-human');
    // 缺事实／续核位置不一定伴随模型拒绝（如 `recheck-incomplete` 故障）：只认结构化对象，旧字符串不传播。
    const hasGap = (review?.unverifiedFact !== null && typeof review?.unverifiedFact === 'object')
      || review?.continueFrom !== undefined;
    const handoffConclusion = modelDenied || hasGap ? conclusionOf(review) : undefined;
    // 故障码与记录详情同源同值；没有故障码时不带该键，不补空串。
    const handoffFailureCode = typeof review?.failureCode === 'string' ? review.failureCode : undefined;
    const { opened, result } = human.handoff({
      approvalId: binding.approvalId,
      sessionId,
      agent: job.agent,
      binding,
      t0Mono: job.t0Mono,
      t0Wall: job.t0Wall,
      timeoutMs: humanCfg.timeoutMs,
      timeoutFrom: 'handoff',
      model: (() => {
        const r = job.modelRoute ?? job.route;
        return typeof r?.provider === 'string' && typeof r?.model === 'string' ? { provider: r.provider, model: r.model } : null;
      })(),
      effort: typeof job.effort === 'string' && job.effort.length > 0 ? job.effort : null,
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
      job.humanPendingNotify = track(notifier.notify({ kind: 'human-pending', binding, agent: job.agent, language: job.uiLanguage, stage: 'waiting-human', cause, remainingMs: remaining, decision: { reason: review?.reason ?? '' } }));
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
        finish({ kind: 'cancelled', reason: decisionText(job.uiLanguage, 'cancelled-while-human-wait'), stage: 'waiting-human' });
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      result.then(
        (value) => finish(value),
        (error) => finish({ kind: 'failure', reason: decisionText(job.uiLanguage, 'port-human-handoff-failed', { detail: String(error?.message ?? error) }), stage: 'waiting-human' }),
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
      const notice = payload !== null && typeof payload === 'object'
        ? { ...payload, language: job.uiLanguage ?? payload.language }
        : { kind: 'failure', reason: String(payload ?? ''), language: job.uiLanguage };
      job.gateNotice = notice;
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
        ...(notice.humanExpired === true ? { humanExpired: true } : {}),
        ...(notice.humanUnavailable === true ? { humanUnavailable: true } : {}),
        ...(notice.failureCategory === 'human-unavailable' ? { humanUnavailable: true } : {}),
        // 变化复核缺项只认结构化对象；旧模型字符串字段不再从 gate 条目或审查结论传播。
        ...(notice.unverifiedFact !== null && typeof notice.unverifiedFact === 'object'
          ? { unverifiedFact: notice.unverifiedFact }
          : verdictOfJob.unverifiedFact !== null && typeof verdictOfJob.unverifiedFact === 'object'
            ? { unverifiedFact: verdictOfJob.unverifiedFact } : {}),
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
    uiLanguage: uiLanguageResolver,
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
    // 尝试；纯规则拒绝没有调用模型时，不把请求进入时选定的路由列成「实际调用的模型」。
    const called = typeof verdict.provider === 'string' || typeof verdict.model === 'string' || (attemptsOf(verdict) ?? 0) > 0;
    const provider = called ? (typeof verdict.provider === 'string' ? verdict.provider : route.provider) : undefined;
    const model = called ? (typeof verdict.model === 'string' ? verdict.model : route.model) : undefined;
    // 人工抢答时没有模型结论：不从人工结果倒推模型等级或结论（design §5.5「记录区分」）。
    // `modelOutcome` 只记模型实际给出的 `allow`/`deny`（design §8.4、§10.5）：超时、故障、取消、未调用
    // 都不写这个字段，尝试次数大于 0 也不写端口类别（`finalOutcome`、`reviewFailure` 与 `failureCategory` 表达）。
    const modelOutcome = verdict.humanAnswered === true
      ? undefined
      : (verdict.modelOutcome === 'allow' || verdict.modelOutcome === 'deny'
        ? verdict.modelOutcome
        : verdict.kind === 'model-deny' || verdict.modelDeny === true
          ? 'deny'
          : verdict.kind === 'model-allow' ? 'allow' : undefined);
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
      // 会话归属标识（design §8.4、§8.5）：只有被接管的委派子代理申请随行记下父会话与根会话 id；
      // 根会话文件据此写出带 `recordSessionId` 的指针行。`recordSessionId` 只出现在根会话文件的指针行上，
      // 子会话文件里的完整行不带它；主会话与分叉不写这两个字段，旧调用方不带时不写，行为不变。
      ...(typeof binding.parentSessionId === 'string' && binding.parentSessionId.length > 0
        ? { parentSessionId: binding.parentSessionId } : {}),
      ...(typeof binding.rootSessionId === 'string' && binding.rootSessionId.length > 0
        ? { rootSessionId: binding.rootSessionId } : {}),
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
      // 动作文本按“命令/程序/参数”与列表摘要分开：摘要不再追加参数键名列表，详情保存脱敏后的
      // 可展开原文；capture=off 由存储出口整体移除，summary/full 只决定是否截断与标记。
      ...(() => {
        const action = actionTextOf(binding.arguments, binding.toolName, {
          unparsed: binding.argumentsUnparsed === true,
          reason: typeof binding.justification === 'string' && binding.justification.length > 0
            ? binding.justification
            : (typeof binding.requestReason === 'string' ? binding.requestReason : ''),
        });
        return {
          actionKind: action.kind,
          toolArgsSummary: action.kind === 'arguments' ? (action.summary || action.text) : action.text,
          ...(action.text.length === 0 ? {} : { toolArgsFull: action.text }),
        };
      })(),
      startedAt: job.t0Wall,
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof verdict.toolMs === 'number' && Number.isFinite(verdict.toolMs) ? verdict.toolMs : undefined,
      stage: job.timeline?.stage,
      attempts: attemptsOf(verdict),
      // 实际模型调用次数与其中用于压缩的次数分开记录（需求 §6.4.6、§6.6）；规则拒绝/未调用时为 0。
      modelCalls: Number.isSafeInteger(verdict.modelCalls) && verdict.modelCalls >= 0 ? verdict.modelCalls : undefined,
      // 分项计数只作归因（design §5.1）：与总调用次数分开记录，不相加当总数。
      formatRepairs: Number.isSafeInteger(verdict.formatRepairs) && verdict.formatRepairs >= 0 ? verdict.formatRepairs : undefined,
      rateLimitRetries: Number.isSafeInteger(verdict.rateLimitRetries) && verdict.rateLimitRetries >= 0 ? verdict.rateLimitRetries : undefined,
      rateLimitWaitMs: Number.isFinite(verdict.rateLimitWaitMs) && verdict.rateLimitWaitMs >= 0 ? Math.round(verdict.rateLimitWaitMs) : undefined,
      ...(Array.isArray(verdict.parseCodes) && verdict.parseCodes.length > 0 ? { parseCodes: verdict.parseCodes.filter((code) => typeof code === 'string') } : {}),
      compressionCalls: Number.isSafeInteger(verdict.compressionCalls) && verdict.compressionCalls >= 0 ? verdict.compressionCalls : undefined,
      compression: verdict.compression,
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
      // 旧模型辅助字段（missingScope、字符串 unverifiedFact）不再进入记录；结构化复核缺项仍可随记录保留。
      ...(verdict.unverifiedFact !== null && typeof verdict.unverifiedFact === 'object' ? { unverifiedFact: verdict.unverifiedFact } : {}),
      // `rationaleTruncated` 不由审查结论带出（design §5.5）：解析不裁理由，记录出口先按完整内容
      // 脱敏再按 4000 字符限长，实际只保存了部分理由时由记录侧标记并随行落盘。
      // requested 取进入时快照里选择层给出的目标（回退前）；没有快照目标时才与 actual 同源，
      // 不把回退后的实际路由补写成 requested（design §8.4）。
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
      // `finishReason` 只记模型流结束段报告的五种（design §8.4、§10.5）；旧或外部值不符合时不写。
      ...(FINISH_REASONS.includes(verdict.finishReason) ? { finishReason: verdict.finishReason } : {}),
      truncated: verdict.truncated,
      providerWaitMs: verdict.providerWaitMs,
      // 采集档按请求进入时的配置快照落盘（design §9.2）；存储投影以行上的值为准。
      capture: job.cfg?.ui?.trace?.capture,
      prompt: typeof verdict.prompt === 'string' ? verdict.prompt : undefined,
      input: typeof verdict.input === 'string' ? verdict.input : undefined,
      reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined,
      output: typeof verdict.output === 'string' ? verdict.output : undefined,
      // 跨审批参考理由（已移入暂缓）不进入记录。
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
    const hardKind = decision.kind === 'hard';
    // 专项规则命中事实（design §8.4「专项规则命中事实」、§5.3）：只在 `decisionRuleKind='hard'` 的结算行保存，
    // 取自判定器同一组事实（绑定的 `hardDeny`：规则名、形态码、命中命令所在的参数键路径、包装层数），不含命令正文。
    const ruleHit = hardKind ? hardRuleHitOf(job) : undefined;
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
      // 故障定位事实：字段、当时上限（含单位）、用量、来源与缺失项随记录保存。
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
        ? (hardKind ? { decisionRuleKind: 'hard', rationaleSource: 'rule', ...(ruleHit === undefined ? {} : { ruleHit }) }
          : decision.kind === 'ceiling' || decision.kind === 'unknown-subject' ? { decisionRuleKind: 'guard', rationaleSource: 'rule' } : {})
        : {}),
    };
  };

  /**
   * 结算行的专项规则命中事实（design §8.4、§5.3）：只从判定器留在绑定上的事实取，不解析理由文本。
   * H1—H3 判定给出 `rule`／`form`／`key`／`wrapDepth`；绑定没有命中事实（旧记录或其他直拒来源）
   * 或层数不是非负安全整数时返回 undefined，不用 0 冒充缺失的层数——页面按回退显示已保存的理由原文。
   * @param {object} job
   * @returns {{rule: string, form: string, key: string, wrapDepth: number}|undefined}
   */
  const hardRuleHitOf = (job) => {
    const fact = job.binding?.hardDeny;
    const result = fact?.result;
    if (fact?.hit !== true || result === null || typeof result !== 'object') return undefined;
    if (typeof fact.rule !== 'string' || fact.rule.length === 0) return undefined;
    if (typeof result.form !== 'string' || result.form.length === 0) return undefined;
    if (typeof result.key !== 'string' || result.key.length === 0) return undefined;
    if (!Number.isSafeInteger(result.wrapDepth) || result.wrapDepth < 0) return undefined;
    return { rule: fact.rule, form: result.form, key: result.key, wrapDepth: result.wrapDepth };
  };

  /** gate 终态类别闭集（`gate.stats.lastDecision` 的冒号后段）；`error` 已折成 failure。 */
  const GATE_KINDS = Object.freeze([
    'hard', 'ceiling', 'unknown-subject', 'model-allow', 'model-deny',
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
      kind = typeof rule === 'string' && rule.startsWith('H') ? 'hard'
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
   * 同步完成：记录行一经登记进写链，调用方就把结果交宿主，不等写入（design §7.1）；写入慢或失败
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
    // 通知语言固定为请求进入时解析的界面语言（需求 §5.4、design §10.3）：结算是本条申请的最后一次出口，
    // 不能因申请期间改了语言而换语；通知器只在规格不带语言时才回退到实时配置。
    const notice = noticeOf(job, binding);
    const category = failureCategoryOf(decision, stage ?? 'settled');
    const noticeLanguage = job.uiLanguage;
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
        ...(typeof verdict.provider === 'string' ? { provider: verdict.provider } : typeof route.provider === 'string' ? { provider: route.provider } : {}),
        ...(typeof verdict.model === 'string' ? { model: verdict.model } : typeof route.model === 'string' ? { model: route.model } : {}),
        ...(Number.isSafeInteger(verdict.modelCalls) && verdict.modelCalls >= 0 ? { modelCalls: verdict.modelCalls } : {}),
        ...(Number.isSafeInteger(verdict.rateLimitRetries) && verdict.rateLimitRetries >= 0 ? { rateLimitRetries: verdict.rateLimitRetries } : {}),
        ...(verdict.afterRepair === true ? { afterRepair: true } : {}),
        occurredWhileQueued: verdict.occurredWhileQueued === true,
        expiredBeforeQueue: verdict.expiredBeforeQueue === true,
        risk: notice?.risk ?? verdict.risk,
        source: notice?.source,
        // 模型拒绝的分类来自结论中的 `denial_kind`；故障附带本次真实上限与用量。
        ...(modelDenied ? { conclusion: conclusionOf(verdict) } : {}),
        ...(modelDenied ? {} : { limit: original ? original.limit : limitFactFor(job, category) }),
        // 变化复核缺项与续核位置（需求 §4.3）：结构化对象或数组才交给通知，旧模型字符串字段不传播。
        ...(verdict.unverifiedFact !== null && typeof verdict.unverifiedFact === 'object' ? { unverifiedFact: verdict.unverifiedFact } : {}),
        ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
        ...(category === 'human-timeout' || notice?.humanExpired === true ? { humanExpired: true } : {}),
        ...(category === 'human-unavailable' || notice?.humanUnavailable === true ? { humanUnavailable: true } : {}),
      };
    }
    // 审计里的路由写实际调用的 provider/model；端口未报告时才写进入时绑定的快照。
    const actualRoute = typeof verdict.provider === 'string' ? `${verdict.provider}/${verdict.model ?? ''}`
      : typeof route.provider === 'string' ? `${route.provider}/${route.model ?? ''}` : verdict.model;
    const writes = [];
    if (store !== undefined && typeof job.approvalId === 'string' && sessionId) {
      // 规则直拒没有审查端口，但仍需一条可回读的 review 行，与 settle 行成对。
      const ruleNotice = ['hard', 'ceiling', 'unknown-subject'].includes(job.gateNotice?.kind);
      const traceRows = [];
      if (job.reviewStarted === true || ruleNotice) {
        const reviewRow = reviewRowOf(job);
        traceRows.push(reviewRow);
        writes.push(track(store.record(reviewRow)));
      }
      const settleRow = settleRowOf(job, decision);
      if (typeof refusalIndex?.record === 'function') refusalIndex.record(settleRow);
      traceRows.push(settleRow);
      writes.push(track(store.record(settleRow)));
      // 残留流实际退出后按同一 `reviewId+kind` 追加更新行（design §8.4）；更新行排在这些结算行落盘之后。
      job.recordRows = traceRows;
      for (const [record, change] of job.pendingUpdates ?? []) updateInvestigationRows(job, record, change);
      job.pendingUpdates = undefined;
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
    if (!job.reviewWork) releaseJobSlot(job);
    return decision;
  }

  // ── 宿主入口 ─────────────────────────────────────────────────────────────
  /**
   * `approval/request`：包住 gate 的入口，登记请求，结算后登记记录与通知，并按残留与写入静止归还执行位。
   * gate 返回终态后立即把同一结果交宿主：结算与交给宿主之间不夹记录写入，这期间原请求取消、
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
    // 请求进入时固定界面语言快照：一次申请中途切换语言不改变本条请求的任何文案（需求 §5.4、design §10.3）。
    job.uiLanguage = uiLanguageOf(job.cfg);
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
    scheduler.update(concurrencyLimitsOf(job.cfg.concurrency ?? {}));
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
   * `agent/disposed`：先让 gate 清理旁路缓存与身份登记，再释放该会话的记录内存视图（design §8.5），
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
    /** 子任务结束/运行退出（design §2.8）：撤销活跃关系与指向它的续派关系，不唤醒会话。 */
    onSubagentEnd: gate.onSubagentEnd,
    /** 首次装配前按需补齐离线父级关系（design §2.8 第 3 条），不读正文、不写权限。 */
    prepareAssemblyRelations: gate.prepareAssemblyRelations,
    /** 首次装配前的补写覆盖（design §2.8）：同步写，宿主随后生成审批上下文。 */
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
     * 记录列表与详情（design §8.6）：不再按 `ui.trace.maxRecords`／`maxBytes` 的旧值限制回读或裁剪详情。
     * 结果带读取完整度三态 `readState`：存储未接入时什么都读不到，按 `unreadable` 报告，
     * 不与「确认未记录」混淆；存储自身的三态判据见 trace-store。
     */
    traceRecords: (sessionId, options) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', records: [], hasUnpersisted: false, reason: 'store-unavailable' };
      const opts = options !== null && typeof options === 'object' ? options : undefined;
      if (opts !== undefined && Object.keys(opts).length > 0 && typeof store.listPage === 'function') {
        const value = store.listPage(sessionId, opts);
        return value !== null && typeof value === 'object' && typeof value.then === 'function'
          ? value.then((result) => {
            if (result === null || typeof result !== 'object' || !Array.isArray(result.records) || result.records.length < 2) return indexRefusalRows(result);
            return indexRefusalRows({ ...result, records: [...result.records].reverse() });
          })
          : indexRefusalRows(value);
      }
      const listed = store.list(sessionId);
      return listed !== null && typeof listed === 'object' && typeof listed.then === 'function'
        ? listed.then(indexRefusalRows)
        : indexRefusalRows(listed);
    },
    traceRecord: (sessionId, approvalId, options) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', record: null, reason: 'store-unavailable' };
      const opts = options !== null && typeof options === 'object' ? options : undefined;
      if (opts !== undefined && Object.keys(opts).length > 0 && typeof store.detailPage === 'function') {
        return store.detailPage(sessionId, approvalId, opts);
      }
      return store.detail(sessionId, approvalId);
    },
    /** 安装状态读取（design §9.5、§11.5）；未注入端口时如实报告不可用。0.3.0 线没有迁移接受状态。 */
    installStateOf: () => (installState === undefined
      ? { status: 'unknown', reason: 'install-state-unavailable' }
      : installState.view()),
    /**
     * 停用时同步转存在途审查的路由／全局／会话位（design §7.4）。插件顶层 disposer 在 `await lifecycle.stop(...)`
     * 之前调用一次——停用钩子与在途等待会让旧实例停在那里，而宿主已允许重新启用新实例，新实例第一次准入核对
     * 必须已经扣掉这些位；`stop()` 再调用一次作最后一次转存。幂等：按 `reservationId` 查重，不重复转存、计数或释放。
     * 只转存已发起过模型调用（`callSeq ≥ 1`）的审查；没有的不转存、停用后也不再发起模型调用。
     * @returns {number} 转存后登记表里仍在等旧任务返回的保留位总数（全部实例）。
     */
    reserveInFlightRouteSlotsSync() {
      reserveInFlightRouteSlotsSync();
      return registryGlobalReserved(streamRegistry);
    },
    /**
     * 停止收尾：在期限内排空登记工作、等待记录落定并清扫；返回未持久化数量与仍无结局的残留模型流报告。可重复调用。
     * 每段等待都有界：记录写入、通知或清扫停顿时到期返回，`drained=false` 并以 `pendingExtras` 如实报告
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
      const investigationReport = [...residualStreams].filter((record) => record.kind === 'investigation')
        .map((record) => ({ ...residualEntryOf(record), stopUnconfirmed: true }));
      const residualsReport = [...investigationReport, ...streamReport];
      const investigationResiduals = residualsReport.filter((entry) => entry.kind === 'investigation');
      const delivery = registryDeliverySnapshot(streamRegistry);
      return {
        ...flushed,
        drained: first.drained && second.drained && auditFlushed,
        pendingExtras: extras.size,
        auditQueued: auditStats.queued,
        // 已开始写出、尚在出口处理中的那一行不在 queued 里；单独报告，停用告警才能说明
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
        taskReserved: concurrency.taskReserved,
        capMax: concurrency.capMax,
        residualEvents: delivery.residualEvents,
        deliveryFailures: delivery.failures,
        deliveryFailuresOverflowed: delivery.failuresOverflowed,
        failureOverflowed: delivery.failuresOverflowed,
        fileWriters: delivery.fileWriters,
        unconfirmedStreamsNote: STREAM_RESIDUAL_CONCURRENCY_NOTE,
        // 未确认退出的调查子进程单独列出，停用日志据此写 pid 与审批标识；
        // 每项带三态 status、追踪到期标记 tracking、复核次数 checks 与位是否已归还 slotReleased。
        investigationResiduals,
        // 停止时仍在未知残留计数里的项数（design §7.4）：停止不清零。
        unknownResiduals: unknownResiduals.size,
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
          || record.reservationTransferred !== true)
        .map(residualEntryOf),
      ...registryReservations(streamRegistry).map((reservation) => ({
        kind: 'stream',
        reason: reservation.holdReasons.includes('model-wait') ? 'review-stream-pending' : reservation.holdReasons[0],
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
