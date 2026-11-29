// test/helpers/bounded-wait.mjs — 测试级有界等待，不是产品代码。
// 只用于确实要等产品 unref 计时器的测试体：计时器默认 ref，保证等待期间事件循环不排空；
// 测试体结算（成功、断言失败或到点）后由 finally 立即释放，不留下永久句柄。
export async function withBoundedWait(body, ms = 1000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(body),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error(`测试级等待超过 ${ms} 毫秒`), { code: 'TEST_WAIT_TIMEOUT' })),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
