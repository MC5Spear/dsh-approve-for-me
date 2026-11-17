/**
 * 公开诊断工具的读取与统计判据。
 *
 * 夹具用真实 Zstandard 帧构造（每批次一个独立可解码帧、拼接成容器，与持久化后端同形），
 * 覆盖：实际命中、重复消息（inbox 与正式持久化同 id）、无命中、版本化命名（session.vN）、
 * 损坏文件与错误退出、无纪元时的可见降级。探针核心以模块导入直测；
 * 命令行包装的退出码经 cli() 判定，不起子进程。
 *
 * 另覆盖四个探针判据的合成反例（不调真实模型／浏览器）：reviewer-live 的流末 finish/usage
 * 贯通与截断/失败残文不得 PASS；zh-bytes 按注入轮次绑定 turn/end（旧轮 end 不算本次完成）
 * 与结构化插件来源核验；approved-but-denied 只把最终决定 allowed-once 的计入「批准后仍被拒」；
 * browser-shot 的 clickText 仅可见精确匹配、无子串回退。
 *
 * probe-store-write 只测入口守卫（未设置／默认 home 拒绝、显式隔离副本放行、回链与锁文件
 * 迹象拒绝），不写真记录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import {
  currentSessionLog,
  listSessionLogs,
  messagesOfEvent,
  parseSessionEvents,
  sessionLogFiles,
} from '../tools/session-log.mjs';
import { analyzeSessionInjections, cli as zhInjectCli } from '../tools/probe-zh-inject.mjs';
import { cli as reviewCli, reviewCoverage } from '../tools/probe-review-coverage.mjs';
import { approvalCoverage, cli as approvalCli } from '../tools/probe-approval-coverage.mjs';
import { allowText } from '../lib/gate.js';
import { createReadonlyTools } from '../lib/readonly-tools.js';
import { createReviewer } from '../lib/reviewer.js';
import * as prompt from '../lib/prompt.js';
import { assessSessionText, cli as zhBytesCli } from '../tools/probe-zh-bytes.mjs';
import { analyzeApprovals, classifyApprovals } from '../tools/probe-approved-but-denied.mjs';
import { assessOutcome, blocksChunk, DeltaAssembler, probeMessages, ProbeBlockAssembler } from '../tools/probe-reviewer-live.mjs';
import { HELPERS } from '../tools/browser-shot.mjs';
import { checkIsolatedHome, cli as storeProbeCli } from '../tools/probe-store-write.mjs';

/** 把 JSONL 行按批次压成拼接帧容器写盘，返回文件路径。 */
function writeZstdLog(file, batches) {
  const chunks = batches.map((lines) => zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
  writeFileSync(file, Buffer.concat(chunks));
  return file;
}

/** 一条插件注入消息（v4 消息形状：id/role/content/source）。 */
function pluginMessage(id, text) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: text ?? `[approve-for-me] 已放行：hello（预览 12 字符）` }],
    source: { kind: 'plugin:approve-for-me' },
  };
}

/** 建一个含 sessions/<ws>/<session> 目录结构的临时 home。 */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsafm-probes-'));
  return home;
}

