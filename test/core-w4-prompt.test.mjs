import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createPolicyStore, POLICY_MARKERS } from '../lib/core/policy-files.js';
import { buildMaterialsMessage, buildSystemPrompt, interpreterHintText, PROMPT_SECTION_IDS, REVIEW_TOOL_DEFINITIONS } from '../lib/core/prompt.js';
import { interpreterHintOf } from '../lib/core/interpreter-hints.js';
import { SAFETY_REFUSAL_EN, SAFETY_REFUSAL_ZH } from '../lib/core/review-texts.js';

const fullPolicy = (language) => readFileSync(new URL(`../policy/${language}.md`, import.meta.url), 'utf8');

function storeWith(contents) {
  const warnings = [];
  const store = createPolicyStore({
    readFile: (language) => {
      const value = contents[language];
      if (value instanceof Error) throw value;
      return value;
    },
    log: { warn: (line) => warnings.push(line) },
    now: () => 1,
  });
  return { store, warnings };
}

test('随包策略：两语文件完整、六类标记齐全、摘要不同', () => {
  const { store, warnings } = storeWith({ zh: fullPolicy('zh'), en: fullPolicy('en') });
  const zh = store.load('zh');
  const en = store.load('en');
  assert.equal(zh.status, 'applied');
  assert.equal(en.status, 'applied');
  assert.notEqual(zh.digest, en.digest);
  for (const marker of POLICY_MARKERS.zh) assert.ok(zh.text.includes(marker), `zh 缺少 ${marker}`);
  for (const marker of POLICY_MARKERS.en) assert.ok(en.text.includes(marker), `en 缺少 ${marker}`);
  assert.deepEqual(warnings, []);
});

test('随包策略：缺失/空/不完整/读取失败降级，reload 后重试', () => {
  const cases = [
    { contents: { zh: Object.assign(new Error('missing'), { code: 'ENOENT' }) }, status: 'missing' },
    { contents: { zh: '' }, status: 'empty' },
    { contents: { zh: '# 随包审查策略\n\n## 敏感外发\n内容' }, status: 'incomplete' },
    { contents: { zh: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }, status: 'read-failed' },
  ];
  for (const entry of cases) {
    const { store, warnings } = storeWith(entry.contents);
    const result = store.load('zh');
    assert.equal(result.status, entry.status);
    assert.equal(warnings.length, 1);
    // 同一状态不重复刷日志；reload 后重新读取。
    store.load('zh');
    assert.equal(warnings.length, 1);
    store.reload();
    const after = store.load('zh');
    assert.equal(after.status, entry.status);
  }
  const mutable = { zh: '# 不完整' };
  const reloadStore = createPolicyStore({ readFile: (language) => mutable[language] ?? '', now: () => 1 });
  assert.equal(reloadStore.load('zh').status, 'incomplete');
  mutable.zh = fullPolicy('zh');
  assert.equal(reloadStore.load('zh').status, 'incomplete', '未重载时沿用缓存');
  reloadStore.reload();
  assert.equal(reloadStore.load('zh').status, 'applied', '重载后重新读取');
});

