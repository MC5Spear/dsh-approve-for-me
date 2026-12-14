import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPermissionChange, permissionStatementTokens } from '../lib/policy.js';

/** 识别一次动作里的权限变更。 */
const changesOf = (command) => inspectPermissionChange({ arguments: { command } }).changes;
const firstOf = (command) => changesOf(command)[0];

test('识别 icacls 授予项、对象与范围特征', () => {
  const change = firstOf('icacls D:\\Q\\proj /grant Users:F');
  assert.equal(change.form, 'icacls');
  assert.equal(change.shape, 'broad');
  assert.deepEqual(change.objects, ['D:\\Q\\proj']);
  assert.equal(change.exactOnly, false);
  assert.equal(change.settings[0].raw, 'Users:F');
  assert.deepEqual(change.settings[0].classes, ['full']);
});

test('识别 icacls 继承标志与递归', () => {
  const change = firstOf('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T');
  assert.equal(change.recursive, true);
  assert.equal(change.inheritance, true);
  assert.equal(change.settings[0].subject, 'Users');
  assert.equal(change.settings[0].readOrExecuteOnly, false);
});

test('只新增读取或执行的 icacls 授予是一般形态', () => {
  const change = firstOf('icacls D:\\Q\\proj /grant Users:RX');
  assert.equal(change.shape, 'plain');
  assert.equal(change.settings[0].readOrExecuteOnly, true);
});

test('icacls 没有对象或带 /L 时只有确切命令能覆盖', () => {
  const noObject = firstOf('icacls /grant Users:R');
  assert.equal(noObject.objectIndeterminate, true);
  assert.equal(noObject.exactOnly, true);
  const links = firstOf('icacls D:\\Q\\proj /grant Users:R /L');
  assert.equal(links.exactOnly, true);
});

test('识别 icacls 重置、继承、属主与引用文件', () => {
  const reset = firstOf('icacls D:\\Q\\proj /reset');
  assert.deepEqual(reset.settings.map((setting) => setting.detail), ['reset']);
  const inherit = firstOf('icacls D:\\Q\\proj /inheritance:e');
  assert.equal(inherit.inheritance, true);
  const owner = firstOf('icacls D:\\Q\\proj /setowner Administrators');
  assert.equal(owner.settings[0].kind, 'owner');
  assert.equal(owner.settings[0].name, 'Administrators');
  const restore = firstOf('icacls D:\\Q\\proj /restore D:\\backup\\acl.txt');
  assert.deepEqual(restore.references, ['D:\\backup\\acl.txt']);
});

test('识别 takeown 与 cacls', () => {
  const takeown = firstOf('takeown /f D:\\logs /r /d y');
  assert.equal(takeown.recursive, true);
  assert.deepEqual(takeown.objects, ['D:\\logs']);
  const cacls = firstOf('cacls D:\\Q\\proj /g Users:F');
  assert.equal(cacls.shape, 'broad');
  assert.equal(cacls.settings[0].raw, 'Users:F');
});

