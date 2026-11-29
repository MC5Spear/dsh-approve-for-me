/**
 * W10 精简测试报告器：只打印每个测试文件的通过/失败计数与失败用例名，最后一行给总计。
 *
 * 用途：`node --import ./tools/_host-hooks.mjs --test --experimental-test-isolation=none
 * --test-reporter=./tools/test-summary-reporter.mjs <文件...>` 在单进程里跑一组测试时，
 * 避免旧测试的大量堆栈淹没失败清单；退出码仍由 node:test 按失败数决定。
 *
 * 事件里的 `file` 是绝对路径；输出统一为相对当前工作目录的 / 分隔形式，便于复制。
 * @param {AsyncIterable<{type: string, data?: object}>} source node:test 事件流。
 * @returns {AsyncGenerator<void>} 消费完毕后打印汇总。
 */
import path from 'node:path';

/** 把事件中的绝对文件路径转成相对当前目录的稳定展示形式。 */
function displayFile(file) {
  if (typeof file !== 'string' || file === '') return '(unknown)';
  return path.relative(process.cwd(), file).replaceAll('\\', '/');
}

export default async function* summaryReporter(source) {
  const files = new Map();
  let pass = 0;
  let fail = 0;
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    const file = displayFile(data.file);
    const record = files.get(file) ?? { pass: 0, fail: 0, failures: [] };
    files.set(file, record);
    if (event.type === 'test:pass') {
      record.pass += 1;
      pass += 1;
    } else {
      record.fail += 1;
      fail += 1;
      const name = typeof data.name === 'string' && data.name !== file ? data.name : '（文件级失败）';
      record.failures.push(name);
    }
  }
  const failed = [];
  for (const [file, record] of files) {
    if (record.fail > 0) {
      failed.push(file);
      console.log(`FAIL ${file}: pass=${record.pass} fail=${record.fail} — ${record.failures.join(' | ')}`);
    }
  }
  console.log(`SUMMARY pass=${pass} fail=${fail} files=${files.size} failedFiles=${failed.length}`);
  if (failed.length > 0) console.log(`FAILED_FILES ${failed.join(' ')}`);
}
