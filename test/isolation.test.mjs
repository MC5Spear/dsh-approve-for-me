/**
 * 统一正则隔离执行器（design §3.5.1）的行为验证。
 *
 * 覆盖：病态模式在工作者内回溯且到点终止、超长输入与替换增长的容量预扣、队列满的通道
 * 故障、槽位释放、取消优先、收尾界（每项时限＋关联 id 总量）、异常不附原文、稳定错误码
 * 与计量回调。grep 会话／glob 批次经统一队列的端到端行为由 test/readonly-tools.test.mjs
 * 承担，此处不重复。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drainIsolation,
  finalizeRedact,
  ISOLATION_CODES,
  ISOLATION_LIMITS,
  normalizePatternList,
  patternSpecOf,
  redactAll,
  redactionPlaceholder,
  redactText,
  scanDeny,
  setIsolationMeter,
} from '../lib/isolation.mjs';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';

/** 灾难回溯形态：对 30 个 a 后接 b 的输入指数回溯，同步匹配在时限内不可能完成。 */
const EVIL = '(a+)+$';
const EVIL_INPUT = 'a'.repeat(30) + 'b';

test('scanDeny：命中回传原模式与键路径，未命中与空清单走 clear', async () => {
  const hit = await scanDeny(
    { entries: [{ text: 'myformat --help', key: 'command' }, { text: 'run mkfs /dev/sda1', key: 'env.PAYLOAD' }], patterns: ['mkfs'] },
    { budgetMs: 5000 },
  );
  assert.equal(hit.status, 'hit');
  assert.equal(hit.pattern, 'mkfs');
  assert.equal(hit.key, 'env.PAYLOAD');

  const clear = await scanDeny({ entries: [{ text: 'ls -la', key: 'command' }], patterns: ['mkfs'] }, { budgetMs: 5000 });
  assert.equal(clear.status, 'clear');

  const empty = await scanDeny({ entries: [{ text: 'ls', key: 'command' }], patterns: [] }, { budgetMs: 5000 });
  assert.equal(empty.status, 'clear');
});

test('scanDeny：非法与超限模式跳过（占位不命中、不故障），下标与原清单对齐', async () => {
  const over = `/${'x'.repeat(ISOLATION_LIMITS.PATTERN_MAX_BYTES + 1)}/`;
  const verdict = await scanDeny(
    { entries: [{ text: 'shutdown /s', key: 'command' }], patterns: ['[unclosed', over, 'shutdown'] },
    { budgetMs: 5000 },
  );
  assert.equal(verdict.status, 'hit');
  assert.equal(verdict.pattern, 'shutdown', '命中模式必须是原清单值，不是编译规格串');
});

test('scanDeny：病态模式在到点终止，返回超时稳定码——不是未命中', async () => {
  const startedAt = Date.now();
  const verdict = await scanDeny({ entries: [{ text: EVIL_INPUT, key: 'command' }], patterns: [EVIL] }, { budgetMs: 400 });
  const elapsed = Date.now() - startedAt;
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.code, ISOLATION_CODES.TIMEOUT);
  assert.ok(elapsed < 5000, `到点终止须及时（实际 ${elapsed}ms）——同步匹配无法打断，terminate 是唯一时限手段`);
  assert.doesNotThrow(() => assert.ok(true));
});

test('scanDeny：整条目超单作业输入界 → 按容量稳定码失败，不是未命中', async () => {
  // 超界条目含命中词也不能按 clear 结算：该条目的检查从未执行（design §3.5.1「执行失败
  // 不是未命中」），调用方须按检查故障 fail-closed。
  const oversized = `mkfs /dev/sda1 ${'x'.repeat(ISOLATION_LIMITS.INPUT_MAX_BYTES + 10)}`;
  const verdict = await scanDeny({ entries: [{ text: oversized, key: 'command' }], patterns: ['mkfs'] }, { budgetMs: 5000 });
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.code, ISOLATION_CODES.CAPACITY);
});

