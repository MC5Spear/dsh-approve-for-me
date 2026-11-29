// runtime-audit-notify.test.mjs — 审计与执行助手通知出口（design §7.7、§8.1—§8.3；需求 §4.3、§7）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUDIT_QUEUE_MAX, AUDIT_VERSION, createAuditSink, formatAuditLine, normalizePhase } from '../lib/runtime/audit.js';
import { createNotifier, SAFETY_CONSTRAINT_EN } from '../lib/runtime/notify.js';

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
  await reject.notify({ ...base, kind: 'model-deny', risk: 'high', decision: { kind: 'model-deny', reason: '越权' }, stage: 'reviewing' });
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(SAFETY_CONSTRAINT_EN.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), '安全拒绝附英文约束');
  sent.length = 0;
  await reject.notify({ ...base, kind: 'timeout', decision: { reason: '队列超时' }, stage: 'queued' });
  assert.equal(sent.length, 1, '超时仍通知');
});

test('通知：两语独立、规则命中不套安全约束、长度上限与脱敏失败降级', async () => {
  const sent = [];
  const deliver = async (agent, text) => sent.push(text);
  const binding = { toolName: 'pwsh', target: 'workspace-write', arguments: { command: 'Remove-Item x' }, hardDeny: { hit: true, rule: 'H1', result: { code: 'H1-recurse', key: 'command' } } };
  const agent = { id: 'ag' };
  const zh = createNotifier({ settings: () => ({ inject: 'all', language: 'zh', injectMaxBytes: 0 }), deliver });
  await zh.notify({ kind: 'rule-deny', agent, binding, decision: { kind: 'hard', reason: 'H1 命中' }, stage: 'screened' });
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
  assert.match(sent[2], /pwsh/u, '保留工具名等基础结果');
  assert.doesNotMatch(sent[2], /secret boom/u, '处理失败不原样带出正文');
  await zh.notify({ kind: 'rule-deny', agent, binding, decision: { kind: 'hard', reason: 'H3 命中。' }, stage: 'screened' });
  assert.doesNotMatch(sent.at(-1), /。。/u, '规则理由自带句号时不重复加句号');
});

test('通知：投递失败返回报告而不抛错', async () => {
  const notifier = createNotifier({ settings: () => ({ inject: 'all' }), deliver: () => { throw new Error('agent gone'); } });
  const result = await notifier.notify({ kind: 'failure', agent: { id: 'ag' }, binding: { toolName: 'pwsh' }, decision: { reason: 'x' }, stage: 'reviewing' });
  assert.equal(result.result, 'deliver-failed');
});
