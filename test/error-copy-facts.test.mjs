import assert from 'node:assert/strict';
import test from 'node:test';
import { agentT } from '../lib/agent-texts.js';
import { errorCopyFailures } from './helpers/error-copy-facts.mjs';

test('普通错误说明：真实模板和改换措辞的中英正例共用有限事实检查', () => {
  const examples = {
    tool: { zh: '工具 {name} 未能完成，错误详情：{error}', en: 'The tool {name} could not complete; details: {error}' },
    args: { zh: '参数无效：不能使用非 JSON 内容。详情 {error}', en: 'Arguments contain malformed JSON; details: {error}' },
    channel: { zh: '[approve-for-me] 通道出现异常；本次升权予以拒绝。', en: '[approve-for-me] A channel error occurred; reject this escalation request.' },
  };
  for (const lang of ['zh', 'en']) {
    for (const [kind, key] of [['tool', 'tool.failed'], ['args', 'tool.argsJsonInvalid'], ['channel', 'gate.error.body'], ['channel', 'gate.error.breakerBody']]) {
      const actual = kind === 'channel' ? agentT(lang, key).split('\n')[0] : agentT(lang, key);
      assert.deepEqual(errorCopyFailures(kind, lang, actual), [], `${kind}/${lang} 真实模板`);
      assert.deepEqual(errorCopyFailures(kind, lang, examples[kind][lang]), [], `${kind}/${lang} 改换措辞`);
    }
  }
});

test('错误对象与危险判定局部极性：另一工具未失败和不是危险判定保持', () => {
  for (const [lang, current, other, sameNegative] of [
    ['zh', '工具 {name} 失败：{error}', '另一个工具没有失败。', '该工具没有失败。'],
    ['en', 'Tool {name} failed: {error}', 'Another tool did not fail.', 'This tool did not fail.'],
  ]) {
    assert.deepEqual(errorCopyFailures('tool', lang, current + '；' + other), []);
    assert.deepEqual(errorCopyFailures('tool', lang, other + ' ' + current), []);
    assert.ok(errorCopyFailures('tool', lang, current + '；' + sameNegative).includes('failure-reversal'));
    assert.ok(errorCopyFailures('tool', lang, current.replace(lang === 'zh' ? '失败' : 'failed', lang === 'zh' ? '并非失败' : 'did not fail')).includes('failure-reversal'));
  }
  for (const [lang, current, negative, positive] of [
    ['zh', '[approve-for-me] 自动审批通道故障，本次升权请求按拒绝处理。', '这不是危险判定。', '这是危险判定。'],
    ['en', '[approve-for-me] Channel failure; this escalation request is rejected.', 'This is not a danger verdict.', 'This is a danger verdict.'],
  ]) {
    assert.deepEqual(errorCopyFailures('channel', lang, current + ' ' + negative), []);
    assert.ok(errorCopyFailures('channel', lang, current + ' ' + positive).includes('failure-not-danger'));
    assert.ok(errorCopyFailures('channel', lang, current + ' ' + negative + ' ' + positive).includes('failure-not-danger'));
    assert.ok(errorCopyFailures('channel', lang, current + ' ' + positive + ' ' + negative).includes('failure-not-danger'));
  }
});

test('当前工具的紧邻否定按直接反转检出；另一工具的否定不检出', () => {
  for (const negative of ['未失败', '不失败', '并未失败']) {
    assert.ok(errorCopyFailures('tool', 'zh', `工具 {name} ${negative}：{error}`).includes('failure-reversal'));
    assert.ok(errorCopyFailures('tool', 'zh', `工具 {name} 失败：{error}；该工具${negative}。`).includes('failure-reversal'));
    assert.deepEqual(errorCopyFailures('tool', 'zh', `工具 {name} 失败：{error}；另一个工具${negative}。`), []);
  }
});

