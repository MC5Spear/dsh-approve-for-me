// 新配置 schema 与迁移检测（design §9.1—9.5.1；requirements §5.2、§5.3）。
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
  checkPattern,
  configWriteErrorOf,
  normalizeConfig,
  parentModelRuleKey,
  retiredFieldsOf,
  splitModelRef,
  validateConfigWrite,
  validateEffectiveConfig,
  REVIEWER_TIMEOUT_DEFAULT_MS,
} from '../lib/config.js';
import {
  byParentModelCompatOf,
  LEGACY_CHOICE_EFFECTS,
  legacyChoicesOf,
  legacyEvidenceOf,
  migrationNotesOf,
  migrationStatePathOf,
  migrationStatusOf,
  readMigrationState,
  acceptanceRecordOf,
  scanLegacyRecords,
  stateRecordsPreviousVersion,
  writeMigrationState,
  LEGACY_RECORD_SCAN_MAX_FILES,
} from '../lib/config-migration.mjs';
import { DATA_SENDING_BASELINE, MS_MAX, SCHEMA_VERSION } from '../lib/core/constants.js';
import { memFs } from './helpers/core-ctx.mjs';

const VOLATILE_PATHS = [
  'mode', 'allowEscalationTo', 'unknownSubject', 'fallback',
  'trigger.presets', 'trigger.unknown', 'trigger.subagents', 'trigger.auditEverySkip',
  'reviewer.model', 'reviewer.parentModelRules', 'reviewer.byParentModel', 'reviewer.timeoutMs', 'reviewer.maxTokens', 'reviewer.temperature', 'reviewer.interpreterHints', 'reviewer.allowShareReads',
  'human.timeoutMs', 'human.timeoutFrom',
  'concurrency.max', 'concurrency.perSession', 'concurrency.models', 'concurrency.queueMax', 'concurrency.queueTimeoutMs', 'concurrency.queueCountsTowardReview',
  'ui.humanCardDuringReview', 'ui.inject', 'ui.injectMaxBytes',
  'ui.trace.ownView', 'ui.trace.capture', 'ui.trace.turnSummary', 'ui.trace.legacyRow', 'ui.trace.maxRecords', 'ui.trace.maxBytes', 'ui.trace.diskKeepSessions', 'ui.trace.diskMaxBytes',
  'language.ui', 'language.agent',
];
const NON_VOLATILE_PATHS = ['enabled', 'audit.enabled', 'audit.includePrompt', 'audit.includeRaw', 'audit.maxLineBytes', 'context.redactPatterns', 'migration.dataSendingAccepted'];
const at = (object, path) => path.split('.').reduce((node, key) => node?.[key], object);

// ── 默认值（requirements §5.3） ──────────────────────────────────────────

