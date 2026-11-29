import assert from 'node:assert/strict';
import test from 'node:test';
import { parseConclusion, RATIONALE_MAX_CHARS } from '../lib/core/output-contract.js';
import { decisionText, reviewConclusionDetail } from '../lib/core/decision-texts.js';

const parse = (text) => parseConclusion(text);

test('输出契约：最小允许、完整字段与外层文字包裹', () => {
  const minimal = parse('{"outcome":"allow"}');
  assert.equal(minimal.ok, true);
  assert.equal(minimal.conclusion.outcome, 'allow');
  assert.equal(minimal.conclusion.risk_level, undefined);
  assert.equal(minimal.conclusion.riskSource, 'not-provided');
  assert.equal(minimal.conclusion.authorizationSource, 'not-provided');
  assert.equal(minimal.conclusion.rationaleSource, 'not-provided');
  assert.equal(minimal.conclusion.unknownFields, 0);

  const full = parse('Result follows.\n```json\n{"outcome":"deny","risk_level":"high","user_authorization":"medium","rationale":"irreversible"}\n```\nDone.');
  assert.equal(full.ok, true);
  assert.equal(full.conclusion.outcome, 'deny');
  assert.equal(full.conclusion.risk_level, 'high');
  assert.equal(full.conclusion.user_authorization, 'medium');
  assert.equal(full.conclusion.rationale, 'irreversible');
  assert.equal(full.conclusion.riskSource, 'model');
});

test('输出契约：未知字段忽略并计数，嵌套同名键不算重复', () => {
  const result = parse('{"outcome":"allow","extra":{"outcome":"deny"},"another":1}');
  assert.equal(result.ok, true);
  assert.equal(result.conclusion.unknownFields, 2);
  assert.equal(result.conclusion.outcome, 'allow');
});

test('输出契约：空回复、无对象、多个顶层对象、括号不配平、非法 JSON 都无效', () => {
  assert.equal(parse('').code, 'empty-response');
  assert.equal(parse('   ').code, 'empty-response');
  assert.equal(parse('no json here').code, 'no-json-object');
  assert.equal(parse('{"outcome":"allow"} {"outcome":"deny"}').code, 'multiple-top-level-objects');
  assert.equal(parse('{"outcome":"allow"} then {').code, 'multiple-top-level-objects');
  assert.equal(parse('{"outcome":"allow"').code, 'unterminated-json-object');
  assert.equal(parse('{"outcome":}').code, 'invalid-json');
  assert.equal(parse('{bad}').code, 'invalid-json');
});

test('输出契约：重复顶层键整条无效', () => {
  const result = parse('{"outcome":"allow","outcome":"deny"}');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'duplicate-top-level-key');
  assert.equal(result.duplicateKey, 'outcome');
  assert.equal(parse('{"outcome":"allow","risk_level":"low","risk_level":"low"}').code, 'duplicate-top-level-key');
});

test('输出契约：已知字段类型/枚举非法整条无效', () => {
  assert.equal(parse('{"outcome":"maybe"}').code, 'invalid-field');
  assert.equal(parse('{"outcome":"allow","risk_level":"severe"}').code, 'invalid-field');
  assert.equal(parse('{"outcome":"allow","user_authorization":"full"}').code, 'invalid-field');
  assert.equal(parse('{"outcome":"allow","rationale":12}').code, 'invalid-field');
  assert.equal(parse('{"outcome":true}').code, 'invalid-field');
  assert.equal(parse('{"risk_level":"low"}').code, 'missing-outcome');
});

test('输出契约：allow 与 critical/high 授权的一致性检查', () => {
  assert.equal(parse('{"outcome":"allow","risk_level":"critical"}').code, 'inconsistent-conclusion');
  for (const authorization of [undefined, 'unknown', 'low']) {
    const text = authorization === undefined
      ? '{"outcome":"allow","risk_level":"high"}'
      : `{"outcome":"allow","risk_level":"high","user_authorization":"${authorization}"}`;
    assert.equal(parse(text).code, 'inconsistent-conclusion', `${authorization} 不得允许 high`);
  }
  assert.equal(parse('{"outcome":"allow","risk_level":"high","user_authorization":"medium"}').ok, true);
  assert.equal(parse('{"outcome":"allow","risk_level":"high","user_authorization":"high"}').ok, true);
  assert.equal(parse('{"outcome":"deny","risk_level":"critical"}').ok, true);
});

test('输出契约：理由超长截断并标记，其余字段保留', () => {
  const long = 'x'.repeat(RATIONALE_MAX_CHARS + 10);
  const result = parse(JSON.stringify({ outcome: 'deny', risk_level: 'high', rationale: long }));
  assert.equal(result.ok, true);
  assert.equal(result.conclusion.rationale.length, RATIONALE_MAX_CHARS);
  assert.equal(result.conclusion.rationaleTruncated, true);
  assert.equal(result.conclusion.rationaleSource, 'model');
});

test('结论说明：两语标记未提供，不从结论倒推等级', () => {
  assert.equal(reviewConclusionDetail('en', { outcome: 'allow' }), 'risk, authorization, and rationale not provided');
  assert.equal(reviewConclusionDetail('zh', { outcome: 'allow' }), '未提供风险、授权和理由');
  const en = reviewConclusionDetail('en', { outcome: 'deny', risk_level: 'high', user_authorization: 'low', rationale: 'no' });
  assert.match(en, /risk high; authorization low; Rationale: no/u);
  const zh = reviewConclusionDetail('zh', { outcome: 'deny', risk_level: 'high' });
  assert.match(zh, /风险 high；授权：未提供；理由：未提供/u);
  assert.equal(decisionText('en', 'review-risk', { level: 'low' }), 'risk low');
  assert.equal(decisionText('zh', 'review-rationale', { text: 'x' }), '理由：x');
});
