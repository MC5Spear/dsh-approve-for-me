import assert from 'node:assert/strict';
import test from 'node:test';
import { isVolatile } from '@deepseek-ai/cosmokit';
import { readFileSync } from 'node:fs';
import z from '@deepseek-ai/schemastery';
import { Config, normalizeConfig, normalizeRuleProvider, parentModelRuleKey, parseConcurrencyModelRef, validateConcurrencyModels, validateConfigWrite, EVIDENCE_BUDGET_KEYS, REVIEWER_TIMEOUT_DEFAULT_MS } from '../lib/config.js';
import { BUDGET_ITEMS, BUDGET_CANDIDATES, APPROVED_REVIEWER_DEFAULTS } from '../lib/budget.mjs';

// ── 数值边界（requirements §4.2／§5.2：毫秒上界与 temperature 有限性） ──────

/** 五个进 setTimeout 域的毫秒字段（requirements §4.2）：上界必须是 2^31-1。 */
const MS_FIELDS = [
  ['reviewer', 'timeoutMs'],
  ['reviewer', 'toolTimeoutMs'],
  ['human', 'timeoutMs'],
  ['concurrency', 'queueTimeoutMs'],
  ['breaker', 'cooldownMs'],
];

test('毫秒字段上界：2147483647 通过、2147483648 拒绝（加载失败而非静默钳制）', () => {
  for (const [section, field] of MS_FIELDS) {
    assert.doesNotThrow(() => Config({ [section]: { [field]: 2147483647 } }), `${section}.${field} 上界值必须通过`);
    assert.throws(() => Config({ [section]: { [field]: 2147483648 } }), `${section}.${field} 超界必须拒绝（进 setTimeout 会溢出为 1ms）`);
    assert.throws(() => Config({ [section]: { [field]: -1 } }), `${section}.${field} 负值必须拒绝`);
  }
});

test('毫秒字段 0 是合法值（各字段 0 语义：等待类一律立即到点）', () => {
  for (const [section, field] of MS_FIELDS) {
    // Config 解析产物里 volatile 字段是引用，读值过 normalizeConfig。
    const merged = normalizeConfig(Config({ [section]: { [field]: 0 } }));
    assert.equal(merged[section][field], 0, `${section}.${field} 的 0 必须原样保留`);
  }
});

test('temperature：0 与 2 通过、-0.1 与 2.1 拒绝（schema 界限）；非有限数双层拒绝（design §6.1）', () => {
  for (const good of [0, 2, 1.5]) {
    assert.equal(normalizeConfig(Config({ reviewer: { temperature: good } })).reviewer.temperature, good, `${good} 应通过`);
  }
  // 双层防线（design §6.1）：schema 层区间边界＋退化步长拒非有限数（调用即拒，见下一条用例）；
  // 读取路径 normalizeConfig 对温度查全值域（非有限数与 0–2 区间外的有限数都拒）——volatile 写路径
  // 原地更新引用、不过 schema 校验，程序化写入的非法值仍由读取检查拒绝。
  for (const bound of [-0.1, 2.1]) {
    assert.throws(() => Config({ reviewer: { temperature: bound } }), `${bound} 必须被 schema 界限拒绝`);
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 5, -1]) {
    assert.throws(() => Config({ reviewer: { temperature: bad } }), `${bad} 必须在 schema 调用即拒`);
    assert.throws(() => normalizeConfig({ reviewer: { temperature: bad } }), `${bad} 必须在装载时拒绝`);
  }
  // 缺省＝未指定（requirements §5.2：无默认值，未指定时审查请求不传温度）。字段仍是
  // volatile 引用（schemastery 对 .volatile() 字段恒建引用，热改通道不因缺省丢失），引用解包后
  // 的值才是 undefined；显式配置后同引用携带具体值。
  const raw = Config({});
  assert.equal(isVolatile(raw.reviewer.temperature), true, '缺省字段仍是 volatile 引用（热改通道在场）');
  assert.equal(normalizeConfig(raw).reviewer.temperature, undefined, '缺省解包即未指定（无 schema 默认值）');
  const set = Config({ reviewer: { temperature: 0 } });
  assert.equal(isVolatile(set.reviewer.temperature), true, '显式配置后是 volatile 引用');
  assert.equal(normalizeConfig(set).reviewer.temperature, 0, '显式 0 原样保留（不当作省略）');
  // 升级保留已有显式值（requirements §5.2）：含显式温度的既有配置经缺省合并不丢失。
  assert.equal(normalizeConfig({ reviewer: { temperature: 1 } }).reviewer.temperature, 1);
});

test('温度 schema 层退化步长：序列化往返后拦截保留、有限值零损失（design §6.1 序列化契约）', () => {
  // 退化步长 Number.MIN_VALUE＝2^-1074：一切有限双精度数都是它的整数倍，取模恰为 0——
  // 不排除任何有限值，只把取模为 NaN 的非有限数交给整除校验拒绝（±Infinity 另被区间边界拒）。
  const s1 = new z(JSON.parse(JSON.stringify(Config.toJSON())));
  const s2 = new z(JSON.parse(JSON.stringify(s1.toJSON())));
  for (const [hop, schema] of [['one-hop', s1], ['two-hop', s2]]) {
    assert.throws(() => schema({ reviewer: { temperature: Number.NaN } }), `${hop}：往返后 NaN 仍拒`);
    assert.throws(() => schema({ reviewer: { temperature: Number.POSITIVE_INFINITY } }), `${hop}：往返后 +Infinity 仍拒`);
    for (const good of [0, 0.7, 1.5, 1e-300, 2]) {
      assert.doesNotThrow(() => schema({ reviewer: { temperature: good } }), `${hop}：有限值 ${good} 零损失`);
    }
  }
});

