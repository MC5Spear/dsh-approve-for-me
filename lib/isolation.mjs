/**
 * dsh-approve-for-me — 统一正则隔离执行器（design §3.5.1）。
 *
 * 同一执行器承担 denyPatterns、redactPatterns、grep／glob 模式及审计／记录／通知出口中的
 * 全部可配置模式的匹配执行：test／match／replace 与模式源串编译在无文件、无网络、无执行、
 * 无委派接口的工作者线程完成，主线程不试跑匹配；主线程保留静态准备工作——模型 grep
 * pattern 的病态形态静态检查（`assertSafePattern`，lib/readonly-tools.js）与 glob 到正则的
 * 翻译编译（`globToRegExp`→`new RegExp`），二者只判形态或翻译、不在主线程执行匹配，也不
 * 代替工作者时限——病态回溯只烧工作者线程，到点由主线程 terminate 强制结束（同步匹配无法
 * 被打断，终止实例是唯一真实生效的时限手段）。
 *
 * 执行前预扣三类资源（超量返回稳定错误码，异常不附原文）：
 *   - 模式长度：每模式 ≤8192 UTF-8 字节、每清单 ≤128 项，超限项跳过、不声称该项生效；
 *   - 输入字节：单作业 ≤1 MiB，多作业按条目切分（条目从不跨作业拆开；匹配语义本就
 *     逐条目执行，分块不忽略任何条目内的匹配）；整条目超界、无法整条进单作业时不再
 *     静默跳过——redact 该条目按容量失败，deny 扫描整单按容量失败（执行失败不是未命中）；
 *   - 输出容量：替换增长预留按每输入字节至多一次 `[redacted]` 与零宽匹配边界数计算
 *     （≈ 11×输入字节），工作者逐模式复核，超预留即容量故障——不能无限拼接。
 *
 * 计时由主线程在创建／派发之前武装，覆盖工作者排队、启动、编译、匹配和结果复制；到点终止
 * 实例、丢弃迟到结果并释放队列槽。隔离队列固定容量：2 个运行、16 个等待；容量满或工作者
 * 启动失败按通道故障返回，不无界排队。已结算后的收尾出口走独立固定收尾界（每项 1 秒、每
 * 关联 id 总输出 16 KiB），到界、队满或清理失败只返回稳定错误码，正文由调用方记未保存／
 * 未通知——失败占位是固定字面量，不再运行失败的配置正则（防递归挂死）。
 *
 * 本模块不依赖项目内其他模块（工作者入口为 `lib/regex-worker.mjs`，仅 node: 内置包）；
 * 唯一例外是零依赖的固定内置扫描器 `lib/redaction-ambiguity.mjs`（裸口令边界歧义判定，
 * design §3.2／§3.2.2——主线程同步执行的固定代码，同 policy.js parseEscalationReason
 * 先例，不属 §3.5.1 约束的配置正则编译试跑）；
 * 计量回调 `setIsolationMeter` 把隔离执行器接入共享账本（design §3.6）：每次输入即计扫描
 * 量，重试与重复出口（每个作业各是一条记录）照常上报，不因任务被终止退还额度；派发前
 * 检查经 `setIsolationDispatchCheck` 单独注入（预扣与取消传播），账本到界或中止即拒绝
 * 派发（稳定码失败，不静默跳过）。
 * @module dsh-approve-for-me/isolation
 */
import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { KV_BARE_SOURCE, REDACTION_AMBIGUOUS, kvAmbiguityOf } from './redaction-ambiguity.mjs';

/** 工作者入口：随包发布（package.json files 含 lib/），`execArgv` 清空以在干净线程加载。 */
const WORKER_URL = new URL('./regex-worker.mjs', import.meta.url);

/** 机制常量（design §3.5.1「待验证机制常量」，不是新用户配置）。 */
export const ISOLATION_LIMITS = Object.freeze({
  /** 单模式 UTF-8 字节上限，超限项跳过。 */
  PATTERN_MAX_BYTES: 8192,
  /** 单清单项数上限，超限项跳过。 */
  LIST_MAX_ITEMS: 128,
  /** 同时运行的隔离作业数。 */
  MAX_RUNNING: 2,
  /** 等待队列容量；满即通道故障，不无界排队。 */
  MAX_WAITING: 16,
  /** 单作业输入字节上限；批量按此切分作业。 */
  INPUT_MAX_BYTES: 1024 * 1024,
  /** 单作业内部结果上限（替换增长预留总额的封顶，防单作业物化超大字符串）。 */
  OUTPUT_MAX_BYTES: 64 * 1024 * 1024,
  /** 收尾界：每项时限。 */
  FINALIZE_ITEM_MS: 1000,
  /** 收尾界：每关联 id 的总输出字节。 */
  FINALIZE_TOTAL_BYTES: 16 * 1024,
});

/** 稳定错误码闭集：对外只呈现这些码，异常细节不外带原文。 */
export const ISOLATION_CODES = Object.freeze({
  TIMEOUT: 'E_ISOLATION_TIMEOUT',
  QUEUE_FULL: 'E_ISOLATION_QUEUE_FULL',
  START_FAILED: 'E_ISOLATION_START_FAILED',
  CAPACITY: 'E_ISOLATION_CAPACITY',
  RESOURCE: 'E_ISOLATION_RESOURCE',
  CRASH: 'E_ISOLATION_CRASH',
  CANCELLED: 'E_ISOLATION_CANCELLED',
  FINALIZE_BUDGET: 'E_ISOLATION_FINALIZE_BUDGET',
  /** 共享账本到界或已中止（design §3.6 隔离计量接线）：派发前预扣被拒，作业未开始。 */
  BUDGET: 'E_ISOLATION_BUDGET',
  /**
   * 清单内存在不可执行规则（送审清单编译核验执行层保底）：装载与写通道已按同一解析拒绝非法清单，
   * 本码只兜「校验通过后仍不可执行」的防御形态——静态跳过项或工作者编译失败都按整批
   * 失败结算（保留缺项、不按成功送原文），绝不静默跳过单条继续。
   */
  PATTERN_INVALID: 'E_ISOLATION_PATTERN_INVALID',
});

