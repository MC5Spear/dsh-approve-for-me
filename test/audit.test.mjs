import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudit, escapeField, formatAuditLine } from '../lib/audit.js';

/** 捕获写入行，避免测试污染真实 stderr。 */
function collector() {
  const lines = [];
  return { lines, write: (line) => lines.push(line) };
}

test('formatAuditLine 字段顺序固定且必含 requirements §7.1／design §8.1 要求的字段', () => {
  const { line } = formatAuditLine(
    {
      id: 'req-1',
      phase: 'decide',
      callId: 'call_00_x:code:1',
      tool: 'pwsh',
      cwd: 'C:\\work',
      mode: 'danger-full-access',
      action: 'review',
      path: 'allowed-once',
      source: 'llm',
      decision: 'allowed-once',
      inject: 'no',
      withdraw: 'ok',
      layer: 'user',
      model: 'deepseek-official/deepseek-v4-flash',
      effort: 'low',
      finish: 'stop',
      reasoningTokens: 42,
      fieldsDefaulted: false,
      risk: 'low',
      auth: 'medium',
      tools: 2,
      reviewTimeout: 90000,
      degraded: 'none',
      ms: 1234,
      reason: 'ordinary workspace write',
    },
    { now: Date.UTC(2026, 8, 10, 0, 0, 0) },
  );
  const expectedOrder = [
    'v=5', 'ts=2026-09-10T00:00:00.000Z', 'id=req-1', 'phase=decide', 'callId=call_00_x:code:1',
    'tool=pwsh', 'cwd="C:\\\\work"', 'mode=danger-full-access', 'action=review', 'path=allowed-once',
    'source=llm', 'form=-', 'decision=allowed-once', 'inject=no', 'withdraw=ok', 'layer=user',
    'model=deepseek-official/deepseek-v4-flash', 'effort=low', 'finish=stop', 'reasoningTokens=42',
    'fieldsDefaulted=false', 'risk=low', 'auth=medium',
    'tools=2', 'reviewTimeout=90000', 'degraded=none', 'ms=1234', 'late=no', 'truncated=false',
    'reason="ordinary workspace write"',
  ];
  let cursor = -1;
  for (const token of expectedOrder) {
    const at = line.indexOf(token, cursor + 1);
    assert.ok(at > cursor, `字段缺失或顺序错误：${token}\n${line}`);
    cursor = at;
  }
  assert.ok(line.startsWith('[approve-for-me] '));
});

test('escapeField 转义引号、反斜杠并折叠换行', () => {
  assert.equal(escapeField('a"b\\c\nd'), 'a\\"b\\\\c d');
});

test('formatAuditLine 终态评分投影（评分投影来源区分／风险规则矛盾否决残余）：字段在场才成段，缺失不补造占位（v5）', () => {
  // 在场全套：评分投影紧随 risk／auth 之后、按固定次序成段，值按 token 归一（可按 `riskStatus=reported` 检索）。
  const carried = formatAuditLine(
    {
      id: 'req-1',
      phase: 'decide',
      decision: 'error',
      risk: 'critical',
      auth: 'low',
      riskStatus: 'reported',
      riskSource: 'model',
      authStatus: 'missing',
      authSource: 'plugin-default',
      reasonStatus: 'missing',
      reasonSource: 'plugin-default',
      reportedOutcome: 'allow',
      nonChannelVeto: 'risk-policy-contradiction',
      reason: 'settled',
    },
    { now: 0 },
  );
  assert.match(carried.line, /risk=critical auth=low riskStatus=reported riskSource=model authStatus=missing authSource=plugin-default reasonStatus=missing reasonSource=plugin-default reportedOutcome=allow nonChannelVeto=risk-policy-contradiction/u);
  // 字段缺失＝该判定没有投影：不写占位 token（不得出现 `riskStatus=-` 一类补造值）。
  const bare = formatAuditLine({ id: 'r', phase: 'decide', decision: 'deny', risk: 'low', auth: 'medium' }, { now: 0 });
  for (const key of ['riskStatus', 'riskSource', 'authStatus', 'authSource', 'reasonStatus', 'reasonSource', 'reportedOutcome', 'nonChannelVeto']) {
    assert.ok(!bare.line.includes(`${key}=`), `无投影时不得补造 ${key}`);
  }
  assert.match(bare.line, /auth=medium tools=/u, '无投影时后续字段次序不受影响');
  // 空串与 null 同缺失（scoreRecordProjectionOf 不产空值，防御口径一致）。
  const emptyish = formatAuditLine({ id: 'r', phase: 'decide', riskStatus: '', nonChannelVeto: null }, { now: 0 });
  assert.ok(!emptyish.line.includes('riskStatus='), '空串不成段');
  assert.ok(!emptyish.line.includes('nonChannelVeto='), 'null 不成段');
});

