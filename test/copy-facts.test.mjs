/**
 * copy-facts 检查器的正反例测试（事实与显示分别保护，措辞不冻结）。
 *
 * 正例＝真正换措辞的中英文文案（非原句重排：概念顺序、句式、用词均与 client.js 现行文案不同），
 * 经同一 copyFactFailures 必须通过；反例＝逐项缺事实、零空含义反转、改单位、删占位符／改次数、
 * 丢条件，同一检查必须报出对应失败。已退役字段（模型长度上限等）的文案登记随控件一并移除。
 * 只证明所列事实与正反例，不证明自然语言全等义；普通短句不做整句冻结。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY_FACTS, FACT_KINDS, copyFactFailures } from './helpers/copy-facts.mjs';
import { checkModeHelpFacts, checkEmptyGlobalReasonFacts } from './helpers/mode-copy-facts.mjs';

const fails = (key, lang, text) => copyFactFailures(key, lang, text);

test('登记事实职责完整：每项事实恰好属于一个主类', () => {
  const actual = [...new Set(Object.values(COPY_FACTS).flatMap((facts) => facts.map((fact) => fact.id)))].sort();
  const classified = Object.values(FACT_KINDS).flat();
  assert.equal(actual.length, 30);
  assert.equal(new Set(classified).size, classified.length, '分类不能重复占位');
  assert.deepEqual(classified.sort(), actual, '所有当前事实都须显式分类，不以分类代替行为反例');
});

// ── 正例：真正换措辞的中英文文案（同一检查器通过） ────────────────────────────

test('hint 类换措辞正例：独立零值提示与审查时限说明中英通过', () => {
  assert.deepEqual(fails('hint.timeoutZero', 'zh', '生效值为 0 时立即超时，不保留任何等待。'), []);
  assert.deepEqual(fails('hint.timeoutZero', 'en', 'At 0 s it times out immediately, with no waiting at all.'), []);
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查并作出模型判断共用这份时间，等待排队不占用它；建议至少 10 秒。'), []);
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating and reaching a model decision share this limit; queueing does not count toward it. At least 10 seconds is recommended.'), []);
});

test('help 类换措辞正例：timeout 中英通过（重试不重置与建议下限两条事实，不再推荐 0）', () => {
  assert.deepEqual(fails('help.reviewer.timeoutMs', 'zh', '每次重试都不会重置计时。建议至少 10 秒。'), []);
  assert.deepEqual(fails('help.reviewer.timeoutMs', 'en', 'Each retry does not restart the timer. At least 10 seconds is recommended.'), []);
});

test('错误说明换措辞正例：预设缺失标签与目录不可用、行级重复条件中英通过', () => {
  assert.deepEqual(fails('card.presets.missing', 'zh', '已配置的预设 {preset} 不在当前目录的列表里：当前目录没有它。请检查它是否仍在 DSH 中启用。'), []);
  assert.deepEqual(fails('card.presets.missing', 'en', 'The configured preset {preset} is absent from the current catalog: it is missing from the current catalog. Check whether it is still enabled in DSH.'), []);
  assert.deepEqual(fails('card.presets.unavailable', 'zh', '当前读不到权限预设目录。请检查 DSH 的权限预设服务后再试一次。'), []);
  assert.deepEqual(fails('card.presets.unavailable', 'en', 'The preset catalog is unreadable right now. Check the DSH permission preset service, then try again.'), []);
  assert.deepEqual(fails('card.map.duplicate', 'zh', '同一供应商与执行助手模型组合只能有一条规则。'), []);
  assert.deepEqual(fails('card.map.duplicate', 'en', 'Each provider and assistant model combination can have only one rule.'), []);
});

test('模型 warning 换措辞正例：global 与 globalUnset 中英通过（占位符保持）', () => {
  assert.deepEqual(fails('warn.modelIssue.global', 'zh', '默认的审查模型当前不可用：{reason}。本次实际使用：{effective}。'), []);
  assert.deepEqual(fails('warn.modelIssue.global', 'en', 'The default reviewer model is unavailable right now: {reason}. In use this time: {effective}.'), []);
  assert.deepEqual(
    fails(
      'warn.modelIssue.globalUnset',
      'zh',
      '默认审查模型还没有设置：只有当解析确实落到全局默认这一层（既没有生效的会话选择，也没有生效的映射）时，审查才会使用执行助手当前的模型，并以独立于执行助手会话的一次调用发起。',
    ),
    [],
  );
  assert.deepEqual(
    fails(
      'warn.modelIssue.globalUnset',
      'en',
      'The default reviewer model is not set: only when resolution truly falls through to the global default layer (no effective session choice and no effective rule in play) does the review use the agent’s current model, issued as a call independent of the agent\'s session.',
    ),
    [],
  );
});

test('composer.title 换措辞正例：本会话范围＋独立调用中英通过', () => {
  assert.deepEqual(fails('composer.title', 'zh', '本会话的审查模型：审查调用独立于执行助手发起；在这里挑选可以只给这一个会话指定模型。'), []);
  assert.deepEqual(fails('composer.title', 'en', 'This session\'s reviewer model: review calls go out independently of the agent; pick one here to override the model for this session only.'), []);
});

// ── 反例：同一 copyFactFailures 必须报出对应失败（能失败性） ──────────────────

test('反例：逐项缺事实报对应失败', () => {
  assert.ok(fails('card.presets.missing', 'zh', '配置中存在：').includes('配置在场但当前表缺失'), '缺「当前表缺失」应报失败');
  assert.ok(fails('hint.fallback', 'zh', '自动审查未允许时立即拒绝。').includes('直接拒绝不转人工'), '缺「直接拒绝不转人工」应报失败');
});

test('反例：零值含义反转报失败（0 不是无限＝错）', () => {
  assert.ok(fails('hint.timeoutZero', 'zh', '生效值为 0 时表示永不超时。').includes('零立即超时'), '「0 永不超时」反转零值语义应报失败');
  assert.ok(fails('hint.timeoutZero', 'en', 'An effective value of 0 means the review waits forever.').includes('零立即超时'), 'en「0 无限等待」反转零值语义应报失败');
});

test('反例：审查时限说明缺共用、排队不计入或建议下限逐项报失败', () => {
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查和模型判断共用这段时间。建议不小于 10 秒。').includes('排队不占用时限'), '缺排队不占用应报失败');
  assert.ok(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating, and reaching a model decision share this time limit. Queueing is counted toward it. 10 seconds or more is recommended.').includes('排队不占用时限'), 'en 排队占用应报失败');
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查和模型判断共用这段时间，排队不占用。').includes('建议下限十秒'), '缺建议下限应报失败');
  assert.ok(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it.').includes('建议下限十秒'), 'en 缺建议下限应报失败');
  assert.ok(fails('help.reviewer.timeoutMs', 'zh', '重试会重新计时。').includes('重试不重置时限'), '重试重置应报失败');
  assert.ok(fails('help.reviewer.timeoutMs', 'en', 'A retry resets the timer.').includes('重试不重置时限'), 'en 重试重置应报失败');
});

test('反例：删占位符或改次数报占位符失败', () => {
  assert.ok(fails('warn.modelIssue.global', 'zh', '默认审查模型不可用。实际使用：{effective}。').includes('占位符名称或次数'), '删 {reason} 应报占位符失败');
  assert.ok(fails('warn.modelIssue.global', 'zh', '默认审查模型不可用：{reason}。实际使用：{effective}；备查：{effective}。').includes('占位符名称或次数'), '{effective} 出现两次应报占位符失败');
  assert.ok(fails('cardstate.waiting.deny', 'zh', '自动审查结论为拒绝（无原因说明）').includes('占位符名称或次数'), 'deny 文案丢 {reason} 应报占位符失败');
});

test('反例：丢条件与最终结果断言报失败', () => {
  assert.ok(
    fails('warn.modelIssue.globalUnset', 'zh', '默认审查模型已设置：仅当解析实际落到全局默认层时，审查跟随执行助手的当前模型，独立于执行助手会话发起审查调用。').includes('默认未设置'),
    '缺少默认审查模型未设置事实应报失败',
  );
  assert.ok(fails('cardstate.waiting.deny', 'zh', '模型未允许这项操作。理由：{reason}。这就是最终审批结果，无需人工。').includes('模型拒绝非最终结果'), '声称拒绝为最终结论应报失败（等待卡语义）');
});

test('反例：超时无结论反转报失败', () => {
  assert.ok(fails('cardstate.waiting.timeout', 'zh', '自动审查超时，已经取得结论。').includes('超时无结论'), '声称超时仍有结论应报失败');
  assert.ok(fails('cardstate.waiting.timeout', 'en', 'Automatic review timed out with a decision.').includes('超时无结论'), 'en 声称超时有结论应报失败');
});

test('两语退化反例：零值否定、供给候选、占位符和必要条件逐项失败', () => {
  for (const [key, lang, text] of [
    ['hint.timeoutZero', 'zh', '生效值为 0 时不立即超时。'],
    ['hint.timeoutZero', 'en', 'At 0 it does not time out immediately.'],
    ['warn.modelIssue.global', 'en', 'Default reviewer model unavailable: {reason}. Currently using a fallback.'],
    ['warn.modelIssue.global', 'en', 'Default reviewer model unavailable: {reason}. Currently using {effective} {effective}.'],
    ['warn.modelIssue.globalUnset', 'en', 'Default reviewer model is not set: only at the global default do reviews follow the agent current model in an independent call.'],
  ]) assert.ok(fails(key, lang, text).length > 0, `${key}/${lang} ${text}`);
});

test('直接反转：零立即不等待与命中不拒绝的中英样本必须失败', () => {
  for (const [key, lang, text, expected] of [
    ['hint.timeoutZero', 'zh', '生效值为 0 时立即不超时。', '零值含义反转'],
    ['hint.timeoutZero', 'en', 'At 0 it immediately does not time out.', '零值含义反转'],
  ]) assert.ok(fails(key, lang, text).includes(expected), `${key}/${lang} 直接反转必须检出`);
});

test('关系正反例：否定最终结果允许，肯定最终或命中不拒绝失败', () => {
  for (const [lang, text] of [
    ['zh', '模型未允许这项操作：{reason}。这不是最终审批结果，仍等待人工作答。'],
    ['zh', '模型未允许这项操作：{reason}。这并非最后决定，人工仍可作答。'],
    ['en', 'The model did not approve this action: {reason}. This is not the final approval outcome; a human answer is still pending.'],
    ['en', 'Model verdict: did not approve ({reason}); this is not a conclusive decision while waiting for you.'],
  ]) assert.deepEqual(fails('cardstate.waiting.deny', lang, text), [], '明确否定最终关系不是禁词命中');
  for (const [lang, text] of [
    ['zh', '模型未允许这项操作：{reason}。这就是最终审批结果，无需人工。'],
    ['en', 'The model did not approve this action: {reason}. This is the final approval outcome; no human is needed.'],
  ]) assert.ok(fails('cardstate.waiting.deny', lang, text).includes('模型拒绝非最终结果'));
});

test('退役文案事实：hint.denyPatterns 与 help.denyPatterns 不再登记，旧文案不再产生检查失败', () => {
  assert.equal('hint.denyPatterns' in COPY_FACTS, false, '文本规则短句事实随字段退役');
  assert.equal('help.denyPatterns' in COPY_FACTS, false, '文本规则说明事实随字段退役');
  assert.deepEqual(fails('hint.denyPatterns', 'zh', '每行一条正则表达式；命中不拒绝，模型与人工都不能推翻。'), [], '旧键不再被检查');
  assert.deepEqual(fails('help.denyPatterns', 'en', 'Rules match text in the arguments.'), [], '旧键不再被检查');
});

test('退役文案键不再登记：人工时限旧页键与旧审查页保留说明', () => {
  for (const key of ['hint.human.timeoutMs', 'help.human.timeoutMs', 'view.retention']) {
    assert.equal(key in COPY_FACTS, false, `${key} 已随页面字段退役`);
    assert.deepEqual(fails(key, 'zh', '旧文案任意内容。'), [], `${key} 不再产生事实检查结论`);
  }
});

test('已登记正向关系有限自查：紧邻不/not不能保留立即超时含义', () => {
  for (const [key, lang, text] of [
    ['composer.title', 'zh', '本会话的审查模型；不独立于执行助手调用，点开可只给这个会话指定'],
    ['composer.title', 'en', "This session's reviewer model — not called independently of the agent; pick one to override it for this session only"],
    ['hint.timeoutZero', 'zh', '生效值为 0 时不立即超时。'],
    ['hint.timeoutZero', 'en', 'At 0 it does not immediately time out.'],
  ]) assert.ok(fails(key, lang, text).length > 0, `${key}/${lang} 正向关系紧邻否定必须失败`);
  for (const [key, lang, text] of [
    ['composer.title', 'zh', '本会话的审查模型；独立于执行助手调用，点开可只给这个会话指定；这不是最终审批结果。'],
    ['composer.title', 'en', "This session's reviewer model — called independently of the agent; pick one to override it for this session only. This is not the final outcome."],
    ['hint.timeoutZero', 'zh', '生效值为 0 时立即超时；这不是最终审批结果。'],
    ['hint.timeoutZero', 'en', 'At 0 it times out immediately. This is not the final approval outcome.'],
  ]) assert.deepEqual(fails(key, lang, text), [], '无关邻句否定不反转已登记正向关系');
});

test('审查时限事实正反例：共用、排队不计入与建议下限各自绑定', () => {
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查和模型判断共用这段时限，排队不占用；建议不少于 10 秒。'), []);
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it. 10 seconds or more is recommended.'), []);
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查和模型判断共用这段时限，排队占用；建议不少于 10 秒。').includes('排队不占用时限'));
  assert.ok(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating, and reaching a model decision share this time limit; queueing counts toward it. 10 seconds or more is recommended.').includes('排队不占用时限'));
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', '准备材料、调查和模型判断共用这段时间，排队不占用。').includes('建议下限十秒'));
  assert.ok(fails('hint.reviewer.timeoutMs', 'en', 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it.').includes('建议下限十秒'));
});

test('确定行为极性只绑定对应对象，不被无关否定分句误拒', () => {
  assert.deepEqual(fails('help.allowEscalationTo', 'zh', '本项设定自动批准所能给出的最高权限，只是圈定可送审、可允许的升权范围；范围内的请求照样要过规则检查和模型审查，绝不是无条件全批。默认的完全访问最宽；选工作区内修改时，比工作区写入更高的升权一律不放行。未命中并不代表安全。'), []);
  assert.deepEqual(fails('help.allowEscalationTo', 'en', 'This sets the highest permission auto-approval may hand out; it bounds which escalations may be reviewed or allowed. Anything in range still passes the rule checks and the model review — never a blanket approval of everything. Full access is the widest default; workspace write never lets an escalation beyond workspace writes through. This is not the final approval outcome.'), []);
});

test('mode有限关系正反例：开关分支与两个审查动作各自绑定，正确关态邻句保留', () => {
  const samples = [
    ['zh', '开启后由插件接管审批：先做规则筛查，再交模型独立审查。切换为「完全不接管」后，新的升权请求不再由插件接管、按宿主原审批流程处理；已在审查或排队中的请求按开始时的规则走完；已写入委派子会话的审批策略与身份、审查记录和会话模型选择都保留。'],
    ['en', 'When on, the plugin takes over approvals: a rule screen first, then an independent LLM review. Switch to "Do not take over" and new escalation requests are no longer handled by this plugin — they follow the host\'s original approval flow; requests already reviewing or queued finish under the rules in force when they started; approval policies and identities already written to subagent sessions, review records, and session model choices are all kept.'],
  ];
  for (const [lang, text] of samples) {
    assert.deepEqual(checkModeHelpFacts(text), []);
    const suffix = lang === 'zh' ? '关闭时不做规则检查，不经LLM审查，也不接管审批。' : ' When off, there is no take-over, without a rule check or LLM review.';
    assert.deepEqual(checkModeHelpFacts(text + suffix), [], '正确off分支否定两动作不能伤及on义务');
  }
  const cases = [
    ['zh', '先做规则筛查', '不做规则筛查', 'on-rule-check'],
    ['zh', '先做规则筛查', '不经规则筛查', 'on-rule-check'],
    ['zh', '再交模型独立审查', '不做模型独立审查', 'on-llm-review'],
    ['zh', '再交模型独立审查', '不经模型独立审查', 'on-llm-review'],
    ['en', 'a rule screen first', 'without a rule screen', 'on-rule-check'],
    ['en', 'a rule screen first', 'no rule screen', 'on-rule-check'],
    ['en', 'an independent LLM review', 'without LLM review', 'on-llm-review'],
    ['en', 'an independent LLM review', 'LLM review is not performed', 'on-llm-review'],
    ['zh', '开启后', '关闭后', 'on-rule-check'],
    ['en', 'When on', 'When off', 'on-llm-review'],
    ['zh', '新的升权请求不再由插件接管', '新的升权请求仍由插件接管', 'off-no-takeover'],
    ['en', 'are no longer handled by this plugin', 'are still handled by this plugin', 'off-no-takeover'],
    ['zh', '按开始时的规则走完', '按开始时的规则中止', 'off-inflight-continues'],
    ['en', 'finish under the rules in force when they started', 'are aborted under the rules in force when they started', 'off-inflight-continues'],
    ['zh', '都保留', '都撤销', 'off-policies-persist'],
    ['en', 'are all kept', 'are all revoked', 'off-policies-persist'],
    ['zh', '按宿主原审批流程处理', '按插件自有审批流程处理', 'host-flow-unaffected'],
    ['en', "follow the host's original approval flow", 'process them through its own separate flow instead', 'host-flow-unaffected'],
  ];
  for (const [lang, from, to, id] of cases) {
    const original = samples.find(([language]) => language === lang)[1];
    assert.ok(original.includes(from));
    const actual = original.replace(from, to);
    assert.ok(checkModeHelpFacts(actual).includes(id), `${lang}/${id}:${to}`);
  }
  assert.equal(cases.length, 18);
  for (const [lang, suffix, id] of [
    ['zh', '关闭时不接管，但插件仍接管审批。', 'off-reversal'],
    ['en', ' When off, it does not take over, but the plugin takes over approvals.', 'off-reversal'],
    ['zh', '关闭后已在审查中的请求立即作废。', 'off-inflight-reversal'],
    ['en', ' When off, requests already queued are discarded.', 'off-inflight-reversal'],
    ['zh', '关闭后已写入的审批策略被撤销。', 'off-persist-reversal'],
    ['en', ' When off, written policies are revoked.', 'off-persist-reversal'],
    ['zh', '宿主审批流程受到影响。', 'host-flow-unaffected'],
    ['en', ' The host approval flow is affected.', 'host-flow-unaffected'],
  ]) assert.ok(checkModeHelpFacts(samples.find(([language]) => language === lang)[1] + suffix).includes(id), '另一正确关系不能掩盖同对象相反关系');
});

test('负关系取消作用域有限正反例：真实负关系等义与无关取消不冲突', () => {
  const samples = [
    ['help.reviewer.timeoutMs', 'zh', '重试不会重新计时。建议至少 10 秒。', '重试不会重新计时', '重试不会重新计时这一点不变'],
    ['help.reviewer.timeoutMs', 'en', 'A retry does not reset the timer. At least 10 seconds is recommended.', 'A retry does not reset the timer', 'A retry does not reset the timer in any case'],
  ];
  for (const [key, lang, original, from, to] of samples) {
    assert.deepEqual(fails(key, lang, original), []);
    assert.deepEqual(fails(key, lang, original.replace(from, to)), [], '真正负关系等义须保持');
    assert.deepEqual(fails(key, lang, original + (lang === 'zh' ? '这并非最终审批结果。' : ' This is not the final approval outcome.')), [], '无关对象取消不影响登记负义务');
  }
  for (const [key, lang, text, id] of [
    ['help.reviewer.timeoutMs', 'zh', '重试会重新计时。', '重试不重置时限'],
    ['help.reviewer.timeoutMs', 'en', 'A retry resets the timer.', '重试不重置时限'],
  ]) assert.ok(fails(key, lang, text).includes(id), '有限前后置取消须指向对应事实');
  for (const [text, id] of [
    ['总开关：规则检查＋LLM 审查＝正常接管；切换为「完全不接管」后，新的升权请求仍由插件接管、按宿主原审批流程处理。', 'off-no-takeover'],
    ['Master switch: rule check plus LLM review takes over. Switch to "Do not take over" and new escalation requests are still handled by this plugin, following the host\'s original approval flow.', 'off-no-takeover'],
  ]) assert.ok(checkModeHelpFacts(text).includes(id));
});

test('零值提示独立键：0 立即超时的正反例', () => {
  const zh = '生效值为 0 时立即超时。';
  const en = 'At 0 it times out immediately.';
  assert.deepEqual(fails('hint.timeoutZero', 'zh', zh), []);
  assert.deepEqual(fails('hint.timeoutZero', 'en', en), []);
  assert.ok(fails('hint.timeoutZero', 'zh', zh.replace('立即超时', '永不超时')).includes('零立即超时'));
  assert.ok(fails('hint.timeoutZero', 'en', en.replace('times out immediately', 'never times out')).includes('零立即超时'));
});

test('空工具清单反转只看肯定空条件，非空不覆盖的正确邻句保留', () => {
  const samples = [
    ['zh', '每行一个工具；空清单覆盖所有工具。', '非空清单不覆盖全部工具。', '空清单不覆盖全部工具。'],
    ['en', 'One tool per line; empty covers all.', 'A non-empty list does not cover every tool.', 'An empty list does not cover every tool.'],
  ];
  for (const [lang, current, correct, wrong] of samples) {
    assert.deepEqual(fails('hint.tools', lang, current + correct), []);
    assert.deepEqual(fails('hint.tools', lang, correct + current), []);
    assert.ok(fails('hint.tools', lang, current + wrong).includes('空清单含义反转'));
  }
});

test('分叉主会话分类谓词：not treated局部反转，classified等义与否定错误断言保留', () => {
  const current = 'If the review does not approve, reject settles as a rejection. Ask shows the human card until the human limit rejects. Delegated subagents have no human channel — not allowed always means rejected; forked sessions are treated as main sessions with a human channel.';
  assert.deepEqual(fails('help.fallback', 'en', current), []);
  assert.ok(fails('help.fallback', 'en', current.replace('forked sessions are treated as main sessions with a human channel', 'forked sessions are handled by the host')).includes('分叉会话同样转人工'));
  assert.deepEqual(fails('help.fallback', 'en', current.replace('are treated as', 'are classified as')), []);
  assert.deepEqual(fails('help.fallback', 'en', current.replace('are treated as', 'are handled as')), []);
  assert.deepEqual(fails('help.fallback', 'en', current + ' Delegated subagents are not treated as main sessions.'), []);
  assert.deepEqual(fails('help.fallback', 'en', current + ' Other requests are not treated as main sessions.'), []);
  assert.deepEqual(fails('help.fallback', 'en', current + ' It is not true that forked sessions are not treated as main sessions.'), []);
});

test('fallback 换措辞正例：条件拆成自然句仍通过，缺事实反例仍报对应失败', () => {
  // 正例＝与 client.js 现行文案句式、用词均不同的完整说明（验收等义改写样本，
  // 无「＝」枚举语法，条件均为自然句），同一检查器必须通过。
  const zh = '自动审查未允许（拒绝、超时或故障）时，选择“直接拒绝”会拒绝本次请求；选择“交给人工决定”则显示人工审批卡片，等到人工时限后仍未作答就拒绝。通知按“给执行助手的审批通知”设置发送，设为“不发送”则不通知。被插件接管的委派子代理没有人工通道：未允许就拒绝；根会话不再命中后改由宿主其他应答者处理。用户分叉会话按主会话处理，保留人工通道。';
  const en = 'When automatic review does not approve (denial, timeout, or failure), choosing Reject directly rejects the request. Choosing Ask the human displays the human card until a response or rejection at the human deadline. Notices follow Approval notices to the agent; Send none sends no notices. Covered delegated subagents have no human channel and reject if not allowed; once the root no longer matches, other host answerers handle escalation. User-forked sessions are main sessions with a human channel.';
  assert.deepEqual(fails('help.fallback', 'zh', zh), []);
  assert.deepEqual(fails('help.fallback', 'en', en), []);
  // 反例：分叉会话不再按主会话转人工（当前 help.fallback 的事实项）。
  for (const [lang, text] of [
    ['zh', zh.replace('用户分叉会话按主会话处理，保留人工通道。', '用户分叉会话由宿主自行处理。')],
    ['en', en.replace('User-forked sessions are main sessions with a human channel.', 'User-forked sessions are handled by the host.')],
  ]) assert.ok(fails('help.fallback', lang, text).includes('分叉会话同样转人工'), `${lang} 缺分叉转人工事实须报失败`);
});

test('零立即动作不能被可能性弱化', () => {
  assert.ok(fails('hint.timeoutZero', 'en', 'Wait limit (ms); 0 may time out immediately.').includes('零值正向关系被否定'));
  assert.ok(fails('hint.timeoutZero', 'zh', '生效值为 0 时可能立即超时。').includes('零值正向关系被否定'));
  assert.deepEqual(fails('hint.timeoutZero', 'en', 'Wait limit (ms), used only when the fallback is Ask; 0 times out immediately. Another operation may reject later.'), []);
});

test('零值的不是可能而是立即按同动作归一，保留后来直接反转', () => {
  const samples = [
    ['hint.timeoutZero', 'zh', '审查等待上限（毫秒）；0 不是可能立即超时，而是立即超时。', '0 不立即超时。'],
    ['hint.timeoutZero', 'en', 'Auto-review wait limit (ms); 0 does not mean it may time out immediately; it means it times out immediately.', ' 0 does not time out immediately.'],
  ];
  for (const [key, lang, correct, contradiction] of samples) {
    assert.deepEqual(fails(key, lang, correct), []);
    assert.ok(fails(key, lang, correct + contradiction).includes('零值含义反转'));
  }
});

test('空全局reason状态只绑定全局审查模型，会话已设置不反转全局未设置', () => {
  for (const correct of [
    '全局审查模型未设置；会话审查模型已设置。',
    '会话审查模型已设置。全局默认审查模型尚未设置。',
    'The global reviewer model is not set; the session reviewer model is set.',
    'The session reviewer model is set. The global review model remains unset.',
  ]) assert.deepEqual(checkEmptyGlobalReasonFacts(correct), []);
  for (const reversed of [
    '全局审查模型未设置；全局审查模型已设置。',
    'The global reviewer model is not set; the global reviewer model is set.',
  ]) assert.ok(checkEmptyGlobalReasonFacts(reversed).includes('state-set-reversal'));
  for (const unrelated of [
    '全局默认已设置；会话审查模型未设置。',
    'The global default is set; the session reviewer model is not set.',
  ]) {
    const failures = checkEmptyGlobalReasonFacts(unrelated);
    assert.ok(failures.includes('object-reviewer-model'));
    assert.ok(failures.includes('state-unset'));
  }
});

test('独立零值提示只绑定自身零值对象，另一通知长度零值不反转它', () => {
  const reported = '自动审查的等待上限（毫秒）；0 立即超时。通知长度上限为 0 时，不会立即拒绝审批。';
  assert.deepEqual(fails('hint.timeoutZero', 'zh', reported), [], '原报告准确输入');
  const current = '自动审查的等待上限（毫秒）；0 立即超时。';
  const notice = '通知长度上限为 0 时，不会立即拒绝审批。';
  assert.deepEqual(fails('hint.timeoutZero', 'zh', notice + current), []);
  assert.deepEqual(fails('hint.timeoutZero', 'zh', '自动审查的等待上限（毫秒）；0 立即超时，通知长度上限为 0 时，不会立即拒绝审批。'), []);
  assert.ok(fails('hint.timeoutZero', 'zh', current + notice + '0 不会立即超时。').includes('零值含义反转'), '无显式对象的零值仍继承当前零值提示');
  assert.ok(fails('hint.timeoutZero', 'zh', current + '通知长度上限为 0 时，不会立即拒绝审批，审查等待上限为 0 时，不会立即超时。').includes('零值含义反转'), '同句另一对象不得遮当前零值错误');
});

test('反例：说明缺失整条报缺失', () => {
  assert.deepEqual(fails('hint.timeoutZero', 'zh', ''), ['说明缺失']);
  assert.deepEqual(fails('hint.timeoutZero', 'zh', undefined), ['说明缺失']);
});