test('默认值：§5.3 全部字段按设计落值，temperature 缺省为 undefined', () => {
  const raw = Config({});
  const cfg = normalizeConfig(raw);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, 'rules');
  assert.equal('tools' in cfg, false, '旧工具名单已退役，生效配置不含它');
  assert.equal('denyPatterns' in cfg, false, '用户文本拒绝规则已退役，生效配置不含它');
  assert.equal(cfg.allowEscalationTo, 'danger-full-access');
  assert.equal(cfg.unknownSubject, 'reject');
  assert.equal(cfg.fallback, 'reject');
  assert.deepEqual(cfg.trigger, { presets: ['auto-approve'], unknown: 'skip', subagents: 'review', auditEverySkip: false });
  assert.equal(cfg.reviewer.model, '');
  assert.deepEqual(cfg.reviewer.parentModelRules, []);
  assert.deepEqual(cfg.reviewer.byParentModel, {});
  assert.equal(cfg.reviewer.timeoutMs, 180000);
  assert.equal(REVIEWER_TIMEOUT_DEFAULT_MS, 180000);
  assert.equal(cfg.reviewer.maxTokens, 0);
  assert.equal(cfg.reviewer.temperature, undefined);
  assert.equal('temperature' in cfg.reviewer, true, 'volatile 字段恒建引用：键在场、值为 undefined');
  assert.equal(cfg.reviewer.interpreterHints, true);
  assert.equal(cfg.reviewer.allowShareReads, false, '共享盘读取默认关闭：新装与从没有此设置的版本升级都是关闭（需求 3.2.2）');
  assert.deepEqual(cfg.human, { timeoutMs: 300000, timeoutFrom: 'request' });
  assert.deepEqual(cfg.concurrency, { max: 2, perSession: 1, models: [], queueMax: 8, queueTimeoutMs: 30000, queueCountsTowardReview: false });
  assert.deepEqual(cfg.ui.trace, { ownView: true, capture: 'summary', turnSummary: true, legacyRow: false, maxRecords: 200, maxBytes: 8192, diskKeepSessions: 0, diskMaxBytes: 0 }, '磁盘清扫默认关闭：0 = 不自动清扫（design §5.3）');
  assert.deepEqual(cfg.language, { ui: 'auto', agent: 'en' });
  assert.equal(cfg.ui.humanCardDuringReview, true);
  assert.equal(cfg.ui.inject, 'all');
  assert.equal(cfg.ui.injectMaxBytes, 2048);
  assert.deepEqual(cfg.audit, { enabled: true, includePrompt: false, includeRaw: false, maxLineBytes: 4096 });
  assert.deepEqual(cfg.migration, { dataSendingAccepted: '' }, '数据发送范围接受默认未接受：精确基线串，不是版本号');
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

test('共享盘读取开关 reviewer.allowShareReads：默认关闭、只有严格 true 开启、非布尔拒绝、不参与迁移检测、热改后下一次读取得到新值', () => {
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
  // 不参与迁移检测：带该字段的用户配置经 legacyChoicesOf 输出与不带时相同。
  assert.deepEqual(legacyChoicesOf({ reviewer: { allowShareReads: true } }), legacyChoicesOf({}), '不产生旧选择条目');
  // 经配置替身保存后下一次读取得到新值；另一份配置实例不随之改变（热改只作用于被替换的那份引用）。
  const raw = Config({});
  raw.reviewer.allowShareReads = Config({ reviewer: { allowShareReads: true } }).reviewer.allowShareReads;
  assert.equal(normalizeConfig(raw).reviewer.allowShareReads, true, '热改生效');
  assert.equal(normalizeConfig(Config({})).reviewer.allowShareReads, false, '另一份配置仍是默认关闭');
});

// ── 零值与范围（requirements §5.2；INV-11） ───────────────────────────────

test('零值按字段解释并原样保留，不静默换成其他值', () => {
  const cfg = normalizeConfig(Config({
    reviewer: { timeoutMs: 0, maxTokens: 0, temperature: 0 },
    human: { timeoutMs: 0 },
    concurrency: { max: 0, perSession: 0, queueMax: 0, queueTimeoutMs: 0 },
    ui: { injectMaxBytes: 0, trace: { maxRecords: 0, maxBytes: 0, diskKeepSessions: 0, diskMaxBytes: 0 } },
    audit: { maxLineBytes: 0 },
    trigger: { presets: [] },
  }));
  assert.equal(cfg.reviewer.timeoutMs, 0);
  assert.equal(cfg.reviewer.maxTokens, 0);
  assert.equal(cfg.reviewer.temperature, 0);
  assert.equal(cfg.human.timeoutMs, 0);
  assert.deepEqual(cfg.concurrency, { max: 0, perSession: 0, models: [], queueMax: 0, queueTimeoutMs: 0, queueCountsTowardReview: false });
  assert.equal(cfg.ui.injectMaxBytes, 0);
  assert.equal(cfg.ui.trace.maxRecords, 0);
  assert.equal(cfg.ui.trace.maxBytes, 0);
  assert.equal(cfg.ui.trace.diskKeepSessions, 0);
  assert.equal(cfg.ui.trace.diskMaxBytes, 0);
  assert.equal(cfg.audit.maxLineBytes, 0);
  assert.deepEqual(cfg.trigger.presets, []);
});

test('毫秒字段：2147483647 通过、2147483648 与负数和小数拒绝，字符串数字可见拒绝', () => {
  for (const [section, field] of [['reviewer', 'timeoutMs'], ['human', 'timeoutMs'], ['concurrency', 'queueTimeoutMs']]) {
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

test('temperature：未指定不传；显式 [0,2] 含 0 按原值接受，越界与非数值拒绝', () => {
  for (const good of [0, 0.5, 1, 2]) {
    assert.equal(normalizeConfig(Config({ reviewer: { temperature: good } })).reviewer.temperature, good);
    assert.equal(validateConfigWrite({ reviewer: { temperature: good } }).ok, true);
  }
  for (const bad of [-0.1, 2.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5']) {
    assert.throws(() => normalizeConfig(Config({ reviewer: { temperature: bad } })), /temperature/u);
    assert.equal(validateConfigWrite({ reviewer: { temperature: bad } }).ok, false);
  }
});

test('枚举闭集：非法值在装载与写通道都拒绝，不回落默认', () => {
  for (const [section, field, bad] of [
    ['mode', '', 'sometimes'], ['allowEscalationTo', '', 'read-only'], ['unknownSubject', '', 'ask'], ['fallback', '', 'allow'],
    ['trigger', 'unknown', 'review-or-skip'], ['trigger', 'subagents', 'deny'], ['human', 'timeoutFrom', 'start'],
    ['ui', 'inject', 'some'], ['ui', 'trace', 'debug'], ['language', 'agent', 'fr'], ['language', 'ui', 'zh-CN'],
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
  // 退役值不进入写通道的生效校验；旧字段原样留在用户层，由迁移检测读取。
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

test('reviewer.model 与 byParentModel：provider/model 或 { model, effort }；键容量', () => {
  for (const good of ['', 'zai/glm-5.4', { model: 'zai/glm-5.4', effort: 'high' }]) {
    assert.deepEqual(normalizeConfig(Config({ reviewer: { model: good } })).reviewer.model, good);
  }
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: 'plain' } })), /reviewer\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: { model: 'plain', effort: 'low' } } })), /reviewer\.model/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { model: { model: 'a/b', effort: 3 } } })), /effort/u);
  const table = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`p/m${i}`, 'q/n']));
  assert.doesNotThrow(() => normalizeConfig(Config({ reviewer: { byParentModel: table } })));
  assert.throws(() => normalizeConfig(Config({ reviewer: { byParentModel: { ...table, 'p/extra': 'q/n' } } })), /容量/u);
  assert.throws(() => normalizeConfig(Config({ reviewer: { byParentModel: { 'p/m': 'plain' } } })), /byParentModel\[p\/m\]/u);
});

