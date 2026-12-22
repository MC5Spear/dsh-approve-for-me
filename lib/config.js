/**
 * dsh-approve-for-me — 宿主行 Config 与配置校验（design §9.1—9.4）。
 *
 * 本模块只声明 schema、默认值与校验，不读也不写宿主状态。字段分组、默认、范围与零值
 * 逐项对应 design §9.2；退役字段按 §9.3 只保留**只读兼容**：旧配置文件能装载，旧值原样留在
 * 用户层、运行时不读取，生效配置不含它们，写通道也拒绝修改。新线没有迁移检测（§9.5）。
 *
 * volatile 字段由宿主在设置保存后原地更新引用（不重启插件），读取时每次现算
 * {@link normalizeConfig}：合并默认 → 解包引用 → 剔除退役字段 → 逐项校验。
 * 校验失败按装载失败处理并报错可见，不静默取默认或换成短计时器（INV-11）。
 *
 * 写入口校验用 {@link checkConfigWrite}：宿主在设置页保存（`configEditor.edit` 落盘前）与部署配置文件
 * 热更新（loader 的 volatile 提交、`fiber.update`）时都先经本插件 fiber 的 `internal/config` waterfall
 * 解析一次，入口模块在此处调用它并抛出 {@link configWriteErrorOf} 的错误即拒绝写入。
 *
 * 兼容导出：`normalizeRuleProvider`、`parentModelRuleKey` 仍被 `core/review-model.js` 与本模块的
 * 配置归一化（`validateEffectiveConfig`）使用；`parseConcurrencyModelRef` 在 `lib/scheduler.js` 删除后
 * 没有内部调用方，只保留 `index.js` 的公开导出。签名不变。
 * @module dsh-approve-for-me/config
 */
import z from '@deepseek-ai/schemastery';
import { DEFAULT_REDACT_PATTERNS } from './policy.js';
import { LIMITS, MS_MAX, REDACT_PATTERN_FLAGS, SANDBOX_MODES, ESCALATION_TARGETS } from './core/constants.js';

/** 审查时限的 schema 默认值（毫秒，requirements §4.2 已批准）。 */
export const REVIEWER_TIMEOUT_DEFAULT_MS = 180000;

/** 毫秒字段的 schema 节点：0–2147483647 的整数，超限拒绝、不钳制。 */
const msField = (fallback) => z.natural().max(MS_MAX).default(fallback);

/** 非负整数的 schema 节点。 */
const natField = (fallback) => z.natural().default(fallback);

/**
 * 上限类字段（design-030-r2 §3.5「留空＝不限」）：类型不在 schema 层约束，由 `validateEffectiveConfig` 显式校验——
 * 显式空串 `""` 表示不限，正整数 `>= 1` 生效；`0`、负数、小数、其他类型都报字段错误，不静默回落到默认值。
 * 显式 `null` 由 `checkExplicitNulls` 在装载前拒绝。
 * @param {number|string} fallback - 缺省值（`4`、`""`）。
 */
const limitField = (fallback) => z.any().default(fallback).volatile();

/** 闭集枚举的 schema 节点。 */
const enumField = (values, fallback) => z.union(values.map((value) => z.const(value))).default(fallback);

/** 审查模型选择：字符串 `provider/model` 或 `{ model, effort }` 对象；空串＝跟随执行模型。 */
export const ModelChoiceSchema = z.union([
  z.string(),
  z.object({ model: z.string().default(''), effort: z.string().default('') }),
]);

/**
 * 父模型映射规则（design §6.2）：`match.provider=null` 表示任意 provider；`target` 按首个
 * 斜杠分隔为 provider 与 model，model 内允许后续斜杠；`effort` 可选。
 */
export const ParentModelRuleSchema = z.object({
  match: z
    .object({
      provider: z.union([z.string(), z.const(null)]).default(null),
      model: z.string().default(''),
    })
    .default({}),
  target: z
    .object({
      provider: z.string().default(''),
      model: z.string().default(''),
    })
    .default({}),
  effort: z.string().default(''),
});

/**
 * 并发路由行（design-030-r2 §3.1）：完整路由分列为 provider 与 model；`max` 必填正整数 `>= 1`（校验在
 * `validateEffectiveConfig`），空串、`0` 与缺键都是字段错误——旧配置里 `max: 0` 的行升级后以可见 `configError` 报出，不回落默认。
 */
export const ConcurrencyModelSchema = z.object({
  provider: z.string().default(''),
  model: z.string().default(''),
  max: z.any(),
});

/**
 * 退役字段登记（design §9.3）：键为配置路径，值为旧默认与新行为说明。说明只供诊断：经
 * {@link retiredFieldsOf} 带出，`note` 不进入设置页、提示或任何用户可见文案（新线没有迁移说明）。
 * 这些字段只在 schema 中占位（`z.any()`，非 volatile，不出现在设置表单），让旧配置文件能装载。
 */
