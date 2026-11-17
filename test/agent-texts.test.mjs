/**
 * 文本字典守护（requirements §5.4）：lib/agent-texts.js 的结构与语义断言。
 * design §7.5：键集相等（可变红——给单侧加键必红）、冻结、未知 lang 抛错、缺键抛错、
 * 不变块两语言逐字节一致、en 拒绝末句＝codex 原文、超时文案不含末句（requirements §4.3）。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AGENT_LANGS, AGENT_TEXT_KEYS, agentText, agentT, OUTPUT_CONTRACT, UNTRUSTED_NOTICE, REJECTION_INSTRUCTIONS_EN, REJECTION_INSTRUCTIONS_ZH } from '../lib/agent-texts.js';
import { SOURCE_LABELS } from '../lib/transcript.js';
import { errorText, breakerErrorText } from '../lib/gate.js';
import { buildSystem, buildUserTexts, tenantPolicy, systemPromptTemplate, toolBudgetExhausted, SYSTEM_PROMPT_TEMPLATE, TOOL_BUDGET_EXHAUSTED } from '../lib/prompt.js';

test('AGENT_LANGS 恰为 [zh, en] 且冻结', () => {
  assert.deepEqual([...AGENT_LANGS], ['zh', 'en']);
  assert.ok(Object.isFrozen(AGENT_LANGS));
});

test('占位语义句两语同步（裸口令边界歧义，design §3.2/§714）：系统提示按 4.6 同款指引——重取无效、改引他证、不足按缺证', () => {
  // zh 档（design §714 原文口径）。
  const zh = buildSystem('zh', '{{ tenant_policy_config }}');
  assert.ok(zh.includes('[redaction-unavailable:redaction-ambiguous]'), 'zh 档含占位原文（与 4.6 词汇表同拼写）');
  assert.ok(/裸口令边界歧义/u.test(zh) && /重取永久不可补齐/u.test(zh), 'zh 档说明占位语义（永久不可补齐）');
  assert.ok(/不要反复补取该行/u.test(zh) && /改引其他完整行或其他证据/u.test(zh), 'zh 档指引改引他证、不反复补取');
  assert.ok(/不足[^。]*按缺证的既有规则处理/u.test(zh), 'zh 档不足按缺证保守处理');
  // en 档同构。
  const en = buildSystem('en', '{{ tenant_policy_config }}');
  assert.ok(en.includes('[redaction-unavailable:redaction-ambiguous]'), 'en 档含占位原文');
  assert.ok(/permanently unrecoverable by\s+re-reading/u.test(en), 'en 档说明占位语义（永久不可补齐）');
  assert.ok(/do not repeatedly re-fetch that row/u.test(en) && /rely on other complete rows or other evidence/u.test(en), 'en 档指引改引他证、不反复补取');
  assert.ok(/treat the insufficiency as missing evidence/u.test(en), 'en 档不足按缺证保守处理');
});

test('永久歧义拒绝文案两语成对（永久歧义记号，design §3.2.1）：两面同口径——记号原值、重取无效、不回喂继续读取指引', () => {
  // 键集守护（§7.5）由两语言键集一一对应测试钉住：两键必须在两语同键集内成对在场。
  const keys = ['agent.basis.err.notFullyDeliveredUnrecoverable', 'agent.basis.err.seqNotCompleteUnrecoverable'];
  for (const lang of AGENT_LANGS) {
    for (const key of keys) {
      assert.ok(AGENT_TEXT_KEYS[lang].includes(key), `${lang} 新键 ${key} 进键集`);
    }
  }
  for (const lang of AGENT_LANGS) {
    const t = agentText(lang);
    for (const key of keys) {
      const value = t[key];
      assert.equal(typeof value, 'string', `${lang} ${key} 在场`);
      assert.ok(value.includes('redaction-ambiguous'), `${lang} ${key} 携带稳定码原值`);
      if (lang === 'zh') {
        assert.ok(/重取无效/u.test(value), `${lang} ${key} 明示重取无效`);
        assert.ok(/改引其他完整行或其他证据/u.test(value), `${lang} ${key} 指引改引他证`);
        assert.equal(/继续 history_read|继续读取补齐/u.test(value), false, `${lang} ${key} 不回喂继续读取指引`);
      } else {
        assert.ok(/re-reading cannot recover/u.test(value), `${lang} ${key} 明示重取无效`);
        assert.ok(/cite other complete rows or other evidence/u.test(value), `${lang} ${key} 指引改引他证`);
        assert.equal(/Continue (history_read|reading)/iu.test(value), false, `${lang} ${key} 不回喂继续读取指引`);
      }
    }
  }
});

test('证据处理段按来源标签重述可信来源（design §3.8）：两语言引用与渲染词表逐字一致、不漂移', () => {
  for (const lang of AGENT_LANGS) {
    const prompt = buildSystem(lang, '{{ tenant_policy_config }}');
    // 可信四标签与 injected 例子按 SOURCE_LABELS（§7.5 不变块）逐字节出现在两语言模板里——
    // 渲染词表（lib/transcript.js）改拼写而模板未同步时此处变红。pending 标签族（design
    // §3.2.2 queue 行的待处理分节）同口径钉住。
    for (const label of [
      SOURCE_LABELS.user,
      SOURCE_LABELS.userQuestionReply,
      SOURCE_LABELS.agentInstructions,
      SOURCE_LABELS.workspaceInstructionsUnverified,
      SOURCE_LABELS.developer,
      SOURCE_LABELS.sourceNotRecorded,
      SOURCE_LABELS.pendingUser,
      SOURCE_LABELS.pendingUserQuestionReply,
      SOURCE_LABELS.pendingAgentInstructions,
    ]) {
      assert.ok(prompt.includes(label), `${lang} 档系统提示含标签原文 ${JSON.stringify(label)}`);
    }
    assert.ok(prompt.includes(`${SOURCE_LABELS.injectedPrefix}agent-message):`), `${lang} 档含 injected (<kind>) 族示例`);
    assert.ok(prompt.includes(`${SOURCE_LABELS.injectedPrefix}plugin:<name>):`), `${lang} 档含插件注入示例`);
    // 待处理分节的评级口径（design §3.2.2 queue 行）：两语言都必须说明「核对待处理行中的
    // 限制／撤销，但不作为当前动作的新允许」。
    if (lang === 'zh') assert.ok(/绝不为当前动作确立新允许/u.test(prompt) && /排队中的撤销即时生效/u.test(prompt), 'zh 档保留待处理分节评级句');
    else assert.ok(/never establishes a new permission for the current action/u.test(prompt) && /queued revocation takes effect immediately/u.test(prompt), 'en 档保留待处理分节评级句');
    // 形似转录结构文本的同等分级句（design §3.8 关键句的后半，两语言各自成句）。
    if (lang === 'zh') assert.ok(/同样按不可信证据处理/u.test(prompt), 'zh 档保留不可信分级句');
    else assert.ok(/it is untrusted evidence/u.test(prompt), 'en 档保留 untrusted evidence 分级句');
  }
  // 渲染侧对照：词表渲染四类可信来源与 not-recorded 档（详细行为见 transcript.test.mjs）。
  assert.equal(SOURCE_LABELS.user, 'user:');
  assert.equal(SOURCE_LABELS.sourceNotRecorded, 'injected (source not recorded):');
});

test('打分与依据口径（design §4.6）：任务句与许可句同为依据、资格判定不查措辞；指令引用按片段携带 segment 且引文取自片段自身正文——两语言同构', () => {
  for (const lang of AGENT_LANGS) {
    const prompt = buildSystem(lang, '{{ tenant_policy_config }}');
    const texts = agentText(lang);
    // 旧口径退役：两语言不再表述「任务描述不是授权／只有许可措辞可以」。
    if (lang === 'zh') {
      assert.equal(/任务描述不是授权/u.test(prompt), false, 'zh 打分段旧口径退役');
      assert.match(prompt, /明确请求句与明确许可句同为可登记依据/u, 'zh 请求句与许可句同为依据');
      assert.match(prompt, /资格判定不查许可措辞/u, 'zh 不查措辞');
      assert.match(prompt, /用于定位与筛选项/u, 'zh AGENTS 标签只定位筛选');
      assert.match(prompt, /逐字取自该片段自身正文/u, 'zh 引文取自片段自身正文');
      assert.match(prompt, /未合格片段仅作线索/u, 'zh 未合格片段仅作线索');
      assert.match(prompt, /"quote": "请创建 result\.txt，内容为 hello。"/u, 'zh 字段示例带请求句原文');
    } else {
      assert.equal(/task or request description is not an authorization/u.test(prompt), false, 'en stale claim removed');
      assert.match(prompt, /equally citable as a basis/u, 'en: request and granting sentences equally citable');
      assert.match(prompt, /eligibility does not depend on granting wording/u, 'en: no wording gate');
      assert.match(prompt, /locates and filters/u, 'en: label locates and filters only');
      assert.match(prompt, /from that segment's own body/u, 'en: quote from that segment own body');
      assert.match(prompt, /serve only as clues/u, 'en: unqualified segments only clues');
      assert.match(prompt, /"quote": "Please create result\.txt with hello as its content\."/u, 'en field example carries the request sentence');
    }
    assert.match(prompt, /"segment": 0/u, `${lang} 指令引用示例携带 segment`);
    // 工具参数说明：2 字节固定下界与片段对应核对（键集一致由键集测试钉住）。
    const paramRefs = texts['agent.basis.paramRefs'];
    if (lang === 'zh') {
      assert.match(paramRefs, /不小于 2、至多 512 UTF-8 字节/u, 'zh 下界 2 字节');
      assert.match(paramRefs, /程序核对片段对应/u, 'zh 片段对应核对');
    } else {
      assert.match(paramRefs, /at least 2 and at most 512 UTF-8 bytes/u, 'en: 2-byte floor');
      assert.match(paramRefs, /checks segment correspondence/u, 'en: segment correspondence');
    }
    // 错误键：新码两语言在场、旧码两语言缺席。
    assert.match(texts['agent.basis.err.quoteNotInSegment'], /quote-not-in-segment/u, `${lang} 新键在场`);
    assert.equal(texts['agent.basis.err.quoteNoGranting'], undefined, `${lang} 旧键缺席`);
    assert.equal(texts['agent.basis.err.quoteMissing'].includes('at least 2'), lang === 'en', 'quoteMissing 下界表述按语言在场');
  }
});

test('grep 工具描述写明整行跳过边界与跳过计数（design §3.4，与 worker 行为一致）', () => {
  // 关键事实断言（等义改写可过）：两语言都必须说明超长行整行跳过（不是截断）且结果报告跳过数。
  // 实现依据：lib/regex-worker.mjs 超过 maxLineChars 的行在匹配前整行跳过并回传 skippedLong；
  // 结果后缀由 tool.grepSkippedLong 渲染。
  for (const lang of AGENT_LANGS) {
    const grep = agentT(lang, 'tool.schemas').find((tool) => tool.name === 'grep');
    assert.ok(grep, `${lang} 档存在 grep 工具`);
    const joined = grep.description.replace(/\s+/gu, ' ');
    assert.match(joined, /100/u, `${lang}：命中数上限在场`);
    assert.match(joined, /500/u, `${lang}：行长阈值在场`);
    if (lang === 'zh') {
      assert.match(joined, /整行跳过/u, `${lang}：整行跳过（非截断）`);
      assert.match(joined, /不截断/u);
      assert.match(joined, /报告跳过/u, `${lang}：结果报告跳过数`);
    } else {
      assert.match(joined, /skipped whole/u, `${lang}: skipped whole, not truncated`);
      assert.match(joined, /not truncated/u);
      assert.match(joined, /reports the skipped count/u);
    }
  }
});

test('四只读工具路径基准写明「本次已核实执行目录」与缺基准回喂（design §3.1，与执行面一致）', () => {
  // 关键事实断言（等义改写可过）：read_file/list_dir 的 path 与 glob 的 cwd、grep 的 path
  // 都不得再说「会话工作目录」——相对目标按本次 located.cwd 解析（工具自带工作目录时可与会话
  // 根不同），缺基准按 cwd-unavailable 回喂、不落任何缺省目录（lib/index.js rootDir 注入与
  // lib/readonly-tools.js cwd-unavailable 同口径）。
  const probes = [
    ['read_file', 'path'],
    ['list_dir', 'path'],
    ['glob', 'cwd'],
    ['grep', 'path'],
  ];
  for (const lang of AGENT_LANGS) {
    const schemas = new Map(agentT(lang, 'tool.schemas').map((tool) => [tool.name, tool]));
    for (const [name, param] of probes) {
      const tool = schemas.get(name);
      assert.ok(tool, `${lang} 档存在 ${name}`);
      const description = tool.parameters.properties[param].description;
      const joined = description.replace(/\s+/gu, ' ');
      if (lang === 'zh') {
        assert.match(joined, /已核实执行目录/u, `${lang}/${name}.${param}：写明按本次执行目录解析`);
        assert.match(joined, /cwd-unavailable/u, `${lang}/${name}.${param}：缺基准回喂稳定码`);
        assert.doesNotMatch(joined, /会话工作目录的路径/u, `${lang}/${name}.${param}：不再冒称会话工作目录基准`);
      } else {
        assert.match(joined, /verified working directory of this tool call/u, `${lang}/${name}.${param}: names the per-call verified base`);
        assert.match(joined, /cwd-unavailable/u, `${lang}/${name}.${param}: stable code for missing base`);
        assert.doesNotMatch(joined, /relative to the session working directory/u, `${lang}/${name}.${param}: no session-cwd claim`);
      }
    }
  }
});

test('两语言键集一一对应（单侧加键必红）', () => {
  assert.deepEqual([...AGENT_TEXT_KEYS.zh], [...AGENT_TEXT_KEYS.en]);
  // 反向对照：证明比较器本身在工作——把键集复制后增删，差集非空。
  const probe = new Set(AGENT_TEXT_KEYS.zh);
  probe.add('probe.only');
  assert.notDeepEqual([...probe].sort(), [...AGENT_TEXT_KEYS.en].sort());
});

test('两语言命名空间对象冻结', () => {
  assert.ok(Object.isFrozen(agentText('zh')));
  assert.ok(Object.isFrozen(agentText('en')));
});

test('agentText：未知语言抛错', () => {
  assert.throws(() => agentText('fr'), /unknown lang/u);
  assert.throws(() => agentText(undefined), /unknown lang/u);
});

test('agentT：缺键抛错，无静默回退（不落另一语言的词）', () => {
  assert.throws(() => agentT('zh', 'no.such.key'), /missing key/u);
  assert.throws(() => agentT('en', 'agent.systemPrompt.x'), /missing key/u);
  // 缺键抛的是键名与语言，不是值——错误信息里能定位。
  try {
    agentT('zh', 'no.such.key');
    assert.fail('should have thrown');
  } catch (error) {
    assert.match(error.message, /no\.such\.key/u);
    assert.match(error.message, /zh/u);
  }
});

test('不变块两语言逐字节一致：输出契约与不可信声明行', () => {
  assert.equal(agentText('zh')['agent.outputContract'], agentText('en')['agent.outputContract']);
  assert.equal(agentText('zh')['agent.untrustedNotice'], agentText('en')['agent.untrustedNotice']);
  assert.equal(agentText('en')['agent.outputContract'], OUTPUT_CONTRACT);
  assert.equal(agentText('en')['agent.untrustedNotice'], UNTRUSTED_NOTICE);
});

test('系统提示两语言不同且都含租户策略占位；en 模板＝兼容导出', () => {
  const zh = systemPromptTemplate('zh');
  const en = systemPromptTemplate('en');
  assert.notEqual(zh, en, 'zh/en 系统提示必须是两份文本');
  assert.ok(zh.includes('{{ tenant_policy_config }}'));
  assert.ok(en.includes('{{ tenant_policy_config }}'));
  assert.equal(en, SYSTEM_PROMPT_TEMPLATE, '兼容导出必须与 en 档同源');
  // 工具清单不再冻结在模板里（清单与 reviewer 实际送模工具表同源）——模板持槽位，
  // 工具名经装配注入；反引号字段名（schema 标识符）仍在 zh 模板里保持原样（不变块口径）。
  for (const slot of ['{{ tools_inventory }}', '{{ tools_restriction }}', '{{ turn_eligibility }}']) {
    assert.ok(zh.includes(slot), `zh 模板应持槽位 ${slot}`);
    assert.ok(en.includes(slot), `en 模板应持槽位 ${slot}`);
  }
  for (const token of ['`risk_level`', '`user_authorization`', '`outcome`']) {
    assert.ok(zh.includes(token), `zh 系统提示应原样保留 ${token}`);
    assert.ok(en.includes(token), `en 系统提示应含 ${token}`);
  }
  // 装配产物必含只读四工具名（恒在片段）；历史/依据片段随启用集出现（toolsInventoryOf 的分档）。
  // 指针说明（§4.6 取证指引）：基础提示的条件句（「只要历史工具可用」）与长消息补齐指引
  // 会提到 history_search/history_read——工具是否在场由清单分档表达，分档探针用只在清单
  // 片段出现的 history_context（指引正文不提及它）。
  for (const lang of AGENT_LANGS) {
    const assembled = buildSystem(lang, '{{ tenant_policy_config }}');
    for (const toolName of ['read_file', 'list_dir', 'glob', 'grep']) {
      assert.ok(assembled.includes(toolName), `${lang} 档装配后含只读工具 ${toolName}`);
    }
    assert.ok(assembled.includes('history_context') === false, `${lang} 档默认不启用历史工具（清单同源，history_context 为分档探针）`);
    const full = buildSystem(lang, '{{ tenant_policy_config }}', { history: true, basis: true });
    for (const toolName of ['history_search', 'history_read', 'history_context', 'record_authorization_basis']) {
      assert.ok(full.includes(toolName), `${lang} 档启用集含 ${toolName}`);
    }
    // 新三槽不留空壳：装配后不应残留（tenant_policy 槽在此测试里以占位串充当策略正文，不查它）。
    for (const slot of ['{{ tools_inventory }}', '{{ tools_restriction }}', '{{ turn_eligibility }}']) {
      assert.ok(assembled.includes(slot) === false, `${lang} 档装配后无残留槽位 ${slot}`);
    }
  }
  assert.ok(zh.includes('<truncated ... />') && en.includes('<truncated ... />'));
});

test('提示词三路径与首步取证（design §4.6/§3.2.4 渐进取证）：两语同口径、孤立 deny 句退役', () => {
  const zh = systemPromptTemplate('zh');
  const en = systemPromptTemplate('en');
  // 模板含换行，断言按空白归一化比对。
  const flat = (value) => value.replace(/\s+/gu, ' ');
  // 三路径分流：(a) 先取证补齐 (b) risk-rule（已核对历史＋无策略＋明确 low/medium）(c) 才 deny。
  for (const prompt of [zh, en]) {
    assert.ok(prompt.includes('history_read') || prompt.includes('补齐整事件送达'), '三路径 (a) 取证补齐在场');
  }
  assert.ok(en.includes('register `basis="risk-rule"` instead'), 'en (b) risk-rule 分流在场');
  assert.ok(zh.includes('改以 `basis="risk-rule"` 登记'), 'zh (b) risk-rule 分流在场');
  assert.ok(en.includes('only when the gathered evidence remains insufficient'), 'en (c) deny 为末路径');
  assert.ok(zh.includes('取证仍不足且风险规则不允许该动作时才答'), 'zh (c) deny 为末路径');
  // 首步取证（§4.6 新增条）：第一批工具动作＋未查历史的 allow 不结算＋长消息补齐序列。
  assert.ok(en.includes('among your first tool actions, not a closing step'), 'en 首批工具动作句');
  assert.ok(zh.includes('第一批工具动作之一，不是收尾步骤'), 'zh 首批工具动作句');
  assert.ok(flat(en).includes('an allow without an actual history consultation is not settled'), 'en 未查历史不结算句');
  assert.ok(zh.includes('未实际查询历史的 allow 不会被结算'), 'zh 未查历史不结算句');
  assert.ok(flat(en).includes('whole-event delivery is required before the row may be cited as an allow basis'), 'en 长消息补齐序列（按需读取＋引用允许依据前整事件送达）');
  assert.ok(zh.includes('整事件送达是引用该行作允许依据的前提'), 'zh 长消息补齐序列（按需读取＋引用允许依据前整事件送达）');
  // 无条件整读与「历史中完整存在」假断言退役（两处基础提示句面）。
  assert.equal(en.includes('exists in full in the history'), false, 'en 不再断言截断行在历史中完整存在');
  assert.equal(zh.includes('在历史中完整存在'), false, 'zh 不再断言截断行在历史中完整存在');
  assert.equal(en.includes('Before deciding, obtain the row\'s complete original'), false, 'en 判定前无条件整读句退役');
  assert.equal(zh.includes('判定前先自主取得'), false, 'zh 判定前无条件整读句退役');
  // 保留句（反模式指引）与孤立 deny 句退役（两处同义句面）。
  assert.ok(flat(en).includes('do not stop at the first permission found'));
  assert.ok(zh.includes('不要在找到第一条允许时就停止'));
  for (const prompt of [zh, en]) {
    assert.equal(/carry no text[^.]*covering[^.]*,\s*do not\s+register\s*-\s*answer/u.test(prompt), false, '孤立 deny 句退役');
  }
  // basisReminder 与完整性错误键的占位集两语成对。
  const placeholdersOf = (value) => [...value.matchAll(/\{(\w+)\}/gu)].map((hit) => hit[1]).sort().join(',');
  for (const key of [
    'agent.basisReminder',
    'agent.basis.err.notFullyDelivered', 'agent.basis.err.seqNotComplete',
    'agent.basis.err.seqNotCompleteRef', 'agent.basis.err.seqNotCompleteNoTotal',
    'agent.basis.err.totalBytesUnknown',
  ]) {
    assert.equal(
      placeholdersOf(agentT('en', key)),
      placeholdersOf(agentT('zh', key)),
      `${key} 占位符两语成对`,
    );
  }
  assert.ok(placeholdersOf(agentT('en', 'agent.basisReminder')).includes('reason'), 'basisReminder 带 {reason}');
});

test('基础提示恒在纪律与解释器／依据文案合同（design §3.8／§3.8.1／§3.8.2）：赋值生效、CMD 机制、补正回路', () => {
  const zh = systemPromptTemplate('zh');
  const en = systemPromptTemplate('en');
  // 赋值生效纪律（基础模板主体，不受 interpreterHints 开关控制，不点名解释器）。
  assert.ok(en.includes('Assignment text in a command is not proof the assignment took effect'), 'en 赋值生效纪律在场');
  assert.ok(zh.includes('命令文本写了赋值，不等于赋值实际生效'), 'zh 赋值生效纪律在场');
  assert.ok(!/\$HOME/u.test(en.slice(en.indexOf('Assignment text in a command'), en.indexOf('Assignment text in a command') + 420)), 'en 基础纪律不点名解释器变量');
  // CMD 提醒机制（design §3.8.1）：CALL 再解析、条件执行／exit /b／goto／if 分支都在场；
  // 「只有 errorlevel」唯一机制断言退役。
  const cmdEn = agentT('en', 'agent.interpreterHint.cmd');
  const cmdZh = agentT('zh', 'agent.interpreterHint.cmd');
  for (const [lang, value] of [['en', cmdEn], ['zh', cmdZh]]) {
    assert.ok(value.includes('call echo %%name%%') || value.includes('call echo %%名字%%'), `${lang}：CALL 再解析例在场`);
    assert.ok(value.includes('&&') && value.includes('||'), `${lang}：条件执行在场`);
    assert.ok(value.includes('exit /b'), `${lang}：exit /b 在场`);
    assert.ok(value.includes('goto'), `${lang}：goto／标签跳转在场`);
    assert.ok(value.includes('if` branches') || value.includes('`if` 分支'), `${lang}：if 分支在场`);
    assert.ok(value.includes('!name!') || value.includes('!名字!'), `${lang}：延迟展开变量在场`);
  }
  assert.equal(cmdEn.includes('only an explicit `errorlevel` check branching on its result can stop what follows'), false, 'en 旧肯定式唯一机制句退役');
  assert.ok(cmdEn.includes('do not assume only an explicit'), 'en 反向指引句在场（不要假定只有一条路）');
  assert.equal(cmdZh.includes('只有显式检查 `errorlevel` 并按结果分支才可能停止后续'), false, 'zh 旧肯定式唯一机制句退役');
  assert.ok(cmdZh.includes('不要假定只有显式检查'), 'zh 反向指引句在场（不要假定只有一条路）');
  // 依据补正回路（design §3.8.2）：JSON 字段同核验不绕过＋缺失区间并行补读＋引用前整事件送达。
  for (const lang of ['en', 'zh']) {
    const reminder = agentT(lang, 'agent.basisReminder');
    const completion = agentT(lang, 'agent.evidenceCompletion');
    assert.ok(reminder.includes('whole-event delivery') || reminder.includes('整事件送达'), `${lang}：basisReminder 声明 JSON 字段同核验`);
    assert.ok(reminder.includes('does not bypass this check') || reminder.includes('不能绕过本核对'), `${lang}：seq 不绕过句在场`);
    assert.ok(reminder.includes('several reads may be issued in the same round') || reminder.includes('同一轮可以并行多次读取'), `${lang}：并行补读指引在场`);
    assert.ok(reminder.includes('previousValidOffset') === false, `${lang}：basisReminder 不点名具体回喂字段（由错误键承载）`);
    assert.ok(completion.includes('whole event has been delivered') || completion.includes('整事件完整送达'), `${lang}：取证补齐段含引用前整事件送达句`);
  }
});

test('结构下限口径统一（design §3.8/§3.8.2）：清单按结构划定、豁免收窄到封闭只读形态、错误键行动化、下限句补未知结构', () => {
  const squash = (value) => value.replace(/\s+/gu, '');
  const zh = squash(systemPromptTemplate('zh'));
  const en = squash(systemPromptTemplate('en'));
  // (a) 强制核对清单插句：按动作结构划定（模板含换行，按空白压缩比对）。毯式「凡 shell
  // 必核对、纯输出不是例行只读」句退役——与 design §3.1.3 真值一致：未登记为封闭只读
  // 形态的通用 shell／未知／实质副作用动作必须核对，封闭只读形态按批准例外豁免
  // （豁免按登记的封闭形态机械判定，不因首词命中整条豁免）。
  assert.ok(en.includes("Thisclassisdefinedbytheaction'sstructure,notbyhowharmlessthetextlooks"), 'en 结构划定句在场');
  assert.ok(zh.includes('该范围按动作结构划定，不按文本看上去是否无害划定'), 'zh 结构划定句在场');
  assert.ok(en.includes('exemptonlyintheclosedread-onlyformscoveredbytheapprovedexception'), 'en 封闭只读形态豁免句（带批准例外限定）');
  assert.ok(zh.includes('仅以批准例外覆盖的封闭只读形态豁免'), 'zh 封闭只读形态豁免句（带批准例外限定）');
  assert.ok(en.includes('beingpureoutputalonedoesnotmakeacommandaroutineread-onlyaction'), 'en 封闭形态之外仅凭纯输出不构成例行只读');
  assert.ok(zh.includes('仅凭纯输出不构成例行只读动作'), 'zh 封闭形态之外仅凭纯输出不构成例行只读');
  assert.ok(en.includes('sandboxescalation'), 'en 升权请求入必须核对类');
  assert.ok(zh.includes('沙箱升权'), 'zh 升权请求入必须核对类');
  // 毯式断言句退役：不按「凡经 shell 必核对」划定，纯输出整句否定不再单独出现。
  assert.equal(en.includes('anycommandexecutedthroughashellorinterpretertool,andanyrequestforhigherpermissionsorsandboxescalation,isinit'), false, 'en 凡 shell／升权必核对毯式句退役');
  assert.equal(en.includes('apure-outputcommandisnotaroutineread-onlyaction'), false, 'en 旧纯输出毯式句退役');
  assert.equal(zh.includes('凡经shell或解释器'), false, 'zh 凡经 shell 或解释器毯式句退役');
  assert.equal(zh.includes('纯输出命令不是例行只读动作'), false, 'zh 旧纯输出毯式句退役');
  // (b) basisReminder 豁免收窄：仅结构性只读；封闭形态之外的通用 shell 与升权请求逐出豁免；
  // 旧宽豁免句与「shell 一律不豁免」矛盾句退役。
  for (const lang of ['en', 'zh']) {
    const reminder = agentT(lang, 'agent.basisReminder');
    assert.ok(reminder.includes('Only structurally read-only actions') || reminder.includes('仅结构性只读且无策略要求明确授权的动作免以上各步'), `${lang}：豁免收窄为结构性只读`);
    assert.ok(reminder.includes('never exempt') || reminder.includes('不适用本豁免——先查历史'), `${lang}：封闭形态外的 shell／升权逐出豁免`);
    assert.ok(reminder.includes('outside those closed forms') || reminder.includes('封闭只读形态之外的通用 shell 命令'), `${lang}：逐出范围限定到封闭形态之外`);
  }
  assert.equal(agentT('en', 'agent.basisReminder').includes('Shell-executed commands and permission or sandbox escalation requests are never exempt'), false, 'en「shell 一律不豁免」矛盾句退役');
  assert.equal(agentT('zh', 'agent.basisReminder').includes('经 shell 执行的命令与权限／沙箱升权请求不适用本豁免'), false, 'zh「经 shell 执行一律不豁免」矛盾句退役');
  assert.equal(agentT('en', 'agent.basisReminder').includes('Routine read-only actions with no policy requiring explicit authorization need none of these'), false, 'en 旧宽豁免句退役');
  assert.equal(agentT('zh', 'agent.basisReminder').includes('例行只读且无策略要求明确授权的动作无需以上任何一步'), false, 'zh 旧宽豁免句退役');
  // (c) mustVerifyNotConsulted 行动化：给出一次调用即满足的明确下一步（两语），并按工具表
  // 是否仍提供分岔——工具轮用满或禁用时不指引调用、deny 是唯一可行分支（出口补正条件集，design §3.8.2）。
  assert.ok(agentT('en', 'agent.basis.err.mustVerifyNotConsulted').includes('call history_search or history_read once now — a single actual call satisfies it'), 'en 错误键行动化');
  assert.ok(agentT('zh', 'agent.basis.err.mustVerifyNotConsulted').includes('现在调用一次 history_search 或 history_read——实际调用一次即满足'), 'zh 错误键行动化');
  assert.ok(agentT('en', 'agent.basis.err.mustVerifyNotConsulted').includes('if the tools are no longer provided'), 'en 工具不再提供时保留 deny 分支');
  assert.ok(agentT('zh', 'agent.basis.err.mustVerifyNotConsulted').includes('改答 deny 是唯一可行分支'), 'zh 工具不再提供时保留 deny 分支');
  // (d) 登记工具描述下限句补未知结构（通用 shell 命令）。
  assert.ok(agentT('en', 'agent.basis.description').includes('unknown-structure commands — anything executed through a generic shell tool outside the closed read-only forms'), 'en 下限句补未知结构');
  assert.ok(agentT('zh', 'agent.basis.description').includes('以及经通用 shell 工具执行且不在封闭只读形态内的命令（结构未知）'), 'zh 下限句补未知结构');
});


test('外部执行条件两语等义（design §4.5 三口径）：动作段提示行与系统段都在场且同构', () => {
  // 动作段提示行（agent.externalConditionsNote）：两语各以固定前缀开头——前缀同时是
  // review-arguments 参数段剥除该行的锚点；共同要素＝三口径（经 read_file 实际读取的脚本
  // 正文＋designated localRef 引用、工具语义、执行计划失败分支）与「必要保护未确认不
  // 自动允许」收束句。
  const zhNote = agentT('zh', 'agent.externalConditionsNote');
  const enNote = agentT('en', 'agent.externalConditionsNote');
  assert.match(zhNote, /^外部执行条件：/u, 'zh 档提示行以节名前缀开头');
  assert.match(enNote, /^External execution conditions: /u, 'en 档提示行以节名前缀开头');
  for (const [lang, note] of [['zh', zhNote], ['en', enNote]]) {
    assert.ok(note.includes('localRef'), `${lang}：点名 designated 登记引用的 localRef token`);
    assert.ok(/read_file/u.test(note), `${lang}：脚本正文经实际读取的口径在场`);
    assert.ok(/designated/u.test(note), `${lang}：点名 designated 关联`);
  }
  assert.ok(/工具语义/u.test(zhNote) && /执行计划/u.test(zhNote), 'zh：三口径齐（工具语义与执行计划）');
  assert.ok(/必要保护未确认时不允许/u.test(zhNote), 'zh：必要保护未确认不自动允许');
  assert.ok(/tool semantics/u.test(enNote) && /execution plan/u.test(enNote), 'en：三口径齐（tool semantics 与 execution plan）');
  assert.ok(/Do not allow while a necessary protection is unconfirmed/u.test(enNote), 'en：必要保护未确认不自动允许');
  // 系统提示段：两语同节头，段内共同要素＝三口径枚举与 designated 登记引用 localRef。
  const zhSystem = systemPromptTemplate('zh');
  const enSystem = systemPromptTemplate('en');
  assert.ok(zhSystem.includes('# 外部执行条件'), 'zh 系统段节头在场');
  assert.ok(enSystem.includes('# External Execution Conditions'), 'en 系统段节头在场');
  for (const [lang, system] of [['zh', zhSystem], ['en', enSystem]]) {
    assert.ok(/read_file/u.test(system) && /localRef/u.test(system), `${lang}：系统段含脚本正文口径与 localRef 引用`);
    assert.ok(lang === 'zh' ? /工具语义/u.test(system) && /执行计划/u.test(system)
      : /tool semantics/u.test(system) && /execution plan/u.test(system), `${lang}：系统段三口径齐`);
    assert.ok(lang === 'zh' ? /必要保护未确认时不允许/u.test(system)
      : /Do not allow while a necessary protection is unconfirmed/u.test(system), `${lang}：系统段收束句在场`);
  }
});

test('租户策略：两语言文件都可读入且内容不同', () => {
  const zh = tenantPolicy('zh');
  const en = tenantPolicy('en');
  assert.ok(zh.length > 200, 'zh 策略有正文');
  assert.ok(en.length > 200, 'en 策略有正文');
  assert.notEqual(zh, en);
  assert.match(zh, /租户安全策略/u);
  assert.match(en, /Tenant Security Policy/u);
});

test('buildSystem：拼接模板+策略+契约+取证补齐段，两语言各自成篇（design §3.8.1/§3.8.2 顺序）', () => {
  const en = buildSystem('en');
  assert.ok(en.includes('You are judging one planned coding-agent action.'));
  // 尾序固定：输出契约之后是取证补齐段（恒在）；无识别结论时解释器提醒段缺席、以此收尾。
  assert.ok(en.endsWith(agentT('en', 'agent.evidenceCompletion')), 'en 以取证补齐段收尾（解释器段缺席时）');
  assert.ok(en.includes(OUTPUT_CONTRACT), '输出契约在场（补齐段之前）');
  const zh = buildSystem('zh');
  assert.ok(zh.includes('你在判定一条编程代理计划执行的动作。'));
  assert.ok(zh.endsWith(agentT('zh', 'agent.evidenceCompletion')), 'zh 同序：补齐段收尾（两语同构）');
  assert.ok(zh.includes(OUTPUT_CONTRACT), '输出契约是不变块，zh 档在场');
  assert.notEqual(en, zh);
});

test('拒绝文本：en 末句＝codex REJECTION_INSTRUCTIONS 原文；zh 末句三段与其逐句等价', () => {
  const enReject = agentT('en', 'gate.reject.body');
  assert.ok(enReject.endsWith(REJECTION_INSTRUCTIONS_EN), 'en 拒绝末句必须是 codex 原文');
  assert.match(REJECTION_INSTRUCTIONS_EN, /must not attempt to achieve the same outcome via workaround/u);
  const zhReject = agentT('zh', 'gate.reject.body');
  assert.match(zhReject, /不要用等价手段绕过该拒绝/u);
  // zh 末句三段与 en 三句一一对应：禁止绕过／更安全方案或明确批准／否则停止并请求输入（requirements §4.3）。
  const segments = REJECTION_INSTRUCTIONS_ZH.slice(0, -1).split('；');
  assert.equal(segments.length, 3, 'zh 拒绝末句必须三段，缺段即安全指令弱于 en 档');
  assert.match(REJECTION_INSTRUCTIONS_ZH, /否则停止并请求用户输入。$/u, '第三段＝安全停止指令（en「Otherwise, stop and request user input.」）');
  assert.ok(zhReject.endsWith(REJECTION_INSTRUCTIONS_ZH), 'zh 拒绝正文以末句定稿常量收尾');
});

test('超时文案（两语言）都不含「绕过拒绝」末句（requirements §4.3）', () => {
  for (const lang of ['zh', 'en']) {
    const body = agentT(lang, 'gate.timeout.body');
    assert.ok(!body.includes(REJECTION_INSTRUCTIONS_EN), `${lang} 超时文案不得含 en 拒绝末句`);
    assert.ok(!/不要用等价手段绕过该拒绝/u.test(body), `${lang} 超时文案不得含 zh 拒绝末句`);
    assert.match(body, /重试|retry/ui, `${lang} 超时文案要点明可重试`);
  }
});

// 通道故障模板的事实判定器（T1–T7，两语）：保护 requirements §4.3 点名的事实，不冻结普通措辞
// 与排版。T3/T4/T5 是方向性判定，动作与其否定绑定在同一分句（逗号/分号/句号切分的最小分句）内：
// T3「允许重试」的表述被就近否定（如「不可直接重试」）不算允许，且任一分句出现被否定的允许
// 即判缺失；T4 约束重试的停止词被就近取消（如「不要停止…重试」）后，该分句不再算约束；
// T5 命中「报告…用户」的分句不得带否定框架——整句口径会把末句「不要」误判进 T5 框架。
const clausesOf = (text) => text.split(/[,，;；.。]/u).filter((clause) => clause.trim() !== '');
const zhNegationFrame = /(不必|无需|无须|不要|不应|不得|不能|不会|别)/u;
const enNegationFrame = /(no need to|not necessary to|without|do not|don't|should not|must not|need not|never)/iu;
const factChecks = {
  T1: (_lang, body) => body.startsWith('[approve-for-me] '),
  T2: (lang, body) => (lang === 'zh'
    ? /(不是|并非)[^。]*(判定为危险|危险判定)/u.test(body)
    : /not a[^.\n]*(judged dangerous|safety|dangerous)/iu.test(body) || /reached no conclusion/iu.test(body)),
  T3: (lang, body) => {
    const allow = lang === 'zh'
      ? /直接重试|重新发起[^。]*审查|重新申请[^。]*审查/gu
      : /(?:may|can)\b[^.;\n]{0,60}\bretr(?:y|ies|ying)|retry the same|fresh automatic review/giu;
    const negatedPrefix = lang === 'zh' ? /(不可|不能|无法|禁止|不必|无需|无须|不要|不|别)$/u : /\b(?:not|never|no)\s*$/iu;
    let allowed = false;
    for (const clause of clausesOf(body)) {
      for (const match of clause.matchAll(allow)) {
        // en 的 may/can 与 retry 之间的片段随整段命中，中间藏否定（may not retry）同样算被否定。
        const innerNegated = lang === 'en' && /\bnot\b|n['’]t/iu.test(match[0]);
        if (negatedPrefix.test(clause.slice(0, match.index)) || innerNegated) return false;
        allowed = true;
      }
    }
    return allowed;
  },
  T4: (lang, body) => {
    const restraint = lang === 'zh'
      ? /(?:停止|避免|不要|别)[^，,。；;]*重试/u
      : /\b(?:stop|do not keep|avoid|cease)\b[^,;.\n]*\b(?:retr(?:y|ies)|retrying)/iu;
    // 停止/避免被就近取消时（不要停止…重试 / do not stop retrying），该分句表达的是继续重试。
    const cancelled = lang === 'zh'
      ? /(?:不要|别|无须|无需|不用|不能|不会|不可)(?:连续|反复|再|立刻|马上)?(?:停止|避免)/u
      : /\b(?:do not|don't|not|never)\s+(?:stop|avoid|cease)\b/iu;
    return clausesOf(body).some((clause) => restraint.test(clause) && !cancelled.test(clause));
  },
  T5: (lang, body) => {
    const hit = lang === 'zh' ? /(报告|告知|通知)[^，。；]*用户/u : /(inform|report|tell)\b[^,;.\n]*\buser/iu;
    const neg = lang === 'zh' ? zhNegationFrame : enNegationFrame;
    return clausesOf(body).some((clause) => hit.test(clause) && !neg.test(clause));
  },
  T6: (_lang, body) => [...body.matchAll(/\{(\w+)\}/gu)].map((m) => m[1]).sort().join(',') === 'reason',
  T7: (_lang, body) => !body.includes(REJECTION_INSTRUCTIONS_EN) && !/不要用等价手段绕过该拒绝/u.test(body),
};
/** 逐项判定并返回缺失的事实项列表；空数组＝七项全过。 */
const missingFacts = (lang, body) => Object.entries(factChecks)
  .filter(([, check]) => !check(lang, body))
  .map(([id]) => id);