/** `/source/flags` 字面量形态的解析式（对配置格式本身的线性解析，不执行用户模式）。 */
const PATTERN_LITERAL_FORM = /^\/(.*)\/([a-z]*)$/u;

/**
 * 把一条配置模式归一为工作者可编译的 `{source, flags}`（主线程不编译、不试跑）。
 * 语义与既有 `compilePattern` 对齐：`RegExp` 实例取自身 source/flags；字符串支持
 * `/source/flags` 字面量（无 flags 时补 `i`）与普通源串（补 `i`）。不可用（非字符串、
 * 非正则、空串、超 8192 字节）返回 `undefined`，该项跳过、不声称生效。
 * @param {unknown} pattern - 配置里的模式。
 * @returns {{source: string, flags: string} | undefined} 可派发规格；不可用返回 `undefined`。
 */
export function patternSpecOf(pattern) {
  if (pattern instanceof RegExp) {
    return Buffer.byteLength(pattern.source, 'utf8') > ISOLATION_LIMITS.PATTERN_MAX_BYTES
      ? undefined
      : { source: pattern.source, flags: pattern.flags };
  }
  if (typeof pattern !== 'string' || pattern.length === 0) return undefined;
  if (Buffer.byteLength(pattern, 'utf8') > ISOLATION_LIMITS.PATTERN_MAX_BYTES) return undefined;
  const literal = PATTERN_LITERAL_FORM.exec(pattern);
  if (literal !== null && literal[1].length > 0) return { source: literal[1], flags: literal[2] || 'i' };
  return { source: pattern, flags: 'i' };
}

/**
 * 清单级预检：逐项归一并截到 ≤128 项，规格与原值按同一下标对齐；非法与超限项计入
 * `skipped`（跳过，不是故障——不能声称该项生效）。
 * @param {readonly unknown[]} patterns - 配置清单。
 * @returns {{specs: {source: string, flags: string}[], originals: unknown[], skipped: number}}
 *   可派发规格、对齐原值与跳过计数。
 */
export function normalizePatternList(patterns) {
  const specs = [];
  const originals = [];
  let skipped = 0;
  if (!Array.isArray(patterns)) return { specs, originals, skipped };
  for (const pattern of patterns) {
    if (specs.length >= ISOLATION_LIMITS.LIST_MAX_ITEMS) {
      skipped += 1;
      continue;
    }
    const spec = patternSpecOf(pattern);
    if (spec === undefined) skipped += 1;
    else {
      specs.push(spec);
      originals.push(pattern);
    }
  }
  return { specs, originals, skipped };
}

/** 队列与在飞状态（模块级单例：固定容量是对整个插件进程的约束，不是每请求的约束）。 */
const queueState = {
  running: 0,
  waiting: [],
  drainedWaiters: [],
};

/**
 * 位内派发上下文（同池嵌套等待消除）：grep 会话供给回调在**已持有执行位**的
 * 任务体内派发正文／路径脱敏子作业——子作业经此标记识别「父位在场」，跳过容量预检与
 * 排队、立即执行（计数照常进出 running，排空与记账不受影响）。不修复时两个并行目录
 * grep 会话各占一位并等待同池子作业，彼此等对方释放才能继续——互锁直到会话超时。
 * 存值为**存活作用域对象**（`{isAlive}`，随会话建立、终态后恒 false）而非裸布尔：
 * 豁免随父任务有效期结束——父会话已终态后，迟到续体派发的子作业回到普通容量／排队
 * 语义，不再以继承位绕过（父会话终态后不再享有嵌套豁免；裸 `true` 仅为直调兼容形态）。
 * 嵌套超额有界：每会话供给串行（在飞窗口 1），至多每会话一个在飞子作业；会话结束即回落。
 */
const heldContext = new AsyncLocalStorage();

/**
 * 位内派发的豁免判定：父位「在场且仍存活」才豁免——父会话终态（超时／取消／工作者
 * 退出）后，继承上下文里的迟到派发不再跳过容量预检与排队。
 * @param {true | {isAlive: () => boolean} | undefined} store - ALS 存值。
 * @returns {boolean} 是否豁免。
 */
function heldExemptionOf(store) {
  if (store === true) return true;
  if (store !== null && typeof store === 'object' && typeof store.isAlive === 'function') {
    return store.isAlive() === true;
  }
  return false;
}

/** 计量回调（design §3.6 共享账本接口：结算记录）；缺省丢弃。 */
let meterSink = null;

/** 派发前检查回调（design §3.6 预扣／取消传播）；缺省不拦截。 */
let dispatchCheck = null;

/**
 * 注入计量回调：每个作业（含重试与重复出口）结算时上报一条记录，返回先前的回调。结算
 * 记录含 `phase:'settle'`、实际 `inputBytes`／`patternBytes`／`outputBytes`、排队与运行
 * 耗时——派发前检查不经本回调（见 `setIsolationDispatchCheck`，保持「每作业恰一条记录」
 * 的既有合同不变）。
 * @param {((record: object) => void) | null} fn - 回调；`null` 恢复缺省。
 * @returns {((record: object) => void) | null} 先前的回调。
 */
export function setIsolationMeter(fn) {
  const previous = meterSink;
  meterSink = typeof fn === 'function' ? fn : null;
  return previous;
}

/** 单条计量上报：回调抛错不影响执行器。 */
function meter(record) {
  if (meterSink === null) return;
  try {
    meterSink(record);
  } catch {
    // 计量通道故障不改变隔离结果。
  }
}

/**
 * 注入派发前检查回调（design §3.6 隔离计量接线／预扣／取消传播）：作业进队列、建工作者
 * 之前以 `{kind, op, inputBytes, patternBytes, finalize, correlation, phase:'dispatch'}`
 * 询问一次；回调返回 `{ok:false, code}`（`code` 须为本闭集稳定码）即拒绝派发——按该稳定
 * 码失败结算，占位／拒绝语义与容量／时限路径一致，不静默跳过。返回其他值或抛错＝不拦截，
 * 作业仍受 §3.5.1 机制上限与时限设界。
 * @param {((record: object) => {ok?: boolean, code?: string} | undefined | null | unknown)} fn - 回调；`null` 恢复缺省。
 * @returns {((record: object) => unknown) | null} 先前的回调。
 */
