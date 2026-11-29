import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStructure, main, parseCliArgs, scanText } from '../tools/check-public-surface.mjs';

/** 片段拼接——过程稿样本按片段拼装，避免本文件字面写出禁用形态（与变异用例同法）。 */
const j = (...parts) => parts.join('');

/**
 * 在临时仓库里对单行样本跑结构检查的本机目录字面规则。
 * @param {string} line - 样本源码行。
 * @returns {object[]} 违规列表。
 */
function violationsOf(line) {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.local/\n', 'utf8');
    writeFileSync(join(root, 'sample.js'), `${line}\n`, 'utf8');
    return checkStructure(root, ['sample.js']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('公开问题入口不再作为私有过程文件拒绝', () => {
  assert.deepEqual(scanText('[当前问题](<docs/issues.md>)'), []);
  assert.notEqual(scanText(j('impl', '-review.md')).length, 0);
});

test('合法 Unix 用户数据路径不触发本机目录字面违规', () => {
  for (const line of [
    '// 参考路径 ~/.local/share/dsh/approve-for-me/reviews/s1.jsonl',
    '// 参考路径 /home/u/.local/share/dsh/approve-for-me/reviews/s1.jsonl',
    "const homeData = '$HOME/.local/share/dsh/approve-for-me/reviews';",
    "const fixtureHome = '.local/share/dsh/approve-for-me/reviews/s1.jsonl';",
  ]) {
    assert.deepEqual(violationsOf(line), [], line);
  }
});

test('仓库内部本机目录引用仍被拦截', () => {
  assert.notEqual(violationsOf("const p = '.local/notes/registry.txt';").length, 0);
});

test('借 .local/share/ 穿越的写法不享受豁免', () => {
  assert.notEqual(violationsOf("const p = '.local/share/../notes/registry.txt';").length, 0);
  assert.notEqual(violationsOf("const p = '.local/share/x/../../.local/notes/registry.txt';").length, 0);
});

test('CLI 参数：只认 --verbose；--package 等未知参数在扫描前显式拒绝并退出 2，不按仓库静默代检', () => {
  const script = ['node', 'tools/check-public-surface.mjs'];
  assert.deepEqual(parseCliArgs(script), { verbose: false });
  assert.deepEqual(parseCliArgs([...script, '--verbose']), { verbose: true });
  for (const argv of [
    [...script, '--package', 'D:/somewhere/unpacked'],
    [...script, '--package'],
    [...script, '--bogus'],
  ]) {
    const parsed = parseCliArgs(argv);
    assert.match(parsed.error ?? '', /未知参数/u, `${argv.slice(2).join(' ')} 应被识别为未知参数`);
    assert.equal(main(argv), 2, `${argv.slice(2).join(' ')} 应退出 2`);
  }
});