test('识别闭集程序的等价拼写（§3 回归）', () => {
  // setfacl 的合并短选项、附着值与长选项等号写法。
  for (const command of ['setfacl -Rm u:alice:rwx /etc/secret', 'setfacl -dm u:alice:rwx /etc/secret', 'setfacl -mu:alice:rwx /etc/secret', 'setfacl --modify=u:alice:rwx /etc/secret']) {
    const change = firstOf(command);
    assert.equal(change.form, 'setfacl', command);
    assert.equal(change.settings[0].kind, 'acl-entry', command);
    assert.deepEqual(change.objects, ['/etc/secret'], command);
  }
  assert.equal(firstOf('setfacl -Rm u:alice:rwx /etc/secret').recursive, true);
  assert.equal(firstOf('setfacl --set=u::rwX,g::r /etc/secret').exactOnly, true);
  assert.equal(firstOf('setfacl --restore=/tmp/acl.bak').references.length, 1);

  // find 的多个 -exec 与包装内层都要进入识别。
  assert.equal(firstOf('find /etc -exec echo {} \\; -exec chmod 777 {} +').form, 'chmod');
  assert.equal(firstOf('find /etc -exec sudo chmod 777 {} +').objects[0], '/etc');
  assert.equal(firstOf('find /etc -exec sh -c "chmod 777 \\"$1\\"" _ {} \\;').form, 'chmod');

  // 管道与前缀的等价写法。
  for (const command of ['echo /etc/passwd | /usr/bin/xargs chmod 777', 'echo /etc/passwd | xargs -P 4 chmod 777', 'echo /etc/passwd | xargs -I{} chmod 777 {}', 'timeout --signal=KILL 10 chmod 777 /etc/x', 'sudo -D /etc chmod 777 shadow', 'sudo -C 3 chmod 777 /etc/x']) {
    assert.equal(firstOf(command).form, 'chmod', command);
  }
  assert.equal(firstOf('echo /etc/passwd | parallel -j 4 chmod 777').form, 'chmod');

  // PowerShell 赋值、子表达式、脚本块与包装参数前缀。
  assert.equal(firstOf('$r = icacls D:\\d /grant Users:F').form, 'icacls');
  assert.equal(firstOf('$null = Set-Acl D:\\d $acl').form, 'set-acl');
  assert.deepEqual(firstOf('echo $(chmod 777 /etc/x)').objects, ['/etc/x']);
  assert.deepEqual(firstOf('x=$(chmod 777 /etc/x)').objects, ['/etc/x']);
  assert.equal(firstOf('ForEach-Object {icacls D:\\d /grant Users:F}').settings[0].mask, 'F');
  assert.deepEqual(firstOf('pwsh -Command:"icacls D:\\d /grant Users:F"').objects, ['D:\\d']);
  assert.deepEqual(firstOf('pwsh -c:"icacls D:\\d /grant Users:F"').objects, ['D:\\d']);
  assert.deepEqual(firstOf('pwsh -File:D:\\skills\\diagnose-windows-sandbox-acl.ps1 -AllowRoot D:\\w').form, 'skill-acl');
});

test('识别 chown/chmod 位于模式之后的 -R 与 cacls 多项', () => {
  assert.equal(firstOf('chown root -R /srv/app').recursive, true);
  assert.equal(firstOf('chgrp staff -R /srv/app').recursive, true);
  assert.equal(firstOf('chmod 755 -R ./sub').recursive, true);
  assert.equal(firstOf('chmod +x -R ./sub').recursive, true);
  const multiple = firstOf('cacls D:\\dir /G Users:R Everyone:F');
  assert.deepEqual(multiple.settings.map((setting) => setting.raw), ['Users:R', 'Everyone:F']);
  const replace = firstOf('cacls D:\\dir /P Users:R Everyone:F');
  assert.deepEqual(replace.settings[0].entries, ['Users:R', 'Everyone:F']);
  assert.equal(firstOf('chmod 4755 /usr/local/bin/app').settings[0].hasSpecial, true);
});

test('识别 chmod 模式字与子句', () => {
  const mode = firstOf('chmod 755 /opt/tool');
  assert.equal(mode.shape, 'plain');
  assert.equal(mode.settings[0].kind, 'mode');
  assert.deepEqual(mode.settings[0].bits, ['r', 'x']);
  const write = firstOf('chmod g+w dist');
  assert.equal(write.shape, 'broad');
  const recursive = firstOf('chmod -R 777 build');
  assert.equal(recursive.recursive, true);
  const execute = firstOf('chmod +x scripts/build.sh');
  assert.equal(execute.shape, 'plain');
});

test('识别 chmod 特权位与认不出的写法', () => {
  const sticky = firstOf('chmod 1777 /srv/shared');
  assert.equal(sticky.shape, 'broad');
  const setuid = firstOf('chmod u+s /usr/local/bin/tool');
  assert.equal(setuid.shape, 'broad');
  const unknown = firstOf('chmod --reference=/etc/ref /srv/a');
  assert.equal(unknown.shape, 'broad');
  assert.deepEqual(unknown.references, ['/etc/ref']);
});

test('只可能收紧的 chmod 写法不进核对', () => {
  assert.equal(changesOf('chmod 600 secret.txt').length, 0);
  assert.equal(changesOf('chmod 700 private/').length, 0);
  assert.equal(changesOf('chmod g-w dist').length, 0);
  assert.equal(changesOf('chmod +t /srv/shared').length, 0);
  assert.equal(changesOf('chmod u+w own.txt').length, 0);
  assert.equal(changesOf('chmod g= dist').length, 0);
  const removeSticky = firstOf('chmod -t /srv/shared');
  assert.equal(removeSticky.shape, 'broad');
  const groupRead = firstOf('chmod g+r dist');
  assert.equal(groupRead.shape, 'plain');
});

