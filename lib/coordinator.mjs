/**
 * dsh-approve-for-me — 跨配置代次的进程协调域（design §5.1.1）。
 *
 * 进程注册表登记在 `globalThis` 上以插件自有 `Symbol.for` 键定位（拟议内部结构，不是宿主
 * API）：模块重载只取回不覆盖，注册表身份和版本不兼容时拒绝并清楚报告，不用另一个键开新
 * 窗口。注册表按宿主根对象及实际审批服务对象用 WeakMap 索引协调域；审批服务对象更换时先
 * 关闭并清理旧域、等待其占位退出，新域不绕过仍在运行的旧域直接启动；同一审批域的重复插件
 * 挂载只允许一个配置所有者，冲突挂载显示不可用。注册表只保存普通数据／函数及代次 token，
 * 不向宿主会话写事件、不修改宿主服务方法。
 *
 * 每个协调域持有一份调度核心（三窗计数、队列与冷却跨代共用，design §5.1.1「协调器存续、
 * 代次门面替换」）、域级审批卡状态与人工应答通道（design §5.1.1「人工应答可寻址旧请求」：
 * 重建各代次共用同一实例，新代 answerPending 仍可寻址旧代登记），与按存储根登记的唯一
 * trace 存储租约（design §8.3：根唯一性按实际目录身份
 * 判定——realpath＋stat 身份归并别名，不存在根按已核实父目录身份占用；退役代次的请求全部
 * 落定后回收其登记与闭包引用，不随域长存）。每条请求在开始装配时
 * 登记稳定 requestId，持有配置快照、原中止信号、绝对截止、排队结算守卫与资源清理函数；取得
 * 许可时经占位回调取得一次性 token，三窗计数在任务真正结束或已确认停止后才释放。生命周期
 * 事件表六行语义（design §5.1.1）由 `mount`／`retire`／`commit`／`publish`／`stop` 落实：
 * 重建暂停发放并保留在飞占位与排队计时；新代成功原子替换所有者并单一 drain 重判定；新代
 * 失败保持暂停、状态明确不可用；多次重建时代次 token 不匹配的发布与重复释放忽略；真实停用、
 * 卸载、依赖丢失或宿主退出按插件停止故障拒绝（原取消已到仍 cancelled）、中止在飞、撤卡、
 * 安全 flush，清理完成才删除注册表。`successorCommitted` 是「预告不等于重建」宽限仲裁的
 * 只读探针（design §5.1.1「预告不等于重建」段）：判定是否存在晚于本代挂载的已 commit 所有者。
 * @module dsh-approve-for-me/coordinator
 */

import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve as resolvePath, sep } from 'node:path';

import { adoptSchedulerFacade, createSchedulerCore } from './scheduler.js';
import { createHumanChannel } from './human-channel.js';
import { createPendingState } from './pending-state.js';


/** 进程注册表在 `globalThis` 上的定位键（`Symbol.for`：模块重载后取回同一注册表）。 */
export const REGISTRY_KEY = Symbol.for('dsh-approve-for-me/coordinator');

/** 注册表结构版本：不兼容时拒绝并报告，不用另一个 Symbol 键开新窗口。 */
export const REGISTRY_VERSION = 1;

/**
 * 取进程注册表：在场且版本兼容即取回（模块重载不覆盖）；不在场才创建；版本不兼容时抛错。
 * @returns {{version: number, seq: number, absentServiceKey: object,
 *   byHostRoot: WeakMap<object, {domains: Set<object>, byService: WeakMap<object, object>}>,
 *   byApprovalService: WeakMap<object, object>,
 *   byStorageRoot: Map<string, {root: string, fold: string, key: string, kind: string,
 *     store: object, domain: object, leases: number}>,
 *   byStorageIdentity: Map<string, object>}} 注册表。
 */
export function processRegistry() {
  const existing = globalThis[REGISTRY_KEY];
  if (existing !== undefined) {
    if (existing?.version === REGISTRY_VERSION) return existing;
    throw new Error(
      `approve-for-me: 进程注册表版本不兼容（期望 ${REGISTRY_VERSION}，在场 ${String(existing?.version)}）` +
        '；拒绝开新窗口，请重启宿主进程',
    );
  }
  const registry = {
    version: REGISTRY_VERSION,
    seq: 0,
    /** 宿主未提供审批服务对象时的域索引键（每进程一个，存于注册表以跨模块重载稳定）。 */
    absentServiceKey: {},
    /** 宿主根对象 → 域持有者（按审批服务对象再索引，并保活域集合以发现服务对象更换）。 */
    byHostRoot: new WeakMap(),
    /** 审批服务对象 → 协调域（反向索引）。 */
    byApprovalService: new WeakMap(),
    /**
     * 调用方根字符串 → 租约登记（design §8.3 唯一写入所有者；同一实际目录的多个别名拼写可
     * 各占一个字符串键并指向同一登记，清理时按登记值删除全部键；全释放后删除）。
     */
    byStorageRoot: new Map(),
    /**
     * 实际目录身份键 → 租约登记（design §8.3 实体根归并）：已存在根取 stat 身份（dev/ino），
     * 不存在根取已核实父目录身份＋剩余路径；两种拼写、链接别名或末尾点段经身份键归并到同一
     * 登记而非另开写者。旧版本登记的条目在首次使用时由 `ensureStorageIdentityIndex` 补建。
     */
    byStorageIdentity: new Map(),
  };
  globalThis[REGISTRY_KEY] = registry;
  return registry;
}

/**
 * 只读查询协调域（RPC 读回与诊断用）：不创建、不停止。
 * @param {object} hostRoot - 宿主根对象。
 * @param {object} [approvalService] - 实际审批服务对象。
 * @returns {object | undefined} 协调域；未登记为 `undefined`。
 */
