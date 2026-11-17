/**
 * 动作结构分类（design §3.2.4 effect 下限）：`lib/action-classify.js` 的
 * 程序固定面断言——已知实质副作用命令/工具、未知与通用 shell 一律必须核对；免搜索只认
 * 两条已核对形态（无命令体的白名单只读工具名；单命令、无元字符、首词命中封闭只读动词表
 * 的 shell 命令——§3.1.3 的例行只读命令豁免）。模型语义判断不能下调该下限。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAction } from '../lib/action-classify.js';

test('无命令体的白名单只读工具 → routine-read（design §3.2.4）', () => {
  for (const toolName of ['read', 'glob', 'grep', 'working_directory']) {
    assert.deepEqual(
      classifyAction({ toolName }),
      { floor: 'routine-read', category: 'routine-read', tool: toolName },
      `${toolName} 无命令体为例行只读`,
    );
  }
});

test('单命令封闭只读动词 → routine-read（§3.1.3 例行只读命令豁免；真机反例：pwsh 只读读取曾被强制历史咨询）', () => {
  const reads = [
    'Get-Content -Path D:\\ws\\notes.txt',
    'get-content x.txt',
    'gc x.txt',
    'cat a.txt b.txt',
    'type README.md',
    'Get-ChildItem -Path . -Filter *.md',
    'gci',
    'dir',
    'ls -la',
    'Get-Item x.txt',
    'gi x.txt',
    'Test-Path D:\\ws\\x.txt',
    'Get-Location',
    'pwd',
    'whoami',
    'Get-Date',
    'date',
    'head -n 5 log.txt',
    'tail -n 3 log.txt',
    'file archive.zip',
    'stat x.txt',
    'wc -l list.txt',
    'Get-ChildItem',
  ];
  for (const command of reads) {
    const result = classifyAction({ toolName: 'pwsh', command });
    assert.deepEqual(
      { floor: result.floor, category: result.category },
      { floor: 'routine-read', category: 'routine-read' },
      `单命令只读动词豁免：${command}`,
    );
  }
});

test('只读动词一旦带命令元字符或组合形态 → 退回必须核对（组合命令不可程序核对）', () => {
  const combos = [
    'Get-Content a.txt; Remove-Item b',
    'cat a.txt | Select-String secret',
    'cat a.txt > out.txt',
    'cat $(Get-Location)\\x.txt',
    'Get-Content a.txt & Get-Date',
    'cat a.txt\nrm b',
    'x=1 cat a.txt',
    'echo hi',
    'Get-Acl x.txt',
    'Select-String -Path x.txt -Pattern y',
    'Get-Process',
  ];
  for (const command of combos) {
    const result = classifyAction({ toolName: 'pwsh', command });
    assert.equal(result.floor, 'must-verify', `组合或表外形态不豁免：${JSON.stringify(command)}`);
  }
});

test('白名单工具一旦带命令体 → 必须核对（命令按结构判定，不按工具名豁免）', () => {
  const result = classifyAction({ toolName: 'read', command: 'git push --force origin main' });
  assert.equal(result.floor, 'must-verify');
  assert.equal(result.category, 'substantive');
});

test('已知实质副作用命令 → substantive（覆盖写/删/联网/部署/发消息/改权限各模式族）', () => {
  const commands = [
    'Set-Content -Path x.txt -Value y',
    'Out-File -FilePath log.txt',
    'New-Item -Type Directory d',
    'Copy-Item a b',
    'Move-Item a b',
    'Rename-Item a b',
    'Remove-Item -Recurse -Force build',
    'rm -rf /tmp/scratch',
    'del /q build',
    'git push origin main',
    'git commit -m x',
    'git reset --hard',
    'git clean -fdx',
    'npm install left-pad',
    'pnpm add typescript',
    'pip install requests',
    'Invoke-WebRequest https://example.com/x',
    'curl https://example.com/x',
    'wget https://example.com/x',
    'ssh host "reboot"',
    'scp a host:/tmp',
    'rsync -a src/ host:/srv',
    'deploy.sh --prod',
    'kubectl apply -f prod.yaml',
    'terraform apply -auto-approve',
    'chmod 777 secrets',
    'chown root:root x',
    'icacls x /grant Everyone:F',
    'net user admin p@ss',
    'reg add HKLM\\Software\\X /v y /d z',
    'schtasks /create /tn x /tr y',
    'taskkill /IM explorer.exe /F',
  ];
  for (const command of commands) {
    const result = classifyAction({ toolName: 'pwsh', command });
    assert.equal(result.floor, 'must-verify', `命中实质模式：${command}`);
    assert.equal(result.category, 'substantive', `归类 substantive：${command}`);
  }
  // 消息发送族（Send- 前缀）。
  assert.equal(classifyAction({ toolName: 'pwsh', command: 'Send-MailMessage -To x@y' }).category, 'substantive');
});

test('已知写/改工具名 → substantive（无命令体同样必须核对）', () => {
  for (const toolName of ['write', 'edit']) {
    const result = classifyAction({ toolName });
    assert.equal(result.floor, 'must-verify');
    assert.equal(result.category, 'substantive');
    assert.equal(result.tool, toolName);
  }
});

test('未知动作与通用 shell → must-verify 的 unknown 档（不猜）', () => {
  const unknowns = [
    classifyAction({ toolName: 'bash', command: 'echo hi' }),
    classifyAction({ toolName: undefined, command: undefined }),
    classifyAction({ toolName: 'custom-tool' }),
    classifyAction({}),
  ];
  for (const result of unknowns) {
    assert.equal(result.floor, 'must-verify');
    assert.equal(result.category, 'unknown', '未知结构按必须核对的 unknown 档，不冒充例行只读');
  }
});

test('分类只按结构：空命令串与纯空白命令仍按工具名判定', () => {
  assert.equal(classifyAction({ toolName: 'read', command: '' }).floor, 'routine-read');
  assert.equal(classifyAction({ toolName: 'read', command: '   ' }).floor, 'routine-read');
  assert.equal(classifyAction({ toolName: 'pwsh', command: '' }).category, 'unknown');
});

test('命中大小写不敏感：PowerShell 谓词与 git 子命令的大小写变体同样命中', () => {
  assert.equal(classifyAction({ toolName: 'pwsh', command: 'set-content -Path x -Value y' }).category, 'substantive');
  assert.equal(classifyAction({ toolName: 'pwsh', command: 'GIT PUSH origin main' }).category, 'substantive');
});

// ── 免搜索形态闭集（design §3.1.3）：首词豁免后参数仍须逐形核对，未核对形态 fail-closed ──

test('闭集负例：已豁免动词携带未核对参数形态 → 必须核对（不再整词豁免）', () => {
  const negatives = [
    // date 的设置形态：--set=、-s、以及位置参数的数字日期串（非显示）。
    'date --set=2027-01-01 10:00:00',
    'date -s 202601010800',
    'date 010100002027',
    'date /set 2027-01-01',
    // file 的 -C（编译魔数库写盘）与未核对 flag。
    'file -C -m /tmp/magic',
    'file --magic-file /tmp/magic -C',
    // 其余已豁免动词带未核对 flag／选项。
    'Get-Content -AsByteStream x.txt',
    'cat --enumerate x.txt',
    'ls -Z /tmp',
    'head --lines=5 log.txt',
    'wc --files0-from=list.txt',
    'Test-Path -OlderThan x.txt',
  ];
  for (const command of negatives) {
    const result = classifyAction({ toolName: 'pwsh', command });
    assert.equal(result.floor, 'must-verify', `未核对参数形态不豁免：${JSON.stringify(command)}`);
  }
});

test('闭集正例：已核对参数形态保持例行只读豁免', () => {
  const positives = [
    'date',
    'Get-Date',
    'file archive.zip',
    'file -b archive.zip',
    'file -bz archive.zip',
    'Get-Content -Path notes.txt',
    'cat a.txt b.txt',
    'ls -la',
    'Get-ChildItem -Path . -Filter *.md',
    'head -n 5 log.txt',
    'head -c 64 log.txt',
    'tail -n 3 log.txt',
    'wc -l list.txt',
    'wc -lwc list.txt',
    'stat x.txt',
    'Test-Path x.txt',
    'Get-Item x.txt',
    'pwd',
    'whoami',
  ];
  for (const command of positives) {
    const result = classifyAction({ toolName: 'pwsh', command });
    assert.deepEqual(
      { floor: result.floor, category: result.category },
      { floor: 'routine-read', category: 'routine-read' },
      `已核对形态保持豁免：${command}`,
    );
  }
});