export const RETIRED_FIELDS = Object.freeze({
  'reviewProtection.enabled': { oldDefault: true, note: '不再改写、脱敏或扣留送审材料；资料发送没有接受步骤（design §9.3、§9.5）' },
  'reviewProtection.operation': { oldDefault: true, note: '同上' },
  'reviewProtection.history': { oldDefault: true, note: '同上' },
  'reviewProtection.local': { oldDefault: true, note: '同上' },
  'reviewProtection.askOnFailure': { oldDefault: true, note: '不再逐次确认原文' },
  'reviewProtection.patterns': { oldDefault: undefined, note: '不再改写、脱敏或扣留送审材料' },
  'authorization.allowCrossTurn': { oldDefault: false, note: '持续委托按实际含义跨轮有效，不设默认关闭开关' },
  'evidence.history.enabled': { oldDefault: true, note: '历史查询工具始终可用，受第 3 章与总时限约束' },
  'evidence.local.extraDirectoriesByWorkspace': { oldDefault: [], note: '文件读取遵守宿主实际权限，不再维护额外目录清单' },
  'evidence.maxToolCalls': { oldDefault: '旧预算值', note: '调查受总时限、模型窗口和宿主约束' },
  'evidence.maxModelCalls': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxCapturedEvents': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxScannedEvents': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxCapturedBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxScannedBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxDirectories': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxFileCandidates': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxModelOutputBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxCumulativeModelOutputBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxResultBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxReturnedBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxModelInputBytes': { oldDefault: '旧预算值', note: '同上' },
  'evidence.maxCumulativeModelInputBytes': { oldDefault: '旧预算值', note: '同上' },
  'context.maxTranscriptBytes': { oldDefault: '旧采集值', note: '上下文按第 3 章组织；记录字段使用固定裁剪常量' },
  'context.maxEntryBytes': { oldDefault: '旧采集值', note: '同上' },
  'context.maxActionBytes': { oldDefault: '旧采集值', note: '同上' },
  'context.maxEntries': { oldDefault: '旧采集值', note: '同上' },
  'context.includeToolResults': { oldDefault: '旧采集值', note: '同上' },
  'context.trustedMaxEntries': { oldDefault: '旧采集值', note: '同上' },
  'context.trustedMaxBytes': { oldDefault: '旧采集值', note: '同上' },
  'context.backfillMaxCalls': { oldDefault: '旧采集值', note: '同上' },
  'context.backfillMaxScanEvents': { oldDefault: '旧采集值', note: '同上' },
  'context.backfillMaxEntries': { oldDefault: '旧采集值', note: '同上' },
  'reviewer.maxToolSteps': { oldDefault: 6, note: '不设独立工具轮数上限；工具轮受总时限和模型额度约束' },
  'reviewer.toolTimeoutMs': { oldDefault: 5000, note: '不设统一单工具时限；工具受本次剩余总时限约束' },
  'breaker.consecutiveDenials': { oldDefault: 3, note: '不按累计拒绝或错误冷却；失败不停止后续请求' },
  'breaker.windowSize': { oldDefault: 50, note: '同上' },
  'breaker.windowDenials': { oldDefault: 10, note: '同上' },
  'breaker.cooldownMs': { oldDefault: 600000, note: '同上' },
  'ui.trace.fileMaxLines': { oldDefault: 800, note: '磁盘保留改由会话数与总字节控制' },
  tools: { oldDefault: [], note: '接管不再按工具名筛选；非空旧值不生效，也没有确认入口，变化只在安装说明里列出' },
  denyPatterns: { oldDefault: [], note: '不再提供用户文本拒绝规则；非空旧值不生效，也没有确认入口，变化只在安装说明里列出' },
  /**
   * 0.3.0 线退役（design §6.2、§12.2、§12.4）：只作只读占位让旧配置文件能装载，不读取、不校验内容、不迁移。
   * `reviewer.byParentModel` 不再参与路由（五种来源里没有它）；`migration.*` 的迁移状态机已删除，旧值原样忽略。
   */
  'reviewer.byParentModel': { oldDefault: {}, note: '不再读取；执行模型匹配只用 reviewer.parentModelRules' },
  'migration.dataSendingAccepted': { oldDefault: '', note: '迁移状态机已退役；旧值忽略' },
  'migration.acceptedChoices': { oldDefault: [], note: '迁移状态机已退役；旧值忽略' },
  /** 0.3.0 线退役（requirements §5.3.1、design §9.4）：旧值保留、不读取、不校验内容、不重写。 */
  'reviewer.maxTokens': { oldDefault: 0, note: '不再传审批专用回复上限；回复长度沿用 DSH 与模型服务设置' },
  'reviewer.temperature': { oldDefault: undefined, note: '不再传温度；温度沿用 DSH 与模型服务设置' },
  'reviewer.interpreterHints': { oldDefault: true, note: '不再按开关移除解释器核对提醒；提醒始终保留' },
  'ui.injectMaxBytes': { oldDefault: 2048, note: '通知不再按字节上限截断；内容取舍按需求 §4.3' },
  'ui.trace.maxRecords': { oldDefault: 200, note: '记录列表不再按旧条数窗口限制回读；按需分页属记录页后续工作' },
  'ui.trace.maxBytes': { oldDefault: 8192, note: '记录详情不再按单字段字节上限裁剪；长内容分段属记录页后续工作' },
  /**
   * 0.3.0 r2 退役（requirements §5.3.1、design-030-r2 §3.1）：只作只读占位让旧配置文件能装载，不读取、不显示、不迁移。
   * `language.agent` 只在读取时作为 `language.prompt` 的回退值（见 `materialize`）；`concurrency.perSession` 不迁移到 `perTask`。
   */
  unknownSubject: { oldDefault: 'reject', note: '无法辨认的动作固定直接拒绝，不再有 review 选项' },
  'trigger.auditEverySkip': { oldDefault: false, note: '跳过审计不再有逐次开关' },
  'reviewer.reusePastAnalyses': { oldDefault: false, note: '跨审批参考往次分析已从 0.3.0 主线移出（需求 §11）' },
  'human.timeoutFrom': { oldDefault: 'request', note: '人工等待时限固定从转交人工起算' },
  'concurrency.queueMax': { oldDefault: 8, note: '队列长度不再设上限' },
  'concurrency.queueTimeoutMs': { oldDefault: 30000, note: '排队等待上限固定为内部 180 秒' },
  'concurrency.queueCountsTowardReview': { oldDefault: false, note: '排队固定不占用审查时限' },
  'concurrency.perSession': { oldDefault: 1, note: '改名为 concurrency.perTask（任务树口径）；旧值不迁移，按默认 1 生效' },
  'ui.humanCardDuringReview': { oldDefault: true, note: '审查中卡片始终存在，样式由 ui.cardStyleDuringReview 决定' },
  'ui.trace.legacyRow': { oldDefault: false, note: '记录页不再有近似轨迹行' },
  'language.agent': { oldDefault: 'en', note: '改名为 language.prompt；旧值只在读取时作为回退，不再写入或显示' },
});

/** 退役路径集合（查询用）。 */
const RETIRED_PATHS = new Set(Object.keys(RETIRED_FIELDS));

/**
 * 退役路径的树形索引：叶为 `true`。最深两层分节是 `ui.trace`，路径形如 `ui.trace.fileMaxLines`。
 */
const retiredTree = {};
for (const path of RETIRED_PATHS) {
  const parts = path.split('.');
  let node = retiredTree;
  for (const part of parts.slice(0, -1)) node = node[part] ??= {};
  node[parts.at(-1)] = true;
}

/**
 * 判断配置路径是否已退役。
 * @param {string} path - 形如 `reviewProtection.enabled` 的点路径。
 * @returns {boolean}
 */
export function isRetiredPath(path) {
  return RETIRED_PATHS.has(path);
}

/** 按路径逐段读取节点；任一段不是对象即返回 `undefined`。 */
const atPath = (plain, parts) => {
  let node = plain;
  for (const part of parts) {
    if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, part)) return undefined;
    node = node[part];
  }
  return node;
};

/** 把一组退役键声明为只读占位节点（`z.any()`：不校验、无默认、不出现在设置表单）。 */
const retiredNodes = (section, sub) => Object.fromEntries(
  Object.keys(sub === undefined ? retiredTree[section] ?? {} : retiredTree[section]?.[sub] ?? {}).map((key) => [key, z.any()]),
);

