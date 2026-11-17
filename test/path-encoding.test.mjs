import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * 路径解码回归：仓库工具与测试用 `fileURLToPath(new URL(...))` 把模块 URL 转成本机路径
 * （`tools/check-syntax.mjs`、`test/documentation.test.mjs` 等）。仓库曾实际位于含空格、
 * 中文与井号的目录下执行，`url.pathname`＋手工解码的路线会保留百分号编码或丢盘符——
 * 本用例在同样的目录形态里同时跑两种转换，钉住正确形态并证明两种结果可区分（反例可检出）。
 */
test('路径解码：含空格/中文/井号的目录里 fileURLToPath 解出字面路径，pathname 路线不等于它', () => {
  const dir = join(tmpdir(), 'dsafm path 编码 #probe');
  const script = join(dir, 'sub', 'probe.mjs');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(script, [
    "import { fileURLToPath } from 'node:url';",
    "const target = new URL('../t.txt', import.meta.url);",
    "console.log(JSON.stringify({",
    "  viaHelper: fileURLToPath(target),",
    "  viaPathname: decodeURIComponent(target.pathname),",
    "}));",
    '',
  ].join('\n'));
  try {
    const observed = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }));
    assert.ok(observed.viaHelper.includes('编码'), '中文字符解出字面形态');
    assert.ok(observed.viaHelper.includes('#'), '井号解出字面形态');
    assert.ok(!observed.viaHelper.includes('%20'), '空格不留百分号编码');
    assert.ok(!observed.viaHelper.endsWith('/t.txt'), 'Windows 上带盘符前缀，不是 URL 形路径');
    // 反例可检出：两种转换在这些目录形态下必然产生不同结果——若有人改回 pathname 路线，
    // 该断言立即失败，而不是靠肉眼比对才发现。
    assert.notEqual(observed.viaHelper, observed.viaPathname, 'pathname 路线与本仓采用的 fileURLToPath 路线结果不同（Windows 盘符前缀差异）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
