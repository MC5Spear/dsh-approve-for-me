/**
 * dsh-approve-for-me — 人工应答通道（design §12.5 人工通道改型）。
 *
 * 接管请求的人工应答不再经宿主审批瀑布（`next()`）：gate 把「本审批正在等待人工」登记到
 * 本通道，`answerPending` RPC 按会话与审批实例 id 兑现应答，兑现结果进入 gate 的人工
 * 竞速分支（与审查、取消、时限竞速，语义与宿主面板期间一致）。
 *
 * 这是**内存态**（与 pending-state 同生命周期）：由协调域创建并跨配置代次共用（design
 * §5.1.1「人工应答可寻址旧请求」——普通重建后新代 answerPending 仍可寻址旧代登记），
 * 随域真实停止经请求租约清理清空，进程重启即丢失。登记在 gate 结算收尾时释放；迟到应答
 * 找不到登记即 `no-pending`，不改判、不写审计（design §4.2 迟到结果
 * 只留观测——本通道对迟到应答无观测价值，直接按未命中返回 no-pending 即可）。
 *
 * 会话 id 用宿主侧会话 id（gate 的 `sessionId`）：`answerPending` 的调用方（bridge）
 * 与 gate 写入方共享同一 id 空间，不做前缀折算（bridge 的 `sessionOf` 折算只用于读路径）。
 *
 * 登记携带**人工截止**（`wait` 的可选第三参，读取器或数字；人工截止单调仲裁·追加）：`answer`
 * 在兑现的同一同步段用进程单调时钟比较到达时刻，晚于截止的答复返回 false、不消费登记也
 * 不兑现等待——截止后不得再接受或报告「已作答」，gate 照旧按到达时刻仲裁并落到人工超时。
 * 墙钟只随兑现值带出供显示与审计，不参与比较。审查中抢答期没有人工截止（读取器返回非
 * 有限值），不受此限。
 *
 * **单调基准与 fail-closed**：截止只认 `{ mono }` 单调毫秒令牌；读取器返回裸数字（旧墙钟
 * 绝对时刻）或没有 `mono` 的对象时，无法证明单调基准仍属于本进程，按已过期处理——不把
 * 过期截止重新当成有效，也不恢复跨进程的资格。单调时钟本身不可用时 `answer`／`has`
 * 同样 fail-closed（拒绝与不可作答）。
 * @module dsh-approve-for-me/human-channel
 */

import { monotonicNowMs, nextArrivalSequence, wallNowMs } from './monotonic-clock.js';

/**
 * 人工通道关闭标记（design §12.5）：真实关闭＝服务端显式撤销／关闭正在等待的人工应答，
 * 以错误 `code` 携带本标记表达；gate 只把携带该标记的拒绝折为 human-closed（结算
 * cancelled/source=gateway，4.1 枚举保留给该形态）。当前生产没有产生该标记的路径——
 * `wait()` 是纯内存登记、永不拒绝——常量是为该契约预留的判定载体；其余任何登记／处理
 * 拒绝都按普通内部异常（human-error）处置：按插件故障拒绝并保留真实原因。
 */
export const HUMAN_CHANNEL_CLOSED = 'HUMAN_CHANNEL_CLOSED';

/**
 * 创建人工应答通道。
 * @param {{now?: () => number, wallNow?: () => number}} [deps] - 时钟注入（默认进程单调时钟与
 *   墙钟）；测试可注入可控单调毫秒验证墙钟回拨不影响资格。
 * @returns {{wait: (sessionId: string, approvalId: string, deadlineOf?: number | (() => number)) => Promise<{outcome: 'allowed-once' | 'rejected', arrivedAt: number, arrivedAtMono: number, arrivedAtSeq: number}>, answer: (sessionId: string, approvalId: string, outcome: 'allowed-once' | 'rejected') => boolean, has: (sessionId: string, approvalId: string) => boolean, remainingOf: (sessionId: string, approvalId: string) => number | undefined, release: (sessionId: string, approvalId: string) => void}} 通道。
 */