test('formatAuditLine 截断超长 reason 并置 truncated=true', () => {
  const long = 'x'.repeat(300);
  const { line, truncated } = formatAuditLine({ id: 'r', phase: 'decide', reason: long }, { now: 0 });
  assert.equal(truncated, true);
  assert.match(line, /truncated=true/);
  assert.match(line, new RegExp(`reason="${'x'.repeat(200)}"`));
});

test('formatAuditLine 缺省值填 - 且 inject 默认 no', () => {
  const { line } = formatAuditLine({ id: 'r', phase: 'screen' }, { now: 0 });
  assert.match(line, /callId=-/);
  assert.match(line, /tool=-/);
  assert.match(line, /cwd="-"/);
  assert.match(line, /inject=no/);
  assert.match(line, /reviewTimeout=-/);
  assert.match(line, /degraded=none/);
  assert.match(line, /finish=-/);
  assert.match(line, /reasoningTokens=-/);
  assert.match(line, /fieldsDefaulted=false/);
  assert.match(line, /ms=-/);
  // form 语义缺省（v4）：非硬性拦截审计行不带形态短码，渲染为 `-`。
  assert.match(line, /form=-/);
});

test('formatAuditLine 渲染 form（design §12.1）：硬性拦截审计行带 ASCII 形态短码原值、紧随 source，可按短码检索', () => {
  const { line } = formatAuditLine(
    {
      id: 'r', phase: 'screen', callId: 'c1', tool: 'pwsh', action: 'deny',
      source: 'hard', form: 'mshta-load-url', inject: 'no',
      reason: '命中硬性危险拦截（hard-h3-entry）：mshta 加载 http/https 网址；命令键 "command"',
    },
    { now: 0 },
  );
  // 稳定短码原值在场（不随语言变），且紧跟 source——审计按 `source=hard form=<slug>` 过滤检索。
  assert.match(line, /source=hard form=mshta-load-url decision=-/);
  // 同层两 H3 形态在工件层可按 ASCII 短码区分（含义文本在 reason、随语言渲染）。
  const sibling = formatAuditLine(
    { id: 'r2', phase: 'screen', action: 'deny', source: 'hard', form: 'rundll32-fileprotocolhandler-load-url' },
    { now: 0 },
  );
  assert.match(sibling.line, /form=rundll32-fileprotocolhandler-load-url/);
  assert.notEqual(line, sibling.line, '同 code 不同 form 的两行工件可区分');
});

test('formatAuditLine 渲染 finish 与 reasoningTokens（design §8.1）', () => {
  const { line } = formatAuditLine(
    { id: 'r', phase: 'review', finish: 'max-tokens', reasoningTokens: 1347, fieldsDefaulted: true, degraded: 'output-truncated' },
    { now: 0 },
  );
  assert.match(line, /finish=max-tokens/);
  assert.match(line, /reasoningTokens=1347/);
  assert.match(line, /fieldsDefaulted=true/);
  assert.match(line, /degraded=output-truncated/);
});

test('createAudit 默认写 stderr 而不是 stdout', () => {
  const written = [];
  const originalErr = process.stderr.write;
  const originalOut = process.stdout.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  process.stdout.write = () => {
    throw new Error('审计不得写 stdout');
  };
  try {
    createAudit(() => ({ enabled: true }))({ id: 'r', phase: 'decide', decision: 'rejected' });
  } finally {
    process.stderr.write = originalErr;
    process.stdout.write = originalOut;
  }
  assert.equal(written.length, 1);
  assert.match(written[0], /^\[approve-for-me] /);
  assert.ok(written[0].endsWith('\n'));
});