export function setIsolationDispatchCheck(fn) {
  const previous = dispatchCheck;
  dispatchCheck = typeof fn === 'function' ? fn : null;
  return previous;
}

/**
 * 派发前检查执行：回调在场时询问；返回 `{ok:false, code}` 即拒绝（稳定码由回调给出：
 * 账本中止＝CANCELLED，到界＝BUDGET）。
 * @param {object} meta - 作业元数据（`op`／`inputBytes`／`patternBytes`／`finalize`／`correlation`）。
 * @param {string} kind - 作业类别。
 * @returns {string | undefined} 拒绝时为稳定码；放行为 `undefined`。
 */
function dispatchCheckVeto(meta, kind) {
  if (dispatchCheck === null) return undefined;
  let verdict;
  try {
    verdict = dispatchCheck({
      phase: 'dispatch',
      kind,
      op: meta.op,
      inputBytes: meta.inputBytes ?? 0,
      patternBytes: meta.patternBytes ?? 0,
      queued: false,
      finalize: meta.finalize === true,
      correlation: meta.correlation,
    });
  } catch {
    return undefined;
  }
  if (verdict !== null && typeof verdict === 'object' && verdict.ok === false
    && typeof verdict.code === 'string' && verdict.code.length > 0) {
    return verdict.code;
  }
  return undefined;
}

/**
 * 执行器核心：固定容量队列（2 运行／16 等待）内跑一个工作者作业。
 * `task(worker, api)` 承载协议逻辑（一次性消息或会话往返），正常以结果对象 resolve；失败以
 * 稳定错误码 reject。工作者 error／exit 由执行器统一映射为稳定码；到点 terminate 实例、
 * 丢迟到结果、释放队列槽；取消优先于超时保持 cancelled。`opts.workerData` 在场时随工作者
 * 构造下发（一次性协议），缺席则为消息驱动会话。
 * @param {object} opts - 作业参数（`budgetMs`、`signal`、`kind`、`meta`、`workerData`）。
 * @param {(worker: import('node:worker_threads').Worker,
 *   api: {failWith: (code: string) => void, isLive: () => boolean,
 *     onSettle: (cleanup: () => void) => void}) => Promise<object>} task - 协议逻辑。
 * @returns {Promise<{ok: boolean, code?: string, message?: string}>} 结果或失败封套。
 */
function runIsolatedJob(opts, task) {
  const budgetMs = Number.isFinite(opts?.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : 0;
  const signal = opts?.signal;
  const kind = typeof opts?.kind === 'string' ? opts.kind : 'job';
  const meta = opts?.meta ?? {};
  return new Promise((resolvePromise) => {
    // 0 立即到点：不进队列、不建工作者（design §3.5.1「0立即到点」）。
    if (budgetMs <= 0) {
      const code = signal?.aborted === true ? ISOLATION_CODES.CANCELLED : ISOLATION_CODES.TIMEOUT;
      meter({ kind, op: meta.op, outcome: code, inputBytes: meta.inputBytes ?? 0, patternBytes: meta.patternBytes ?? 0, queued: false, finalize: meta.finalize === true, correlation: meta.correlation, phase: 'settle' });
      resolvePromise({ ok: false, code, message: code });
      return;
    }
    // 共享账本派发前检查（design §3.6 预扣／取消传播）：计量回调拒绝即按稳定码失败——
    // 不进队列、不建工作者，失败语义与容量／时限路径一致（占位／拒绝，不静默跳过）。
    const vetoCode = dispatchCheckVeto(meta, kind);
    if (vetoCode !== undefined) {
      meter({ kind, op: meta.op, outcome: vetoCode, inputBytes: meta.inputBytes ?? 0, patternBytes: meta.patternBytes ?? 0, queued: false, finalize: meta.finalize === true, correlation: meta.correlation, phase: 'settle' });
      resolvePromise({ ok: false, code: vetoCode, message: vetoCode });
      return;
    }
    // 位内派发：父位在场**且仍存活**的子作业跳过容量预检与排队（立即执行）——0 预算与
    // 派发前检查（预算约束）照常生效；普通路径（非嵌套）的容量语义不变；父会话终态后
    // 迟到续体回到普通容量语义（父会话终态后不再享有嵌套豁免）。
    const inherited = heldExemptionOf(heldContext.getStore());
    // 容量预检在入队之前：等待位满即通道故障，不无界排队。
    if (inherited !== true
      && queueState.running >= ISOLATION_LIMITS.MAX_RUNNING
      && queueState.waiting.length >= ISOLATION_LIMITS.MAX_WAITING) {
      meter({ kind, op: meta.op, outcome: ISOLATION_CODES.QUEUE_FULL, inputBytes: meta.inputBytes ?? 0, patternBytes: meta.patternBytes ?? 0, queued: false, finalize: meta.finalize === true, correlation: meta.correlation, phase: 'settle' });
      resolvePromise({ ok: false, code: ISOLATION_CODES.QUEUE_FULL, message: 'isolation queue full' });
      return;
    }
    /** @type {{settled: boolean, started: boolean, cancelled: boolean, worker: import('node:worker_threads').Worker | null,
     *   timer: NodeJS.Timeout | null, deadlineAt: number, enqueuedAt: number, startedAt: number, cleanup: (() => void) | null}} */
    const entry = {
      settled: false,
      started: false,
      cancelled: false,
      worker: null,
      timer: null,
      deadlineAt: Date.now() + budgetMs,
      enqueuedAt: Date.now(),
      startedAt: 0,
      cleanup: null,
    };
    const onAbort = () => {
      entry.cancelled = true;
      settle({ ok: false, code: ISOLATION_CODES.CANCELLED, message: 'cancelled' });
    };
    const expire = () => {
      // 取消优先保持 cancelled（design §3.5.1）：同点竞争时以信号状态定码。
      const code = entry.cancelled || signal?.aborted === true ? ISOLATION_CODES.CANCELLED : ISOLATION_CODES.TIMEOUT;
      settle({ ok: false, code, message: code });
    };
    const settle = (value) => {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (signal !== undefined && signal !== null) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // 摘除失败不改变已定的结束路径。
        }
      }
      // 到点终止隔离实例：同步匹配无法打断，terminate 是唯一真实生效的时限手段；迟到结果
      // 因 settled 标记不再被接收。
      if (entry.worker !== null) {
        entry.worker.terminate().catch(() => {});
        entry.worker = null;
      }
      if (entry.started) queueState.running -= 1;
      try {
        entry.cleanup?.();
      } catch {
        // 收尾钩子（会话等待方唤醒等）失败不改变已定的结果。
      }
      meter({
        kind,
        op: meta.op,
        outcome: value?.ok === true ? 'ok' : (value?.code ?? 'error'),
        inputBytes: meta.inputBytes ?? 0,
        patternBytes: meta.patternBytes ?? 0,
        outputBytes: outputBytesOf(value),
        queued: entry.started,
        waitMs: entry.started ? Math.max(0, entry.startedAt - entry.enqueuedAt) : 0,
        runMs: entry.started ? Math.max(0, Date.now() - entry.startedAt) : 0,
        finalize: meta.finalize === true,
        correlation: meta.correlation,
        phase: 'settle',
      });
      resolvePromise(value);
      promote();
      notifyDrain();
    };
    const start = () => {
      queueState.running += 1;
      entry.started = true;
      entry.startedAt = Date.now();
      let worker;
      try {
        worker = new Worker(WORKER_URL, {
          ...(opts?.workerData !== undefined ? { workerData: opts.workerData } : {}),
          execArgv: [],
          resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
        });
      } catch {
        queueState.running -= 1;
        entry.started = false;
        settle({ ok: false, code: ISOLATION_CODES.START_FAILED, message: 'worker start failed' });
        return;
      }
      entry.worker = worker;
      worker.on('error', (error) => {
        settle({ ok: false, code: error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? ISOLATION_CODES.RESOURCE : ISOLATION_CODES.CRASH, message: 'worker failure' });
      });
      worker.on('exit', () => {
        if (!entry.settled) settle({ ok: false, code: ISOLATION_CODES.CRASH, message: 'worker exited without result' });
      });
      task(worker, {
        failWith: (code) => settle({ ok: false, code, message: code }),
        isLive: () => !entry.settled,
        onSettle: (cleanup) => {
          if (entry.settled) {
            try {
              cleanup?.();
            } catch {
              // 同步收尾失败不外抛。
            }
            return;
          }
          entry.cleanup = cleanup;
        },
      }).then(
        (value) => settle(value),
        (code) => settle({ ok: false, code: typeof code === 'string' ? code : ISOLATION_CODES.CRASH, message: typeof code === 'string' ? code : 'worker failure' }),
      );
    };
    entry.timer = setTimeout(expire, Math.max(0, entry.deadlineAt - Date.now()));
    entry.timer.unref?.();
    if (signal !== undefined && signal !== null) {
      try {
        signal.addEventListener('abort', onAbort, { once: true });
        // arm 时已中止的信号不会再触发回调：当场按取消结算，不派发工作者。
        if (signal.aborted === true) {
          onAbort();
          return;
        }
      } catch {
        // 信号不可监听时只保留超时与消息两条结束路径。
      }
    }
    // 位内子作业立即执行（同池嵌套等待消除：不排队等位——父位持有者正在等它，排队即互锁）；
    // 普通作业有空位即启动、否则入队。
    if (inherited === true || queueState.running < ISOLATION_LIMITS.MAX_RUNNING) start();
    else queueState.waiting.push({ entry, start, expire });
  });
}