export const Config = z.object({
  /** 总开关；关闭时不注册应答者（非 volatile：下一次加载生效）。 */
  enabled: z.boolean().default(true),
  /** `rules` = 专项规则 + 独立模型审查；`off` = 不接管。 */
  mode: enumField(['rules', 'off'], 'rules').volatile(),
  /**
   * 退役字段只读占位（design §9.3）：旧配置可装载，运行时不读取其值。只有
   * {@link retiredFieldsOf} 登记它在场（供诊断列出），不据其值做任何判定；新线没有迁移检测与升级确认项。
   */
  tools: z.any(),
  /** 退役字段只读占位；见 `tools`。 */
  denyPatterns: z.any(),
  /** 可送审及允许的最高升权目标；不是自动允许。 */
  allowEscalationTo: enumField([...ESCALATION_TARGETS], 'danger-full-access').volatile(),
  /** 退役字段只读占位（`unknownSubject`）：无法辨认的动作固定直接拒绝。 */
  unknownSubject: z.any(),
  /** 自动审查未取得允许时：`reject` 直接拒绝；`ask` 主会话与分叉可转人工。 */
  fallback: enumField(['reject', 'ask'], 'reject').volatile(),
  /** H1–H3 专项规则的开关项（design-030-r2 §8）：目前只有 H2 严格度。 */
  rules: z
    .object({
      /** H2 严格度：`strict`（默认）递归或强制删除含非字面目标即拦；`recurse-and-autovar`（实验）只拦递归非字面与只读自动变量。 */
      h2Mode: enumField(['strict', 'recurse-and-autovar'], 'strict').volatile(),
    })
    .default({}),
  trigger: z
    .object({
      presets: z.array(z.string()).default(['auto-approve']).volatile(),
      unknown: enumField(['skip', 'review'], 'skip').volatile(),
      subagents: enumField(['review', 'skip'], 'review').volatile(),
      ...retiredNodes('trigger'),
    })
    .default({}),
  reviewer: z
    .object({
      model: ModelChoiceSchema.default('').volatile(),
      parentModelRules: z.array(ParentModelRuleSchema).default([]).volatile(),
      /** 审查总时限；`0` 立即到点，不开始模型尝试。 */
      timeoutMs: msField(REVIEWER_TIMEOUT_DEFAULT_MS).volatile(),
      /**
       * 共享盘读取开关（需求 3.2.2）：只控制审查器是否主动读取共享盘，不改变执行助手的权限。
       * 新装与从没有此设置的版本升级都是关闭；只有严格 `true` 才按开启处理。
       */
      allowShareReads: z.boolean().default(false).volatile(),
      // `byParentModel`、`reusePastAnalyses`、`maxTokens`、`temperature`、`interpreterHints` 在 RETIRED_FIELDS 里：只读占位。
      ...retiredNodes('reviewer'),
    })
    .default({}),
  human: z
    .object({
      /** 人工等待时限；`0` 立即拒绝，不显示可答卡片。起算点固定为转交人工的时刻。 */
      timeoutMs: msField(300000).volatile(),
      ...retiredNodes('human'),
    })
    .default({}),
  concurrency: z
    .object({
      /** 全局执行位：缺省 4；显式 `""`＝不限；正整数生效；`0` 与其他类型报字段错误（design-030-r2 §3.5）。 */
      max: limitField(4),
      /** 同一任务树（根会话及其委派子代理）的执行位：缺省 1（串行）；`>= 2` 为实验值，由设置页实验开关控制可写性。 */
      perTask: natField(1).volatile(),
      /** 按 `provider/model` 精确匹配的模型级限速表；每行 `max` 必填正整数。 */
      models: z.array(ConcurrencyModelSchema).default([]).volatile(),
      // `queueMax`、`queueTimeoutMs`、`queueCountsTowardReview`、`perSession` 在 RETIRED_FIELDS 里：只读占位。
      ...retiredNodes('concurrency'),
    })
    .default({}),
  context: z
    .object({
      /** 出口（审计、通知、记录）敏感内容处理清单；只用于出口，不用于送审。保存前编译校验。 */
      redactPatterns: z.array(z.string()).default([...DEFAULT_REDACT_PATTERNS]),
      ...retiredNodes('context'),
    })
    .default({}),
  /** 以下分节的全部字段都已退役，只作只读占位。 */
  reviewProtection: z.object(retiredNodes('reviewProtection')).default({}),
  evidence: z.object(retiredNodes('evidence')).default({}),
  authorization: z.object(retiredNodes('authorization')).default({}),
  breaker: z.object(retiredNodes('breaker')).default({}),
  audit: z
    .object({
      enabled: z.boolean().default(true),
      includePrompt: z.boolean().default(false),
      includeRaw: z.boolean().default(false),
      /** 单行字节上限；`0` 不裁剪。 */
      maxLineBytes: natField(4096),
    })
    .default({}),
  ui: z
    .object({
      /** 审查中卡片样式：`compact` 简洁状态条（默认）/ `expanded` 直接展开人工按钮。审查中卡片始终存在。 */
      cardStyleDuringReview: enumField(['compact', 'expanded'], 'compact').volatile(),
      inject: enumField(['all', 'reject', 'off'], 'all').volatile(),
      // `injectMaxBytes`、`humanCardDuringReview` 在 RETIRED_FIELDS 里：只读占位，不参与通知裁剪。
      ...retiredNodes('ui'),
      trace: z
        .object({
          ownView: z.boolean().default(true).volatile(),
          capture: enumField(['off', 'summary', 'full'], 'summary').volatile(),
          turnSummary: z.boolean().default(true).volatile(),
          /** 自动清理已结束会话记录的会话数上限：缺省 `""`＝不自动删除；旧值 `0` 读取时归一为 `""`。 */
          diskKeepSessions: limitField(''),
          /** 磁盘总字节上限：缺省 `""`＝不自动删除；旧值 `0` 读取时归一为 `""`。 */
          diskMaxBytes: limitField(''),
          // `legacyRow`、`fileMaxLines`、`maxRecords`、`maxBytes` 在 RETIRED_FIELDS 里：只读占位。
          ...retiredNodes('ui', 'trace'),
        })
        .default({}),
    })
    .default({}),
  language: z
    .object({
      ui: enumField(['auto', 'zh', 'en'], 'auto').volatile(),
      /**
       * 系统审查提示词与工具说明的语言，默认英文；中文版完整维护。
       * schema 层不补默认：缺省时才能区分「显式写了 prompt」与「旧配置只有 language.agent」；
       * `materialize` 按 `prompt ?? 旧 agent ?? 'en'` 落默认。
       */
      prompt: z.union([z.const('zh'), z.const('en')]).volatile(),
      // `agent` 在 RETIRED_FIELDS 里：只读占位；读取时只作为 `prompt` 的回退值。
      ...retiredNodes('language'),
    })
    .default({}),
  /** 迁移状态机已退役（design §12.2）：`migration.*` 只作只读占位让旧配置文件能装载，不读取、不校验内容。 */
  migration: z.object(retiredNodes('migration')).default({}),
});

/** 需要逐组合并默认值的嵌套分节；`ui.trace` 是唯一的两层分节。 */
const NESTED_GROUPS = ['rules', 'trigger', 'reviewer', 'human', 'concurrency', 'context', 'audit', 'ui', 'language'];