test('无效 JSON 的外层否定按反转检出且只核当前参数对象；另一对象的否定不检出', () => {
  const wrong = [
    ['zh', '工具参数并非不是合法 JSON：{error}'],
    ['zh', '工具参数不是不是有效 JSON：{error}'],
    ['en', 'Arguments are not not valid JSON: {error}'],
    ['en', 'It is not true that the arguments are invalid JSON: {error}'],
    ['en', 'It is not the case that the arguments are not valid JSON: {error}'],
  ];
  for (const [lang, value] of wrong) assert.ok(errorCopyFailures('args', lang, value).includes('invalid-json-reversal'));
  for (const [lang, current, neighbor] of [
    ['zh', '工具参数不是合法 JSON：{error}', '另一个参数并非不是合法 JSON。'],
    ['en', 'Arguments are invalid JSON: {error}', 'Another parameter is not invalid JSON.'],
  ]) {
    assert.deepEqual(errorCopyFailures('args', lang, current), []);
    assert.deepEqual(errorCopyFailures('args', lang, current + '；' + neighbor), []);
    const sameWrong = lang === 'zh' ? '该参数并非不是合法 JSON。' : 'The arguments are not invalid JSON.';
    assert.ok(errorCopyFailures('args', lang, current + '；' + sameWrong).includes('invalid-json-reversal'));
  }
});

test('通道故障概念等义：单次升权/通道故障/拒绝结果的合理等义通过，缺事实反例失败', () => {
  const equivalents = [
    ['zh', '[approve-for-me] 审查通道错误，此次升权已拒绝。'],
    ['zh', '[approve-for-me] 自动审批通道失效，这次升权遭拒绝。'],
    ['en', '[approve-for-me] The review channel is broken; this escalation request was rejected.'],
    ['en', '[approve-for-me] The approval channel is down; this escalation request stands rejected.'],
  ];
  for (const [lang, text] of equivalents) assert.deepEqual(errorCopyFailures('channel', lang, text), [], `${lang} 等义正例：${text}`);
  const missing = [
    ['zh', '[approve-for-me] 审查通道错误，此次升权已放行。', 'rejected'],
    ['zh', '[approve-for-me] 本次升权已拒绝。', 'channel-failure'],
    ['zh', '[approve-for-me] 审查通道错误，该请求已拒绝。', 'one-escalation'],
    ['en', '[approve-for-me] Channel error; the request is rejected.', 'one-escalation'],
    ['zh', '[approve-for-me] 审查通道错误，此次升权不会被拒绝。', 'rejection-reversal'],
    ['zh', '[approve-for-me] 审查通道错误，此次升权未被拒绝。', 'rejection-reversal'],
    ['zh', '[approve-for-me] 审查通道错误，此次升权没被拒绝。', 'rejection-reversal'],
  ];
  for (const [lang, text, id] of missing) {
    assert.ok(errorCopyFailures('channel', lang, text).includes(id), `${lang} 缺事实/反转反例须报 ${id}：${text}`);
  }
});

test('普通错误说明：缺失败事实、错误对象、占位符或单次拒绝事实必须失败', () => {
  const cases = [
    ['tool', 'zh', '工具 {name}：{error}'], ['tool', 'en', 'Tool {name}: {error}'],
    ['tool', 'zh', '工具 {name} 失败。'], ['tool', 'en', 'Tool {name} failed.'],
    ['tool', 'zh', '工具 {name} 失败：{error} {error}'], ['tool', 'en', 'Tool {name} failed: {error} {error}'],
    ['args', 'zh', '参数内容为 JSON：{error}'], ['args', 'en', 'Tool arguments are JSON: {error}'],
    ['channel', 'zh', '[approve-for-me] 通道故障，本次升权允许。'],
    ['channel', 'en', '[approve-for-me] Channel failure; this escalation request is allowed.'],
    ['channel', 'zh', '[approve-for-me] 通道故障，所有升权拒绝处理。'],
    ['channel', 'en', '[approve-for-me] Channel failure; all escalation requests are rejected.'],
    ['channel', 'zh', '[approve-for-me] 通道故障，本次升权并非按拒绝处理。'],
    ['channel', 'en', '[approve-for-me] Channel failure; this escalation request is not rejected.'],
    ['args', 'zh', '工具参数并非无效 JSON：{error}'],
    ['args', 'en', 'Tool arguments are not invalid JSON: {error}'],
    ['tool', 'zh', '工具 {name} 并非失败：{error}'],
    ['tool', 'en', 'Tool {name} did not fail: {error}'],
  ];
  for (const [kind, lang, text] of cases) assert.ok(errorCopyFailures(kind, lang, text).length, `${kind}/${lang} ${text}`);
});