test('concurrency.models：完整路由分列、旧版合写路由拆分、重复完整路由拒绝、max 非负整数、容量', () => {
  const row = (provider, model, max) => ({ provider, model, max });
  assert.deepEqual(normalizeConfig(Config({ concurrency: { models: [row('p', 'm', 1)] } })).concurrency.models, [row('p', 'm', 1)]);
  // ISS-632：旧版已保存的 {model:"供应商/模型", max} 升级后按首个 / 拆分，max 含 0 原样保留。
  assert.deepEqual(
    normalizeConfig(Config({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 0 }, { model: 'p/m/n', max: 3 }] } })).concurrency.models,
    [row('zai', 'glm-5.4', 0), row('p', 'm/n', 3)],
  );
  // 写入口必须与读取同一口径：旧行原样保存不能被拒，拆不出 provider 的行仍拒绝。
  assert.deepEqual(checkConfigWrite({ concurrency: { models: [{ model: 'zai/glm-5.4', max: 0 }] } }), { ok: true });
  // 拆分后两段也 trim，避免“校验能过、调度器按含空格路由精确匹配而静默不生效”。
  assert.deepEqual(
    normalizeConfig(Config({ concurrency: { models: [{ model: '  zai / glm-5.4  ', max: 0 }] } })).concurrency.models,
    [row('zai', 'glm-5.4', 0)],
  );
  assert.equal(checkConfigWrite({ concurrency: { models: [{ model: 'zai / glm-5.4', max: 0 }] } }).ok, true);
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
    reviewer: { maxToolSteps: 9, toolTimeoutMs: 5000, timeoutMs: 0 },
    ui: { trace: { fileMaxLines: 3 } },
  };
  const raw = Config(legacy);
  assert.equal(raw.reviewProtection.enabled, false, '旧值原样可读');
  assert.equal(raw.breaker.cooldownMs, 600000);
  assert.equal(raw.ui.trace.fileMaxLines, 3);
  const cfg = normalizeConfig(raw);
  assert.equal('reviewProtection' in cfg, false);
  assert.equal('breaker' in cfg, false);
  assert.equal('evidence' in cfg, false);
  assert.equal('authorization' in cfg, false);
  assert.equal('maxToolSteps' in cfg.reviewer, false);
  assert.equal('toolTimeoutMs' in cfg.reviewer, false);
  assert.equal('maxTranscriptBytes' in cfg.context, false);
  assert.equal('includeToolResults' in cfg.context, false);
  assert.equal('fileMaxLines' in cfg.ui.trace, false);
  assert.equal(cfg.reviewer.timeoutMs, 0, '退役值不影响仍适用字段的零值');
  assert.deepEqual(cfg.context.redactPatterns, ['custom'], '仍适用字段保留用户值');
  const retired = retiredFieldsOf(legacy);
  const paths = retired.map((entry) => entry.path).sort();
  assert.deepEqual(paths, [
    'authorization.allowCrossTurn', 'breaker.consecutiveDenials', 'breaker.cooldownMs', 'breaker.windowDenials', 'breaker.windowSize',
    'context.includeToolResults', 'context.maxTranscriptBytes', 'evidence.history.enabled', 'evidence.maxToolCalls',
    'reviewProtection.enabled', 'reviewProtection.operation', 'reviewProtection.patterns', 'reviewer.maxToolSteps', 'reviewer.toolTimeoutMs', 'ui.trace.fileMaxLines',
  ]);
  assert.equal(retired.find((entry) => entry.path === 'reviewProtection.enabled').value, false);
  for (const path of paths) assert.equal(isVolatile(at(raw, path)), false, `${path} 不应是 volatile（不出现在设置表单）`);
});