/** 默认值快照；只算一次。 */
let defaults;

/**
 * 深拷贝普通对象与数组，避免各次读取共享默认数组；volatile 引用（原型可能就是 Object.prototype、带符号键）
 * 必须原样保留，否则解包判据丢失。
 */
const deepCopyPlain = (value) => {
  if (Array.isArray(value)) return value.map(deepCopyPlain);
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype || VOLATILE_WRITE in value) return value;
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, key)) out[key] = deepCopyPlain(value[key]);
  }
  return out;
};

const defaultConfig = () => deepCopyPlain(defaults ?? (defaults = Config({})));

/**
 * volatile 引用判定：schemastery 把 `.volatile()` 字段解析为稳定引用对象（cosmokit `Volatile`）。
 * 与 cosmokit 的 `isVolatile` 同判据，跨 ESM/CJS 副本可辨认。
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const isVolatile = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value;

/**
 * 深度解包 volatile 引用：引用 → `.get()` 快照；容器递归。宿主对「仅 volatile 值变化」原地更新
 * 引用，因此每次读取都重新解包。
 * @param {unknown} value
 * @returns {unknown} 解包后的纯数据。
 */
export function unwrapVolatiles(value) {
  if (isVolatile(value)) return unwrapVolatiles(value.get());
  if (Array.isArray(value)) return value.map(unwrapVolatiles);
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = unwrapVolatiles(item);
    return out;
  }
  return value;
}

/**
 * 归一规则条件的 provider：空值统一为 null（任意 provider），非空字符串去首尾空白。
 * @param {unknown} value
 * @returns {string | null | undefined} 非字符串非空值的非法类型返回 `undefined`。
 */
export function normalizeRuleProvider(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return undefined;
}

/**
 * 父模型映射规则的匹配条件键：provider 归一与 model 去首尾空白后组键，装载与保存判重共用。
 * @param {string | null} provider
 * @param {string} model
 * @returns {string}
 */
export function parentModelRuleKey(provider, model) {
  return JSON.stringify([normalizeRuleProvider(provider) ?? null, typeof model === 'string' ? model.trim() : model]);
}

/**
 * 解析并发映射行的完整路由：按首斜杠拆 `provider/model`，模型 id 内斜杠保留。
 * 新 schema 已把 provider 与 model 分列；原调用方 `lib/scheduler.js` 已删除，本函数只保留为
 * `index.js` 的公开导出，供旧形态输入使用。
 * @param {unknown} model
 * @returns {{provider: string, model: string} | undefined}
 */
export function parseConcurrencyModelRef(model) {
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

/**
 * 列出在场的退役字段（design §9.3「旧值存在但已退役」）。
 * @param {unknown} source - 原始用户配置或已材料化的配置（先解包 volatile 引用）。
 * @returns {Array<{path: string, value: unknown, oldDefault: unknown, note: string}>}
 */
export function retiredFieldsOf(source) {
  const plain = unwrapVolatiles(source ?? {});
  const out = [];
  for (const [path, meta] of Object.entries(RETIRED_FIELDS)) {
    const parts = path.split('.');
    const node = atPath(plain, parts);
    if (node === undefined) continue;
    // 区分「键缺席」与「键在场但值为 undefined」：前者不算存在。
    const parent = atPath(plain, parts.slice(0, -1));
    if (parent === null || typeof parent !== 'object' || !Object.prototype.hasOwnProperty.call(parent, parts.at(-1))) continue;
    out.push({ path, value: node, oldDefault: meta.oldDefault, note: meta.note });
  }
  return out;
}

/**
 * 按退役树递归剔除字段，返回副本（不改写输入）。叶为 `true` 的键删除，中间节点递归；
 * 剔除后为空且树中无存活键的分节整体删除（`reviewProtection`、`evidence` 等全退役分节不留在生效值里）。
 * @param {object} target - 已解包的配置。
 * @param {object} tree - 退役树。
 * @param {boolean} allowPrune - 是否允许删除清空后的分节（只在顶层与 `ui.trace` 调用处开启）。
 * @returns {object} 剔除后的配置。
 */
function stripRetired(target, tree = retiredTree, allowPrune = true) {
  const out = { ...target };
  for (const [key, node] of Object.entries(tree)) {
    if (out[key] === undefined || out[key] === null) continue;
    if (node === true) {
      delete out[key];
      continue;
    }
    if (typeof out[key] === 'object') out[key] = stripRetired(out[key], node, allowPrune);
    if (allowPrune && Object.keys(node).length > 0 && Object.keys(out[key] ?? {}).length === 0) delete out[key];
  }
  return out;
}

// ── 校验（design §9.4） ──────────────────────────────────────────────────

const isNatural = (value) => Number.isSafeInteger(value) && value >= 0;
const isMs = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MS_MAX;

/**
 * 按首个斜杠拆模型引用：provider 非空、model 非空；model 内允许后续斜杠。
 * @param {unknown} ref
 * @returns {{provider: string, model: string} | undefined}
 */
export function splitModelRef(ref) {
  if (typeof ref !== 'string') return undefined;
  const trimmed = ref.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

/**
 * 可识别的灾难性回溯形态（design §5.4「拒绝或明确提示」）：量词包裹量词，如 `(a+)+`、`(.*)*`、`(\w+\s?)+`。
 * 只做形态提示，不承诺穷尽检测；运行时由隔离 worker 的预算限制后果。
 * @param {string} source - 正则源串。
 * @returns {string | undefined} 提示文本；无可识别形态返回 `undefined`。
 */
export function backtrackingRiskOf(source) {
  if (typeof source !== 'string') return undefined;
  const stack = [];
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '\\') {
      index += 1;
      continue;
    }
    if (ch === '[') {
      const end = source.indexOf(']', index + 1);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (ch === '(') {
      stack.push({ start: index, quantified: false });
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const group = stack.pop();
      const next = source[index + 1];
      const groupQuantified = next === '+' || next === '*' || (next === '{' && /\{\d+,\}/u.test(source.slice(index + 1, source.indexOf('}', index + 1) + 1)));
      if (groupQuantified && group.quantified) return `量词嵌套量词「${source.slice(group.start, index + 2)}」，对长输入可能指数回溯`;
      if (stack.length > 0 && groupQuantified) stack[stack.length - 1].quantified = true;
      continue;
    }
    if ((ch === '+' || ch === '*') && stack.length > 0) stack[stack.length - 1].quantified = true;
    if (ch === '{' && stack.length > 0 && /^\{\d+,\}/u.test(source.slice(index, index + 6))) stack[stack.length - 1].quantified = true;
  }
  return undefined;
}

/**
 * 校验一条 `context.redactPatterns` 模式串（design §9.4）。纯字符串按普通正则、默认忽略大小写；
 * `/pattern/flags` 显式指定标志，允许 `i m s u g y`；显式形式未写标志时同样默认忽略大小写
 * （`/api/v1/` 这类首尾带斜杠的路径串不会因此丢失默认 `i`）。
 * @param {unknown} pattern
 * @returns {{ok: true, source: string, flags: string, warning?: string} | {ok: false, error: string}}
 */
export function checkPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return { ok: false, error: '必须是空模式之外的字符串' };
  if (pattern.length > LIMITS.redactPatternChars) return { ok: false, error: `超过单条 ${LIMITS.redactPatternChars} 字符上限` };
  let source = pattern;
  let flags = 'i';
  const literal = /^\/(.*)\/([a-z]*)$/u.exec(pattern);
  if (literal !== null && literal[1].length > 0) {
    source = literal[1];
    flags = literal[2].length > 0 ? literal[2] : 'i';
  }
  for (const flag of flags) {
    if (!REDACT_PATTERN_FLAGS.includes(flag)) return { ok: false, error: `含不支持的标志「${flag}」（允许 i m s u g y）` };
  }
  if (new Set(flags).size !== flags.length) return { ok: false, error: '标志重复' };
  try {
    new RegExp(source, flags);
  } catch (error) {
    return { ok: false, error: `不可编译：${String(error?.message ?? error)}` };
  }
  const warning = backtrackingRiskOf(source);
  return warning === undefined ? { ok: true, source, flags } : { ok: true, source, flags, warning };
}

