import assert from 'node:assert/strict';
import test from 'node:test';
import { interpreterHintKeyOf } from '../lib/interpreter-hints.js';
import { innermostExecutorOf } from '../lib/policy.js';
import { buildSystem } from '../lib/prompt.js';
import { agentT } from '../lib/agent-texts.js';
import { createReviewer } from '../lib/reviewer.js';

/** 设计 §3.8.1 判定矩阵：识别闭集 powershell｜cmd｜unknown｜none（null）。 */
test('解释器识别：闭集判定矩阵（design §3.8.1 判定次序与判定线）', () => {
  const cases = [
    // 判定次序第 1 步：无命令执行语义工具（封闭清单）结构性输出 none——携路径键不算命令体。
    ['write', 'x', { file_path: 'a.txt' }, null],
    ['write', undefined, { file_path: 'a.txt', content: 'x' }, null],
    ['edit', undefined, { file_path: 'a.txt' }, null],
    ['present', undefined, { path: 'shot.png' }, null],
    // 已登记命令工具：外层 powershell；无内层切换＝外层。
    ['pwsh', 'Set-Content -Path state.txt -Value ok', undefined, 'powershell'],
    ['pwsh', 'Get-ChildItem; Set-Location ..', undefined, 'powershell'],
    ['async_run', 'node scripts/probe.mjs --flag', undefined, 'unknown'], // 脚本文件间接执行：内层无法静态确认。
    ['PWSH', 'Get-Date', undefined, 'powershell'], // 工具名大小写不敏感。
    // 内层识别（与 §12.1 包装剥层同源）：真正执行内层动作的解释器为准；多层取最内层。
    ['async_run', 'cmd /c dir', undefined, 'cmd'],
    ['async_run', 'cmd.exe /c robocopy a b', undefined, 'cmd'], // 基名剥 .exe。
    ['pwsh', 'pwsh -Command "Remove-Item x"', undefined, 'powershell'],
    ['pwsh', 'powershell -c "cmd /c a"', undefined, 'cmd'],
    ['pwsh', 'cmd /c a & cmd /c b', undefined, 'cmd'], // 同族多语句合并。
    // 句首 & 调用操作符与内外并列（design §3.8.1）：& 剥出程序名按包装剥层判；内外语句并存＝
    // 执行主体无法确定（两段都实际执行、分属不同解释器）；& 后非包装程序＝普通语句在外层执行。
    ['pwsh', '& cmd /c echo R5_CMD', undefined, 'cmd'],
    ['pwsh', '& "C:\\Tools\\cmd.exe" /c dir', undefined, 'cmd'],
    ['pwsh', '& bash -c "echo R5_BASH"', undefined, 'unknown'],
    ['pwsh', '& pwsh -Command "Write-Output x"', undefined, 'powershell'],
    ['pwsh', '& node -e "process.exit(1)"', undefined, 'unknown'],
    ['pwsh', '& .\\setup.ps1 -Flag x', undefined, 'powershell'],
    ['pwsh', 'cmd /c echo R5_CMD; Write-Output R5_POWERSHELL', undefined, 'unknown'],
    ['pwsh', '& cmd /c a; Write-Output b', undefined, 'unknown'],
    ['pwsh', 'powershell -Command X; Write-Output Y', undefined, 'powershell'], // 同族内外并存可确认。
    // 判定线 2（命令缺失缺证路径）：命令执行工具取不到命令文本。
    ['pwsh', undefined, undefined, 'unknown'],
    ['pwsh', '   ', undefined, 'unknown'],
    // 判定线 3（无法静态确认的内层）：取码程序、脚本文件、无执行标志、多族混杂、超深。
    ['pwsh', 'python -c "print(1)"', undefined, 'unknown'],
    ['pwsh', 'node -e "process.exit(1)"', undefined, 'unknown'],
    ['pwsh', 'bash run.sh', undefined, 'unknown'],
    ['pwsh', 'pwsh -File setup.ps1', undefined, 'unknown'],
    ['pwsh', 'cmd /c a; bash -c b', undefined, 'unknown'],
    ['pwsh', 'cmd /c "pwsh -c \'cmd /c x\'"', undefined, 'cmd'], // 三层可识别：最内层 cmd。
    // bash 族：已识别但本版无提醒档位 → 中性提醒（unknown），不猜机制也不静默跳过。
    ['pwsh', 'bash -c "rm a"', undefined, 'unknown'],
    ['pwsh', 'sh -c "echo hi"', undefined, 'unknown'],
    // 未登记工具：不猜解释器；携命令类键 → unknown；结构性无命令类键 → none；回查参数缺席或
    // 非对象形态（含命令文本在场）→ 缺证 unknown，与整体缺席同口径（design §3.8.1 判定线 1）。
    ['fancytool', undefined, { command: 'do things' }, 'unknown'],
    ['fancytool', undefined, { cmd: 'x' }, 'unknown'],
    ['fancytool', undefined, { script: 'x' }, 'unknown'],
    ['fancytool', undefined, { path: 'a.txt' }, null], // 路径键不算命令体。
    ['fancytool', undefined, { file_path: 'a.txt' }, null],
    ['fancytool', undefined, undefined, 'unknown'],
    ['fancytool', 'do things', undefined, 'unknown'], // 参数缺席但命令文本在场：不能结构性判 none。
    ['fancytool', undefined, 'cmd-ish', 'unknown'], // 参数非对象形态：不能结构性判 none。
  ];
  for (const [toolName, command, args, expected] of cases) {
    const got = interpreterHintKeyOf(toolName, command, args);
    assert.equal(got, expected, `${toolName} + ${JSON.stringify(command)} + ${JSON.stringify(args)} 应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got)}`);
  }
});