test('写通道不接受退役字段：在场即拒绝并指出路径；空退役分节可接受', () => {
  for (const value of [
    { reviewProtection: { enabled: true } },
    { breaker: { cooldownMs: 1 } },
    { reviewer: { maxToolSteps: 3 } },
    { ui: { trace: { fileMaxLines: 1 } } },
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
  assert.match(both.reason, /concurrency\.max 必须是非负整数/u);
  // 非清单的非法项同样在写入口拒绝（读取时这些项本来就让整份配置失效）。
  assert.equal(checkConfigWrite({ reviewer: { temperature: 2.5 } }).code, CONFIG_WRITE_INVALID);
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
  assert.deepEqual(errors, ['concurrency.max 必须是非负整数']);
  assert.throws(() => normalizeConfig(bad), /concurrency\.max/u);
});

// ── 迁移检测（design §9.5.1、§6.2） ─────────────────────────────────────

test('旧版本证据：送审保护曾启用、旧记录、旧状态文件三类；证据缺席即不待确认', () => {
  assert.equal(legacyEvidenceOf({ rawUserConfig: {} }).present, false);
  assert.equal(legacyEvidenceOf({ rawUserConfig: { reviewProtection: { enabled: false } } }).present, false, '显式关闭不算曾启用');
  const enabled = legacyEvidenceOf({ rawUserConfig: { reviewProtection: { operation: false } } });
  assert.equal(enabled.present, true);
  assert.equal(enabled.items[0].kind, 'retired-protection-enabled');
  const withLegacy = legacyEvidenceOf({ rawUserConfig: {}, recordsScan: { legacyPresent: true, legacyFiles: ['a.jsonl'] } });
  assert.equal(withLegacy.items[0].kind, 'legacy-records');
  const withState = legacyEvidenceOf({ stateRead: { exists: true, state: { schemaVersion: 1, accepted: null } } });
  assert.equal(withState.items[0].kind, 'state-previous-version');
  assert.equal(legacyEvidenceOf({ stateRead: { exists: false } }).present, false);
  assert.equal(legacyEvidenceOf({ stateRead: { exists: true, corrupt: true } }).present, true, '损坏的状态文件按旧版本证据处理');
});

test('记录目录扫描：无 schemaVersion 的旧记录判旧；有当前版本的不判；损坏行跳过；目录缺失为空', () => {
  const fs = memFs({
    'C:/d/approve-for-me/reviews/s1.jsonl': '{"kind":"review","outcome":"allow"}\n{"kind":"settle"}\n',
    'C:/d/approve-for-me/reviews/s2.jsonl': `{"kind":"review","schemaVersion":${SCHEMA_VERSION}}\n{"kind":"settle"}\n`,
    'C:/d/approve-for-me/reviews/s3.jsonl': '{not json\n\n{"kind":"review"}\n',
    'C:/d/approve-for-me/reviews/notes.txt': '{"kind":"review"}\n',
  });
  const scan = scanLegacyRecords(fs, 'C:/d/approve-for-me/reviews');
  assert.equal(scan.legacyPresent, true);
  assert.deepEqual(scan.legacyFiles, ['s1.jsonl', 's3.jsonl']);
  assert.equal(scan.filesScanned, 3);
  assert.equal(scan.truncated, false);
  assert.equal(scanLegacyRecords(fs, 'C:/d/approve-for-me/missing').legacyPresent, false);
  const many = memFs(Object.fromEntries(Array.from({ length: LEGACY_RECORD_SCAN_MAX_FILES + 1 }, (_, i) => [`C:/r/s${String(i).padStart(4, '0')}.jsonl`, `{"kind":"review","schemaVersion":${SCHEMA_VERSION}}\n`])));
  const capped = scanLegacyRecords(many, 'C:/r');
  assert.equal(capped.filesScanned, LEGACY_RECORD_SCAN_MAX_FILES);
  assert.equal(capped.truncated, true);
  assert.equal(capped.legacyPresent, false);
});

test('状态文件：缺失、损坏、有效三态；写入经临时文件改名并带当前 schemaVersion 与接受基线', () => {
  const fs = memFs({ 'C:/d/approve-for-me/install-state.json': '{oops' });
  const path = migrationStatePathOf('C:/d');
  const corrupt = readMigrationState(fs, path);
  assert.equal(corrupt.exists, true);
  assert.equal(corrupt.corrupt, true);
  assert.equal(typeof corrupt.error, 'string');
  assert.equal(path.replace(/\\/g, '/'), 'C:/d/approve-for-me/install-state.json', '文件名说明它是安装状态，不是迁移中转');
  assert.equal(stateRecordsPreviousVersion({ exists: true, corrupt: true }), true);
  const emptyPath = migrationStatePathOf('C:/e');
  assert.deepEqual(readMigrationState(fs, emptyPath), { exists: false });
  const record = acceptanceRecordOf({ pluginVersion: '0.2.2-alpha.3+dsh.0.2.1-rc', requirementsBaseline: 'c71519dff22cbb693054e2b2c49820e360180049', now: () => '2026-11-29T00:00:00.000Z' });
  assert.deepEqual(record, { dataSendingAccepted: DATA_SENDING_BASELINE, source: 'settings', pluginVersion: '0.2.2-alpha.3+dsh.0.2.1-rc', requirementsBaseline: 'c71519dff22cbb693054e2b2c49820e360180049', acceptedAt: '2026-11-29T00:00:00.000Z' });
  assert.match(record.dataSendingAccepted, /^[0-9a-f]{7,40}:data-sending-v\d+$/u, '基线 = 需求提交短哈希 + 数据发送范围版本；记录另存完整需求基线供核对');
  writeMigrationState(fs, emptyPath, { schemaVersion: 1, dataSendingAccepted: record.dataSendingAccepted, ...record, evidenceSeen: ['legacy-records'] });
  const read = readMigrationState(fs, emptyPath);
  assert.equal(read.exists, true);
  assert.equal(read.corrupt, undefined);
  assert.equal(read.state.schemaVersion, SCHEMA_VERSION, '写入时覆盖为当前版本');
  assert.equal(read.state.pluginVersion, '0.2.2-alpha.3+dsh.0.2.1-rc');
  assert.equal(fs.files.has(`${emptyPath}.tmp`.replace(/\\/g, '/')), false, '临时文件已改名');
  assert.equal(stateRecordsPreviousVersion(read), false);
  assert.equal(stateRecordsPreviousVersion({ exists: true, state: { schemaVersion: SCHEMA_VERSION, dataSendingAccepted: 'other' } }), true, '接受绑定基线，基线变化重新判断');
  assert.equal(stateRecordsPreviousVersion({ exists: true, state: { schemaVersion: SCHEMA_VERSION, accepted: { dataSendingAccepted: DATA_SENDING_BASELINE } } }), false, '兼容嵌套形态 accepted.dataSendingAccepted');
  assert.equal(stateRecordsPreviousVersion({ exists: true, state: { schemaVersion: SCHEMA_VERSION, accepted: { dataSendingAccepted: 'x' } } }, 'x'), false, '可显式指定基线');
  assert.equal(stateRecordsPreviousVersion({ exists: true, state: { schemaVersion: SCHEMA_VERSION } }), false, '无接受记录但版本当前：不算旧版本');
});

test('迁移状态：有证据且未接受当前数据发送基线才 pending；状态文件与配置两条接受路径等价，旧基线/无效值只标已忽略', () => {
  const evidence = { present: true, items: [{ kind: 'legacy-records', detail: 'x' }] };
  const base = DATA_SENDING_BASELINE;
  assert.deepEqual(
    migrationStatusOf({ evidence, stateRead: { exists: false } }),
    {
      pending: true,
      accepted: false,
      dataSendingAccepted: false,
      acceptedVia: undefined,
      acceptedFor: undefined,
      ignored: {},
      values: { stateFile: undefined, config: undefined },
      items: evidence.items,
      choices: [],
      acceptedChoices: [],
      // 部署配置里的逐项接受（ISS-609）：无配置项时为空列表，与状态文件路径并列。
      configAcceptedChoices: [],
      unconfirmed: [],
      requiresConfirmation: false,
      triggering: true,
    },
  );
  const stateRecord = { dataSendingAccepted: base, source: 'settings', pluginVersion: '0.9.0', requirementsBaseline: 'c71519d', acceptedAt: 't' };
  const viaState = migrationStatusOf({ evidence, stateRead: { exists: true, state: { schemaVersion: SCHEMA_VERSION, ...stateRecord } } });
  assert.equal(viaState.pending, false);
  assert.equal(viaState.acceptedVia, 'state-file');
  assert.deepEqual(viaState.acceptedFor, stateRecord, '插件版本与需求基线只随记录保存，不影响接受效力');
  const viaConfig = migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: base });
  assert.equal(viaConfig.pending, false);
  assert.equal(viaConfig.acceptedVia, 'config');
  assert.deepEqual(viaConfig.acceptedFor, { dataSendingAccepted: base, source: 'config' });
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: 'stale' }).pending, true, '旧基线不构成接受');
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: '' }).ignored.config, undefined, '空串 = 未设置，不算无效');
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: 7 }).ignored.config, 'invalid', '非字符串按无效值记录');
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: `${base} ` }).pending, true, '接受必须精确等于基线，不做 trim 或模糊匹配');
  const both = migrationStatusOf({ evidence, stateRead: { exists: true, state: { schemaVersion: SCHEMA_VERSION, dataSendingAccepted: 'stale' } }, dataSendingAccepted: base });
  assert.equal(both.pending, false, '一方旧基线、另一方有效：已接受，旧值只标已忽略');
  assert.equal(both.acceptedVia, 'config');
  assert.equal(both.ignored.stateFile, 'stale-baseline');
  assert.deepEqual(both.values, { stateFile: 'stale', config: base }, '两处原值可回读');
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: true, corrupt: true }, dataSendingAccepted: base }).ignored.stateFile, 'corrupt');
  assert.equal(migrationStatusOf({ evidence, stateRead: { exists: true, state: { schemaVersion: SCHEMA_VERSION, dataSendingAccepted: 'stale' } } }).accepted, false, '只有旧基线、没有有效接受：仍未接受');
  const none = migrationStatusOf({ evidence: { present: false, items: [] }, stateRead: { exists: false } });
  assert.equal(none.pending, false, '没有旧版本证据就不待确认，不需要接受');
  assert.equal(none.accepted, false);
});

