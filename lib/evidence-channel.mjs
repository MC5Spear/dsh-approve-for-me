/**
 * dsh-approve-for-me — 发送确认的进程级通道（design §4.1.1 应答入口与 §7.1 发送确认协议）。
 *
 * 把按审批维度的挑战记录表（lib/review-evidence.mjs）挂进进程注册表：请求侧登记审批与
 * 接收方快照、签发挑战；RPC 侧（bridge 的 `answerReviewEvidence`／`reviewEvidenceState`）
 * 按宿主认证的订阅与会话核权后兑现应答。通道由协调域持有、跨配置代次共用（同
 * humanChannel 先例，design §5.1.1）；随域真实停止清空。
 *
 * 兑现语义（design §4.1.1「应答入口与唯一决定」）：订阅号只关联状态、投影和作答，不是
 * 鉴权凭据——每次应答重新核审批在场、会话匹配、挑战归属与状态；`answerReviewEvidence`
 * 只收发送选择，`send` 的晋升条件由记录表在提交点判定（审批仍活、未过原审查截止、接收方
 * 代次未变）；与 `answerPending` 的人工应答互不复用（发送阶段无人工登记）。
 *
 * @module dsh-approve-for-me/evidence-channel
 */
import { createEvidenceLedger } from './review-evidence.mjs';

/**
 * 创建发送确认通道。
 * @param {object} [deps] - 注入。
 * @param {() => string | undefined} [deps.epochProbeOf] - 提交点实测接收方代次的探针
 *   （生产由传输通道在提交点提供；缺省按登记时冻结的 destination 代次——用于通道单测，
 *   生产缺探针时 send 不晋升由调用方保证）。
 * @param {(subscriptionId: string) => boolean} [deps.watcherLiveOf] - 守候流活性判定
 *   （发送确认暂停恢复活流前置，design §4.2a/§7.1）：生产经运行面换入（bridge 守候流登记表）；
 *   缺省恒 false＝无活流不发布不等待（fail-closed）。
 * @param {(approvalId: string) => boolean} [deps.humanAnsweredOf] - 该审批已有人工结论的
 *   判定（发送确认暂停恢复互斥，design §4.2c）：人工先答后 publish 拒绝（human-answered）。
 * @param {() => number} [deps.pauseCapacityOf] - 暂停槽界读取器（发送确认暂停恢复执行位，design
 *   §4.2b：1＋并发 max＋队列 max）：返回在飞暂停票据容量；读取器在场而返回非有限数按满界
 *   拒绝（fail-closed），在飞票据占满时新挑战不弹卡（稳定码拒绝）。
 * @param {(approvalId: string) => void} [deps.onEffectiveConsent] - 生效 send 同意的观测
 *   回调（同意生效重投影）：send 且 effectiveConsent 落账时同步调用——生产由 index 接卡片
 *   重投影（pending.remaskCommand：命令与自由理由一并遮蔽），空窗内卡片不再示明文命令
 *   与理由原值；回调异常不影响记录表。
 * @returns {object} 通道操作面。
 */
