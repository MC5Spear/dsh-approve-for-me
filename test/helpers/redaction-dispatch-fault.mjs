/**
 * dsh-approve-for-me — 测试装置：按派发相关键注入确定性脱敏失败（脱敏边界歧义）。
 *
 * 一次变换后，规则不再重扫已生成的占位文本，旧测试依赖的「替换膨胀二次命中即超预留」
 * 失败形态不再出现；部分扣留、整份失败与候选登记等测试改用派发前检查给出稳定码：与生产
 * 失败路径共用同一结算通道（作业不开始、按码占位），且可按关联键把失败精确落到整份／
 * 某一行，不影响同批其余作业。
 * @module dsh-approve-for-me/test.redaction-dispatch-fault
 */
import { setIsolationDispatchCheck } from '../../lib/isolation.mjs';

/**
 * 安装脱敏派发失败注入：只询问脱敏作业；`codeOf` 返回稳定码时该作业按码失败。
 * @param {(record: {correlation: string, index: number, inputBytes: number,
 *   patternBytes: number}) => string | undefined} codeOf - 每次脱敏派发调用一次；
 *   `index` 从 1 起（只计脱敏派发），`correlation` 为生效关联键（可能带请求前缀）。
 * @returns {{restore: () => void, calls: () => number}} 还原函数与脱敏派发计数。
 */
export function installRedactionDispatchFaults(codeOf) {
  let calls = 0;
  const previous = setIsolationDispatchCheck((record) => {
    if (record?.op !== 'redact') return undefined;
    calls += 1;
    const code = codeOf({
      correlation: typeof record.correlation === 'string' ? record.correlation : '',
      index: calls,
      inputBytes: record.inputBytes ?? 0,
      patternBytes: record.patternBytes ?? 0,
    });
    return typeof code === 'string' && code.length > 0 ? { ok: false, code } : undefined;
  });
  return {
    restore: () => setIsolationDispatchCheck(previous),
    calls: () => calls,
  };
}

/**
 * 关联键是否属于某类脱敏派发（关联键形如 `read-file-whole` 或 `<kind>:<请求键>`）。
 * @param {string} correlation - 派发关联键。
 * @param {string} kind - 类别前缀。
 * @returns {boolean} 是否同类。
 */
export function correlationIs(correlation, kind) {
  return correlation === kind || correlation.startsWith(`${kind}:`);
}