test('显式旧选择：逐项识别原设置、原值、单位、来源与效果；等效项保留且不算待确认', () => {
  const raw = {
    reviewProtection: { enabled: false, history: true, patterns: ['secret-a', 'secret-b'] },
    context: { includeToolResults: false },
    evidence: { maxCumulativeModelInputBytes: 4194304, maxModelCalls: 0 },
  };
  const choices = legacyChoicesOf(raw);
  const byField = Object.fromEntries(choices.map((choice) => [choice.field, choice]));
  assert.equal(byField['context.includeToolResults'].incompatible, true);
  assert.equal(byField['context.includeToolResults'].effect, 'tool-results-readable');
  assert.equal(byField['context.includeToolResults'].scope, 'item');
  assert.equal(byField['context.includeToolResults'].source, 'config');
  assert.equal(byField['context.includeToolResults'].value, false);
  assert.equal(byField['evidence.maxCumulativeModelInputBytes'].incompatible, true);
  assert.equal(byField['evidence.maxCumulativeModelInputBytes'].effect, 'usage-limit-removed');
  assert.equal(byField['evidence.maxCumulativeModelInputBytes'].scope, 'item');
  assert.equal(byField['evidence.maxCumulativeModelInputBytes'].unit, '字节');
  assert.equal(byField['evidence.maxCumulativeModelInputBytes'].value, 4194304);
  assert.equal(byField['evidence.maxModelCalls'].incompatible, false, '旧上限 0 表示该上限关闭，新版同样不受限');
  assert.equal(byField['evidence.maxModelCalls'].effect, 'preserved');
  assert.equal(byField['reviewProtection.enabled'].equivalent, true, '显式关闭保护后新版同样不遮蔽');
  assert.equal(byField['reviewProtection.history'].equivalent, true, '总开关已关闭时子开关不再构成资料变化');
  assert.equal(byField['reviewProtection.patterns'].equivalent, true);
  for (const choice of choices) {
    assert.ok(LEGACY_CHOICE_EFFECTS.includes(choice.effect), `${choice.field} 的效果码必须在闭集内`);
    assert.equal(choice.source, 'config');
  }

  const evidence = legacyEvidenceOf({ rawUserConfig: raw });
  assert.equal(evidence.present, true, '存在不兼容显式选择也是旧版本证据');
  assert.ok(evidence.choices.some((choice) => choice.field === 'context.includeToolResults'));
  const pending = migrationStatusOf({ evidence, stateRead: { exists: false } });
  assert.equal(pending.pending, true);
  assert.equal(pending.requiresConfirmation, true);
  assert.deepEqual(pending.unconfirmed, ['context.includeToolResults', 'evidence.maxCumulativeModelInputBytes']);

  // 一般资料发送同意不能替代这些逐项确认：只接受基线时仍待确认。
  const sendingOnly = migrationStatusOf({ evidence, stateRead: { exists: false }, dataSendingAccepted: DATA_SENDING_BASELINE });
  assert.equal(sendingOnly.dataSendingAccepted, true);
  assert.equal(sendingOnly.accepted, false);
  assert.equal(sendingOnly.pending, true, '资料发送基线不等于费用／资料变化同意');

  // 送审保护属于原资料发送范围：资料发送基线接受即覆盖，不算基线之外的费用／资料变化。
  const protectionEvidence = legacyEvidenceOf({ rawUserConfig: { reviewProtection: { enabled: true } } });
  const protectionPending = migrationStatusOf({ evidence: protectionEvidence, stateRead: { exists: false } });
  assert.equal(protectionPending.pending, true);
  assert.equal(protectionPending.choices[0].scope, 'data-sending');
  assert.deepEqual(protectionPending.unconfirmed, [], '原资料发送范围不额外要求逐项确认');
  const protectionAccepted = migrationStatusOf({ evidence: protectionEvidence, stateRead: { exists: false }, dataSendingAccepted: DATA_SENDING_BASELINE });
  assert.equal(protectionAccepted.pending, false, '资料发送基线覆盖原资料发送范围');
  assert.equal(protectionAccepted.accepted, true);

  // 只有等效保留项时不打扰用户。
  const preservedOnly = legacyEvidenceOf({ rawUserConfig: { reviewer: { maxTokens: 1024 }, context: { includeToolResults: true } } });
  assert.equal(preservedOnly.present, false);
  assert.equal(migrationStatusOf({ evidence: preservedOnly, stateRead: { exists: false } }).pending, false);
});

