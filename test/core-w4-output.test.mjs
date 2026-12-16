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

test('输出契约：普通说明、代码围栏与文字里的标点不改变唯一对象的边界', () => {
  const allow = (text) => {
    const result = parse(text);
    assert.equal(result.ok, true, text);
    assert.equal(result.conclusion.outcome, 'allow', text);
  };
  allow('```json\n{"outcome":"allow"}\n```');
  allow('```\n{"outcome":"allow"}\n```');
  allow('Output: {"outcome":"allow"}');
  allow('Here is the JSON output:\n\n{"outcome":"allow"}\n\nHope this helps.');
  allow('Approval [1] granted: {"outcome":"allow"}');
  allow('Decision [OK]: {"outcome":"allow"}');
  allow('{"outcome":"allow"} [see note 2]');
  allow('{"outcome":"allow"}, which means the operation is approved.');
  allow('{"outcome":"allow"} see [note');
  allow('The model said "go ahead" and returned {"outcome":"allow"}');
  allow('{"outcome":"allow","extra":[1,{"a":2}],"tags":["x","y"]}');
  assert.equal(parse('Result [OK]').code, 'no-json-object');
});

test('输出契约：结论文本内的引号、方括号与嵌套对象不影响边界', () => {
  const result = parse('Review done:\n{"outcome":"deny","rationale":"the command [rm -rf] said \\"delete\\" {everything} and [1, 2]","risk_level":"high"}\nEnd.');
  assert.equal(result.ok, true);
  assert.equal(result.conclusion.outcome, 'deny');
  assert.equal(result.conclusion.rationale, 'the command [rm -rf] said "delete" {everything} and [1, 2]');
  assert.equal(result.conclusion.risk_level, 'high');
});

test('输出契约：顶层数组、字符串与标量不向内找对象', () => {
  assert.equal(parse('[{"outcome":"allow"}]').code, 'top-level-not-object');
  assert.equal(parse('[{"outcome":"allow"}, "denied"]').code, 'top-level-not-object');
  assert.equal(parse('[{"outcome":"deny"}, {"outcome":"allow"}]').code, 'top-level-not-object');
  assert.equal(parse('  [\n  {"outcome":"allow"}\n]  ').code, 'top-level-not-object');
  assert.equal(parse('"{\\"outcome\\":\\"allow\\"}"').code, 'top-level-not-object');
  assert.equal(parse('"allow"').code, 'top-level-not-object');
  assert.equal(parse('null').code, 'top-level-not-object');
  assert.equal(parse('42').code, 'top-level-not-object');
  assert.equal(parse('The JSON is "{\\"outcome\\":\\"allow\\"}"').code, 'no-json-object');
});

test('输出契约：数组包裹的对象不产生允许，含前后文字与围栏', () => {
  assert.equal(parse('Result: [{"outcome":"allow"}] done').code, 'array-wrapped-object');
  assert.equal(parse('```json\n[{"outcome":"allow"}]\n```').code, 'array-wrapped-object');
  assert.equal(parse('[{"outcome":"allow"}').code, 'array-wrapped-object');
  assert.equal(parse('See [ {"outcome":"allow"}').code, 'array-wrapped-object');
  assert.equal(parse('[{"a":{"outcome":"allow"}}]').code, 'top-level-not-object');
  assert.equal(parse('[{"a":1}] {"outcome":"allow"}').code, 'array-wrapped-object');
});

test('输出契约：嵌套、键值与逗号拼接的片段不取局部允许', () => {
  assert.equal(parse('{"wrapper":{"outcome":"allow"}}').code, 'missing-outcome');
  assert.equal(parse('"decision": {"outcome":"allow"}').code, 'spliced-fragment');
  assert.equal(parse('"decision" : {"outcome":"allow"}').code, 'spliced-fragment');
  assert.equal(parse('{"outcome":"allow"}, "ok"').code, 'spliced-fragment');
  assert.equal(parse('"ok", {"outcome":"allow"}').code, 'spliced-fragment');
  assert.equal(parse('[1], {"outcome":"allow"}').code, 'spliced-fragment');
  assert.equal(parse('{"outcome":"deny"}, {"outcome":"allow"}').code, 'multiple-top-level-objects');
  assert.equal(parse('"a":"b", {"outcome":"allow"}').code, 'spliced-fragment');
});