test('rt.timer 的入参上界注释在位（config 层保证 ≤ 2^31-1）', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(source, /2147483647/u, 'rt.timer 处应注明上界由 config 层保证');
});

// ── normalizeConfig 对 language 分节的合并语义（design §6.1） ───────────────

test('language 进逐组合并：部分传入合并出完整分节，不静默换语言', () => {
  const merged = normalizeConfig({ language: { ui: 'zh' } });
  assert.equal(merged.language.agent, 'en', '未提及的子字段补默认（现状 undefined → agentLangOf 静默回落）');
  assert.equal(merged.language.ui, 'zh');
  // 整节缺省同样完整。
  const defaulted = normalizeConfig({});
  assert.equal(defaulted.language.agent, 'en');
  assert.equal(defaulted.language.ui, 'auto');
});

test('对照组：其余嵌套分节同口径（部分传入补默认）', () => {
  assert.equal(normalizeConfig({ audit: { enabled: true } }).audit.maxLineBytes, 4096);
  assert.equal(normalizeConfig({ human: {} }).human.timeoutMs, 300000);
  assert.equal(normalizeConfig({ concurrency: {} }).concurrency.max, 2);
  assert.equal(normalizeConfig({ reviewer: {} }).reviewer.toolTimeoutMs, 5000);
});

test('取证与授权分节逐组合并：部分传入补默认，行数组形状随 schema', () => {
  // 只带 evidence.local：history 子节不被整段替换丢失（两层分节与 ui.trace 同口径）。
  const localOnly = normalizeConfig({ evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'D:/w', directories: ['D:/extra'] }] } } });
  assert.equal(localOnly.evidence.history.enabled, true, '未提及的 history 子节补默认');
  assert.equal(localOnly.authorization.allowCrossTurn, false, '未提及的 authorization 分节补默认');
  assert.deepEqual(
    localOnly.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'D:/w', directories: ['D:/extra'] }],
    '行数组原样保留',
  );
  // 缺省全补齐：行数组默认 []，不是对象形态。
  const defaulted = normalizeConfig({});
  assert.deepEqual(defaulted.evidence.local.extraDirectoriesByWorkspace, [], '默认 []（行数组）');
  assert.equal(defaulted.evidence.history.enabled, true);
  assert.equal(defaulted.authorization.allowCrossTurn, false);
});

test('输出契约显式化：normalizeConfig 的 JSDoc 写明输入/输出契约', () => {
  const source = readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8');
  assert.match(source, /输出契约/u, 'normalizeConfig 注释应含输出契约（分节必完整）');
  assert.match(source, /输入契约|先过 schema|schema/u, '注释应写明输入契约（是否要求先过 schema）');
});

// ── 设置界面 decode 往返（design §6.1：客户端设置通道的序列化契约） ──────────
// 宿主调用链：settings.describe → schema.toJSON() 信封 →（客户端镜像可能再序列化一次）→
// new Schema(信封) 重组 → validate(draft)。transform 节点的 JS 回调在第二次序列化时丢失
// （callback=undefined），重组后校验任何值都抛 `callback is not a function`、decode() 返回
// undefined、表单整片全空——所以 Config 全树禁止 transform（design §6.1）。

test('信封全树无 transform 节点：一次与二次序列化都不携带回调', () => {
  const json1 = JSON.stringify(Config.toJSON());
  assert.equal((json1.match(/"type":"transform"/gu) ?? []).length, 0, '一次序列化信封不得含 transform 节点');
  assert.equal((json1.match(/"callback"/gu) ?? []).length, 0, '一次序列化信封不得携带回调键');
  const rehydrated = new z(JSON.parse(json1));
  const json2 = JSON.stringify(JSON.parse(JSON.stringify(rehydrated.toJSON())));
  assert.equal((json2.match(/"type":"transform"/gu) ?? []).length, 0, '二次序列化后不得出现 transform 节点');
  assert.equal((json2.match(/"callback"/gu) ?? []).length, 0, '二次序列化后不得出现 callback=undefined 的 transform 节点');
});

test('decode 往返：含空分节的真实 describe 取值在一跳/两跳重组 schema 下校验通过', () => {
  const s1 = new z(JSON.parse(JSON.stringify(Config.toJSON())));
  const s2 = new z(JSON.parse(JSON.stringify(s1.toJSON())));
  // 夹具＝真实部署 profile patch 的 approve-for-me 用户层逐字（部署 web profile 自己的
  // cordis.patch.yml，非仓内同名文件）：
  // 含 human: {} 空分节与 ui.trace 部分分节——活体 describe 取值的真实形态。
  const realProfile = {
    reviewer: { model: { model: 'zai/glm-5.3-flash', effort: 'high' }, timeoutMs: 300000 },
    human: {},
    ui: { trace: { capture: 'full' } },
    language: { ui: 'zh', agent: 'en' },
  };
  // 宿主 dsh-client-ui-settings 的 validate()：不抛即有效（无独立布尔返回）。
  for (const [hop, schema] of [['one-hop', s1], ['two-hop', s2]]) {
    for (const [label, value] of [
      ['真实取值（含空分节）', realProfile],
      ['无用户层 {}', {}],
      ['单个空分节 human:{}', { human: {} }],
      ['插件材料化生效值', normalizeConfig(realProfile)],
    ]) {
      assert.doesNotThrow(() => schema(value), `${hop} × ${label} 必须校验通过`);
    }
  }
});