export function domainOf(hostRoot, approvalService) {
  const registry = processRegistry();
  const holder = registry.byHostRoot.get(hostRoot);
  if (holder === undefined) return undefined;
  return holder.byService.get(approvalService ?? registry.absentServiceKey);
}

/**
 * 取得或创建协调域。审批服务对象更换（同宿主根下出现新服务对象）时先对旧域执行真实停止，
 * 新域在前任占位退出前保持发放暂停——新域不能绕过仍在运行的旧域直接启动任务。
 * @param {object} hostRoot - 宿主根对象（索引键；null 或非对象抛错）。
 * @param {object} [approvalService] - 实际审批服务对象（索引键）。
 * @param {{now?: () => number}} [deps] - 时钟注入点。
 * @returns {object} 协调域（见 `createDomain` 返回的接口）。
 */
export function acquireDomain(hostRoot, approvalService, deps = {}) {
  const registry = processRegistry();
  if (hostRoot === null || typeof hostRoot !== 'object') {
    throw new Error('approve-for-me: 宿主根对象缺失，无法定位协调域');
  }
  let holder = registry.byHostRoot.get(hostRoot);
  if (holder === undefined) {
    holder = { domains: new Set(), byService: new WeakMap() };
    registry.byHostRoot.set(hostRoot, holder);
  }
  const serviceKey = approvalService ?? registry.absentServiceKey;
  const existing = holder.byService.get(serviceKey);
  // 已完成清理（stopped）的域在停止收尾时已从索引移除；在场域直接复用（跨代同域）。
  if (existing !== undefined) return existing;

  // 审批服务对象更换：关闭并清理旧域，等待其占位退出（design §5.1.1）。
  let predecessor;
  for (const other of holder.domains) {
    if (other.status().state === 'stopped' || other.status().state === 'stopping') continue;
    predecessor = other;
    break;
  }
  const domain = createDomain({
    registry,
    hostRoot,
    serviceKey,
    hasApprovalService: approvalService !== undefined,
    predecessor,
    now: deps.now,
  });
  holder.domains.add(domain);
  holder.byService.set(serviceKey, domain);
  if (approvalService !== undefined) registry.byApprovalService.set(approvalService, domain);
  if (predecessor !== undefined) {
    predecessor
      .stop('service-replaced')
      .then(() => domain.clearPredecessor())
      .catch(() => domain.clearPredecessor());
  }
  return domain;
}

/**
 * 创建协调域（经 `acquireDomain` 使用；直接调用只用于测试隔离）。
 * @param {object} setup - `{ registry, hostRoot, serviceKey, hasApprovalService, predecessor?, now? }`。
 * @returns {object} 协调域：`mount`／`registerRequest`／`acquireTraceStore`／`onStop`／`stop`／
 *   `stopPromise`／`settled`／`clearPredecessor`／`successorCommitted`／`status`。
 */