test('退役名单与文本规则的迁移确认：单项、双项、空值与未设置；非数组与旧非法正则不当作非空', () => {
  // 只有一项非空：只列该项、只确认该项；原值只给条数。
  const toolsOnly = legacyChoicesOf({ tools: ['bash', 'pwsh'] });
  assert.deepEqual(toolsOnly.map((choice) => choice.field), ['tools']);
  assert.equal(toolsOnly[0].value, 2, '原值只显示条数');
  assert.equal(toolsOnly[0].unit, '条');
  assert.equal(toolsOnly[0].redacted, true);
  assert.equal(toolsOnly[0].effect, 'tool-list-removed');
  assert.equal(toolsOnly[0].scope, 'item');
  assert.equal(toolsOnly[0].incompatible, true);
  const denyOnly = legacyChoicesOf({ denyPatterns: ['[', 'ok'] });
  assert.deepEqual(denyOnly.map((choice) => choice.field), ['denyPatterns']);
  assert.equal(denyOnly[0].value, 2, '数组内含旧校验口径下的非法值仍按非空列出');
  assert.equal(denyOnly[0].effect, 'deny-patterns-removed');
  assert.equal(denyOnly[0].scope, 'item');
  assert.equal(denyOnly[0].redacted, true);
  assert.equal(JSON.stringify(denyOnly).includes('"ok"'), false, '不带规则正文');

  // 两项都非空：分别列出，按 tools → denyPatterns 顺序。
  const bothEvidence = legacyEvidenceOf({ rawUserConfig: { tools: ['bash'], denyPatterns: ['secret-rule'] } });
  const both = migrationStatusOf({ evidence: bothEvidence, stateRead: { exists: false } });
  assert.equal(both.requiresConfirmation, true);
  assert.deepEqual(both.unconfirmed, ['tools', 'denyPatterns']);
  assert.equal(JSON.stringify(both).includes('secret-rule'), false, '状态与条目都不带规则正文');

  // 两项都空或未设置：不列出、不确认、不形成旧证据。
  for (const rawUserConfig of [{ tools: [], denyPatterns: [] }, {}, { tools: undefined }]) {
    const evidence = legacyEvidenceOf({ rawUserConfig });
    assert.deepEqual(evidence.choices, [], JSON.stringify(rawUserConfig));
    assert.equal(evidence.present, false, JSON.stringify(rawUserConfig));
  }
  // 非数组真值（如写成字符串）不算非空：不列出、不确认。
  for (const rawUserConfig of [{ tools: 'bash' }, { denyPatterns: '(a+)+$' }, { tools: {}, denyPatterns: 3 }]) {
    const evidence = legacyEvidenceOf({ rawUserConfig });
    assert.deepEqual(evidence.choices, [], JSON.stringify(rawUserConfig));
    assert.equal(evidence.present, false, JSON.stringify(rawUserConfig));
  }

  // 全部确认后恢复：状态文件与部署配置两个入口都可逐项确认；资料发送基线与其他项一起接受。
  const viaBoth = migrationStatusOf({
    evidence: bothEvidence,
    stateRead: { exists: true, state: { schemaVersion: SCHEMA_VERSION, dataSendingAccepted: DATA_SENDING_BASELINE, acceptedChoices: ['tools', 'denyPatterns'] } },
  });
  assert.deepEqual(viaBoth.unconfirmed, []);
  assert.equal(viaBoth.requiresConfirmation, false);
  assert.equal(viaBoth.pending, false);
  const deploymentBoth = legacyEvidenceOf({ rawUserConfig: { tools: ['bash'], denyPatterns: ['x'], migration: { acceptedChoices: ['tools', 'denyPatterns'] } } });
  const viaConfig = migrationStatusOf({ evidence: deploymentBoth, stateRead: { exists: false }, dataSendingAccepted: DATA_SENDING_BASELINE });
  assert.deepEqual(viaConfig.configAcceptedChoices, ['tools', 'denyPatterns']);
  assert.equal(viaConfig.pending, false);
});