test('sessionLogFiles/currentSessionLog：版本化命名与当前代选择', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsafm-slog-'));
  try {
    writeZstdLog(join(dir, 'session.jsonl.zstd'), [['{"type":"a"}']]);
    writeZstdLog(join(dir, 'session.v4.jsonl.zstd'), [['{"type":"b"}']]);
    writeZstdLog(join(dir, 'session.v2.jsonl.zstd'), [['{"type":"c"}']]);
    writeFileSync(join(dir, 'session-notes.txt'), 'x');
    writeFileSync(join(dir, 'session.jsonl'), '{"type":"raw"}');

    const files = sessionLogFiles(dir);
    assert.deepEqual(
      files.map((entry) => entry.generation),
      [0, 2, 4],
      '按代升序，未版本化算第 0 代；原始 jsonl 与杂项文件不认',
    );
    assert.equal(currentSessionLog(dir).generation, 4, '当前代＝最高 vN');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listSessionLogs：v4 命名的会话日志照常枚举', () => {
  const home = makeHome();
  try {
    const dir = join(home, 'sessions', 'ws-a', 'session-abc');
    mkdirSync(dir, { recursive: true });
    writeZstdLog(join(dir, 'session.v4.jsonl.zstd'), [['{"type":"a"}']]);
    const logs = listSessionLogs(join(home, 'sessions'));
    assert.equal(logs.length, 1, 'v4 命名的会话日志要被枚举到');
    assert.deepEqual([logs[0].workspace, logs[0].session, logs[0].generation], ['ws-a', 'session-abc', 4]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseSessionEvents：平铺行、事件信封与数组行都归一，损坏行计入行数不产事件', () => {
  const text = [
    JSON.stringify({ seq: 1, time: 10, type: 'session/header', data: { id: 's' } }),
    JSON.stringify({ seq: 2, time: 20, type: 'user/message', data: pluginMessage('m1') }),
    JSON.stringify({ event: { seq: 3, time: 30, type: 'approval/asked', data: { id: 'ap1' } } }),
    JSON.stringify([
      { seq: 4, time: 40, type: 'approval/decided', data: { id: 'ap1' } },
      { seq: 5, type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant' } } },
    ]),
    '{broken json',
    '',
  ].join('\n');
  const { lines, events } = parseSessionEvents(text);
  assert.equal(lines, 5, '非空行数＝5（含损坏行）');
  assert.deepEqual(
    events.map((event) => event.type),
    ['session/header', 'user/message', 'approval/asked', 'approval/decided', 'assistant/message'],
    '三种物理形态归一为事件，损坏行跳过',
  );
  assert.equal(events[2].time, 30, '信封行取 event 内字段');
  assert.equal(events[3].data.id, 'ap1', '数组行逐项归一');
});

test('messagesOfEvent：声明式消息遍历口径', () => {
  const message = pluginMessage('m1');
  assert.deepEqual(messagesOfEvent({ type: 'user/message', data: message }), [message], 'user/message 的 data 即消息');
  const assistant = { id: 'a1', role: 'assistant', content: [] };
  assert.deepEqual(messagesOfEvent({ type: 'assistant/message', data: { message: assistant } }), [assistant]);
  assert.deepEqual(messagesOfEvent({ type: 'agent/inbox/spliced', data: { inserted: [message] } }), [message]);
  assert.deepEqual(messagesOfEvent({ type: 'session/title-llm-request', data: { messages: [assistant] } }), [assistant]);
  assert.deepEqual(messagesOfEvent({ type: 'tool/call', data: {} }), [], '非消息事件为空');
});

test('analyzeSessionInjections：命中、inbox/持久化重复去重与读数口径', () => {
  const home = makeHome();
  try {
    const dir = join(home, 'sessions', 'ws', 'session-hit');
    mkdirSync(dir, { recursive: true });
    const m1 = pluginMessage('m1');
    const m2 = pluginMessage('m2', '[approve-for-me] 已拒绝：rm -rf /（命中强制拒绝）');
    writeZstdLog(join(dir, 'session.jsonl.zstd'), [
      [
        JSON.stringify({ type: 'session/header', data: {} }),
        JSON.stringify({ seq: 2, time: 20, type: 'agent/inbox/spliced', data: { inserted: [m1] } }),
      ],
      [
        JSON.stringify({ seq: 3, time: 30, type: 'user/message', data: m1 }),
        JSON.stringify({ seq: 4, time: 40, type: 'user/message', data: m2 }),
        JSON.stringify({ seq: 5, time: 50, type: 'user/message', data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } } }),
      ],
    ]);
    const { files, injected } = analyzeSessionInjections(dir);
    assert.equal(files[0].lines, 5, '行数＝JSONL 行数，不是字符数');
    assert.equal(files[0].events, 5, '事件计数＝解析所得事件条数（数组长度），不是事件数组对象');
    assert.equal(files[0].pluginMessages, 3, '插件源消息事件数＝3（m1 两次＋m2 一次）');
    assert.equal(injected.length, 2, '同 id 的 inbox 与持久化重复去重后＝2 条');
    const viaM1 = injected.find((entry) => entry.id === 'm1');
    assert.deepEqual(viaM1.via.sort(), ['agent/inbox/spliced', 'user/message'], 'via 记录两种出现位置');
    assert.equal(viaM1.zh, true, 'zh 判定＝前缀＋汉字');
    assert.equal(injected.every((entry) => entry.kind === 'plugin:approve-for-me'), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('analyzeSessionInjections：无命中会话与损坏文件的可见降级', () => {
  const home = makeHome();
  try {
    const empty = join(home, 'sessions', 'ws', 'session-none');
    mkdirSync(empty, { recursive: true });
    writeZstdLog(join(empty, 'session.jsonl.zstd'), [[
      JSON.stringify({ seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } } }),
    ]]);
    const none = analyzeSessionInjections(empty);
    assert.equal(none.injected.length, 0, '无命中：injected=0 不是事件计数');
    assert.equal(none.files[0].events, 1, '单事件对象计数为 1（类型反例：不落数组对象）');

    const broken = join(home, 'sessions', 'ws', 'session-bad');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'session.jsonl.zstd'), Buffer.from('definitely not zstd'));
    const bad = analyzeSessionInjections(broken);
    assert.match(bad.files[0].error, /corrupt Zstandard session log/u, '损坏文件留下可见错误');
    assert.equal(bad.injected.length, 0);

    const usage = zhInjectCli([]);
    assert.equal(usage.code, 2, '用法错误退出码 2');
    const missing = zhInjectCli([join(home, 'sessions'), 'session-nope']);
    assert.equal(missing.code, 1, '会话缺失退出码 1');
    const errored = zhInjectCli([join(home, 'sessions', 'ws'), 'session-bad']);
    assert.equal(errored.code, 1, '读失败退出码 1');
    assert.ok(errored.out.some((line) => line.includes('ERROR')), '错误行可见');
    const fine = zhInjectCli([join(home, 'sessions', 'ws'), 'session-none']);
    assert.equal(fine.code, 0, '无命中但可读：退出码 0');
    assert.ok(fine.out.some((line) => line.includes('injected=0')), '无命中读数可见');
    assert.ok(fine.out.some((line) => /events=1\b/u.test(line)), '读数行打印真实事件计数（单事件＝1）');
    assert.ok(fine.out.every((line) => !line.includes('[object Object]')), '输出不得把事件数组插值成 [object Object]');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reviewCoverage：审批事件对审查记录核对与 DSH_HOME 贯穿', async () => {
  const home = makeHome();
  try {
    const dir = join(home, 'sessions', 'ws', 'session-cov');
    mkdirSync(dir, { recursive: true });
    writeZstdLog(join(dir, 'session.jsonl.zstd'), [[
      JSON.stringify({ seq: 1, time: 1000, type: 'approval/asked', data: { id: 'a1', toolName: 'bash' } }),
      JSON.stringify({ event: { seq: 2, time: 2000, type: 'approval/asked', data: { id: 'a2', toolName: 'bash' } } }),
      JSON.stringify({ seq: 3, time: 3000, type: 'approval/decided', data: { id: 'a1' } }),
    ]]);
    mkdirSync(join(home, 'approve-for-me', 'reviews'), { recursive: true });
    writeFileSync(join(home, 'approve-for-me', 'reviews', 'cov.jsonl'), '{"v":1}\n');

    const rows = await reviewCoverage(home);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].asked, 2, '信封包裹的审批事件也计入');
    assert.equal(rows[0].decided, 1);
    assert.equal(rows[0].records, 1);
    assert.equal(rows[0].mismatch, true, '记录少于 asked 报缺口');

    const cli = await reviewCli([], { DSH_HOME: home });
    assert.equal(cli.out[0], `home=${home}`, '输出首行声明实际目标 home');
    assert.ok(cli.out.some((line) => line.includes('MISSING 1')), '缺口行可见');
    assert.equal(cli.code, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('approvalCoverage：纪元显式参数化与缺口判定', async () => {
  const home = makeHome();
  try {
    const dir = join(home, 'sessions', 'ws', 'session-epoch');
    mkdirSync(dir, { recursive: true });
    writeZstdLog(join(dir, 'session.v4.jsonl.zstd'), [[
      JSON.stringify({ seq: 1, time: 1000, type: 'approval/asked', data: { id: 'a1', toolName: 'bash' } }),
      JSON.stringify({ seq: 2, time: 9000, type: 'approval/asked', data: { id: 'a2', toolName: 'bash' } }),
    ]]);
    mkdirSync(join(home, 'approve-for-me', 'reviews'), { recursive: true });

    const base = await approvalCoverage({ home });
    assert.equal(base.rows.length, 1, 'v4 命名会话被扫到');
    assert.equal(base.rows[0].asked, 2);
    assert.equal(base.missing, 1, '无记录且无纪元：报缺口');

    const withEpoch = await approvalCoverage({ home, epochMs: 5000 });
    assert.equal(withEpoch.rows[0].preEpoch, false, '9000 的审批晚于纪元，不豁免');
    assert.equal(withEpoch.missing, 1);

    const allPre = await approvalCoverage({ home, epochMs: 10000 });
    assert.equal(allPre.rows[0].preEpoch, true, '全部审批早于纪元：预期为空');
    assert.equal(allPre.missing, 0);

    const badEpoch = await approvalCli(['--trace-epoch', 'not-a-date'], { DSH_HOME: home });
    assert.equal(badEpoch.code, 2, '不可解析纪元退出码 2');
    const goodEpoch = await approvalCli(['--trace-epoch', '1970-01-01T00:00:05Z'], { DSH_HOME: home });
    assert.equal(goodEpoch.code, 0);
    // 全称断言：给出纪元后所有行都不落无纪元降级；下行 noEpoch 的 some 证明该标记真实可出现，
    // 两方向都有真实输出支撑，全称断言不是空转。
    assert.ok(goodEpoch.out.every((line) => !line.includes('MISSING(no epoch)')), '给出纪元后所有行都不落无纪元降级');
    assert.ok(goodEpoch.out.some((line) => line.includes('MISSING')), '晚于纪元的缺口仍可见');
    const noEpoch = await approvalCli([], { DSH_HOME: home });
    assert.ok(noEpoch.out.some((line) => line.includes('MISSING(no epoch)')), '未给纪元时可见降级标注');
    assert.equal(noEpoch.out[0], `home=${home}`, '输出首行声明实际目标 home');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reviewer-live：流末 finish/usage 贯通到消费侧，截断与失败残文不得 PASS', async () => {
  // 贯通反例（原缺陷：消费侧另建空组装器，finish 恒 stop、usage 恒 undefined）：
  // 生产侧收到 length 截断＋usage，消费侧必须读到同样的值。
  const producer = new DeltaAssembler();
  producer.push({ index: 0, text: '{"outcome":"allow"}' });
  producer.push({ finishReason: 'length' });
  producer.push({ usage: { completion_tokens: 42, completion_tokens_details: { reasoning_tokens: 7 } } });
  const consumer = new ProbeBlockAssembler();
  consumer.push(blocksChunk(producer));
  assert.equal(consumer.finish.kind, 'max-tokens', '真实截断原因贯通（不再恒 stop）');
  assert.equal(consumer.usage.outputTokens, 42, '用量贯通（不再恒 undefined）');
  assert.equal(consumer.usage.reasoningTokens, 7);
  assert.equal(consumer.blocks()[0].text, '{"outcome":"allow"}');

  /** 用合成流（不调真实模型）走一遍探针同形的审查管线，取判定＋审计行＋探针门槛结果。 */
  const runOnce = async (assembler) => {
    const auditLines = [];
    const dir = mkdtempSync(join(tmpdir(), 'dsafm-rl-'));
    try {
      const tools = createReadonlyTools({ rootDir: dir, timeoutMs: 1000, audit: (fields) => auditLines.push(fields) });
      const reviewer = createReviewer({
        llm: { stream: () => (async function* generate() { yield blocksChunk(assembler); })() },
        blocks: { BlockAssembler: ProbeBlockAssembler },
        messages: probeMessages,
        tools,
        prompt,
        audit: (fields) => auditLines.push(fields),
      });
      const verdict = await reviewer.review(
        { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: probe' },
        { command: 'node tools/probe-reviewer-live.mjs', cwd: dir, arguments: { command: 'node tools/probe-reviewer-live.mjs' } },
        { fields: { mode: 'danger-full-access' }, evidence: 'user: 请运行这个探针脚本检查插件行为' },
        {
          reviewer: { maxTokens: 0, maxToolSteps: 2 },
          audit: { includePrompt: false, includeRaw: false },
          resolution: { provider: 'deepseek-official', model: 'deepseek-flash', layer: 'user', effort: 'max' },
        },
        { id: 'probe-test', signal: AbortSignal.timeout(30000) },
      );
      const reviewLine = auditLines.find((entry) => entry.phase === 'review');
      return { verdict, reviewLine, assessment: assessOutcome(verdict, reviewLine) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 反例一：length 截断但残文恰为合法 JSON——不得 PASS。
  const truncated = await runOnce(producer);
  assert.equal(truncated.verdict.decision, 'error', '截断收尾 fail-closed，不采信残文');
  assert.equal(truncated.reviewLine.finish, 'max-tokens', '审计行记录真实截断原因');
  assert.equal(truncated.reviewLine.reasoningTokens, 7, '用量随判定进审计行');
  assert.equal(truncated.assessment.code, 1, '截断但合法 JSON 残文不得 PASS');

  // 反例二：供应商失败码收尾的残文——不得 PASS（可重试类整建重试后仍失败）。
  const failed = new DeltaAssembler();
  failed.push({ index: 0, text: '{"outcome":"deny"}' });
  failed.push({ finishReason: 'content_filter' });
  const failedRun = await runOnce(failed);
  assert.equal(failedRun.verdict.decision, 'error', '失败流的残留正文不是有效结论');
  assert.equal(failedRun.reviewLine.finish, 'error:CONTENT_FILTER', '失败码进审计行');
  assert.equal(failedRun.assessment.code, 1, '失败残文不得 PASS');

  // 对照：正常 stop 收尾的可解析结论照常 PASS（严格门槛不自造失败）。
  const clean = new DeltaAssembler();
  clean.push({ index: 0, text: '{"outcome":"deny","risk_level":"low","rationale":"safe command"}' });
  clean.push({ finishReason: 'stop' });
  const cleanRun = await runOnce(clean);
  assert.equal(cleanRun.verdict.decision, 'deny');
  assert.equal(cleanRun.reviewLine.finish, 'stop');
  assert.equal(cleanRun.assessment.code, 0, '正常收尾的可解析结论 PASS');
});

test('zh-bytes：旧轮 end＋新轮注入后无 end 必须 FAIL；插件来源按结构核验', async () => {
  const injectedMessage = {
    id: 'probe-notice',
    role: 'user',
    content: [{ type: 'text', text: allowText({ tool: 'pwsh', command: 'Get-Date', reason: 'Synthetic probe control' }, 'zh') }],
    source: { kind: 'plugin:approve-for-me' },
  };
  const rowsOf = (rows) => rows.map(JSON.stringify).join('\n');

  // 反例：轮 1 已结束、注入落在轮 2 且轮 2 无 end——历史任意 end 不得充当本次完成。
  const openTurn = rowsOf([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1 } },
    { seq: 2, type: 'turn/start', data: { turn: 2 } },
    { seq: 3, type: 'agent/inbox/spliced', data: { turn: 2, inserted: [injectedMessage] } },
  ]);
  const open = assessSessionText(openTurn, 0);
  assert.equal(open.code, 1, '旧轮 end＋新轮注入后无 end 必须 FAIL');
  assert.ok(open.report.some((line) => line.includes('无同轮 turn/end')), '失败原因指向注入轮未收尾');
  assert.ok(open.report.some((line) => line.includes('turnEnd=no')), '报告行可见轮次绑定读数');

  // 对照：注入所在轮在同轮 end 之前，判据全过（含字节数）。
  const closedTurn = rowsOf([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'agent/inbox/spliced', data: { turn: 1, inserted: [injectedMessage] } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]);
  const bytes = Buffer.byteLength(injectedMessage.content[0].text, 'utf8');
  const closed = assessSessionText(closedTurn, bytes);
  assert.equal(closed.code, 0, '同轮收尾＋逐字节相等＝PASS');
  assert.ok(closed.report.some((line) => line.includes('RESULT: PASS')));
  assert.ok(closed.report.some((line) => line.includes('turnEnd=yes')), '报告行可见收尾读数');

  // 反例：正文里出现插件名与放行字样、但 source 不是插件——结构核验不算注入
  //（原实现按 JSON 全文 includes 会误认）。
  const decoy = rowsOf([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '正文提到 plugin:approve-for-me 与 已自动放行，但来源是用户' }], source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]);
  const decoyRun = assessSessionText(decoy, 0);
  assert.equal(decoyRun.code, 1, '无真实注入行＝FAIL');
  assert.ok(decoyRun.report.some((line) => line.includes('plugin-source messages with zh allow text: 0')), '子串出现不计为插件注入');

  // cli 包装：zstd 文件进、退出码与报告档出。
  const home = makeHome();
  try {
    const dir = join(home, 'sessions', 'ws', 'session-zhb');
    mkdirSync(dir, { recursive: true });
    const file = writeZstdLog(join(dir, 'session.v4.jsonl.zstd'), [openTurn.split('\n')]);
    const reportFile = join(dir, 'zh-bytes-dump.txt');
    const result = await zhBytesCli([file, '0', reportFile]);
    assert.equal(result.code, 1, 'cli 对开放轮反例退出 1');
    assert.ok(result.report.some((line) => line.includes('RESULT: FAIL')));
    const passFile = writeZstdLog(join(dir, 'session.v5.jsonl.zstd'), [closedTurn.split('\n')]);
    const pass = await zhBytesCli([passFile, String(bytes), join(dir, 'ok.txt')]);
    assert.equal(pass.code, 0, 'cli 对同轮收尾＋字节数相等退出 0');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('approved-but-denied：仅最终决定 allowed-once 且结果在决定之后的计入批准后仍被拒', () => {
  const rows = [
    { type: 'approval/asked', time: 1000, data: { id: 'apA', callId: 'cA', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 1010, data: { id: 'apA', callId: 'cA', outcome: 'allowed-once' } },
    { type: 'tool/result', time: 1020, data: { callId: 'cA', message: { content: [{ toolCallId: 'cA', isError: true, content: [{ type: 'text', text: 'Access is denied by sandbox' }] }] } } },
    { type: 'approval/asked', time: 1030, data: { id: 'apB', callId: 'cB', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 1040, data: { id: 'apB', callId: 'cB', outcome: 'rejected' } },
    { type: 'tool/result', time: 1050, data: { callId: 'cB', message: { content: [{ toolCallId: 'cB', content: [{ type: 'text', text: 'denied under policy' }] }] } } },
    { type: 'approval/asked', time: 1060, data: { id: 'apC', callId: 'cC', toolName: 'pwsh' } },
    { type: 'tool/result', time: 1070, data: { callId: 'cC', message: { content: [{ toolCallId: 'cC', content: [{ type: 'text', text: 'EPERM: read failed' }] }] } } },
  ].map(JSON.stringify).join('\n');

  const entries = analyzeApprovals(rows);
  assert.equal(entries.length, 3, '三个审批实例各一条（callId＋approvalId 组合键关联）');
  const summary = classifyApprovals(entries);
  assert.equal(summary.asked, 3);
  assert.equal(summary.approved, 1, '只有 apB 的 rejected 与 apC 的无决定不是批准');
  assert.deepEqual(summary.approvedDenied.map((entry) => [...entry.keys].sort()), [['apA', 'cA']], '批准后仍被拒只含 allowed-once 且结果在决定后的 apA');
  assert.equal(summary.askedDenied.length, 2, 'rejected 与无决定记录归入申请过且被拒');
  assert.deepEqual(summary.askedDenied.map((entry) => entry.decided), ['rejected', ''], '分类行如实带最终决定');
  assert.equal(summary.unlinked.length, 0, '时间戳齐全时无不必要降级');
});

test('approved-but-denied 反例：同 callId 再投递独立审批不合并，结果按时间归所属实例', () => {
  // 公开设计允许同 callId 再投递独立审批：a1 获批后的拒绝结果不得因 a2 的投递被覆盖或漏报。
  const rows = [
    { type: 'approval/asked', time: 100, data: { id: 'a1', callId: 'c', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 110, data: { id: 'a1', callId: 'c', outcome: 'allowed-once' } },
    { type: 'tool/result', time: 120, data: { callId: 'c', message: { content: [{ toolCallId: 'c', content: [{ type: 'text', text: 'Access is denied' }] }] } } },
    { type: 'approval/asked', time: 130, data: { id: 'a2', callId: 'c', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 140, data: { id: 'a2', callId: 'c', outcome: 'rejected' } },
  ].map(JSON.stringify).join('\n');
  const entries = analyzeApprovals(rows);
  assert.equal(entries.length, 2, '同 callId 的两个审批各成实例（原实现按别名合并只剩一条）');
  const summary = classifyApprovals(entries);
  assert.equal(summary.asked, 2, 'asked 按审批实例计数为 2');
  assert.equal(summary.approved, 1);
  assert.equal(summary.approvedDenied.length, 1, 'a1 批准后的拒绝结果不因 a2 的存在漏报');
  assert.deepEqual(summary.approvedDenied[0].keys.sort(), ['a1', 'c']);
  const a2 = entries.find((entry) => entry.approvalId === 'a2');
  assert.equal(a2.resultLink, 'before', '早于 a2 决定的结果不作 a2 的决定后证据');
});

test('approved-but-denied 反例：逐结果归属——更晚实例的结果不把早期审批整体作废', () => {
  // 早期审批 a1 获批后有自己的拒绝结果（t=120）；更晚的 a2 也获批并有更晚的结果（t=150）。
  // 逐结果判定归属：120 归 a1（a2 基准 140 晚于它，认领不了），150 归 a2——a1 的拒绝
  // 结果不得因 a2 的存在被整体作废而漏报「批准后仍被拒」。
  const rows = [
    { type: 'approval/asked', time: 100, data: { id: 'a1', callId: 'c', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 110, data: { id: 'a1', callId: 'c', outcome: 'allowed-once' } },
    { type: 'tool/result', time: 120, data: { callId: 'c', message: { content: [{ toolCallId: 'c', isError: true, content: [{ type: 'text', text: 'Access is denied' }] }] } } },
    { type: 'approval/asked', time: 130, data: { id: 'a2', callId: 'c', toolName: 'pwsh' } },
    { type: 'approval/decided', time: 140, data: { id: 'a2', callId: 'c', outcome: 'allowed-once' } },
    { type: 'tool/result', time: 150, data: { callId: 'c', message: { content: [{ toolCallId: 'c', content: [{ type: 'text', text: 'ok: 3 files listed' }] }] } } },
  ].map(JSON.stringify).join('\n');
  const entries = analyzeApprovals(rows);
  assert.equal(entries.length, 2);
  const early = entries.find((entry) => entry.approvalId === 'a1');
  const later = entries.find((entry) => entry.approvalId === 'a2');
  assert.equal(early.resultLink, 'after', 'a1 的拒绝结果归 a1（不被更晚实例整体作废）');
  assert.equal(early.resultAt, 120, 'a1 归到自己的基准之后最早的拒绝结果');
  assert.equal(later.resultLink, 'after', '更晚结果归 a2');
  assert.equal(later.resultAt, 150, 'a2 归到自己的基准之后的结果');
  const summary = classifyApprovals(entries);
  assert.equal(summary.approved, 2);
  assert.equal(summary.approvedDenied.length, 1, 'a1 批准后仍被拒如实报出');
  assert.deepEqual(summary.approvedDenied[0].keys.sort(), ['a1', 'c']);
});

test('approved-but-denied 反例：结果早于决定不算批准后；时序不明标不可关联', () => {  // 反例一：结果时间早于 allowed-once 决定——不是决定后结果，不误计「批准后仍被拒」。
  const early = [
    { type: 'approval/asked', time: 200, data: { id: 'e1', callId: 'ce', toolName: 'pwsh' } },
    { type: 'tool/result', time: 210, data: { callId: 'ce', message: { content: [{ toolCallId: 'ce', content: [{ type: 'text', text: 'is denied' }] }] } } },
    { type: 'approval/decided', time: 220, data: { id: 'e1', callId: 'ce', outcome: 'allowed-once' } },
  ].map(JSON.stringify).join('\n');
  const earlyEntries = analyzeApprovals(early);
  assert.equal(earlyEntries[0].resultLink, 'before', '结果先于决定：按 before 标注');
  const earlySummary = classifyApprovals(earlyEntries);
  assert.equal(earlySummary.approvedDenied.length, 0, '结果早于 allowed-once 决定不计入批准后仍被拒');

  // 反例二：事件缺时间戳、顺序不可证明——不猜，明确标注不可关联。
  const noTime = [
    { type: 'approval/asked', data: { id: 'n1', callId: 'cn', toolName: 'pwsh' } },
    { type: 'approval/decided', data: { id: 'n1', callId: 'cn', outcome: 'allowed-once' } },
    { type: 'tool/result', data: { callId: 'cn', message: { content: [{ toolCallId: 'cn', content: [{ type: 'text', text: 'is denied' }] }] } } },
  ].map(JSON.stringify).join('\n');
  const noTimeEntries = analyzeApprovals(noTime);
  assert.equal(noTimeEntries[0].resultLink, 'unlinked', '无时间戳可比对：标不可关联');
  const noTimeSummary = classifyApprovals(noTimeEntries);
  assert.equal(noTimeSummary.approvedDenied.length, 0, '时序不明不计入批准后仍被拒');
  assert.equal(noTimeSummary.unlinked.length, 1, '不可关联条目单独计数可见');
});

test('probe-store-write 入口守卫（探针入口守卫）：默认 home 与未设置拒绝；显式隔离副本放行；回链与锁迹象拒绝（不写真记录）', () => {
  // 未设置 DSH_HOME（含空串／纯空白）：拒绝，不再回退默认 home 后警告继续。
  const unset = checkIsolatedHome({});
  assert.equal(unset.ok, false);
  assert.ok(unset.problems.some((line) => line.includes('未设置 DSH_HOME')), '拒绝原因明确');
  assert.equal(checkIsolatedHome({ DSH_HOME: '' }).ok, false);
  assert.equal(checkIsolatedHome({ DSH_HOME: '   ' }).ok, false);
  // 默认 home 与其子树：拒绝。
  const def = join(homedir(), '.dsh');
  const rejected = checkIsolatedHome({ DSH_HOME: def });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.problems.some((line) => line.includes('默认 home')), '默认 home 迹象如实报告');
  assert.equal(checkIsolatedHome({ DSH_HOME: join(def, 'profiles', 'web') }).ok, false, '默认 home 子树同样拒绝');

  // 显式隔离副本（临时目录模拟完整布局）：放行——只过守卫，不写任何记录。
  const home = mkdtempSync(join(tmpdir(), 'dsafm-storeprobe-'));
  try {
    mkdirSync(join(home, 'approve-for-me', 'reviews'), { recursive: true });
    const libDir = join(home, 'profiles', 'web', 'node_modules', 'dsh-approve-for-me', 'lib');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, 'trace-store.js'), '');
    const pass = checkIsolatedHome({ DSH_HOME: home });
    assert.equal(pass.ok, true, JSON.stringify(pass.problems));
    assert.equal(pass.home, resolve(home));

    // 其他写者迹象（锁文件）：拒绝。
    writeFileSync(join(home, 'trace-store.lock'), '');
    const locked = checkIsolatedHome({ DSH_HOME: home });
    assert.equal(locked.ok, false);
    assert.ok(locked.problems.some((line) => line.includes('锁文件')), '锁文件迹象如实报告');
    rmSync(join(home, 'trace-store.lock'), { force: true });

    // 回链迹象（reviews 目录本体是 junction／symlink）：拒绝。
    const realReviews = join(home, 'approve-for-me', 'reviews');
    const linkTarget = join(home, 'reviews-elsewhere');
    mkdirSync(linkTarget);
    rmSync(realReviews, { recursive: true });
    symlinkSync(linkTarget, realReviews, 'junction');
    const viaLink = checkIsolatedHome({ DSH_HOME: home });
    assert.equal(viaLink.ok, false, '写路径经过链接时不得放行');
    assert.ok(viaLink.problems.some((line) => line.includes('reviews 目录是符号链接')), '回链迹象如实报告');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('probe-store-write 入口守卫（在用实例保护）：近期写入迹象拒绝在用实例；过期 mtime 不误伤；缺确认标志不运行、有标志走探测', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsafm-storeprobe2-'));
  try {
    mkdirSync(join(home, 'approve-for-me', 'reviews'), { recursive: true });
    const libDir = join(home, 'profiles', 'web', 'node_modules', 'dsh-approve-for-me', 'lib');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, 'trace-store.js'), '');

    // reviews 内近期修改的文件：在用实例迹象，拒绝（刚复制的隔离副本等待窗口期后重试）。
    const recent = join(home, 'approve-for-me', 'reviews', 'session-recent.jsonl');
    writeFileSync(recent, '{"v":4}\n');
    const busy = checkIsolatedHome({ DSH_HOME: home });
    assert.equal(busy.ok, false, 'reviews 内近期写入＝疑似在用实例');
    assert.ok(busy.problems.some((line) => line.includes('疑似在用实例')), '在用迹象如实报告');

    // mtime 老于窗口的文件：不再构成迹象（复制后等待窗口期的正例）。
    const stale = Date.now() / 1000 - 15 * 60;
    utimesSync(recent, stale, stale);
    assert.equal(checkIsolatedHome({ DSH_HOME: home }).ok, true, '过期 mtime 不再触发在用迹象');

    // home 一层近期修改的文件：同样构成在用迹象。
    const homeFile = join(home, 'cordis.yml');
    writeFileSync(homeFile, '');
    const busyHome = checkIsolatedHome({ DSH_HOME: home });
    assert.equal(busyHome.ok, false, 'home 层近期写入＝疑似在用实例');
    assert.ok(busyHome.problems.some((line) => line.includes('疑似在用实例')), 'home 层迹象如实报告');
    utimesSync(homeFile, stale, stale);
    rmSync(recent, { force: true });

    // 守卫通过但缺确认标志：不写入、退出码 1、输出完整风险清单（目标／文件名／不可逆范围／残留）。
    const denied = await storeProbeCli({ DSH_HOME: home }, []);
    assert.equal(denied.code, 1);
    assert.ok(denied.out.some((line) => line.includes('--confirm-isolated')), '缺省输出确认标志指引');
    assert.ok(denied.out.some((line) => line.includes('probe-store-write.jsonl')), '输出将写入的文件名');
    assert.ok(denied.out.some((line) => line.includes('不可恢复')), '输出不可逆范围');
    assert.ok(denied.out.some((line) => line.includes('失败残留')), '输出失败残留形态');
    assert.equal(
      existsSync(join(home, 'approve-for-me', 'reviews', 'probe-store-write.jsonl')),
      false,
      '缺确认标志不写入',
    );

    // 有确认标志（环境变量形态）：进入探测。部署模块为空文件使探测异常——验证异常路径
    // 尽力清理、淘汰风险无条件输出与退出码 1；整个过程中不产生真记录残留。
    const ran = await storeProbeCli({ DSH_HOME: home, PROBE_CONFIRM_ISOLATED: '1' }, []);
    assert.equal(ran.code, 1, '空部署模块探测失败按 1 退出');
    assert.ok(ran.out.some((line) => line.includes('探针异常退出')), '异常如实报告');
    assert.ok(
      ran.out.some((line) => line.includes('尽力清理') || line.includes('清理失败')),
      '异常路径尽力清理并如实报告',
    );
    assert.ok(ran.out.some((line) => line.includes('写入边界')), '淘汰／轮转风险无条件输出（不挂在同名文件分支内）');
    assert.ok(ran.out.some((line) => line.includes('name diff')), '异常路径同样输出前后名称差异');
    assert.equal(
      existsSync(join(home, 'approve-for-me', 'reviews', 'probe-store-write.jsonl')),
      false,
      '无残留探针文件',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('browser-shot clickText：仅可见精确匹配，无子串回退', () => {
  // HELPERS 是注入页面的源码串；间接 eval 后在假 DOM 上直测行为。
  assert.equal((0, eval)(HELPERS), 'ok');
  const makeNode = ({ text, visible = true, tag = 'DIV', cls = '', children = [], role, parent }) => {
    const node = {
      textContent: text, tagName: tag, className: cls, children, role, parentNode: parent ?? null,
      clicked: false,
      checkVisibility: () => visible,
      click() { node.clicked = true; },
      closest(selector) {
        let at = node;
        while (at !== null) {
          const hit = selector.split(',').some((part) => {
            const s = part.trim();
            if (s.startsWith('[role=')) return at.role === s.slice(6, -1);
            if (s.startsWith('.')) return String(at.className).split(/\s+/u).includes(s.slice(1));
            return at.tagName === s.toUpperCase();
          });
          if (hit) return at;
          at = at.parentNode;
        }
        return null;
      },
    };
    for (const child of children) child.parentNode = node;
    return node;
  };
  try {
    // 1) 可见叶子精确匹配：选中并点到最近的 button 祖先，结果记录匹配方式与选中对象。
    const button = makeNode({ text: '插件 插件', tag: 'BUTTON', cls: 'btn', children: [makeNode({ text: '插件' })] });
    button.children[0].parentNode = button;
    globalThis.document = { querySelectorAll: () => [button, button.children[0]] };
    const hit = globalThis.__dsafm.clickText('插件');
    assert.equal(hit.ok, true, '可见精确匹配命中');
    assert.equal(hit.match, 'exact-visible', '结果记录匹配方式');
    assert.equal(hit.tag, 'BUTTON', '结果记录实际选中的可点击对象');
    assert.equal(button.clicked, true, '点击落在 button 祖先上');
    assert.equal(hit.visible, 1, '只统计可见匹配');

    // 2) 只有隐藏的同文元素：不选（严格可见语义），计数说明「有但不可见」。
    const hidden = makeNode({ text: '设置', visible: false });
    globalThis.document = { querySelectorAll: () => [hidden] };
    const miss = globalThis.__dsafm.clickText('设置');
    assert.equal(miss.ok, false, '隐藏元素不被选中');
    assert.equal(miss.reason, 'not found');
    assert.equal(miss.exact, 1, '精确文本存在');
    assert.equal(miss.visible, 0, '但不可见');

    // 3) 只有「仅包含」该文本的元素：不做子串回退，如实 not found。
    const container = makeNode({ text: '打开插件菜单' });
    globalThis.document = { querySelectorAll: () => [container] };
    const partial = globalThis.__dsafm.clickText('插件');
    assert.equal(partial.ok, false, '包含文本不是精确匹配，不回退选中');
    assert.equal(partial.exact, 0);
  } finally {
    delete globalThis.__dsafm;
    delete globalThis.document;
  }
});
