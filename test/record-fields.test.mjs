/**
 * 摘要字段工具（lib/record-fields.js）：configTag 配置子集的覆盖面与稳定哈希
 * （authorization／evidence 变化不得同标识——需求7.1「实际生效配置标识」）、
 * 键序稳定序列化与统一裁剪口径。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { clipKeepEnds, configSubsetOf, configTagOf, stableStringify } from '../lib/record-fields.js';

/** 覆盖全部纳入节的生效配置替身（形状与 normalizeConfig 产物同型即可）。 */
const baseConfig = () => ({
  mode: 'review',
  tools: ['pwsh'],
  allowEscalationTo: 'workspace-write',
  denyPatterns: [],
  unknownSubject: 'deny',
  fallback: 'ask',
  trigger: { presets: ['auto-approve'], unknown: 'skip' },
  reviewer: { model: 'zai/glm-5.3', timeoutMs: 30000 },
  human: { timeoutMs: 120000 },
  context: { maxEntries: 40, redactPatterns: [] },
  authorization: { allowCrossTurn: false },
  evidence: { history: { enabled: true }, local: { extraDirectoriesByWorkspace: [] } },
  concurrency: { max: 2 },
  breaker: { consecutiveDenials: 3 },
  language: { agent: 'en' },
});

test('configTag：键序稳定——同配置同标识、子集含 authorization/evidence 对象', () => {
  const tag = configTagOf(baseConfig());
  assert.match(tag, /^[0-9a-f]{12}$/, '12 位十六进制摘要');
  assert.equal(configTagOf(baseConfig()), tag, '同配置同标识');
  assert.equal(
    configTagOf({ ...baseConfig(), trigger: { unknown: 'skip', presets: ['auto-approve'] } }),
    tag,
    '对象键序不影响标识（stableStringify 键序稳定）',
  );
  assert.deepEqual(configSubsetOf(baseConfig()).authorization, { allowCrossTurn: false }, '子集携带 authorization 对象');
  assert.deepEqual(
    configSubsetOf(baseConfig()).evidence,
    { history: { enabled: true }, local: { extraDirectoriesByWorkspace: [] } },
    '子集携带 evidence 对象',
  );
});

test('configTag：授权与证据设置变化改变标识（需求7.1）', () => {
  const tag = configTagOf(baseConfig());
  assert.notEqual(
    configTagOf({ ...baseConfig(), authorization: { allowCrossTurn: true } }),
    tag,
    '跨轮授权开关变化改变标识',
  );
  assert.notEqual(
    configTagOf({ ...baseConfig(), evidence: { history: { enabled: false }, local: { extraDirectoriesByWorkspace: [] } } }),
    tag,
    '历史工具开关变化改变标识',
  );
  assert.notEqual(
    configTagOf({
      ...baseConfig(),
      evidence: { history: { enabled: true }, local: { extraDirectoriesByWorkspace: [{ workspace: 'D:\\w', directories: ['D:\\extra'] }] } },
    }),
    tag,
    '额外取证目录变化改变标识',
  );
});

test('stableStringify：数组保序、对象键按字典序递归排列、undefined 键省略', () => {
  assert.equal(stableStringify({ b: 1, a: { d: [3, 2], c: undefined } }), '{"a":{"d":[3,2]},"b":1}');
  assert.equal(stableStringify([{ x: 1 }, { y: 2 }]), '[{"x":1},{"y":2}]');
});

test('clipKeepEnds：预算内原样、超限保留首尾并置截断标记', () => {
  assert.deepEqual(clipKeepEnds('short', 100), { text: 'short', truncated: false });
  const long = 'a'.repeat(5000);
  const clipped = clipKeepEnds(long, 200);
  assert.equal(clipped.truncated, true);
  assert.match(clipped.text, /<truncated bytes="5000"\/>/u);
  assert.ok(Buffer.byteLength(clipped.text, 'utf8') <= 200 + 8, '截断产物不显著超预算（标记与多字节退位余量）');
});