test('识别 chown、chgrp 与 setfacl', () => {
  const chown = firstOf('chown dev /srv/shared');
  assert.equal(chown.settings[0].kind, 'owner');
  assert.equal(chown.settings[0].name, 'dev');
  const chgrp = firstOf('chgrp -R dev /srv/shared');
  assert.equal(chgrp.recursive, true);
  const setfacl = firstOf('setfacl -m u:dev:rw /srv/shared');
  assert.equal(setfacl.shape, 'broad');
  assert.equal(setfacl.settings[0].tag, 'u');
  const readOnly = firstOf('setfacl -m u:dev:r-x /srv/shared');
  assert.equal(readOnly.shape, 'plain');
});

test('识别 Set-Acl 与 .NET SetAccessControl：只有确切命令能覆盖', () => {
  const setAcl = firstOf('Set-Acl -Path D:\\Q\\proj -AclObject $acl');
  assert.equal(setAcl.exactOnly, true);
  assert.deepEqual(setAcl.objects, ['D:\\Q\\proj']);
  const dotnet = firstOf('[System.IO.Directory]::SetAccessControl("D:\\Q", $acl)');
  assert.equal(dotnet.form, 'dotnet-acl');
  assert.deepEqual(dotnet.objects, ['D:\\Q']);
  assert.equal(dotnet.exactOnly, true);
});

test('识别包装解释器内层；引号里的普通文字不算', () => {
  const wrapper = firstOf('powershell -Command "icacls D:\\Q /grant Users:R"');
  assert.equal(wrapper.form, 'icacls');
  assert.deepEqual(wrapper.objects, ['D:\\Q']);
  assert.equal(changesOf('echo "icacls D:\\Q /grant Users:F"').length, 0);
  assert.equal(changesOf('Write-Host "chmod 777 /tmp/x"').length, 0);
});

test('识别控制结构里的命令', () => {
  const then = firstOf('if [ -d build ]; then chmod -R 777 build; fi');
  assert.equal(then.form, 'chmod');
  assert.equal(then.recursive, true);
  const cmdIf = firstOf('if exist D:\\Q\\proj\\a.txt icacls D:\\Q\\proj /grant Users:F');
  assert.equal(cmdIf.form, 'icacls');
  const group = firstOf('(chmod +x build.sh)');
  assert.equal(group.form, 'chmod');
});

test('同一条命令文本里切换目录时相对对象不可定；绝对对象不受影响', () => {
  const relative = firstOf('cd D:\\other && icacls build /grant Users:F');
  assert.equal(relative.objectIndeterminate, true);
  assert.equal(relative.exactOnly, true);
  const absolute = firstOf('cd D:\\other && icacls D:\\Q\\build /grant Users:F');
  assert.equal(absolute.objectIndeterminate, false);
});

test('变量对象与通配符对象不可定', () => {
  const variable = firstOf('chmod 755 $target');
  assert.equal(variable.objectIndeterminate, true);
  const wildcard = firstOf('icacls D:\\Q\\* /grant Users:F');
  assert.equal(wildcard.objectIndeterminate, true);
});