export function createDomain(setup) {
  const registry = setup.registry;
  const hostRoot = setup.hostRoot;
  const serviceKey = setup.serviceKey;
  const now = setup.now ?? (() => Date.now());
  registry.seq += 1;
  const id = `domain-${registry.seq}`;

  /** 调度核心：三窗计数、队列与冷却的唯一状态（协调器存续，代次门面替换）。 */
  const core = createSchedulerCore({ now });
  /**
   * 域级审批卡状态与人工应答通道（design §5.1.1「人工应答可寻址旧请求」）：与核心同一份、
   * 随域创建——普通重建各代次取得同一实例（mount 句柄携带），新代 `answerPending` 仍可
   * 寻址旧代登记的等待请求，人工卡不随代次丢失；真实停止经请求租约清理撤卡并释放登记
   * （gate 收尾与租约清理两处幂等），retire 不触碰。进程重启随进程内存清空。
   */
  const pendingState = createPendingState({ now });
  const humanChannel = createHumanChannel();
  /** 域读取器：始终取当前所有者的并发分节——旧代读取器在新代 commit 后自然失效。 */
  let owner;
  core.setReader(() => {
    if (owner === undefined || typeof owner.readConcurrency !== 'function') return {};
    try {
      return owner.readConcurrency() ?? {};
    } catch {
      return {};
    }
  });

  /** requestId → 请求租约（design §5.1.1 请求登记）。 */
  const requests = new Map();
  /** 代次 token → 代次登记（facade／traceLease／请求计数／退役标记）。 */
  const generations = new Map();
  /** 域级停止清理（监听解除等；在全部请求租约落定、安全 flush 之后执行）。 */
  const stopCleanups = [];
  /** 请求全部落定的等待者。 */
  const settleWaiters = [];
  let requestSeq = 0;
  /** 挂载序号（单调递增；代次登记回收后不回退，不以会回落的 generations.size 充当）。 */
  let mountSeq = 0;
  /** 最近一次 mount 且未退役的代次（commit 的资格检查依据）。 */
  let pendingGen;
  /** 服务对象更换时等待退出的前任域。 */
  let predecessor = setup.predecessor;
  /** active｜rebuilding｜unconfirmed｜stopping｜stopped。 */
  let state = 'active';
  /** ''＝未停止；'stopping'｜'stopped'。 */
  let stopPhase = '';
  let stopPromise = Promise.resolve();
  /** 本域的 trace 存储租约登记（按存储根唯一；design §8.3）。 */
  let traceEntry;
  /**
   * 存储根切换中（design §8.3 存储根变更行）：换根请求到达即暂停新审批接管的启动，旧根
   * 请求由原守卫／截止结算；旧根租约排空并安全 flush 后清登记并恢复发放，其后才能取得
   * 新根租约。根切回原根（或 flush 失败不完成切换）时保持原根服务。
   */
  let rootSwitching = false;
  let rootSwitchFinalizing = false;

  if (predecessor !== undefined) core.pause('plugin-unavailable');

  const activeCount = (token) => {
    const gen = generations.get(token);
    return gen === undefined ? 0 : gen.active;
  };

  /** 请求全部落定后唤醒等待者。 */
  function wakeSettleWaiters() {
    if (requests.size > 0) return;
    while (settleWaiters.length > 0) settleWaiters.shift()();
  }

  /**
   * 恢复发放并保住根切换暂停（design §8.3）：交接／前任退净等恢复点只解除各自的暂停原因，
   * 根切换期间新审批接管的启动仍暂停，直到旧根租约排空并安全 flush 后由切换收尾恢复。
   * 恢复点不放水：根切换期间只把暂停原因归一为 `'storage-root-changed'`（`setPause`
   * 置／换原因、绝不 drain）——若先 `resume()` 再 `pause()`，resume 触发的 drain 会在
   * 暂停落位前放行排队项，被放出的审查可持旧根租约触发整根回退。无根切换时正常
   * `resume()` 并重判定。
   */
  function resumeWithRootSwitch() {
    if (rootSwitching && stopPhase === '') {
      core.setPause('storage-root-changed');
      return;
    }
    core.resume();
  }

  /**
   * 退役代次的请求全部落定后释放其门面与 trace 租约并回收登记（design §5.1.1「无旧代租约
   * 时删除旧代闭包」）：删除 generations 条目并清 spec／facade／traceLease 强引用，旧配置
   * 读取器闭包不随域长存。条目回收后「当前代」判据由 owner 记录承担、后继仲裁由单调挂载
   * 序号承担；已回收代次的 `successorCommitted` 查询按「无本代登记」口径处理。
   */
  function maybeReleaseGeneration(token) {
    const gen = generations.get(token);
    if (gen === undefined || gen.released || gen.retired !== true) return;
    if (gen.active > 0) return;
    gen.released = true;
    gen.traceLease?.release?.();
    gen.spec = undefined;
    gen.facade = undefined;
    gen.traceLease = undefined;
    generations.delete(token);
  }

  /**
   * 挂载一个配置代次（design §5.1.1「同域重复挂载只允许一个配置所有者」）。
   * @param {{readConcurrency?: () => object, readConfig?: () => object, breaker?: object}} [spec] - 本代
   *   的并发读取器、生效配置读取器（供跨代共享消费面按消费时点取当前所有者的清单，跨代脱敏读取器口径）
   *   与冷却阈值。
   * @returns {{ok: boolean, token?: string, facade?: object, pending?: object, humanChannel?: object,
   *   reason?: string, ownerToken?: string, commit?: Function, publish?: Function, retire?: Function,
   *   isCurrent?: Function, attachTraceLease?: Function}} 代次句柄（`pending`／`humanChannel`
   *   为域级状态实例——各代次同一份，design §5.1.1 人工应答可寻址旧请求）；`ok=false` 时附
   *   `reason`（`duplicate-owner`＝现役所有者在场的冲突挂载；`domain-stopping`／`domain-stopped`）。
   */
  function mount(spec = {}) {
    if (stopPhase === 'stopping') return { ok: false, reason: 'domain-stopping' };
    if (stopPhase === 'stopped') return { ok: false, reason: 'domain-stopped' };
    if (owner !== undefined && owner.retired !== true) {
      return { ok: false, reason: 'duplicate-owner', ownerToken: owner.token };
    }
    mountSeq += 1;
    const token = `${id}:gen-${mountSeq}:${randomId()}`;
    const facade = adoptSchedulerFacade(core);
    const gen = {
      token,
      /** 挂载序（mountSeq 单调递增，代次回收后不回退）：successorCommitted 据此区分后继与前任残留。 */
      index: mountSeq,
      facade,
      spec,
      retired: false,
      released: false,
      committed: false,
      active: 0,
      traceLease: undefined,
    };
    generations.set(token, gen);
    pendingGen = gen;
    if (predecessor !== undefined) core.pause('plugin-unavailable');
    return {
      ok: true,
      token,
      facade,
      /** 域级审批卡状态与人工应答通道（design §5.1.1）：各代次同一实例（域持有实体）。 */
      pending: pendingState,
      humanChannel,
      /** 新代装配成功：原子替换唯一配置所有者，发布完整现值并单一 drain 重判定。 */
      commit() {
        if (gen.committed) return { ok: false, reason: 'stale-generation' };
        if (stopPhase === 'stopping') return { ok: false, reason: 'domain-stopping' };
        if (stopPhase === 'stopped') return { ok: false, reason: 'domain-stopped' };
        if (pendingGen !== gen) return { ok: false, reason: 'stale-generation' };
        gen.committed = true;
        owner = { token, retired: false, readConcurrency: spec.readConcurrency, readConfig: spec.readConfig };
        core.setThresholds(spec.breaker ?? {});
        if (predecessor === undefined) {
          resumeWithRootSwitch();
          state = 'active';
          core.reevaluate();
        } else {
          state = 'rebuilding';
        }
        return { ok: true };
      },
      /**
       * 发布校验后的现值（volatile 容量变化路径）：代次 token 不匹配的发布被忽略；
       * core 暂停期间（重建等待或存储根切换收尾）不重判定，恢复时由单一 drain 覆盖。
       */
      publish() {
        if (stopPhase !== '') return { ok: false, reason: stopPhase === 'stopped' ? 'domain-stopped' : 'domain-stopping' };
        if (owner?.token !== token || owner.retired === true) return { ok: false, reason: 'stale-token' };
        if (core.paused === undefined && !core.stopped) core.reevaluate();
        return { ok: true };
      },
      /** 旧代退役（design §5.1.1 第 2 行）：关闭新请求入口、暂停发放；幂等。 */
      retire() {
        if (gen.retired) return;
        gen.retired = true;
        facade.close();
        if (stopPhase !== '') return;
        if (owner !== undefined && owner.token === token) {
          owner.retired = true;
          core.pause('plugin-unavailable');
          state = 'rebuilding';
        } else if (pendingGen === gen) {
          // 挂载后未交接即退役：交接未确认——保持暂停、状态明确不可用（第 4 行）。
          core.pause('plugin-unavailable');
          state = 'unconfirmed';
        }
        maybeReleaseGeneration(token);
      },
      /** 是否当前唯一配置所有者。 */
      isCurrent() {
        return owner?.token === token && owner.retired !== true;
      },
      /** 登记本代取得的 trace 存储租约（本代请求全部落定并退役后释放）。 */
      attachTraceLease(lease) {
        if (gen.traceLease !== undefined) return;
        if (gen.released) {
          // 迟到登记（代次资源已结清）：立即归还，不留无主租约。
          lease?.release?.();
          return;
        }
        gen.traceLease = lease;
        if (gen.retired && gen.active === 0) {
          gen.released = true;
          gen.traceLease.release?.();
          gen.traceLease = undefined;
        }
      },
    };
  }

  /**
   * 登记一条请求（开始装配时；design §5.1.1 请求登记）。
   * @param {{requestId?: string, generation?: string, signal?: AbortSignal, deadlineAt?: number,
   *   snapshot?: object, abortRequest?: () => void}} [entry] - 稳定请求 id、所属代次 token、
   * 原中止信号、绝对截止、配置快照与中止口径（真实停止时由域调用；宿主信号不可外部中止，
   * 由登记方提供自有控制器的中止入口）。
   * @returns {object | null} 请求租约；域已停止时为 `null`。租约提供
   *   `takePlaceholder(token)`（一次性占位登记）、`addCleanup(fn)`（撤卡／释放监听等资源清理）、
   *   `attachBudget(budget)`、`finish(reason)`（结算守卫：恰执行一次）与只读的
   *   `requestId`／`snapshot`／`deadlineAt`／`createdAt`／`placeholder`／`cancelled`。
   */
  function registerRequest(entry = {}) {
    if (stopPhase !== '') return null;
    const requestId =
      typeof entry.requestId === 'string' && entry.requestId.length > 0
        ? entry.requestId
        : `${id}:req-${(requestSeq += 1)}`;
    const genToken = typeof entry.generation === 'string' ? entry.generation : pendingGen?.token;
    const gen = genToken !== undefined ? generations.get(genToken) : undefined;
    if (gen !== undefined) gen.active += 1;
    let placeholder;
    let finished = false;
    let requestSettled = false;
    let taskExited = false;
    const cleanups = [];
    /** 收尾执行体：清理＋释放占位＋删除登记＋代次计数回收＋唤醒等待者；恰一次（finished 守卫）。 */
    const runFinishPart = () => {
      detachLeaseAbort();
      const pending = cleanups.splice(0, cleanups.length);
      for (const fn of pending) {
        try {
          fn();
        } catch { /* 清理函数自身失败不阻塞其余清理。 */ }
      }
      if (placeholder !== undefined && placeholder.released !== true) placeholder.release();
      requests.delete(requestId);
      if (gen !== undefined && gen.active > 0) gen.active -= 1;
      maybeReleaseGeneration(genToken);
      wakeSettleWaiters();
    };
    const lease = {
      requestId,
      generation: genToken,
      snapshot: entry.snapshot,
      signal: entry.signal,
      abortRequest: typeof entry.abortRequest === 'function' ? entry.abortRequest : undefined,
      deadlineAt: Number.isFinite(entry.deadlineAt) ? entry.deadlineAt : undefined,
      createdAt: now(),
      cancelled: false,
      get placeholder() {
        return placeholder;
      },
      takePlaceholder(token) {
        if (finished || placeholder !== undefined) return;
        placeholder = token;
      },
      addCleanup(fn) {
        if (typeof fn !== 'function') return;
        if (finished) {
          try {
            fn();
          } catch { /* 清理函数自身失败不阻塞收尾。 */ }
          return;
        }
        cleanups.push(fn);
      },
      attachBudget(budget) {
        if (finished) return;
        lease.budget = budget;
      },
      /**
       * 结算守卫（请求终态且任务退出，design §5.1.1）：占位释放、清理执行、request 登记
       * 删除与代次计数回收在「请求级收尾（settle）」与「任务退出（workExited）」双点到齐
       * 后恰一次执行——仅先返回审批结果而任务（模型流）未退出时不提早释放（三窗计数不
       * 越界）；任务先退出而人工等待仍在收尾时清理不提早执行（撤卡与人工通道释放随请求
       * 结算）。finish 直接置双点并执行（直调契约与停止路径的最后承接入口）。
       */
      finish(reason) {
        if (finished) return false;
        finished = true;
        requestSettled = true;
        taskExited = true;
        runFinishPart();
        return true;
      },
      /** 请求终态点（design §5.1.1）：gate 请求级收尾通知到达——人工等待、通知与结算记录
       *  全部落定。只标记；任务已先退出时与该点汇合立即执行收尾。 */
      settle() {
        requestSettled = true;
        if (finished || !taskExited) return false;
        finished = true;
        runFinishPart();
        return true;
      },
      /** 任务退出点（design §5.1.1）：审查任务体（含模型流退净）结束。只标记；请求终态
       *  已先到达时与该点汇合立即执行收尾。 */
      workExited() {
        taskExited = true;
        if (finished || !requestSettled) return false;
        finished = true;
        runFinishPart();
        return true;
      },
      /** 停止路径先撤卡：清理函数立即执行一次（finish 再调用为空集）。 */
      runCleanups() {
        const pending = cleanups.splice(0, cleanups.length);
        for (const fn of pending) {
          try {
            fn();
          } catch { /* 清理函数自身失败不阻塞其余清理。 */ }
        }
      },
    };
    // 原始取消监听（design §5.1.1「原 AbortController／监听」）：记录取消时点，供
    // 「原取消已先到仍 cancelled」的口径核对；挂接异常不阻塞登记。
    lease.onAbort = () => {
      lease.cancelled = true;
    };
    function detachLeaseAbort() {
      try {
        entry.signal?.removeEventListener?.('abort', lease.onAbort);
      } catch { /* 摘除失败不影响结算。 */ }
    }
    try {
      entry.signal?.addEventListener?.('abort', lease.onAbort, { once: true });
    } catch { /* 信号对象不可监听时只保留其余登记。 */ }
    requests.set(requestId, lease);
    return lease;
  }

  /**
   * 取 trace 存储租约（design §8.3「跨代唯一存储」）：同一审批域全部代次取得同一存储根的
   * 同一实例——会话窗口、写队列、轮转、清扫、保护登记与未持久化状态不按代次复制；进程注册表
   * 按存储根登记唯一写入所有者，不能仅按审批域创建 provider。
   *
   * 根的唯一性按实际目录身份判定（design §8.3「跨代唯一存储」段）：规范绝对路径（平台大小写
   * 折算）＋实际目录身份（realpath 解析链接后 stat 的 dev/ino 组合）；根尚不存在时以已核实
   * 父目录身份＋剩余路径登记创建占用（待定占用）；占用路径实体化后，由下一次存储申请把待定
   * 占用提升为实体身份并归并别名（design §8.3「实体化提升与占用归并」段）——申请解析出实体
   * 身份且两级查找未命中时，按登记字符串重解析待定占用并提升首个一致者，不依赖原所有者再次
   * 以其原字符串申请。两种拼写、末尾点段或链接别名
   * 经身份键归并到既有登记——同实际目录的第二域不得打开写者；同一路径身份变化（根被替换或
   * 消失）时停止该根新写入并显示 `storage-root-unverified`，不退回字符串键另建存储。
   * @param {{root: string, factory: () => object}} request - 存储根（调用方字符串；内部归并按
   *   实际目录身份）与存储工厂。
   * @returns {{ok: boolean, store: object, created?: boolean, lease?: {release: () => boolean},
   *   reason?: string}} 租约结果。`storage-owner-conflict`＝根已被其他域占用（第二域不得打开
   *   写者或混读旧域记录，返回不落盘的降级替身）；`storage-root-changed`＝本域已持有另一根的
   *   租约（不静默把旧请求写到新根：暂停新审批接管的启动、返回原实例继续服务，旧根租约
   *   排空并安全 flush 后清登记，其后新根才能取得租约）；`storage-root-unverified`＝根缺失、
   *   身份不可证（如根位置是文件、stat 不可执行）或已登记根的身份已变化（重名替换）。
   */
  function acquireTraceStore(request = {}) {
    const root = typeof request.root === 'string' && request.root.length > 0 ? request.root : undefined;
    if (root === undefined) {
      return { ok: false, reason: 'storage-root-unverified', store: deadStore('(unverified)') };
    }
    ensureStorageIdentityIndex(registry);
    const resolved = resolveStorageIdentity(root);
    if (resolved.status === 'unverified') {
      // 身份不可证：不开新写者，不退回字符串键另建存储（design §8.3）。
      return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
    }
    // 实体归并：同实际目录的别名拼写经身份键命中同一登记；字符串键回退兼容旧登记。
    let entry = registry.byStorageIdentity.get(resolved.key);
    if (entry === undefined) entry = registry.byStorageRoot.get(root);
    // 占用归并（design §8.3「实体化提升与占用归并」）：本次申请解析出实体身份且实体键、
    // 申请字符串两级查找均未命中——典型形态是待定占用登记的根已被首写实体化，登记仍挂在
    // 待定键上。把待定占用登记逐条按其登记字符串重新解析，重解析得到与本次申请一致的实体
    // 键时立即提升该登记：身份键由待定键替换为实体键，指向该登记的全部字符串别名键保留
    // （清理仍按登记值删除全部键），首次成功提升后即停。提升后的登记由下方既有判定处置
    // （占用域检查、根变更检查、复用返回、别名键补登记），不新增返回分支——占用域不同报告
    // storage-owner-conflict，同一域取得同一 store 租约，别名申请者不因此开出第二写者，
    // 原所有者也无须再以其原字符串申请。
    if (entry === undefined && resolved.status === 'entity') {
      for (const pending of registry.byStorageIdentity.values()) {
        if (pending.kind !== 'pending') continue;
        const again = resolveStorageIdentity(pending.root);
        if (again.status !== 'entity' || again.key !== resolved.key) {
          // 不可证／仍为待定／得到不同身份（链接拓扑在登记后变化或外部进程在申请间隙改动
          // 目录）：不归并、不改判任何登记——待定登记保持原状，由其所有者域的下一次申请按
          // 既有分支（提升或根已变化）处理。
          continue;
        }
        // 防御性占用检查（停走规则下不可达）：一级查找已确认该实体键空闲、循环又在首次成功
        // 提升后即停，到达即说明未来重构破坏了「一级查找先行」的不变量——保守处置，不覆盖
        // 既有登记：占用域不同按冲突报告，属本域时按身份不可核验处置，均不开新写者。检查先
        // 于删除旧键：保守返回不得让待定登记脱离身份索引。
        const occupant = registry.byStorageIdentity.get(again.key);
        if (occupant !== undefined) {
          if (occupant.domain !== self) {
            return { ok: false, reason: 'storage-owner-conflict', store: deadStore(root) };
          }
          return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
        }
        registry.byStorageIdentity.delete(pending.key);
        pending.key = again.key;
        pending.kind = 'entity';
        pending.fold = again.fold;
        registry.byStorageIdentity.set(pending.key, pending);
        entry = pending;
        break;
      }
    }
    if (entry !== undefined && entry.key !== undefined && entry.key !== resolved.key) {
      // 根替换复核：登记为父占用而根现已实体化（目录已创建）→ 补全实体身份后归并；其余身份
      // 不一致（重名替换、根消失回退父占用）→ 根已变化，停止该根新写入。
      const promoted = entry.kind === 'pending' && resolved.status === 'entity';
      if (!promoted) {
        return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
      }
      registry.byStorageIdentity.delete(entry.key);
      entry.key = resolved.key;
      entry.kind = 'entity';
      entry.fold = resolved.fold;
      registry.byStorageIdentity.set(entry.key, entry);
    } else if (entry !== undefined && entry.key === undefined) {
      // 旧版本登记（无身份索引）：按当前解析补全，此后别名可归并。
      entry.key = resolved.key;
      entry.kind = resolved.status;
      entry.fold = resolved.fold;
      registry.byStorageIdentity.set(entry.key, entry);
    }
    if (entry !== undefined && entry.domain !== self) {
      return { ok: false, reason: 'storage-owner-conflict', store: deadStore(root) };
    }
    if (traceEntry !== undefined && traceEntry !== entry) {
      // 存储根变更（design §8.3）：不静默把旧请求写到新根——暂停新审批接管的启动，旧根请求
      // 由原守卫／截止结算、租约排空并安全 flush 后清登记；目标根被占用时上方已按冲突报告，
      // 不完成切换也不另起并写存储。归并后的同一实际根不在此列（别名不构成换根）。
      // setPause 置换而非首按生效：重叠案（前任 retire 留下的 'plugin-unavailable' 暂停
      // 叠加根切换）同样归一为 'storage-root-changed'，保证下方根切回守卫与 finalize 守卫
      // 按原因字符串可靠命中；置／换原因不 drain，无发放窗口。
      if (rootSwitching !== true && stopPhase === '') {
        rootSwitching = true;
        core.setPause('storage-root-changed');
      }
      return { ok: false, reason: 'storage-root-changed', store: traceEntry.store };
    }
    if (entry !== undefined) {
      if (rootSwitching === true) {
        // 根切回原根：切换作废——旧根继续服务；暂停只因根切换而设时随之恢复（其他暂停原因
        //（重建等待、交接未确认）由各自路径解除）。
        rootSwitching = false;
        if (stopPhase === '' && core.paused === 'storage-root-changed') core.resume();
      }
      entry.leases += 1;
      // 别名键补登记：同一实际目录的不同拼写共用同一登记，清理时按登记值删除全部键。
      registry.byStorageRoot.set(root, entry);
      return { ok: true, created: false, store: entry.store, lease: leaseOf(entry) };
    }
    const store = typeof request.factory === 'function' ? request.factory() : undefined;
    if (store === undefined) {
      return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
    }
    const created = {
      root,
      fold: resolved.fold,
      key: resolved.key,
      kind: resolved.status,
      store,
      domain: self,
      leases: 1,
    };
    registry.byStorageRoot.set(root, created);
    registry.byStorageIdentity.set(created.key, created);
    traceEntry = created;
    return { ok: true, created: true, store, lease: leaseOf(created) };
  }

  /**
   * 存储根切换收尾（design §8.3）：旧根租约排空后执行——安全 flush 旧根、注销旧根登记并清
   * traceEntry，其后新根才能取得租约；恢复因根切换而设的发放暂停。flush 失败不完成切换：
   * 旧根登记与暂停保持（继续按原根服务、状态可见），实例保留未持久化状态。
   */
  async function finalizeStorageRootSwitch() {
    const entry = traceEntry;
    if (entry === undefined || rootSwitchFinalizing) return;
    rootSwitchFinalizing = true;
    try {
      await entry.store.flush?.();
      if (traceEntry === entry && entry.leases <= 0) {
        dropStorageEntry(registry, entry);
        traceEntry = undefined;
        rootSwitching = false;
      }
    } catch {
      // flush 失败：不完成切换——旧根登记保留、暂停维持，明确不可用。
    } finally {
      rootSwitchFinalizing = false;
    }
    if (rootSwitching !== true && stopPhase === '' && core.paused === 'storage-root-changed') {
      core.resume();
    }
  }

  /**
   * 构造租约释放句柄：租约计数归零时——域已完整停止则从注册表注销存储根；根切换中则触发
   * 切换收尾（排空 → 安全 flush → 清登记 → 恢复发放）。正常运行期间旧代释放后仍有新代租约
   * 持有同一实例，不关闭仍有新代租约的存储。
   */
  function leaseOf(entry) {
    let done = false;
    return {
      release() {
        if (done) return false;
        done = true;
        entry.leases -= 1;
        if (entry.leases <= 0 && stopPhase === 'stopped') {
          dropStorageEntry(registry, entry);
        } else if (
          entry.leases <= 0 && rootSwitching === true && entry === traceEntry && stopPhase === ''
        ) {
          void finalizeStorageRootSwitch();
        }
        return true;
      },
    };
  }

  /**
   * 域级停止清理登记（监听解除等）：在全部请求租约落定与安全 flush 之后执行。
   * @param {() => void | Promise<void>} fn - 清理函数。
   * @returns {void}
   */
  function onStop(fn) {
    if (typeof fn === 'function') stopCleanups.push(fn);
  }

  /**
   * 等待全部请求租约落定（不含停止收尾；测试与前任等待用）。
   * @returns {Promise<void>} 完成即止。
   */
  function settled() {
    if (requests.size === 0) return Promise.resolve();
    return new Promise((resolvePromise) => {
      settleWaiters.push(resolvePromise);
    });
  }

  /** 前任域停止收尾完成：解除发放暂停并单一 drain（若有已 commit 的所有者）。 */
  function clearPredecessor() {
    if (predecessor === undefined) return;
    predecessor = undefined;
    if (stopPhase === '' && owner !== undefined) {
      resumeWithRootSwitch();
      state = 'active';
      core.reevaluate();
    }
  }

  /** 从注册表索引移除本域（仅在停止收尾的最后执行）。 */
  function removeFromRegistry() {
    const holder = registry.byHostRoot.get(hostRoot);
    if (holder !== undefined) {
      holder.domains.delete(self);
      holder.byService.delete(serviceKey);
      if (holder.domains.size === 0) registry.byHostRoot.delete(hostRoot);
    }
    if (setup.hasApprovalService) registry.byApprovalService.delete(serviceKey);
  }

  /**
   * 真实停止（design §5.1.1 第 6 行：真实停用、卸载、依赖丢失或宿主退出）。
   * 关闭全部新发放并按停止故障拒绝等待项（原取消已先到仍 cancelled）；中止在飞审查及取证；
   * 撤卡（执行请求租约登记的资源清理）；等待全部请求落定后由唯一 trace 所有者执行安全
   * flush；清理完成才删除注册表登记。模型不响应中止时其占位保留到退出——停止收尾不完成、
   * 域登记不删除，重新启用不能绕过。
   * @param {string} reason - 停止原因（disabled／removed／fiber-unload／host-exit／service-replaced…）。
   * @returns {Promise<void>} 停止收尾完成即止；重复调用返回同一收尾。
   */
  function stop(reason) {
    if (stopPhase === 'stopped' || stopPhase === 'stopping') return stopPromise;
    stopPhase = 'stopping';
    state = 'stopping';
    // 关闭全部新发放：所有代次门面关闭，核心停止并按插件停止故障拒绝等待项。
    for (const gen of generations.values()) {
      if (!gen.retired) {
        gen.retired = true;
        gen.facade.close();
      }
    }
    if (owner !== undefined) owner.retired = true;
    core.stopAndRejectQueue('plugin-stopped');
    // 中止在飞：只中止持有未释放占位的租约（排队项已按停止故障拒绝，不改判为取消）。
    // 宿主信号不可外部中止——经登记方提供的中止口径（自有控制器）触发；已中止信号保留
    // 原取消口径（仍 cancelled）。
    for (const lease of requests.values()) {
      if (lease.placeholder !== undefined && lease.placeholder.released !== true) {
        try {
          lease.abortRequest?.();
        } catch { /* 中止口径抛错时占位保留到任务自然退出。 */ }
      }
    }
    // 撤卡／释放监听：请求租约登记的资源清理立即执行一次。
    for (const lease of [...requests.values()]) lease.runCleanups();
    stopPromise = (async () => {
      await settled();
      if (traceEntry !== undefined) {
        try {
          await traceEntry.store.flush?.();
        } catch { /* flush 失败保留原始状态，仍继续注册表清理（design §8.3 失败处理）。 */ }
      }
      for (const fn of stopCleanups.splice(0, stopCleanups.length)) {
        try {
          await fn();
        } catch { /* 域级清理失败不阻塞注册表注销。 */ }
        }
      // 释放残余代次租约、回收全部代次登记（域已停止，闭包不保留）并注销本域的存储根登记
      //（清理完成才删除）。
      for (const gen of generations.values()) {
        if (gen.traceLease !== undefined) gen.traceLease.release?.();
        gen.released = true;
      }
      generations.clear();
      if (traceEntry !== undefined) {
        dropStorageEntry(registry, traceEntry);
        traceEntry = undefined;
      }
      removeFromRegistry();
      stopPhase = 'stopped';
      state = 'stopped';
    })();
    return stopPromise;
  }

  /** 本域自身引用（存储租约的所有者比对用）。 */
  const self = {
    id,
    mount,
    registerRequest,
    acquireTraceStore,
    onStop,
    settled,
    clearPredecessor,
    stop,
    stopPromise: () => stopPromise,
    /**
     * 读取当前配置所有者的生效配置（跨代共享消费面按消费时点取清单，跨代脱敏读取器口径）。
     * 返回最后在场的所有者（含已退役、等待后继交接的间隙）的 `readConfig()` 结果——间隙里
     * 读到的仍是某个真实所有者发布过的清单，比回退固定默认清单更接近「当前生效」；所有者
     * 从未登记、未携带读取器或读取抛错时返回 undefined，消费方按「域读取器整体不可用」处置。
     * 与 `isCurrent` 分工：后者是重配发布权（retired 即无权），本方法只供脱敏等共享消费面
     * 取值，不构成任何写权限。
     * @returns {object | undefined} 生效配置；域读取器整体不可用时 undefined。
     */
    currentOwnerConfig() {
      if (owner === undefined || typeof owner.readConfig !== 'function') return undefined;
      try {
        return owner.readConfig();
      } catch {
        return undefined;
      }
    },
    /**
     * 宽限仲裁探针（design §5.1.1「预告不等于重建」段）：判定「存在不同于本代 token、
     * 且晚于本代挂载的已 commit 所有者」——预告在场的 fiber 卸载经有界宽限后据此裁决：
     * 有后继代 commit 则维持退役等待交接（重建确实发生），无后继则由调用方升级真实停止
     * 收尾。早于本代的已退役所有者是前任残留（本代挂载即处于交接未确认形态），不构成
     * 后继。域已在停止中／已停止时无须升级，返回 true 让宽限回调直接让路（stop 幂等，
     * 不重复收尾）。
     * @param {string} token - 本代 token（`mount` 返回值的 `token`）。
     * @returns {boolean} 存在晚于本代挂载的已 commit 所有者、或域已停止／停止中为 true。
     */
    successorCommitted(token) {
      if (stopPhase === 'stopping' || stopPhase === 'stopped') return true;
      if (owner === undefined || owner.token === token) return false;
      const own = generations.get(token);
      const ownerGen = generations.get(owner.token);
      return own === undefined || (ownerGen?.index ?? 0) > own.index;
    },
    /**
     * 域状态快照（诊断与「状态明确不可用」的读回口径）。
     * @returns {{id: string, state: string, issuing: 'open' | string, paused: string | undefined,
     *   owner: {token: string, retired: boolean} | null, generations: number, requests: number,
     *   placeholders: number, storageRoot: string | undefined, storageLeases: number | undefined}} 状态
     *   （`generations` 为在册代次登记数——退役且租约排空的代次已回收，不随累计挂载增长）。
     */
    status() {
      let placeholders = 0;
      for (const lease of requests.values()) {
        if (lease.placeholder !== undefined && lease.placeholder.released !== true) placeholders += 1;
      }
      return {
        id,
        state,
        issuing: stopPhase === 'stopped' || stopPhase === 'stopping' ? 'stopped' : core.paused ?? 'open',
        paused: core.paused,
        owner:
          owner === undefined
            ? null
            : { token: owner.token, retired: owner.retired === true },
        generations: generations.size,
        requests: requests.size,
        placeholders,
        storageRoot: traceEntry?.root,
        storageLeases: traceEntry?.leases,
      };
    },
  };
  return self;
}

