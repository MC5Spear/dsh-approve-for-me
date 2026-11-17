// 全量测试套件：按文件名顺序为 test/ 下每个 *.test.mjs 派生一个 node 子进程执行，
// 汇总打印通过/失败；任一文件有失败用例或进程异常时，整体以退出码 1 结束。
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// 仓库根＝本脚本（tools/）的上一级，按脚本自身位置解析，不依赖当前工作目录——
// 任意位置的检出副本都对本副本源码树执行。
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const files = readdirSync(join(repoRoot, 'test'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();
const failed = [];
let totalPass = 0, totalFail = 0;
for (const f of files) {
  try {
    const out = execFileSync('node', ['--import', './tools/_host-hooks.mjs', `test/${f}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pass = /^ℹ pass (\d+)$/m.exec(out)?.[1] ?? '?';
    const fail = /^ℹ fail (\d+)$/m.exec(out)?.[1] ?? '?';
    totalPass += Number(pass) || 0;
    totalFail += Number(fail) || 0;
    console.log(`${f}: pass=${pass} fail=${fail}`);
    if (Number(fail) > 0) { failed.push(f); console.log(out.split('\n').filter((l) => /^✖|not ok|failing/.test(l)).join('\n')); }
  } catch (error) {
    failed.push(f);
    console.log(`${f}: CRASH ${String(error.message).slice(0, 200)}`);
  }
}
console.log(`TOTAL pass=${totalPass} fail=${totalFail} files=${files.length} failedFiles=${failed.length}`);
if (failed.length > 0) {
  console.log('FAILED:', failed.join(', '));
  process.exitCode = 1;
}