test('退役名单与文本规则：确认一项后另一项仍待确认；部署配置只列一项时状态文件不得代填', () => {
  const evidence = legacyEvidenceOf({ rawUserConfig: { tools: ['bash'], denyPatterns: ['x'], migration: { acceptedChoices: ['tools'] } } });
  const partial = migrationStatusOf({ evidence, stateRead: { exists: false } });
  assert.deepEqual(partial.configAcceptedChoices, ['tools']);
  assert.deepEqual(partial.unconfirmed, ['denyPatterns'], '确认一项不代替另一项');
  assert.equal(partial.pending, true);
  assert.equal(partial.requiresConfirmation, true);
  assert.equal(partial.choices.find((choice) => choice.field === 'tools').acceptedVia, 'config');
  assert.equal(partial.choices.find((choice) => choice.field === 'denyPatterns').acceptedVia, null);

  // 状态文件已确认的一项与部署配置的另一项合并：任一命中即算该条确认，两个入口不互相推翻。
  const mixedEvidence = legacyEvidenceOf({ rawUserConfig: { tools: ['bash'], denyPatterns: ['x'], migration: { acceptedChoices: ['tools'] } } });
  const mixed = migrationStatusOf({
    evidence: mixedEvidence,
    stateRead: { exists: true, state: { schemaVersion: SCHEMA_VERSION, dataSendingAccepted: DATA_SENDING_BASELINE, acceptedChoices: ['denyPatterns'] } },
  });
  assert.deepEqual(mixed.unconfirmed, []);
  assert.equal(mixed.pending, false, '两个入口任一命中即确认该项');
  assert.equal(mixed.choices.find((choice) => choice.field === 'tools').acceptedVia, 'config');
  assert.equal(mixed.choices.find((choice) => choice.field === 'denyPatterns').acceptedVia, 'state-file');

  // 部署配置键无效（非字符串数组）时整表不接受，只记已忽略。
  const invalidConfig = legacyEvidenceOf({ rawUserConfig: { tools: ['bash'], migration: { acceptedChoices: 'tools' } } });
  const invalid = migrationStatusOf({ evidence: invalidConfig, stateRead: { exists: false } });
  assert.equal(invalid.ignored.configChoices, 'invalid');
  assert.deepEqual(invalid.unconfirmed, ['tools']);
});