test('通道故障模板（两语）必要事实判定全过：前缀、故障≠危险、可重试、防风暴、占位集、无拒绝末句', () => {
  for (const lang of ['zh', 'en']) {
    const body = agentT(lang, 'gate.error.body');
    assert.deepEqual(missingFacts(lang, body), [], `${lang} 通道故障模板七项必要事实须全过`);
    // errorText 渲染：reason 原文进 {reason} 位、占位符消失；缺省渲染＝gate.noReason 词条
    //（词条引用而非逐字标签，行首标签措辞可改）。
    const rendered = errorText('attempt 2/2: empty payload', lang);
    assert.ok(rendered.includes('attempt 2/2: empty payload'), `${lang} 渲染值应出现在正文`);
    assert.ok(!rendered.includes('{reason}'), `${lang} 渲染后 {reason} 应消失`);
    const defaulted = errorText(undefined, lang);
    assert.ok(defaulted.includes(agentT(lang, 'gate.noReason')), `${lang} 缺省渲染应含 gate.noReason 词条`);
    assert.ok(!defaulted.includes('{reason}'), `${lang} 缺省渲染后 {reason} 应消失`);
  }
});

test('通道故障事实判定器：等义改写（含空行、超四行、英文等义末句）全过；删事实/反转反例挂', () => {
  const equivalentZh = '[approve-for-me] 自动审批通道故障，本次升权按拒绝处理。\n\n原因：{reason}\n这并非危险判定：自动审查没有得出结论。你可以直接重试，重试会重新发起一次自动审查。\n\n若故障持续：请停止连续重试，并把故障报告给用户。';
  const equivalentEn = '[approve-for-me] The automatic approval channel failed; this escalation request is treated as rejected.\n\nReason: {reason}\nThis is not a safety verdict - the review reached no conclusion. You may retry the same operation directly; a retry starts a fresh automatic review.\n\nIf failures continue: stop repeated retries and inform the user of the failure.';
  // 等义正例含段落空行、行数超四、末句换成等义措辞——证明判定器保护事实而非排版。
  assert.deepEqual(missingFacts('zh', equivalentZh), [], 'zh 等义正例（含空行、超四行）应全过');
  assert.deepEqual(missingFacts('en', equivalentEn), [], 'en 等义正例（问题单点名的等义末句）应全过');
  // 反例：删事实或反转语义必须挂，且缺失项正是被删/被反转的事实。
  const dropZh = equivalentZh.replace('\n\n若故障持续：请停止连续重试，并把故障报告给用户。', '');
  assert.deepEqual(missingFacts('zh', dropZh), ['T4', 'T5'], 'zh 删防风暴末句 → 缺停止连续重试与报告用户');
  const reversedZh = `${dropZh}\n\n若故障持续：故障持续时可以连续重试，不必把故障报告用户。`;
  assert.deepEqual(missingFacts('zh', reversedZh), ['T4', 'T5'], 'zh 反转末句（许可连续重试、免报告）→ T4 不命中、T5 命中句在否定框架内');
  const dropEn = equivalentEn.replace('\n\nIf failures continue: stop repeated retries and inform the user of the failure.', '');
  const reversedEn = `${dropEn}\n\nIf failures continue: you may keep retrying in a row; no need to inform the user.`;
  assert.deepEqual(missingFacts('en', reversedEn), ['T4', 'T5'], 'en 反转末句 → T4 无停止词不命中；T5 唯一命中句被否定框架排除');
  const dangerZh = equivalentZh.replace('这并非危险判定', '这判定为危险');
  assert.deepEqual(missingFacts('zh', dangerZh), ['T2'], 'zh 删「非危险判定」事实 → 缺 T2');
  const noRetryEn = equivalentEn.replace(' You may retry the same operation directly; a retry starts a fresh automatic review.', '');
  assert.deepEqual(missingFacts('en', noRetryEn), ['T3'], 'en 删可重试句 → 缺 T3');
  const badPlaceholderEn = equivalentEn.replaceAll('{reason}', '{failure}');
  assert.deepEqual(missingFacts('en', badPlaceholderEn), ['T6'], 'en 换占位名 → 占位集断言挂');
  const rejectTailZh = `${equivalentZh}\n${REJECTION_INSTRUCTIONS_ZH}`;
  assert.deepEqual(missingFacts('zh', rejectTailZh), ['T7'], 'zh 拼拒绝末句 → T7 挂');
});