// ── 父模型映射规则（design §6.2：新结构、兼容输入、重复条件拒绝、残留键） ────────

/** 一条合法的结构化规则（条件与选择都齐全）。 */
const sampleRule = {
  parent: { provider: 'openrouter', model: 'anthropic/claude-3' },
  choice: { model: 'zai/glm-5.3', effort: 'low' },
};

test('parentModelRules：新结构与旧字典并存装载，默认值为 [] 与 {}（requirements §5.3）', () => {
  const merged = normalizeConfig(
    Config({
      reviewer: {
        parentModelRules: [sampleRule, { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
        byParentModel: { 'deepseek-v4-flash': 'zai/glm-5.3' },
      },
    }),
  );
  assert.deepEqual(merged.reviewer.parentModelRules[0], sampleRule);
  assert.deepEqual(merged.reviewer.parentModelRules[1], { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } });
  assert.deepEqual(merged.reviewer.byParentModel, { 'deepseek-v4-flash': 'zai/glm-5.3' });
  const empty = normalizeConfig({});
  assert.deepEqual(empty.reviewer.parentModelRules, []);
  assert.deepEqual(empty.reviewer.byParentModel, {});
  // 规则清单是可热更新字段：volatile 元数据保留。
  const raw = Config({});
  assert.equal(isVolatile(raw.reviewer.parentModelRules), true, '规则清单应是 volatile 引用');
});

test('非法条件：provider 非字符串非 null 在 schema 调用即拒（错误可见，不静默改默认）', () => {
  for (const bad of [3, true, {}, []]) {
    assert.throws(
      () => Config({ reviewer: { parentModelRules: [{ parent: { provider: bad, model: 'chat' }, choice: { model: 'zai/glm-5.3' } }] } }),
      /parent\.provider|expected/u,
      `provider=${JSON.stringify(bad)} 必须被 schema 拒绝`,
    );
  }
});

test('非法条件：parent.model 空串由装载阶段显式校验拒绝（design §6.2）', () => {
  for (const bad of ['', '   ']) {
    assert.throws(
      () => normalizeConfig({ reviewer: { parentModelRules: [{ parent: { provider: null, model: bad }, choice: {} }] } }),
      /parent\.model 必须是非空字符串/u,
      `model=${JSON.stringify(bad)} 必须被装载校验拒绝`,
    );
  }
});

test('重复条件：装载路径拒绝、错误信息可见（不按清单顺序选赢家）', () => {
  const duplicated = {
    reviewer: {
      parentModelRules: [
        { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3' } },
        { parent: { provider: null, model: 'chat' }, choice: { model: 'deepseek-official/deepseek-v4-pro' } },
      ],
    },
  };
  // 直传装载：同一比较抛错。
  assert.throws(() => normalizeConfig(duplicated), /重复匹配条件/u);
  // Config 调用产物再装载：同一比较抛错（装载失败、错误可见）。
  assert.throws(() => normalizeConfig(Config(duplicated)), /重复匹配条件/u);
  // 归一口径：空串 provider 与 null 是同一条件（任意 provider）。
  assert.throws(
    () =>
      normalizeConfig({
        reviewer: {
          parentModelRules: [
            { parent: { provider: null, model: 'chat' }, choice: {} },
            { parent: { provider: '', model: 'chat' }, choice: {} },
          ],
        },
      }),
    /重复匹配条件/u,
  );
});

test('重复条件：volatile 写路径由读取路径按同一比较拒绝（design §6.2 拒绝落点）', () => {
  // 模拟宿主对 volatile 字段的原地更新：装载成功的配置对象被替换规则清单后，
  // 读取（normalizeConfig）是程序化写入的最后一层防线。
  const base = normalizeConfig(Config({}));
  const poisoned = { ...base, reviewer: { ...base.reviewer, parentModelRules: [
    { parent: { provider: 'zai', model: 'chat' }, choice: { model: 'zai/glm-5.3' } },
    { parent: { provider: 'zai', model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: 'high' } },
  ] } };
  assert.throws(() => normalizeConfig(poisoned), /重复匹配条件/u, '读取路径必须拒绝重复条件');
});

test('规则 schema 随一跳/两跳序列化往返保留：合法规则通过、非法 provider 仍拒', () => {
  const s1 = new z(JSON.parse(JSON.stringify(Config.toJSON())));
  const s2 = new z(JSON.parse(JSON.stringify(s1.toJSON())));
  for (const [hop, schema] of [['one-hop', s1], ['two-hop', s2]]) {
    assert.doesNotThrow(
      () => schema({ reviewer: { parentModelRules: [sampleRule, { parent: { model: 'chat' }, choice: { model: 'zai/glm-5.3' } }] } }),
      `${hop}：往返后合法规则必须通过`,
    );
    assert.throws(
      () => schema({ reviewer: { parentModelRules: [{ parent: { provider: 3, model: 'chat' }, choice: {} }] } }),
      `${hop}：往返后非法 provider 必须仍拒`,
    );
  }
});

test('未声明配置键：装载按未声明键处理——不读取、不迁移、不报错', () => {
  // 未声明键经 schema 解析原样保留、校验不报错；行为等同未提供（零值语义由解析层承载）。
  const merged = normalizeConfig(Config({ reviewer: { someRetiredKnob: false, model: 'zai/glm-5.3' } }));
  assert.equal(merged.reviewer.someRetiredKnob, false, '未声明键原样保留（不迁移）');
  assert.equal(merged.reviewer.model, 'zai/glm-5.3');
  assert.doesNotThrow(() => normalizeConfig({ reviewer: { someRetiredKnob: true } }), '未声明键不触发装载错误');
  assert.doesNotThrow(() => Config({}), 'schema 声明不含未声明键，默认装载不受影响');
});

test('normalizeConfig 读取路径复查毫秒上限：五个毫秒字段超限或非整数按加载失败拒绝（requirements §4.2）', () => {
  const fields = [
    ['reviewer', 'timeoutMs'],
    ['reviewer', 'toolTimeoutMs'],
    ['human', 'timeoutMs'],
    ['concurrency', 'queueTimeoutMs'],
    ['breaker', 'cooldownMs'],
  ];
  for (const [group, key] of fields) {
    // 直接组对象绕开 schema（模拟 volatile 写路径原地更新引用后的读取形态），逐字段验证读取层复查。
    assert.throws(
      () => normalizeConfig({ [group]: { [key]: 2_147_483_648 } }),
      new RegExp(`${group}\\.${key}`),
      `${group}.${key} 超上限必须在读取路径可见拒绝`,
    );
    assert.throws(
      () => normalizeConfig({ [group]: { [key]: 1.5 } }),
      new RegExp(`${group}\\.${key}`),
      `${group}.${key} 非整数必须在读取路径可见拒绝`,
    );
  }
  // 合法边界值不误拒：0 与上限本身都通过。
  assert.doesNotThrow(() => normalizeConfig({ reviewer: { timeoutMs: 0 }, human: { timeoutMs: 2_147_483_647 } }));
});

test('normalizeConfig 读取路径复查 volatile 数值字段：maxTokens／maxToolSteps／injectMaxBytes 非负整数（design §6.1）', () => {
  const fields = [
    ['reviewer', 'maxTokens'],
    ['reviewer', 'maxToolSteps'],
    ['ui', 'injectMaxBytes'],
  ];
  for (const [group, key] of fields) {
    // 直接组对象绕开 schema（模拟 volatile 写路径原地更新引用后的读取形态），逐字段验证读取层复查。
    for (const bad of [-1, -1.5, 1.5]) {
      assert.throws(
        () => normalizeConfig({ [group]: { [key]: bad } }),
        new RegExp(`${group}\\.${key}`),
        `${group}.${key}=${bad} 必须在读取路径可见拒绝`,
      );
    }
  }
  // 合法值不误拒：0 与常见正整数都通过。
  assert.doesNotThrow(() => normalizeConfig({ reviewer: { maxTokens: 0, maxToolSteps: 4 }, ui: { injectMaxBytes: 4096 } }));
});

test('normalizeRuleProvider 与 parentModelRuleKey：归一空值与去首尾空白组键的单一实现', () => {
  assert.equal(normalizeRuleProvider(null), null);
  assert.equal(normalizeRuleProvider(undefined), null);
  assert.equal(normalizeRuleProvider(''), null);
  assert.equal(normalizeRuleProvider('  '), null);
  assert.equal(normalizeRuleProvider('openrouter'), 'openrouter');
  assert.equal(normalizeRuleProvider(' openrouter '), 'openrouter', '非空 provider 去首尾空白后返回');
  assert.equal(normalizeRuleProvider(3), undefined, '非字符串非空值返回 undefined 标记非法');
  // 空值归一后同键；model 去首尾空白组键（不切斜杠）。
  assert.equal(parentModelRuleKey(null, 'chat'), parentModelRuleKey('', 'chat'));
  assert.notEqual(parentModelRuleKey(null, 'chat'), parentModelRuleKey('zai', 'chat'));
  assert.notEqual(parentModelRuleKey(null, 'claude-3'), parentModelRuleKey(null, 'anthropic/claude-3'));
  assert.notEqual(parentModelRuleKey('a', 'b/c'), parentModelRuleKey('a/b', 'c'), '条件键不得被斜杠拼接歧义碰撞');
  assert.equal(parentModelRuleKey(' foo ', ' m '), parentModelRuleKey('foo', 'm'), '条件两字段去首尾空白后同键');
});

test('重复条件：首尾空白条件与去空白条件同键，装载路径按同一比较拒绝', () => {
  const pair = {
    reviewer: {
      parentModelRules: [
        { parent: { provider: 'foo', model: 'm' }, choice: { model: 'zai/glm-5.3' } },
        { parent: { provider: ' foo ', model: ' m ' }, choice: { model: 'zai/glm-5.3' } },
      ],
    },
  };
  // 直传装载：同一比较抛错——空白前后缀不构成新条件。
  assert.throws(() => normalizeConfig(pair), /重复匹配条件/u, '直传装载：首尾空白对必须按同键拒绝');
  // Config 调用产物再装载：同一比较抛错（装载失败、错误可见）。
  assert.throws(() => normalizeConfig(Config(pair)), /重复匹配条件/u);
  // 错误信息渲染归一后取值（provider=model=键组成值），按消息可直接定位重复两行。
  assert.throws(() => normalizeConfig(pair), /provider=foo、model=m/u, '错误信息应渲染归一后取值');
});

test('重复条件：volatile 写路径对首尾空白对按同一比较拒绝', () => {
  // 模拟宿主对 volatile 字段的原地更新：装载成功的配置对象被替换为空白对规则后，
  // 读取（normalizeConfig）是程序化写入的最后一层防线，与装载路径同一键口径。
  const base = normalizeConfig(Config({}));
  const poisoned = { ...base, reviewer: { ...base.reviewer, parentModelRules: [
    { parent: { provider: 'foo', model: 'm' }, choice: { model: 'zai/glm-5.3' } },
    { parent: { provider: ' foo ', model: ' m ' }, choice: { model: 'zai/glm-5.3', effort: 'low' } },
  ] } };
  assert.throws(() => normalizeConfig(poisoned), /重复匹配条件/u, '读取路径必须把空白对按同键拒绝');
});

// ── 并发六项（需求增补 H6／design §12.4） ───────────────────────────────────

test('concurrency 六项默认值与 volatile 标记（design §12.4：全部 volatile）', () => {
  const raw = Config({});
  const merged = normalizeConfig(raw);
  assert.equal(merged.concurrency.max, 2);
  assert.equal(merged.concurrency.perSession, 1);
  assert.deepEqual(merged.concurrency.models, []);
  assert.equal(merged.concurrency.queueMax, 8);
  assert.equal(merged.concurrency.queueTimeoutMs, 30000);
  assert.equal(merged.concurrency.queueCountsTowardReview, false);
  // 六项全部 volatile：设置页保存经 volatile 通道，保存后新值直接作用于其后的判定。
  for (const key of ['max', 'perSession', 'models', 'queueMax', 'queueTimeoutMs', 'queueCountsTowardReview']) {
    assert.equal(isVolatile(raw.concurrency[key]), true, `concurrency.${key} 应为 volatile 引用`);
  }
});

test('可信上下文五键默认值与 volatile 标记（design §3.2.2：页面可编辑字段必经 volatile 通道）', () => {
  const raw = Config({});
  const merged = normalizeConfig(raw);
  assert.equal(merged.context.trustedMaxEntries, 20);
  assert.equal(merged.context.trustedMaxBytes, 8192);
  assert.equal(merged.context.backfillMaxCalls, 4);
  assert.equal(merged.context.backfillMaxScanEvents, 2000);
  assert.equal(merged.context.backfillMaxEntries, 40);
  // 五键全部 volatile：宿主设置表单（dsh-settings volatileForm）只承载 volatile 字段，
  // 非 volatile 键不进设置快照、也不可经设置页写入——页面可编辑字段必须 volatile。
  for (const key of ['trustedMaxEntries', 'trustedMaxBytes', 'backfillMaxCalls', 'backfillMaxScanEvents', 'backfillMaxEntries']) {
    assert.equal(isVolatile(raw.context[key]), true, `context.${key} 应为 volatile 引用`);
  }
  // 上下文采集四键（maxTranscriptBytes/maxEntryBytes/maxEntries/includeToolResults）自 §7.2
  // 成为设置页控件后同批转 volatile（design §3.2/§7.2：页面可编辑字段必经 volatile 通道）；
  // 保存后下一审批请求生效。includeToolResults 为布尔引用，同 volatile 标记。
  for (const key of ['maxTranscriptBytes', 'maxEntryBytes', 'maxEntries', 'includeToolResults']) {
    assert.equal(isVolatile(raw.context[key]), true, `context.${key} 设置页控件应为 volatile 引用`);
  }
});

test('parseConcurrencyModelRef：首斜杠拆分、内斜杠保留、无 provider 段不可解析', () => {
  // 常规路由与首尾空白。
  assert.deepEqual(parseConcurrencyModelRef('zai/glm-5.3'), { provider: 'zai', model: 'glm-5.3' });
  assert.deepEqual(parseConcurrencyModelRef(' zai/glm-5.3 '), { provider: 'zai', model: 'glm-5.3' }, '首尾空白先修剪再解析');
  // 模型 id 内斜杠保留：第一个斜杠是分隔符，其余属于模型 id。
  assert.deepEqual(parseConcurrencyModelRef('openrouter/deepseek/deepseek-chat'), {
    provider: 'openrouter',
    model: 'deepseek/deepseek-chat',
  });
  // 无 provider 段（空串、无斜杠、斜杠开头、provider 为空白）与尾斜杠都不可解析。
  for (const bad of ['', '   ', 'glm-5.3', '/glm-5.3', 'zai/', 'zai/  ']) {
    assert.equal(parseConcurrencyModelRef(bad), undefined, `${JSON.stringify(bad)} 应不可解析`);
  }
  assert.equal(parseConcurrencyModelRef(42), undefined, '非字符串不可解析');
});

test('validateConcurrencyModels：行对象、行内 max、路由与重复逐项校验（三处同口径的基准）', () => {
  // 合法行（含内斜杠路由）通过；undefined/null 是无行，不校验。
  assert.doesNotThrow(() => validateConcurrencyModels(undefined));
  assert.doesNotThrow(() => validateConcurrencyModels(null));
  assert.doesNotThrow(() =>
    validateConcurrencyModels([
      { model: 'zai/glm-5.3', max: 0 },
      { model: 'openrouter/a/b', max: 4 },
    ]));
  // 非数组、非对象行、非法 max、不可解析路由。
  assert.throws(() => validateConcurrencyModels('x'), /必须是映射行数组/u);
  assert.throws(() => validateConcurrencyModels([null]), /concurrency\.models\[0\] 必须是对象/u);
  assert.throws(() => validateConcurrencyModels([{ model: 'a/b', max: -1 }]), /max 必须是非负安全整数/u);
  assert.throws(() => validateConcurrencyModels([{ model: 'a/b', max: 1.5 }]), /max 必须是非负安全整数/u);
  assert.throws(() => validateConcurrencyModels([{ model: 'no-slash', max: 1 }]), /必须是完整路由/u);
  // 重复路由：字面重复与空白归一后同键都拒绝；错误信息渲染归一后路由可定位。
  assert.throws(
    () => validateConcurrencyModels([{ model: 'a/b', max: 1 }, { model: 'a/b', max: 2 }]),
    /重复路由.*a\/b/u,
  );
  assert.throws(
    () => validateConcurrencyModels([{ model: ' a/b ', max: 1 }, { model: 'a/b', max: 2 }]),
    /重复路由/u,
    '首尾空白对按同一路由拒绝',
  );
});

test('concurrency.models 装载与 volatile 读取路径共用同一校验（design §12.4 三处同口径）', () => {
  const good = [{ model: 'zai/glm-5.3', max: 2 }];
  // 装载路径：Config 调用产物经 normalizeConfig 校验通过。
  assert.deepEqual(normalizeConfig(Config({ concurrency: { models: good } })).concurrency.models, good);
  // 装载路径：重复路由按加载失败拒绝（requirements §5.2）。
  assert.throws(
    () => normalizeConfig(Config({ concurrency: { models: [{ model: 'a/b', max: 1 }, { model: 'a/b', max: 2 }] } })),
    /重复路由/u,
  );
  // volatile 写路径（原地更新引用后的读取形态）：同一比较拒绝。
  const base = normalizeConfig(Config({}));
  const poisoned = {
    ...base,
    concurrency: { ...base.concurrency, models: [{ model: 'a/b', max: 1 }, { model: ' a/b ', max: 2 }] },
  };
  assert.throws(() => normalizeConfig(poisoned), /重复路由/u, '读取路径必须把空白路由对按同键拒绝');
});

test('concurrency 数值字段 volatile 读取复查：max/perSession/queueMax 非负整数（design §6.1 同集）', () => {
  for (const key of ['max', 'perSession', 'queueMax']) {
    for (const bad of [-1, -1.5, 1.5]) {
      assert.throws(
        () => normalizeConfig({ concurrency: { [key]: bad } }),
        new RegExp(`concurrency\\.${key}`),
        `concurrency.${key}=${bad} 必须在读取路径可见拒绝`,
      );
    }
  }
  // 合法值不误拒。
  assert.doesNotThrow(() => normalizeConfig({ concurrency: { max: 0, perSession: 4, queueMax: 16 } }));
  assert.equal(normalizeConfig({ concurrency: { max: 0 } }).concurrency.max, 0, '零值原样保留（零＝不再启动新审查）');
});

test('可信上下文五键 volatile 读取复查：非负整数同集（design §3.2.2／§6.1 同集）', () => {
  for (const key of ['trustedMaxEntries', 'trustedMaxBytes', 'backfillMaxCalls', 'backfillMaxScanEvents', 'backfillMaxEntries']) {
    for (const bad of [-1, -1.5, 1.5]) {
      assert.throws(
        () => normalizeConfig({ context: { [key]: bad } }),
        new RegExp(`context\\.${key}`),
        `context.${key}=${bad} 必须在读取路径可见拒绝（volatile 写路径不过 schema 校验）`,
      );
    }
  }
  // 合法零值不误拒：各自按零值语义生效，不因复查被拒。
  const zeroed = normalizeConfig({ context: { trustedMaxEntries: 0, trustedMaxBytes: 0, backfillMaxCalls: 0, backfillMaxScanEvents: 0, backfillMaxEntries: 0 } });
  assert.equal(zeroed.context.trustedMaxEntries, 0);
  assert.equal(zeroed.context.backfillMaxEntries, 0);
});

// ── §3.6 预算 14 键进 Config schema（缺省与 BUDGET_CANDIDATES 同一常量源） ──

test('§3.6 evidence.* 预算 14 键进 Config schema：natural 缺省＝候选、volatile、装载拒非法值（design §3.6/§6.1）', () => {
  // 键集单源派生自 BUDGET_ITEMS 的 evidence.* 配置路径（14 键）。
  const evidencePaths = Object.values(BUDGET_ITEMS).map((spec) => spec.limit).filter((p) => p.startsWith('evidence.'));
  assert.equal(EVIDENCE_BUDGET_KEYS.length, 14, 'evidence.* 预算键恰 14 个');
  assert.deepEqual([...EVIDENCE_BUDGET_KEYS], evidencePaths.map((p) => p.slice('evidence.'.length)), '键集与 BUDGET_ITEMS 同源');
  // 缺省＝候选（同一常量源，不写第二份数值）；volatile 标记逐键在场（设置页保存走 volatile 通道）。
  const merged = normalizeConfig(Config({}));
  for (const key of EVIDENCE_BUDGET_KEYS) {
    assert.equal(merged.evidence[key], BUDGET_CANDIDATES.limits[key], `evidence.${key} schema 缺省＝候选`);
    const node = Config({}).evidence[key];
    assert.equal(isVolatile(node), true, `evidence.${key} 必须 volatile`);
  }
  // reviewer.maxToolSteps 同源：缺省＝已批准生效缺省（APPROVED_REVIEWER_DEFAULTS.maxToolSteps＝6；
  // 旧基准 4 与候选 24 都只是对照组——生效缺省与对照分离，单一常量源在 budget.mjs）。
  assert.equal(merged.reviewer.maxToolSteps, APPROVED_REVIEWER_DEFAULTS.maxToolSteps);
  // reviewer.timeoutMs/toolTimeoutMs 生效缺省单源：config 导出常量与 schema 默认都取 budget.mjs
  // 的生效缺省行——两条相等断言钉住「字面量=单源」，任何一侧另写数值即红。
  assert.equal(REVIEWER_TIMEOUT_DEFAULT_MS, APPROVED_REVIEWER_DEFAULTS.timeoutMs, '审查时限缺省常量＝已批准生效缺省');
  assert.equal(merged.reviewer.timeoutMs, APPROVED_REVIEWER_DEFAULTS.timeoutMs, '审查时限 schema 缺省＝已批准生效缺省（无第二份字面量）');
  assert.equal(merged.reviewer.toolTimeoutMs, BUDGET_CANDIDATES.limits.toolTimeoutMsBaseline, '工具超时 schema 缺省＝Baseline（无第二份字面量）');
  // 装载即拒非法值：负数、非整数、字符串整包拒绝（报错可见，不静默改成默认值）。
  assert.throws(() => Config({ evidence: { maxToolCalls: -1 } }), /maxToolCalls/u, '负数装载即拒');
  assert.throws(() => Config({ evidence: { maxScannedBytes: 1.5 } }), /maxScannedBytes/u, '非整数装载即拒');
  assert.throws(() => Config({ evidence: { maxDirectories: 'many' } }), /maxDirectories/u, '字符串装载即拒');
  // 显式值（含 0）经 schema 原样材料化：0 是合法上限语义，不是缺省。
  const explicit = normalizeConfig(Config({ evidence: { maxToolCalls: 0, maxScannedEvents: 7 } }));
  assert.equal(explicit.evidence.maxToolCalls, 0, '显式 0 原样生效');
  assert.equal(explicit.evidence.maxScannedEvents, 7, '显式正数原样生效');
});

test('§6.1 evidence.* 预算 14 键 volatile 读取复查：非负安全整数同集（design §6.1 复查集扩入 14 键）', () => {
  for (const key of EVIDENCE_BUDGET_KEYS) {
    for (const bad of [-1, -1.5, 1.5, 'x']) {
      assert.throws(
        () => normalizeConfig({ evidence: { [key]: bad } }),
        new RegExp(`evidence\\.${key}`),
        `evidence.${key}=${String(bad)} 必须在读取路径可见拒绝`,
      );
    }
  }
  // 合法零值不误拒：0 按各键零值语义生效（如 0 不开放取证工具、0 不扫描）。
  const zeroed = normalizeConfig({ evidence: Object.fromEntries(EVIDENCE_BUDGET_KEYS.map((key) => [key, 0])) });
  assert.equal(zeroed.evidence.maxToolCalls, 0);
  assert.equal(zeroed.evidence.maxScannedBytes, 0);
});

// ── 正式写通道校验（design §6.1「配置与写通道」／§6.2 重复条件） ──

test('validateConfigWrite：重复父模型映射条件拒绝（ok:false＋冲突说明），非重复与缺席分节通过', () => {
  // 冲突：同一 (provider, model) 条件出现两次——冲突说明指明第几项与第几项，不按清单顺序选赢家。
  const conflict = validateConfigWrite({
    reviewer: {
      parentModelRules: [
        { parent: { provider: null, model: 'grand-1' }, choice: { model: 'p/m', effort: '' } },
        { parent: { provider: 'prov', model: 'grand-1' }, choice: { model: 'q/m', effort: '' } },
        { parent: { provider: null, model: 'grand-1' }, choice: { model: 'r/m', effort: '' } },
      ],
    },
  });
  assert.equal(conflict.ok, false, '重复条件必须拒绝');
  assert.match(conflict.reason, /重复匹配条件/u, '冲突说明可见');
  assert.match(conflict.reason, /第 1 项与第 3 项/u, '冲突说明指明重复项位置');
  // 合法：条件互不重复（provider null 与具名 provider 不同键）。
  assert.deepEqual(
    validateConfigWrite({
      reviewer: {
        parentModelRules: [
          { parent: { provider: null, model: 'grand-1' }, choice: { model: 'p/m', effort: '' } },
          { parent: { provider: 'prov', model: 'grand-1' }, choice: { model: 'q/m', effort: '' } },
        ],
      },
    }),
    { ok: true },
    '不重复的条件通过',
  );
  // 部分保存（分节缺席）不因缺席拒绝；空白 provider 与 null 同键仍判重。
  assert.deepEqual(validateConfigWrite({ concurrency: { max: 2 } }), { ok: true }, '缺席分节通过');
  const blankConflict = validateConfigWrite({
    reviewer: {
      parentModelRules: [
        { parent: { provider: '  ', model: 'g' }, choice: { model: 'p/m', effort: '' } },
        { parent: { provider: null, model: 'g' }, choice: { model: 'q/m', effort: '' } },
      ],
    },
  });
  assert.equal(blankConflict.ok, false, '空白 provider 与 null 同键判重');
});

test('validateConfigWrite：并发映射重复路由与预算键非法值拒绝（同口径），合法写入通过', () => {
  const dupRoutes = validateConfigWrite({
    concurrency: { models: [{ model: 'a/b', max: 1 }, { model: 'a/b', max: 2 }] },
  });
  assert.equal(dupRoutes.ok, false, '重复路由必须拒绝');
  assert.match(dupRoutes.reason, /重复路由/u);
  assert.match(dupRoutes.reason, /第 1 项与第 2 项/u);
  // 预算 14 键与 maxToolSteps：在场非法值拒绝（volatile 写路径不经过 schema 校验）——
  // 逐键单写断言（一次写入多键非法时按清单序报首个）。
  const badCalls = validateConfigWrite({ evidence: { maxToolCalls: -3 } });
  assert.equal(badCalls.ok, false);
  assert.match(badCalls.reason, /evidence\.maxToolCalls 必须是非负安全整数/u);
  const badSteps = validateConfigWrite({ reviewer: { maxToolSteps: 2.5 } });
  assert.equal(badSteps.ok, false);
  assert.match(badSteps.reason, /reviewer\.maxToolSteps 必须是非负安全整数/u);
  // 合法写入（含显式 0 与候选值）整体通过；非对象／空值按无可校验通过。
  assert.deepEqual(
    validateConfigWrite({
      reviewer: { maxToolSteps: 24 },
      evidence: { maxToolCalls: 0, maxScannedEvents: BUDGET_CANDIDATES.limits.maxScannedEvents },
      concurrency: { models: [{ model: 'a/b', max: 3 }] },
    }),
    { ok: true },
  );
  assert.deepEqual(validateConfigWrite(undefined), { ok: true });
  assert.deepEqual(validateConfigWrite('not-an-object'), { ok: true });
});

test('validateConfigWrite：额外目录行只拦绝对形态与判重，空目录退化行不拦（三层分工）', () => {
  // 相对工作区 → 拒绝并指明行位。
  const badWorkspace = validateConfigWrite({
    evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'relative/ws', directories: ['D:/x'] }] } },
  });
  assert.equal(badWorkspace.ok, false, '相对工作区必须拒绝');
  assert.match(badWorkspace.reason, /第 1 项 workspace 必须是绝对路径/u);
  // 相对目录 → 拒绝并指明行位与条位。
  const badDir = validateConfigWrite({
    evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'D:/ws', directories: ['relative/dir'] }] } },
  });
  assert.equal(badDir.ok, false, '相对目录必须拒绝');
  assert.match(badDir.reason, /第 1 项 directories 第 1 条必须是绝对路径/u);
  // 同一工作区不同 Windows 拼写（大小写、分隔符、尾分隔符）→ 规范身份键判重。
  const dupSpelling = validateConfigWrite({
    evidence: {
      local: {
        extraDirectoriesByWorkspace: [
          { workspace: 'C:/Project', directories: ['D:/a'] },
          { workspace: 'c:\\project\\', directories: ['D:/b'] },
        ],
      },
    },
  });
  assert.equal(dupSpelling.ok, false, '异拼写同一工作区必须拒绝');
  assert.match(dupSpelling.reason, /重复工作区/u);
  assert.match(dupSpelling.reason, /第 1 项与第 2 项/u);
  assert.match(dupSpelling.reason, /不同拼写视为同一工作区/u);
  // 合法写入整体通过：含分号的目录字符串是一整个目录（逐项形态判定，不拆分）。
  assert.deepEqual(
    validateConfigWrite({
      evidence: {
        local: {
          extraDirectoriesByWorkspace: [
            { workspace: 'C:/Projects/example', directories: ['D:/Shared;Archive', '/srv/evidence'] },
          ],
        },
      },
    }),
    { ok: true },
    '合法行（含分号目录字符串）通过',
  );
  // 空白目录条目与空目录清单不拦：退化行不构成授权，由读取归一层按行拒绝，钩子
  // 不为无害退化行阻断同文件其他字段的手工写入（design §7.2 三层分工）。
  assert.deepEqual(
    validateConfigWrite({
      evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'D:/degenerate', directories: [] }, { workspace: 'D:/ws', directories: ['  '] }] } },
    }),
    { ok: true },
    '空目录退化行不阻断写入',
  );
  // 未填工作区的行不参与判重与绝对判定（设置页「保存时不保留」同口径）。
  assert.deepEqual(
    validateConfigWrite({
      evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: '  ', directories: [] }] } },
    }),
    { ok: true },
    '空白工作区行不拦',
  );
  // 分节缺席照旧通过（部分保存）。
  assert.deepEqual(validateConfigWrite({ evidence: { history: { enabled: true } } }), { ok: true }, '缺席分节通过');
});

