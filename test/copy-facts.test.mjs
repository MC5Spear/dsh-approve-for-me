/**
 * copy-facts 检查器的正反例测试（事实与显示分别保护，措辞不冻结）。
 *
 * 正例＝真正换措辞的中英文文案（非原句重排：概念顺序、句式、用词均与 client.js 现行文案不同），
 * 经同一 copyFactFailures 必须通过；反例＝逐项缺事实、零空含义反转、改单位、删占位符／改次数、
 * 丢条件，同一检查必须报出对应失败。U+2060 显示保护独立检验：语义归一后事实仍过，但删掉
 * 连接符的中文 token 文案必须红显示检查；带防拆连接符的换措辞正例显示检查也过。
 * 只证明所列事实与正反例，不证明自然语言全等义；普通短句不做整句冻结。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY_FACTS, FACT_KINDS, copyFactFailures, tokenRiskDisplayProtected } from './helpers/copy-facts.mjs';
import { checkModeHelpFacts, checkEmptyGlobalReasonFacts } from './helpers/mode-copy-facts.mjs';

const fails = (key, lang, text) => copyFactFailures(key, lang, text);

test('登记事实职责完整：59不同事实恰好各属一个主类', () => {
  // requirements §6.4.1 定稿缩短设置文案后，旧自写长句里 67 条补充事实随登记一并删除
  // （仍成立的保留）；当前登记 59 条，逐字定稿由 client.test.mjs 的 §6.4.1 全表用例接管。
  const actual = [...new Set(Object.values(COPY_FACTS).flatMap((facts) => facts.map((fact) => fact.id)))].sort();
  const classified = Object.values(FACT_KINDS).flat();
  assert.equal(actual.length, 59);
  assert.equal(new Set(classified).size, classified.length, '分类不能重复占位');
  assert.deepEqual(classified.sort(), actual, '所有当前事实都须显式分类，不以分类代替行为反例');
});

// ── 正例：真正换措辞的中英文文案（同一检查器通过） ────────────────────────────

test('hint 类换措辞正例：timeout 两键中英通过（单位＋零值语义）', () => {
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', '自动审查最多等待多少毫秒（ms）。等待上限填 0 会立即超时，不留任何等待时间。'), []);
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'en', 'How long (in ms) the automatic review may wait at most. A value of 0 times out immediately, with no waiting at all.'), []);
  assert.deepEqual(fails('hint.human.timeoutMs', 'zh', '等待人工答复最多多少毫秒（ms）；填 0 表示不等待人工答复。'), []);
  assert.deepEqual(fails('hint.human.timeoutMs', 'en', 'The most milliseconds (ms) to wait for a human answer; 0 means no time to answer manually.'), []);
});

test('help 类换措辞正例：timeout 中英通过（排队计耗与重试两条事实）', () => {
  assert.deepEqual(
    fails(
      'help.reviewer.timeoutMs',
      'zh',
      '自动审查的等待时间上限，以毫秒计。预算覆盖从装配到取得结论的全过程；内部重试也不会重新计时。排队时间是否算进这份预算取决于开关：默认单独计时——排队不占用它，拿到执行许可后只花扣除装配耗时后的剩余部分，不重新给足完整时限；开启后自请求进入就连续计时，光是排队就可能把预算耗尽并按超时结算。一旦超时就按拒绝结算并注明发生的环节，这并不是危险判定。把值设为 0 表示立即超时；想要更长的等待就调大数值。',
    ),
    [],
  );
  assert.deepEqual(
    fails(
      'help.reviewer.timeoutMs',
      'en',
      'The wait limit for an automatic review, counted in milliseconds (ms). The budget covers the whole journey from assembly to the review\'s conclusion; internal retries never reset the timer. Whether queue time counts against this budget is decided by the switch: timed separately by default — waiting does not consume any of it, and once a permit arrives only what is left after assembly time is spent, with no fresh full limit restored; with the switch on, the clock runs continuously from the moment the request enters, and waiting in the queue alone can drain the budget and settle as a timeout. On timeout the request settles as a rejection naming the stage where it happened — this is not a danger verdict. Setting the value to 0 times out immediately; raise it when you expect longer waits.',
    ),
    [],
  );
});

test('错误说明换措辞正例：预设缺失标签与目录不可用、行级重复条件中英通过', () => {
  assert.deepEqual(fails('card.presets.missing', 'zh', '配置里存在、宿主当前预设表里没有的预设：'), []);
  assert.deepEqual(fails('card.presets.missing', 'en', 'Still in the config but missing from the host\'s current preset table: '), []);
  assert.deepEqual(
    fails('card.presets.unavailable', 'zh', '预设目录当前读不到。可能的原因包括：权限预设服务缺失、读取时失败、或没有任何可用的预设信息；可先确认该服务可用，然后重试。'),
    [],
  );
  assert.deepEqual(
    fails('card.presets.unavailable', 'en', 'The preset catalog cannot be read right now. Possible causes include a missing service for permission presets, a read that failed, or no preset information at all; check that the service works, then retry.'),
    [],
  );
  assert.deepEqual(fails('card.map.duplicate', 'zh', '该匹配条件重复了：同一作用范围加同一执行助手模型只允许一条规则。'), []);
  assert.deepEqual(fails('card.map.duplicate', 'en', 'This match condition is duplicated: a single scope plus one agent model admits only one rule.'), []);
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

test('保留说明换措辞正例：view.retention 中英通过（窗口/阈值默认值与配置键保持精确）', () => {
  assert.deepEqual(
    fails(
      'view.retention',
      'zh',
      '记录跟随产生它的会话。界面每次回读最近一个窗口（默认 200 条，随 ui.trace.maxRecords 可配置）；单字段详情长度按 ui.trace.maxBytes（默认 8192 字节）在读取时裁剪，0 表示不裁剪；已结束会话文件数超过 ui.trace.diskKeepSessions 或总占用超过 ui.trace.diskMaxBytes 时，只删除最久未写入的已结束会话；0 表示关闭该维度自动清扫，不删除已有记录。减少采集不删除已有记录；需长期留存请在清扫前备份。',
    ),
    [],
  );
  assert.deepEqual(
    fails(
      'view.retention',
      'en',
      'Records follow the session that produced them. Each read-back shows the most recent window (200 entries by default, configurable via ui.trace.maxRecords); detail fields are trimmed on read to ui.trace.maxBytes (8192 bytes by default; 0 disables trimming); finished session files beyond ui.trace.diskKeepSessions or total size beyond ui.trace.diskMaxBytes are pruned oldest-idle-finished-first; 0 disables that dimension\'s automatic cleanup and does not delete existing records. Reducing capture never deletes existing records; back up before cleanup if you need long-term retention.',
    ),
    [],
  );
});

// ── token 类：语义归一过 U+2060、显示保护独立检验 ────────────────────────────

test('token 类：现行中文文案删连接符后事实仍过、显示保护必红', () => {
  const hintZh = '审查输出的 token 上限（token 是模型计量文本的单位）；0 不向模型传输出上限，由模型或供应商默认值决定；推理模型可能先把额度用于推理，上限过小可能导致没有有效结论。';
  const helpZh = 'token 是模型计量文本的单位。本项设置审查输出的 token 上限。0 不向模型传输出上限，由模型或供应商默认值决定。推理模型可能先把额度用于推理，上限过小可能导致没有有效结论（正文为空，按审查故障处理）；具体数值因模型与推理强度而异。';
  for (const [key, text] of [['hint.reviewer.maxTokens', hintZh], ['help.reviewer.maxTokens', helpZh]]) {
    assert.deepEqual(fails(key, 'zh', text), [], `${key} 删连接符后语义事实应仍过（U+2060 只影响显示）`);
    assert.equal(tokenRiskDisplayProtected(text), false, `${key} 删连接符后显示保护必须红`);
  }
});

test('token 类：带防拆连接符的换措辞正例事实与显示保护都过', () => {
  const rewordedZh = '审查输出最多允许多少 token（token 是模型用来计量文本大小的单位）。上限填 0 时不传任何输出上限，改由所用模型或供应商的默认值决定；推理可能先把额度耗在推理上，上限设得过小可能得\u2060不\u2060到\u2060有\u2060效\u2060结\u2060论。具体阈值随所用模型与推理强度而变。';
  assert.deepEqual(fails('help.reviewer.maxTokens', 'zh', rewordedZh), []);
  assert.equal(tokenRiskDisplayProtected(rewordedZh), true, '换措辞正例保留防拆连接符，显示保护应过');
  const alternative = rewordedZh.replace('得\u2060不\u2060到\u2060有\u2060效\u2060结\u2060论', '无\u2060可\u2060用\u2060结\u2060论');
  assert.deepEqual(fails('help.reviewer.maxTokens', 'zh', alternative), []);
  assert.equal(tokenRiskDisplayProtected(alternative), true, '无可用结论等义表达的整段保护也应通过');
  assert.deepEqual(
    fails(
      'hint.reviewer.maxTokens',
      'en',
      'A token is the unit a model uses to measure text; this sets how many tokens the review output may use. At 0 no cap is sent to the model — the model or provider default applies instead. Reasoning may eat the budget before anything else, so too small a cap can end with no usable conclusion.',
    ),
    [],
  );
});

test('显示反例：防拆字符错位或只覆盖风险的一部分都不能通过', () => {
  const bare = '审查输出的 token 上限（token 是模型计量文本的单位）；0 不向模型传输出上限，由模型或供应商默认值决定；推理模型可能先把额度用于推理，上限过小可能导致没有有效结论。';
  for (const wrong of [
    bare.replace('上限过小', '上\u2060限\u2060过小'),
    bare.replace('没有有效结论', '没\u2060有有效结论'),
    bare.replace('没有有效结论', '没有有\u2060效\u2060结\u2060论'),
    bare.replace('没有有效结论', '没\u2060有\u2060有\u2060效结论'),
  ]) {
    assert.deepEqual(fails('hint.reviewer.maxTokens', 'zh', wrong), [], '错位显示不应误报语义事实');
    assert.equal(tokenRiskDisplayProtected(wrong), false, '否定、有效性及结论须位于同一防拆段');
  }
});

// ── 反例：同一 copyFactFailures 必须报出对应失败（能失败性） ──────────────────

test('反例：逐项缺事实报对应失败', () => {
  assert.ok(fails('card.presets.missing', 'zh', '配置中存在：').includes('配置在场但当前表缺失'), '缺「当前表缺失」应报失败');
  assert.ok(fails('hint.denyPatterns', 'zh', '每行一条正则表达式；命中即直接拒绝。').includes('匹配后直接拒绝不转人工'), '缺「不转人工」应报失败');
});

test('反例：零值含义反转报失败（0 不是无限＝错）', () => {
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', '自动审查的等待上限（毫秒）；0 表示永不超时。').includes('零立即超时'), '「0 永不超时」反转零值语义应报失败');
  assert.ok(fails('help.human.timeoutMs', 'zh', '人工作答的等待上限（毫秒）；0 表示无限等待。').includes('零不显示抢答卡片'), '「0 无限等待」反转应报失败');
});

test('反例：改单位报失败（毫秒／ms 换成秒／s）', () => {
  assert.ok(fails('hint.human.timeoutMs', 'zh', '等待人工答复的上限（秒）；0 表示不等待人工答复。').includes('毫秒单位'), '毫秒改秒应报失败');
  assert.ok(fails('hint.human.timeoutMs', 'en', 'Human-answer wait limit (s); 0 means no time to answer manually.').includes('毫秒单位'), 'ms 改 s 应报失败');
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
    ['hint.reviewer.timeoutMs', 'zh', '等待上限为毫秒；0 不立即超时。'],
    ['hint.reviewer.timeoutMs', 'en', 'Wait limit in ms; 0 does not time out immediately.'],
    ['warn.modelIssue.global', 'en', 'Default reviewer model unavailable: {reason}. Currently using a fallback.'],
    ['warn.modelIssue.global', 'en', 'Default reviewer model unavailable: {reason}. Currently using {effective} {effective}.'],
    ['warn.modelIssue.globalUnset', 'en', 'Default reviewer model is not set: only at the global default do reviews follow the agent current model in an independent call.'],
  ]) assert.ok(fails(key, lang, text).length > 0, `${key}/${lang} ${text}`);
});

test('直接反转：零立即不等待与命中不拒绝的中英样本必须失败', () => {
  for (const [key, lang, text, expected] of [
    ['hint.human.timeoutMs', 'zh', '等待人工的上限（毫秒）；0 表示等待人工答复。', '零不等待人工答复'],
    ['hint.human.timeoutMs', 'en', 'Human-answer wait limit (ms); 0 means there is time to answer manually.', '零不等待人工答复'],
    ['hint.reviewer.timeoutMs', 'zh', '审查等待上限（毫秒）；0 立即不超时。', '零值含义反转'],
    ['hint.denyPatterns', 'zh', '每行一条正则表达式；命中不拒绝，模型与人工都不能推翻。', '匹配后直接拒绝不转人工'],
    ['hint.denyPatterns', 'en', 'One regex per line; a hit does not reject, and neither model nor human can override it.', '匹配后直接拒绝不转人工'],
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
  for (const key of ['hint.denyPatterns']) {
    for (const [lang, fragment] of [
      ['zh', '命中不拒绝'], ['zh', '命中不会直接拒绝'], ['zh', '命中可能立即拒绝'],
      ['en', 'a hit does not directly reject'], ['en', 'a hit may immediately reject'],
    ]) assert.ok(fails(key, lang, fragment).includes('匹配后直接拒绝不转人工'), `${key} 共用确定命中拒绝关系`);
  }
});

test('命中条件正反例：未命中不能充当肯定条件，邻句继续审查不误拒', () => {
  for (const key of ['hint.denyPatterns']) {
    for (const [lang, text] of [
      ['zh', '未命中即直接拒绝'], ['zh', '不匹配到即直接拒绝'],
      ['en', 'no hit rejects outright'], ['en', 'no match rejects outright'], ['en', 'a non-match rejects outright'],
    ]) assert.ok(fails(key, lang, text).includes('匹配后直接拒绝不转人工'), `${key}/${lang} 否定命中不能成为肯定关系`);
  }
  for (const [lang, text] of [
    ['zh', '每行写一条正则表达式；未命中不代表安全，匹配后立即拒绝，不转人工。'],
    ['zh', '每行一条正则；未命中继续审查；匹配到就直接拒绝，不转人工。'],
    ['en', 'One regex on each line; no match does not establish safety. A match immediately rejects without manual review.'],
    ['en', 'One regex per line; no hit continues review, but a match rejects outright without manual review.'],
  ]) assert.deepEqual(fails('hint.denyPatterns', lang, text), [], '独立肯定命中关系不受邻句未命中说明影响');
});

test('已登记正向关系有限自查：紧邻不/not不能保留独立和零立即含义', () => {
  for (const [key, lang, text] of [
    ['composer.title', 'zh', '本会话的审查模型；不独立于执行助手调用，点开可只给这个会话指定'],
    ['composer.title', 'en', "This session's reviewer model — not called independently of the agent; pick one to override it for this session only"],
    ['hint.human.timeoutMs', 'zh', '人工作答的等待上限（毫秒）；0 不会立即拒绝。'],
    ['hint.human.timeoutMs', 'en', 'Human-answer wait limit (ms); 0 does not immediately reject.'],
  ]) assert.ok(fails(key, lang, text).length > 0, `${key}/${lang} 正向关系紧邻否定必须失败`);
  for (const [key, lang, text] of [
    ['composer.title', 'zh', '本会话的审查模型；独立于执行助手调用，点开可只给这个会话指定；这不是最终审批结果。'],
    ['composer.title', 'en', "This session's reviewer model — called independently of the agent; pick one to override it for this session only. This is not the final outcome."],
  ]) assert.deepEqual(fails(key, lang, text), [], '无关邻句否定不反转已登记正向关系');
});

test('条件等义正例：Ask与Reject邻句各自绑定动作', () => {
  for (const [lang, text] of [
    ['zh', '人工时限为 0 时不显示可抢答的卡片；如果申请转交人工，就立即拒绝。自动审查仍使用自己的时限。直接拒绝模式不使用这份人工预算。'],
    ['en', 'At zero, the card is not available for an early manual answer. A manual handoff is denied immediately. Automatic review keeps its own time limit. The direct-reject mode does not use this human budget.'],
  ]) assert.deepEqual(fails('help.human.timeoutMs', lang, text), [], '零值语义与审查时限互不串话');
  for (const [key, lang, text] of [
    ['help.human.timeoutMs', 'zh', '人工时限为 0 时仍显示可抢答的卡片；如果申请转交人工，就不立即拒绝。'],
    ['help.human.timeoutMs', 'en', 'At zero, the card is still available for an early manual answer. A manual handoff is not denied immediately.'],
  ]) assert.ok(fails(key, lang, text).length > 0, `${key}/${lang} 直接条件类别反转必须失败`);
});

test('确定行为极性只绑定对应对象，不被无关否定分句误拒', () => {
  assert.deepEqual(fails('help.allowEscalationTo', 'zh', '本项设定自动批准所能给出的最高权限，只是圈定可送审、可允许的升权范围；范围内的请求照样要过规则检查和模型审查，绝不是无条件全批。默认的完全访问最宽；选工作区内修改时，比工作区写入更高的升权一律不放行。未命中并不代表安全。'), []);
  assert.deepEqual(fails('help.allowEscalationTo', 'en', 'This sets the highest permission auto-approval may hand out; it bounds which escalations may be reviewed or allowed. Anything in range still passes the rule checks and the model review — never a blanket approval of everything. Full access is the widest default; workspace write never lets an escalation beyond workspace writes through. This is not the final approval outcome.'), []);
  assert.deepEqual(fails('help.denyPatterns', 'zh', '规则匹配参数中的文字，说明文字也可能命中。普通表达式忽略大小写；显式标志按所填值处理。留空只关闭自定义规则。'), []);
});

test('可能性与建议不冒充必然义务：保守说明可与原风险同时成立', () => {
  assert.deepEqual(fails('card.presets.missing.remedy', 'zh', '该预设不在宿主当前预设表中。可依次检查插件是否已停用、宿主版本是否兼容、预设是否自定义。重新启用或重启可能恢复，也可能不恢复；仍未恢复时按原因排查，改选标准权限档，卸载清理手工处理。插件不解析、不改写用户 YAML。'), []);
  assert.deepEqual(fails('card.presets.missing.remedy', 'en', 'The preset is absent from the current preset table. Check disabled plugins, compatible hosts and custom presets. Re-enabling or restarting may restore it, and may not restore it; pick a standard tier and use the uninstall manual cleanup. The plugin never parses nor rewrites user YAML.'), []);
});

test('三项可能性的局部否定作用域：可能不与无关cannot邻句不消除原风险', () => {
  const zh = '审查输出的 token 上限（token 是模型计量文本的单位）；0 不向模型传输出上限，由模型或供应商默认值决定；推理模型可能先把额度用于推理，上限过小可能导致没有有效结论。';
  const en = 'Review output cap in tokens (a token is the unit models use to measure text); 0 sends no cap, leaving the model or provider default; reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion.';
  for (const [lang, original, from, to] of [
    ['zh', zh, '可能先把', '可能不会先把'],
    ['en', en, 'may spend', 'may not spend'],
    ['zh', zh, '可能导致', '可能不导致'],
    ['en', en, 'can leave', 'may or may not leave'],
  ]) assert.deepEqual(fails('hint.reviewer.maxTokens', lang, original.replace(from, to)), [], '可能发生或可能不发生均不等于不能发生');
  assert.deepEqual(fails('hint.reviewer.maxTokens', 'zh', zh + '无法识别的操作不能自动批准。'), [], '无关对象否定不反转额度风险');
  assert.deepEqual(fails('hint.reviewer.maxTokens', 'en', en + ' An unknown action cannot be approved.'), [], 'unrelated cannot does not negate the token event');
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
    ['hint.denyPatterns', 'zh', '每行填一条正则表达式。匹配后直接拒绝，不转人工。', '不转人工', '不转人工并交人工'],
    ['hint.denyPatterns', 'en', 'Enter one regular expression per line. A match denies the request without manual review.', 'without manual review', 'without manual review or delay'],
    ['help.reviewer.timeoutMs', 'zh', '排队通常单独计时。开启「排队计入审查时限」后，排队也占用这段时间。重试不会重新计时。', '重试不会重新计时', '重试不会重新计时这一点不变'],
    ['help.reviewer.timeoutMs', 'en', 'Queueing is timed separately by default. If you turn on “Count queue time toward review,” time in the queue also counts toward this limit. A retry does not reset the timer.', 'A retry does not reset the timer', 'A retry does not reset the timer in any case'],
  ];
  for (const [key, lang, original, from, to] of samples) {
    assert.deepEqual(fails(key, lang, original), []);
    assert.deepEqual(fails(key, lang, original.replace(from, to)), [], '真正负关系等义须保持');
    assert.deepEqual(fails(key, lang, original + (lang === 'zh' ? '这并非最终审批结果。' : ' This is not the final approval outcome.')), [], '无关对象取消不影响登记负义务');
  }
  for (const [key, lang, text, id] of [
    ['hint.denyPatterns', 'zh', '每行一条正则；匹配后直接拒绝。', '匹配后直接拒绝不转人工'],
    ['hint.denyPatterns', 'en', 'One regex per line; a match rejects outright.', '匹配后直接拒绝不转人工'],
    ['help.reviewer.timeoutMs', 'zh', '重试会重新计时。', '重试不重置时限'],
    ['help.reviewer.timeoutMs', 'en', 'A retry resets the timer.', '重试不重置时限'],
  ]) assert.ok(fails(key, lang, text).includes(id), '有限前后置取消须指向对应事实');
  for (const [text, id] of [
    ['总开关：规则检查＋LLM 审查＝正常接管；切换为「完全不接管」后，新的升权请求仍由插件接管、按宿主原审批流程处理。', 'off-no-takeover'],
    ['Master switch: rule check plus LLM review takes over. Switch to "Do not take over" and new escalation requests are still handled by this plugin, following the host\'s original approval flow.', 'off-no-takeover'],
  ]) assert.ok(checkModeHelpFacts(text).includes(id));
});

test('人工时限零值语义：不显示抢答卡片与转人工立即拒绝', () => {
  const zh = '人工时限为 0 时不显示可抢答的卡片；如果申请转交人工，就立即拒绝。自动审查仍使用自己的时限。';
  const en = 'At zero, the card is not available for an early manual answer. A manual handoff is denied immediately. Automatic review keeps its own time limit.';
  assert.deepEqual(fails('help.human.timeoutMs', 'zh', zh), []);
  assert.deepEqual(fails('help.human.timeoutMs', 'en', en), []);
  assert.ok(fails('help.human.timeoutMs', 'zh', zh.replace('不显示', '仍显示')).includes('零不显示抢答卡片'));
  assert.ok(fails('help.human.timeoutMs', 'en', en.replace('not available', 'still available')).includes('零不显示抢答卡片'));
  assert.ok(fails('help.human.timeoutMs', 'zh', zh.replace('立即拒绝', '延后拒绝')).includes('转人工立即拒绝'));
  assert.ok(fails('help.human.timeoutMs', 'en', en.replace('denied immediately', 'denied later')).includes('转人工立即拒绝'));
  assert.deepEqual(fails('help.human.timeoutMs', 'zh', zh + '直接拒绝模式不使用这份人工预算。'), []);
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

test('会话文件上限只绑定最旧文件淘汰，其他文件不删除不污染', () => {
  const zh = '记录跟随产生它的会话。界面每次回读最近一个窗口（默认 200 条，随 ui.trace.maxRecords 可配置）；单字段详情长度按 ui.trace.maxBytes（默认 8192 字节）在读取时裁剪，0 表示不裁剪；已结束会话文件数超过 ui.trace.diskKeepSessions 或总占用超过 ui.trace.diskMaxBytes 时，只删除最久未写入的已结束会话；0 表示关闭该维度自动清扫，不删除已有记录。减少采集不删除已有记录；需长期留存请在清扫前备份。';
  const en = 'Records follow the session that produced them. Each read-back shows the most recent window (200 entries by default, configurable via ui.trace.maxRecords); detail fields are trimmed on read to ui.trace.maxBytes (8192 bytes by default; 0 disables trimming); finished session files beyond ui.trace.diskKeepSessions or total size beyond ui.trace.diskMaxBytes are pruned oldest-idle-finished-first; 0 disables that dimension\'s automatic cleanup and does not delete existing records. Reducing capture never deletes existing records; back up before cleanup if you need long-term retention.';
  const neighbor = { zh: '备份文件不删除。', en: 'Backup files are not deleted.' };
  for (const [lang, current] of [['zh', zh], ['en', en]]) {
    assert.deepEqual(fails('view.retention', lang, current + ' ' + neighbor[lang]), []);
    assert.deepEqual(fails('view.retention', lang, neighbor[lang] + ' ' + current), []);
  }
  assert.deepEqual(fails('view.retention', 'zh', zh + '会话文件数在限额内时保留全部。'), [], '正确未超限且不删除分支不污染已达上限的淘汰义务');
  assert.deepEqual(fails('view.retention', 'en', en + ' The file count stays within the limit and all files remain.'), []);
  assert.ok(fails('view.retention', 'zh', zh.replace('只删除最久未写入', '不删除最久未写入')).includes('超文件上限删最旧'));
  assert.ok(fails('view.retention', 'en', en.replace('oldest-idle-finished-first', 'first-in-first-out')).includes('超文件上限删最旧'));
});

test('拒绝不能只当对立动作宾语，零立即动作不能被可能性弱化', () => {
  const rule = '每行填一条正则表达式。匹配后直接拒绝，不转人工。';
  assert.ok(fails('hint.denyPatterns', 'zh', rule.replace('直接拒绝', '直接允许')).includes('匹配后直接拒绝不转人工'));
  assert.deepEqual(fails('hint.denyPatterns', 'zh', rule + '其他规则允许而非拒绝。'), []);
  assert.ok(fails('hint.denyPatterns', 'en', 'Enter one regular expression per line. A match permits the request without manual review.').includes('匹配后直接拒绝不转人工'));
  assert.ok(fails('hint.reviewer.timeoutMs', 'en', 'Wait limit (ms); 0 may time out immediately.').includes('零值正向关系被否定'));
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'en', 'Wait limit (ms), used only when the fallback is Ask; 0 times out immediately. Another operation may reject later.'), []);
});

test('零值的不是可能而是立即按同动作归一，保留后来直接反转', () => {
  const samples = [
    ['hint.reviewer.timeoutMs', 'zh', '审查等待上限（毫秒）；0 不是可能立即超时，而是立即超时。', '0 不立即超时。'],
    ['hint.reviewer.timeoutMs', 'en', 'Auto-review wait limit (ms); 0 does not mean it may time out immediately; it means it times out immediately.', ' 0 does not time out immediately.'],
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

test('人工时限零值：不显示抢答卡片与转人工立即拒绝各自绑定', () => {
  const zh = '人工时限为 0 时不显示可抢答的卡片；如果申请转交人工，就立即拒绝。自动审查仍使用自己的时限。';
  const en = 'At zero, the card is not available for an early manual answer. A manual handoff is denied immediately. Automatic review keeps its own time limit.';
  for (const [lang, current] of [['zh', zh], ['en', en]]) assert.deepEqual(fails('help.human.timeoutMs', lang, current), []);
  assert.ok(fails('help.human.timeoutMs', 'zh', zh.replace('不显示', '仍显示')).includes('零不显示抢答卡片'));
  assert.ok(fails('help.human.timeoutMs', 'en', en.replace('not available', 'still available')).includes('零不显示抢答卡片'));
  assert.ok(fails('help.human.timeoutMs', 'zh', zh.replace('立即拒绝', '延后拒绝')).includes('转人工立即拒绝'));
  assert.ok(fails('help.human.timeoutMs', 'en', en.replace('denied immediately', 'denied later')).includes('转人工立即拒绝'));
});

test('四个时限的零值只绑定当前对象，另一通知长度零值不反转它', () => {
  const reported = '自动审查的等待上限（毫秒）；0 立即超时。通知长度上限为 0 时，不会立即拒绝审批。';
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', reported), [], '原报告准确输入');
  const current = '自动审查的等待上限（毫秒）；0 立即超时。';
  const notice = '通知长度上限为 0 时，不会立即拒绝审批。';
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', notice + current), []);
  assert.deepEqual(fails('hint.reviewer.timeoutMs', 'zh', '自动审查的等待上限（毫秒）；0 立即超时，通知长度上限为 0 时，不会立即拒绝审批。'), []);
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', current + notice + '0 不会立即超时。').includes('零值含义反转'), '无显式对象的零值仍继承当前时限');
  assert.ok(fails('hint.reviewer.timeoutMs', 'zh', current + '通知长度上限为 0 时，不会立即拒绝审批，审查等待上限为 0 时，不会立即超时。').includes('零值含义反转'), '同句另一对象不得遮当前时限错误');
});

test('反例：说明缺失整条报缺失', () => {
  assert.deepEqual(fails('hint.mode', 'zh', ''), ['说明缺失']);
  assert.deepEqual(fails('hint.mode', 'zh', undefined), ['说明缺失']);
});