/**
 * 校验一份文本规则清单：数组、容量、每条可编译、总字节上限。
 * @param {unknown} list
 * @param {{maxItems: number, maxBytes?: number}} limits
 * @returns {string[] } 错误列表；空表示合法。
 */
function patternListErrors(list, limits, label, issue) {
  if (!Array.isArray(list)) return [issue(label, `必须是字符串数组`)];
  const errors = [];
  if (list.length > limits.maxItems) errors.push(issue(label, `超出 ${limits.maxItems} 条容量`));
  let bytes = 0;
  list.forEach((pattern, index) => {
    if (typeof pattern === 'string') bytes += Buffer.byteLength(pattern, 'utf8');
    const verdict = checkPattern(pattern);
    if (!verdict.ok) errors.push(issue(`${label}[${index}]`, `${verdict.error}`, '脱敏表达式无效'));
  });
  if (limits.maxBytes !== undefined && bytes > limits.maxBytes) errors.push(issue(label, `总字节 ${bytes} 超过 ${limits.maxBytes}`));
  return errors;
}

function stringListErrors(list, label, { maxItems }, issue) {
  if (!Array.isArray(list)) return [issue(label, `必须是字符串数组`)];
  const errors = [];
  if (list.length > maxItems) errors.push(issue(label, `超出 ${maxItems} 条容量`));
  const seen = new Set();
  list.forEach((item, index) => {
    if (typeof item !== 'string' || item.trim().length === 0) errors.push(issue(`${label}[${index}]`, `必须是非空字符串`));
    else if (seen.has(item)) errors.push(issue(`${label}[${index}]`, `存在重复条目「${item}」`, '存在重复条目'));
    else seen.add(item);
  });
  return errors;
}

function modelChoiceErrors(value, label, issue) {
  if (value === undefined || value === '') return [];
  if (typeof value === 'string') {
    return splitModelRef(value) === undefined ? [issue(label, `必须是 provider/model 或空串`)] : [];
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.model !== 'string' || splitModelRef(value.model) === undefined) return [issue(`${label}.model`, `必须是 provider/model`)];
    if (value.effort !== undefined && typeof value.effort !== 'string') return [issue(`${label}.effort`, `必须是字符串`)];
    return [];
  }
  return [issue(label, `必须是字符串或 { model, effort }`)];
}

/**
 * 对一份已解包、已剔除退役字段的配置逐项校验（design §9.4）。
 * @param {object} cfg
 * @returns {string[]} 错误列表；空表示合法。
 */