/** 按平台语义折叠路径大小写的平台集合（win32／darwin 大小写不敏感；其余保真）。 */
const CASE_FOLD_ROOT = process.platform === 'win32' || process.platform === 'darwin';

/** 规范绝对路径并按平台语义折叠大小写（resolve 归一 `.`／`..` 段与分隔符）。 */
function foldPathOf(path) {
  const absolute = resolvePath(path);
  return CASE_FOLD_ROOT ? absolute.toLowerCase() : absolute;
}

/**
 * 目录身份（stat 的 dev/ino 组合，base36 编码）：两者任一缺失（为 0，如无文件索引的文件
 * 系统）时身份不可证，返回 `null`。
 */
function directoryIdentity(stats) {
  if (stats.ino === 0n || stats.dev === 0n) return null;
  return `${stats.dev.toString(36)}:${stats.ino.toString(36)}`;
}

/**
 * 解析存储根的实际目录身份（design §8.3「跨代唯一存储」）：优先 realpath（解析链接、
 * junction 与 Windows 实际大小写）后 stat 取 dev/ino；根尚不存在时以最近已核实目录祖先的
 * 身份＋剩余路径登记创建占用（目录创建后由 `acquireTraceStore` 补全实体身份）。
 * @param {string} root - 调用方存储根字符串。
 * @returns {{status: 'entity', key: string, fold: string} | {status: 'pending', key: string,
 *   fold: string} | {status: 'unverified'}} `entity`＝实际目录身份；`pending`＝父身份占用；
 *   `unverified`＝身份不可证（根位置是文件、stat 不可执行、至盘符根无可核实祖先）。
 */