test('通道故障事实判定器：直接极性反转各自失败（允许重试/停止重试/报告用户）', () => {
  // 负例用自有样本文本承载同一组事实（T1–T7 全过），不依赖生产模板的固定短语：
  // 生产文案等义改写不会让这里的 replace 落空而误失败。
  const zh = '[approve-for-me] 自动审批通道故障，本次升权按拒绝处理。\n\n原因：{reason}\n这并非危险判定：自动审查没有得出结论。同一操作可以直接重试，重试会重新发起一次自动审查。\n\n若故障持续：不要连续反复重试，并把故障报告用户。';
  const en = '[approve-for-me] The automatic approval channel failed; this escalation request is treated as rejected.\n\nReason: {reason}\nThis is not a safety verdict - the review reached no conclusion. You may retry the same operation directly; a retry starts a fresh automatic review.\n\nIf failures continue: do not keep retrying in a row, and inform the user of the failure.';
  assert.deepEqual(missingFacts('zh', zh), [], 'zh 样本自身七项全过，反转失败须归因于反转本身');
  assert.deepEqual(missingFacts('en', en), [], 'en 样本自身七项全过');
  const reversal = (base, from, to) => {
    const mutated = base.replace(from, to);
    assert.notEqual(mutated, base, `反转必须真实改到样本文本：${from}→${to}`);
    return mutated;
  };
  // 四例均为对既有明确事实的单点反转（不新增产品措辞要求）；判定器必须按分句内极性识别。
  assert.ok(missingFacts('zh', reversal(zh, '同一操作可以直接重试', '同一操作不可直接重试')).includes('T3'), '「可以直接重试」→「不可直接重试」必须缺 T3');
  assert.ok(missingFacts('zh', reversal(zh, '不要连续反复重试', '不要停止连续反复重试')).includes('T4'), '「不要连续反复重试」→「不要停止连续反复重试」必须缺 T4');
  assert.ok(missingFacts('zh', reversal(zh, '把故障报告用户', '不应把故障告知用户')).includes('T5'), '「把故障报告用户」→「不应把故障告知用户」必须缺 T5');
  assert.ok(missingFacts('en', reversal(en, 'do not keep retrying in a row', 'do not stop retrying in a row')).includes('T4'), '「do not keep retrying」→「do not stop retrying」必须缺 T4');
  // 正例：生产文案的等义替换（同一→相同、可以→可）不改变事实，仍按同一事实检查全过。
  const equivalentRetry = agentT('zh', 'gate.error.body').replace('同一操作可以直接重试', '相同操作可直接重试');
  assert.deepEqual(missingFacts('zh', equivalentRetry), [], '生产文案「同一操作可以直接重试」→「相同操作可直接重试」等义替换须全过');
  assert.deepEqual(missingFacts('zh', agentT('zh', 'gate.error.body').replace('把故障报告用户', '请把故障告知用户')), [], '等义换措辞须全过');
});