test('createAudit 受 enabled / includePrompt / includeRaw 开关约束', () => {
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, includePrompt: false, includeRaw: false }), { write });
  audit({ id: 'r', phase: 'decide', decision: 'rejected' });
  audit({ id: 'r', phase: 'prompt', reason: 'full prompt' });
  audit({ id: 'r', phase: 'raw', reason: 'raw output' });
  assert.equal(lines.length, 1);

  const enabled = collector();
  createAudit(() => ({ enabled: true, includePrompt: true, includeRaw: true }), { write: enabled.write })({
    id: 'r',
    phase: 'prompt',
    reason: 'full prompt',
  });
  assert.equal(enabled.lines.length, 1);
});

test('createAudit 计算耗时并在超出行上限时留截断痕迹', async () => {
  const { lines, write } = collector();
  let clock = 1000;
  const audit = createAudit(() => ({ enabled: true, maxLineBytes: 4096 }), { write, now: () => clock });
  audit({ id: 'r', phase: 'screen', action: 'review' });
  clock = 1500;
  audit({ id: 'r', phase: 'decide', decision: 'rejected' });
  await audit.flush();
  assert.match(lines[0], /ms=0/);
  assert.match(lines[1], /ms=500/);

  const tight = collector();
  const shortAudit = createAudit(() => ({ enabled: true, maxLineBytes: 120 }), { write: tight.write, now: () => 0 });
  shortAudit({ id: 'r', phase: 'decide', decision: 'rejected', reason: 'y'.repeat(300) });
  await shortAudit.flush();
  assert.ok(Buffer.byteLength(tight.lines[0], 'utf8') <= 120);
  assert.match(tight.lines[0], /truncated=true/);
});

test('createAudit 在写入抛错时不影响调用方', () => {
  const audit = createAudit(() => ({ enabled: true }), {
    write: () => {
      throw new Error('stderr closed');
    },
  });
  assert.doesNotThrow(() => audit({ id: 'r', phase: 'decide', decision: 'rejected' }));
});

// ── 审计 reason 的先遮后截（requirements §5.2／design §8.1） ────────────────

test('审计 reason 落笔前过 redactPatterns', async () => {
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, redactPatterns: ['sk-[A-Za-z0-9]+'] }), { write, now: () => 0 });
  audit({ id: 'r1', phase: 'screen', action: 'deny', reason: 'found token sk-abc12345 in command' });
  await audit.flush();
  assert.match(lines[0], /\[redacted\]/);
  assert.doesNotMatch(lines[0], /sk-abc12345/);
});

test('先遮后截次序：跨界秘密整段先遮、再进长度截断', async () => {
  // 判据形态：截断点落在秘密中间——先截后遮时残留前半段（password=s3…），先遮后截时整段被替换。
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, redactPatterns: ['password=s3cretpw'] }), { write, now: () => 0 });
  audit({ id: 'r2', phase: 'screen', action: 'deny', reason: `${'A'.repeat(195)}password=s3cretpw` });
  await audit.flush();
  // 遮蔽标记本身也可能被 200 字符截断切掉——判据只看泄漏范围：行内不得再出现秘密的任何前缀。
  assert.doesNotMatch(lines[0], /password|s3c/u, '先遮后截：秘密整段替换后才截断');
  assert.match(lines[0], /truncated=true/);
});

test('超行上限的压缩路径同样不漏秘密', async () => {
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, maxLineBytes: 120, redactPatterns: ['s3cretpw'] }), { write, now: () => 0 });
  audit({ id: 'r3', phase: 'screen', action: 'deny', reason: `password=s3cretpw ${'x'.repeat(400)}` });
  await audit.flush();
  assert.match(lines[0], /truncated=true/);
  assert.doesNotMatch(lines[0], /s3cretpw/);
});

// ── startedAt 的登记口径与容量（design §8.3） ───────────────────────────────

test('startedAt 只登记接管型 screen 行：skip 行不登记', async () => {
  const skipped = collector();
  let clock = 0;
  const skipAudit = createAudit(() => ({ enabled: true }), { write: skipped.write, now: () => clock });
  skipAudit({ id: 'sk', phase: 'screen', action: 'skip', reason: 'not mine' });
  clock = 5000;
  skipAudit({ id: 'sk', phase: 'review', source: 'llm', decision: 'deny' });
  await skipAudit.flush();
  // skip 未登记起点 → 后续行 ms 为 `-`（无起点可算，也不会等到 decide 才回收）。
  assert.match(skipped.lines[1], /ms=-/);

  const tracked = collector();
  clock = 0;
  const trackAudit = createAudit(() => ({ enabled: true }), { write: tracked.write, now: () => clock });
  trackAudit({ id: 'tk', phase: 'screen', action: 'review' });
  clock = 120;
  trackAudit({ id: 'tk', phase: 'review', source: 'llm', decision: 'deny' });
  await trackAudit.flush();
  assert.match(tracked.lines[1], /ms=120/);
});

