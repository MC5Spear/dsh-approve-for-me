// lib/core/deny-worker.mjs — denyPatterns 匹配工作者（design §5.4）。
// 只依赖 node: 内置包、不导入项目模块：编译与 test 都在本线程完成，病态回溯只烧本线程，
// 主线程按预算 terminate() 收割。协议：workerData = { patterns: [{source, flags}], entries: [{path, text}] }，
// 一次性回传 { status: 'hit' | 'miss' | 'fault', ... }；异常只带稳定码，不带原文。
import { parentPort, workerData } from 'node:worker_threads';

function run(payload) {
  const specs = Array.isArray(payload?.patterns) ? payload.patterns : [];
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  if (specs.length === 0) return { status: 'miss', strings: entries.length };
  let bytes = 0;
  for (const entry of entries) bytes += Buffer.byteLength(entry.text, 'utf8');
  for (let patternIndex = 0; patternIndex < specs.length; patternIndex += 1) {
    const spec = specs[patternIndex];
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      // 每个字符串单独编译并只 test 一次：显式 g/y 的 lastIndex 不跨字符串复用，
      // y 从字符串起点匹配（需求 §3.4「显式标志按所填值」）。
      let regex;
      try {
        regex = new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
      } catch (error) {
        return { status: 'fault', code: 'PATTERN_INVALID', index: patternIndex, message: String(error?.message ?? error) };
      }
      const text = entries[entryIndex].text;
      if (regex.test(text)) return { status: 'hit', patternIndex, entryIndex, path: entries[entryIndex].path, strings: entries.length, bytes };
    }
  }
  return { status: 'miss', strings: entries.length, bytes };
}

try {
  parentPort.postMessage(run(workerData));
} catch (error) {
  parentPort.postMessage({ status: 'fault', code: 'ENGINE_ERROR', message: String(error?.message ?? error) });
}
// 结果回传后不自然退出：exit 事件可能抢在 message 之前到达而被判为崩溃；由主线程在结算时 terminate()。
setInterval(() => {}, 2147483647);