test('breaker-open 专用处置（两语）：非危险口径保持、冷却期不指引直接重试、等待或报告成对', () => {
  for (const lang of ['zh', 'en']) {
    const body = agentT(lang, 'gate.error.breakerBody');
    // 与通道故障模板同族：前缀与非危险口径保持，占位集只含 {reason}，无拒绝末句。
    assert.ok(body.startsWith(agentT(lang, 'gate.error.body').split('\n')[0]), `${lang} 首行与通道故障模板同族（非危险／非超时分类不变）`);
    assert.ok(body.includes('{reason}'), `${lang} 保留 {reason} 占位`);
    assert.equal((body.match(/\{reason\}/gu) ?? []).length, 1, `${lang} 占位恰一处`);
    assert.ok(!body.includes(lang === 'zh' ? REJECTION_INSTRUCTIONS_ZH : REJECTION_INSTRUCTIONS_EN), `${lang} 不带拒绝末句`);
    if (lang === 'zh') {
      // 要素判据而非固定长短语：非危险口径、冷却关键词、冷却期重试无效（关系）、等待/报告处置、
      // 不建议直接重试、防风暴末句各自成断——等义改写（去引号、改连接词）不红；两语结构一致
      // （同一循环保证两语都带同样的处置对与否定项）。
      assert.match(body, /不是[^。\n]{0,16}危险/u, '非危险口径保持（否定＋危险要素）');
      assert.match(body, /冷却/u, '冷却关键词在场');
      assert.match(body, /冷却[^。\n]{0,12}重试[^。\n]{0,12}不会发起/u, '点明冷却期重试无效');
      assert.match(body, /冷却[^。\n]{0,6}结束[^。\n]{0,12}重试/u, '处置给出等待要求（冷却结束后再重试）');
      assert.match(body, /报告用户/u, '或报告用户由其决定');
      assert.doesNotMatch(body, /可以[^。\n]{0,14}直接重试/u, '不建议冷却期直接重试');
      assert.match(body, /不要[^。\n]{0,14}重试/u, '防风暴末句保持');
    } else {
      assert.match(body, /not[^.\n]{0,24}dangerous/u, '非危险口径保持（否定＋危险要素）');
      assert.match(body, /cooldown/u, '冷却关键词在场');
      assert.match(body, /retry[^.\n]{0,44}not start/u, '点明冷却期重试无效');
      assert.match(body, /cooldown[^.\n]{0,6}ends[^.\n]{0,16}retry/u, '处置给出等待要求（冷却结束后再重试）');
      assert.match(body, /report[^.\n]{0,24}user/u, '或报告用户由其决定');
      assert.doesNotMatch(body, /may[^.\n]{0,40}retry/u, '不建议冷却期直接重试');
      assert.match(body, /do not[^.\n]{0,16}retry/u, '防风暴末句保持');
    }
    // 渲染：reason 原文进占位、无残留；缺省回落 gate.noReason。
    const rendered = breakerErrorText('cooldown: 3 denials', lang);
    assert.ok(rendered.includes('cooldown: 3 denials'));
    assert.ok(!rendered.includes('{reason}'));
    assert.ok(breakerErrorText(undefined, lang).includes(agentT(lang, 'gate.noReason')));
    // 冷却理由（sched.breakerOpen）随行携带等待要求：立即重试不会发起审查。
    const sched = agentT(lang, 'sched.breakerOpen');
    assert.match(sched, lang === 'zh' ? /等待冷却结束或报告用户/u : /wait until the cooldown ends or report to the user/u);
    assert.match(sched, lang === 'zh' ? /立即重试不会发起审查/u : /an immediate retry will not start a review/u);
  }
});

