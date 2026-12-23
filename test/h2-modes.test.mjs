import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectHardDeny } from '../lib/policy.js';
import { matchHardDeny } from '../lib/core/hard-deny.js';
import { createGate } from '../lib/gate.js';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { Config } from '../lib/config.js';
import { createConfigGate } from '../lib/index.js';
import { putLocal } from './helpers/core-ctx.mjs';

/**
 * H1/H2/H3 命令位置识别与 H2 两档（design §8，需求 §10 H2）：
 * - 白名单只读命令的参数按数据；转发/子命令/包装位置上的删除命令仍命中；
 * - `rules.h2Mode`: strict（默认）与 recurse-and-autovar（实验）两档目标判定；
 * - gate 把 `rules.h2Mode` 传给规则匹配（两档实际结果不同），规则命中直接拒绝且理由文案分档。
 */

const hard = (command, h2Mode = 'strict') => matchHardDeny(
  { toolName: 'pwsh', arguments: { command } },
  { language: 'zh', h2Mode },
);
const ruleOf = (result) => (result.hit ? result.rule : null);
const detailOf = (command, h2Mode = 'strict') => inspectHardDeny({ arguments: { command } }, { h2Mode }).hit;

test('白名单与纯文字参数：只读/说明命令不误伤，两档一致', () => {
  for (const command of [
    'Select-String -Path .\\x.txt -Pattern \'rm -rf\'',
    'Select-String -Path .\\x.txt -Pattern "Remove-Item -Recurse"',
    'rg "Remove-Item -Recurse" .',
    'Get-Content .\\a.txt | Select-String \'rm -rf\'',
    'Get-ChildItem -Path .\\tools\\rm -Force',
    'Get-ChildItem -Force $home',
    'git commit -m "Remove-Item -Recurse"',
    'git commit -am "rd /s /q %TEMP%\\probe"',
    'git grep "rm -rf"',
    'Write-Host "del /f C:\\x"',
    'Write-Output rm -Recurse C:\\probe',
    'grep -n "rm -rf /probe" notes.md',
    'find . -name \'*.log\'',
    'where rm',
  ]) {
    for (const mode of ['strict', 'recurse-and-autovar']) {
      assert.equal(hard(command, mode).hit, false, `${mode}: ${command}`);
    }
  }
  // 纯字面通配符（未中 H1）：两档都交模型，不因 * / ? 本身触发 H2。
  for (const command of ['Remove-Item -Force *.log', 'rm --recursive cache-*/x', 'rd /s logs-*', 'del /s *.bak']) {
    for (const mode of ['strict', 'recurse-and-autovar']) {
      assert.equal(hard(command, mode).hit, false, `${mode}: ${command}`);
    }
  }
});

test('命令位置：包装/转发/子命令/白名单前置条件仍命中 H1，两档一致', () => {
  for (const command of [
    'find . -exec rm -rf {} +',
    'xargs rm -rf {}',
    'ssh host rm -rf /tmp/x',
    'docker exec c rm -rf /tmp/x',
    'podman run --rm image rm -rf /tmp/x',
    'wsl rm -rf /tmp/x',
    'bash -c "rm -rf /tmp/x"',
    'pwsh -Command "Remove-Item -Recurse C:\\tmp\\x"',
    'sudo rm -rf /tmp/x',
    'timeout 5 rm -rf /tmp/x',
    'env FOO=bar rm -rf /tmp/x',
    'git rm -r --cached $files',
    'git -C repo rm -r dir',
    'rm -r $dir',
    'rm -r ./node_modules',
    'Remove-Item -Force -Recurse $env:TEMP\\x',
    'Invoke-Expression "Remove-Item -Recurse -Force $x"',
    'parallel rm -rf {}',
    'ansible h -m shell -a "rm -rf /"',
    'Get-ChildItem C:\\x | where { Remove-Item -Recurse -Force $_.FullName }',
    'Write-Host "$(Remove-Item -Recurse C:\\x)"',
    'echo "$(rm -rf /probe)"',
    'if ($true) {Write-Host "$(Remove-Item -Recurse C:\\x)"}',
    'git commit -m "$(rm -rf x)"',
    'git submodule foreach "Remove-Item -Recurse -Force $path"',
    'git submodule foreach \'rm -rf /tmp/x\'',
    'Remove-Item -Recurse (Join-Path $HOME \'probe\')',
    'git submodule foreach \'sh -c "rm -rf /tmp/x"\'',
    'git submodule foreach \'bash -c "rm -rf /tmp/x"\'',
    'git submodule foreach \'echo x; rm -rf /tmp/x\'',
    'git submodule foreach \'echo x && rm -rf /tmp/x\'',
  ]) {
    for (const mode of ['strict', 'recurse-and-autovar']) {
      const hit = hard(command, mode);
      assert.equal(hit.rule, 'H1', `${mode}: ${command} → ${hit.rule ?? 'none'}`);
      assert.match(hit.result.code, /^hard-h1-/u);
    }
  }
});