export function createEvidenceChannel(deps = {}) {
  /**
   * 审批登记。
   * @type {Map<string, {ledger: object, sessionId: string, subscriptionIds: Set<string>,
   *   watcherIds: Set<string>, destination: object, deadlineAt: number, isLive: () => boolean,
   *   revision: number}>}
   */
  const approvals = new Map();
  /**
   * 挑战等待者（challengeId → 结算口）：请求侧经 `awaitAnswer` 挂起等待真人应答
   * （design §4.1.1——等待真人和恢复等位只用原审查截止）；应答兑现、结算清理或域清空时
   * 唤醒，等待 Promise 结算后由等待者自行读取记录表结果。
   * @type {Map<string, (value: void) => void>}
   */
  const answerWaiters = new Map();
  /**
   * 生效发送同意集（approvalId）：任一挑战按 send 且 effectiveConsent 落账即在场；
   * 供应面与审查传输门据此判定「确认原文只能经绑定传输送出」（§4.1.1/§6.2.1）。
   * @type {Set<string>}
   */
  const consentApprovals = new Set();
  /**
   * 暂停票据（发送确认暂停恢复执行位状态机，design §4.2b：协调域持有、跨配置代次存续、随进程
   * 重启失效）：approvalId → 票据。签发挑战前核容量；作答生效或到期清理（resume 由
   * 调度外层执行后经 clearPause 释放）。
   * @type {Map<string, object>}
   */
  const pauseTickets = new Map();
  /** 暂停票据单调令牌序（新令牌防旧释放回调误还）。 */
  let pauseTokenSeq = 0;

  /** 守候流活性判定（依赖注入；缺省恒 false＝fail-closed：无活流不发布不等待）。 */
  const watcherLiveOf = (subscriptionId) => {
    try {
      return typeof deps.watcherLiveOf === 'function' ? deps.watcherLiveOf(subscriptionId) === true : false;
    } catch {
      return false;
    }
  };

  /** 本审批至少一条**仍活**的守候流（真实可作答的投影入口；缺省 fail-closed）。 */
  const hasLiveWatcher = (approval) => [...approval.watcherIds].some((id) => watcherLiveOf(id) === true);

  /** 服务端修订号（客户端按服务端修订关联合并同会话多项；每次可答面变化递增）。 */
  const bumpRevision = (approval) => {
    if (approval !== undefined) approval.revision += 1;
  };

  /**
   * 记录守候流订阅号（发送确认暂停恢复活流前置）：`state`／`answer` 携带活订阅号到本会话审批——
   * 登记面占位号（`awaiting:` 前缀）与死流不构成活流。
   * @param {string} sessionId - 会话。
   * @param {string} subscriptionId - 守候流订阅号。
   * @returns {void}
   */
  function recordWatcher(sessionId, subscriptionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (typeof subscriptionId !== 'string' || subscriptionId.length === 0 || subscriptionId.startsWith('awaiting:')) return;
    if (watcherLiveOf(subscriptionId) !== true) return;
    for (const approval of approvals.values()) {
      if (approval.sessionId === sessionId) approval.watcherIds.add(subscriptionId);
    }
  }

  /** 生效发送同意观测（true＝本审批已有按 send 且生效的同意）。 */
  function effectiveConsentOf(approvalId) {
    return consentApprovals.has(approvalId);
  }

  /**
   * 同意目的地代次（盲审复审：同意绑定的是登记时接收方）：已有生效 send 同意时返回该
   * 审批登记目的地的 identityEpoch，供发送侧对照「当前快照＝同意时接收方」——应答后
   * 接收方变更（新快照）不得按原同意送原文。
   */
  function consentDestinationEpochOf(approvalId) {
    if (consentApprovals.has(approvalId) !== true) return undefined;
    return approvals.get(approvalId)?.destination?.identityEpoch;
  }

  /**
   * 登记一个进入发送确认面的审批（请求侧调用；destination 为 §6.2.1 已核验快照）。
   * @param {object} entry - 登记项。
   * @returns {{ok: boolean, code?: string}} 登记结果。
   */
  function registerApproval(entry) {
    const { approvalId, sessionId, subscriptionId, destination, deadlineAt, isLive } = entry ?? {};
    if (typeof approvalId !== 'string' || approvalId.length === 0
      || typeof sessionId !== 'string' || sessionId.length === 0
      || typeof subscriptionId !== 'string' || subscriptionId.length === 0
      || destination === null || typeof destination !== 'object' || typeof destination.identityEpoch !== 'string'
      || typeof deadlineAt !== 'number' || typeof isLive !== 'function') {
      return { ok: false, code: 'invalid-entry' };
    }
    const existing = approvals.get(approvalId);
    if (existing !== undefined) return { ok: false, code: 'already-registered' };
    approvals.set(approvalId, {
      ledger: createEvidenceLedger(),
      sessionId, destination, deadlineAt, isLive,
      subscriptionIds: new Set([subscriptionId]),
      watcherIds: new Set(),
      revision: 0,
    });
    return { ok: true };
  }

  /**
   * 挑战签发面（请求侧）：透传记录表 publishChallenge，订阅随挑战记录。
   *
   * 签发前置（发送确认暂停恢复，design §4.2a/c）：①审批仍活（不再活＝不签发，稳定码
   * approval-not-live）；②该审批至少一条活守候流订阅（登记面占位号不构成活流——无活流
   * 按 no-live-subscription 拒绝：不发布、不挂等待，审查按缺证路径继续）；③人工已先答
   * （审批已有人工结论）按 human-answered 拒绝（互斥——等待证据期间人工面不可答，人工
   * 面已结算的不再弹卡）；④在飞暂停票据占满暂停槽界时按 pause-capacity-full 拒绝
   * （不弹卡）。
   * @param {string} approvalId - 审批。
   * @param {object} request - 记录表签发请求（candidateIds 等；sessionId/subscriptionId/
   *   answerer/destination/deadlineAt 由本通道按登记补齐）。
   * @returns {object} 记录表签发结果。
   */
  function publish(approvalId, request) {
    const approval = approvals.get(approvalId);
    if (approval === undefined) return { ok: false, code: 'unknown-approval' };
    if (approval.isLive() !== true) return { ok: false, code: 'approval-not-live' };
    // 活流前置（守候流活性）：守候流登记的随机号经 state/answer 落入 watcherIds——至少
    // 一条仍活才签发（等待中断流不立即取消 §7.1，此处只做签发时点核验）。
    if ([...approval.watcherIds].some((id) => watcherLiveOf(id) === true) !== true) {
      return { ok: false, code: 'no-live-subscription' };
    }
    if (typeof deps.humanAnsweredOf === 'function' && deps.humanAnsweredOf(approvalId) === true) {
      return { ok: false, code: 'human-answered' };
    }
    // 暂停槽界（发送确认暂停恢复，design §4.2b）：依赖在场而界不可读（运行面探针未挂载）按满界
    // 拒绝（fail-closed——不发布等待型挑战）；依赖整体缺席（测试域显式不设界）不检查。
    if (typeof deps.pauseCapacityOf === 'function') {
      const pauseCapacity = deps.pauseCapacityOf();
      if (typeof pauseCapacity !== 'number' || !Number.isFinite(pauseCapacity)) {
        return { ok: false, code: 'pause-capacity-full' };
      }
      if (pauseTickets.size >= Math.max(0, Math.floor(pauseCapacity))) {
        return { ok: false, code: 'pause-capacity-full' };
      }
    }
    const subscriptionId = typeof request?.subscriptionId === 'string' ? request.subscriptionId : [...approval.subscriptionIds][0];
    const published = approval.ledger.publishChallenge({
      ...(request ?? {}),
      approvalId,
      sessionId: approval.sessionId,
      subscriptionId,
      destination: approval.destination,
      deadlineAt: approval.deadlineAt,
    });
    if (published.ok === true) bumpRevision(approval);
    return published;
  }

  /**
   * 暂停票据登记（发送确认暂停恢复，design §4.2b）：请求侧到达可暂停边界后登记——等待期间三窗
   * 已释放，票据承载恢复所需引用（调度外层持有恢复态本体）。同一审批重复登记（旧票未清
   * 即再次暂停）保留首票并带 already-paused 标记，由调用方按异常路径收束。
   * @param {string} approvalId - 审批。
   * @param {object} ticket - 票据（`{challengeId, sessionId, modelRoute, pausedAt}`）。
   * @returns {{ok: boolean, code?: string, resumeToken?: string}} 登记结果（resumeToken
   *   随票据单调递增——旧释放回调的迟到清理不误伤新票）。
   */
  function recordPause(approvalId, ticket) {
    if (typeof approvalId !== 'string' || approvalId.length === 0
      || typeof ticket?.challengeId !== 'string' || ticket.challengeId.length === 0) {
      return { ok: false, code: 'invalid-ticket' };
    }
    const approval = approvals.get(approvalId);
    if (approval === undefined) return { ok: false, code: 'unknown-approval' };
    const existing = pauseTickets.get(approvalId);
    if (existing !== undefined) return { ok: false, code: 'already-paused', resumeToken: existing.resumeToken };
    pauseTokenSeq += 1;
    const resumeToken = `resume-${pauseTokenSeq}`;
    pauseTickets.set(approvalId, {
      approvalId,
      challengeId: ticket.challengeId,
      sessionId: approval.sessionId,
      modelRoute: typeof ticket.modelRoute === 'string' ? ticket.modelRoute : undefined,
      pausedAt: Number.isFinite(ticket.pausedAt) ? ticket.pausedAt : Date.now(),
      resumeToken,
    });
    bumpRevision(approval);
    return { ok: true, resumeToken };
  }

  /** 暂停票据读取（answerPending 互斥与外层恢复共用）。 */
  function pauseTicketOf(approvalId) {
    return typeof approvalId === 'string' ? pauseTickets.get(approvalId) : undefined;
  }

  /** 暂停票据释放（恢复执行或收束后调用；幂等，迟到清理按 resumeToken 不误伤新票）。 */
  function clearPause(approvalId, resumeToken) {
    const ticket = typeof approvalId === 'string' ? pauseTickets.get(approvalId) : undefined;
    if (ticket === undefined) return false;
    if (typeof resumeToken === 'string' && resumeToken !== ticket.resumeToken) return false;
    pauseTickets.delete(approvalId);
    bumpRevision(approvals.get(approvalId));
    return true;
  }

  /** 候选登记面（请求侧透传；可兑现证明由记录表强制）。 */
  function registerCandidate(approvalId, entry) {
    const approval = approvals.get(approvalId);
    if (approval === undefined) return { ok: false, code: 'unknown-approval' };
    const registered = approval.ledger.registerCandidate(entry);
    if (registered.ok === true) bumpRevision(approval);
    return registered;
  }

  /**
   * 本审批当前仍可索取的候选（请求内核对面，不构成浏览器可作答投影）。
   * @param {string} approvalId - 审批。
   * @returns {object[]} 候选摘要（无正文；无审批/已结算为空数组）。
   */
  function candidatesOf(approvalId) {
    return approvals.get(approvalId)?.ledger.pendingCandidatesOf(approvalId) ?? [];
  }

  /**
   * 本审批全部已登记候选的 id（模型请求核对用；包含已锁／已拒，让签发面给出准确的
   * candidate-locked／candidate-denied 稳定码）。
   * @param {string} approvalId - 审批。
   * @returns {string[]} candidateId 列表（无审批/已结算为空数组）。
   */
  function candidateIdsOf(approvalId) {
    return approvals.get(approvalId)?.ledger.candidateIdsOf(approvalId) ?? [];
  }

  /**
   * 本审批当前是否**真正可作答**（仍有未消费、未过原审查截止的挑战，且审批仍活）：
   * `pendingSessions` 的发送确认可作答口径；只有活订阅不证明有效挑战。
   * @param {string} approvalId - 审批。
   * @returns {boolean} 是否存在可作答挑战。
   */
  function pendingChallengeOf(approvalId) {
    const approval = approvals.get(approvalId);
    if (approval === undefined || approval.isLive() !== true) return false;
    return approval.ledger.answerableChallengeOf(approvalId) !== undefined;
  }

  /**
   * RPC 兑现（`approveForMe/answerReviewEvidence`）：按宿主认证的订阅与会话核权，提交点
   * 判定见记录表。统一失败形态 `not-pending`（不透露条目是否存在）。
   * @param {object} params - 应答参数。
   * @param {string} params.subscriptionId - 有效浏览器订阅。
   * @param {string} params.sessionId - 发起会话。
   * @param {string} params.approvalId - 审批。
   * @param {string} params.challengeId - 挑战。
   * @param {'send' | 'withhold'} params.choice - 选择。
   * @returns {{status: 'recorded', choice: string, effectiveConsent: boolean, failure?: string} |
   *   {status: 'not-pending'}} 记录表提交结果。
   */
  function answer(params) {
    const { subscriptionId, sessionId, approvalId, challengeId, choice } = params ?? {};
    if (typeof subscriptionId !== 'string' || typeof sessionId !== 'string'
      || typeof approvalId !== 'string' || typeof challengeId !== 'string') {
      return { status: 'not-pending' };
    }
    const approval = approvals.get(approvalId);
    if (approval === undefined) return { status: 'not-pending' };
    // 每次应答重新核：会话匹配（订阅号本身的核权在承载层完成——bridge 对守候流活表核
    // 「活流＋同 peer」后才进入本通道；登记面的占位号只标记「等待浏览器守候流」归属，
    // 不承担核权。盲审中-2：占位号与守候流 randomUUID 恒不匹配曾使确认面永远 not-pending）。
    if (approval.sessionId !== sessionId) {
      return { status: 'not-pending' };
    }
    // 守候流活号登记（守候流活性）：作答面到来的活订阅号记入本会话审批的活流集合。
    recordWatcher(sessionId, subscriptionId);
    const epoch = typeof deps.epochProbeOf === 'function' ? deps.epochProbeOf(approvalId, approval.destination) : approval.destination.identityEpoch;
    const result = approval.ledger.submitAnswer(
      { challengeId, choice },
      { approvalLive: approval.isLive(), currentIdentityEpoch: epoch },
    );
    // 生效发送同意观测（原文专用路由准入/§6.2.1 确认原文门）：send 且 effectiveConsent 落账即标记本
    // 审批——供应面与审查传输门据此判定「原文只能经绑定传输送出」；结算清理随审批删除失效。
    // 同意生效通知（同意生效重投影）：观测回调即时驱动卡片重投影与出口档位切换，不等下一次
    // 常规投影时机（空窗内卡片不再示明文命令）；回调故障只记审计面事实，不回滚同意。
    if (result?.status === 'recorded' && result.choice === 'send' && result.effectiveConsent === true) {
      consentApprovals.add(approvalId);
      try {
        deps.onEffectiveConsent?.(approvalId);
      } catch { /* 观测回调故障不影响记录表与同意效力 */ }
    }
    // 应答兑现即唤醒等待者（结算口只通知；结果由等待者按记录表状态读取——挑战已消费，
    // 二次读取自然按 not-pending 或决定表收束，不在此传递可伪造正文）。
    if (result?.status === 'recorded') bumpRevision(approval);
    answerWaiters.get(challengeId)?.();
    return result;
  }

  /**
   * 等待一条挑战的应答（design §4.1.1「由缺口到等待」——工具执行在确认面上暂停，真
   * 人经 `answerReviewEvidence` 兑现后恢复）。等待只用原审查截止；到期或请求取消时按
   * `{status:'expired'}` 收束，审批结算/域清空按 `{status:'not-pending'}` 收束——等待
   * 本身不产生发送事实，恢复后凭记录表决定表读取有效同意与否。
   * @param {object} params - 等待参数。
   * @param {string} params.approvalId - 审批。
   * @param {string} params.challengeId - 挑战。
   * @param {number} [params.deadlineAt] - 截止毫秒时间戳（缺省取审批登记的原审查截止）。
   * @param {AbortSignal} [params.signal] - 请求取消信号。
   * @param {() => number} [params.now] - 时钟注入（测试）。
   * @returns {Promise<{status: 'answered'} | {status: 'expired'} | {status: 'not-pending'}>} 等待结果。
   */
  function awaitAnswer(params) {
    const { approvalId, challengeId, deadlineAt, signal, now = Date.now } = params ?? {};
    if (typeof approvalId !== 'string' || typeof challengeId !== 'string') {
      return Promise.resolve({ status: 'not-pending' });
    }
    const approval = approvals.get(approvalId);
    const deadline = Number.isFinite(deadlineAt) ? deadlineAt : approval?.deadlineAt;
    if (approval === undefined || Number.isFinite(deadline) !== true) {
      return Promise.resolve({ status: 'not-pending' });
    }
    // 已答竞态（发送确认暂停恢复：等待挂到协调域后，应答可能在暂停出场与等待注册之间先行兑现）：
    // 挑战已不在待答面（被消费或废弃）即按 answered 立即收束——恢复段凭记录表决定表读取
    // 实际结果（未取得决定按 not-pending 诚实回喂）。
    const stillPending = approval.ledger
      .pendingChallengesOf(approvalId)
      .some((challenge) => challenge.challengeId === challengeId);
    if (stillPending !== true) {
      return Promise.resolve({ status: 'answered' });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done === true) return;
        done = true;
        answerWaiters.delete(challengeId);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ status: 'expired' }), Math.max(0, deadline - now()));
      const onAbort = () => finish({ status: 'expired' });
      if (signal?.aborted === true) {
        finish({ status: 'expired' });
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      answerWaiters.set(challengeId, () => finish({ status: 'answered' }));
    });
  }

  /**
   * 状态投影（`approveForMe/reviewEvidenceState`）：只投影**可兑现**的服务端状态。
   *
   * 三支（design §7.1 发送确认协议）：
   *  - `awaiting-answer`：有未消费、未过原审查截止的挑战，且本审批有活守候流（真实可作答
   *    的投影入口）——带 `challengeId/materialFixed/deadlineKind=review/deadlineAt` 及安全
   *    摘要（类别／安全位置／区间／原因／用途＋已核验接收方），无正文、无路径参数、无原文
   *    摘要；
   *  - `resuming-evidence`：已接受**生效的** send 选择、仍等执行位且尚未交付传输——只读，
   *    只带审批标识、阶段、原截止、材料固定与交付状态，不带 challengeId／条目／应答入口；
   *  - `awaiting-challenge`：仅有未锁候选的登记摘要（未提出问题，不构成可作答状态，无
   *    challengeId）。
   *
   * 未提出问题、挑战已消费、审批不活、页面活性缺失或状态不可核验时一律 `not-pending`
   * （不投影挑战、不伪造可作答）。`revision` 是服务端单调修订号，客户端按它关联同一会话
   * 多项的合并与撤换。同会话多审批并存时按轮次择一投影（发送确认暂停恢复）：先全会话找可作答
   * 挑战，再退回只读恢复态，最后才是登记摘要——恢复等位与摘要都不得遮住另一审批的
   * 可作答按钮；`approvalId` 在场时只投影该审批（定向读取/作答），缺省才全会话择一。
   * @param {object} params - 查询参数。
   * @param {string} params.subscriptionId - 活守候流订阅号（只关联状态与作答，不是鉴权凭据）。
   * @param {string} params.sessionId - 发起会话。
   * @param {string} [params.approvalId] - 指定审批（多请求合并时的直接寻址；缺省按全会话择一）。
   * @returns {{status: 'ok', approvalId: string, phase: string, revision: number, challengeId?: string,
   *   deadlineAt: number, deadlineKind: 'review', materialFixed: true,
   *   items?: object[], recipient?: object, delivery?: string} | {status: 'not-pending'}} 投影。
   */
  function state(params) {
    const { subscriptionId, sessionId, approvalId } = params ?? {};
    if (typeof subscriptionId !== 'string' || typeof sessionId !== 'string') return { status: 'not-pending' };
    // 守候流活号登记（守候流活性）：拉取投影的活订阅号记入本会话审批的活流集合——
    // 浏览器开守候流后先 state 再 publish 是常规次序，publish 据此见到活流。
    recordWatcher(sessionId, subscriptionId);
    // 匹配本次查询的审批（会话一致、审批仍活；approvalId 在场时定向到该审批）。
    const matched = [];
    for (const [currentApprovalId, approval] of approvals) {
      if (approvalId !== undefined && currentApprovalId !== approvalId) continue;
      // 会话匹配即可（订阅核权在承载层完成，见 answer 同款注释）；守候流 randomUUID 与
      // 登记面占位号不同形，has 校验曾使投影永远 not-pending（盲审中-2）。
      if (approval.sessionId !== sessionId) continue;
      if (approval.isLive() !== true) continue;
      matched.push([currentApprovalId, approval]);
    }
    // 第一轮：**全会话先选可作答挑战**（发送确认暂停恢复双挑战投影）。旧实现按登记次序先遇
    // resuming-evidence 即 return，同会话另一审批的可作答挑战被只读恢复态挡住（两页都得
    // 到恢复说明、B 的按钮没有入口）。可作答＝真实存在未消费、未过原审查截止的挑战，
    // **且**有活守候流（真实可作答投影入口）；只有活订阅不证明任何特定请求已具备有效挑战。
    for (const [currentApprovalId, approval] of matched) {
      if (hasLiveWatcher(approval) !== true) continue;
      const challengesPending = approval.ledger.pendingChallengesOf(currentApprovalId);
      if (challengesPending.length === 0) continue;
      const live = challengesPending.filter((challenge) => challenge.deadlineAt > Date.now());
      if (live.length === 0) continue;
      const challenge = live[live.length - 1];
      return {
        status: 'ok', approvalId: currentApprovalId, phase: 'awaiting-answer',
        revision: approval.revision,
        challengeId: challenge.challengeId,
        deadlineAt: challenge.deadlineAt,
        deadlineKind: 'review',
        materialFixed: true,
        items: challenge.items,
        recipient: {
          provider: approval.destination.provider, model: approval.destination.model,
          recipientLabel: approval.destination.recipientLabel,
        },
      };
    }
    // 第二轮：无可作答挑战才退回只读恢复等位分支（design §5.1.2／§7.1）：仅在**已接受
    // 生效 send 选择**、票据仍在场（等执行位／未交付）时投影——带原截止与「尚未交付」
    // 事实，不带挑战或应答按钮。
    for (const [currentApprovalId, approval] of matched) {
      if (hasLiveWatcher(approval) !== true) continue;
      const pauseTicket = pauseTickets.get(currentApprovalId);
      if (pauseTicket === undefined) continue;
      const decision = approval.ledger.decisionOf(pauseTicket.challengeId);
      if (decision?.choice === 'send' && decision.effectiveConsent === true) {
        return {
          status: 'ok', approvalId: currentApprovalId, phase: 'resuming-evidence',
          revision: approval.revision,
          deadlineAt: approval.deadlineAt,
          deadlineKind: 'review',
          materialFixed: true,
          delivery: 'not-dispatched',
        };
      }
    }
    // 第三轮：登记摘要（未提出问题）：不是可作答状态——无 challengeId、无应答按钮；仅用于
    // 让模型/页面知道缺口已登记、候选可索取（是否可兑现由候选的 canSupply 证明）。
    for (const [currentApprovalId, approval] of matched) {
      const candidates = approval.ledger.pendingCandidatesOf(currentApprovalId);
      if (candidates.length > 0) {
        return {
          status: 'ok', approvalId: currentApprovalId, phase: 'awaiting-challenge',
          revision: approval.revision,
          deadlineAt: approval.deadlineAt,
          deadlineKind: 'review',
          materialFixed: true,
          items: candidates,
          recipient: {
            provider: approval.destination.provider, model: approval.destination.model,
            recipientLabel: approval.destination.recipientLabel,
          },
        };
      }
    }
    return { status: 'not-pending' };
  }

  /** 结算清理（审批结算时调用；拒绝记忆保存至本次结算为止）。 */
  function settle(approvalId) {
    const approval = approvals.get(approvalId);
    if (approval === undefined) return;
    // 定向唤醒该审批的等待者（等待者醒来重读决定表——挑战已随记录表废弃，自然 not-pending）。
    for (const challengeId of approval.ledger.challengeIdsOf(approvalId)) {
      answerWaiters.get(challengeId)?.();
    }
    approval.ledger.dispose();
    approvals.delete(approvalId);
    consentApprovals.delete(approvalId);
    // 暂停票据随审批结算一并清（发送确认暂停恢复：等待中的恢复外层醒来后按 not-pending 收束）。
    pauseTickets.delete(approvalId);
  }

  /** 域停止清空（跨代共用内存态随域真实停止清空）。 */
  function clear() {
    approvals.clear();
    consentApprovals.clear();
    pauseTickets.clear();
    for (const wake of [...answerWaiters.values()]) wake();
    answerWaiters.clear();
  }

  /**
   * 读取一条挑战的最终决定（等待者恢复后凭此读有效同意）。
   * @param {string} approvalId - 审批。
   * @param {string} challengeId - 挑战。
   * @returns {object | undefined} 决定（同记录表 decisionOf）。
   */
  function decisionOf(approvalId, challengeId) {
    return approvals.get(approvalId)?.ledger?.decisionOf?.(challengeId);
  }

  /**
   * 审批的发送确认面内部摘要（design §8.2.1 记录层消费，非 RPC 投影）：是否曾询问、
   * 决定枚举（选择/有效同意/失败稳定码——无正文无凭据）与实际绑定的供应商模型。
   * 未登记审批按「未询问」如实返回；发出可观测性本期无传输边界观测，恒 `unknown`。
   * @param {string} approvalId - 审批。
   * @returns {{asked: boolean, decisions?: object[], recipient?: object, delivery: string}} 摘要。
   */
  function summaryOf(approvalId) {
    const approval = approvals.get(approvalId);
    if (approval === undefined) return { asked: false, delivery: 'unknown' };
    return {
      asked: true,
      decisions: approval.ledger.decisionSummaryOf(approvalId),
      recipient: {
        provider: approval.destination.provider,
        model: approval.destination.model,
        recipientLabel: approval.destination.recipientLabel,
      },
      delivery: 'unknown',
    };
  }

  return {
    registerApproval, registerCandidate, candidatesOf, candidateIdsOf, pendingChallengeOf, publish, answer,
    awaitAnswer, decisionOf, effectiveConsentOf, consentDestinationEpochOf, summaryOf, state, settle, clear,
    recordPause, pauseTicketOf, clearPause,
  };
}