test('startedAt 容量淘汰：超过 2000 个在途 id 后最旧起点被回收', async () => {
  const { lines, write } = collector();
  let clock = 0;
  const audit = createAudit(() => ({ enabled: true }), { write, now: () => clock });
  // 出口队列有界（512 条）：分批 flush 清空出口，测试焦点保持在 startedAt 淘汰语义。
  audit({ id: 'first', phase: 'screen', action: 'review' });
  for (let index = 0; index < 2000; index += 1) {
    audit({ id: `r${index}`, phase: 'screen', action: 'review' });
    if (index % 400 === 399) await audit.flush();
  }
  clock = 9000;
  audit({ id: 'first', phase: 'screen', action: 'review' }); // first 已被淘汰 → 重新登记（起点=9000）
  clock = 9100;
  audit({ id: 'first', phase: 'decide', decision: 'rejected', source: 'llm' });
  await audit.flush();
  // 变异对照：去掉容量淘汰 → first 起点仍是 0 → ms=9100。
  assert.match(lines.at(-1), /ms=100 late=/);
});

// ── 出口队列与串行异步出口（design §3.5.1） ────────────────────────────────

test('出口 FIFO 保序：多条事件按入队顺序写出', async () => {
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, redactPatterns: ['sk-[A-Za-z0-9]+'] }), { write, now: () => 0 });
  for (let index = 0; index < 10; index += 1) {
    audit({ id: `q${index}`, phase: 'review', reason: index % 2 === 0 ? `sk-token${index}x rest` : `plain ${index}` });
  }
  await audit.flush();
  const ids = lines.map((line) => line.match(/ id=([^ ]+)/u)[1]);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, index) => `q${index}`), '写出顺序＝入队顺序');
  assert.match(lines[0], /\[redacted\]/, '带秘密的行过脱敏');
  assert.match(lines[1], /plain 1/, '无秘密行原样落行');
});

test('队列有界：溢出丢新行并写固定溢出标记，不无界排队', async () => {
  const { lines, write } = collector();
  // 同批入队超过容量：出口跟不上时丢**新**行，先入队的照常落行，并写溢出标记点明累计丢弃量。
  const flooding = createAudit(() => ({ enabled: true, redactPatterns: ['nomatch-zz'] }), { write, now: () => 0 });
  for (let index = 0; index < 600; index += 1) flooding({ id: `f${index}`, phase: 'review', reason: `r ${index}` });
  await flooding.flush();
  const markers = lines.filter((line) => line.includes('audit-queue-overflow'));
  assert.ok(markers.length >= 1, '溢出至少写一条固定标记');
  assert.match(markers[0], /dropped=\d+/u, '标记点明累计丢弃量');
  // 出口消费腾位后洪峰会回填：落行总量不高于入队总量，被丢的必是队满后新到的事件。
  assert.ok(lines.length <= 600, '落行不多于入队总量');
  assert.equal(lines.some((line) => line.includes('id=f599')), false, '溢出后才入队的事件被丢弃');
  const seen = new Set();
  for (const line of lines) {
    if (line.includes('audit-queue-overflow')) continue;
    const id = line.match(/ id=([^ ]+)/u)[1];
    assert.equal(seen.has(id), false, '每条事件至多落一行');
    seen.add(id);
  }
});

test('脱敏失败：reason 换固定占位，不落原文也不外抛', async () => {
  const { lines, write } = collector();
  const audit = createAudit(() => ({ enabled: true, redactPatterns: ['sk-[A-Za-z0-9]+'] }), { write, now: () => 0 });
  // 超过隔离输入预扣上限（1 MiB）的 reason 触发作业失败（E_ISOLATION_CAPACITY）。
  const huge = `x sk-abcdef ${'y'.repeat(1100000)}`;
  audit({ id: 'big', phase: 'review', reason: huge });
  await audit.flush();
  assert.equal(lines.length, 1, '行照常写出');
  assert.match(lines[0], /reason="\[redaction-unavailable:E_ISOLATION_CAPACITY\]"/u, '失败换固定占位码');
  assert.doesNotMatch(lines[0], /sk-abcdef/u, '原文秘密不落行');
});
