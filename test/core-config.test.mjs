// 新配置 schema 与退役字段只读占位（design §9.1—§9.5；退役字段见 §9.3；没有迁移检测；requirements §5.2、§5.3）。
//
// 运行：node --import ./tools/_host-hooks.mjs --test --experimental-test-isolation=none test/core-config.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { isVolatile } from '@deepseek-ai/cosmokit';
import {
  CONFIG_WRITE_INVALID,
  CONFIG_WRITE_RETIRED_FIELD,
  Config,
  backtrackingRiskOf,
  checkConfigWrite,
  checkExplicitNulls,
  checkPattern,
  configWriteErrorOf,
  normalizeConfig,
  parentModelRuleKey,
  retiredFieldsOf,
  splitModelRef,
  sourceOfKeyedPath,
  sourceOfPath,
  validateConfigWrite,
  validateEffectiveConfig,
  REVIEWER_TIMEOUT_DEFAULT_MS,
} from '../lib/config.js';
import { MS_MAX } from '../lib/core/constants.js';
import { CONFIG_SOURCE_PATHS, readConfigLayers } from '../lib/index.js';
import { configSourcesSchema } from '../typert.host.js';
import { readFileSync } from 'node:fs';

const VOLATILE_PATHS = [
  'mode', 'allowEscalationTo', 'fallback', 'rules.h2Mode',
  'trigger.presets', 'trigger.unknown', 'trigger.subagents',
  'reviewer.model', 'reviewer.parentModelRules', 'reviewer.timeoutMs', 'reviewer.allowShareReads',
  'human.timeoutMs',
  'concurrency.max', 'concurrency.perTask', 'concurrency.models',
  'ui.cardStyleDuringReview', 'ui.inject',
  'ui.trace.ownView', 'ui.trace.capture', 'ui.trace.turnSummary', 'ui.trace.diskKeepSessions', 'ui.trace.diskMaxBytes',
  'language.ui', 'language.prompt',
];
const NON_VOLATILE_PATHS = ['enabled', 'audit.enabled', 'audit.includePrompt', 'audit.includeRaw', 'audit.maxLineBytes', 'context.redactPatterns'];
const at = (object, path) => path.split('.').reduce((node, key) => node?.[key], object);

// ── 默认值（requirements §5.3） ──────────────────────────────────────────

test('默认值：§5.3 全部生效字段按设计落值，退役字段不进生效配置', () => {
  const raw = Config({});
  const cfg = normalizeConfig(raw);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, 'rules');
  assert.equal('tools' in cfg, false, '旧工具名单已退役，生效配置不含它');
  assert.equal('denyPatterns' in cfg, false, '用户文本拒绝规则已退役，生效配置不含它');
  assert.equal(cfg.allowEscalationTo, 'danger-full-access');
  assert.equal('unknownSubject' in cfg, false, 'unknownSubject 已退役：无法辨认的动作固定拒绝');
  assert.deepEqual(cfg.rules, { h2Mode: 'strict' });
  assert.equal(cfg.fallback, 'reject');
  assert.deepEqual(cfg.trigger, { presets: ['auto-approve'], unknown: 'skip', subagents: 'review' });
  assert.equal(cfg.reviewer.model, '');
  assert.deepEqual(cfg.reviewer.parentModelRules, []);
  assert.equal('byParentModel' in cfg.reviewer, false, '旧 byParentModel 已退役，不进生效配置');
  assert.equal('reusePastAnalyses' in cfg.reviewer, false, 'reusePastAnalyses 已退役');
  assert.equal(cfg.reviewer.timeoutMs, 180000);
  assert.equal(REVIEWER_TIMEOUT_DEFAULT_MS, 180000);
  for (const key of ['maxTokens', 'temperature', 'interpreterHints']) {
    assert.equal(key in cfg.reviewer, false, `reviewer.${key} 已退役，生效配置不含它`);
  }
  assert.equal(cfg.reviewer.allowShareReads, false, '共享盘读取默认关闭：新装与从没有此设置的版本升级都是关闭（需求 3.2.2）');
  assert.deepEqual(cfg.human, { timeoutMs: 300000 });
  assert.equal('timeoutFrom' in cfg.human, false, 'human.timeoutFrom 已退役：固定从转交起算');
  assert.deepEqual(cfg.concurrency, { max: 4, perTask: 1, models: [] });
  assert.deepEqual(cfg.ui.trace, { ownView: true, capture: 'summary', turnSummary: true, diskKeepSessions: '', diskMaxBytes: '' }, '磁盘清扫默认留空：不限；旧 0 读取时归一为 ""');
  assert.equal('maxRecords' in cfg.ui.trace, false);
  assert.equal('maxBytes' in cfg.ui.trace, false);
  assert.equal('legacyRow' in cfg.ui.trace, false);
  assert.equal(cfg.ui.cardStyleDuringReview, 'compact');
  assert.equal('humanCardDuringReview' in cfg.ui, false);
  assert.deepEqual(cfg.language, { ui: 'auto', prompt: 'en' });
  assert.equal('agent' in cfg.language, false, 'language.agent 已退役，只在读取时作 language.prompt 回退');
  assert.equal(cfg.ui.inject, 'all');
  assert.equal('injectMaxBytes' in cfg.ui, false);
  assert.deepEqual(cfg.audit, { enabled: true, includePrompt: false, includeRaw: false, maxLineBytes: 4096 });
  assert.equal('migration' in cfg, false, '迁移状态机已退役，生效配置不含 migration');
  assert.equal(Array.isArray(cfg.context.redactPatterns), true);
  assert.ok(cfg.context.redactPatterns.length > 0, '出口清单随包默认');
});

test('退役字段不在设置表单：tools 与 denyPatterns 不是 volatile 控件，也不参与默认值材料化', () => {
  const raw = Config({});
  assert.equal('tools' in Config({}), false, '默认配置不含退役名单');
  assert.equal('denyPatterns' in Config({}), false, '默认配置不含退役规则');
  const cfg = normalizeConfig(Config({ tools: ['bash'], denyPatterns: ['x'] }));
  assert.equal('tools' in cfg, false);
  assert.equal('denyPatterns' in cfg, false);
});

test('volatile 标记：设置页可编辑字段全部 volatile，配置文件字段不 volatile', () => {
  const raw = Config({});
  for (const path of VOLATILE_PATHS) assert.equal(isVolatile(at(raw, path)), true, `${path} 应为 volatile 引用`);
  for (const path of NON_VOLATILE_PATHS) assert.equal(isVolatile(at(raw, path)), false, `${path} 不应为 volatile 引用`);
});