export function validateEffectiveConfig(cfg, report = () => {}) {
  // 路径来自字段定义与实际行号，不从可能含用户输入的错误正文反推。
  const issue = (path, message, category = message) => {
    report({ path, category });
    return path + ' ' + message;
  };
  const errors = [];
  const bool = (path, value) => {
    if (typeof value !== 'boolean') errors.push(issue(path, `必须是布尔值`));
  };
  const nat = (path, value) => {
    if (!isNatural(value)) errors.push(issue(path, `必须是非负整数`));
  };
  const ms = (path, value) => {
    if (!isMs(value)) errors.push(issue(path, `必须是 0–${MS_MAX} 的整数毫秒值`));
  };
  const oneOf = (path, value, values) => {
    if (!values.includes(value)) errors.push(issue(path, `必须是 ${values.join(' | ')}`));
  };
  /** 上限类字段（design-030-r2 §3.5）：`""`＝不限，或整数 `>= 1`；`0`、负数、小数与其他类型都报错。 */
  const limitOrEmpty = (path, value) => {
    if (value === '') return;
    if (!Number.isSafeInteger(value) || value < 1) errors.push(issue(path, `须留空（不限）或填 >= 1 的整数`));
  };
  /** 必填正整数（`concurrency.models[].max`）：缺键、`""`、`0`、负数与其他类型都报错，不回落默认。 */
  const positiveInt = (path, value) => {
    if (!Number.isSafeInteger(value) || value < 1) errors.push(issue(path, `须填 >= 1 的整数`));
  };

  bool('enabled', cfg.enabled);
  oneOf('mode', cfg.mode, ['rules', 'off']);
  oneOf('allowEscalationTo', cfg.allowEscalationTo, [...ESCALATION_TARGETS]);
  oneOf('rules.h2Mode', cfg.rules?.h2Mode, ['strict', 'recurse-and-autovar']);
  // `unknownSubject` 已退役：无法辨认的动作固定直接拒绝（gate 不再读该键）。
  oneOf('fallback', cfg.fallback, ['reject', 'ask']);
  errors.push(...stringListErrors(cfg.trigger.presets, 'trigger.presets', { maxItems: LIMITS.triggerPresets }, issue));
  oneOf('trigger.unknown', cfg.trigger.unknown, ['skip', 'review']);
  oneOf('trigger.subagents', cfg.trigger.subagents, ['review', 'skip']);
  errors.push(...modelChoiceErrors(cfg.reviewer.model, 'reviewer.model', issue));
  if (!Array.isArray(cfg.reviewer.parentModelRules)) errors.push(issue('reviewer.parentModelRules', '必须是规则数组'));
  else {
    if (cfg.reviewer.parentModelRules.length > LIMITS.parentModelRules) errors.push(issue('reviewer.parentModelRules', `超出 ${LIMITS.parentModelRules} 行容量`));
    const seen = new Map();
    cfg.reviewer.parentModelRules.forEach((rule, index) => {
      const at = `reviewer.parentModelRules[${index}]`;
      if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
        errors.push(issue(at, `必须是对象`));
        return;
      }
      const provider = normalizeRuleProvider(rule.match?.provider);
      if (provider === undefined) errors.push(issue(`${at}.match.provider`, `必须是字符串或 null`));
      if (typeof rule.match?.model !== 'string' || rule.match.model.trim().length === 0) errors.push(issue(`${at}.match.model`, `必须是非空字符串`));
      if (typeof rule.target?.provider !== 'string' || rule.target.provider.trim().length === 0) errors.push(issue(`${at}.target.provider`, `必须是非空字符串`));
      if (typeof rule.target?.model !== 'string' || rule.target.model.trim().length === 0) errors.push(issue(`${at}.target.model`, `必须是非空字符串`));
      if (rule.effort !== undefined && rule.effort !== '' && typeof rule.effort !== 'string') errors.push(issue(`${at}.effort`, `必须是字符串`));
      if (provider === undefined || typeof rule.match?.model !== 'string') return;
      const key = parentModelRuleKey(provider, rule.match.model);
      if (seen.has(key)) errors.push(issue(at, `与第 ${seen.get(key) + 1} 行匹配条件重复（不按行序取第一条）`));
      else seen.set(key, index);
    });
  }
  // `reviewer.byParentModel`、`reviewer.reusePastAnalyses`、`reviewer.maxTokens`、`reviewer.temperature`、
  // `reviewer.interpreterHints` 与 `migration.*` 已退役（RETIRED_FIELDS）：只读占位，不校验内容。
  ms('reviewer.timeoutMs', cfg.reviewer.timeoutMs);
  bool('reviewer.allowShareReads', cfg.reviewer.allowShareReads);
  ms('human.timeoutMs', cfg.human.timeoutMs);
  // `human.timeoutFrom` 已退役：人工等待固定从转交起算。
  limitOrEmpty('concurrency.max', cfg.concurrency.max);
  // 同任务并发：默认 1（串行）；实验值 `>= 2` 由设置页实验开关控制可写性，这里只保证 `>= 1`。
  positiveInt('concurrency.perTask', cfg.concurrency.perTask);
  if (!Array.isArray(cfg.concurrency.models)) errors.push(issue('concurrency.models', '必须是映射行数组'));
  else {
    if (cfg.concurrency.models.length > LIMITS.concurrencyModels) errors.push(issue('concurrency.models', `超出 ${LIMITS.concurrencyModels} 行容量`));
    const seen = new Set();
    cfg.concurrency.models.forEach((row, index) => {
      const at = `concurrency.models[${index}]`;
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(issue(at, `必须是对象`));
        return;
      }
      if (typeof row.provider !== 'string' || row.provider.trim().length === 0) errors.push(issue(`${at}.provider`, `必须是非空字符串`));
      if (typeof row.model !== 'string' || row.model.trim().length === 0) errors.push(issue(`${at}.model`, `必须是非空字符串`));
      positiveInt(`${at}.max`, row.max);
      if (typeof row.provider === 'string' && typeof row.model === 'string') {
        const key = JSON.stringify([row.provider.trim(), row.model.trim()]);
        if (seen.has(key)) errors.push(issue(at, `与其他行是重复的完整路由`));
        else seen.add(key);
      }
    });
  }
  // `concurrency.queueMax`、`queueTimeoutMs`、`queueCountsTowardReview`、`perSession` 已退役。
  oneOf('ui.cardStyleDuringReview', cfg.ui.cardStyleDuringReview, ['compact', 'expanded']);
  // `ui.humanCardDuringReview` 已退役：审查中卡片始终存在。
  oneOf('ui.inject', cfg.ui.inject, ['all', 'reject', 'off']);
  const trace = cfg.ui.trace;
  bool('ui.trace.ownView', trace.ownView);
  oneOf('ui.trace.capture', trace.capture, ['off', 'summary', 'full']);
  bool('ui.trace.turnSummary', trace.turnSummary);
  // `ui.trace.legacyRow` 已退役。
  for (const key of ['diskKeepSessions', 'diskMaxBytes']) limitOrEmpty(`ui.trace.${key}`, trace[key]);
  bool('audit.enabled', cfg.audit.enabled);
  bool('audit.includePrompt', cfg.audit.includePrompt);
  bool('audit.includeRaw', cfg.audit.includeRaw);
  nat('audit.maxLineBytes', cfg.audit.maxLineBytes);
  errors.push(...patternListErrors(cfg.context.redactPatterns, { maxItems: LIMITS.redactPatterns, maxBytes: LIMITS.redactPatternsBytes }, 'context.redactPatterns', issue));
  oneOf('language.ui', cfg.language.ui, ['auto', 'zh', 'en']);
  oneOf('language.prompt', cfg.language.prompt, ['zh', 'en']);
  return errors;
}

/**
 * 把旧版合写的 `{model:"供应商/模型", max}` 并发行按首个 `/` 拆成 provider/model，
 * max（含 0）原样保留；拆不出两段的行保持原样，交给后续校验报 provider 必填。
 * 只有 provider 缺席（undefined）或为空串／空白串（宿主 schema 的默认值是空串）才视为合写行；
 * 显式给出的其他值（含 null、数字、对象）原样交回校验，不把坏值改写成合法路由。
 * 读取归一与写入口共用，避免“旧配置能装载、设置页一保存就被拒”。
 * @param {any} out - materialize 后的完整配置；就地替换 models 数组。
 */
function normalizeConcurrencyModels(out) {
  if (!Array.isArray(out?.concurrency?.models)) return;
  out.concurrency.models = out.concurrency.models.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return row;
    const providerAbsent = row.provider === undefined || (typeof row.provider === 'string' && row.provider.trim() === '');
    if (!providerAbsent || typeof row.model !== 'string') return row;
    const model = row.model.trim();
    const slash = model.indexOf('/');
    if (slash <= 0 || slash >= model.length - 1) return row;
    const left = model.slice(0, slash).trim();
    const right = model.slice(slash + 1).trim();
    if (left.length === 0 || right.length === 0) return row;
    return { ...row, provider: left, model: right };
  });
}

export class ConfigValidationError extends Error {
  constructor(errors, diagnostic) {
    super(`approve-for-me: 配置无效：${errors.join('；')}`);
    this.diagnostic = diagnostic;
  }
}