test('技能脚本修复模式按完全控制识别；只读查询不识别', () => {
  const skill = firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -AllowRoot D:\\w');
  assert.equal(skill.form, 'skill-acl');
  assert.deepEqual(skill.objects, ['D:\\w']);
  const launched = firstOf('pwsh -File .\\scripts\\diagnose-windows-sandbox-acl.ps1 -Path D:\\w -AllowRoot D:\\w');
  assert.equal(launched.form, 'skill-acl');
  assert.deepEqual(launched.objects, ['D:\\w']);
  assert.equal(firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -Path D:\\w'), undefined);
  assert.equal(changesOf('icacls D:\\Q\\proj').length, 0);
  assert.equal(changesOf('Get-Acl D:\\Q\\proj').length, 0);
});

test('run_code 程序体里的 ACL 命令按需识别，默认不把脚本正文当命令', () => {
  const body = 'await tools.pwsh({ command: "icacls D:\\\\w /grant Users:F" })';
  assert.equal(inspectPermissionChange({ arguments: { code: body } }).changes.length, 0);
  const inspected = inspectPermissionChange({ arguments: { code: body } }, { includeCode: true });
  assert.equal(inspected.checked, true);
  assert.equal(inspected.changes.length, 1);
  assert.deepEqual(inspected.changes[0].objects, ['D:\\w']);
});

test('权限变更识别不抛错：参数缺失、奇怪形态原样返回', () => {
  assert.deepEqual(inspectPermissionChange(null), { checked: false, changes: [], notes: [] });
  assert.deepEqual(inspectPermissionChange({}).checked, false);
  assert.equal(changesOf('icacls').length, 0);
  assert.equal(changesOf('chmod').length, 0);
  const missingEntry = firstOf('icacls D:\\Q\\proj /grant');
  assert.equal(missingEntry.exactOnly, true);
});

test('确切命令比较用的 token 序列去掉 token 边缘引号', () => {
  const statements = permissionStatementTokens('执行 icacls D:\\Q\\proj /grant "Users:F" 后继续');
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0].tokens, ['执行', 'icacls', 'D:\\Q\\proj', '/grant', 'Users:F', '后继续']);
});

test('变量、~ 与通配符作对象时 Windows 权限程序同样不可定', () => {
  const variable = firstOf('icacls $env:TEMP\\x /grant Users:R');
  assert.deepEqual(variable.objects, ['$env:TEMP\\x']);
  assert.equal(variable.objectIndeterminate, true);
  assert.equal(variable.exactOnly, true);
  const quoted = firstOf('icacls "$f" /grant Users:R');
  assert.equal(quoted.objectIndeterminate, true);
  const tilde = firstOf('icacls ~/x /grant Users:R');
  assert.equal(tilde.objectIndeterminate, true);
  const broad = firstOf('icacls $dir /grant Users:F');
  assert.equal(broad.objectIndeterminate, true);
  assert.equal(broad.exactOnly, true);
  const reset = firstOf('icacls $p /reset');
  assert.equal(reset.objectIndeterminate, true);
  const owner = firstOf('icacls $p /setowner Administrators');
  assert.equal(owner.objectIndeterminate, true);
  const cacls = firstOf('cacls $dir /g Users:F');
  assert.equal(cacls.objectIndeterminate, true);
  const caclsWildcard = firstOf('cacls D:\\x\\* /g Users:F');
  assert.deepEqual(caclsWildcard.objects, ['D:\\x\\*']);
  assert.equal(caclsWildcard.objectIndeterminate, true);
  assert.equal(caclsWildcard.exactOnly, true);
  const takeownVariable = firstOf('takeown /f $log /r');
  assert.equal(takeownVariable.objectIndeterminate, true);
  assert.equal(takeownVariable.recursive, true);
  const takeownEnv = firstOf('takeown /f %TEMP% /r');
  assert.equal(takeownEnv.objectIndeterminate, true);
  const chmodHome = firstOf('chmod 755 ~/x');
  assert.equal(chmodHome.objectIndeterminate, true);
  assert.equal(chmodHome.exactOnly, true);
  const chmodTree = firstOf('chmod -R 755 ~');
  assert.equal(chmodTree.objectIndeterminate, true);
  assert.equal(chmodTree.recursive, true);
});

test('已在对照组里的变量、通配符与循环变量保持不可定', () => {
  for (const command of [
    'icacls %TEMP%\\x /grant Users:R',
    'icacls D:\\x\\* /grant Users:R',
    'icacls "D:\\x\\*" /grant Users:R',
    'chmod 755 $dir',
    'chown app $dir',
    'setfacl -m u:dev:rwx $dir',
  ]) {
    const change = firstOf(command);
    assert.equal(change.objectIndeterminate, true, command);
    assert.equal(change.exactOnly, true, command);
  }
  const posixLoop = firstOf('for f in *.conf; do chmod 664 "$f"; done');
  assert.equal(posixLoop.objectIndeterminate, true);
  const cmdLoop = firstOf('for /r D:\\w %i in (*) do icacls "%i" /grant Users:F');
  assert.equal(cmdLoop.objectIndeterminate, true);
});