test('热改生效：宿主原地替换 volatile 引用后，下一次读取取得新值（design §9.4）', () => {
  const raw = Config({});
  assert.equal(normalizeConfig(raw).mode, 'rules');
  raw.mode = Config({ mode: 'off' }).mode;
  raw.reviewer.timeoutMs = Config({ reviewer: { timeoutMs: 0 } }).reviewer.timeoutMs;
  const cfg = normalizeConfig(raw);
  assert.equal(cfg.mode, 'off');
  assert.equal(cfg.reviewer.timeoutMs, 0);
  // 嵌套 volatile 对象（parentModelRules）同样按引用解包。
  raw.reviewer.parentModelRules = Config({ reviewer: { parentModelRules: [{ match: { model: 'p/m' }, target: { provider: 'q', model: 'n' } }] } }).reviewer.parentModelRules;
  assert.equal(normalizeConfig(raw).reviewer.parentModelRules.length, 1);
});

test('共享盘读取开关 reviewer.allowShareReads：默认关闭、只有严格 true 开启、非布尔拒绝、热改后下一次读取得到新值', () => {
  assert.equal(normalizeConfig(Config({})).reviewer.allowShareReads, false, '缺席即关闭');
  assert.equal(normalizeConfig(Config({ reviewer: { allowShareReads: true } })).reviewer.allowShareReads, true);
  assert.equal(normalizeConfig(Config({ reviewer: { allowShareReads: false } })).reviewer.allowShareReads, false);
  // 审查入口按 `=== true` 读数：非布尔值在装载与写通道都被拒绝，不会被当成开启；`null` 在装载时按缺席处理（默认关闭），
  // 写通道仍拒绝它（在场键必须是布尔）。字符串 `"true"`、数字 `1`、`"yes"` 装载与写通道都拒绝。
  for (const bad of ['true', 1, 'yes']) {
    const value = { reviewer: { allowShareReads: bad } };
    assert.throws(() => Config(value), undefined, `reviewer.allowShareReads=${JSON.stringify(bad)} 装载必须拒绝`);
    assert.equal(validateConfigWrite(value).ok, false, `reviewer.allowShareReads=${JSON.stringify(bad)} 写通道必须拒绝`);
  }
  assert.equal(normalizeConfig(Config({ reviewer: { allowShareReads: null } })).reviewer.allowShareReads, false, 'null 装载按缺席：关闭');
  assert.equal(validateConfigWrite({ reviewer: { allowShareReads: null } }).ok, false, 'null 写通道拒绝');
  // 经配置替身保存后下一次读取得到新值；另一份配置实例不随之改变（热改只作用于被替换的那份引用）。
  const raw = Config({});
  raw.reviewer.allowShareReads = Config({ reviewer: { allowShareReads: true } }).reviewer.allowShareReads;
  assert.equal(normalizeConfig(raw).reviewer.allowShareReads, true, '热改生效');
  assert.equal(normalizeConfig(Config({})).reviewer.allowShareReads, false, '另一份配置仍是默认关闭');
});

test('0.3.0 r2 新字段与退役别名：rules.h2Mode、ui.cardStyleDuringReview、language.prompt、旧 language.agent 回退', () => {
  assert.equal(normalizeConfig(Config({ rules: { h2Mode: 'recurse-and-autovar' } })).rules.h2Mode, 'recurse-and-autovar');
  assert.equal(normalizeConfig(Config({})).ui.cardStyleDuringReview, 'compact');
  assert.equal(normalizeConfig(Config({ ui: { cardStyleDuringReview: 'expanded' } })).ui.cardStyleDuringReview, 'expanded');
  assert.equal(normalizeConfig(Config({})).language.prompt, 'en');
  assert.equal(normalizeConfig(Config({ language: { prompt: 'zh' } })).language.prompt, 'zh');
  // 旧 language.agent 只在未显式写 prompt 时作为回退（仅 zh/en）；不进入生效配置。
  assert.equal(normalizeConfig(Config({ language: { agent: 'zh' } })).language.prompt, 'zh');
  assert.equal(normalizeConfig(Config({ language: { agent: 'zh', prompt: 'en' } })).language.prompt, 'en');
  assert.equal('agent' in normalizeConfig(Config({ language: { agent: 'zh' } })).language, false);
  assert.equal(validateConfigWrite({ language: { agent: 'zh' } }).ok, false, '旧键经写通道仍按退役字段拒绝');
  assert.equal(validateConfigWrite({ language: { agent: 'zh' } }).code, CONFIG_WRITE_RETIRED_FIELD);
  // 退役字段与只读占位内容非法也不阻止装载，不进生效配置。
  const cfg = normalizeConfig(Config({
    unknownSubject: 'ask',
    trigger: { auditEverySkip: true },
    reviewer: { reusePastAnalyses: true },
    human: { timeoutFrom: 'handoff' },
    concurrency: { queueMax: 0, queueTimeoutMs: 0, queueCountsTowardReview: true, perSession: 5 },
    ui: { humanCardDuringReview: false, trace: { legacyRow: true } },
    language: { agent: 'zh', ui: 'auto' },
  }));
  assert.equal('unknownSubject' in cfg, false);
  assert.equal('auditEverySkip' in cfg.trigger, false);
  assert.equal('reusePastAnalyses' in cfg.reviewer, false);
  assert.equal('timeoutFrom' in cfg.human, false);
  assert.deepEqual(cfg.concurrency, { max: 4, perTask: 1, models: [] }, '旧 perSession 不迁移到 perTask，按默认 1 生效');
  assert.equal('humanCardDuringReview' in cfg.ui, false);
  assert.equal(cfg.ui.cardStyleDuringReview, 'compact');
  assert.equal('legacyRow' in cfg.ui.trace, false);
  assert.equal(cfg.language.prompt, 'zh', '旧 language.agent=zh 作为 prompt 回退');
});

// ── 零值与范围（requirements §5.2；INV-11） ───────────────────────────────