/** 从等待队列晋升：有空位即启动；已过截止的等待作业就地按超时结算。 */
function promote() {
  while (queueState.running < ISOLATION_LIMITS.MAX_RUNNING && queueState.waiting.length > 0) {
    const waiting = queueState.waiting.shift();
    if (waiting.entry.settled) continue;
    if (Date.now() >= waiting.entry.deadlineAt) {
      waiting.expire();
      continue;
    }
    waiting.start();
  }
}

/** 排空通知：无在飞且无等待时唤醒 drainIsolation 的等待者。 */
function notifyDrain() {
  if (queueState.running > 0 || queueState.waiting.length > 0) return;
  const waiters = queueState.drainedWaiters.splice(0);
  for (const wait of waiters) wait();
}

/**
 * 等待隔离队列排空（在飞与等待作业全部结算）。供测试与收尾接线使用。
 * @returns {Promise<void>} 排空即落定。
 */
export async function drainIsolation() {
  while (queueState.running > 0 || queueState.waiting.length > 0) {
    await new Promise((resolvePromise) => {
      queueState.drainedWaiters.push(resolvePromise);
    });
  }
}

/**
 * 一次性 workerData 协议任务：glob 路径批次、scan、redact 均走本入口，结果经一次消息回传。
 * @param {object} payload - workerData 载荷。
 * @param {object} opts - 作业参数（`budgetMs`、`signal`、`kind`、`meta`）。
 * @returns {Promise<object>} 工作者结果，或失败封套 `{ok:false, code, message}`。
 */
function runOneShot(payload, opts) {
  return runIsolatedJob({ ...opts, workerData: payload }, (worker) => new Promise((resolveTask, rejectTask) => {
    worker.once('message', (message) => {
      if (message?.ok === true) resolveTask({ ...message });
      else rejectTask(typeof message?.code === 'string' ? message.code : ISOLATION_CODES.CRASH);
    });
  }));
}

/**
 * 一次性编译校验作业（送审清单编译核验编译移出主线程）：清单逐项在工作者内 `new RegExp` 只编译、
 * 不执行匹配，返回与输入清单同长、同下标的逐项 `{ok, code?}`。主线程只做输入界复核
 * （容量、逐项拆解）；拆解不可用的项直接按 `PATTERN_INVALID` 占位（不派发）。作业级失败
 * （超时／队列满／工作者崩溃）以该稳定码**抛出**——调用方按通道故障处理，不冒充「全部
 * 可编译」。固定小预算（缺省 1000ms）+ signal 与其余隔离作业同口径。
 * @param {object} params - 参数。
 * @param {readonly unknown[]} params.patterns - 配置清单原值。
 * @param {object} opts - 作业参数（`budgetMs`、`signal`、`meta`）。
 * @returns {Promise<{items: {ok: boolean, code?: string}[]}>} 逐项编译结论。
 */