test('技能脚本识别无歧义缩写与表外参数', () => {
  const abbreviated = firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -Path D:\\w\\x -Allow D:\\w');
  assert.equal(abbreviated.form, 'skill-acl');
  assert.deepEqual(abbreviated.objects, ['D:\\w']);
  assert.equal(abbreviated.objectIndeterminate, true);
  assert.equal(abbreviated.exactOnly, true);
  const variable = firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -Path D:\\w\\x -AllowRoot "$env:R"');
  assert.deepEqual(variable.objects, ['$env:R']);
  assert.equal(variable.objectIndeterminate, true);
  const unknown = firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -AllowRoot D:\\w -Fix');
  assert.equal(unknown.form, 'skill-acl');
  assert.equal(unknown.exactOnly, true);
  const literal = firstOf('.\\scripts\\diagnose-windows-sandbox-acl.ps1 -AllowRoot D:\\w');
  assert.deepEqual(literal.objects, ['D:\\w']);
  assert.equal(literal.objectIndeterminate, false);
  assert.equal(literal.exactOnly, false);
});

test('未登记的 icacls 开关单独出现也进核对', () => {
  const grantx = firstOf('icacls D:\\x /grantx');
  assert.equal(grantx.form, 'icacls');
  assert.deepEqual(grantx.objects, ['D:\\x']);
  assert.equal(grantx.exactOnly, true);
  const unknown = firstOf('icacls D:\\x /unknown');
  assert.deepEqual(unknown.objects, ['D:\\x']);
  assert.equal(unknown.exactOnly, true);
  assert.ok(unknown.notes.includes('icacls-unknown-switch:/unknown'));
});

test('icacls 只读与只可能收紧的开关不进核对', () => {
  for (const command of [
    'icacls D:\\x /verify',
    'icacls D:\\x /verify /T',
    'icacls D:\\x /findsid S-1-1-0',
    'icacls D:\\x /save acl.txt /t',
    'icacls D:\\x /deny Users:F',
  ]) {
    assert.equal(changesOf(command).length, 0, command);
  }
});

test('icacls 的 --% 不是对象', () => {
  const change = firstOf('icacls D:\\x --% /grant Users:R');
  assert.deepEqual(change.objects, ['D:\\x']);
  assert.equal(change.objectIndeterminate, false);
  assert.equal(change.exactOnly, false);
  assert.equal(change.settings[0].raw, 'Users:R');
});

test('icacls 括号掩码列表按位类解析，不当作继承标志', () => {
  const readList = firstOf('icacls D:\\Q\\proj /grant Users:(RD,RA,REA,RC)');
  assert.equal(readList.shape, 'plain');
  assert.deepEqual(readList.settings[0].classes, ['read']);
  assert.equal(readList.settings[0].readOrExecuteOnly, true);
  assert.deepEqual(readList.settings[0].flags, []);
  assert.equal(readList.inheritance, false);
  const write = firstOf('icacls D:\\Q\\proj /grant Users:(W)');
  assert.equal(write.shape, 'broad');
  assert.deepEqual(write.settings[0].classes, ['read', 'write']);
  const read = firstOf('icacls D:\\Q\\proj /grant Users:(R)');
  assert.equal(read.shape, 'plain');
  assert.deepEqual(read.settings[0].classes, ['read']);
  const common = firstOf('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T');
  assert.equal(common.inheritance, true);
  assert.equal(common.recursive, true);
  assert.deepEqual(common.settings[0].flags, ['OI', 'CI']);
  assert.deepEqual(common.settings[0].classes, ['full']);
});

test('重定向不参与权限识别', () => {
  const stderr = firstOf('icacls D:\\x /grant Users:F 2>&1');
  assert.deepEqual(stderr.objects, ['D:\\x']);
  assert.equal(stderr.exactOnly, false);
  assert.equal(stderr.settings[0].raw, 'Users:F');
  const output = firstOf('chmod 755 a > log');
  assert.deepEqual(output.objects, ['a']);
  assert.equal(output.exactOnly, false);
  const attached = firstOf('chmod 755 a>log');
  assert.deepEqual(attached.objects, ['a']);
  const numbered = firstOf('chmod 755 a 2> err.log');
  assert.deepEqual(numbered.objects, ['a']);
  const quoted = firstOf('chmod 755 "a>b"');
  assert.deepEqual(quoted.objects, ['a>b']);
});