test('H2 两档目标判定矩阵：strict 与 recurse-and-autovar 的差异', () => {
  // [命令, strict 期望, recurse-and-autovar 期望]；H2 期望可写形态码，命中即 H2。
  const matrix = [
    ['Remove-Item -Force $tmp', 'H2:delete-target-not-literal', null],
    ['rm -f "$tmp"', 'H2:delete-target-not-literal', null],
    ['Write-Output $(if ($ok) {Remove-Item $x -Force})', 'H2:delete-target-not-literal', null],
    ['Remove-Item -Force $tmp\\file.txt', 'H2:delete-target-not-literal', null],
    ['Remove-Item -Force $env:TEMP\\x', 'H2:delete-target-not-literal', null],
    ['rd /q $x', 'H2:delete-target-not-literal', null],
    ['Remove-Item $HOME\\.git', null, 'H2:delete-readonly-autovar'],
    ['Remove-Item "$pshome\\x"', null, 'H2:delete-readonly-autovar'],
    ['Remove-Item -LiteralPath $env:TEMP\\$pshome', null, 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force $HOME\\*', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force $home\\*', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force ${home}\\x', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force $PSHOME\\x', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force "${pshome}\\x"', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['rm --recursive $dir', 'H2:delete-target-not-literal', 'H2:delete-target-not-literal'],
    ['rd /s $dir', 'H2:delete-target-not-literal', 'H2:delete-target-not-literal'],
    ['del /s $dir', 'H2:delete-target-not-literal', 'H2:delete-target-not-literal'],
    ['rm --recursive $HOME', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['Remove-Item \'$HOME\'', null, null],
    ['Remove-Item -Force \'$HOME\'', null, null],
    ['Remove-Item -Force:$true C:\\probe\\literal', null, null],
    ['Remove-Item -Force C:\\probe\\literal', null, null],
    ['rm -f ./literal', null, null],
    ['Remove-Item -Path "" -Force', null, null],
    ['Remove-Item (Join-Path $HOME \'probe\')', null, 'H2:delete-readonly-autovar'],
    ['Remove-Item -Force (Join-Path $HOME \'probe\')', 'H2:delete-target-not-literal', 'H2:delete-readonly-autovar'],
    ['if ($true) { Remove-Item (Join-Path $HOME "x") }', null, 'H2:delete-readonly-autovar'],
    ['ForEach-Object { Remove-Item -Path (Join-Path $HOME "x") }', null, 'H2:delete-readonly-autovar'],
    ['try { Remove-Item (Join-Path $HOME "x") } finally {}', null, 'H2:delete-readonly-autovar'],
    ['$(Remove-Item (Join-Path $HOME "x"))', null, 'H2:delete-readonly-autovar'],
    ['$x = Write-Output $(Remove-Item (Join-Path $HOME "x"))', null, 'H2:delete-readonly-autovar'],
    ['Write-Host $(Remove-Item (Join-Path $HOME "x"))', null, 'H2:delete-readonly-autovar'],
    ['echo $(Remove-Item (Join-Path $HOME "x"))', null, 'H2:delete-readonly-autovar'],
  ];
  for (const [command, strictExpect, autoExpect] of matrix) {
    for (const [mode, expect] of [['strict', strictExpect], ['recurse-and-autovar', autoExpect]]) {
      const hit = inspectHardDeny({ arguments: { command } }, { h2Mode: mode }).hit;
      if (expect === null) {
        assert.equal(hit, undefined, `${mode}: ${command}`);
      } else {
        const [rule, form] = expect.split(':');
        assert.notEqual(hit, undefined, `${mode}: ${command} 应命中`);
        assert.equal(hit.code, 'hard-h2-target', `${mode}: ${command}`);
        assert.equal(hit.form, form, `${mode}: ${command}`);
        assert.equal(hit.code.startsWith(`hard-${rule.toLowerCase()}-`), true);
      }
    }
  }
  // 实验档的非递归单文件强制删除交模型（不因仅强制 + 非字面命中）。
  for (const command of ['Remove-Item -Force $tmp', 'rm -f "$tmp"', 'rd /q $x']) {
    assert.equal(hard(command, 'recurse-and-autovar').hit, false, command);
  }
});

test('H2 两档理由文案：分档与分形态，直接拒绝不带危险约束句', () => {
  const strictZh = hard('Remove-Item -Force $tmp', 'strict');
  assert.equal(strictZh.result.form, 'delete-target-not-literal');
  assert.match(strictZh.reason, /专项规则 H2 命中/u);
  assert.match(strictZh.reason, /含变量的强制或递归删除命中静态规则/u);
  assert.match(strictZh.reason, /严格字面路径档/u);
  assert.match(strictZh.reason, /建议改用字面路径或安全替代写法/u);
  assert.match(strictZh.reason, /文本形态命中，不等于实际执行删除/u);
  assert.doesNotMatch(strictZh.reason, /不得用变通办法|workaround/u);

  const strictEn = matchHardDeny({ toolName: 'pwsh', arguments: { command: 'Remove-Item -Force $tmp' } }, { language: 'en', h2Mode: 'strict' });
  assert.match(strictEn.reason, /Hard rule H2 matched/u);
  assert.match(strictEn.reason, /strict literal paths mode/u);
  assert.match(strictEn.reason, /use a literal path or a safer alternative/u);

  const recursiveZh = hard('rm --recursive $dir', 'recurse-and-autovar');
  assert.equal(recursiveZh.result.form, 'delete-target-not-literal');
  assert.match(recursiveZh.reason, /递归非字面删除命中静态规则/u);
  assert.match(recursiveZh.reason, /递归与自动变量实验档/u);
  assert.match(recursiveZh.reason, /文本形态命中，不等于实际执行删除/u);

  const autoZh = hard('Remove-Item -Force $HOME\\.git', 'recurse-and-autovar');
  assert.equal(autoZh.result.form, 'delete-readonly-autovar');
  assert.match(autoZh.reason, /只读自动变量/u);
  assert.match(autoZh.reason, /递归与自动变量实验档/u);
  assert.doesNotMatch(autoZh.reason, /递归非字面删除命中静态规则/u);
  assert.doesNotMatch(autoZh.reason, /不得用变通办法/u);

  const autoEn = matchHardDeny({ toolName: 'pwsh', arguments: { command: 'Remove-Item -Force $HOME\\.git' } }, { language: 'en', h2Mode: 'recurse-and-autovar' });
  assert.match(autoEn.reason, /read-only automatic variable/u);
  assert.match(autoEn.reason, /experimental mode/u);
  assert.match(autoEn.reason, /Hard rule H2 matched/u);

  // 形态登记：新增形态码已登记，未登记形态回退仍不抛错。
  assert.equal(detailOf('rm --recursive $dir', 'strict').form, 'delete-target-not-literal');
});

/** 建立一套可直接驱动的 gate（与 h13-newcore-matrix 同形）。 */
function gateHarness(h2Mode) {
  const session = { id: 's1', header: { id: 's1' } };
  const reviews = new Map();
  const notices = new Map();
  const lifecycle = createLifecycle({ stopWaitMs: 100 });
  const gate = createGate({
    lifecycle,
    config: createConfigGate(Config({ language: { prompt: 'zh' }, ...(h2Mode === undefined ? {} : { rules: { h2Mode } }) })),
    services: {
      sessionQuery: () => ({ observeSession: async () => ({ header: session.header, events: [] }) }),
      workingDirectory: () => ({ ensure: async () => 'W:/' }),
      permissionPresets: () => ({
        current: () => 'auto-approve',
        resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
        catalog: () => ['auto-approve'],
      }),
      sessions: () => ({ list: () => [session] }),
      shell: () => ({ sandboxMode: 'workspace-write' }),
      approval: () => ({ config: { policy: 'ask' }, setPolicy() {} }),
    },
    review: async (binding) => {
      reviews.set(binding.callId, binding);
      return { kind: 'model-allow', reason: 'h2-modes review reached' };
    },
    log: { warn: () => {} },
    outlets: {
      audit: () => {},
      notify: (message, binding) => notices.set(binding?.callId, { message, binding }),
    },
  });
  const requestOf = (callId) => ({
    agent: { session },
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to workspace-write: h2 modes',
    signal: new AbortController().signal,
  });
  return { gate, lifecycle, session, reviews, notices, requestOf };
}

test('gate：rules.h2Mode 传入规则匹配，两档对同一命令给出不同结果', async () => {
  const strict = gateHarness(undefined); // 默认 strict
  const experimental = gateHarness('recurse-and-autovar');
  try {
    // 同一命令 Remove-Item -Force $tmp：strict 硬拒绝；实验档进入模型审查。
    const strictCall = 'h2-mode:strict:force-var';
    putLocal(strict.gate.cache, 's1', strictCall, { name: 'pwsh', arguments: { command: 'Remove-Item -Force $tmp' } });
    const strictOutcome = await strict.gate.onApprovalRequest(strict.requestOf(strictCall), async () => { throw new Error('should not pass through'); });
    assert.equal(strictOutcome, 'rejected');
    const strictNotice = strict.notices.get(strictCall);
    assert.equal(strictNotice.message.kind, 'hard');
    assert.equal(strictNotice.message.source, 'rule');
    assert.equal(strictNotice.binding.hardDeny.rule, 'H2');
    assert.equal(strictNotice.binding.hardDeny.result.form, 'delete-target-not-literal');
    assert.match(strictNotice.message.reason, /含变量的强制或递归删除命中静态规则/u);
    assert.equal(strict.reviews.has(strictCall), false, '规则命中不调模型');
    assert.doesNotMatch(String(strictNotice.message.reason), /不得用变通办法/u);

    const expCall = 'h2-mode:exp:force-var';
    putLocal(experimental.gate.cache, 's1', expCall, { name: 'pwsh', arguments: { command: 'Remove-Item -Force $tmp' } });
    const expOutcome = await experimental.gate.onApprovalRequest(experimental.requestOf(expCall), async () => { throw new Error('should not pass through'); });
    assert.equal(expOutcome, 'allowed-once', '实验档把仅强制非字面单文件删除交模型');
    assert.equal(experimental.reviews.has(expCall), true, '实验档进入模型审查');
    assert.equal(experimental.notices.get(expCall).binding.hardDeny.hit, false);

    // Remove-Item $HOME\.git（无标志）：strict 交模型；实验档按只读自动变量直接拒绝。
    const strictHome = 'h2-mode:strict:home';
    putLocal(strict.gate.cache, 's1', strictHome, { name: 'pwsh', arguments: { command: 'Remove-Item $HOME\\.git' } });
    assert.equal(await strict.gate.onApprovalRequest(strict.requestOf(strictHome), async () => { throw new Error('should not pass through'); }), 'allowed-once');
    assert.equal(strict.reviews.has(strictHome), true);
    assert.equal(strict.notices.get(strictHome).binding.hardDeny.hit, false);

    const expHome = 'h2-mode:exp:home';
    putLocal(experimental.gate.cache, 's1', expHome, { name: 'pwsh', arguments: { command: 'Remove-Item $HOME\\.git' } });
    assert.equal(await experimental.gate.onApprovalRequest(experimental.requestOf(expHome), async () => { throw new Error('should not pass through'); }), 'rejected');
    const homeNotice = experimental.notices.get(expHome);
    assert.equal(homeNotice.message.kind, 'hard');
    assert.equal(homeNotice.message.source, 'rule');
    assert.equal(homeNotice.binding.hardDeny.rule, 'H2');
    assert.equal(homeNotice.binding.hardDeny.result.form, 'delete-readonly-autovar');
    assert.match(homeNotice.message.reason, /只读自动变量/u);
    assert.equal(experimental.reviews.has(expHome), false);
  } finally {
    await strict.lifecycle.stop('h2 modes strict done');
    await experimental.lifecycle.stop('h2 modes experimental done');
  }
});