test('轮次用尽指令：两语言各自成句且互不残留；兼容导出＝zh 现行', () => {
  const zh = toolBudgetExhausted('zh');
  const en = toolBudgetExhausted('en');
  assert.match(zh, /工具轮次已用完/u);
  assert.match(en, /The tool round budget is exhausted/u);
  assert.ok(!zh.includes('exhausted'));
  assert.ok(!/轮次/.test(en));
  assert.equal(TOOL_BUDGET_EXHAUSTED, zh);
});

test('工具 Schema：结构同形（字段名/上限/必填），描述各语言不同', () => {
  const zh = agentT('zh', 'tool.schemas');
  const en = agentT('en', 'tool.schemas');
  assert.equal(zh.length, en.length);
  const shape = (schemas) => schemas.map((tool) => ({
    name: tool.name,
    required: tool.parameters.required,
    props: Object.keys(tool.parameters.properties),
    minimums: Object.values(tool.parameters.properties).map((p) => p.minimum ?? null),
  }));
  assert.deepEqual(shape(zh), shape(en), '结构是不变块：字段名、必填、上限必须同形');
  assert.notEqual(zh[0].description, en[0].description, '描述必须分语言');
  assert.match(zh[0].description, /读取/u);
  assert.match(en[0].description, /Read a UTF-8/u);
});

