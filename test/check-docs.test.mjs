/**
 * tools/check-docs.mjs 的配置字段事实与用户参考表核对（W10 工具修复回归）。
 *
 * 基线 lib/config.js 删除了 NAT_BOUND_FIELDS 常量；检查器改为从 schema 与 RETIRED_FIELDS
 * 派生事实，不再因常量缺失崩溃。本测试钉住修复后的两条原意：
 *  1. 退役字段（z.any() 占位）不算「实现中的配置键」，用户参考仍把它写成生效字段必须报错；
 *  2. 当前 schema 字段必须出现在用户参考字段表里，缺失必须报错；在场且取值正确的字段不误报。
 * 用临时目录里的最小两语用户参考表驱动，不读写仓库 docs。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReferenceTables, configFieldFacts } from '../tools/check-docs.mjs';

/** 两语用户参考的最小表：一条当前字段（值正确）＋一条退役字段（必须被拒）。 */
const TABLE = [
  '| 字段 | 类型 | 默认 | 范围 | 单位 | 零值或空值 | 设置页 | 生效 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  '| `reviewer.timeoutMs` | integer | `180000` | 0–2147483647 | ms | `0` 立即超时 | 是 | 页面保存后 |',
  '| `reviewer.toolTimeoutMs` | integer | `5000` | 0–2147483647 | ms | `0` 立即超时 | 是 | 页面保存后 |',
  '轮转保留 200 行；默认轮转阈值 800 行；会话文件数上限 50。',
  '',
].join('\n');

/** 建一个只含两语用户参考的临时仓库根，用例结束删除。 */
function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-checkdocs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'user-reference.md'), TABLE, 'utf8');
  writeFileSync(join(root, 'docs', 'user-reference.en.md'), TABLE, 'utf8');
  return root;
}

test('配置字段事实：从 schema 派生，退役占位不冒充生效字段', () => {
  const facts = configFieldFacts().fields;
  assert.ok(facts.has('reviewer.timeoutMs'), '当前字段在事实表内');
  assert.ok(facts.has('ui.trace.diskKeepSessions'), '新增字段在事实表内');
  assert.equal(facts.has('reviewer.toolTimeoutMs'), false, '退役字段不在事实表内');
  assert.equal(facts.has('evidence.maxToolCalls'), false, '退役预算字段不在事实表内');
  assert.equal(facts.has('evidence.history'), false, '整节退役的中间节点不冒充字段');
});

test('用户参考表：退役字段写成生效字段报错，当前字段缺失报错，正确在场不误报', (t) => {
  const issues = checkReferenceTables(makeRoot(t), configFieldFacts().fields);
  const retired = issues.filter((issue) => issue.problem.includes('reviewer.toolTimeoutMs'));
  assert.ok(retired.length > 0, '退役字段必须报「不是实现中的配置键」');
  assert.ok(retired.some((issue) => issue.problem.includes('不是实现中的配置键')));
  const missing = issues.filter((issue) => issue.problem.includes('字段表缺少字段'));
  assert.ok(missing.length > 0, '当前 schema 字段缺失必须报出来');
  assert.ok(missing.some((issue) => issue.problem.includes('reviewer.maxTokens')), '缺失清单包含当前字段');
  assert.equal(
    issues.filter((issue) => issue.problem.includes('reviewer.timeoutMs')).length,
    0,
    '当前字段在场且取值正确时不应产生该字段的问题',
  );
});