test('零值与上限：0 与非法上限必成字段错误，不静默回落默认；旧 disk*=0 归一为 ""（不限）', () => {
  // 仍合法的零值字段原样保留。
  const cfg = normalizeConfig(Config({
    reviewer: { timeoutMs: 0, maxTokens: 0, temperature: 0 },
    human: { timeoutMs: 0 },
    audit: { maxLineBytes: 0 },
    trigger: { presets: [] },
    concurrency: { max: '', perTask: 1 },
    ui: { trace: { diskKeepSessions: 0, diskMaxBytes: 0 } },
  }));
  assert.equal(cfg.reviewer.timeoutMs, 0, 'timeoutMs=0 保持立即超时');
  for (const key of ['maxTokens', 'temperature']) assert.equal(key in cfg.reviewer, false, `退役 reviewer.${key} 不进生效配置`);
  assert.equal(cfg.human.timeoutMs, 0);
  assert.deepEqual(cfg.concurrency, { max: '', perTask: 1, models: [] });
  assert.equal(cfg.ui.trace.diskKeepSessions, '', '旧 0 读取归一为 ""（不限）');
  assert.equal(cfg.ui.trace.diskMaxBytes, '', '旧 0 读取归一为 ""（不限）');
  assert.equal(cfg.audit.maxLineBytes, 0);
  assert.deepEqual(cfg.trigger.presets, []);
  // 非法上限必须报错，不回落默认：`concurrency.max` 为 0/负数/小数/字符串；`models[].max` 缺键/0/空串。
  for (const bad of [0, -1, 1.5, '2', true]) {
    assert.throws(() => normalizeConfig(Config({ concurrency: { max: bad } })), /concurrency\.max/u, `concurrency.max=${String(bad)} 必须拒绝`);
  }
  assert.throws(() => normalizeConfig(Config({ concurrency: { max: 0 } })), /须留空（不限）或填 >= 1 的整数/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { perTask: 0 } })), /concurrency\.perTask/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [{ provider: 'p', model: 'm', max: 0 }] } })), /concurrency\.models\[0\]\.max/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [{ provider: 'p', model: 'm' }] } })), /concurrency\.models\[0\]\.max/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [{ provider: 'p', model: 'm', max: '' }] } })), /concurrency\.models\[0\]\.max/u);
  // 显式 null 经 checkExplicitNulls 拒绝、读取校验同样拒绝，不静默回落默认。
  assert.throws(() => checkExplicitNulls({ concurrency: { max: null } }), /concurrency\.max/u, '显式 null 仍非法');
  assert.throws(
    () => normalizeConfig({ ...Config({}), concurrency: { ...Config({}).concurrency, max: null } }),
    /concurrency\.max/u,
  );
});

test('毫秒字段：2147483647 通过、2147483648 与负数和小数拒绝，字符串数字可见拒绝', () => {
  for (const [section, field] of [['reviewer', 'timeoutMs'], ['human', 'timeoutMs']]) {
    assert.doesNotThrow(() => normalizeConfig(Config({ [section]: { [field]: MS_MAX } })));
    for (const bad of [MS_MAX + 1, -1, 1.5, '5']) {
      // 装载层由 schema 拒绝（schemastery ValidationError）；读取层再由逐项校验拒绝。
      assert.throws(() => Config({ [section]: { [field]: bad } }), undefined, `${section}.${field}=${String(bad)} 装载必须拒绝`);
      const bypass = normalizeConfig(Config({}));
      bypass[section][field] = bad;
      assert.throws(() => normalizeConfig(bypass), /配置无效/u, `${section}.${field}=${String(bad)} 读取必须拒绝`);
      const verdict = validateConfigWrite({ [section]: { [field]: bad } });
      assert.equal(verdict.ok, false, `写通道拒绝 ${section}.${field}=${String(bad)}`);
    }
  }
});

test('退役的温度、回复上限、解释器提醒与记录读取/通知长度字段：旧配置可装载但不校验、不生效，写通道拒绝', () => {
  const legacy = {
    reviewer: { maxTokens: 77, temperature: 0.5, interpreterHints: false },
    ui: { injectMaxBytes: 64, trace: { maxRecords: 5, maxBytes: 1024 } },
  };
  const raw = Config(legacy);
  assert.equal(raw.reviewer.maxTokens, 77, '旧值原样可读');
  assert.equal(raw.reviewer.temperature, 0.5);
  assert.equal(raw.reviewer.interpreterHints, false);
  assert.equal(raw.ui.injectMaxBytes, 64);
  assert.equal(raw.ui.trace.maxRecords, 5);
  assert.equal(raw.ui.trace.maxBytes, 1024);
  const cfg = normalizeConfig(raw);
  for (const key of ['maxTokens', 'temperature', 'interpreterHints']) assert.equal(key in cfg.reviewer, false);
  assert.equal('injectMaxBytes' in cfg.ui, false);
  for (const key of ['maxRecords', 'maxBytes']) assert.equal(key in cfg.ui.trace, false);
  // 旧值本身不合法也不阻止装载或写入口放行其他有效修改（退役字段不再参与生效校验）。
  const nonsense = { reviewer: { maxTokens: 'many', temperature: 9, interpreterHints: 'yes' }, ui: { injectMaxBytes: -1, trace: { maxRecords: 1.5, maxBytes: 'big' } } };
  assert.doesNotThrow(() => normalizeConfig(Config(nonsense)));
  assert.deepEqual(checkConfigWrite({ ...nonsense, mode: 'off' }, { allowRetired: true }), { ok: true });
  for (const value of [
    { reviewer: { maxTokens: 1 } },
    { reviewer: { temperature: 0 } },
    { reviewer: { interpreterHints: true } },
    { ui: { injectMaxBytes: 1 } },
    { ui: { trace: { maxRecords: 1 } } },
    { ui: { trace: { maxBytes: 1 } } },
  ]) {
    const strict = checkConfigWrite(value);
    assert.equal(strict.ok, false, `${JSON.stringify(value)} 严格写入必须拒绝`);
    assert.equal(strict.code, CONFIG_WRITE_RETIRED_FIELD);
  }
});

test('枚举闭集：非法值在装载与写通道都拒绝，不回落默认', () => {
  for (const [section, field, bad] of [
    ['mode', '', 'sometimes'], ['allowEscalationTo', '', 'read-only'], ['fallback', '', 'allow'],
    ['trigger', 'unknown', 'review-or-skip'], ['trigger', 'subagents', 'deny'],
    ['ui', 'inject', 'some'], ['ui', 'trace', 'debug'], ['language', 'ui', 'zh-CN'],
    ['language', 'prompt', 'fr'], ['ui', 'cardStyleDuringReview', 'wide'], ['rules', 'h2Mode', 'lenient'],
  ]) {
    const value = section === 'ui' && field === 'trace' ? { ui: { trace: { capture: bad } } } : (field ? { [section]: { [field]: bad } } : { [section]: bad });
    assert.throws(() => Config(value), undefined, `${section}${field ? `.${field}` : ''}=${bad} 装载必须拒绝`);
    assert.equal(validateConfigWrite(value).ok, false, `${section}${field ? `.${field}` : ''}=${bad} 写通道必须拒绝`);
  }
  // allowEscalationTo 不接受 read-only：它是合法沙箱模式但不是升权目标。
  assert.equal(validateConfigWrite({ allowEscalationTo: 'read-only' }).ok, false);
});