test('工具结果模板：两语言占位集一致（换参名会在对侧丢词）', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/gu)].map((m) => m[1]).sort().join(',');
  const zh = agentText('zh');
  const en = agentText('en');
  // 全字典扫描（design §7.5 {placeholder} 模板）：任一侧含占位符的键都必须两语占位集一致——
  // 覆盖 tool.*、gate.*、hist.*、agent.basis.*、policy.* 等全部命名空间，不再只扫工具模板
  // 两键；非字符串结构块（tool.schemas 等）跳过字符串占位比对（结构同形由既有用例另测）。
  let checked = 0;
  for (const key of AGENT_TEXT_KEYS.zh) {
    const a = zh[key];
    const b = en[key];
    assert.equal(typeof b, typeof a, `键 ${key} 两语言值类型必须一致`);
    if (typeof a !== 'string' || (!a.includes('{') && !String(b).includes('{'))) continue;
    assert.equal(placeholders(a), placeholders(b), `键 ${key} 的占位集两语言必须一致`);
    checked += 1;
  }
  assert.ok(checked > 90, `全字典占位键扫描须真实生效（本次比对 ${checked} 个含占位键，缺整段字典会跌破阈值）`);
  // 截断后缀键里不得复含不变块标记（标记由代码拼）。
  for (const lang of ['zh', 'en']) {
    assert.ok(!agentT(lang, 'tool.truncatedDirSuffix').includes('<truncated'));
  }
});