test('两语系统提示：节顺序一致、工具清单齐全、安全拒绝原文与 H1—H3 说明在场', () => {
  const { store } = storeWith({ zh: fullPolicy('zh'), en: fullPolicy('en') });
  const toolNames = REVIEW_TOOL_DEFINITIONS.map((definition) => definition.name);
  assert.deepEqual(toolNames, ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files', 'history_search', 'history_page']);
  const zh = buildSystemPrompt({ language: 'zh', policy: store.load('zh') });
  const en = buildSystemPrompt({ language: 'en', policy: store.load('en') });
  assert.deepEqual(zh.sections.map((section) => section.id), [...PROMPT_SECTION_IDS]);
  assert.deepEqual(en.sections.map((section) => section.id), [...PROMPT_SECTION_IDS]);
  assert.equal(zh.sections.length, en.sections.length);
  for (const name of toolNames) {
    assert.ok(zh.text.includes(name), `zh 提示缺少工具 ${name}`);
    assert.ok(en.text.includes(name), `en 提示缺少工具 ${name}`);
  }
  assert.ok(zh.text.includes('H1—H3'));
  assert.ok(en.text.includes('H1-H3'));
  assert.ok(en.text.includes(SAFETY_REFUSAL_EN), '英文安全拒绝必须逐字保留');
  assert.ok(zh.text.includes(SAFETY_REFUSAL_ZH));
  assert.ok(zh.text.includes('只按基础风险分级') === false, '策略已应用时不应带降级句');
  assert.ok(zh.text.includes('敏感外发') && en.text.includes('Sensitive external transmission'));
  assert.match(en.text, /Do not execute or request execution of commands/u);
  assert.match(zh.text, /不得执行或请求执行命令/u);
  assert.match(en.text, /sandbox_permissions/u);
  assert.match(zh.text, /sandbox_permissions/u);
  assert.equal(zh.interpreterHint, undefined);
});

test('两语系统提示：策略缺失/不完整时明确降级，且不阻断基础提示', () => {
  for (const language of ['zh', 'en']) {
    const degraded = buildSystemPrompt({ language, policy: { status: 'incomplete', missing: [POLICY_MARKERS[language][0]] } });
    const marker = language === 'zh' ? '仅按基础风险分级执行' : 'Only the base risk grading applies';
    assert.ok(degraded.text.includes(marker));
    assert.ok(degraded.text.includes(language === 'zh' ? '未应用' : 'not applied'));
    assert.equal(buildSystemPrompt({ language, policy: { status: 'missing' } }).sections.length, PROMPT_SECTION_IDS.length);
  }
});

test('解释器提醒：按实际执行解释器分类，非 shell 与未知不伪造', () => {
  const cases = [
    [{ toolName: 'pwsh', arguments: { command: 'Get-Date' } }, 'powershell'],
    [{ toolName: 'pwsh', arguments: { command: 'cmd /c dir' } }, 'cmd'],
    [{ toolName: 'pwsh', arguments: { command: 'bash -c "rm a"' } }, 'posix'],
    [{ toolName: 'pwsh', arguments: { command: 'python -c "print(1)"' } }, 'neutral'],
    [{ toolName: 'pwsh', arguments: {} }, 'neutral'],
    [{ toolName: 'bash', arguments: { command: 'rm a' } }, 'posix'],
    [{ toolName: 'cmd', arguments: { command: 'dir' } }, 'cmd'],
    [{ toolName: 'pwsh', arguments: { command: 'pwsh -Command "cmd /c x"' } }, 'cmd'],
    [{ toolName: 'write', arguments: { file_path: 'a.txt' } }, undefined],
    [{ toolName: 'fancytool', arguments: { command: 'do things' } }, 'neutral'],
    [{ toolName: 'fancytool', arguments: { path: 'a.txt' } }, undefined],
    [{ toolName: 'pwsh', argumentsUnparsed: true, arguments: { raw: 'Get-Date' } }, 'powershell'],
  ];
  for (const [binding, expected] of cases) {
    assert.equal(interpreterHintOf(binding), expected, `${JSON.stringify(binding)} 应为 ${expected}`);
  }
});

test('解释器提醒：开关打开时仅追加在提示末尾，其余内容逐字不变', () => {
  const { store } = storeWith({ zh: fullPolicy('zh'), en: fullPolicy('en') });
  for (const language of ['zh', 'en']) {
    const base = buildSystemPrompt({ language, policy: store.load(language) });
    for (const key of ['powershell', 'cmd', 'posix', 'neutral']) {
      const withHint = buildSystemPrompt({ language, policy: store.load(language), interpreterHint: key });
      assert.equal(withHint.sections.at(-1).id, 'interpreter');
      assert.ok(withHint.text.startsWith(base.text), `${language}/${key} 只追加在末尾`);
      assert.ok(withHint.text.includes(interpreterHintText(language, key)));
      assert.ok(withHint.text.indexOf(interpreterHintText(language, key)) > withHint.text.length - 1200);
    }
  }
});

test('材料消息：由 W2 renderMaterials 生成来源标签、动作块与状态块', () => {
  const materials = {
    sessionId: 's1',
    blocks: [{ category: 'user-authority', sessionId: 's1', seq: 1, type: 'user/message', sourceKind: 'user', role: 'current', obtainedBy: 'window', text: 'do the task' }],
    action: { sessionId: 's1', text: '<tool name="pwsh" />' },
    materialStatus: { sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, cwdKnown: true, omissions: [], readFailures: [], notes: [], unknownSources: 0 },
  };
  for (const language of ['zh', 'en']) {
    const message = buildMaterialsMessage(materials, language);
    assert.ok(message.includes('user-authority'));
    assert.ok(message.includes('do the task'));
    assert.ok(message.includes('<action'));
    assert.ok(message.includes(language === 'zh' ? '【材料状态】' : '[Material status]'));
  }
});