test('字符串清单容量与去重：trigger.presets；退役的 tools/denyPatterns 旧值不参与生效校验', () => {
  assert.throws(() => normalizeConfig(Config({ trigger: { presets: ['auto-approve', 'auto-approve'] } })), /重复/u);
  assert.throws(() => normalizeConfig(Config({ trigger: { presets: Array.from({ length: 65 }, (_, i) => `p${i}`) } })), /容量/u);
  assert.doesNotThrow(() => normalizeConfig(Config({ trigger: { presets: Array.from({ length: 64 }, (_, i) => `p${i}`) } })));
  // 旧字段的容量、重复与不可编译正则都不再校验：它们不进入生效配置。
  const legacy = {
    tools: Array.from({ length: 300 }, (_, i) => `t${i % 2 === 0 ? 0 : i}`),
    denyPatterns: ['['],
  };
  assert.doesNotThrow(() => normalizeConfig(Config(legacy)), '旧字段带着非法值仍能装载');
  const cfg = normalizeConfig(Config(legacy));
  assert.equal('tools' in cfg, false);
  assert.equal('denyPatterns' in cfg, false);
  // 退役值不进入写通道的生效校验；旧字段原样留在用户层，运行时不再读取其值，只由 retiredFieldsOf 登记它在场供诊断。
  assert.equal(checkConfigWrite({ denyPatterns: ['['] }, { allowRetired: true }).ok, true, '写入口不校验退役字段的旧值');
  assert.equal(checkConfigWrite({ tools: ['a', 'a'] }, { allowRetired: true }).ok, true);
});

test('context.redactPatterns 编译校验：普通串默认忽略大小写；/src/flags 允许 i m s u g y，拒绝重复标志与不可编译；回溯形态提示', () => {
  const ok = ['mkfs', String.raw`(^|\s)dd\s+.*of=/dev/`, '/foo\\(bar/', '/abc/i', '/abc/msu', '/abc/g', '/abc/y', '/abc/'];
  for (const pattern of ok) {
    assert.doesNotThrow(() => normalizeConfig(Config({ context: { redactPatterns: [pattern] } })), `${pattern} 应可编译`);
    assert.equal(validateConfigWrite({ context: { redactPatterns: [pattern] } }).ok, true);
  }
  // `/api/v1/` 这类首尾带斜杠的路径串：显式形式未写标志时同样默认忽略大小写。
  assert.equal(checkPattern('/api/v1/').source, 'api/v1');
  assert.equal(checkPattern('/api/v1/').flags, 'i');
  assert.equal(checkPattern('/abc/m').flags, 'm');
  assert.equal(checkPattern('/abc/g').flags, 'g');
  assert.equal(checkPattern('/abc/y').flags, 'y');
  for (const pattern of ['', '/abc/gg', '/abc/x', '/abc/ii', '/foo(bar/', '/a/b/c']) {
    assert.throws(() => normalizeConfig(Config({ context: { redactPatterns: [pattern] } })), /context\.redactPatterns\[0\]/u, `${pattern} 装载时应标无效`);
    assert.equal(validateConfigWrite({ context: { redactPatterns: [pattern] } }).ok, false, '保存通道仍拒绝');
  }
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['/x/g'] } }).ok, true);
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['/x/y'] } }).ok, true);
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['/x/s', 'foo'] } }).ok, true);
  // 灾难性回溯形态：保存时给出提示，不拒绝；普通量词不误报。
  const risky = validateConfigWrite({ context: { redactPatterns: ['(a+)+$', '(\\w+\\s?)+$', '/x/.*'] } });
  assert.equal(risky.ok, true);
  assert.equal(risky.warnings.length, 2, `(a+)+$ 与 (\\w+\\s?)+$ 提示；/x/.* 不是嵌套量词`);
  assert.match(risky.warnings[0], /context\.redactPatterns\[0\].*回溯/u);
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['^\\d+$', 'a+b*c?'] } }).warnings, undefined);
  assert.equal(backtrackingRiskOf('rm -rf'), undefined);
});

test('parentModelRules：匹配条件判重（不按行序）、目标分列校验、容量', () => {
  const rule = (match, target) => ({ match, target });
  assert.doesNotThrow(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ model: 'p/m' }, { provider: 'q', model: 'n' }), rule({ provider: 'other', model: 'p/m' }, { provider: 'q', model: 'n' })] } })));
  // provider 空串与 null 同义（任意 provider），两行条件重复。
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ provider: null, model: 'a' }, { provider: 'p', model: 'm' }), rule({ provider: '', model: ' a ' }, { provider: 'p', model: 'm' })] } })), /重复/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ model: '' }, { provider: 'p', model: 'm' })] } })), /match\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ model: 'a' }, { provider: '', model: 'm' })] } })), /target\.provider/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ model: 'a' }, { provider: 'p', model: '' })] } })), /target\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: [rule({ provider: 3, model: 'a' }, { provider: 'p', model: 'm' })] } })), /match\.provider/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { parentModelRules: Array.from({ length: 65 }, (_, i) => rule({ model: `p/m${i}` }, { provider: 'q', model: 'n' })) } })), /容量/u);
  assert.equal(parentModelRuleKey(null, 'a'), parentModelRuleKey('', ' a '));
  assert.deepEqual(splitModelRef('zai/glm/5.4'), { provider: 'zai', model: 'glm/5.4' });
  assert.equal(splitModelRef('/m'), undefined);
  assert.equal(splitModelRef('p/'), undefined);
  assert.equal(splitModelRef('plain'), undefined);
});

test('reviewer.model：provider/model 或 { model, effort }；旧 byParentModel 只读占位', () => {
  for (const good of ['', 'zai/glm-5.4', { model: 'zai/glm-5.4', effort: 'high' }]) {
    assert.deepEqual(normalizeConfig(Config({ reviewer: { model: good } })).reviewer.model, good);
  }
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: 'plain' } })), /reviewer\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: { model: 'plain', effort: 'low' } } })), /reviewer\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: { model: 'a/b', effort: 3 } } })), /effort/u);
  const table = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`p/m${i}`, 'q/n']));
  const cfg = normalizeConfig(Config({ reviewer: { byParentModel: { ...table, 'p/extra': 'plain' } } }));
  assert.equal('byParentModel' in cfg.reviewer, false, '退役字段不校验、不进入生效配置');
});

