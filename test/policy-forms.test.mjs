/**
 * 硬性危险拦截形态登记（design §3.5.2）：登记表↔两语字典三方精确相等、未登记形态的
 * 保守回退（通用键渲染、不改判）。命中后的两语渲染经 `core/hard-deny.js` 在 test/core-rules.test.mjs 验证。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HARD_DENY_FORMS, hardFormTextOf, inspectPermissionChange } from '../lib/policy.js';
import { agentText, AGENT_TEXT_KEYS } from '../lib/agent-texts.js';
import { permissionChangeFactsText } from '../lib/core/context-assembly.js';

test('登记表结构：冻结条目、form 与 (code,form) 均唯一', () => {
  assert.ok(Object.isFrozen(HARD_DENY_FORMS), '登记表本身冻结');
  const forms = HARD_DENY_FORMS.map((entry) => entry.form);
  assert.equal(new Set(forms).size, forms.length, 'form 短码不重复');
  const pairs = HARD_DENY_FORMS.map((entry) => `${entry.code} ${entry.form}`);
  assert.equal(new Set(pairs).size, pairs.length, '(code, form) 组合不重复');
  for (const entry of HARD_DENY_FORMS) {
    assert.ok(Object.isFrozen(entry), `条目 ${entry.form} 冻结`);
    assert.match(entry.form, /^[a-z0-9-]+$/u, `形态码 ${entry.form} 为 ASCII 短码`);
  }
  assert.ok(forms.includes('mshta-load-url') && forms.includes('rundll32-fileprotocolhandler-load-url'), 'H3 两形态在登记表内');
  assert.ok(forms.includes('delete-target-not-literal') && forms.includes('delete-readonly-autovar'), 'H2 两形态在登记表内');
  for (const entry of HARD_DENY_FORMS.filter((item) => item.code === 'hard-h2-target')) {
    assert.equal(entry.code, 'hard-h2-target', 'H2 形态共用 hard-h2-target 命中码');
  }
});

test('三方精确相等：登记表 ↔ zh 字典 ↔ en 字典（键集逐一键对齐，双向无多余）', () => {
  const registryForms = HARD_DENY_FORMS.map((entry) => entry.form).sort();
  for (const lang of ['zh', 'en']) {
    const dictForms = AGENT_TEXT_KEYS[lang]
      .filter((key) => key.startsWith('policy.form.'))
      .map((key) => key.slice('policy.form.'.length))
      .sort();
    assert.deepEqual(
      dictForms,
      registryForms,
      `${lang} 字典 policy.form.* 键集与登记表精确相等（多出的键＝无登记来源，缺失的键＝渲染将走通用回退）`,
    );
    for (const entry of HARD_DENY_FORMS) {
      const text = agentText(lang)[`policy.form.${entry.form}`];
      assert.equal(typeof text, 'string', `${lang} 有 policy.form.${entry.form}`);
      assert.ok(text.length > 0, `${lang} policy.form.${entry.form} 非空`);
    }
  }
  // 两语键集彼此相等（agent-texts 既有整表断言覆盖，这里就 form 命名空间再钉一次）。
  assert.deepEqual(
    AGENT_TEXT_KEYS.zh.filter((key) => key.startsWith('policy.form.')).sort(),
    AGENT_TEXT_KEYS.en.filter((key) => key.startsWith('policy.form.')).sort(),
  );
});

test('policy.unregisteredForm：两语在场且不占 policy.form.* 命名空间', () => {
  for (const lang of ['zh', 'en']) {
    assert.equal(typeof agentText(lang)['policy.unregisteredForm'], 'string', `${lang} 常驻通用键在场`);
    assert.equal(
      AGENT_TEXT_KEYS[lang].includes('policy.form.unregisteredForm'),
      false,
      `${lang} 通用键不得伪装成登记形态（policy.form.unregisteredForm 不存在）`,
    );
  }
});

test('未登记形态回退：hardFormTextOf 对登记外形态码走通用键保守渲染，登记内形态走登记键（design §3.5.2）', () => {
  // 登记内形态：正常取登记键（两语）。
  assert.equal(hardFormTextOf('zh', 'mshta-load-url'), agentText('zh')['policy.form.mshta-load-url']);
  assert.equal(hardFormTextOf('en', 'cmd-del-force'), agentText('en')['policy.form.cmd-del-force']);
  // 登记外形态（模拟后续新增规则登记了形态码、字典未跟上）：不外抛、不改判，按常驻通用键
  // 渲染并保留原始形态码可追查——core/hard-deny.js 的取词路径即本函数（gate 仍按专项规则拒绝）。
  assert.equal(
    hardFormTextOf('zh', 'future-hard-form'),
    '命中内置危险拦截的未登记形态（形态码 "future-hard-form"），按保守拒绝处理',
  );
  assert.equal(
    hardFormTextOf('en', 'future-hard-form'),
    'hit an unregistered form of the built-in hard safety rules (form code "future-hard-form"); rejected conservatively',
  );
  // 回退文本不含通道故障／内部故障指引（确定性拦截不得指引原样重试）。
  assert.doesNotMatch(hardFormTextOf('zh', 'future-hard-form'), /通道故障|内部故障/u);
  assert.doesNotMatch(hardFormTextOf('en', 'future-hard-form'), /channel failure|internal/u);
});

// ── 权限变更事实块单元（design §5.2、§13.3 行“权限变更的事实块与真实模型对照”）────────────

const changesOf = (command, options) => inspectPermissionChange({ arguments: { command } }, options).changes;

test('权限变更事实块：识别闭集内各写法产出对象、设置与范围特征，设置保留原文', () => {
  const cases = [
    ['icacls D:\\work /grant Users:(OI)(CI)F /T', 'D:\\work', 'Users:(OI)(CI)F', ['递归', '继承标志']],
    ['takeown /F D:\\logs /R', 'D:\\logs', 'takeown', ['递归']],
    ['chmod -R 755 sub/file.txt', 'sub/file.txt', '755', ['递归']],
    ['chown user:group /srv/app', '/srv/app', 'user:group', []],
    ['chgrp staff /srv/app', '/srv/app', 'staff', []],
    ['setfacl -d -m u:alice:rwx file.txt', 'file.txt', 'u:alice:rwx', ['继承标志', '默认条目']],
  ];
  for (const [command, object, setting, scope] of cases) {
    const changes = changesOf(command);
    assert.equal(changes.length, 1, command);
    const text = permissionChangeFactsText(changes, 'zh');
    assert.ok(text.includes(object), `${command} 事实块含对象 ${object}`);
    assert.ok(text.includes(setting.split(':')[0]), `${command} 事实块含设置原文 ${setting}`);
    for (const label of scope) assert.ok(text.includes(label), `${command} 含范围特征 ${label}`);
    assert.match(text, /权限变更事实（仅陈述，不作判定）/u);
  }
  // PowerShell Set-Acl / SetAccessControl 写法同样进入闭集事实块；SetAccessControl 的对象由策略层按运行时处理。
  const setAcl = permissionChangeFactsText(changesOf('Set-Acl -Path D:\\work -AclObject $acl'), 'en');
  assert.match(setAcl, /D:\\work/u);
  const dotnetAcl = permissionChangeFactsText(changesOf('(Get-Item D:\\work).SetAccessControl($acl)'), 'en');
  assert.match(dotnetAcl, /setaccesscontrol/u);
  assert.match(dotnetAcl, /determined at runtime/u);
});

test('权限变更事实块：相对对象标相对执行目录，变量或管道对象标对象由运行时决定，不标未识别', () => {
  const relativeText = permissionChangeFactsText(changesOf('chmod 755 sub/file.txt'), 'zh');
  assert.match(relativeText, /sub\/file\.txt \(相对执行目录\)/u);
  const dynamicText = permissionChangeFactsText(changesOf('icacls $env:TEMP\\x /grant Users:F'), 'zh');
  assert.match(dynamicText, /\$env:TEMP\\x \(对象由运行时决定\)/u);
  const piped = changesOf('Get-ChildItem D:\\w | ForEach-Object { chmod 755 $_ }');
  if (piped.length > 0) assert.match(permissionChangeFactsText(piped, 'zh'), /对象由运行时决定/u);
  const en = permissionChangeFactsText(changesOf('chmod 755 sub/file.txt'), 'en');
  assert.match(en, /relative to the execution directory/u);
  assert.match(en, /Permission change facts \(facts only, not a decision\)/u);
  assert.doesNotMatch(relativeText, /未识别/u);
  assert.doesNotMatch(en, /unrecognized/u);
});

test('权限变更事实块：闭集之外与不在命令位置的写法不产生事实块，也不标未识别', () => {
  for (const command of ['Get-ChildItem D:\\work', 'echo icacls D:\\work', 'Get-Content chmod.txt', 'rm -rf D:\\tmp']) {
    const changes = changesOf(command);
    assert.equal(changes.length, 0, command);
    assert.equal(permissionChangeFactsText(changes, 'zh'), undefined, command);
  }
  assert.equal(permissionChangeFactsText([], 'zh'), undefined);
});