export async function compileCheck({ patterns }, opts) {
  const list = Array.isArray(patterns) ? patterns : [];
  if (list.length > ISOLATION_LIMITS.LIST_MAX_ITEMS) {
    throw new Error(`approve-for-me: compileCheck 超出清单容量（至多 ${ISOLATION_LIMITS.LIST_MAX_ITEMS} 项）`);
  }
  const slots = list.map((pattern) => {
    const spec = patternSpecOf(pattern);
    return spec === undefined ? { ok: false, code: ISOLATION_CODES.PATTERN_INVALID } : { spec };
  });
  const dispatchable = slots.filter((slot) => slot.spec !== undefined).map((slot) => slot.spec);
  if (dispatchable.length > 0) {
    const result = await runOneShot(
      { iso: 'compile-check', patterns: dispatchable },
      {
        budgetMs: Number.isFinite(opts?.budgetMs) && opts?.budgetMs > 0 ? opts.budgetMs : 1000,
        signal: opts?.signal,
        kind: 'compile-check',
        meta: { ...opts?.meta, op: 'compile-check', patternBytes: patternBytesOf(dispatchable) },
      },
    );
    let cursor = 0;
    for (const slot of slots) {
      if (slot.spec === undefined) continue;
      const verdict = result.items?.[cursor];
      cursor += 1;
      slot.ok = verdict?.ok === true;
      slot.code = slot.ok === true ? undefined
        : (typeof verdict?.code === 'string' ? verdict.code : ISOLATION_CODES.PATTERN_INVALID);
    }
  }
  return { items: slots.map(({ ok, code }) => ({ ok, ...(code !== undefined ? { code } : {}) })) };
}

/**
 * denyPatterns 扫描（design §3.5.1 结算表第一行）：条目按输入界分块，块序优先——块内
 * 模式序优先、条目序次之，首个命中胜出。跨块可先返回较后模式的命中（前块任意模式的命中
 * 先于后块更前模式的命中回报），回显的模式不保证是全局模式序最前的命中；命中即拒绝，
 * 结算不受影响。条目按输入界切分为多个作业；作业失败返回稳定码——不是未命中，也不是
 * 危险已证。整条目超出单作业输入界时同样按容量稳定码失败：该条目的检查从未执行，未命中
 * 结论不能宣称（可扫条目先出命中时按命中结算——命中是更具体且同样强制拒绝的判定，不被
 * 容量码覆盖）。
 * @param {object} params - 参数。
 * @param {{text: string, key: string}[]} params.entries - 待扫字符串与键路径。
 * @param {readonly unknown[]} params.patterns - 配置清单原值（命中回显用）。
 * @param {object} opts - 作业参数（`budgetMs`、`signal`、`meta`）。
 * @returns {Promise<{status: 'hit' | 'clear' | 'failed', pattern?: unknown, key?: string,
 *   code?: string, skipped?: number}>} 扫描结果；`failed` 携带稳定错误码，调用方按
 *   规则检查故障 fail-closed 结算。
 */