test('concurrency.models：完整路由分列、旧版合写路由拆分、重复完整路由拒绝、max 必填正整数、容量', () => {
  const row = (provider, model, max) => ({ provider, model, max });
  assert.deepEqual(normalizeConfig(Config({ concurrency: { models: [row('p', 'm', 1)] } })).concurrency.models, [row('p', 'm', 1)]);
  // ISS-632 升级：旧版已保存的 {model:"供应商/模型", max} 按首个 / 拆分；max 必填正整数，旧 0 行升级后报可见错误。
  assert.deepEqual(
    normalizeConfig(Config({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 2 }, { model: 'p/m/n', max: 3 }] } })).concurrency.models,
    [row('zai', 'glm-5.4', 2), row('p', 'm/n', 3)],
  );
  assert.throws(
    () => normalizeConfig(Config({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 0 }] } })),
    /concurrency\.models\[0\]\.max/u,
    '旧 max=0 行不静默回落，报字段错误',
  );
  // 写入口必须与读取同一口径：旧行原样保存不能被拒，拆不出 provider 的行仍拒绝。
  assert.deepEqual(checkConfigWrite({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 2 }] } }), { ok: true });
  assert.equal(checkConfigWrite({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 0 }] } }).ok, false);
  // 拆分后两段也 trim，避免“校验能过、调度器按含空格路由精确匹配而静默不生效”。
  assert.deepEqual(
    normalizeConfig(Config({ concurrency: { models: [{ model: '  zai / glm-5.4  ', max: 4 }] } })).concurrency.models,
    [row('zai', 'glm-5.4', 4)],
  );
  assert.equal(checkConfigWrite({ concurrency: { models: [{ model: 'zai / glm-5.4', max: 4 }] } }).ok, true);
  assert.equal(checkConfigWrite({ concurrency: { models: [{ model: 'm', max: 1 }] } }).ok, false);
  // 显式坏类型的 provider 不当作缺席：两入口都按原校验拒绝，不被改写成合法路由。
  // 这些形状不经宿主 schema 直接进入读取归一／写入口，核对插件自身不依赖 schema 先行拦截。
  for (const provider of [123, null, {}, true]) {
    const bad = { concurrency: { models: [{ provider, model: 'zai/glm-5.4', max: 1 }] } };
    assert.throws(() => normalizeConfig(bad), /concurrency\.models\[0\]\.provider 必须是非空字符串/u, String(provider));
    assert.equal(checkConfigWrite(bad).ok, false, String(provider));
  }
  // 空串与空白串仍视为缺席（宿主 schema 的默认值是空串），照常拆分。
  assert.deepEqual(
    normalizeConfig(Config({ concurrency: { models: [{ provider: '', model: 'zai/glm-5.4', max: 1 }, { provider: '   ', model: 'p/m', max: 2 }] } })).concurrency.models,
    [row('zai', 'glm-5.4', 1), row('p', 'm', 2)],
  );
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [row('p', 'm', 1), row(' p ', 'm', 2)] } })), /重复/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [row('p', 'm', -1)] } })), /max/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: [row('', 'm', 1)] } })), /provider/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { models: Array.from({ length: 33 }, (_, i) => row('p', `m${i}`, 1)) } })), /容量/u);
  assert.throws(() => normalizeConfig(Config({ concurrency: { max: -1 } })), /concurrency\.max/u);
});

// ── 退役字段只读兼容（design §9.3） ─────────────────────────────────────

test('退役字段：旧配置能装载、旧值可被检测读取，但生效配置不含它们', () => {
  const legacy = {
    reviewProtection: { enabled: false, operation: true, patterns: ['a'] },
    breaker: { consecutiveDenials: 3, windowSize: 50, windowDenials: 10, cooldownMs: 600000 },
    evidence: { maxToolCalls: 6, 'history': { enabled: false } },
    authorization: { allowCrossTurn: true },
    context: { maxTranscriptBytes: 1, includeToolResults: false, redactPatterns: ['custom'] },
    reviewer: { maxToolSteps: 9, toolTimeoutMs: 5000, timeoutMs: 0, maxTokens: 77, temperature: 0.5, interpreterHints: false },
    ui: { injectMaxBytes: 128, trace: { fileMaxLines: 3, maxRecords: 5, maxBytes: 1024 } },
  };
  const raw = Config(legacy);
  assert.equal(raw.reviewProtection.enabled, false, '旧值原样可读');
  assert.equal(raw.breaker.cooldownMs, 600000);
  assert.equal(raw.ui.trace.fileMaxLines, 3);
  assert.equal(raw.ui.trace.maxRecords, 5);
  assert.equal(raw.ui.trace.maxBytes, 1024);
  assert.equal(raw.ui.injectMaxBytes, 128);
  assert.equal(raw.reviewer.maxTokens, 77);
  assert.equal(raw.reviewer.temperature, 0.5);
  assert.equal(raw.reviewer.interpreterHints, false);
  const cfg = normalizeConfig(raw);
  assert.equal('reviewProtection' in cfg, false);
  assert.equal('breaker' in cfg, false);
  assert.equal('evidence' in cfg, false);
  assert.equal('authorization' in cfg, false);
  assert.equal('maxToolSteps' in cfg.reviewer, false);
  assert.equal('toolTimeoutMs' in cfg.reviewer, false);
  assert.equal('maxTokens' in cfg.reviewer, false);
  assert.equal('temperature' in cfg.reviewer, false);
  assert.equal('interpreterHints' in cfg.reviewer, false);
  assert.equal('injectMaxBytes' in cfg.ui, false);
  assert.equal('maxTranscriptBytes' in cfg.context, false);
  assert.equal('includeToolResults' in cfg.context, false);
  assert.equal('fileMaxLines' in cfg.ui.trace, false);
  assert.equal('maxRecords' in cfg.ui.trace, false);
  assert.equal('maxBytes' in cfg.ui.trace, false);
  assert.equal(cfg.reviewer.timeoutMs, 0, '退役值不影响仍适用字段的零值');
  assert.deepEqual(cfg.context.redactPatterns, ['custom'], '仍适用字段保留用户值');
  const retired = retiredFieldsOf(legacy);
  const paths = retired.map((entry) => entry.path).sort();
  assert.deepEqual(paths, [
    'authorization.allowCrossTurn', 'breaker.consecutiveDenials', 'breaker.cooldownMs', 'breaker.windowDenials', 'breaker.windowSize',
    'context.includeToolResults', 'context.maxTranscriptBytes', 'evidence.history.enabled', 'evidence.maxToolCalls',
    'reviewProtection.enabled', 'reviewProtection.operation', 'reviewProtection.patterns',
    'reviewer.interpreterHints', 'reviewer.maxTokens', 'reviewer.maxToolSteps', 'reviewer.temperature', 'reviewer.toolTimeoutMs',
    'ui.injectMaxBytes', 'ui.trace.fileMaxLines', 'ui.trace.maxBytes', 'ui.trace.maxRecords',
  ]);
  assert.equal(retired.find((entry) => entry.path === 'reviewProtection.enabled').value, false);
  assert.equal(retired.find((entry) => entry.path === 'ui.injectMaxBytes').value, 128);
  for (const path of paths) assert.equal(isVolatile(at(raw, path)), false, `${path} 不应是 volatile（不出现在设置表单）`);
});

