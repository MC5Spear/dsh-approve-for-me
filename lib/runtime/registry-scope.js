/**
 * 进程级登记表的作用域（ISS-710）。
 *
 * 文件写队列、记录暂存、未确认模型流残留登记表都挂在进程级作用域上：生产环境默认是 `globalThis`，模块热重载与
 * 运行时更替共用同一份，停用转存的保留位与残留事件因此不会被新实例绕开。同一进程连续运行多个测试文件时，
 * 上一文件留下的登记表会让下一文件的用例读到串用的计数；测试装置可以用 {@link setRegistryScope} 换成独立作用域，
 * 用例结束后 {@link resetRegistryScope} 回到 `globalThis` 并清空换下的作用域。
 * 本模块不接触宿主。
 * @module dsh-approve-for-me/runtime/registry-scope
 */

/** 当前作用域；生产恒为 `globalThis`。 */
let scope = globalThis;

/**
 * 当前登记表作用域。
 * @returns {object}
 */
export function registryScope() {
  return scope;
}

/**
 * 切换登记表作用域（测试装置用）。传入非对象时回到 `globalThis`。
 * @param {object} [next]
 * @returns {void}
 */
export function setRegistryScope(next) {
  scope = next !== null && typeof next === 'object' ? next : globalThis;
}

/**
 * 回到 `globalThis` 并清空换下的作用域里的全部登记表（符号键与字符串键都清），避免作用域对象被测试复用时带旧状态。
 * @returns {void}
 */
export function resetRegistryScope() {
  const previous = scope;
  scope = globalThis;
  if (previous === globalThis) return;
  for (const key of Reflect.ownKeys(previous)) {
    try {
      delete previous[key];
    } catch {
      // 只读属性不处理；作用域由调用方自备，正常情况下都是可删的普通属性。
    }
  }
}

/** 在作用域上取或建一份登记表：不是期望的容器类型时就地重建。 */
export function registryIn(key, create, isInstance) {
  let value = scope[key];
  if (!isInstance(value)) {
    value = create();
    scope[key] = value;
  }
  return value;
}