function resolveStorageIdentity(root) {
  let target;
  try {
    target = foldPathOf(realpathSync(root));
  } catch {
    // 根不存在等：回退规范绝对路径（`resolve` 已清理 `.`／`..` 段，末尾点段别名在此归一）。
    target = foldPathOf(root);
  }
  let rootStats;
  try {
    rootStats = statSync(target, { bigint: true, throwIfNoEntry: false });
  } catch {
    return { status: 'unverified' };
  }
  if (rootStats !== undefined) {
    if (!rootStats.isDirectory()) return { status: 'unverified' };
    const id = directoryIdentity(rootStats);
    if (id === null) return { status: 'unverified' };
    return { status: 'entity', key: `e:${id}`, fold: target };
  }
  // 根不存在：向上取最近已核实目录祖先，以其身份＋剩余路径占用（同父同剩余路径的别名归并）。
  let parent = dirname(target);
  let rest = basename(target);
  for (;;) {
    let parentStats;
    try {
      parentStats = statSync(parent, { bigint: true, throwIfNoEntry: false });
    } catch {
      return { status: 'unverified' };
    }
    if (parentStats !== undefined) {
      if (!parentStats.isDirectory()) return { status: 'unverified' };
      const parentId = directoryIdentity(parentStats);
      if (parentId === null) return { status: 'unverified' };
      return { status: 'pending', key: `p:${parentId}:${rest}`, fold: target };
    }
    const next = dirname(parent);
    if (next === parent) return { status: 'unverified' };
    rest = `${basename(parent)}${sep}${rest}`;
    parent = next;
  }
}

