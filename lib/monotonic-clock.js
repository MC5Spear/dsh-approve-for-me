/**
 * dsh-approve-for-me — 进程单调时钟与到达序号（design §4.3「一个单调时钟、一个仲裁点」）。
 *
 * 人工截止、抢答与取消的到达顺序只用本模块的单调毫秒仲裁：`process.hrtime.bigint()` 以进程
 * 启动为基准，系统墙钟被回拨时不会倒退；`performance.now()` 只作为缺少 hrtime 时的回退。
 * 墙钟 `Date.now()` 仅供界面倒计时、审计与记录，不参与资格判定。
 *
 * 进程重启或把截止带到另一进程后，单调基准无法恢复：调用方不得把仅含墙钟的旧截止当成
 * 仍有效（见 human-channel 的 fail-closed 口径）。
 * @module dsh-approve-for-me/monotonic-clock
 */

/**
 * 单调毫秒（整数，进程启动起算）。时钟不可用时抛错，由调用方按 fail-closed 处理。
 * @returns {number} 单调毫秒。
 */
export function monotonicNowMs() {
  if (typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function') {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }
  if (typeof globalThis.performance?.now === 'function') {
    return Math.floor(globalThis.performance.now());
  }
  throw new Error('approve-for-me: monotonic clock unavailable');
}

/**
 * 墙钟毫秒：显示与审计用，不用于截止或到达顺序判定。
 * @returns {number} epoch 毫秒。
 */
export function wallNowMs() {
  return Date.now();
}

/**
 * 进程内到达序号：同一单调毫秒内的多条到达按此序号裁决兑现先后。序号只增不减，跨审批共用；
 * 计时器到点不算一次应答到达，不占用截止毫秒内的兑现顺位。
 * @returns {number} 递增序号（从 1 起）。
 */
let arrivalSequence = 0;
export function nextArrivalSequence() {
  arrivalSequence += 1;
  return arrivalSequence;
}

export default monotonicNowMs;