test('输出契约：破损的外壳不被跳过，多余或错配的结构符号按格式不符', () => {
  assert.equal(parse('{"outcome":"allow"}}').code, 'unbalanced-structure');
  assert.equal(parse('{"outcome":"allow"}]').code, 'unbalanced-structure');
  assert.equal(parse('{"outcome":"allow" [1}').code, 'unbalanced-structure');
  assert.equal(parse('{"outcome":"deny", "nested": {"outcome":"allow"').code, 'unterminated-json-object');
  assert.equal(parse('{"broken": [ {"outcome":"allow"} ]').code, 'unterminated-json-object');
  assert.equal(parse('{"broken": }, {"outcome":"allow"}').code, 'multiple-top-level-objects');
  assert.equal(parse('{"outcome":"allow"} then {"outcome":"deny"').code, 'multiple-top-level-objects');
});

test('输出契约：辅助说明逐项容错，一项异常不使拒绝失效', () => {
  const notString = parse('{"outcome":"deny","missing_scope":"subdirectories","unverified_fact":123}');
  assert.equal(notString.ok, true);
  assert.equal(notString.conclusion.outcome, 'deny');
  assert.equal(notString.conclusion.missing_scope, 'subdirectories');
  assert.equal(notString.conclusion.unverified_fact, undefined);
  assert.deepEqual(notString.conclusion.modelNoteIssues, [{ field: 'unverified_fact', reason: 'not-string' }]);

  const empty = parse('{"outcome":"deny","unverified_fact":"","missing_scope":"   "}');
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.conclusion.modelNoteIssues, [{ field: 'missing_scope', reason: 'empty' }, { field: 'unverified_fact', reason: 'empty' }]);

  const tooLong = parse(JSON.stringify({ outcome: 'deny', risk_level: 'high', rationale: 'not covered', unverified_fact: 'x'.repeat(513) }));
  assert.equal(tooLong.ok, true);
  assert.equal(tooLong.conclusion.outcome, 'deny');
  assert.equal(tooLong.conclusion.risk_level, 'high');
  assert.equal(tooLong.conclusion.rationale, 'not covered');
  assert.equal(tooLong.conclusion.unverified_fact, undefined);
  assert.deepEqual(tooLong.conclusion.modelNoteIssues, [{ field: 'unverified_fact', reason: 'too-long' }]);

  const boundary = parse(JSON.stringify({ outcome: 'deny', missing_scope: 'x'.repeat(512) }));
  assert.equal(boundary.ok, true);
  assert.equal(boundary.conclusion.missing_scope.length, 512);
  assert.deepEqual(boundary.conclusion.modelNoteIssues, []);

  const onAllow = parse('{"outcome":"allow","missing_scope":"ignored","unverified_fact":"ignored"}');
  assert.equal(onAllow.ok, true);
  assert.equal(onAllow.conclusion.missing_scope, undefined);
  assert.deepEqual(onAllow.conclusion.modelNoteIssues, [
    { field: 'missing_scope', reason: 'not-deny' },
    { field: 'unverified_fact', reason: 'not-deny' },
  ]);
});

test('输出契约：空白理由按未提供，不从空白倒推有理由', () => {
  for (const rationale of ['', '   ', '\n\t']) {
    const result = parse(JSON.stringify({ outcome: 'deny', rationale }));
    assert.equal(result.ok, true);
    assert.equal(result.conclusion.rationale, undefined);
    assert.equal(result.conclusion.rationaleSource, 'not-provided');
  }
  assert.equal(parse('{"outcome":"deny","rationale":null}').code, 'invalid-field');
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
