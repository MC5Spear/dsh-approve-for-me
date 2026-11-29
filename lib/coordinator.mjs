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
import { createEvidenceChannel } from './evidence-channel.mjs';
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
 *     store: object, domain: object, leases: number, leaseSeq?: number, adopted?: boolean}>,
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
    // 发送确认通道依赖注入（发送确认暂停恢复：提交点代次探针——生产域由 index 注入经 reviewRoute
    // 重测当前目的地；缺省保持冻结代次＝不可发现变化，测试域可显式注入替身）。
    evidenceDeps: deps.evidenceDeps,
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
  /**
   * 域级发送确认通道（design §4.1.1／§5.1.1）：与人工通道同款——随域创建、跨配置代次
   * 共用（mount 句柄携带）；审批挑战与拒绝记忆随请求结算清理，进程重启随内存清空。
   * 提交点代次探针经 `setEvidenceEpochProbe` 按当前代换入：域跨代复用，首代闭包不得
   * 长期占用（旧闭包绑定旧路由面，其代次计数与新代不一致会误放行）。
   */
  let evidenceEpochProbe;
  /**
   * 发送确认运行面探针（发送确认暂停恢复，design §4.2a/c）：守候流活性（bridge 登记表）、人工
   * 已答判定与暂停槽界（并发配置）都绑定当前代组件——与代次探针同款按当前代换入；
   * 缺省 fail-closed（无活流不发布、人工未答不拒、槽界不设）。setup.evidenceDeps 的
   * 直传形态保留给测试域（显式注入优先于运行面换入）。
   */
  let evidenceRuntime;
  const directEvidenceDeps = setup.evidenceDeps ?? {};
  const evidenceChannel = createEvidenceChannel({
    ...directEvidenceDeps,
    epochProbeOf: (approvalId, destination) =>
      (typeof evidenceEpochProbe === 'function' ? evidenceEpochProbe(approvalId, destination) : undefined),
    watcherLiveOf: typeof directEvidenceDeps.watcherLiveOf === 'function'
      ? directEvidenceDeps.watcherLiveOf
      : (subscriptionId) => (typeof evidenceRuntime?.watcherLiveOf === 'function' ? evidenceRuntime.watcherLiveOf(subscriptionId) : false),
    humanAnsweredOf: typeof directEvidenceDeps.humanAnsweredOf === 'function'
      ? directEvidenceDeps.humanAnsweredOf
      : (approvalId) => (typeof evidenceRuntime?.humanAnsweredOf === 'function' ? evidenceRuntime.humanAnsweredOf(approvalId) === true : false),
    pauseCapacityOf: typeof directEvidenceDeps.pauseCapacityOf === 'function'
      ? directEvidenceDeps.pauseCapacityOf
      : () => {
          // 发送确认暂停恢复：运行面探针接受函数（index 注入读当前并发配置）或数（静态注入）；
          // 两者都不是时不设界（通道按 fail-closed 拒发等待型挑战）。
          const runtimeValue = evidenceRuntime?.pauseCapacityOf;
          if (typeof runtimeValue === 'function') {
            const computed = runtimeValue();
            return typeof computed === 'number' && Number.isFinite(computed) ? computed : undefined;
          }
          return typeof runtimeValue === 'number' && Number.isFinite(runtimeValue) ? runtimeValue : undefined;
        },
  });
  /** 当前代换入提交点探针（index 在路由面注册后调用；undefined＝恢复冻结代次口径）。 */
  function setEvidenceEpochProbe(probe) {
    evidenceEpochProbe = typeof probe === 'function' ? probe : undefined;
  }
  /** 当前代换入运行面探针（index 在 bridge 创建后调用；undefined＝恢复 fail-closed 缺省）。 */
  function setEvidenceRuntime(runtime) {
    evidenceRuntime = runtime !== null && typeof runtime === 'object' ? runtime : undefined;
  }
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
   * 请求由原守卫／截止结算；旧根租约排空、安全 flush 且持久化屏障通过后注销旧根登记，再以
   * 保存的换根申请代为提交新根租约——新根租约提交后经恢复发放闸门核定（现役所有者且无
   * 其他独立暂停原因才恢复，见 settleIssueAfterRootSwitch），其后新代的存储申请认领该
   * 登记并取得租约。屏障未过或新根提交失败则保持暂停与故障码（`rootSwitchFault`），不注销
   * 旧根、不静默丢弃未持久化记录；根切回原根时切换作废、原根继续服务（暂停同样经闸门核定）。
   */
  let rootSwitching = false;
  let rootSwitchFinalizing = false;
  /**
   * 待提交的换根申请（最近一次命中 `storage-root-changed` 的 `{root, factory}`）：旧根释放后
   * 由切换收尾代为提交——新代申请新根时旧根尚未释放，只能先得替身；收尾若只注销旧根并
   * 恢复发放，发放恢复与新根租约提交之间域不持有任何存储根。切换完成、切回原根或域停止
   * 时清除，工厂闭包不随域长存。
   */
  let rootSwitchRequest;
  /**
   * 根切换收尾故障码（`status()` 读回）：`unpersisted-records`＝旧根仍有只在内存的未持久化
   * 记录行；`flush-rejected`／`flush-unconfirmed`＝旧根 flush 抛错或未给出持久化屏障；
   * `new-root-unverified`／`new-root-owner-conflict`＝旧根释放后新根提交失败。无故障为 undefined。
   */
  let rootSwitchFault;
  /**
   * 根切换尝试代次（单调递增、不回退）：每次换根申请开启新的切换尝试——首次进入切换，或
   * 切换中目标根改变——时递增。收尾在异步 flush 前记下当时的代次，flush 返回后核对；同一
   * 目标根的重复申请（如新代再次求取）不另起尝试。A→B→A→C 交错里，A→B 的旧收尾 flush
   * 迟到返回时域已切回 A、发过新租约与新写入、又切到 C：旧根登记仍是同一个、布尔标志
   * 又是切换中，只有代次能认出它是被盖过的旧收尾。
   */
  let rootSwitchAttempt = 0;
  /**
   * 真实停止的最终持久化屏障故障码（`status()` 读回；design §8.3「任一步失败保留可见失败及
   * 原始状态」）：与根切换收尾故障码同一词汇——`unpersisted-records`＝停止时仍有只在内存的
   * 未持久化记录行；`flush-rejected`／`flush-unconfirmed`＝最终 flush 抛错或未给出屏障。
   * 屏障通过为 undefined。负屏障不忽略：故障经状态可见、由宿主接线留审计痕迹，这些行随
   * 实例丢弃、不补写；停止收尾本身照常完成（注册表清理后域不可再挂载）。
   */
  let stopFault;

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
   * 独立暂停原因（design §8.3「没有重建、停止或其他独立暂停原因」）：根切换之外仍成立的
   * 发放暂停——前任域未退净、所有者退役等待后继、从未交接或交接未确认（无现役所有者）。
   * 核心只有一个暂停原因字符串，换根申请以 `setPause` 把这些原因置换成
   * `'storage-root-changed'` 后它们仍成立，只能从域状态重新判定；各恢复点（交接、前任退净、
   * 换根收尾）只解除各自的原因，解除后据此判定是否还有别的原因。
   * @returns {string | undefined} 仍成立的独立暂停原因（`'plugin-unavailable'`）；没有为 undefined。
   */
  function independentPauseReason() {
    if (predecessor !== undefined) return 'plugin-unavailable';
    if (owner === undefined || owner.retired === true) return 'plugin-unavailable';
    return undefined;
  }

  /**
   * 交接／前任退净的恢复点（design §5.1.1、§8.3「较早到达的恢复信号只能清其自己的原因，
   * 不能产生一次 resume 再补 pause」）：只解除本恢复点自己的暂停原因——根切换期间只把
   * 原因归一为 `'storage-root-changed'`（`setPause` 置／换原因、绝不 drain；若先 `resume()`
   * 再 `pause()`，resume 触发的 drain 会在暂停落位前放行排队项，被放出的审查可持旧根租约
   * 触发整根回退）；仍有其他独立暂停原因（前任退净时所有者已退役等待后继）时同样只归位
   * 原因、不发放；都没有时才 `resume()` 并重判定。
   * @returns {boolean} 是否恢复了发放。
   */
  function resumeFromRestorePoint() {
    if (stopPhase !== '') return false;
    if (rootSwitching) {
      core.setPause('storage-root-changed');
      return false;
    }
    const held = independentPauseReason();
    if (held !== undefined) {
      core.setPause(held);
      return false;
    }
    core.resume();
    return true;
  }

  /**
   * 根切换收尾的恢复发放闸门（design §8.3「根切换的唯一恢复发放点」）：切回原根（切换
   * 作废）与新根提交成功两处收尾都只在此清除根切换自己的暂停原因，此前两处只按原因字符串
   * 判定「暂停只因根切换」——换根申请以 `setPause` 把退役等待后继、交接未确认或前任未退净
   * 的暂停置换成 `'storage-root-changed'` 后，退役无后继时切回原根或提交新根都会误恢复
   * 发放（域没有现役所有者，或前任仍在运行）。调用方在各自同步段内已核：切回原根命中的
   * 是域当前持有的登记、切换由本次作废；新根提交来自屏障通过且旧根已注销之后的提交段
   * （收尾路径另核尝试代次、目标根、租约发放序号与屏障版本）；提交失败根本不会到达本闸门。
   * 本闸门再核：
   *  - 域不在停止中／已停止（停止后不可恢复）；
   *  - 域当前持有的存储根登记属本域（根租约仍是本实例的，不是替身或他域登记）；
   *  - 收尾故障码已清除；
   *  - 有现役所有者且没有其他独立暂停原因；
   * 任一不成立→不 `resume()`：有独立原因时暂停归位为该原因（由该原因自己的恢复点——后继
   * 交接、前任退净——解除），否则根切换暂停保持。
   * @returns {'resumed' | 'held' | 'skipped'} 处置结果（诊断与用例用）。
   */
  function settleIssueAfterRootSwitch() {
    if (stopPhase !== '') return 'skipped';
    if (traceEntry === undefined || traceEntry.domain !== self || rootSwitchFault !== undefined) {
      return 'held';
    }
    const held = independentPauseReason();
    if (held !== undefined) {
      core.setPause(held);
      return 'held';
    }
    if (core.paused === 'storage-root-changed') core.resume();
    return 'resumed';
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
      /** 域级发送确认通道（design §4.1.1）：各代次同一实例（域持有实体）。 */
      evidenceChannel,
      /** 当前代换入提交点代次探针（见 createDomain 内 setEvidenceEpochProbe）。 */
      setEvidenceEpochProbe,
      /** 当前代换入运行面探针（发送确认暂停恢复：守候流活性／人工已答／暂停槽界）。 */
      setEvidenceRuntime,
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
          resumeFromRestorePoint();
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
   * @returns {{ok: boolean, store: object, created?: boolean, adopted?: boolean, lease?: {release: () => boolean},
   *   reason?: string}} 租约结果。`storage-owner-conflict`＝根已被其他域占用（第二域不得打开
   *   写者或混读旧域记录，返回不落盘的降级替身）；`storage-root-changed`＝本域已持有另一根的
   *   租约（不静默把旧请求写到新根：暂停新审批接管的启动、返回替身，旧根租约排空、安全 flush
   *   且持久化屏障通过后清登记，并由收尾以该申请代为提交新根租约；提交后经恢复发放闸门核定，
   *   有现役所有者且无其他暂停原因才恢复发放，否则暂停归位为该原因）；
   *   `storage-root-unverified`＝根缺失、身份不可证（如根位置是文件、stat 不可执行）或已登记根
   *   的身份已变化（重名替换）。`adopted: true`＝本次是切换收尾代为提交的登记的首个租约
   *   （实例未经申请方创建，申请方据此补发新建实例的启动就绪复查）。
   */
  function acquireTraceStore(request = {}) {
    return acquireStorage(request, { lease: true });
  }

  /**
   * 存储申请主体（`acquireTraceStore` 与根切换收尾共用）：判定与返回形状见 `acquireTraceStore`。
   * @param {{root: string, factory: () => object}} request - 存储根与存储工厂。
   * @param {{lease?: boolean}} [options] - `lease=false`＝只提交登记不发租约：切换收尾代为提交
   *   新根时使用，登记以待认领态（`adopted=false`、`leases=0`）入库，其后首个带租约的申请
   *   认领它并回报 `adopted: true`；它没有可释放的租约，再次换根时由换根分支直接触发收尾。
   * @returns {object} 与 `acquireTraceStore` 同形的租约结果（`lease=false` 时不带 `lease`）。
   */
  function acquireStorage(request = {}, { lease = true } = {}) {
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
    // 根实体权威快照（design B §3 L87「同一观测派生登记与终查身份」）：直接取身份解析的
    // `resolved.tag`——与登记键出自**同一份 BigInt dev/ino 观测**（身份解析内部那一次 stat），
    // 不再另做第二次 stat；后续（含 factory 回调内）的根替换不再产生「旧登记＋新签」错配。
    const issuedRootTag = resolved.tag;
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
        if (again.status !== 'entity' || again.key !== resolved.key || !pendingPromotionIntact(pending, again)) {
          // 不可证／仍为待定／得到不同身份（链接拓扑在登记后变化或外部进程在申请间隙改动
          // 目录）／锚或精确位置核验失败（junction 劫持待定位置指向他域实体）：不归并、
          // 不改判任何登记——待定登记保持原状，由其所有者域的下一次申请按既有分支（提升
          // 或根已变化）处理。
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
      // 根替换复核：登记为父占用而根现已实体化（目录已创建）→ **先经统一提升核验**（锚＋
      // 精确位置）并查实体键占用，再补全实体身份归并；核验失败或其余身份不一致（重名替换、
      // 根消失回退父占用、实体键已被他域占用）→ 根已变化：**不改登记**、停止该根新写入
      // （连真 store 也不发——核验失败的实体可能是别家的新树）。
      const promoted = entry.kind === 'pending' && resolved.status === 'entity';
      if (!promoted || !pendingPromotionIntact(entry, resolved)) {
        return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
      }
      const claimOccupant = registry.byStorageIdentity.get(resolved.key);
      if (claimOccupant !== undefined && claimOccupant !== entry) {
        return { ok: false, reason: 'storage-owner-conflict', store: deadStore(root) };
      }
      registry.byStorageIdentity.delete(entry.key);
      entry.key = resolved.key;
      entry.kind = 'entity';
      entry.fold = resolved.fold;
      entry.rootTag = resolved.tag;
      entry.store.bindRootTag?.(resolved.tag);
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
      // 替身不扫描、不改写、不删除（design B §3 L86）：新调用者在取得新根租约前只可得
      // 不可用替身——旧根真写者只留给已持有租约的旧代排空路径（其 store 引用不经本分支）。
      // setPause 置换而非首按生效：重叠案（前任 retire 留下的 'plugin-unavailable' 暂停
      // 叠加根切换）同样归一为 'storage-root-changed'，保证下方根切回守卫与 finalize 守卫
      // 按原因字符串可靠命中；置／换原因不 drain，无发放窗口。
      if (stopPhase === '') {
        // 记下最近一次换根申请：旧根释放后由收尾代为提交新根租约（见 finalizeStorageRootSwitch）。
        // 新的切换尝试（首次进入切换、或切换中目标根改变）递增尝试代次——在飞的旧收尾 flush
        // 返回后核对到代次不同即放弃，其屏障结果不冒充本轮切换的依据；同一目标根的重复申请
        // 只更新保存的申请（取其工厂），不另起尝试，在飞收尾照常完成。
        if (rootSwitching !== true || rootSwitchRequest?.root !== root) rootSwitchAttempt += 1;
        rootSwitchRequest = request;
        if (rootSwitching !== true) {
          rootSwitching = true;
          core.setPause('storage-root-changed');
        }
        // 旧根已无租约（上次收尾代为提交的登记尚未被认领，或收尾因屏障未过而停下）时不会再有
        // 释放事件触发收尾：这里直接重试，故障未消则维持故障态。
        if (traceEntry.leases <= 0) void finalizeStorageRootSwitch();
      }
      return { ok: false, reason: 'storage-root-changed', store: deadStore(root) };
    }
    if (entry !== undefined) {
      if (rootSwitching === true) {
        // 根切回原根：切换作废——旧根继续服务；保存的换根申请与收尾故障码一并作废。暂停
        // 是否解除由恢复发放闸门核定：只因根切换而设时恢复（其他暂停原因由各自路径解除），
        // 退役等待后继／交接未确认／前任未退净仍成立时归位为 plugin-unavailable、不发放。
        rootSwitching = false;
        rootSwitchRequest = undefined;
        rootSwitchFault = undefined;
        settleIssueAfterRootSwitch();
      }
      entry.leases += 1;
      // 租约发放序号（根切换收尾核对项）：每次发放递增、不回退——收尾 flush 等待期间切回
      // 原根发过租约又释放时 leases 计数回到原值，序号能认出这次发放。
      entry.leaseSeq = (entry.leaseSeq ?? 0) + 1;
      // 待定占用的实体化提升（design B §3 L87）：首登记时根缺席（按父身份待定占用）签发的
      // 是 null——根实体化后的后续申请以本次权威观测提升签发；**先核登记锚**（锚核失败＝
      // 父被整只替换、同路径新树不属于本租约：不签发也不发真 store——能写错根，直接按
      // unverified 拒绝该申请）；store 在签发前对破坏性动作按身份不明拒做（fail-closed）。
      if (entry.rootTag === null && issuedRootTag !== null && typeof entry.store.bindRootTag === 'function') {
        if (!pendingAnchorIntact(entry)) {
          entry.leases -= 1;
          return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
        }
        entry.rootTag = issuedRootTag;
        entry.store.bindRootTag(issuedRootTag);
      }
      // 别名键补登记：同一实际目录的不同拼写共用同一登记，清理时按登记值删除全部键。
      registry.byStorageRoot.set(root, entry);
      // 认领（design §8.3 根切换收尾）：切换收尾代为提交的登记尚未被任何代次持有租约——本次
      // 是它的首个租约，回报 `adopted: true`（实例未经本申请方创建，申请方据此补发新建实例
      // 的启动就绪复查）。
      const adopted = entry.adopted === false;
      entry.adopted = true;
      return {
        ok: true,
        created: false,
        store: entry.store,
        lease: leaseOf(entry),
        ...(adopted ? { adopted: true } : {}),
      };
    }
    const store = typeof request.factory === 'function' ? request.factory() : undefined;
    if (store === undefined) {
      return { ok: false, reason: 'storage-root-unverified', store: deadStore(root) };
    }
    // 根实体身份签发（design B §3 L87「使用协调器签发的身份，不自认首见」）：登记与签发都
    // 取自身份解析的同一份观测。根缺席是合法的待定占用态（按父身份登记，不抢先 mkdir）：
    // 签发 null 并注入按需重签探针——持有缓存实例的 provider 不再经申请入口，实体化提升由
    // 破坏性动作前的重签完成（协调器中介，不回落自见）；null 期间 fail-closed 拒做。
    store.bindRootTag?.(issuedRootTag);
    if (issuedRootTag === null && typeof store.bindRootTagRequestor === 'function') {
      store.bindRootTagRequestor(() => {
        try {
          // 待定提升统一入口（design B §3 L87）：权威重解析（跟随 junction 得真实身份）＋
          // 锚与精确位置核验（pendingPromotionIntact——junction 把待定位置指向他域已占实体
          // 是拓扑劫持）＋实体键占用检查（他域或另一登记占用时不得提升、不得覆盖索引）；
          // 任一失败都不改登记、不签发、不交付破坏能力（返回 null 维持身份不明）。
          const resolvedNow = resolveStorageIdentity(root);
          if (resolvedNow.status === 'entity') {
            if (!pendingPromotionIntact(created, resolvedNow)) return null;
            const occupant = registry.byStorageIdentity.get(resolvedNow.key);
            if (occupant !== undefined && occupant !== created) return null;
            // 提升原子更新登记（design B §3 L87）：实体身份生效的同时把登记键/类别/根标签与
            // 身份索引一并切到实体口径——后续申请按实体键归并，不再依赖待定键。
            registry.byStorageIdentity.delete(created.key);
            created.key = resolvedNow.key;
            created.kind = 'entity';
            created.fold = resolvedNow.fold;
            created.rootTag = resolvedNow.tag;
            registry.byStorageIdentity.set(created.key, created);
            store.bindRootTag(resolvedNow.tag);
            return resolvedNow.tag;
          }
          // 根仍缺失（design B §3 L87「待定缺失先验证原祖锚才 mkdir」）：**登记锚实体未被
          // 整只替换**（pendingAnchorIntact 按登记观测的 dev/ino 比对锚路径）**且重解析位置
          // 仍收敛在登记占用的精确位置**（resolvedNow.fold === 锚＋剩余路径的折算——junction
          // 重定向经 native 解析后必然偏离该位置）才授权建根（写入方先经本授权再 ensureDir）。
          // 审查记录存储一致性：此前要求重解析的「最近已核实祖先身份」与登记锚**完全相等**，把锚完好
          // 前提下锚内新增中间目录（如 session-store 先建了 `approve-for-me/`）误判为锚替换、
          // 返回 null——ensureDir 永不执行，记录全部落入写失败内存回退（可读、重启即丢）。
          // 改为与实体化提升（pendingPromotionIntact）同一判据组合：锚未替换＋精确位置，
          // 锚内合法新增中间目录放行；核验失败仍返回 null（明确拒绝，fail-closed）。
          if (
            resolvedNow.status === 'pending' &&
            pendingAnchorIntact(created) &&
            (typeof created.parentPath !== 'string' ||
              typeof created.pendingRest !== 'string' ||
              resolvedNow.fold === foldPathOf(`${created.parentPath}${sep}${created.pendingRest}`))
          ) {
            return 'AFM_ANCHOR_OK';
          }
          return null;
        } catch {
          return null;
        }
      });
    }
    const created = {
      root,
      fold: resolved.fold,
      key: resolved.key,
      kind: resolved.status,
      store,
      domain: self,
      leases: lease ? 1 : 0,
      /** 累计发放过的租约次数（单调不回退；根切换收尾的「旧根租约未变」核对项）。 */
      leaseSeq: lease ? 1 : 0,
      /** 是否已有代次持有过本登记的租约（false＝切换收尾代为提交、待认领，见 acquireStorage）。 */
      adopted: lease,
      rootTag: issuedRootTag,
      parentTag: resolved.parentTag,
      parentPath: resolved.parentPath,
      pendingRest: resolved.pendingRest,
    };
    registry.byStorageRoot.set(root, created);
    registry.byStorageIdentity.set(created.key, created);
    traceEntry = created;
    if (rootSwitching === true) {
      // 新根租约提交＝切换完成：恢复发放只经闸门在此发生（旧根已注销、域重新持有存储根），
      // 保存的换根申请与收尾故障码随之作废；有现役所有者且无其他暂停原因才恢复。
      rootSwitching = false;
      rootSwitchRequest = undefined;
      rootSwitchFault = undefined;
      settleIssueAfterRootSwitch();
    }
    return { ok: true, created: true, store, ...(lease ? { lease: leaseOf(created) } : {}) };
  }

  /**
   * 存储根切换收尾（design §8.3）：旧根租约排空后执行——安全 flush 旧根并核对持久化屏障、
   * 注销旧根登记，再以保存的换根申请代为提交新根租约（不发租约，待新代申请认领）；新根
   * 提交成功后经恢复发放闸门（见 settleIssueAfterRootSwitch）核定——有现役所有者且没有
   * 其他独立暂停原因才恢复发放，否则暂停归位为该原因。
   *
   * 屏障未过（旧根仍有只在内存的未持久化记录行——随实例丢弃即永久丢失）、flush 抛错或
   * 未给出屏障，都不完成切换：旧根登记与暂停保持、故障码经 `status()` 可见，不静默注销。
   * 未持久化行按 design §8.3 不再补写，故障因此不会自行消退，出路只有两条：配置切回原根
   * （切换作废、原根继续服务，这些行仍在内存可读）或重启（页面既有提示已写明这些行重启
   * 即丢）。旧根释放后新根提交失败（此刻不可核验或被占用）同样保持暂停与故障码，其后
   * 存储申请成功提交时经闸门核定恢复。
   *
   * 收尾的异步 flush 只等它发起那一刻已在队列的写任务：等待期间若切回原根、发过新租约
   * 与新写入、再切到第三个根（A→B→A→C），登记与布尔标志都回到原样，旧屏障结果却不对
   * 应当前的写入状态。因此 flush 前记下切换尝试快照（尝试代次、目标根、旧根租约发放序号、
   * 写入屏障版本），返回后逐项核对；任一有变即放弃本次收尾——不注销、不提交、不恢复发放、
   * 不动故障码——并由本轮切换按当前状态重新发起收尾（重新 flush、重新核对）。
   */
  async function finalizeStorageRootSwitch() {
    const entry = traceEntry;
    if (entry === undefined || rootSwitchFinalizing) return;
    rootSwitchFinalizing = true;
    let stale = false;
    try {
      // 切换尝试快照：四项与 flush 调用同一段同步代码内取得，写入屏障版本因此已含 flush
      // 队列快照之前的全部写入，二者不会错位。
      const attempt = rootSwitchAttempt;
      const targetRoot = rootSwitchRequest?.root;
      const leaseSeq = entry.leaseSeq ?? 0;
      const writeVersion = barrierVersionOf(entry.store);
      let barrier;
      try {
        barrier = await entry.store.flush?.();
      } catch {
        barrier = { ok: false, reason: 'flush-rejected' };
      }
      // 等待期间域已停止（注销由 stop 收尾承担）、旧根已换位或切换已作废（切回原根）：本次作废。
      if (stopPhase !== '' || traceEntry !== entry || rootSwitching !== true) return;
      if (
        rootSwitchAttempt !== attempt ||
        rootSwitchRequest?.root !== targetRoot ||
        (entry.leaseSeq ?? 0) !== leaseSeq ||
        barrierVersionOf(entry.store) !== writeVersion
      ) {
        // 被新一轮切换盖过的旧收尾（或等待期间旧根上另有写入发起）：其屏障结果不对应当前
        // 写入状态，放弃且不动任何状态——注销旧根会把未被本次屏障覆盖的写入随实例丢弃。
        stale = true;
        return;
      }
      if (barrier?.ok !== true) {
        // 故障屏障：不注销旧根——「未抛错」不等于已持久化，没有屏障同样按未确认处理。
        rootSwitchFault =
          typeof barrier?.reason === 'string' && barrier.reason.length > 0 ? barrier.reason : 'flush-unconfirmed';
        return;
      }
      if (entry.leases > 0) return; // 排空期间又有新租约（切回原根后的申请）：不注销仍在服务的根。
      dropStorageEntry(registry, entry);
      traceEntry = undefined;
      rootSwitchFault = undefined;
      const target = rootSwitchRequest;
      rootSwitchRequest = undefined;
      if (target === undefined) return;
      // 工厂抛错与申请被拒同样按新根提交失败处置——收尾由租约释放回调触发，没有调用方承接异常。
      try {
        const committed = acquireStorage(target, { lease: false });
        if (committed.ok !== true) {
          rootSwitchFault =
            committed.reason === 'storage-owner-conflict' ? 'new-root-owner-conflict' : 'new-root-unverified';
        }
      } catch {
        rootSwitchFault = 'new-root-unverified';
      }
    } finally {
      rootSwitchFinalizing = false;
      // 旧收尾放弃后本轮切换仍在等收尾（旧根已无租约，不再有释放事件触发；等待期间的换根
      // 申请又被在飞标志挡回）：按当前状态重新发起，新一次收尾重新 flush 并重新核对。
      if (stale && stopPhase === '' && rootSwitching === true && traceEntry === entry && entry.leases <= 0) {
        void finalizeStorageRootSwitch();
      }
    }
  }

  /**
   * 构造租约释放句柄：租约计数归零时——域已完整停止则从注册表注销存储根；根切换中则触发
   * 切换收尾（排空 → 安全 flush 与屏障 → 注销 → 代为提交新根 → 恢复发放）。正常运行期间
   * 旧代释放后仍有新代租约持有同一实例，不关闭仍有新代租约的存储。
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

  /**
   * 前任域停止收尾完成：只解除「前任未退净」这一暂停原因（恢复点见 resumeFromRestorePoint）。
   * 状态只在确有现役所有者时回到 active——等待期间本代已退役（等待后继）时保持 rebuilding／
   * unconfirmed，发放仍暂停。
   */
  function clearPredecessor() {
    if (predecessor === undefined) return;
    predecessor = undefined;
    if (stopPhase === '' && owner !== undefined) {
      resumeFromRestorePoint();
      if (owner.retired !== true) state = 'active';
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
    // 停止后不再代为提交新根：丢弃保存的换根申请（含其工厂闭包）；在飞的切换收尾按停止态自行作废。
    rootSwitchRequest = undefined;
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
        // 最终持久化屏障（design §8.3「flush 与收尾所有权」）：等待同一 store 的写队列与清扫
        // 链落定后核对。负屏障不忽略——未通过（仍有只在内存的未持久化行）、抛错或未给出屏障
        // 都记入 stopFault 经 status() 可见，不把未持久化当作已保存；原始状态（实例及其内存
        // 窗口）不被改写，停止收尾仍继续到注册表清理（design §8.3 失败处理）。
        let barrier;
        try {
          barrier = await traceEntry.store.flush?.();
        } catch {
          barrier = { ok: false, reason: 'flush-rejected' };
        }
        if (barrier?.ok !== true) {
          stopFault =
            typeof barrier?.reason === 'string' && barrier.reason.length > 0 ? barrier.reason : 'flush-unconfirmed';
        }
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
    /** 域级探针换入（见 createDomain 内 setEvidenceEpochProbe；生产接线读域对象）。 */
    setEvidenceEpochProbe,
    /** 域级运行面探针换入（发送确认暂停恢复：守候流活性／人工已答／暂停槽界）。 */
    setEvidenceRuntime,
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
     *   placeholders: number, storageRoot: string | undefined, storageLeases: number | undefined,
     *   rootSwitchFault: string | undefined, stopFault: string | undefined}} 状态
     *   （`generations` 为在册代次登记数——退役且租约排空的代次已回收，不随累计挂载增长；
     *   `rootSwitchFault` 为根切换收尾故障码，无故障为 undefined——`issuing` 停在
     *   `storage-root-changed` 时据此区分「旧根排空中」与「收尾受阻」，取值见其声明处注释；
     *   `stopFault` 为真实停止的最终持久化屏障故障码，屏障通过或未停止为 undefined）。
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
        rootSwitchFault,
        stopFault,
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
 * 待定占用的登记锚核验（design B §3 L87）：最近已核实祖先（parentPath 的实体）仍是登记
 * 观测的 parentTag——锚被整只替换后同路径的新树不属于本租约。无锚登记（实体直登或旧版本
 * 登记）不因缺锚拒绝；核验异常按失败（fail-closed）。
 */
function pendingAnchorIntact(entry) {
  if (entry.parentTag === undefined || entry.parentTag === null || typeof entry.parentPath !== 'string') return true;
  try {
    const anchor = statSync(entry.parentPath, { bigint: true, throwIfNoEntry: false });
    return anchor !== undefined && anchor.isDirectory() && directoryIdentity(anchor) === entry.parentTag;
  } catch {
    return false;
  }
}

/**
 * 待定→实体提升的统一核验（design B §3 L87）：锚实体未替换**且**实体出现在登记占用的
 * 精确位置——resolvedNow.fold 是 native realpath 解析后的**真实物理路径**（未解析链接的
 * 词法路径不冒充实体位置：junction 指向他处的重定向经 native 解析后必然不等于锚＋剩余
 * 路径的精确位置，无论目标是否已被占用；链接判据不可用——本环境实测 junction 的 lstat
 * isSymbolicLink 为 false）。无精确位置记录（旧版本登记）仅核锚。占用检查由调用方按实体
 * 键执行（他域或另一登记占用时不得提升、不得覆盖索引）。
 */
function pendingPromotionIntact(entry, resolvedNow) {
  if (entry.kind !== 'pending' || resolvedNow.status !== 'entity') return false;
  if (!pendingAnchorIntact(entry)) return false;
  if (typeof entry.pendingRest !== 'string' || typeof entry.parentPath !== 'string') return true;
  try {
    return resolvedNow.fold === foldPathOf(`${entry.parentPath}${sep}${entry.pendingRest}`);
  } catch {
    return false;
  }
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
  // canonical path 用 **native realpath**（design B §3 L87 真实可核实的实体位置）：Windows
  // 的普通 realpathSync 不解析部分 junction/reparse 拓扑（返回词法原路径——词法路径会冒充
  // 实体位置，待定提升的精确位置核验随之失效），realpathSync.native 经 OS API 解析。**根已
  // 存在而 native 核验失败（权限等非 ENOENT 错误）时整条解析按 unverified 拒绝**——不退
  // 普通 realpath／词法路径冒充（那会重开词法缺口）；仅根不存在（ENOENT，合法待定态）退
  // 规范词法（待定登记只用词法位置与祖锚身份，实体化提升时重新以 native 核实）。
  let target;
  let usedLexicalFallback = false;
  try {
    target = foldPathOf(realpathSync.native(root));
  } catch (error) {
    if (error?.code !== 'ENOENT') return { status: 'unverified' };
    usedLexicalFallback = true;
    try {
      target = foldPathOf(realpathSync(root));
    } catch {
      target = foldPathOf(root);
    }
  }
  let rootStats;
  try {
    rootStats = statSync(target, { bigint: true, throwIfNoEntry: false });
  } catch {
    return { status: 'unverified' };
  }
  if (rootStats !== undefined) {
    if (usedLexicalFallback) {
      // 词法回退后 stat 却见到现存目录（观测间隙出现或 reparse 边缘，design B §3 L87）：
      // 重新 native 验证——成功才认实体并以解析路径为准（身份随之重新观测），任何失败按
      // unverified 拒绝，不以词法路径冒充实体位置。
      try {
        target = foldPathOf(realpathSync.native(root));
        rootStats = statSync(target, { bigint: true, throwIfNoEntry: false });
      } catch {
        return { status: 'unverified' };
      }
      if (rootStats === undefined) return { status: 'unverified' };
    }
    if (!rootStats.isDirectory()) return { status: 'unverified' };
    const id = directoryIdentity(rootStats);
    if (id === null) return { status: 'unverified' };
    // tag（design B §3 L87「同一观测派生登记键与核验标签」）：身份键与根实体标签取自**同一
    // 次 stat 观测的同一 id**——两次独立观测之间的根替换不再产生「旧键＋新标签」错配。
    return { status: 'entity', key: `e:${id}`, fold: target, tag: id, parentTag: null };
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
      // parentTag/parentPath/pendingRest（待定占用的锚实体与精确位置，design B §3 L87）：
      // 实体化提升必须复核**最近已核实祖先（锚路径记于 parentPath）仍是登记观测的那个实体**，
      // 且实体出现在**锚＋剩余路径（pendingRest）的那个精确位置**——junction 把该位置指向
      // 别处（哪怕仍在锚子树内）是拓扑劫持，不是原占用实体化。
      return { status: 'pending', key: `p:${parentId}:${rest}`, fold: target, tag: null, parentTag: parentId, parentPath: parent, pendingRest: rest };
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
 * 读存储实例的写入屏障版本（根切换收尾核对项，见 finalizeStorageRootSwitch）：实例每发起
 * 一次写入递增，flush 只等它发起时已在队列的写任务，等待期间版本前进即该次屏障过期。
 * 实例不提供该探针、返回非有限数或抛错时返回 undefined——两次读取相等，该项不单独构成
 * 放弃依据（代次与租约发放序号仍核对；真实 trace-store 始终提供该探针）。
 * @param {object} store - 存储实例。
 * @returns {number | undefined} 写入屏障版本；不可得为 undefined。
 */
function barrierVersionOf(store) {
  try {
    const version = store?.barrierVersion?.();
    return typeof version === 'number' && Number.isFinite(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 冲突／降级替身存储（design §8.3 storage-owner-conflict）：不落盘、不混读旧域记录——
 * 基础审批结算照常、记录缺失可见，不伪称已保存。
 * @param {string} root - 存储根（诊断用）。
 * @returns {object} 与 traceStore 同形接口的替身（flush 屏障恒为通过——替身从不持有记录，
 *   也没有可丢失的未持久化行；替身不作 traceEntry 登记，屏障不会被根切换收尾消费）。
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
    barrierVersion: () => 0,
    flush: async () => ({ ok: true, unpersisted: 0, sessions: 0 }),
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