test('写通道不接受退役字段：在场即拒绝并指出路径；空退役分节可接受', () => {
  for (const value of [
    { reviewProtection: { enabled: true } },
    { breaker: { cooldownMs: 1 } },
    { reviewer: { maxToolSteps: 3 } },
    { reviewer: { maxTokens: 1 } },
    { reviewer: { temperature: 0 } },
    { reviewer: { interpreterHints: true } },
    { ui: { injectMaxBytes: 1 } },
    { ui: { trace: { fileMaxLines: 1 } } },
    { ui: { trace: { maxRecords: 1 } } },
    { ui: { trace: { maxBytes: 1 } } },
    { evidence: { maxToolCalls: 1 } },
    { authorization: { allowCrossTurn: false } },
  ]) {
    const verdict = validateConfigWrite(value);
    assert.equal(verdict.ok, false, JSON.stringify(value));
    assert.match(verdict.reason, /已退役/u);
  }
  assert.equal(validateConfigWrite({ reviewProtection: {} }).ok, true);
  assert.equal(validateConfigWrite({ reviewer: { timeoutMs: 1 } }).ok, true);
  assert.equal(validateConfigWrite(undefined).ok, true);
});

// ── 写入口校验（ISS-618；design §9.4、INV-11） ────────────────────────────
// 宿主 `internal/config` 写入口（设置页落盘前、loader volatile 提交、fiber.update）在 lib/index.js 调用
// checkConfigWrite 并抛出 configWriteErrorOf 的错误即拒绝写入；这里固定它拒绝什么、带什么码、说什么原因。

test('ISS-618 写入口校验：出口清单的无效正则、非法标志、超条数、超长字符、超总字节各自被拒，稳定码 config-write-invalid，原因指出条目与限制', () => {
  const cases = [
    ['无效正则', ['['], /context\.redactPatterns\[0\] 不可编译/u],
    ['非法标志', ['/abc/x', 'ok'], /context\.redactPatterns\[0\] 含不支持的标志「x」/u],
    ['重复标志', ['/abc/ii'], /标志重复/u],
    ['空串', [''], /空模式之外的字符串/u],
    ['超条数', Array.from({ length: 65 }, (_, i) => `p${i}`), /超出 64 条容量/u],
    ['超长字符', ['x'.repeat(257)], /超过单条 256 字符上限/u],
    ['超总字节', Array.from({ length: 64 }, () => 'é'.repeat(256)), /总字节 32768 超过 16384/u],
    ['非字符串条目', ['ok', 7], /context\.redactPatterns\[1\] 必须是空模式之外的字符串/u],
    ['非数组', 'not-a-list', /context\.redactPatterns 必须是字符串数组/u],
  ];
  for (const [label, list, expected] of cases) {
    const verdict = checkConfigWrite({ context: { redactPatterns: list } });
    assert.equal(verdict.ok, false, `${label} 必须被拒`);
    assert.equal(verdict.code, CONFIG_WRITE_INVALID, `${label} 的拒绝码`);
    assert.match(verdict.reason, expected, `${label} 的原因指出条目与限制`);
    assert.equal(verdict.reason.startsWith('配置无效：'), true, `${label} 的原因前缀`);
  }
  // 同一次写入里坏清单与其他非法项一起报，不只报第一类。
  const both = checkConfigWrite({ context: { redactPatterns: ['['] }, concurrency: { max: -1 } });
  assert.equal(both.code, CONFIG_WRITE_INVALID);
  assert.match(both.reason, /context\.redactPatterns\[0\].*不可编译/u);
  assert.match(both.reason, /concurrency\.max 须留空（不限）或填 >= 1 的整数/u);
  // 非清单的非法项同样在写入口拒绝（读取时这些项本来就让整份配置失效）。
  assert.equal(checkConfigWrite({ ui: { trace: { capture: 'debug' } } }).code, CONFIG_WRITE_INVALID);
  assert.equal(checkConfigWrite({ concurrency: { perTask: 0 } }).code, CONFIG_WRITE_INVALID);
  assert.equal(checkConfigWrite({ mode: 'sometimes' }).code, CONFIG_WRITE_INVALID);
});

test('ISS-618 写入口校验：合法出口清单通过，回溯形态只提示不拒绝；输入不被改写', () => {
  for (const list of [[], ['mkfs'], ['/foo\\(bar/', '/abc/msu', '/abc/'], ['y'.repeat(256)]]) {
    const verdict = checkConfigWrite({ context: { redactPatterns: list } });
    assert.deepEqual(verdict, { ok: true }, JSON.stringify(list));
  }
  const value = { context: { redactPatterns: ['(a+)+$', '^\\d+$'] } };
  const snapshot = JSON.stringify(value);
  const risky = checkConfigWrite(value);
  assert.equal(risky.ok, true);
  assert.equal(risky.warnings.length, 1, '只有嵌套量词的那条提示');
  assert.match(risky.warnings[0], /context\.redactPatterns\[0\].*回溯/u);
  assert.equal(JSON.stringify(value), snapshot, '校验不改写输入');
  assert.equal(checkConfigWrite(undefined).ok, true);
  assert.equal(checkConfigWrite('x').ok, true);
  assert.deepEqual(checkConfigWrite({ reviewer: { timeoutMs: 1 } }), { ok: true });
});