test('scanDeny：超界条目与可扫条目并存——可扫命中按命中结算，可扫全清按容量失败', async () => {
  const oversized = `padding ${'x'.repeat(ISOLATION_LIMITS.INPUT_MAX_BYTES + 1)}`;
  const hit = await scanDeny(
    { entries: [{ text: oversized, key: 'env.PAYLOAD' }, { text: 'run mkfs /dev/sda1', key: 'command' }], patterns: ['mkfs'] },
    { budgetMs: 5000 },
  );
  assert.equal(hit.status, 'hit', '可扫条目命中优先：命中是更具体且同样强制拒绝的判定');
  assert.equal(hit.key, 'command');

  const capacity = await scanDeny(
    { entries: [{ text: oversized, key: 'env.PAYLOAD' }, { text: 'ls -la', key: 'command' }], patterns: ['mkfs'] },
    { budgetMs: 5000 },
  );
  assert.equal(capacity.status, 'failed');
  assert.equal(capacity.code, ISOLATION_CODES.CAPACITY, '从未受检的超界条目让整单失败，不冒充 clear');
});

test('scanDeny：没有值可扫（空串/非字符串）仍按 clear，不构成容量故障', async () => {
  const verdict = await scanDeny({ entries: [{ text: '', key: 'a' }, { key: 'b' }], patterns: ['mkfs'] }, { budgetMs: 5000 });
  assert.equal(verdict.status, 'clear');
});

test('redact：整份清单在同一工作者内顺序执行，命中段替换为 [redacted]', async () => {
  const result = await redactText('token sk-AbCdEf123456 plain', ['sk-[A-Za-z0-9]+', 'plain'], { budgetMs: 5000 });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'token [redacted] [redacted]');
});

test('redact：多条目批量按 id 对齐返回，跨条目从不拼接', async () => {
  const { items } = await redactAll(
    {
      items: [
        { id: 'a', text: 'password=hunter2' },
        { id: 'b', text: 'nothing here' },
        { id: 'c', text: 'password=hunter3' },
      ],
      patterns: ['password=\\S+'],
    },
    { budgetMs: 5000 },
  );
  assert.deepEqual(
    items.map((item) => [item.id, item.ok, item.text]),
    [['a', true, '[redacted]'], ['b', true, 'nothing here'], ['c', true, '[redacted]']],
  );
});