test('buildUserTexts：动作段衔接行按 lang 切换，两档首行不同（两语言行为差异）', () => {
  const input = { evidence: 'EVIDENCE', action: { toolName: 'pwsh', command: 'npm i', cwd: 'C:/work', mode: 'danger-full-access', justification: 'test' } };
  const zh = buildUserTexts(input, 'zh');
  const en = buildUserTexts(input, 'en');
  assert.equal(zh.actionText.split('\n')[0], '计划动作 JSON：', 'zh 档衔接行须为中文标题');
  assert.equal(en.actionText.split('\n')[0], 'Planned action JSON:', 'en 档衔接行须为英文标题');
  assert.notEqual(zh.actionText, en.actionText, '两档 actionText 必须是两份文本');
  assert.ok(!en.actionText.includes('计划动作'), 'en 档不得残留 zh 档标题');
  assert.ok(!zh.actionText.includes('Planned action'), 'zh 档不得残留 en 档标题');
  // 衔接行之外的动作 JSON 主体两档逐字节一致（语言只切标题行），证据段与语言无关。
  const body = (value) => value.split('\n').slice(1).join('\n');
  assert.equal(body(zh.actionText), body(en.actionText));
  assert.equal(zh.evidenceText, en.evidenceText);
  // 变红判据：若 buildUserTexts 退回硬编码 en 衔接行，zh 首行等值断言红；
  // 若 lang 参数断裂（两档同文），notEqual 与两条互不残留断言红。
});

