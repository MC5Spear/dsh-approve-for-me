import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createPolicyStore, POLICY_MARKERS } from '../lib/core/policy-files.js';
import { buildMaterialsMessage, buildSystemPrompt, interpreterHintText, PROMPT_SECTION_IDS, REVIEW_TOOL_DEFINITIONS } from '../lib/core/prompt.js';
import { createReviewTools } from '../lib/core/review-tools.js';
import { interpreterHintOf } from '../lib/core/interpreter-hints.js';
import { SAFETY_REFUSAL_EN, SAFETY_REFUSAL_ZH, reviewTimeHint } from '../lib/core/review-texts.js';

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
  assert.deepEqual(toolNames, ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files', 'process_list', 'history_search', 'history_page', 'action_arguments']);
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

test('ISS-611 工具清单：action_arguments 计入总数、两语各有标签、顺序与 review-tools 注册一致', () => {
  const { store } = storeWith({ zh: fullPolicy('zh'), en: fullPolicy('en') });
  const listed = REVIEW_TOOL_DEFINITIONS.map((definition) => definition.name);
  const registered = createReviewTools({ language: 'zh' }).definitions.map((definition) => definition.name);
  assert.equal(listed.length, 9, '工具总数应为 9');
  assert.deepEqual(listed, registered, '定义清单顺序须与 review-tools.js 实际注册顺序一致');
  assert.equal(listed.at(-1), 'action_arguments');
  const zh = buildSystemPrompt({ language: 'zh', policy: store.load('zh') });
  const en = buildSystemPrompt({ language: 'en', policy: store.load('en') });
  // 标签逐字渲染在工具行的冒号后；中文提示若缺标签会回退到英文 description，故直接核对整行。
  assert.ok(zh.text.includes('- action_arguments(offset?, maxChars?): 按字符偏移读取本次动作的参数全文，可分段续读'));
  assert.ok(en.text.includes('- action_arguments(offset?, maxChars?): read this action\'s full arguments from a character offset, continuing across calls'));
  assert.equal(zh.text.includes('Read the serialized arguments of the action under review'), false, '中文提示不得回退英文说明');
  assert.equal(zh.text.split('action_arguments(').length - 1, 1, '中文提示每条工具只列一行');
  assert.equal(en.text.split('action_arguments(').length - 1, 1, '英文提示每条工具只列一行');
  assert.ok(zh.text.includes('- process_list(pid?, match?): 只读列出匹配的本机进程（pid、名称／映像路径、启动时间）'), 'D4：进程只读视图计入中文工具清单，不含命令行参数');
  assert.ok(en.text.includes('- process_list(pid?, match?): list matching local processes read-only (pid, name/image path, start time)'), 'D4：进程只读视图计入英文工具清单，不含命令行参数');
  // ISS-625：Git 查询已从调查工具集移除，提示里不再列出，也不再把它描述为可用视图。
  assert.equal(zh.text.includes('git_query'), false, '中文提示不再列出 git_query');
  assert.equal(en.text.includes('git_query'), false, '英文提示不再列出 git_query');
  assert.match(zh.text, /本插件不提供 Git 仓库查询/u, '中文调查段说明缺的仓库事实按缺项报告');
  assert.match(en.text, /provides no Git repository query/u, '英文调查段说明缺的仓库事实按缺项报告');
  assert.match(zh.text, /不读取或返回进程的命令行/u, '中文调查段写明进程视图不读取也不返回命令行');
  assert.match(en.text, /does not read or return process command lines/u, '英文调查段写明进程视图不读取也不返回命令行');
  assert.equal(zh.text.includes('Read-only view of local processes'), false, '新工具的中文提示不得回退英文说明');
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

test('ISS-602 模型时间提示：两语逐字取自需求 §6.4.6 copy-notify，整秒、已用+剩余=总时限、剩余钳制到 [0, 总时限]', () => {
  // 需求原文（docs/requirements.md §6.4.6「发给审查模型，每次调用前替换上一行」）：
  //   本次自动审查：已用 {elapsed} 秒，剩余约 {remaining} 秒，总时限 {total} 秒。
  //   This review: {elapsed} s elapsed, about {remaining} s remaining, {total} s total.
  assert.equal(reviewTimeHint('zh', { remainingMs: 180000, totalMs: 180000 }), '本次自动审查：已用 0 秒，剩余约 180 秒，总时限 180 秒。');
  assert.equal(reviewTimeHint('en', { remainingMs: 180000, totalMs: 180000 }), 'This review: 0 s elapsed, about 180 s remaining, 180 s total.');
  assert.equal(reviewTimeHint('zh', { remainingMs: 90000, totalMs: 180000 }), '本次自动审查：已用 90 秒，剩余约 90 秒，总时限 180 秒。');
  assert.equal(reviewTimeHint('en', { remainingMs: 90000, totalMs: 180000 }), 'This review: 90 s elapsed, about 90 s remaining, 180 s total.');
  assert.equal(reviewTimeHint('zh', { remainingMs: 1400, totalMs: 180000 }), '本次自动审查：已用 179 秒，剩余约 1 秒，总时限 180 秒。');
  // 剩余按毫秒四舍五入到整秒（.5 向上）；已用由同一读数导出，二者之和恒等于总时限，不会各自取整后差一秒。
  assert.equal(reviewTimeHint('en', { remainingMs: 90500, totalMs: 180000 }), 'This review: 89 s elapsed, about 91 s remaining, 180 s total.');
  assert.equal(reviewTimeHint('en', { remainingMs: 89400, totalMs: 180000 }), 'This review: 91 s elapsed, about 89 s remaining, 180 s total.');
  const timing = { remainingMs: 7499, totalMs: 180000 };
  const zh = reviewTimeHint('zh', timing);
  const en = reviewTimeHint('en', timing);
  assert.equal(zh, '本次自动审查：已用 173 秒，剩余约 7 秒，总时限 180 秒。');
  assert.equal(en, 'This review: 173 s elapsed, about 7 s remaining, 180 s total.');
  // 超出预算（竞态下剩余为 0 或负）时钳制为剩余 0，不出现负数；已用不超过总时限。
  assert.equal(reviewTimeHint('en', { remainingMs: 0, totalMs: 180000 }), 'This review: 180 s elapsed, about 0 s remaining, 180 s total.');
  assert.equal(reviewTimeHint('zh', { remainingMs: -400, totalMs: 180000 }), '本次自动审查：已用 180 秒，剩余约 0 秒，总时限 180 秒。');
  // 单次提示只占一行；提示与人工倒计时无关，不含「等待人工」等措辞。
  assert.equal(reviewTimeHint('en', timing).includes('\n'), false);
  assert.doesNotMatch(reviewTimeHint('en', timing), /waiting for a human|remaining\) to decide/u);
});