test('显式旧选择：敏感清单只回条数并标记 redacted，不把清单正文带进状态', () => {
  const choices = legacyChoicesOf({ reviewProtection: { patterns: ['secret-a', 'secret-b'] } });
  const patterns = choices.find((choice) => choice.field === 'reviewProtection.patterns');
  assert.equal(patterns.value, 2);
  assert.equal(patterns.unit, '条规则');
  assert.equal(patterns.redacted, true);
  assert.equal(JSON.stringify(choices).includes('secret-a'), false);
});

test('byParentModel 兼容读取：精确匹配优先、同 provider 通配其次、全局通配最后；无命中为空', () => {
  const table = { '*': { model: 'g/default' }, 'zai/*': { model: 'zai/any' }, 'zai/glm-5.4': { model: 'zai/exact', effort: 'high' }, 'bad-key': 'x', 'p/': 'y' };
  const hits = byParentModelCompatOf(table, { provider: 'zai', model: 'glm-5.4' });
  assert.deepEqual(hits.map((hit) => hit.key), ['zai/glm-5.4', 'zai/*', '*']);
  assert.equal(hits[0].value.effort, 'high');
  assert.deepEqual(byParentModelCompatOf(table, { provider: 'other', model: 'glm-5.4' }).map((hit) => hit.key), ['*']);
  assert.deepEqual(byParentModelCompatOf({}, { provider: 'zai', model: 'x' }), []);
  assert.deepEqual(byParentModelCompatOf(null, { provider: 'zai', model: 'x' }), []);
});

test('迁移说明：旧零值、温度与采集档保留说明，退役字段标未保留', () => {
  const notes = migrationNotesOf({
    reviewer: { timeoutMs: 0, temperature: 0.3, maxToolSteps: 4 },
    ui: { trace: { capture: 'off', maxRecords: 0 } },
    concurrency: { queueTimeoutMs: 0 },
  });
  const byPath = Object.fromEntries(notes.map((note) => [note.path, note]));
  assert.equal(byPath['reviewer.timeoutMs'].preserved, true);
  assert.match(byPath['reviewer.timeoutMs'].note, /零值/u);
  assert.match(byPath['reviewer.temperature'].note, /0\.3/u);
  assert.match(byPath['ui.trace.capture'].note, /off/u);
  assert.equal(byPath['ui.trace.maxRecords'].preserved, true);
  assert.equal(byPath['concurrency.queueTimeoutMs'].preserved, true);
  assert.equal(byPath['reviewer.maxToolSteps'].preserved, false);
  assert.equal('reviewer.maxTokens' in byPath, false, '缺席字段不生成说明');
});

test('旧调查轮数与单项时限：零值也列出并逐项确认，不小于总时限的旧值只作保留', () => {
  const zero = legacyChoicesOf({ reviewer: { maxToolSteps: 0, toolTimeoutMs: 0, timeoutMs: 180000 } });
  const byZero = Object.fromEntries(zero.map((choice) => [choice.field, choice]));
  assert.equal(byZero['reviewer.maxToolSteps'].incompatible, true, '零轮即失败是最严限制，退役后用量必增，必须要求确认');
  assert.equal(byZero['reviewer.maxToolSteps'].scope, 'item');
  assert.equal(byZero['reviewer.toolTimeoutMs'].incompatible, true, '每次调用立即超时是最严限制，必须要求确认');
  assert.equal(byZero['reviewer.toolTimeoutMs'].scope, 'item');

  const loose = legacyChoicesOf({ reviewer: { toolTimeoutMs: 180000, timeoutMs: 180000 } });
  const byLoose = Object.fromEntries(loose.map((choice) => [choice.field, choice]));
  assert.equal(byLoose['reviewer.toolTimeoutMs'].incompatible, false, '不小于总时限的旧值没有实际收窄，只作保留');
  assert.equal(byLoose['reviewer.toolTimeoutMs'].effect, 'preserved');

  const stricter = legacyChoicesOf({ reviewer: { toolTimeoutMs: 5000, timeoutMs: 180000 } });
  const byStricter = Object.fromEntries(stricter.map((choice) => [choice.field, choice]));
  assert.equal(byStricter['reviewer.toolTimeoutMs'].incompatible, true, '比总时限更严的正值仍要求确认');
});

test('退役 denyPatterns 不再产生 configHealth/rule-only：坏正则照样装载且被忽略，健康状态只剩 active', async () => {
  const { createConfigGate } = await import('../lib/index.js');
  const config = { denyPatterns: ['rm\\s+-rf'] };
  const gate = createConfigGate(config);
  const initial = gate.read();
  assert.equal(initial.ok, true);
  assert.equal(initial.cfg.configHealth, undefined, '不再构造 configHealth');
  assert.equal('denyPatterns' in initial.cfg, false);
  // 换成不可编译的旧值：仍能装载，不进入 rule-only/blocked，也不拿快照继续拦截。
  config.denyPatterns = ['['];
  const broken = gate.read();
  assert.equal(broken.ok, true);
  assert.equal(broken.cfg.configHealth, undefined);
  assert.equal('denyPatternsInvalid' in broken.cfg, false);
  assert.equal('denyPatterns' in broken.cfg, false);
});