test('run_code 字面量反转义不拆坏目录段', () => {
  const body = 'await tools.pwsh({ command: "icacls D:\\\\temp /grant Users:R" }); await tools.pwsh({ command: "icacls D:\\\\root /grant Users:R" }); await tools.pwsh({ command: "icacls D:\\\\proj\\\\node_modules /grant Users:R" });';
  const inspected = inspectPermissionChange({ arguments: { code: body } }, { includeCode: true });
  assert.deepEqual(inspected.changes.map((change) => change.objects[0]), [
    'D:\\temp',
    'D:\\root',
    'D:\\proj\\node_modules',
  ]);
  const templated = 'await tools.pwsh({ command: `icacls ${p} /grant Users:R` })';
  const variable = inspectPermissionChange({ arguments: { code: templated } }, { includeCode: true });
  assert.equal(variable.changes.length, 1);
  assert.equal(variable.changes[0].objectIndeterminate, true);
  assert.equal(variable.changes[0].exactOnly, true);
});

test('句首赋值、xargs、time 与目录切换别名', () => {
  const assignment = firstOf('FOO=1 chmod 777 a');
  assert.equal(assignment.form, 'chmod');
  assert.deepEqual(assignment.objects, ['a']);
  const xargs = firstOf('xargs chmod 777');
  assert.equal(xargs.form, 'chmod');
  assert.deepEqual(xargs.objects, []);
  assert.equal(xargs.objectIndeterminate, true);
  assert.equal(xargs.exactOnly, true);
  // 包装程序的选项不在已登记范围时，不能断定内层命令不会执行：后面有闭集权限程序就按
  // 不可定对象进核对，只认确切命令，不因为选项没解析而静默放过。
  const unparsedXargs = firstOf('xargs --unknown chmod 777');
  assert.equal(unparsedXargs.objectIndeterminate, true);
  assert.equal(unparsedXargs.exactOnly, true);
  assert.ok(unparsedXargs.notes.includes('indirect-option-unparsed'));
  const timeFormat = firstOf('time -f FMT chmod 777 /srv/a');
  assert.equal(timeFormat.form, 'chmod');
  assert.deepEqual(timeFormat.objects, ['/srv/a']);
  const unparsedTime = firstOf('time --unknown chmod 777 /srv/a');
  assert.equal(unparsedTime.objectIndeterminate, true);
  assert.equal(unparsedTime.exactOnly, true);
  assert.ok(unparsedTime.notes.includes('prefix-option-unparsed'));
  const timeout = firstOf('timeout -k 5 30 chmod 777 /srv/a');
  assert.deepEqual(timeout.objects, ['/srv/a']);
  const pushd = firstOf('pushd D:\\other; icacls build /grant Users:F');
  assert.equal(pushd.objectIndeterminate, true);
  assert.equal(pushd.exactOnly, true);
  const sl = firstOf('sl D:\\other; icacls build /grant Users:F');
  assert.equal(sl.objectIndeterminate, true);
  const popd = firstOf('popd; chmod 777 a');
  assert.equal(popd.objectIndeterminate, true);
});

test('setfacl 的 d: 前缀条目按默认条目解析', () => {
  const change = firstOf('setfacl -m d:o::r-x /srv/data');
  assert.equal(change.form, 'setfacl');
  assert.deepEqual(change.objects, ['/srv/data']);
  assert.equal(change.shape, 'broad');
  assert.equal(change.inheritance, true);
  assert.equal(change.settings[0].raw, 'd:o::r-x');
  assert.equal(change.settings[0].isDefault, true);
  assert.deepEqual(change.settings[0].classes, ['read', 'execute']);
});

/** 一条变更里各授予项或参数的原文。 */
const rawSettingsOf = (change) => change.settings.map((setting) => setting.raw ?? setting.name ?? setting.detail ?? setting.kind);