test('innermostExecutorOf：内外并存未传外层族按保守不可确定；句首 & 与无 & 同判（design §3.8.1）', () => {
  assert.deepEqual(innermostExecutorOf('cmd /c a; Write-Output b'), { kind: 'unconfirmable' }, '内外并存且外层族未知：保守');
  assert.deepEqual(innermostExecutorOf('cmd /c a; Write-Output b', 0, 'powershell'), { kind: 'unconfirmable' }, '族超一个：无法确定');
  assert.deepEqual(innermostExecutorOf('powershell -Command X; Write-Output Y', 0, 'powershell'), { kind: 'interpreter', family: 'powershell' }, '同族内外并存可归一');
  assert.deepEqual(innermostExecutorOf('& cmd /c a'), { kind: 'interpreter', family: 'cmd' }, '句首 & 剥出程序名，与无 & 同判');
  assert.equal(innermostExecutorOf('& Write-Output b', 0, 'powershell'), null, '& 后非包装程序＝普通语句，无切换');
  assert.equal(innermostExecutorOf('Write-Output b'), null, '纯普通语句：无切换');
  assert.equal(innermostExecutorOf('&'), null, '孤 & 非调用形态，不切分');
});

test('innermostExecutorOf：与 §12.1 包装剥层共用解析（同集合同标志，不另写第二份）', () => {
  assert.equal(innermostExecutorOf('Set-Content a b'), null, '无切换＝null（语句在外层执行）');
  assert.deepEqual(innermostExecutorOf('cmd /c dir'), { kind: 'interpreter', family: 'cmd' });
  assert.deepEqual(innermostExecutorOf('pwsh -Command "Get-Date"'), { kind: 'interpreter', family: 'powershell' });
  assert.deepEqual(innermostExecutorOf('bash -c "rm a"'), { kind: 'interpreter', family: 'shell-posix' });
  assert.deepEqual(innermostExecutorOf('bash run.sh'), { kind: 'unconfirmable' }, '解释器无执行标志＝看不见内层');
  assert.deepEqual(innermostExecutorOf('python -c "x"'), { kind: 'unconfirmable' }, '取码程序＝内层无法静态确认');
  assert.deepEqual(innermostExecutorOf('cmd /c a; bash -c b'), { kind: 'unconfirmable' }, '多语句剥出不同族＝执行主体无法确定');
  assert.deepEqual(innermostExecutorOf('cmd /c "cmd /c \'cmd /c x\'"'), { kind: 'interpreter', family: 'cmd' }, '三层可识别');
  assert.deepEqual(innermostExecutorOf('cmd /c "cmd /c \'cmd /c \'cmd /c x\'\'"'), { kind: 'unconfirmable' }, '超过三层＝无法确认（与 classifyStatement 同上限）');
});