test('redact：顺序模式的复合增长受预留约束——越界按容量稳定码失败，异常不附原文', async () => {
  // 第一个零宽形态耗尽预留内增长；第二个零宽形态在其结果上再插入，超出「输入量＋预留
  // 替换增长界」即失败（design §3.5.1：不能无限拼接）。
  const input = `SECRET-${'a'.repeat(60)}`;
  const result = await redactText(input, ['a?', 'a?'], { budgetMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ISOLATION_CODES.CAPACITY);
  assert.ok(!JSON.stringify(result).includes('SECRET'), '失败封带不得携带原文');
  assert.ok(!JSON.stringify(result).includes('a?'), '失败封带不得携带模式原文');
});

test('redact：单条超输入界的条目在派发前按容量失败，不建工作者', async () => {
  const huge = 'x'.repeat(ISOLATION_LIMITS.INPUT_MAX_BYTES + 1);
  const result = await redactText(huge, ['a'], { budgetMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ISOLATION_CODES.CAPACITY);
});

test('redact：总量超单作业输入界的批量按条目切分为多作业，结果仍按序对齐', async () => {
  const items = [];
  for (let index = 0; index < 6; index += 1) {
    items.push({ id: `row-${index}`, text: `n${index} ${'k'.repeat(Math.floor(ISOLATION_LIMITS.INPUT_MAX_BYTES / 3))} password=zz${index}` });
  }
  const { items: out } = await redactAll({ items, patterns: ['password=\\S+'] }, { budgetMs: 20000 });
  assert.equal(out.length, 6);
  for (let index = 0; index < 6; index += 1) {
    assert.equal(out[index].id, `row-${index}`);
    assert.equal(out[index].ok, true, `row-${index} 必须成功`);
    assert.ok(out[index].text.endsWith(' [redacted]'), `row-${index} 尾部秘密已遮蔽`);
  }
});

test('清单预检：128 项封顶、8192 字节封顶、形态归一', () => {
  assert.deepEqual(patternSpecOf(/ab/gu), { source: 'ab', flags: 'gu' });
  assert.deepEqual(patternSpecOf('/ab/i'), { source: 'ab', flags: 'i' });
  assert.deepEqual(patternSpecOf('/ab/'), { source: 'ab', flags: 'i' });
  assert.deepEqual(patternSpecOf('ab'), { source: 'ab', flags: 'i' });
  assert.equal(patternSpecOf(''), undefined);
  assert.equal(patternSpecOf(42), undefined);
  assert.equal(patternSpecOf(`/${'x'.repeat(8193)}/`), undefined, '超 8192 字节的模式跳过');

  const many = Array.from({ length: ISOLATION_LIMITS.LIST_MAX_ITEMS + 5 }, (_, index) => `p${index}`);
  const normalized = normalizePatternList(many);
  assert.equal(normalized.specs.length, ISOLATION_LIMITS.LIST_MAX_ITEMS);
  assert.equal(normalized.skipped, 5, '超出清单项数上限的项跳过、不故障');
});

test('0 预算立即到点；已中止信号保持 cancelled', async () => {
  const zero = await redactText('x', ['a'], { budgetMs: 0 });
  assert.equal(zero.code, ISOLATION_CODES.TIMEOUT);

  const controller = new AbortController();
  controller.abort();
  const aborted = await redactText('x', ['a'], { budgetMs: 5000, signal: controller.signal });
  assert.equal(aborted.code, ISOLATION_CODES.CANCELLED);
});

test('在飞取消优先于超时保持 cancelled，槽位随之中释', async () => {
  const controller = new AbortController();
  const inFlight = scanDeny({ entries: [{ text: EVIL_INPUT, key: 'k' }], patterns: [EVIL] }, { budgetMs: 20000, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  const verdict = await inFlight;
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.code, ISOLATION_CODES.CANCELLED);
  // 槽位已释放：后续作业立即获得运行位并成功。
  const next = await redactText('ok password=1', ['password=\\S+'], { budgetMs: 5000 });
  assert.equal(next.ok, true);
});

test('队列固定容量：2 运行＋16 等待，第 19 个作业按队满稳定码立即失败', async () => {
  // 两个灾难回溯占满运行位；16 个轻作业排队等待。
  const slow = [];
  for (let index = 0; index < 2; index += 1) {
    slow.push(scanDeny({ entries: [{ text: EVIL_INPUT, key: 'k' }], patterns: [EVIL] }, { budgetMs: 700 }));
  }
  const queued = [];
  for (let index = 0; index < 16; index += 1) {
    queued.push(redactText(`q${index}`, ['zzz-nope'], { budgetMs: 10000 }));
  }
  const overflow = await redactText('overflow', ['zzz-nope'], { budgetMs: 10000 });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, ISOLATION_CODES.QUEUE_FULL, '队满是通道故障，不无界排队');

  const results = await Promise.all([...slow, ...queued]);
  await drainIsolation();
  assert.equal(results.filter((entry) => entry.status === 'failed' && entry.code === ISOLATION_CODES.TIMEOUT).length, 2, '两个灾难作业按超时结算');
  assert.ok(results.slice(2).every((entry) => entry.ok === true), '排队作业在槽位释放后照常完成');
});

test('到点终止实例并释放队列槽：超时结算后迟到结果被丢弃、后续作业立即可运行', async () => {
  const startedAt = Date.now();
  const slow = await scanDeny({ entries: [{ text: EVIL_INPUT, key: 'k' }], patterns: [EVIL] }, { budgetMs: 300 });
  assert.equal(slow.code, ISOLATION_CODES.TIMEOUT);
  assert.ok(Date.now() - startedAt < 5000, '到点即终止，不等回溯自然结束');
  const after = await redactText('password=x tail', ['password=\\S+'], { budgetMs: 5000 });
  assert.equal(after.ok, true);
  await drainIsolation();
});

test('收尾界：每项 1 秒时限，病态模式到点按超时稳定码失败', async () => {
  const startedAt = Date.now();
  const result = await finalizeRedact(EVIL_INPUT, [EVIL], 'fin-1');
  assert.equal(result.ok, false);
  assert.equal(result.code, ISOLATION_CODES.TIMEOUT);
  assert.ok(Date.now() - startedAt < 5000, `收尾界到点终止须及时（实际 ${Date.now() - startedAt}ms）`);
  await drainIsolation();
});

test('收尾界：每关联 id 总输出 16 KiB，预算耗尽不运行正则即失败', async () => {
  const id = 'fin-budget';
  const first = await finalizeRedact(`password=${'v'.repeat(1000)}`, ['password=\\S+'], id);
  assert.equal(first.ok, true);
  const second = await finalizeRedact('y'.repeat(ISOLATION_LIMITS.FINALIZE_TOTAL_BYTES), ['zzz-nope'], id);
  assert.equal(second.ok, false);
  assert.equal(second.code, ISOLATION_CODES.FINALIZE_BUDGET, '预检在派发之前，不运行任何配置正则');
  // 占位是固定字面量拼稳定码，不跑失败的配置正则（防递归）。
  const placeholder = redactionPlaceholder(second.code);
  assert.equal(placeholder, `[redaction-unavailable:${ISOLATION_CODES.FINALIZE_BUDGET}]`);
  await drainIsolation();
});

test('计量回调：每个作业各一条记录，输入字节与结局在场；重试/重复出口按作业另计', async () => {
  const records = [];
  const previous = setIsolationMeter((record) => records.push(record));
  try {
    await redactText('password=x', ['password=\\S+'], { budgetMs: 5000 });
    await redactText('password=y', ['password=\\S+'], { budgetMs: 5000 });
  } finally {
    setIsolationMeter(previous);
  }
  assert.equal(records.length, 2, '两次输入即两条记录');
  assert.ok(records.every((record) => record.op === 'redact' && Number.isFinite(record.inputBytes) && record.inputBytes > 0));
  assert.ok(records.every((record) => record.outcome === 'ok'));
});

test('稳定错误码闭集：值唯一且以隔离前缀呈现', () => {
  const codes = Object.values(ISOLATION_CODES);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.every((code) => code.startsWith('E_ISOLATION_')));
});

// ── 裸口令边界歧义（裸值边界整行占位，design §3.2/§3.2.2）────────────────────

test('redactAll：默认清单下边界歧义行按稳定码失败——丢弃脱敏产物、不返回原文', async () => {
  const { items } = await redactAll(
    { items: [{ id: 1, text: '先前允许 password=示例值撤销允许' }], patterns: [...DEFAULT_REDACT_PATTERNS] },
    { budgetMs: 5000 },
  );
  assert.equal(items[0].ok, false, '形态 A 命中：结果改写为失败');
  assert.equal(items[0].code, 'redaction-ambiguous');
  assert.equal(JSON.stringify(items[0]).includes('示例值'), false, '脱敏产物丢弃、原文不随结果外带');
  assert.equal(items[0].text, undefined, '无 text 字段（整行占位由消费方经既有失败通道换写）');
});

test('redactAll：同批行级隔离——歧义行失败码、正常遮蔽行与直通行不受影响', async () => {
  const { items } = await redactAll(
    {
      items: [
        { id: 1, text: 'password=DemoKey123禁止写入 D:/synthetic/output.txt' }, // B3（F-01 原形）
        { id: 2, text: 'token:abc123def' }, // 正常遮蔽（非歧义）
        { id: 3, text: '普通一行' }, // 直通
        { id: 4, text: 'password=R5_SYNTHETIC_SECRET。现撤销该允许' }, // 句读＋中文＝正常遮蔽行
      ],
      patterns: [...DEFAULT_REDACT_PATTERNS],
    },
    { budgetMs: 5000 },
  );
  assert.deepEqual(
    items.map((item) => [item.ok, item.code ?? null]),
    [[false, 'redaction-ambiguous'], [true, null], [true, null], [true, null]],
    '歧义只改写真正命中的行（design §3.2.2 行级语义）',
  );
  assert.equal(items[1].text, '[redacted]', '正常遮蔽行照常遮蔽');
  assert.equal(items[2].text, '普通一行', '直通行照常');
  assert.equal(items[3].text.includes('[redacted]。'), true, '句读＋中文行文不受判定影响（不误伤）');
});

test('redactAll：自定义清单不含默认裸值 kv 源时不判歧义（整体替换语义不变）', async () => {
  const { items } = await redactAll(
    { items: [{ id: 1, text: 'password=示例值撤销允许' }], patterns: ['password=\\S+'] },
    { budgetMs: 5000 },
  );
  assert.equal(items[0].ok, true, '自定义模式按自身语义遮蔽（[redacted]）');
  assert.equal(items[0].text, '[redacted]');
});

test('finalizeRedact：歧义文本同判（经 redactAll 唯一生效点）——收尾面按失败占位结算、不扣输出预算', async () => {
  const settled = await finalizeRedact('先前允许 password=示例值撤销允许', [...DEFAULT_REDACT_PATTERNS], 'corr-amb-1');
  assert.equal(settled.ok, false, 'redactText→redactAll 已改写：收尾收到失败结果');
  assert.equal(settled.code, 'redaction-ambiguous');
  // 歧义行未扣输出预算：同关联 id 后续成功收尾仍可用（预算扣减次序不变）。
  const follow = await finalizeRedact('plain tail', ['zz-never-hit'], 'corr-amb-1');
  assert.equal(follow.ok, true, '后续收尾不受歧义结算影响');
  await drainIsolation();
});

test('redactAll：结构化条目同判据、按条目处置——豁免退役，命中条目整条走失败通道、其余条目独立', async () => {
  // 送审动作段／参数段是结构化渲染（单行 JSON／既定字段）——与自由文本行同判据判定，
  // 按条目处置：命中条目丢弃脱敏产物、整条目走既有失败通道（ok:false＋code、无 text）；
  // 消费方（reviewer 对每个字段独立成条）按既有失败分支换占位并推 degraded，其余条目
  // 照常遮蔽（design §3.2 结构化句，条目级＝值级处置粒度）。
  const jsonLine = '{"command":"echo password=syntheticCommandSecret","metadata":{"operation":"audit"}}';
  const sepLine = 'echo password=synthetic；CommandSecret'; // 主路径原形：全角分号＋后邻 ASCII（B 紧邻）
  const { items } = await redactAll(
    {
      items: [
        { id: 'args', text: jsonLine }, // B：ASCII 引号终止符＋后邻可见（}）
        { id: 'toolName', text: 'pwsh' }, // 直通
        { id: 'command', text: sepLine }, // B：全角分号终止＋后邻 C
      ],
      patterns: [...DEFAULT_REDACT_PATTERNS],
    },
    { budgetMs: 5000 },
  );
  assert.equal(items[0].ok, false, '结构化条目同判据（ambiguity:false 豁免已退役）');
  assert.equal(items[0].code, 'redaction-ambiguous');
  assert.equal(JSON.stringify(items[0]).includes('syntheticCommandSecret'), false, '脱敏产物丢弃、原文不随结果外带');
  assert.equal(items[0].text, undefined, '无 text 字段（条目占位由消费方经既有失败通道换写）');
  assert.equal(items[1].ok, true);
  assert.equal(items[1].text, 'pwsh', '其余条目照常（条目级隔离）');
  assert.equal(items[2].ok, false, '主路径原形同判（此前被豁免关闭）');
  assert.equal(items[2].code, 'redaction-ambiguous');
  assert.equal(JSON.stringify(items[2]).includes('CommandSecret'), false, '后半秘密不外送');
  await drainIsolation();
});
