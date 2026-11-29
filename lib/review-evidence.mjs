/**
 * dsh-approve-for-me — 必要资料发送确认的服务端挑战生命周期（design §4.1.1／§6.2.1）。
 *
 * 本模块是发送确认链的无状态核心骨架：候选登记、挑战签发、应答提交与拒绝记忆的判定
 * 语义。RPC 端点（`approveForMe/answerReviewEvidence`、`reviewEvidenceState`、
 * `subscribeReviewEvidence`）、浏览器订阅流、暂停描述符与恢复执行位由接线层消费本模块；
 * 这里只承载可独立判定的不变量：
 *  - `send` 只是资料发送选择，不是操作授权——提交成功至多产出「有效同意」（可发送原文
 *    的前置事实），永不产生审批 allow（`answerPending` 的人工分支独立，不由发送选择
 *    直达）；
 *  - 取消后不发送：审批已取消或已结算时提交按 `not-pending` 拒绝，不记录有效同意；
 *  - 绑定失效不晋升：实际接收方的 `identityEpoch` 与挑战签发时不一致，`send` 只记录选
 *    择与失败、不晋升为有效同意；
 *  - 挑战一次有效：第二次应答、迟到或旧挑战统一 `not-pending`，不透露条目是否存在；
 *  - 同意一次性消费：晋升成功的 `send` 消费本卡候选，已同意资料不再入卡（同一资料不
 *    重复询问）；恰在审查截止时点的提交不晋升有效同意（与侧栏可作答判定同口径）；
 *  - 可兑现确认：候选登记必须由生产者证明「有效确认后能按同一来源取回确切原文字节」
 *    （`canSupply`），无法证明的候选不登记、不成卡、不投影；
 *  - 拒绝记忆按来源定位、对象身份及区间保存至本次结算：重叠或扩大范围不能重新索取
 *    已拒部分。
 *
 * 容量界（design §4.1.1「由缺口到等待」）：每卡至多 4 项、每审批至多 2 张卡、每审批内
 * 部候选及决定表合计至多 32 个对象条目。`check` 与失败原因为闭集；正文、自由理由、目
 * 标路径、接收方、用户应答和范围均不进本模块的登记面（候选只保存引用、预期范围与核
 * 验信息，不为等待另存正文）。
 * @module dsh-approve-for-me/review-evidence
 */
import { randomBytes } from 'node:crypto';

/** 核对用途闭集（design §4.1.1）。 */
export const EVIDENCE_CHECKS = Object.freeze([
  'operation-target', 'operation-payload', 'side-effect', 'authorization',
  'restriction-or-revocation', 'external-condition',
]);

/** 候选失败原因闭集（design §3.4.1「可以请求发送的缺口」；reason-unknown 仅回顾记录缺项）。 */
export const EVIDENCE_REASONS = Object.freeze([
  'redaction-ambiguous', 'redaction-timeout', 'redaction-failed', 'redaction-resource', 'reason-unknown',
]);

/** 应答闭集（design §4.1.1「应答入口与唯一决定」）。 */
export const EVIDENCE_CHOICES = Object.freeze(['send', 'withhold']);

/**
 * 隔离稳定码 → 候选失败原因（§3.4.1 闭集）：超时→redaction-timeout、容量/资源/队列→
 * redaction-resource、启动失败/崩溃/未知→redaction-failed、裸口令边界歧义→
 * redaction-ambiguous。取消与共享账本类不映射（null＝不产生候选——那类缺口不能靠询问
 * 改变，也不伪造可兑现候选）。
 * @param {string} code - 隔离稳定码。
 * @returns {string | null} EVIDENCE_REASONS 成员或 null。
 */
export function evidenceReasonOf(code) {
  if (code === 'E_ISOLATION_TIMEOUT') return 'redaction-timeout';
  if (code === 'E_ISOLATION_CAPACITY' || code === 'E_ISOLATION_RESOURCE' || code === 'E_ISOLATION_QUEUE_FULL') return 'redaction-resource';
  if (code === 'E_ISOLATION_START_FAILED' || code === 'E_ISOLATION_CRASH') return 'redaction-failed';
  if (code === 'redaction-ambiguous') return 'redaction-ambiguous';
  return null;
}

