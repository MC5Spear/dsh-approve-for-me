/**
 * 插件生命周期（design §1.2、§2.10、§11.4）。
 *
 * 一次 `apply` 对应一个生命周期实例。它只做三件事：
 * 1. 维护「是否接收新请求」的状态与一枚随停用中止的信号；
 * 2. 登记在飞工作，停用时按有界等待收齐；
 * 3. 以幂等方式执行停用序列：停止接收 → 中止信号 → 等待在飞退出 → 回报残留。
 *
 * 监听器与 effect 的注册顺序由调用方（`lib/index.js`）按 cordis 的逆序清理规则安排，
 * 本模块不接触 ctx，便于离线验证停用可重复且无未捕获异常。
 * @module dsh-approve-for-me/core/lifecycle
 */
import { STOP_WAIT_MS } from './constants.js';

/**
 * 建立生命周期。
 * @param {object} [options]
 * @param {number} [options.stopWaitMs] - 停用时等待在飞工作的上限毫秒数，默认 {@link STOP_WAIT_MS}。
 * @param {() => number} [options.now] - 时钟注入（测试用）。
 * @returns {object} 生命周期句柄。
 */
export function createLifecycle({ stopWaitMs = STOP_WAIT_MS, now = Date.now } = {}) {
  /** @type {'accepting' | 'stopping' | 'stopped'} */
  let state = 'accepting';
  const controller = new AbortController();
  /** 在飞工作：元素为其完成 promise；登记即持有一个引用，完成后由持有者调用 release。 */
  const inFlight = new Set();
  /** 停用钩子：在信号中止后、等待在飞退出前执行（供各组件撤销自己的计时器或等待资源）。 */
  const stopHooks = [];
  let stopPromise;
  let lastStopReport;

  const accepting = () => state === 'accepting' && !controller.signal.aborted;

  return {
    get state() {
      return state;
    },
    get signal() {
      return controller.signal;
    },
    accepting,
    /** 当前在飞工作数量（诊断用）。 */
    get inFlightCount() {
      return inFlight.size;
    },
    /** 上次停用的回报；未停用过为 `undefined`。 */
    get stopReport() {
      return lastStopReport;
    },

    /**
     * 登记一项在飞工作。调用方在工作结束时必须调用返回的 `release`；重复调用安全。
     * 不处于接收状态时不登记并返回空操作，调用方据此直接按「插件停止」结束。
     * @param {Promise} [completion] - 可选的工作完成 promise；落定（无论成败）即视为退出，
     *   停用等待它落定。调用方仍应在 finally 调用 `release`，两条路径任一生效即可。
     * @returns {() => void} 释放函数。
     */
    enter(completion) {
      if (!accepting()) return () => {};
      const entry = { completion: completion ?? null, released: false };
      inFlight.add(entry);
      const release = () => {
        if (entry.released) return;
        entry.released = true;
        inFlight.delete(entry);
      };
      if (entry.completion !== null && typeof entry.completion.then === 'function') {
        entry.completion.then(release, release);
      }
      return release;
    },

    /**
     * 登记停用钩子；钩子抛错只记录，不阻断后续钩子与等待。
     * @param {() => void | Promise<void>} hook
     */
    onStop(hook) {
      if (typeof hook === 'function') stopHooks.push(hook);
    },

    /**
     * 停用。可重复调用：第一次执行序列，之后返回同一个 promise。停用后不再接收新请求。
     * @param {string} [reason] - 中止原因文本。
     * @returns {Promise<{stopped: number, residual: number, hookErrors: string[]}>}
     */
    stop(reason = 'plugin stopped') {
      if (stopPromise !== undefined) return stopPromise;
      state = 'stopping';
      controller.abort(new Error(reason));
      stopPromise = (async () => {
        const hookErrors = [];
        for (const hook of stopHooks) {
          try {
            await hook();
          } catch (error) {
            hookErrors.push(String(error?.message ?? error));
          }
        }
        const total = inFlight.size;
        const deadline = now() + stopWaitMs;
        while (inFlight.size > 0 && now() < deadline) {
          // 只有没有完成 promise 的登记会留在这里等 release；它们无法被等待，按残留计。
          const pending = [...inFlight].map((entry) => entry.completion).filter((p) => p !== null);
          if (pending.length === 0) break;
          // 计时器在等待落定后立即清除，不留悬挂句柄拖住进程退出。
          let timer;
          const bounded = new Promise((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - now()));
          });
          try {
            await Promise.race([Promise.allSettled(pending), bounded]);
          } finally {
            clearTimeout(timer);
          }
        }
        state = 'stopped';
        lastStopReport = { stopped: total - inFlight.size, residual: inFlight.size, hookErrors, reason };
        inFlight.clear();
        return lastStopReport;
      })();
      return stopPromise;
    },
  };
}