test('ISS-618 退役字段：写入口（allowRetired）只校验生效值，残留旧字段不拒绝、也不掩盖真正的坏值；严格模式仍拒绝并指出路径', () => {
  // 宿主写入口收到的是整份用户层：旧字段按 §9.3 留在文件里由用户经宿主配置入口清理，不算本次修改。
  const lingering = {
    reviewProtection: { enabled: true, patterns: ['a'] },
    breaker: { cooldownMs: 600000 },
    reviewer: { maxToolSteps: 6, timeoutMs: 0 },
    ui: { trace: { fileMaxLines: 800 } },
    tools: ['bash'],
    denyPatterns: ['['],
  };
  const verdict = checkConfigWrite(lingering, { allowRetired: true });
  assert.deepEqual(verdict, { ok: true }, '残留退役字段（含旧坏正则）不阻止保存其他有效值');
  // 退役字段的旧值不参与生效校验：它们对运行时不可见，不能因为旧值“非法”而拒绝。
  assert.equal(checkConfigWrite({ reviewProtection: { patterns: 'not-a-list' }, denyPatterns: [] }, { allowRetired: true }).ok, true);
  // 但同一份写入里的生效值仍按同一口径拒绝——allowRetired 只放过退役字段，不放过任何生效值校验。
  const bad = checkConfigWrite({ ...lingering, context: { redactPatterns: ['['] } }, { allowRetired: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, CONFIG_WRITE_INVALID);
  assert.match(bad.reason, /context\.redactPatterns\[0\] 不可编译/u);
  // 严格模式（部署配置整体核对、文档一致性检查）：退役字段在场即拒绝，码与原因分开。
  const strict = validateConfigWrite(lingering);
  assert.equal(strict.ok, false);
  assert.equal(strict.code, CONFIG_WRITE_RETIRED_FIELD);
  assert.match(strict.reason, /^以下字段已退役，写通道不接受修改：/u);
  assert.match(strict.reason, /reviewProtection\.enabled/u);
  assert.match(strict.reason, /ui\.trace\.fileMaxLines/u);
  assert.match(strict.reason, /tools/u);
  assert.match(strict.reason, /denyPatterns/u);
  // validateConfigWrite 保持原契约：ok 语义与 warnings 不变，失败时多出 code。
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['/x/g'] } }).ok, true);
  assert.equal(validateConfigWrite({ context: { redactPatterns: ['/x/d'] } }).code, CONFIG_WRITE_INVALID);
  assert.equal(validateConfigWrite({ reviewProtection: {} }).ok, true);
});

test('ISS-618 错误形态：configWriteErrorOf 带 code 属性，message 以 [approve-for-me/<code>] 开头并说明未应用、原配置继续生效', () => {
  const verdict = checkConfigWrite({ context: { redactPatterns: ['['] } });
  const error = configWriteErrorOf(verdict);
  assert.ok(error instanceof Error);
  assert.equal(error.code, CONFIG_WRITE_INVALID);
  assert.equal(error.message, `[approve-for-me/${CONFIG_WRITE_INVALID}] ${verdict.reason}；本次更新未应用，原配置继续生效`);
  assert.match(error.message, /^\[approve-for-me\/config-write-invalid\] 配置无效：context\.redactPatterns\[0\] 不可编译：/u);
  assert.equal(error.message.includes('\n'), false, '宿主把 message 单行透传到设置页');
  const retired = configWriteErrorOf(validateConfigWrite({ breaker: { cooldownMs: 1 } }));
  assert.equal(retired.code, CONFIG_WRITE_RETIRED_FIELD);
  assert.match(retired.message, /^\[approve-for-me\/config-write-retired-field\] 以下字段已退役/u);
  // 缺码或缺原因时按通用无效码与通用原因生成，不抛错、不产生 undefined 文本。
  const fallback = configWriteErrorOf({ ok: false });
  assert.equal(fallback.code, CONFIG_WRITE_INVALID);
  assert.equal(fallback.message, `[approve-for-me/${CONFIG_WRITE_INVALID}] 配置无效；本次更新未应用，原配置继续生效`);
});

test('ISS-618 读取口径：写入口拒绝的坏出口清单装载时整份失效；退役 denyPatterns 的坏值可装载且不生效', () => {
  // internal/config 监听器只在 fiber 已 ACTIVE（写入口）时拒绝；装载时同一份坏值让整份配置失效，
  // 由 apply 报告「配置无效，不接管审批」，不静默取默认值。
  const list = ['['];
  assert.equal(checkConfigWrite({ context: { redactPatterns: list } }).ok, false, '写入口拒绝');
  assert.throws(() => normalizeConfig(Config({ context: { redactPatterns: list } })), /context\.redactPatterns/u);
  // 已退役的 denyPatterns 不参与校验：旧文件里的坏正则不阻止装载，也不进入生效配置。
  const cfg = normalizeConfig(Config({ denyPatterns: list }));
  assert.equal('denyPatterns' in cfg, false, '旧值不进入生效配置');
  assert.equal('denyPatternsInvalid' in cfg, false, '不再保留「未应用」标记');
  assert.equal(cfg.enabled, true, '整份配置不因旧字段失效');
});

test('无效配置不冒充默认：整份拒绝并保留上一份有效配置的调用方契约', () => {
  const bad = normalizeConfig(Config({}));
  bad.concurrency.max = -1;
  const errors = validateEffectiveConfig(bad);
  assert.deepEqual(errors, ['concurrency.max 须留空（不限）或填 >= 1 的整数']);
  assert.throws(() => normalizeConfig(bad), /concurrency\.max/u);
  const zero = normalizeConfig(Config({}));
  zero.concurrency.max = 0;
  assert.throws(() => normalizeConfig(zero), /concurrency\.max/u, '旧 0 不静默翻成不限或默认');
});

test('ISS-696 设置字段来源：用户覆盖、宿主配置、插件默认与读不到四态按同一路径判定', () => {
  const layers = {
    ok: true,
    override: { reviewer: { timeoutMs: 1 }, concurrency: { models: [{ provider: 'p', model: 'm', max: 1 }] } },
    inherited: { reviewer: { allowShareReads: false }, human: { timeoutMs: 3 } },
  };
  assert.equal(sourceOfPath(layers, 'reviewer.timeoutMs'), 'user-setting');
  assert.equal(sourceOfPath(layers, 'reviewer.allowShareReads'), 'host-config');
  assert.equal(sourceOfPath(layers, 'human.timeoutMs'), 'host-config');
  assert.equal(sourceOfPath(layers, 'ui.inject'), 'plugin-default');
  assert.equal(sourceOfPath(layers, 'concurrency.models[p/m]'), 'user-setting');
  assert.equal(sourceOfPath({ ok: false, reason: 'unreadable' }, 'reviewer.timeoutMs'), 'unknown');
  assert.equal(sourceOfPath(undefined, 'reviewer.timeoutMs'), 'unknown');
  // 继承层不可得（只读到写入层）：未覆盖字段按 unknown，不猜插件默认。
  assert.equal(sourceOfPath({ ok: true, override: { reviewer: { timeoutMs: 1 } } }, 'reviewer.timeoutMs'), 'user-setting');
  assert.equal(sourceOfPath({ ok: true, override: { reviewer: { timeoutMs: 1 } } }, 'reviewer.allowShareReads'), 'unknown');
  // 两张数组表按数组键判定，与逐字段来源同一守卫（design §10.2）。
  const keyedLayers = {
    ok: true,
    override: { concurrency: { models: [{ provider: 'p', model: 'm', max: 1 }] } },
    inherited: { reviewer: { parentModelRules: [{ match: { model: 'p/m' }, target: { provider: 'q', model: 'n' } }] } },
  };
  assert.equal(sourceOfKeyedPath(keyedLayers, 'concurrency', 'models'), 'user-setting', '写入层有键为用户设置');
  assert.equal(sourceOfKeyedPath({ ok: true, override: {} }, 'concurrency', 'models'), 'unknown', '继承层不可得时未覆盖的表为来源未知');
  assert.equal(sourceOfKeyedPath(keyedLayers, 'reviewer', 'parentModelRules'), 'host-config', '继承层有键为宿主配置');
  assert.equal(sourceOfKeyedPath({ ok: true, override: {}, inherited: {} }, 'concurrency', 'models'), 'plugin-default', '两层都没有为插件默认值');
});