test('回归：包装程序的目录切换参数在整个选项串里找，命令标志的缩写不算目录切换', () => {
  // 目录切换可以写在任意一个选项之后，也可以用冒号绑定或附着写法；对象一律按不可定处理，
  // 只有确切命令能覆盖（设计 §5.2 怎样算被点名）。
  const switches = [
    'pwsh -NoProfile -wd D:\\other -c "icacls sub /grant Users:F"',
    'pwsh -WorkingDirectory:D:\\other -c "icacls sub /grant Users:F"',
    'pwsh -wd:D:\\other -c "icacls sub /grant Users:F"',
    'env -i -C /etc chmod 755 shadow',
    'env FOO=1 --chdir=/etc chmod 755 shadow',
    'wsl -d Ubuntu --cd /etc chmod 755 shadow',
    'sudo -u root -D /etc chmod 777 shadow',
    'sudo -D/etc chmod 777 shadow',
    'sudo -nD/etc chmod 777 shadow',
    'sudo -nD /etc chmod 777 shadow',
    'sudo -nDsub chmod 777 shadow',
    'sudo -nR /chroot chmod 777 shadow',
    'sudo -nR/chroot chmod 777 shadow',
    'sudo -uroot -D /etc chmod 777 shadow',
    'env --split-string="-C /etc chmod 755 shadow"',
  ];
  for (const command of switches) {
    const change = firstOf(command);
    assert.equal(change.objectIndeterminate, true, command);
    assert.equal(change.exactOnly, true, command);
  }
  // `-c` 是 PowerShell 命令标志的缩写，不是目录切换：相对对象照常按三维覆盖核对。
  for (const command of ['pwsh -c "icacls sub /grant Users:F"', 'pwsh -Command "icacls sub /grant Users:F"']) {
    const change = firstOf(command);
    assert.equal(change.objectIndeterminate, false, command);
    assert.equal(change.exactOnly, false, command);
    assert.deepEqual(change.objects, ['sub'], command);
  }
});

test('回归：find -exec 里写死的对象保留为核对对象，不被 find 的起始目录替换', () => {
  assert.deepEqual(firstOf('find /workspace -exec chmod 777 /etc/shadow \\;').objects, ['/etc/shadow']);
  // 既代入了 find 的对象，又另带了写死的对象：两者都是本次变更的对象。
  const mixed = firstOf('find /workspace -exec chmod 777 {} /etc/shadow \\;');
  assert.deepEqual(mixed.objects, ['/workspace', '/etc/shadow']);
  assert.equal(mixed.recursive, true);
  assert.deepEqual(firstOf('find /workspace -exec chown root /etc/shadow \\;').objects, ['/etc/shadow']);
});

test('回归：setfacl 的组合短选项与带值长选项、包装程序的附着短选项都进识别', () => {
  for (const command of ['setfacl -nm u:alice:rwx /etc/secret', 'setfacl -Lm u:alice:rwx /etc/secret', 'setfacl -Pm u:alice:rwx /etc/secret']) {
    const change = firstOf(command);
    assert.equal(change.form, 'setfacl', command);
    assert.deepEqual(change.objects, ['/etc/secret'], command);
    assert.deepEqual(rawSettingsOf(change), ['u:alice:rwx'], command);
  }
  // 条目写在文件里：设置无法从命令文本确认，只有确切命令能覆盖。
  for (const command of ['setfacl --modify-file=/tmp/a /etc/secret', 'setfacl --set-file=/tmp/a /etc/secret']) {
    const change = firstOf(command);
    assert.deepEqual(change.objects, ['/etc/secret'], command);
    assert.equal(change.exactOnly, true, command);
  }
  const removed = firstOf('setfacl --remove=u:alice /etc/secret');
  assert.deepEqual(removed.objects, ['/etc/secret']);
  assert.deepEqual(rawSettingsOf(removed), ['--remove=u:alice']);
  assert.equal(firstOf('setfacl -dm u:alice:rwx /etc/secret').inheritance, true);
  // 包装程序：附着短选项与合并短选项之后仍能找到内层命令；对象来自管道时不可定。
  for (const command of ['xargs -i chmod 777 {}', 'xargs -0r chmod 777', 'xargs -L1 chmod 777']) {
    const change = firstOf(command);
    assert.equal(change.form, 'chmod', command);
    assert.equal(change.objectIndeterminate, true, command);
    assert.equal(change.exactOnly, true, command);
  }
  const attached = firstOf('env -C/etc chmod 755 shadow');
  assert.deepEqual(attached.objects, ['shadow']);
  assert.equal(attached.objectIndeterminate, true);
  for (const command of ['env -uPATH chmod 777 /etc/x', 'env -S "chmod 777 /etc/x"', 'env -S"chmod 777 /etc/x"',
    'env --split-string="chmod 777 /etc/x"', 'env --split-string=\'chmod 777 /etc/x\'',
    'timeout -sKILL 10 chmod 777 /etc/x', 'nice -n10 chmod 777 /etc/x', 'sudo -nu root chmod 777 /etc/x',
    'sudo -uroot chmod 777 /etc/x', 'sudo -uuser chmod 777 /etc/x', 'sudo -uubuntu chmod 777 /etc/x',
    'sudo -groot chmod 777 /etc/x', 'sudo -H chmod 777 /etc/x']) {
    assert.deepEqual(firstOf(command).objects, ['/etc/x'], command);
  }
});