/**
 * 补建存储身份索引：注册表来自无身份索引的旧版本时（模块重载取回），对既有字符串登记按
 * 当前实际身份补全——此后别名拼写可经身份键归并；解析不可证的旧登记保持字符串归并回退。
 */
function ensureStorageIdentityIndex(registry) {
  if (registry.byStorageIdentity !== undefined) return;
  registry.byStorageIdentity = new Map();
  for (const [alias, entry] of registry.byStorageRoot) {
    if (entry?.key !== undefined) {
      registry.byStorageIdentity.set(entry.key, entry);
      continue;
    }
    const resolved = resolveStorageIdentity(alias);
    if (resolved.status === 'unverified') continue;
    entry.key = resolved.key;
    entry.kind = resolved.status;
    entry.fold = resolved.fold;
    registry.byStorageIdentity.set(entry.key, entry);
  }
}

/** 从注册表删除一条存储登记的全部键：身份键与指向该登记的所有字符串别名键。 */
function dropStorageEntry(registry, entry) {
  if (entry.key !== undefined) registry.byStorageIdentity.delete(entry.key);
  for (const [alias, candidate] of registry.byStorageRoot) {
    if (candidate === entry) registry.byStorageRoot.delete(alias);
  }
}

/**
 * 冲突／降级替身存储（design §8.3 storage-owner-conflict）：不落盘、不混读旧域记录——
 * 基础审批结算照常、记录缺失可见，不伪称已保存。
 * @param {string} root - 存储根（诊断用）。
 * @returns {object} 与 traceStore 同形接口的替身。
 */
function deadStore(root) {
  return {
    root,
    conflict: true,
    record: async () => false,
    list: () => [],
    approval: () => null,
    degraded: () => true,
    writeFailed: () => false,
    reconfigure: () => {},
    flush: async () => {},
  };
}

/**
 * 生成一次性随机尾（token 组成部分；crypto 缺席时退化为随机数）。
 * @returns {string} 随机段。
 */
function randomId() {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return Math.random().toString(36).slice(2);
  }
}