/** 容量界（每卡项数／每审批卡片数／候选与决定合计条目数）。 */
export const EVIDENCE_CAPACITY = Object.freeze({ perCard: 4, cardsPerApproval: 2, entriesPerApproval: 32 });

/** 一次性不可猜测 id（128 位随机 hex）。 */
const freshId = () => randomBytes(16).toString('hex');

/**
 * 创建一份按审批维度的发送确认记录表（每审批一个实例；生命周期至本次结算）。
 * @returns {object} 记录表操作面（见各方法 JSDoc）。
 */
export function createEvidenceLedger() {
  /** @type {Map<string, object>} 候选登记（candidateId → 候选）。 */
  const candidates = new Map();
  /** @type {Map<string, object>} 挑战登记（challengeId → 挑战）。 */
  const challenges = new Map();
  /** @type {Map<string, number>} 每审批已发卡计数。 */
  const cardsIssued = new Map();
  /** @type {Array<{locator: string, objectId: string, version: string, start: number, end: number}>} 拒绝记忆。 */
  const denials = [];
  /** @type {Array<{challengeId: string, choice: string, at: number, effective: boolean, failure?: string}>} 应答决定表。 */
  const decisions = [];
  /**
   * 已由**生效 send 同意**消费的候选（candidateId）：同意一次性消费——同一资料不重复询问，
   * 已同意候选退出可索取面且不得再签发（续取已同意原文仍按 candidateId 寻址，不受影响）。
   * @type {Set<string>}
   */
  const consentedCandidates = new Set();

  const entryCountOf = (approvalId) => {
    let count = 0;
    for (const candidate of candidates.values()) {
      if (candidate.approvalId === approvalId) count += 1;
    }
    return count + decisions.filter((row) => challenges.get(row.challengeId)?.approvalId === approvalId).length;
  };

  /**
   * 登记一个可请求发送的候选（design §3.4.1：仍有权读取、身份与版本明确、原文范围能
   * 显示且能按现有预算重新核实的已知资料）。
   *
   * 可兑现合同（发送确认暂停恢复「可兑现确认只在真实投影时给」）：生产者必须显式声明
   * `canSupply: true`——确认后能按同一来源取回该确切原文字节。无法证明重取（无界歧义
   * 只知道失败、版本／范围不可定位、敏感拒读、越界、原请求未固定、无可信页面、委派、
   * 超时或无额度）的候选不登记：不伪造候选、不签发卡，模型只能按缺证继续。
   * @param {object} entry - 候选登记项。
   * @param {string} entry.approvalId - 所属审批。
   * @param {'operation' | 'history' | 'local'} entry.kind - 资料类别。
   * @param {string} entry.locator - 安全位置（来源定位；不含正文）。
   * @param {string} entry.objectId - 对象身份（本地定位与对象身份任一相同都参与拒绝比对）。
   * @param {string} entry.version - 版本标识。
   * @param {{start: number, end: number}} entry.range - 确切 UTF-8 半开区间。
   * @param {string} entry.reason - 失败原因（EVIDENCE_REASONS 闭集）。
   * @param {string} entry.check - 关联必要核对（EVIDENCE_CHECKS 闭集）。
   * @param {true} entry.canSupply - 确认后可重取同一来源确切原文字节的生产者证明。
   * @returns {{ok: true, candidateId: string} | {ok: false, code: string}} 登记结果。
   */
  function registerCandidate(entry) {
    if (entry === null || typeof entry !== 'object') return { ok: false, code: 'invalid-entry' };
    const { approvalId, kind, locator, objectId, version, range, reason, check, canSupply } = entry;
    if (typeof approvalId !== 'string' || approvalId.length === 0) return { ok: false, code: 'invalid-approval' };
    if (kind !== 'operation' && kind !== 'history' && kind !== 'local') return { ok: false, code: 'invalid-kind' };
    if (typeof locator !== 'string' || typeof objectId !== 'string' || typeof version !== 'string') return { ok: false, code: 'invalid-identity' };
    if (EVIDENCE_REASONS.includes(reason) !== true) return { ok: false, code: 'invalid-reason' };
    if (EVIDENCE_CHECKS.includes(check) !== true) return { ok: false, code: 'invalid-check' };
    if (range === null || typeof range !== 'object' || Number.isInteger(range.start) !== true
      || Number.isInteger(range.end) !== true || range.start < 0 || range.end <= range.start) {
      return { ok: false, code: 'invalid-range' };
    }
    // 可兑现确认的唯一入口：生产者证明「确认后能按同一来源取回确切原文字节」。缺席、
    // 非 true 或未知形态一律不登记——模型看不到候选就不会索取，避免出现答了也取不回
    // 原文的确认卡（发送确认暂停恢复）。
    if (canSupply !== true) return { ok: false, code: 'not-suppliable' };
    if (entryCountOf(approvalId) >= EVIDENCE_CAPACITY.entriesPerApproval) return { ok: false, code: 'capacity-entries' };
    const candidateId = freshId();
    candidates.set(candidateId, {
      candidateId, approvalId, kind, locator, objectId, version, range: { ...range }, reason, check, canSupply: true,
    });
    return { ok: true, candidateId };
  }

  /**
   * 取仍有效（未拒、未被任何未决或已决挑战锁定）的候选摘要。
   * @param {string} approvalId - 所属审批。
   * @returns {object[]} 候选摘要（无原文）。
   */
  function pendingCandidatesOf(approvalId) {
    const locked = new Set();
    for (const challenge of challenges.values()) {
      if (challenge.approvalId === approvalId && challenge.status === 'pending') {
        for (const item of challenge.items) locked.add(item.candidateId);
      }
    }
    const out = [];
    for (const candidate of candidates.values()) {
      if (candidate.approvalId === approvalId && locked.has(candidate.candidateId) !== true) {
        // 已拒候选不再出现在可索取面（拒绝记忆保存至本次结算：重发同卡、换名或扩大
        // 范围都不能重新索取已拒部分）。
        if (isDenied({ locator: candidate.locator, objectId: candidate.objectId, version: candidate.version, ...candidate.range }) === true) continue;
        // 生效 send 同意一次性消费：已同意资料不重复询问，不再出现在可索取面（续取经
        // candidateIdsOf 按 candidateId 寻址，不走本面）。
        if (consentedCandidates.has(candidate.candidateId) === true) continue;
        out.push({
          candidateId: candidate.candidateId, kind: candidate.kind, locator: candidate.locator,
          range: { ...candidate.range }, reason: candidate.reason, check: candidate.check,
        });
      }
    }
    return out;
  }

  /**
   * 取本审批待应答的挑战摘要（签发未决——守候流与等待者恢复的投影面）。
   * @param {string} approvalId - 所属审批。
   * @returns {{challengeId: string, items: object[], deadlineAt: number}[]} 待答挑战
   *   （候选已随签发锁定；投影无正文、无 destination 代次之外的秘密）。
   */
  function pendingChallengesOf(approvalId) {
    const out = [];
    for (const challenge of challenges.values()) {
      if (challenge.approvalId === approvalId && challenge.status === 'pending') {
        out.push({
          challengeId: challenge.challengeId,
          items: challenge.items.map((item) => ({
            candidateId: item.candidateId, kind: item.kind, locator: item.locator,
            range: { ...item.range }, reason: item.reason, check: item.check,
          })),
          deadlineAt: challenge.deadlineAt,
        });
      }
    }
    return out;
  }

  /**
   * 列出某审批全部已登记候选的 id（模型请求核对用：包含已被未决挑战锁定、已拒或已由
   * 生效 send 同意消费的候选，让签发面返回更准确的 candidate-locked／candidate-denied／
   * candidate-consumed 稳定码，而不是把它们伪装成未知候选；已同意候选的 id 同时供续取
   * 已同意原文寻址——续取不重新确认）。
   * @param {string} approvalId - 所属审批。
   * @returns {string[]} candidateId 列表。
   */
  function candidateIdsOf(approvalId) {
    const out = [];
    for (const candidate of candidates.values()) {
      if (candidate.approvalId === approvalId && candidate.canSupply === true) out.push(candidate.candidateId);
    }
    return out;
  }

  /**
   * 取某审批当前**真正可作答**的挑战摘要（未消费、未过原审查截止）。服务端可作答判定的
   * 唯一依据：只有活浏览器订阅不证明任何特定请求已具备有效挑战（发送确认暂停恢复）。
   * @param {string} approvalId - 所属审批。
   * @param {number} [now] - 时钟（测试注入）。
   * @returns {{challengeId: string, deadlineAt: number, createdAt: number} | undefined} 挑战摘要。
   */
  function answerableChallengeOf(approvalId, now = Date.now()) {
    let found;
    for (const challenge of challenges.values()) {
      if (challenge.approvalId !== approvalId || challenge.status !== 'pending') continue;
      if (challenge.deadlineAt <= now) continue;
      if (found === undefined || challenge.createdAt >= found.createdAt) found = challenge;
    }
    return found === undefined
      ? undefined
      : { challengeId: found.challengeId, deadlineAt: found.deadlineAt, createdAt: found.createdAt };
  }

  /**
   * 签发一张发送确认卡（原子生效：整张清单一次锁定；按钮对整张清单原子生效）。
   * @param {object} request - 签发请求。
   * @param {string} request.approvalId - 所属审批。
   * @param {string} request.sessionId - 发起会话。
   * @param {string} request.subscriptionId - 有效浏览器订阅（守候流签发；订阅号只关联状态
   *   与作答，不是鉴权凭据——每次应答重新核主体、会话与挑战状态）。
   * @param {string} request.answerer - 宿主验证的可作答主体（浏览器 owner）。
   * @param {object} request.destination - 已核验接收方（§6.2.1 prepareReviewDelivery 产物：
   *   provider/model/origin/recipientLabel/identityEpoch）。
   * @param {number} request.deadlineAt - 原审查截止（毫秒时间戳；等待真人只用原审查截止）。
   * @param {string[]} request.candidateIds - 本卡候选（至多 4 项，须均为本审批有效候选）。
   * @param {Object<string, string>} [request.checks] - 请求侧按候选声明的必要核对（candidateId
   *   → check；与候选固有 check 不一致按 `check-mismatch` 拒绝——卡面「需要核对」取候选
   *   固有值，不允许请求侧换用途索卡）。
   * @returns {{ok: true, challengeId: string, revision: number, items: object[]} |
   *   {ok: false, code: string}} 签发结果。
   */
  function publishChallenge(request) {
    const { approvalId, sessionId, subscriptionId, answerer, destination, deadlineAt, candidateIds, checks } = request ?? {};
    if (typeof approvalId !== 'string' || typeof sessionId !== 'string' || typeof subscriptionId !== 'string'
      || typeof answerer !== 'string' || typeof deadlineAt !== 'number') {
      return { ok: false, code: 'invalid-challenge' };
    }
    if (destination === null || typeof destination !== 'object' || typeof destination.provider !== 'string'
      || typeof destination.model !== 'string' || typeof destination.identityEpoch !== 'string') {
      return { ok: false, code: 'invalid-destination' };
    }
    if (Array.isArray(candidateIds) !== true || candidateIds.length === 0
      || candidateIds.length > EVIDENCE_CAPACITY.perCard) {
      return { ok: false, code: 'invalid-items' };
    }
    const items = [];
    for (const candidateId of candidateIds) {
      const candidate = candidates.get(candidateId);
      if (candidate === undefined || candidate.approvalId !== approvalId) return { ok: false, code: 'unknown-candidate' };
      // 生效 send 同意一次性消费：同意过的资料不再询问（稳定码明确区分于未决卡锁定）。
      if (consentedCandidates.has(candidateId) === true) return { ok: false, code: 'candidate-consumed' };
      // 重复索取防御：已被未决挑战锁定（原子清单一次锁定）或落在拒绝记忆区间（withhold
      // 保存至本次结算）的候选不得再次签发——模型重发同卡或扩大范围都按同码拒绝。
      if (pendingCandidatesOf(approvalId).some((entry) => entry.candidateId === candidateId) !== true) {
        return { ok: false, code: 'candidate-locked' };
      }
      if (isDenied({ locator: candidate.locator, objectId: candidate.objectId, version: candidate.version, ...candidate.range }) === true) {
        return { ok: false, code: 'candidate-denied' };
      }
      // 请求侧声明的必要核对与候选固有用途不一致＝换用途索卡，拒绝（卡面取候选固有 check）。
      if (checks !== undefined && checks[candidateId] !== undefined && checks[candidateId] !== candidate.check) {
        return { ok: false, code: 'check-mismatch' };
      }
      items.push({ candidateId, kind: candidate.kind, locator: candidate.locator, range: { ...candidate.range }, reason: candidate.reason, check: candidate.check });
    }
    if ((cardsIssued.get(approvalId) ?? 0) >= EVIDENCE_CAPACITY.cardsPerApproval) return { ok: false, code: 'capacity-cards' };
    const challengeId = freshId();
    const challenge = {
      challengeId, approvalId, sessionId, subscriptionId, answerer,
      destination: { ...destination }, deadlineAt, items,
      revision: 1, status: 'pending', createdAt: Date.now(),
    };
    challenges.set(challengeId, challenge);
    cardsIssued.set(approvalId, (cardsIssued.get(approvalId) ?? 0) + 1);
    return { ok: true, challengeId, revision: challenge.revision, items };
  }

  /**
   * 提交发送选择（`approveForMe/answerReviewEvidence` 语义）。
   *
   * 同步提交点核对（design §4.1.1「应答入口与唯一决定」）：挑战一次有效并原子消费；
   * 审批已取消／结算、**到达原审查截止（到点即算过）**或接收方代次变化时，`send` 只记录
   * 选择与失败、不晋升为有效同意；`withhold` 只有在审批仍活且未过原审查截止时才记拒绝
   * 区间，迟到／失效的拒绝同样只记录失败、不生效（「同一问题只接受一个有效作答」）。
   * 晋升成功的 `send` 一次性消费本卡候选：同一资料不重复询问，已同意候选退出可索取面且
   * 不得再签发，续取已同意原文仍按登记身份寻址。`recorded` 只表示收到选择，不是授予可
   * 发送权限；无有效且获授权的挑战统一 `not-pending`，不透露条目是否存在。
   * @param {object} submission - 提交。
   * @param {string} submission.challengeId - 挑战。
   * @param {'send' | 'withhold'} submission.choice - 选择。
   * @param {object} context - 提交点状态（由接线层在最终守卫保护的同步提交点取得）。
   * @param {boolean} context.approvalLive - 审批仍有效（未取消、未结算）。
   * @param {string} [context.currentIdentityEpoch] - 提交点实测接收方代次（缺失＝路由不可
   *   核验，send 不晋升）。
   * @param {number} [context.now] - 时钟（测试注入）。
   * @returns {{status: 'recorded', choice: string, effectiveConsent: boolean, failure?: string} |
   *   {status: 'not-pending'}} 提交结果（永不产生审批 allow——发送同意不等于操作授权）。
   */
  function submitAnswer(submission, context) {
    const { challengeId, choice } = submission ?? {};
    const { approvalLive, currentIdentityEpoch, now = Date.now() } = context ?? {};
    const challenge = challenges.get(challengeId);
    // 统一 not-pending：未知挑战、已消费、已取消一律同形（不透露条目是否存在）。
    if (challenge === undefined || challenge.status !== 'pending') return { status: 'not-pending' };
    if (EVIDENCE_CHOICES.includes(choice) !== true) return { status: 'not-pending' };
    challenges.set(challengeId, { ...challenge, status: 'answered' });
    if (choice === 'withhold') {
      // 迟到／失效的拒绝不落拒绝记忆（「同一问题只接受一个有效作答」：截止后不作答也
      // 不产生新的范围限制）；仍记录本次选择与失败，供恢复段按未生效处理。截断判定
      // 用「到点即关闭」（now >= deadlineAt）——与侧栏 answerableChallengeOf 的可作答
      // 口径一致：同一时点不可能一边不可作答、一边又接受有效拒绝。
      const failure = approvalLive !== true
        ? 'approval-not-live'
        : (now >= challenge.deadlineAt ? 'deadline-passed' : undefined);
      if (failure === undefined) {
        for (const item of challenge.items) {
          const candidate = candidates.get(item.candidateId);
          if (candidate !== undefined) {
            denials.push({ locator: candidate.locator, objectId: candidate.objectId, version: candidate.version, start: candidate.range.start, end: candidate.range.end });
          }
        }
      }
      decisions.push({ challengeId, choice, at: now, effective: failure === undefined, ...(failure !== undefined ? { failure } : {}) });
      return { status: 'recorded', choice, effectiveConsent: false, ...(failure !== undefined ? { failure } : {}) };
    }
    // send 晋升条件：审批仍活（取消后不发送）、未过原审查截止、接收方代次与签发一致。
    // 截止边界与侧栏、发送侧终检（Date.now() >= reviewDeadlineAt 即拦）同口径：到点即
    // 不可作答——恰在截止时点的提交不晋升有效同意，不留下与终检相反的决定事实。
    let failure;
    if (approvalLive !== true) failure = 'approval-not-live';
    else if (now >= challenge.deadlineAt) failure = 'deadline-passed';
    else if (typeof currentIdentityEpoch !== 'string' || currentIdentityEpoch !== challenge.destination.identityEpoch) failure = 'destination-changed';
    // 同意一次性消费：晋升成功的本次同意覆盖卡上这些候选——它们退出可索取面，重签发按
    // candidate-consumed 拒绝（同一资料不重复询问）。
    if (failure === undefined) {
      for (const item of challenge.items) consentedCandidates.add(item.candidateId);
    }
    decisions.push({ challengeId, choice, at: now, effective: failure === undefined, ...(failure !== undefined ? { failure } : {}) });
    return { status: 'recorded', choice, effectiveConsent: failure === undefined, ...(failure !== undefined ? { failure } : {}) };
  }

  /**
   * 拒绝记忆比对（design §4.1.1：按原来源定位、对象身份及区间保存至本次结算；本地定位
   * 和对象身份任一相同都参与比对，以挡住重命名／别名、同路径替换和换版本后的范围重合）。
   * @param {{locator: string, objectId: string, version: string, start: number, end: number}} probe - 待比对区间。
   * @returns {boolean} 该区间是否落在已拒范围（不得重新索取）。
   */
  function isDenied(probe) {
    if (probe === null || typeof probe !== 'object') return false;
    for (const denial of denials) {
      const identityHit = denial.locator === probe.locator || denial.objectId === probe.objectId;
      if (identityHit !== true) continue;
      // 版本变化导致区间映射不可靠时按已拒处理（保守）；同版本仅拒绝重叠区间，不跨空隙。
      const rangeHit = denial.version !== probe.version
        || (probe.start < denial.end && denial.start < probe.end);
      if (rangeHit === true) return true;
    }
    return false;
  }

  /**
   * 读取一条挑战的最终决定（等待者恢复后凭此读有效同意；决定表只读、不可变）。
   * @param {string} challengeId - 挑战。
   * @returns {{choice: string, effectiveConsent: boolean, failure?: string} | undefined} 决定；
   *   未应答或挑战不存在为 undefined。
   */
  function decisionOf(challengeId) {
    for (let index = decisions.length - 1; index >= 0; index -= 1) {
      const row = decisions[index];
      if (row.challengeId === challengeId) {
        return { choice: row.choice, effectiveConsent: row.effective, ...(row.failure !== undefined ? { failure: row.failure } : {}) };
      }
    }
    return undefined;
  }

  /**
   * 列出某审批全部挑战 id（结算清理的定向唤醒依据）。
   * @param {string} approvalId - 审批。
   * @returns {string[]} 挑战 id 列表。
   */
  function challengeIdsOf(approvalId) {
    const out = [];
    for (const [challengeId, challenge] of challenges) {
      if (challenge.approvalId === approvalId) out.push(challengeId);
    }
    return out;
  }

  /**
   * 决定摘要（design §8.2.1 记录层安全投影）：本审批全部已提交决定的选择、有效同意与
   * 失败稳定码——不含挑战正文、凭据或候选内容；供记录摘要（reviewData）消费。
   * @param {string} approvalId - 审批。
   * @returns {{choice: string, effectiveConsent: boolean, failure?: string}[]} 决定摘要。
   */
  function decisionSummaryOf(approvalId) {
    const ids = new Set(challengeIdsOf(approvalId));
    return decisions
      .filter((row) => ids.has(row.challengeId))
      .map((row) => ({ choice: row.choice, effectiveConsent: row.effective, ...(row.failure !== undefined ? { failure: row.failure } : {}) }));
  }

  /** 结算清理：记录表随审批结算废弃（拒绝记忆保存至本次结算为止；同意消费同届失效）。 */
  function dispose() {
    candidates.clear();
    challenges.clear();
    cardsIssued.clear();
    denials.length = 0;
    decisions.length = 0;
    consentedCandidates.clear();
  }

  return {
    registerCandidate, candidateIdsOf, pendingCandidatesOf, pendingChallengesOf, answerableChallengeOf,
    publishChallenge, submitAnswer, decisionOf, challengeIdsOf, decisionSummaryOf, isDenied, dispose,
  };
}