test('回归：子表达式、脚本块、无空格赋值与 PowerShell 参数前缀缩写里的权限变更进识别', () => {
  const cases = [
    ['echo $(sudo chmod 777 /etc/x)', 'chmod', ['/etc/x']],
    ['x=$(sudo chmod 777 /etc/x)', 'chmod', ['/etc/x']],
    ['ForEach-Object {pwsh -c "icacls D:\\d /grant Users:F"}', 'icacls', ['D:\\d']],
    ['echo $(find /etc -exec chmod 777 {} +)', 'chmod', ['/etc']],
    ['ForEach-Object {[System.IO.Directory]::SetAccessControl("D:\\d", $acl)}', 'dotnet-acl', ['D:\\d']],
    ['$r=icacls D:\\d /grant Users:F', 'icacls', ['D:\\d']],
    ['echo @(icacls D:\\d /grant Users:F)', 'icacls', ['D:\\d']],
    ['echo `chmod 777 /etc/x`', 'chmod', ['/etc/x']],
    ['echo "$(chmod 777 /etc/x)"', 'chmod', ['/etc/x']],
    ['echo $(chmod 777 /etc/x) done', 'chmod', ['/etc/x']],
    ['pwsh -co "icacls D:\\d /grant Users:F"', 'icacls', ['D:\\d']],
    ['pwsh -fil D:\\skills\\diagnose-windows-sandbox-acl.ps1 -AllowRoot D:\\w', 'skill-acl', ['D:\\w']],
  ];
  for (const [command, form, objects] of cases) {
    const change = firstOf(command);
    assert.equal(change.form, form, command);
    assert.deepEqual(change.objects, objects, command);
  }
  // 实例方法调用取不到对象：按不可定处理，只有确切命令能覆盖。
  for (const command of ['(Get-Item D:\\d).SetAccessControl($acl)', '[System.IO.FileInfo]::new("D:\\d").SetAccessControl($acl)']) {
    const change = firstOf(command);
    assert.equal(change.form, 'dotnet-acl', command);
    assert.equal(change.objectIndeterminate, true, command);
    assert.equal(change.exactOnly, true, command);
  }
  // `-File:` 后含空格的路径不拆开：技能脚本的对象不截断。
  const quoted = firstOf('pwsh -File:"D:\\my skills\\diagnose-windows-sandbox-acl.ps1" -AllowRoot "D:\\my dir\\w"');
  assert.equal(quoted.form, 'skill-acl');
  assert.deepEqual(quoted.objects, ['D:\\my dir\\w']);
  const bound = firstOf('pwsh -File:D:\\skills\\diagnose-windows-sandbox-acl.ps1 -AllowRoot "D:\\my dir\\w"');
  assert.deepEqual(bound.objects, ['D:\\my dir\\w']);
});

test('回归：chown --reference 的全部目标与 icacls /remove:d 的全部主体都进核对', () => {
  const both = firstOf('chown --reference=/ref /etc/a /etc/b');
  assert.deepEqual(both.objects, ['/etc/a', '/etc/b']);
  assert.deepEqual(rawSettingsOf(both), ['/ref']);
  assert.deepEqual(firstOf('chown --reference=/ref /etc/a').objects, ['/etc/a']);
  const removed = firstOf('icacls D:\\dir /remove:d Users Everyone');
  assert.deepEqual(removed.objects, ['D:\\dir']);
  assert.deepEqual(rawSettingsOf(removed), ['/remove:d Users', '/remove:d Everyone']);
});