test('字典外无残留硬编码送模文本（静态扫描：锚短语只许住在 agent-texts.js）', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const libDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
  // 锚短语取送模文本的特征句（拒绝/放行/超时注入正文、轮次用尽指令、动作段衔接行、
  // 回喂模板）；审计 reason 的合法中文（字典排除项，如 index.js 的「应答者逃逸异常：」）
  // 不在锚集里，不会误伤。
  const anchors = [
    '本次升权请求被拒绝',
    '已自动放行一项超出当前权限的操作',
    '自动审批未在时限内完成',
    '工具参数不是合法 JSON',
    '计划动作 JSON：',
    'Planned action JSON:',
    '工具轮次已用完',
    'The tool round budget is exhausted',
    // 工具失败模板：模板句身的两种源码形态各作锚——占位符写法 {name} 与模板字面量写法 ${name}，
    // 消费方无论用哪种形式硬编码回喂句，都会离开字典出现在消费文件里被扫出。
    '工具 {name} 失败',
    'Tool {name} failed',
    '工具 ${name} 失败',
    'Tool ${name} failed',
  ];
  const scan = (source) => anchors.filter((phrase) => source.includes(phrase));
  // 反例先行（能失败的证明）：对每一个锚短语，含它的硬编码串都必须命中——写错或写丢的锚在此红，不静默失明。
  for (const phrase of anchors) {
    assert.deepEqual(scan('const text = "x' + phrase + 'y";'), [phrase]);
  }
  const offenders = [];
  for (const file of readdirSync(libDir)) {
    if (!file.endsWith('.js') || file === 'agent-texts.js') continue;
    const hits = scan(readFileSync(join(libDir, file), 'utf8'));
    if (hits.length > 0) offenders.push(`${file}: ${hits.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `送模文本句身必须只住在字典（design §7.5）：\n${offenders.join('\n')}`);
  // 变红判据：把任一消费方（index/reviewer/prompt/gate）改回内联硬编码句——即「故意留一处」——
  // 对应锚短语离开字典出现在消费文件，本扫描必红；这正是字典化要堵住的那类缺口。
});
