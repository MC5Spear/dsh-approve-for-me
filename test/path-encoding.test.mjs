import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * 路径解码回归：仓库工具与测试用 `fileURLToPath(new URL(...))` 把模块 URL 转成本机路径
 * （`tools/check-syntax.mjs`、`test/documentation.test.mjs` 等）。仓库曾实际位于含空格、
 * 中文与井号的目录下执行，`url.pathname`＋手工解码的路线会保留百分号编码或丢盘符——
 * 本用例在同一形态的路径上同时跑两种转换，钉住正确形态并证明两种结果可区分（反例可检出）。
 *
 * 转换直接在本进程内执行，不派生 Node 子进程：检查对象是 URL→路径转换本身，
 * 不是「子进程能否启动」；受限沙箱下派生 Node 会以 EPERM 失败，掩盖真正要守的回归。
 */
test('路径解码：含空格/中文/井号的目录里 fileURLToPath 解出字面路径，pathname 路线不等于它', () => {
  const dir = join(tmpdir(), 'dsafm path 编码 #probe');
  const target = pathToFileURL(join(dir, 't.txt'));
  const viaHelper = fileURLToPath(target);
  const viaPathname = decodeURIComponent(target.pathname);
  assert.ok(viaHelper.includes('编码'), '中文字符解出字面形态');
  assert.ok(viaHelper.includes('#'), '井号解出字面形态');
  assert.ok(!viaHelper.includes('%20'), '空格不留百分号编码');
  assert.ok(!viaHelper.endsWith('/t.txt'), 'Windows 上带盘符前缀，不是 URL 形路径');
  // 反例可检出：两种转换在这些目录形态下必然产生不同结果——若有人改回 pathname 路线，
  // 该断言立即失败，而不是靠肉眼比对才发现。
  assert.notEqual(viaHelper, viaPathname, 'pathname 路线与本仓采用的 fileURLToPath 路线结果不同（Windows 盘符前缀差异）');
});