/** 宿主在 apply 前可能把显式 null 替换成默认值。只核实已定义的生效字段，不解析原始表达式。 */
export function checkExplicitNulls(raw) {
  const shape = materialize({});
  // 探针只比对键形状（含退役占位以外的全部生效键），校验以 `validateEffectiveConfig` 为准：样例用合法值。
  shape.concurrency.models = [{ provider: '', model: '', max: 1 }];
  shape.reviewer.parentModelRules = [{ match: { provider: null, model: '' }, target: { provider: '', model: '' }, effort: '' }];
  shape.reviewer.model = { model: '', effort: '' };
  const visit = (input, definition, path) => {
    if (input === null && definition !== null && path) {
      const category = '不能为 null';
      throw new ConfigValidationError([`${path} ${category}`], { path, category });
    }
    if (!input || typeof input !== 'object' || !definition || typeof definition !== 'object') return;
    if (Array.isArray(definition)) {
      if (Array.isArray(input)) input.forEach((item, i) => visit(item, definition[0], `${path}[${i}]`));
      return;
    }
    for (const key of Object.keys(definition)) {
      if (Object.hasOwn(input, key)) visit(input[key], definition[key], path ? `${path}.${key}` : key);
    }
  };
  visit(raw, shape, '');
}

/** 只比较本次装载的接管字段，不把部分合法的值作为生效配置。 */
export function readTakeoverFacts(config, raw = config) {
  const defaults = defaultConfig();
  const section = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const field = (key, fallback, nested = false) => {
    try {
      if (!section(raw) || !section(config)) return undefined;
      const input = nested ? (Object.hasOwn(raw, 'trigger') ? raw.trigger : {}) : raw;
      const source = nested ? (Object.hasOwn(config, 'trigger') ? config.trigger : {}) : config;
      // rc.1/rc.2 的 schema 会给显式 null 补默认。只有原始输入缺席才可据此证明资格。
      if (!section(input) || !section(source)) return undefined;
      if (Object.hasOwn(input, key) && (input[key] == null || !Object.hasOwn(source, key))) return undefined;
      return unwrapVolatiles(Object.hasOwn(source, key) ? source[key] : fallback);
    } catch { return undefined; }
  };
  const list = field('presets', defaults.trigger.presets, true);
  const valid = stringListErrors(list, 'trigger.presets', { maxItems: LIMITS.triggerPresets }, () => '').length === 0;
  return {
    enabled: field('enabled', defaults.enabled),
    mode: field('mode', defaults.mode),
    subagents: field('subagents', defaults.trigger.subagents, true),
    presets: valid ? list : undefined,
    savedAutoListed: Array.isArray(list) && list.includes('auto'),
  };
}

/**
 * 把任意配置补齐为完整生效值：合并默认 → 解包 volatile 引用 → 剔除退役字段 → 校验。
 * 输入允许部分分节；输出保证全部分节完整且不含退役字段。
 * @param {object | undefined} value - 组合配置入口值（volatile 字段为稳定引用）。
 * @returns {object} 生效配置。
 * @throws {Error} 任一生效值校验失败（装载失败，报错可见）。
 */
export function normalizeConfig(value) {
  const out = materialize(value);
  normalizeConcurrencyModels(out);
  let diagnostic;
  const errors = validateEffectiveConfig(out, (issue) => { diagnostic ??= issue; });
  if (errors.length > 0) throw new ConfigValidationError(errors, diagnostic);
  return out;
}

/**
 * 补齐为待校验的完整值：合并默认 → 解包 volatile 引用 → 剔除退役字段。读取归一与写入口校验共用同一份合并，
 * 保证「只校验在场键」与装载读取按同一口径对待缺席字段。输出是新对象，不改写输入。
 * @param {object | undefined} value - 组合配置入口值（允许部分分节）。
 * @returns {object} 完整、已解包、不含退役字段的配置。
 */
function materialize(value) {
  const base = defaultConfig();
  const merged = { ...base, ...(value ?? {}) };
  for (const group of NESTED_GROUPS) merged[group] = { ...base[group], ...(value?.[group] ?? {}) };
  // `ui.trace` 是两层分节：浅合并会丢掉未提及的键，单独再并一次。
  merged.ui.trace = { ...base.ui.trace, ...(value?.ui?.trace ?? {}) };
  const out = stripRetired(unwrapVolatiles(merged));
  // 旧 `language.agent` 只作 `language.prompt` 的回退（design-030-r2 §3.4）：显式 `prompt` 优先；旧值仅 `zh`/`en` 有效。
  const rawLanguage = unwrapVolatiles(value?.language ?? {});
  if (out.language.prompt === undefined) {
    out.language.prompt = rawLanguage.agent === 'zh' || rawLanguage.agent === 'en' ? rawLanguage.agent : 'en';
  }
  if (out.language.prompt === undefined) out.language.prompt = 'en';
  // 旧磁盘保留值 `0` 的语义与新缺省 `""` 相同（不自动删除）：读取时归一，不拒绝装载。
  for (const key of ['diskKeepSessions', 'diskMaxBytes']) if (out.ui.trace[key] === 0) out.ui.trace[key] = '';
  return out;
}

/** 写入口拒绝码：生效配置任一项非法（含 `context.redactPatterns` 的编译、标志、条数、单条字符与总字节上限）。 */
export const CONFIG_WRITE_INVALID = 'config-write-invalid';

/** 写入口拒绝码：写入值含退役字段（只在严格模式出现，design §9.3「写通道不接受修改」）。 */
export const CONFIG_WRITE_RETIRED_FIELD = 'config-write-retired-field';

/**
 * 写入口校验（design §9.3、§9.4、INV-11）：只校验写入值中**在场**的字段（保存可以是部分分节）——
 * 把入参覆盖到默认值上再整体验证，等价于「在场键按同一口径校验」且不因缺席拒绝；`context.redactPatterns`
 * 逐条编译、核对标志白名单与条数、单条字符、总字节上限，其余字段按
 * {@link validateEffectiveConfig} 逐项校验。可识别的回溯形态作为 `warnings` 提示，不阻止保存。
 *
 * 宿主的 `internal/config` 写入口收到的是整份用户层配置：旧字段按 §9.3 只读兼容留在用户文件里、
 * 由用户经宿主配置入口清理（§9.5 第 1 项），它们在场不算本次修改，所以该入口用 `allowRetired=true`，
 * 只校验生效值；宿主设置通道本身已拒绝非 volatile 路径，退役字段无法经设置页改写。
 * @param {unknown} value - 写入口回传的原始写入值（volatile 引用防御性解包）。
 * @param {{allowRetired?: boolean}} [options] - `allowRetired`：是否容忍退役字段在场（缺省不容忍）。
 * @returns {{ok: true, warnings?: string[]} | {ok: false, code: string, reason: string}}
 */