test('ISS-696 配置层读取：按加载器里的本行条目认配置层条目，服务缺失／无本行／调用抛错都按读不到处理', () => {
  const layers = { inherited: { reviewer: { allowShareReads: false } }, override: { reviewer: { timeoutMs: 1 } } };
  const sameIdParent = { tree: 'x' };
  const ownEntry = { options: { id: 'approve-for-me', name: 'dsh-approve-for-me', config: { reviewer: { timeoutMs: 240 } } }, parent: sameIdParent };
  const otherEntry = { options: { id: 'typert-gateway', name: 'typert-gateway' }, parent: {} };
  const ctxOf = ({ entry, rows, loaderEntries }) => ({
    fiber: { entry },
    get: (serviceName) => {
      if (serviceName === 'configEditor') return { configuration: () => rows ?? [] };
      if (serviceName === 'loader') return loaderEntries === undefined ? undefined : { entries: () => loaderEntries };
      return undefined;
    },
  });
  // 1) 加载器条目与 configuration() 条目是同一对象：直接命中。
  const ownRow = { entry: ownEntry, ...layers };
  assert.deepEqual(readConfigLayers(ctxOf({ entry: ownEntry, rows: [ownRow], loaderEntries: [ownEntry] })), { ok: true, ...layers });
  // 2) RPC 服务的 ctx 属于别的 fiber（真实宿主桥接 ctx 的 fiber.entry 是 typert-gateway）：按 loader 行名找回本行。
  assert.deepEqual(
    readConfigLayers(ctxOf({ entry: otherEntry, rows: [{ entry: otherEntry, inherited: {}, override: {} }, ownRow], loaderEntries: [otherEntry, ownEntry] })),
    { ok: true, ...layers },
    '桥接 ctx 的 fiber.entry 不是本行时按 loader 找本行',
  );
  // 3) 宿主重新构造条目对象：同组同 id 也认。
  assert.deepEqual(
    readConfigLayers(ctxOf({ entry: ownEntry, rows: [{ entry: { options: { id: 'approve-for-me' }, parent: sameIdParent }, inherited: { a: 1 }, override: { b: 2 } }], loaderEntries: [ownEntry] })),
    { ok: true, inherited: { a: 1 }, override: { b: 2 } },
    '同 id 同父树的条目按行 id 认',
  );
  // 3b) 真实 loader 的 entries() 是生成器（EntryTree.entries），不是数组。
  const generatorLoader = { entries: function* () { yield otherEntry; yield ownEntry; } };
  assert.deepEqual(
    readConfigLayers({ fiber: { entry: otherEntry }, get: (serviceName) => (serviceName === 'configEditor' ? { configuration: () => [ownRow] } : serviceName === 'loader' ? generatorLoader : undefined) }),
    { ok: true, ...layers },
    '生成器形态的 loader.entries 也能找到本行',
  );
  // 4) 读不到的四态。
  assert.deepEqual(readConfigLayers({ fiber: { entry: ownEntry }, get: () => undefined }), { ok: false }, '服务缺失时读不到');
  assert.deepEqual(readConfigLayers(ctxOf({ entry: ownEntry, rows: [{ entry: otherEntry, inherited: {}, override: {} }], loaderEntries: [ownEntry] })), { ok: true, inherited: undefined, override: ownEntry.options.config }, '快照无本行时退回本行条目写入层');
  assert.deepEqual(readConfigLayers({ fiber: { entry: ownEntry }, get: (serviceName) => (serviceName === 'configEditor' ? { configuration: () => { throw new Error('editor down'); } } : undefined) }), { ok: false }, '调用抛错时读不到');
  assert.deepEqual(readConfigLayers({ fiber: { entry: ownEntry }, get: (serviceName) => (serviceName === 'configEditor' ? {} : undefined) }), { ok: false }, '没有 configuration 方法时读不到');
  // 5) loader 不可用时退回 ctx 自己的 Entry；两侧都缺失时不得把 undefined 当匹配。
  assert.deepEqual(readConfigLayers(ctxOf({ entry: ownEntry, rows: [ownRow] })), { ok: true, ...layers }, '没有 loader 服务时退回 ctx.fiber.entry');
  assert.deepEqual(readConfigLayers({ get: () => ({ configuration: () => [{ entry: { options: { id: 'x' }, fiber: undefined }, inherited: {}, override: {} }] }) }), { ok: false }, '没有本行 Entry 时读不到');
});

test('ISS-696 配置来源登记对齐：设置页字段＋两张表、CONFIG_SOURCE_PATHS 与 Typert z.object 键一致', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const start = source.indexOf('const FIELDS = [');
  const end = source.indexOf('];', start);
  assert.ok(start >= 0 && end > start, 'client.js 应有设置页字段清单');
  const fields = [...source.slice(start, end).matchAll(/path: \[([^\]]*)\]/gu)]
    .map((match) => match[1].split(',').map((part) => part.trim().replace(/^"|"$/gu, '')).join('.'));
  // 页面不显示的字段（design-030-r2-ui §2）：仍在 CONFIG_SOURCE_PATHS 里登记与 Typert 对齐。
  const hiddenFields = ['human.timeoutMs', 'trigger.unknown', 'language.prompt', 'ui.trace.diskMaxBytes', 'ui.trace.turnSummary'];
  const specialFields = ['trigger.presets', 'reviewer.model', 'reviewer.parentModelRules', 'concurrency.models', 'concurrency.perTask'];
  const settings = [...fields, ...hiddenFields, ...specialFields].sort();
  const declared = [...CONFIG_SOURCE_PATHS, 'concurrency.models', 'reviewer.parentModelRules'].sort();
  assert.deepEqual(declared, settings, '字段清单与 CONFIG_SOURCE_PATHS 对齐，漏登记或名字不一致即失败');
  const objectSchema = configSourcesSchema._def?.innerType ?? configSourcesSchema;
  const shape = objectSchema.shape ?? objectSchema._def.shape;
  assert.deepEqual(Object.keys(shape).sort(), declared, 'Typert configSources z.object 键与登记表一致');
});