test('buildSystem 装配：取证补齐段恒在、解释器提醒段条件装配、顺序固定（design §3.8.1/§3.8.2）', () => {
  for (const lang of ['en', 'zh']) {
    const base = buildSystem(lang, undefined, {});
    const completion = agentT(lang, 'agent.evidenceCompletion');
    assert.ok(base.includes(completion), `${lang}：取证补齐段恒在（不受开关控制）`);
    // 顺序：模板主体（含输出契约）→ 取证补齐段 → 解释器提醒段。
    assert.ok(base.indexOf(completion) > base.indexOf(agentT(lang, 'agent.outputContract')), `${lang}：补齐段在输出契约之后`);
    assert.ok(!base.includes(agentT(lang, 'agent.interpreterHint.powershell')), `${lang}：无识别结论时解释器段缺席`);
    const withHint = buildSystem(lang, undefined, { interpreterHint: 'powershell' });
    const hint = agentT(lang, 'agent.interpreterHint.powershell');
    assert.ok(withHint.includes(hint));
    assert.ok(withHint.indexOf(hint) > withHint.indexOf(completion), `${lang}：解释器段在补齐段之后`);
    // 三段互斥：cmd 与 unknown 不与 powershell 同场。
    for (const key of ['cmd', 'unknown']) {
      const other = buildSystem(lang, undefined, { interpreterHint: key });
      assert.ok(!other.includes(hint), `${lang}：${key} 档不含 powershell 段（三段互斥）`);
      assert.ok(other.includes(agentT(lang, `agent.interpreterHint.${key}`)));
    }
    // 「其余逐字不变」：无 hint 的前缀与带 hint 的公共前缀一致（至补齐段末尾）。
    assert.ok(withHint.startsWith(base), `${lang}：解释器段只追加在末尾，其余逐字不变`);
  }
});

/** 接线：reviewer 把识别结论传入 buildSystem（design §3.8.1 装配点；开关两态）。 */
test('接线：reviewer 按请求工具与命令传 interpreterHint，开关关闭整段缺席', async () => {
  const seen = [];
  const promptSpy = {
    buildSystem: (lang, policy, opts) => {
      seen.push(opts?.interpreterHint);
      return 'SYSTEM';
    },
    buildUserTexts: (input) => ({ evidenceText: `EV:${input.evidence}`, actionText: 'ACTION' }),
  };
  const messages = { createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }) };
  class FakeAssembler {
    constructor() { this.blocks_ = []; this.finish_ = { kind: 'stop' }; }
    push(chunk) { if (chunk?.type === 'finish') this.finish_ = chunk.reason; else if (chunk?.block !== undefined) this.blocks_.push(chunk.block); }
    blocks() { return [...this.blocks_]; }
    get finish() { return this.finish_; }
    get usage() { return undefined; }
  }
  const finalJson = JSON.stringify({ risk_level: 'low', user_authorization: 'high', outcome: 'deny', rationale: 'no authorization' });
  const run = async (located, reviewerOverride) => {
    seen.length = 0;
    const reviewer = createReviewer({
      llm: { stream: async function* () { yield { type: 'block', index: 0, block: { type: 'text', text: finalJson } }; yield { type: 'finish', reason: { kind: 'stop' } }; } },
      blocks: { BlockAssembler: FakeAssembler },
      messages,
      tools: { schemas: [], run: async () => ({ text: '', isError: false }) },
      prompt: promptSpy,
      audit: () => {},
    });
    await reviewer.review(
      { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
      located,
      { fields: {}, evidence: 'E' },
      { reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 4, timeoutMs: 1000, ...reviewerOverride }, audit: { includePrompt: false } },
      { id: 'wiring', signal: new AbortController().signal },
    );
    return seen[0];
  };
  assert.equal(await run({ command: 'cmd /c dir' }), 'cmd', '内层 cmd → cmd 档');
  assert.equal(await run({ command: 'python -c "x"' }), 'unknown', '取码程序 → unknown 档');
  assert.equal(await run({ command: 'Get-Date' }), 'powershell', '纯 PowerShell → powershell 档');
  assert.equal(await run({ command: 'Get-Date' }, { interpreterHints: false }), undefined, '开关关闭 → 该段缺席（buildSystem 收不到识别结论）');
  // 识别独立性（design §3.8.1／§10.2）：配置面没有任何触发预设／权限预设时，识别与装配不受影响。
  const seenNoPreset = [];
  const noPresetPrompt = { ...promptSpy, buildSystem: (lang, policy, opts) => { seenNoPreset.push(opts?.interpreterHint); return 'SYSTEM'; } };
  const reviewerNoPreset = createReviewer({
    llm: { stream: async function* () { yield { type: 'block', index: 0, block: { type: 'text', text: finalJson } }; yield { type: 'finish', reason: { kind: 'stop' } }; } },
    blocks: { BlockAssembler: FakeAssembler }, messages,
    tools: { schemas: [], run: async () => ({ text: '', isError: false }) },
    prompt: noPresetPrompt, audit: () => {},
  });
  await reviewerNoPreset.review(
    { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
    { command: 'Get-Date' },
    { fields: {}, evidence: 'E' },
    { reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 }, audit: { includePrompt: false } },
    { id: 'wiring-no-preset', signal: new AbortController().signal },
  );
  assert.equal(seenNoPreset[0], 'powershell', '无任何预设配置 → 识别照常（与权限预设读取两路径独立）');
});