export function checkConfigWrite(value, { allowRetired = false } = {}) {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: true };
  const plain = unwrapVolatiles(value);
  if (allowRetired !== true) {
    const retired = retiredFieldsOf(plain).map((entry) => entry.path);
    if (retired.length > 0) return { ok: false, code: CONFIG_WRITE_RETIRED_FIELD, reason: `以下字段已退役，写通道不接受修改：${retired.join('、')}` };
  }
  // 只校验在场键：把入参覆盖到默认值上再整体验证，等价于「在场键按同一口径校验」且不因缺席拒绝。
  const effective = materialize(plain);
  normalizeConcurrencyModels(effective);
  const errors = validateEffectiveConfig(effective);
  if (errors.length > 0) return { ok: false, code: CONFIG_WRITE_INVALID, reason: `配置无效：${errors.join('；')}` };
  const warnings = [];
  const redactPatterns = plain.context !== null && typeof plain.context === 'object' ? plain.context.redactPatterns : undefined;
  if (Array.isArray(redactPatterns)) {
    redactPatterns.forEach((pattern, index) => {
      const verdict = checkPattern(unwrapVolatiles(pattern));
      if (verdict.ok === true && verdict.warning !== undefined) warnings.push(`context.redactPatterns[${index}] ${verdict.warning}`);
    });
  }
  return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
}

/**
 * 把写入口的拒绝判定转成错误：错误码同时作为 `code` 属性与 message 前缀——宿主 RPC 层只把 `message`
 * 透传给设置页（分类固定为 `settings/rejected`），页面前缀里的码可据此稳定识别。message 说明本次更新
 * 未应用、原配置继续生效，这是三个宿主写入口（设置页落盘前、loader volatile 提交、`fiber.update`）共同的结果。
 * @param {{code?: string, reason?: string}} verdict - {@link checkConfigWrite} 的拒绝判定。
 * @returns {Error & {code: string}}
 */
export function configWriteErrorOf(verdict) {
  const code = typeof verdict?.code === 'string' && verdict.code.length > 0 ? verdict.code : CONFIG_WRITE_INVALID;
  const reason = typeof verdict?.reason === 'string' && verdict.reason.length > 0 ? verdict.reason : '配置无效';
  const error = new Error(`[approve-for-me/${code}] ${reason}；本次更新未应用，原配置继续生效`);
  error.code = code;
  return error;
}

/**
 * 写通道校验的严格形式：退役字段在场即拒绝（design §9.3、§9.4、INV-11），其余与 {@link checkConfigWrite} 相同。
 * 供部署配置的整体核对与文档一致性检查使用；宿主 `internal/config` 写入口用 `checkConfigWrite(value, { allowRetired: true })`。
 * @param {unknown} value - 写通道回传的原始写入值。
 * @returns {{ok: true, warnings?: string[]} | {ok: false, code: string, reason: string}}
 */
export function validateConfigWrite(value) {
  return checkConfigWrite(value);
}

/**
 * 设置来源判定（design §9.2、§10.2）：只看配置层里该路径的键是否出现，不比较值。
 * `layers.ok` 为假（配置层读不到）时一律 `unknown`；写入层（`override`）有键为 `user-setting`，
 * 否则继承层（`inherited`）有键为 `host-config`，两层都没有为 `plugin-default`。
 * `inherited` 为 `undefined` 表示继承层不可得（只读到写入层），此时未覆盖字段按 `unknown`，不猜宿主或插件默认。
 * 路径按点号分段；`concurrency.models` 字段本身不据此判（两张表在 `getState.configSources` 按数组键单独给出），
 * 行路径 `concurrency.models[{provider}/{model}]` 按该层数组里是否有对应 `provider/model` 行判定。
 * 会话模型选择用 `session-setting`，不经过本函数。
 * @param {{ok: boolean, inherited?: object, override?: object}|null|undefined} layers - `readConfigLayers` 的结果。
 * @param {string} path - 配置路径，如 `reviewer.timeoutMs`，或 `concurrency.models[provider/model]`。
 * @returns {'user-setting'|'host-config'|'plugin-default'|'unknown'}
 */
export function sourceOfPath(layers, path) {
  if (layers === null || layers === undefined || layers.ok !== true) return 'unknown';
  if (typeof path !== 'string' || path.length === 0) return 'unknown';
  if (layers.override !== null && typeof layers.override === 'object' && sourcePathPresent(layers.override, path)) return 'user-setting';
  if (layers.inherited === undefined) return 'unknown';
  if (layers.inherited !== null && typeof layers.inherited === 'object' && sourcePathPresent(layers.inherited, path)) return 'host-config';
  return 'plugin-default';
}

/**
 * 两张数组表（`concurrency.models`、`reviewer.parentModelRules`）的来源判定（design §9.2、§10.2）：
 * 只看写入层与继承层有没有 `top.keyName` 这个键，不比较值；语义与 {@link sourceOfPath} 相同——
 * `layers.ok` 为假时 `unknown`；写入层有键为 `user-setting`；继承层不可得（`inherited === undefined`）时
 * 未覆盖字段按 `unknown`，不猜宿主或插件默认；继承层有键为 `host-config`；两层都没有为 `plugin-default`。
 * @param {{ok: boolean, inherited?: object, override?: object}|null|undefined} layers - `readConfigLayers` 的结果。
 * @param {string} top - 顶层配置键，如 `concurrency`、`reviewer`。
 * @param {string} keyName - 顶层对象里的数组键名，如 `models`、`parentModelRules`。
 * @returns {'user-setting'|'host-config'|'plugin-default'|'unknown'}
 */
export function sourceOfKeyedPath(layers, top, keyName) {
  if (layers === null || layers === undefined || layers.ok !== true) return 'unknown';
  if (layerHasKey(layers.override, top, keyName)) return 'user-setting';
  if (layers.inherited === undefined) return 'unknown';
  if (layerHasKey(layers.inherited, top, keyName)) return 'host-config';
  return 'plugin-default';
}

/** 某一层配置里 `top.keyName` 这个键是否出现（只看键，不比较值）。 */
function layerHasKey(layer, top, keyName) {
  return layer !== null && typeof layer === 'object'
    && Object.prototype.hasOwnProperty.call(layer, top)
    && layer[top] !== null && typeof layer[top] === 'object'
    && Object.prototype.hasOwnProperty.call(layer[top], keyName);
}

/** 在某一层配置里看该路径是否出现（只看键，不比较值）；`concurrency.models` 行按 `provider/model` 行判定。 */
function sourcePathPresent(layer, path) {
  if (path === 'concurrency.models') return false;
  const rowMatch = /^(.*)\[(.+)\/(.+)\]$/u.exec(path);
  if (rowMatch !== null && rowMatch[1] === 'concurrency.models') {
    const rows = pathValueAt(layer, 'concurrency.models');
    if (!Array.isArray(rows)) return false;
    return rows.some((row) => row !== null && typeof row === 'object' && row.provider === rowMatch[2] && row.model === rowMatch[3]);
  }
  const value = pathValueAt(layer, path);
  return value !== undefined;
}

/** 按点号路径取层配置里的原样值（不做默认值补齐）。 */
function pathValueAt(layer, path) {
  let current = layer;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

/** 沙箱模式闭集的导出别名（守卫与识别共用）。 */
export { SANDBOX_MODES };