// ── §3.8.1 解释器核对提示开关（2026-11-15 批准、缺省开启） ──

test('§3.8.1 reviewer.interpreterHints：缺省 true、volatile、布尔读取复查（design §3.8.1/§6.1）', () => {
  const merged = normalizeConfig(Config({}));
  assert.equal(merged.reviewer.interpreterHints, true, '缺省开启（批准值）');
  assert.equal(isVolatile(Config({}).reviewer.interpreterHints), true, '设置页保存走 volatile 通道');
  // 显式覆盖原样生效：关闭只关两段可选提醒（3.8.1），不触及其他键。
  assert.equal(normalizeConfig({ reviewer: { interpreterHints: false } }).reviewer.interpreterHints, false);
  assert.equal(normalizeConfig({ reviewer: { interpreterHints: true } }).reviewer.interpreterHints, true);
  // 装载即拒非布尔（schema 层）；读取路径布尔复查（volatile 原地更新不过 schema，最后一层防线）。
  assert.throws(() => Config({ reviewer: { interpreterHints: 'yes' } }), /interpreterHints/u, '非布尔装载即拒');
  assert.throws(() => normalizeConfig({ reviewer: { interpreterHints: 1 } }), /interpreterHints/u, '读取路径复查非布尔（不静默钳制）');
  assert.throws(() => normalizeConfig({ reviewer: { interpreterHints: null } }), /interpreterHints/u, 'null 同拒');
});
