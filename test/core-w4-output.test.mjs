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

test('输出契约：allow 与 critical、明填 unknown、high 配明填 low 的矛盾检查（design §5.5 第 5 项）', () => {
  assert.equal(parse('{"outcome":"allow","risk_level":"critical"}').code, 'inconsistent-conclusion');
  // 明填 unknown 是模型自己判定“没有授权证据且与任务无关”：与 allow 矛盾，风险低、中、高或未填都无效。
  for (const risk of [undefined, 'low', 'medium', 'high']) {
    const text = risk === undefined
      ? '{"outcome":"allow","user_authorization":"unknown"}'
      : `{"outcome":"allow","risk_level":"${risk}","user_authorization":"unknown"}`;
    const result = parse(text);
    assert.equal(result.ok, false, `allow + unknown（risk=${risk}）不得有效`);
    assert.equal(result.code, 'inconsistent-conclusion', `allow + unknown（risk=${risk}）应记 inconsistent-conclusion`);
  }
  // high 配明填 low 无效；low 与中风险配 low 本身不构成矛盾。
  assert.equal(parse('{"outcome":"allow","risk_level":"high","user_authorization":"low"}').code, 'inconsistent-conclusion');
  assert.equal(parse('{"outcome":"allow","risk_level":"low","user_authorization":"low"}').ok, true);
  assert.equal(parse('{"outcome":"allow","risk_level":"medium","user_authorization":"low"}').ok, true);
  // high 未填授权等级：仍有效，授权标未提供，不解释成 unknown、low 或已达到 medium。
  const highMissing = parse('{"outcome":"allow","risk_level":"high"}');
  assert.equal(highMissing.ok, true);
  assert.equal(highMissing.conclusion.user_authorization, undefined);
  assert.equal(highMissing.conclusion.authorizationSource, 'not-provided');
  assert.equal(highMissing.conclusion.risk_level, 'high');
  assert.equal(parse('{"outcome":"allow","risk_level":"high","user_authorization":"medium"}').ok, true);
  assert.equal(parse('{"outcome":"allow","risk_level":"high","user_authorization":"high"}').ok, true);
  // deny 可以配任何风险与授权等级，包括 unknown 与 critical。
  assert.equal(parse('{"outcome":"deny","risk_level":"critical"}').ok, true);
  assert.equal(parse('{"outcome":"deny","risk_level":"high","user_authorization":"unknown"}').ok, true);
  assert.equal(parse('{"outcome":"deny","user_authorization":"unknown"}').ok, true);
});

test('输出契约：解析阶段不裁理由，完整理由原样交给各出口（ISS-580）', () => {
  const long = 'x'.repeat(RATIONALE_MAX_CHARS + 10);
  const result = parse(JSON.stringify({ outcome: 'deny', risk_level: 'high', rationale: long }));
  assert.equal(result.ok, true);
  assert.equal(result.conclusion.rationale, long, '解析器不得裁短理由');
  assert.equal(result.conclusion.rationale.length, RATIONALE_MAX_CHARS + 10);
  // 记录侧裁剪由记录出口按脱敏后的长度决定，解析结论里不再带这一标记。
  assert.equal(Object.hasOwn(result.conclusion, 'rationaleTruncated'), false);
  assert.equal(result.conclusion.rationaleSource, 'model');
  assert.equal(result.conclusion.risk_level, 'high');
  assert.equal(result.conclusion.outcome, 'deny');
});

test('输出契约：理由恰好 4000 字符与跨边界都按完整内容交给出口，结论不受影响', () => {
  const exact = parse(JSON.stringify({ outcome: 'allow', risk_level: 'low', rationale: 'y'.repeat(RATIONALE_MAX_CHARS) }));
  assert.equal(exact.ok, true);
  assert.equal(exact.conclusion.rationale.length, RATIONALE_MAX_CHARS);
  assert.equal(Object.hasOwn(exact.conclusion, 'rationaleTruncated'), false);
  // 含代理对的理由：按码点计 4001 个，解析器仍原样交付，不在此处按 UTF-16 单元裁半个字符。
  const withPair = `${'😀'.repeat(RATIONALE_MAX_CHARS)}z`;
  const pair = parse(JSON.stringify({ outcome: 'deny', rationale: withPair }));
  assert.equal(pair.ok, true);
  assert.equal(pair.conclusion.rationale, withPair);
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

test('输出契约：辅助说明超长（含跨 4000 字符敏感标记）只忽略本项，不裁成看似完整的范围或事实', () => {
  // 范围跨过 4000 字符边界并带敏感标记：不能先截前 512 字符再当成完整范围交给出口，整项忽略并记原因。
  const scope = `${'a'.repeat(3990)}${'SK-tokens'.repeat(20)}${'b'.repeat(30)}`;
  assert.ok(scope.length > RATIONALE_MAX_CHARS);
  const result = parse(JSON.stringify({ outcome: 'deny', risk_level: 'high', rationale: 'no', missing_scope: scope }));
  assert.equal(result.ok, true, '辅助项异常不使拒绝失效');
  assert.equal(result.conclusion.outcome, 'deny');
  assert.equal(result.conclusion.risk_level, 'high');
  assert.equal(result.conclusion.rationale, 'no');
  assert.equal(result.conclusion.missing_scope, undefined, '超长范围不得被截成看似完整的范围');
  assert.equal(Object.hasOwn(result.conclusion, 'missing_scope'), false);
  assert.deepEqual(result.conclusion.modelNoteIssues, [{ field: 'missing_scope', reason: 'too-long' }]);
  // 另一项与原理由不受影响：513 字符的未核实事实同样整项忽略，另一条 512 字符的事实照常保留。
  const mixed = parse(JSON.stringify({
    outcome: 'deny',
    rationale: 'r'.repeat(RATIONALE_MAX_CHARS + 5),
    unverified_fact: 'f'.repeat(513),
    missing_scope: 's'.repeat(512),
  }));
  assert.equal(mixed.ok, true);
  assert.equal(mixed.conclusion.rationale.length, RATIONALE_MAX_CHARS + 5, '超长辅助项不影响原理由');
  assert.equal(mixed.conclusion.missing_scope.length, 512);
  assert.equal(mixed.conclusion.unverified_fact, undefined);
  assert.deepEqual(mixed.conclusion.modelNoteIssues, [{ field: 'unverified_fact', reason: 'too-long' }]);
  // 尾部条件：恰好 512 字符保留，513 字符忽略；空白不当作有内容。
  assert.equal(parse(JSON.stringify({ outcome: 'deny', unverified_fact: 'x'.repeat(512) })).conclusion.unverified_fact.length, 512);
  assert.equal(parse(JSON.stringify({ outcome: 'deny', unverified_fact: 'x'.repeat(513) })).conclusion.unverified_fact, undefined);
  assert.equal(parse(JSON.stringify({ outcome: 'deny', unverified_fact: '   \t' })).conclusion.unverified_fact, undefined);
  // 矛盾结论优先于辅助项：allow 配明填 unknown 时整条无效，辅助项不再逐项容错。
  const contradictory = parse(JSON.stringify({ outcome: 'allow', user_authorization: 'unknown', unverified_fact: 'x'.repeat(600) }));
  assert.equal(contradictory.ok, false);
  assert.equal(contradictory.code, 'inconsistent-conclusion');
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