export function createHumanChannel(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : monotonicNowMs;
  const wallNow = typeof deps.wallNow === 'function' ? deps.wallNow : wallNowMs;
  /** sessionId → (approvalId → 等待登记)；两级 Map 与 pending-state 同构，登记在场即「等待中」。 */
  const bySession = new Map();

  /**
   * 读取单调毫秒；不可用或非有限值按 fail-closed 返回 undefined。
   * @returns {number | undefined} 单调毫秒。
   */
  const monotonicAt = () => {
    try {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * 读取墙钟毫秒（只随兑现值带出供显示／审计）；不可用时以 NaN 表示缺失。
   * @returns {number} 墙钟毫秒。
   */
  const wallAt = () => {
    try {
      const value = wallNow();
      return typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };

  /**
   * 登记的人工截止令牌（单调毫秒）：读取器返回 `{ mono }` 时成立；读取器抛错、返回裸数字
   * （旧墙钟绝对时刻）或不带 `mono` 的对象时返回 `{ mono: -Infinity }`——单调基准无法
   * 恢复便按已过期处理，不能把过期截止当成仍有效。非有限数字／undefined 表示当前没有
   * 人工截止（审查中抢答期）。
   * @param {{deadlineOf?: number | (() => number)}} entry - 等待登记。
   * @returns {{mono: number} | undefined} 截止令牌；无截止时 undefined。
   */
  const deadlineTokenOf = (entry) => {
    let value;
    try {
      value = typeof entry?.deadlineOf === 'function' ? entry.deadlineOf() : entry?.deadlineOf;
    } catch {
      // 读取故障不得放开截止：按已过期处理（fail-closed）。
      return { mono: Number.NEGATIVE_INFINITY };
    }
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'number' && Number.isFinite(value) === false) return undefined;
    if (typeof value === 'object' && Number.isFinite(value.mono)) {
      return { mono: Math.floor(value.mono) };
    }
    // 裸数字（旧墙钟截止）或缺少单调毫秒的对象：无法证明仍在同一单调基准上。
    return { mono: Number.NEGATIVE_INFINITY };
  };

  /**
   * 等待登记是否已过人工截止（拒绝口径「到达 > 截止」：恰等于截止仍有效，与 gate 的
   * 到达时刻仲裁一致）。
   * @param {{deadlineOf?: number | (() => number)}} entry - 等待登记。
   * @param {number} atMono - 判定时刻（单调毫秒）。
   * @returns {boolean} 截止已过为 true。
   */
  const expiredAt = (entry, atMono) => {
    const deadline = deadlineTokenOf(entry);
    return deadline !== undefined && atMono > deadline.mono;
  };

  return {
    /**
     * 登记一个等待人工应答的审批，返回应答 Promise。
     * `release` 之后该 Promise 不再可被兑现：gate 收尾先释放，迟到应答自然落 `no-pending`。
     * 兑现值携带**到达时刻**：`arrivedAtMono`（单调毫秒，资格仲裁用）、`arrivedAt`
     * （墙钟，显示与审计用）与 `arrivedAtSeq`（进程内兑现序号，同毫秒并列用）都在 `answer`
     * 的同一同步段记录——gate 以单调值与人工截止比较；计时器回调滞后时，截止后到达的
     * 答复不得按兑现先后放行（人工截止单调仲裁）。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id（gate 的应答者入口生成）。
     * @param {number | (() => number)} [deadlineOf] - 人工截止读取器（返回 `{ mono }` 令牌；
     *   非有限值＝当前阶段没有人工截止，如审查中抢答期）。
     * @returns {Promise<{outcome: 'allowed-once' | 'rejected', arrivedAt: number, arrivedAtMono: number, arrivedAtSeq: number}>} 人工应答结果与到达时刻。
     */
    wait(sessionId, approvalId, deadlineOf) {
      return new Promise((resolve) => {
        let bucket = bySession.get(sessionId);
        if (bucket === undefined) {
          bucket = new Map();
          bySession.set(sessionId, bucket);
        }
        bucket.set(approvalId, { resolve, deadlineOf });
      });
    },

    /**
     * 是否有一条**实际在场且未过人工截止**的等待登记（服务端可作答判定的活登记依据，
     * 【发送确认暂停恢复】「审查中确可抢答」）：只有状态标签没有登记不算可作答；登记随 release／应答
     * 消费即消失；到达时刻已晚于人工截止的登记也不再报告可作答（人工截止单调仲裁·追加）。
     * 单调时钟不可用时不报告可作答（fail-closed）。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @returns {boolean} 是否存在可兑现的等待登记。
     */
    has(sessionId, approvalId) {
      if (typeof sessionId !== 'string' || typeof approvalId !== 'string') return false;
      const entry = bySession.get(sessionId)?.get(approvalId);
      if (entry === undefined) return false;
      const atMono = monotonicAt();
      if (atMono === undefined) return false;
      return expiredAt(entry, atMono) !== true;
    },

    /**
     * 人工截止的剩余单调毫秒（服务端投影给客户端做倒数与点击闸，避免用墙钟推断资格）：
     * 无登记或无人工截止时 undefined；已到截止、单调基准不可恢复或时钟不可用时 0。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @returns {number | undefined} 剩余毫秒；无人工截止时 undefined。
     */
    remainingOf(sessionId, approvalId) {
      if (typeof sessionId !== 'string' || typeof approvalId !== 'string') return undefined;
      const entry = bySession.get(sessionId)?.get(approvalId);
      if (entry === undefined) return undefined;
      const deadline = deadlineTokenOf(entry);
      if (deadline === undefined) return undefined;
      const atMono = monotonicAt();
      if (atMono === undefined) return 0;
      if (atMono > deadline.mono) return 0;
      return Math.max(0, Math.floor(deadline.mono - atMono));
    },

    /**
     * 兑现一条应答。到达时刻在本方法的同一同步段记录并随兑现值带出——这是应答「到达」的唯一
     * 权威时点：gate 侧只能经微任务观测兑现，事件循环受阻时观测会晚于到达（人工截止单调仲裁）。
     * 到达时刻晚于登记的人工截止时返回 false：不消费登记、不兑现等待、不报告已作答
     * （人工截止单调仲裁·追加，截止后不得再接受或报告作答）；恰等于截止仍照常兑现。
     * 单调时钟不可用或截止无法恢复单调基准时一律拒绝（fail-closed）。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @param {'allowed-once' | 'rejected'} outcome - 人工给定的结果（闭集，与宿主面板一致）。
     * @returns {boolean} 命中等待中且未过截止的登记时 `true`；不存在、已释放或已过截止时 `false`。
     */
    answer(sessionId, approvalId, outcome) {
      const bucket = bySession.get(sessionId);
      const entry = bucket?.get(approvalId);
      if (entry === undefined) return false;
      const arrivedAtMono = monotonicAt();
      if (arrivedAtMono === undefined) return false;
      if (expiredAt(entry, arrivedAtMono)) return false;
      const arrivedAtSeq = nextArrivalSequence();
      bucket.delete(approvalId);
      if (bucket.size === 0) bySession.delete(sessionId);
      entry.resolve({ outcome, arrivedAt: wallAt(), arrivedAtMono, arrivedAtSeq });
      return true;
    },

    /**
     * 释放登记（gate 结算收尾调用）。同键重复释放无副作用。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @returns {void}
     */
    release(sessionId, approvalId) {
      const bucket = bySession.get(sessionId);
      if (bucket === undefined) return;
      bucket.delete(approvalId);
      if (bucket.size === 0) bySession.delete(sessionId);
    },
  };
}

export default createHumanChannel;