export async function scanDeny({ entries, patterns }, opts) {
  const { specs, originals, skipped } = normalizePatternList(patterns);
  // 清单含静态不可执行项（送审清单编译核验）：该规则的检查从未执行，未命中结论覆盖不了它——
  // 按检查故障失败结算（调用方 fail-closed 拒绝），不静默跳过继续。
  if (skipped > 0) return { status: 'failed', code: ISOLATION_CODES.PATTERN_INVALID, skipped };
  if (specs.length === 0 || entries.length === 0) return { status: 'clear', skipped };
  const usable = [];
  let overLimit = 0;
  for (const entry of entries) {
    if (typeof entry?.text !== 'string' || entry.text.length === 0) continue;
    if (Buffer.byteLength(entry.text, 'utf8') > ISOLATION_LIMITS.INPUT_MAX_BYTES) {
      overLimit += 1;
      continue;
    }
    usable.push(entry);
  }
  if (overLimit > 0 && usable.length === 0) {
    // 唯一可扫的就是超界条目：整单按容量失败，不是未命中（design §3.5.1「执行失败不是
    // 未命中」），调用方按规则检查故障拒绝。
    return { status: 'failed', code: ISOLATION_CODES.CAPACITY };
  }
  const chunks = chunkByBytes(usable, (entry) => entry.text);
  // 多个分块作业共享同一截止：逐块递减预算，不在中途重新赠予。
  const patternBytes = patternBytesOf(specs);
  const deadlineAt = Date.now() + (Number.isFinite(opts?.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : 0);
  for (const chunk of chunks) {
    const result = await runOneShot(
      { iso: 'scan', patterns: specs, entries: chunk.map((entry) => ({ key: entry.key, text: entry.text })) },
      {
        budgetMs: Math.max(0, deadlineAt - Date.now()),
        signal: opts?.signal,
        kind: 'deny-scan',
        meta: { ...opts?.meta, op: 'scan', inputBytes: totalBytes(chunk, (entry) => entry.text), patternBytes },
      },
    );
    if (result.ok !== true) return { status: 'failed', code: result.code };
    if (result.hit !== null && result.hit !== undefined) {
      return {
        status: 'hit',
        pattern: originals[result.hit.patternIndex],
        key: chunk[result.hit.entryIndex]?.key ?? '',
      };
    }
  }
  if (overLimit > 0) {
    // 可扫条目全部未命中，但存在从未受检的超界条目：未命中结论覆盖不了它，整单按容量
    // 失败结算。
    return { status: 'failed', code: ISOLATION_CODES.CAPACITY };
  }
  return { status: 'clear', skipped };
}

/** Authorization 头模式源串（哨兵导出：测试钉住与 policy.js 默认清单该项逐字相等）。 */
export const EXEMPTABLE_AUTH_SOURCE = String.raw`Authorization:\s*(?:(?:Bearer|Basic|Digest|HOBA|Mutual|Negotiate|NTLM|SCRAM|vapid|ApiKey|Api-Key)\b[^\r\n]*|\S{8,})`;

/**
 * 默认清单中可受语法分支豁免的模式源串闭集（design §3.4.1）：裸值口令键值模式与
 * Authorization 头模式——只对这两类「键名＋值」形态，被证明为读取表达式的精确值跨度才
 * 从扫描中排除；其余默认规则（sk- 凭据、Bearer、私钥块、URL userinfo）与全部定制清单
 * 在完整原始材料上运行，不因识别到语法就跳过独立可疑字节。Authorization 源串在此以字
 * 面量重复（policy.js → isolation.mjs 已有依赖边，反向引入成环），与
 * `KV_BARE_SOURCE` 同法由测试以独立冻结字面量钉住两侧逐字相等（互为漂移哨兵）。
 */
const EXEMPTABLE_PATTERN_SOURCES = new Set([KV_BARE_SOURCE, EXEMPTABLE_AUTH_SOURCE]);

/**
 * 为规格清单附加语法豁免标记（design §3.4.1）：与 originals 同下标对齐，生效清单含默认
 * 键值／Authorization 模式（源串逐字相等）时该项 `exemptable: true`。RegExp 配置值取其
 * source 比较——默认清单以字符串形态生效，RegExp 命中同源串同样豁免（同一形态语义）。
 * @param {{source: string, flags: string}[]} specs - 归一规格。
 * @param {unknown[]} originals - 对齐原值。
 * @returns {{source: string, flags: string, exemptable: boolean}[]} 带标记规格。
 */
function withExemptionMarks(specs, originals) {
  return specs.map((spec, index) => {
    const original = originals[index];
    const source = original instanceof RegExp ? original.source : (typeof original === 'string' ? original : '');
    return { ...spec, exemptable: EXEMPTABLE_PATTERN_SOURCES.has(source) };
  });
}

/**
 * 批量脱敏：整份清单在同一工作者内逐条目顺序执行（design §3.5.1「完整长消息可在同一工作
 * 者内顺序执行整份脱敏清单」），条目从不跨作业拆开；按输入界切分为多个作业时，任一作业
 * 失败只影响该作业内的条目，其余条目照常成功。工作者内单条材料超预留只让该条按稳定码
 * 失败，不牵连同批其余条目。返回行与输入行按次序对齐。条目可带
 * `language`（可信解释器标注；design §3.4.1 语法分支豁免）——工作者内先计算读取表达式
 * 证明跨度，可豁免默认模式的命中值区完整落在跨度内时保留原文，跨度随结果回传供边界
 * 歧义判定同口径豁免。`opts.separation` 为 true 时，边界歧义失败条目另附 `detail`
 * （整份产物／位置映射／证明跨度，见 redactAll 内注释）。
 * @param {object} params - 参数。
 * @param {{id: unknown, text: string, language?: string}[]} params.items - 待脱敏条目。
 * @param {readonly unknown[]} params.patterns - 配置清单。
 * @param {object} opts - 作业参数（`budgetMs`、`signal`、`meta`、可选 `separation`）。
 * @returns {Promise<{items: {id: unknown, ok: boolean, text?: string, code?: string, detail?: object}[]}>} 逐条目结果。
 */
export async function redactAll({ items, patterns }, opts) {
  const { specs, originals, skipped } = normalizePatternList(patterns);
  // 清单含静态不可执行项（送审清单编译核验）：任一规则不可执行即整批失败——逐条目按稳定码占位，
  // 下游换占位说明与 redaction-failed 降级标记（保留缺项、不按成功送原文），不静默跳过。
  if (skipped > 0) {
    return {
      items: items.map((item) => ({ id: item?.id, ok: false, code: ISOLATION_CODES.PATTERN_INVALID })),
    };
  }
  const markedSpecs = withExemptionMarks(specs, originals);
  // 边界歧义判定仅在生效清单含默认裸值口令键值模式时启用（design §3.2/§3.2.2）：
  // 自定义清单整体替换语义不变，不含默认 kv 源时不判。结构化条目（送审动作段的单行
  // JSON 参数渲染与五字段字符串）同判据判定、按条目处置（结构化条目同判据：命中条目走既有失败
  // 通道整条目换占位，五字段结构与其余条目不变）——不做通道级豁免。
  const kvActive = markedSpecs.some((spec) => spec?.source === KV_BARE_SOURCE);
  const results = new Map();
  const pending = [];
  for (const item of items) {
    const text = typeof item?.text === 'string' ? item.text : '';
    if (text.length === 0 || markedSpecs.length === 0) {
      // 空清单＝不派发脱敏作业（原文即送出面）：位置映射按恒等处理，供引文原文可追溯
      // 按同一原始区间核对；空文本无区间。
      results.set(item, {
        id: item?.id,
        ok: true,
        text,
        ...(markedSpecs.length === 0 && text.length > 0
          ? { map: [{ start: 0, end: text.length, oStart: 0 }] }
          : {}),
      });
      continue;
    }
    if (Buffer.byteLength(text, 'utf8') > ISOLATION_LIMITS.INPUT_MAX_BYTES) {
      results.set(item, { id: item.id, ok: false, code: ISOLATION_CODES.CAPACITY });
      continue;
    }
    pending.push(item);
  }
  const chunks = chunkByBytes(pending, (item) => item.text);
  // 与 scanDeny 同因：分块作业共享同一截止，逐块递减预算。
  const patternBytes = patternBytesOf(markedSpecs);
  const deadlineAt = Date.now() + (Number.isFinite(opts?.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : 0);
  for (const chunk of chunks) {
    const result = await runOneShot(
      {
        iso: 'redact',
        patterns: markedSpecs,
        items: chunk.map((item) => ({
          id: item.id,
          text: item.text,
          ...(typeof item?.language === 'string' ? { language: item.language } : {}),
        })),
      },
      {
        budgetMs: Math.max(0, deadlineAt - Date.now()),
        signal: opts?.signal,
        kind: 'redact',
        meta: { ...opts?.meta, op: 'redact', inputBytes: totalBytes(chunk, (item) => item.text), patternBytes, finalize: opts?.meta?.finalize === true },
      },
    );
    if (result.ok === true && Array.isArray(result.items)) {
      for (let index = 0; index < chunk.length; index += 1) {
        const out = result.items[index];
        // 单条材料容量失败由工作者逐条回报（design §3.5.1）：只该条按稳定码失败，同批其他
        // 条目照常走下面的成功路径，不把整批换成占位。
        if (out?.ok === false) {
          results.set(chunk[index], {
            id: out.id ?? chunk[index].id,
            ok: false,
            code: typeof out.code === 'string' ? out.code : ISOLATION_CODES.CRASH,
          });
          continue;
        }
        // 边界歧义后置改写（design §3.2.2 三形态）：判定基于**原文**（产物已遮值、无法据
        // 产物判定）；命中即丢弃脱敏产物、按稳定码失败——下游经既有 ok/code 通道整行换
        // 占位、行恒不完整。语法豁免跨度（design §3.4.1）由工作者回传，值区完整落在跨度
        // 内的键位同口径不判歧义。固定内置扫描器，不触共享正则与同步面 `redact()`（语
        // 义冻结）。
        // `opts.separation`（脱敏边界歧义按行隔离，opt-in）：失败结果另附 `detail`——整份脱敏
        // 产物、位置映射与证明跨度。产物对跨行规则是完整的（同一原文坐标一次变换），歧义
        // 只按行成立；调用方据此只把歧义行的产物投影换占位，其余行照常送达，不必逐行
        // 重新脱敏（那会让跨行命中在行通道消失）。未请求时不附：`text` 字段仍缺席，
        // 既有失败通道不会读到产物。
        if (kvActive && kvAmbiguityOf(chunk[index].text, out.spans)) {
          results.set(chunk[index], {
            id: out.id,
            ok: false,
            code: REDACTION_AMBIGUOUS,
            ...(opts?.separation === true
              ? {
                detail: {
                  text: out.text,
                  map: Array.isArray(out.map) ? out.map : null,
                  spans: Array.isArray(out.spans) ? out.spans : null,
                },
              }
              : {}),
          });
          continue;
        }
        results.set(chunk[index], {
          id: out.id,
          ok: true,
          text: out.text,
          // 位置映射（盲审高危误放返修）：送审文本保留区间 → 本条目输入文本区间。缺席或
          // 形态不符＝映射不可证，引用核验侧 fail-closed（不退回原文任意处子串匹配）。
          ...(Array.isArray(out.map) ? { map: out.map } : {}),
        });
      }
    } else {
      const code = result.ok === true ? ISOLATION_CODES.CRASH : result.code;
      for (const item of chunk) results.set(item, { id: item.id, ok: false, code });
    }
  }
  return { items: items.map((item) => results.get(item) ?? { id: item?.id, ok: false, code: ISOLATION_CODES.CRASH }) };
}

/**
 * 单文本脱敏便捷入口。
 * @param {string} text - 原文。
 * @param {readonly unknown[]} patterns - 配置清单。
 * @param {object} [opts] - 作业参数（`budgetMs`、`signal`、`meta`、`language`——语言标注
 *   经条目透传给工作者，参与 design §3.4.1 语法分支豁免）。
 * @returns {Promise<{ok: boolean, text?: string, code?: string}>} 结果。
 */
export async function redactText(text, patterns, opts) {
  const { items } = await redactAll(
    {
      items: [{ id: 0, text: typeof text === 'string' ? text : '', ...(typeof opts?.language === 'string' ? { language: opts.language } : {}) }],
      patterns,
    },
    opts,
  );
  return items[0];
}

/** 收尾界的每关联 id 输出预算（design §3.5.1：总 16 KiB；追踪表容量上界防长期漂移）。 */
const finalizeBudgets = new Map();
const FINALIZE_TRACK_MAX = 256;

/**
 * 已结算后的收尾脱敏：独立固定收尾界（每项 1 秒、每关联 id 总输出 16 KiB），共享同一隔离
 * 队列。预算耗尽、队满或清理失败返回稳定错误码；成功扣减该关联 id 的输出预算。
 * @param {string} text - 原文。
 * @param {readonly unknown[]} patterns - 配置清单。
 * @param {string} correlationId - 关联 id（审批实例）。
 * @returns {Promise<{ok: boolean, text?: string, code?: string}>} 结果。
 */
export async function finalizeRedact(text, patterns, correlationId) {
  if (typeof text !== 'string' || text.length === 0) return { ok: true, text: '' };
  const { specs } = normalizePatternList(patterns);
  if (specs.length === 0) return { ok: true, text };
  const byteLength = Buffer.byteLength(text, 'utf8');
  // 预算预检在派发之前：不运行任何配置正则即失败（防递归挂死）。
  const used = finalizeBudgets.get(correlationId) ?? 0;
  if (used + byteLength > ISOLATION_LIMITS.FINALIZE_TOTAL_BYTES || byteLength > ISOLATION_LIMITS.INPUT_MAX_BYTES) {
    return { ok: false, code: ISOLATION_CODES.FINALIZE_BUDGET };
  }
  const result = await redactText(text, patterns, {
    budgetMs: ISOLATION_LIMITS.FINALIZE_ITEM_MS,
    meta: { op: 'finalize-redact', inputBytes: byteLength, finalize: true, correlation: correlationId },
  });
  if (result.ok === true) {
    // 边界歧义无需在此二次判定：redactText→redactAll 已是唯一生效改写点（歧义行以
    // ok:false 返回，不进本成功分支、不扣输出预算——预算扣减次序保持不变）。
    finalizeBudgets.set(correlationId, used + Buffer.byteLength(result.text, 'utf8'));
    if (finalizeBudgets.size > FINALIZE_TRACK_MAX) finalizeBudgets.delete(finalizeBudgets.keys().next().value);
  }
  return result;
}

/**
 * 脱敏失败的固定占位（design §3.5.1：不返回原文、有界占位说明未取得材料）。
 * 占位是固定字面量拼稳定码，不再运行失败的配置正则。
 * @param {string} code - 稳定错误码。
 * @returns {string} 占位文本。
 */
export function redactionPlaceholder(code) {
  return `[redaction-unavailable:${code}]`;
}

/**
 * 通用工作者任务（glob 路径批次等既有 workerData 协议）：并入统一队列与时限语义；
 * 失败封套带稳定码与旧协议 `kind`（`timeout`／`cancelled`／`error`），供调用方文案分选。
 * @param {object} payload - workerData 载荷（含 `kind`）。
 * @param {object} [opts] - 作业参数（`budgetMs`、`signal`、`meta`）。
 * @returns {Promise<object>} 工作者结果或 `{ok:false, kind, code, message}`。
 */
export async function runWorkerTask(payload, opts = {}) {
  const result = await runOneShot(payload, { ...opts, kind: payload?.kind === 'glob' ? 'glob' : 'worker' });
  if (result.ok === true) return result;
  return wrapFailure(result.code);
}

/** 稳定码 → 旧协议失败封套（`kind` 供调用方文案分选）。 */
function wrapFailure(code) {
  if (code === ISOLATION_CODES.TIMEOUT) return { ok: false, kind: 'timeout', code, message: code };
  if (code === ISOLATION_CODES.CANCELLED) return { ok: false, kind: 'cancelled', code, message: code };
  return { ok: false, kind: 'error', code, message: typeof code === 'string' ? code : 'worker failure' };
}

/**
 * grep 会话（design §3.4 会话协议并入统一执行器）：init 携带候选与模式，工作者回 kept 计划
 * 后，供给回调逐候选绑定读取并发送 `grep-file`（在飞窗口 1），`end()` 结束并等最终结果。
 * 模式编译在工作者内完成：编译失败时计划带 `compileFailed` 稳定标记（无 kept），主线程
 * 据此回喂模式错误、不发送任何文件。时限覆盖整个会话（排队＋启动＋逐文件匹配＋复制），
 * 到点 terminate、取消即返；失败封套与 `runWorkerTask` 同形。
 * @param {object} init - `grep-init` 消息体。
 * @param {(plan: {kept: {rel: string, abs: string, index: number}[], capped: boolean,
 *   compileFailed: boolean},
 *   exchange: {isOpen: () => boolean,
 *     sendFile: (file: object) => Promise<{hitsTotal: number} | undefined>,
 *     end: () => void}) => Promise<void>} supply - 主线程内容供给回调。
 * @param {object} [opts] - 作业参数（`budgetMs`、`signal`、`meta`）。
 * @returns {Promise<object>} `{ok:true, hits, skippedLong}` 或失败封套。
 */
export function runSession(init, supply, opts = {}) {
  return runIsolatedJob({ ...opts, kind: 'grep-session' }, (worker, api) => new Promise((resolveTask, rejectTask) => {
    let waiter;
    // 位内存活作用域：供给回调与其 await 续体都经它包行——子作业豁免随本会话存续，
    // 会话终态（超时／取消／工作者退出，api.isLive()=false，单调不复活）后，迟到续体
    // 派发的子作业回到普通容量／排队语义（父会话终态后不再享有嵌套豁免）。
    const heldScope = { isAlive: () => api.isLive() };
    // 会话终态（时限/取消/工作者退出）时唤醒仍在等回执的供给方，防其永久挂起。
    api.onSettle(() => waiter?.());
    const post = (message) => {
      try {
        worker.postMessage(message);
      } catch {
        // 会话已终止（时限/取消先到）：丢弃迟到的发送；等待方由终态承接。
      }
    };
    worker.on('message', (message) => {
      if (message?.kind === 'grep-plan') {
        // 供给回调在位内上下文执行：回调内派发的正文／路径脱敏子作业经
        // heldContext 识别父位在场且存活，跳过排队立即执行——双会话并行时不再同池互锁。
        heldContext.run(heldScope, () => supply(
          { kept: message.kept ?? [], capped: message.capped === true, compileFailed: message.compileFailed === true },
          {
            isOpen: () => api.isLive(),
            sendFile: (file) => new Promise((resolveWait) => {
              waiter = resolveWait;
              post(file);
            }),
            end: () => post({ kind: 'grep-end' }),
          },
        )).catch(() => {
          // 供给异常不重复结算：会话已终态则无事可做，未终态由超时/工作者退出承接。
        });
        return;
      }
      if (message?.kind === 'grep-file-done') {
        // 回执唤醒供给链：在位内上下文 resolve——供给方 await 恢复后的续体
        //（下一候选的脱敏子作业）仍能识别父位在场（是否豁免按存活作用域即时判定）。
        heldContext.run(heldScope, () => waiter?.(message));
        waiter = undefined;
        return;
      }
      // 最终结果消息没有 kind 字段（{ok:true, hits, skippedLong, segmentedLong}），不得按 kind 守卫弹回。
      if (message?.ok === true) {
        resolveTask({
          ok: true,
          hits: message.hits ?? [],
          skippedLong: message.skippedLong ?? 0,
          segmentedLong: message.segmentedLong ?? 0,
        });
      } else if (message?.ok === false) rejectTask(ISOLATION_CODES.CRASH);
    });
    post(init);
  })).then(
    (result) => (result.ok === true ? result : wrapFailure(result.code)),
    (code) => wrapFailure(code),
  );
}

/**
 * 按字节预算切分条目（贪心装箱）：单条永不拆开；单条超界的条目已在上游按容量失败。
 * @param {T[]} entries - 条目。
 * @param {(entry: T) => string} textOf - 取条目文本。
 * @returns {T[][]} 作业分块。
 */
function chunkByBytes(entries, textOf) {
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(textOf(entry), 'utf8');
    if (currentBytes + bytes > ISOLATION_LIMITS.INPUT_MAX_BYTES && current.length > 0) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 条目集的总字节数。 */
function totalBytes(entries, textOf) {
  let sum = 0;
  for (const entry of entries) sum += Buffer.byteLength(textOf(entry), 'utf8');
  return sum;
}

/**
 * 结算记录的输出字节观测（design §3.6：隔离作业输出容量经计量可观测）：redact 类结果取
 * 逐条目脱敏后正文字节之和；其余形态（scan 命中标记、glob 批次等）无正文输出，计 0。
 * @param {object} value - 作业结果。
 * @returns {number} 输出字节。
 */
function outputBytesOf(value) {
  if (value?.ok !== true || Array.isArray(value.items) !== true) return 0;
  let sum = 0;
  for (const item of value.items) {
    if (typeof item?.text === 'string') sum += Buffer.byteLength(item.text, 'utf8');
  }
  return sum;
}

/** 清单规格的总模式字节（派发与结算记录的模式长度观测，§3.5.1 资源类别之一）。 */
function patternBytesOf(specs) {
  let sum = 0;
  for (const spec of specs) sum += Buffer.byteLength(spec?.source ?? '', 'utf8');
  return sum;
}
