import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DECISION_TEXT_KEYS,
  decisionText,
  permissionTargetFact,
  permissionTargetReason,
  permissionTargetScope,
  unverifiedFactText,
} from '../lib/core/decision-texts.js';

test('点名核对各句按需求定稿句写入两语，键在闭集内', () => {
  assert.ok(DECISION_TEXT_KEYS.includes('permission-target'));
  assert.ok(DECISION_TEXT_KEYS.includes('permission-target-revoked'));
  assert.ok(DECISION_TEXT_KEYS.includes('permission-target-unverified'));
  assert.ok(DECISION_TEXT_KEYS.includes('rule-check-failed'));
  assert.equal(decisionText('zh', 'permission-target', { scope: 'D:\\Q\\proj' }), '现有授权没有覆盖D:\\Q\\proj。');
  assert.equal(decisionText('en', 'permission-target', { scope: 'D:\\Q\\proj' }), 'Existing authorization does not cover D:\\Q\\proj.');
  assert.equal(decisionText('zh', 'permission-target-revoked', { scope: 'D:\\Q\\proj' }), '用户已禁止或撤销D:\\Q\\proj，不要执行这项操作。');
  assert.equal(decisionText('en', 'permission-target-revoked', { scope: 'D:\\Q\\proj' }), 'The user prohibited or withdrew permission for D:\\Q\\proj. Do not perform this action.');
  assert.equal(decisionText('zh', 'permission-target-unverified', { fact: '本次操作所需的事实' }), '无法核实本次操作所需的事实，本次未自动允许。');
  assert.equal(decisionText('en', 'permission-target-unverified', { fact: 'The facts required for this action' }), 'The facts required for this action could not be verified. This request was not automatically approved.');
  assert.equal(decisionText('zh', 'rule-check-failed', { reason: '内部错误' }), '规则检查未完成：内部错误。');
  assert.equal(decisionText('en', 'rule-check-failed', { reason: 'internal error' }), 'The rule check did not finish: internal error.');
});

test('{scope} 取没有被点名的对象，按顿号或逗号连接', () => {
  assert.equal(permissionTargetScope('zh', { uncovered: [{ target: 'D:\\a' }, { target: 'D:\\b' }] }), 'D:\\a、D:\\b');
  assert.equal(permissionTargetScope('en', { uncovered: [{ target: 'D:\\a' }, { target: 'D:\\b' }] }), 'D:\\a, D:\\b');
  assert.equal(permissionTargetScope('zh', { uncovered: ['D:\\a', '  '] }), 'D:\\a');
});

test('{scope} 取不到对象时用通知现有的通用写法；已核实的撤销不用工具名代填', () => {
  assert.equal(permissionTargetScope('zh', { tool: 'pwsh', target: 'D:\\Q\\proj' }), '本次操作（pwsh，请求 D:\\Q\\proj）');
  assert.equal(permissionTargetScope('zh', { tool: 'pwsh' }), '本次操作（pwsh）');
  assert.equal(permissionTargetScope('en', { tool: 'pwsh', target: 'D:\\Q\\proj' }), 'this action (pwsh, requested D:\\Q\\proj)');
  assert.equal(permissionTargetScope('zh', { revoked: true, tool: 'pwsh', target: 'workspace-write' }), '本次权限变更');
  assert.equal(permissionTargetScope('en', { revoked: true, tool: 'pwsh', target: 'workspace-write' }), 'this permission change');
  assert.equal(permissionTargetScope('zh', { revoked: true, uncovered: [{ target: 'D:\\a' }] }), 'D:\\a');
});

test('{scope} 最多列 20 个对象，值的花括号与下划线按普通文本替换', () => {
  const many = Array.from({ length: 25 }, (_, index) => ({ target: `D:\\p${index}` }));
  assert.equal(permissionTargetScope('zh', { uncovered: many }).split('、').length, 20);
  const tricky = 'D:\\Q\\$_.FullName{0}';
  const reason = permissionTargetReason('zh', { status: 'not-named', uncovered: [{ target: tricky }] });
  assert.ok(reason.includes(tricky));
  assert.ok(reason.startsWith('现有授权没有覆盖D:\\Q\\$_.FullName{0}。'));
});

test('原因句按状态取模板：未点名、撤销、无法核实、检查未完成', () => {
  assert.equal(permissionTargetReason('zh', { status: 'not-named', uncovered: [{ target: 'D:\\a' }] }), '现有授权没有覆盖D:\\a。');
  assert.equal(permissionTargetReason('zh', { status: 'not-named', revoked: true, uncovered: [{ target: 'D:\\a' }] }), '用户已禁止或撤销D:\\a，不要执行这项操作。');
  assert.equal(permissionTargetReason('en', { status: 'not-named', revoked: true, uncovered: [{ target: 'D:\\a' }] }), 'The user prohibited or withdrew permission for D:\\a. Do not perform this action.');
  assert.equal(permissionTargetReason('zh', { status: 'unverified' }), '无法核实已有授权是否覆盖本次权限变更，本次未自动允许。');
  assert.equal(permissionTargetReason('zh', { status: 'unverified', revoked: true }), '用户已禁止或撤销本次权限变更，不要执行这项操作。');
  assert.equal(permissionTargetReason('en', { status: 'unverified', revoked: true }), 'The user prohibited or withdrew permission for this permission change. Do not perform this action.');
  assert.equal(permissionTargetReason('zh', { status: 'unverified', revoked: true, uncovered: [{ target: 'D:\\a' }] }), '用户已禁止或撤销D:\\a，不要执行这项操作。');
  assert.equal(permissionTargetFact('en'), 'whether the existing authorization covers this permission change');
  assert.equal(permissionTargetReason('en', { status: 'unverified' }), 'Whether the existing authorization covers this permission change could not be verified. This request was not automatically approved.');
  assert.equal(unverifiedFactText('zh', [{ role: 'other', kind: 'unclassified', permissionTarget: true }]), '已有授权是否覆盖本次权限变更');
  assert.equal(unverifiedFactText('en', [{ role: 'other', kind: 'unclassified', permissionTarget: true }]), 'whether the existing authorization covers this permission change');
  // 检查未完成时给一行人可读摘要，不回显内部错误码；没有摘要时用通用句（§7.5 第 558 行）。
  assert.equal(permissionTargetReason('zh', { status: 'failed' }), '规则检查未完成：核对过程中出现意外错误。');
  assert.equal(permissionTargetReason('en', { status: 'failed' }), 'The rule check did not finish: an unexpected error occurred during the check.');
  assert.equal(permissionTargetReason('zh', { status: 'failed', reason: '读取授权原文失败（EACCES）\n    at readLog' }), '规则检查未完成：读取授权原文失败（EACCES）。');
  assert.equal(permissionTargetReason('zh', { status: 'failed', error: 'rule-check-failed' }), '规则检查未完成：核对过程中出现意外错误。');
});
