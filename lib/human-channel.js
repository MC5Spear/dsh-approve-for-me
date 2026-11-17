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
 * @module dsh-approve-for-me/human-channel
 */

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
 * @returns {{wait: (sessionId: string, approvalId: string) => Promise<'allowed-once' | 'rejected'>, answer: (sessionId: string, approvalId: string, outcome: 'allowed-once' | 'rejected') => boolean, release: (sessionId: string, approvalId: string) => void}} 通道。
 */
export function createHumanChannel() {
  /** sessionId → (approvalId → resolve)；两级 Map 与 pending-state 同构，resolve 在场即「等待中」。 */
  const bySession = new Map();

  return {
    /**
     * 登记一个等待人工应答的审批，返回应答 Promise。
     * `release` 之后该 Promise 不再可被兑现：gate 收尾先释放，迟到应答自然落 `no-pending`。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id（gate 的应答者入口生成）。
     * @returns {Promise<'allowed-once' | 'rejected'>} 人工应答结果。
     */
    wait(sessionId, approvalId) {
      return new Promise((resolve) => {
        let bucket = bySession.get(sessionId);
        if (bucket === undefined) {
          bucket = new Map();
          bySession.set(sessionId, bucket);
        }
        bucket.set(approvalId, resolve);
      });
    },

    /**
     * 兑现一条应答。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @param {'allowed-once' | 'rejected'} outcome - 人工给定的结果（闭集，与宿主面板一致）。
     * @returns {boolean} 命中等待中的登记时 `true`；不存在或已释放时 `false`。
     */
    answer(sessionId, approvalId, outcome) {
      const bucket = bySession.get(sessionId);
      const resolve = bucket?.get(approvalId);
      if (resolve === undefined) return false;
      bucket.delete(approvalId);
      if (bucket.size === 0) bySession.delete(sessionId);
      resolve(outcome);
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
