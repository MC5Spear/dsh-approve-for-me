/**
 * dsh-approve-for-me — 宿主行 Config（行 id `approve-for-me`，即设置命名空间）。
 *
 * 字段与默认值即 design §6.1；本模块只声明 schema，不读也不写宿主状态。
 * 卡片可编辑字段与 `mode` 标注 `.volatile()`：设置页读写只落在 volatile 路径，
 * `concurrency` 六项与 `context` 的采集键（体积三键、includeToolResults 与可信上下文／补取
 * 五键，design §12.4／§3.2.2）及 `evidence` 预算键（§3.6）同属 volatile；`enabled`/
 * `breaker`/`audit`、`context.redactPatterns` 与 `trace` 体积上限（maxRecords/maxBytes）
 * 走普通配置变更（重挂载生效）。
 * 默认值的设计意图写在每个字段的注释里：默认配置应当「正常部署下不拦截日常操作」；危险动作不由默认值放行——强制拦截层（H1–H3）直接拒绝，其余交模型审查按依据与预算判定（§3.5.1）。
 * @module dsh-approve-for-me/config
 */
import z from '@deepseek-ai/schemastery';
import { DEFAULT_REDACT_PATTERNS } from './policy.js';
import { BUDGET_ITEMS, BUDGET_CANDIDATES, APPROVED_REVIEWER_DEFAULTS } from './budget.mjs';
import { extraWorkspaceKey, isAbsoluteLike } from './config-migration.mjs';

/** 缺省接管工具名单；空数组 = 对所有工具的审批生效（与 codex 一致）。 */
export const DEFAULT_TOOLS = Object.freeze([]);

/**
 * `evidence.*` 预算 14 键全集（design §3.6）：键集派生自 `lib/budget.mjs` 的
 * `BUDGET_ITEMS` 配置路径（`evidence.*` 子集），与 schema 声明、`NAT_BOUND_FIELDS`
 * 读取复查集同集——单源派生，不另写第二份键名。
 */
export const EVIDENCE_BUDGET_KEYS = Object.freeze(
  Object.values(BUDGET_ITEMS)
    .flatMap((spec) => (spec.limit.startsWith('evidence.') ? [spec.limit.slice('evidence.'.length)] : [])),
);

/**
 * evidence.* 预算键的 schema 节点（design §3.6）：非负安全整数（natural）、volatile，
 * 缺省值与 `BUDGET_CANDIDATES.limits` 取同一常量源（不写第二份数值；随 §10.6 冻结同步、
 * 不写入用户 YAML）。装载经宿主 `resolveConfig` 拒绝负数、非整数与字符串等非法值（整包
 * 拒绝加载、报错可见，不静默改成默认值，design §6.1）；volatile 写路径原地更新引用、
 * 不过 schema 校验，读取路径由 `NAT_BOUND_FIELDS` 复查把守。
 */
const evidenceBudgetNodes = () => Object.fromEntries(
  EVIDENCE_BUDGET_KEYS.map((key) => [key, z.natural().default(BUDGET_CANDIDATES.limits[key]).volatile()]),
);

/**
 * 审查时限的 schema 默认值（毫秒）。数值单源在 `APPROVED_REVIEWER_DEFAULTS.timeoutMs`
 * （budget.mjs 已批准生效缺省）：本导出只是 gate 装配期计时器与 index 启动审计行共用的引用名，
 * 不写第二份数值——schema 默认、gate 缺省引用与审计显示同源，避免与 budget 侧漂移。
 */
export const REVIEWER_TIMEOUT_DEFAULT_MS = APPROVED_REVIEWER_DEFAULTS.timeoutMs;

/** 审查模型选择：字符串 `provider/model`（旧写法）或 `{ model, effort }` 对象。 */
export const ModelChoiceSchema = z.union([
  z.string(),
  z.object({ model: z.string().default(''), effort: z.string().default('') }),
]);

/**
 * 父模型映射规则（design §6.2）：匹配条件与目标引用分属不同字段，不共用同一种字符串。
 * 条件的 `provider` 空值（null）＝任意 provider，非空字符串＝指定 provider；`model` 始终是
 * 完整纯模型 id，从不按斜杠切分。选择的 `model` 是目标模型引用（按首斜杠解析），
 * `effort` 空串＝自动选择。跨数组项的重复条件校验由合并层承载（见 `validateParentModelRules`）。
 */
export const ParentModelRuleSchema = z.object({
  parent: z
    .object({
      provider: z.union([z.string(), z.const(null)]).default(null),
      model: z.string().default(''),
    })
    .default({}),
  choice: z
    .object({
      model: z.string().default(''),
      effort: z.string().default(''),
    })
    .default({}),
});

/**
 * 归一规则条件的 provider：空值（null／undefined／空白串）统一为 null（任意 provider），
 * 非空字符串去首尾空白后返回。
 * @param {unknown} value - 条件里的 provider 字段。
 * @returns {string | null | undefined} 归一结果；非字符串非空值的非法类型返回 `undefined`。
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
 * 父模型映射规则的匹配条件键：provider 归一（空值为 null、非空去首尾空白）与 model 去首尾空白后组键（design §6.2）。
 * 装载校验、读取校验与运行时检测按本键判重；设置页行级防线在 client 侧另行实现，比较口径与本键一致。
 * @param {string | null} provider - 条件 provider（空值在此归一为 null；非法类型按调用方的前置校验拒绝）。
 * @param {string} model - 条件完整纯模型 id。
 * @returns {string} 条件键。
 */
export function parentModelRuleKey(provider, model) {
  return JSON.stringify([normalizeRuleProvider(provider) ?? null, typeof model === 'string' ? model.trim() : model]);
}

export const Config = z.object({
  /** 总开关；关闭时不注册应答者，行为与未安装一致。 */
  enabled: z.boolean().default(true),
  /** `rules` = 规则强制检查 + LLM 审查；`off` = 不接管（volatile：请求期生效）。 */
  mode: z.union([z.const('rules'), z.const('off')]).default('rules').volatile(),
  /** 接管工具名单；空数组 = 对所有工具生效。不在名单内的审批原样交给下一个应答者。 */
  tools: z.array(z.string()).default([...DEFAULT_TOOLS]).volatile(),
  /** 允许自动放行的最宽升权目标；默认不因模式上限拦截（宽度排序见 design §2.1，默认值见 requirements §5.3）。 */
  allowEscalationTo: z
    .union([z.const('workspace-write'), z.const('danger-full-access')])
    .default('danger-full-access')
    .volatile(),
  /** 可配置的文本拒绝规则清单；命中即拒绝，LLM 与人工都不能推翻。留空只关闭本项
   *  文本匹配——内置确定性拦截（H1/H2/H3）与其他检查不因留空停用（requirements §3.4）；
   *  可选参考清单全文见 `lib/policy.js` 的 `DEFAULT_DENY_PATTERNS`；设置与处置见 `docs/user-reference.md`。 */
  denyPatterns: z.array(z.string()).default([]).volatile(),
  /** `callId` 回查不到命令时：`reject` 直接拒绝，`review` 带降级标记继续审查。 */
  unknownSubject: z.union([z.const('reject'), z.const('review')]).default('reject').volatile(),
  /** 审查未放行时的处置：`reject` 直接拒绝；`ask` 交人工。 */
  fallback: z.union([z.const('reject'), z.const('ask')]).default('reject').volatile(),
  /** 权限预设触发（design §2.1）：命中任一预设才接管审批。 */
  trigger: z
    .object({
      /** 预设名；默认对应插件随包提供的「自动审批」预设。 */
      presets: z.array(z.string()).default(['auto-approve']).volatile(),
      /** 预设不可判定（服务缺失 / 投影未注册 / 无权限事件）时的处置。 */
      unknown: z.union([z.const('skip'), z.const('review')]).default('skip').volatile(),
      /**
       * 委派子会话（design §2.2 按身份识别：带 `parentSession` 且 `delegationDepth` 不小于 1，
       * 分叉会话不算）是否纳入接管：
       * `review` = 按委派链根会话预设判定命中后接管（并把子会话审批策略翻为 ask）；
       * `skip` = 完全不介入：未覆盖的子会话保持宿主的 `approval/policy=never`（该策略下审批服务不分发 waterfall，插件的应答者看不到升权请求，见 `lib/subagents.js` 头注）。
       */
      subagents: z.union([z.const('review'), z.const('skip')]).default('review').volatile(),
      /** true 时逐次写 skip 审计行；false 时同一 (sessionId, preset) 只写一行。 */
      auditEverySkip: z.boolean().default(false).volatile(),
    })
    .default({}),
  reviewer: z
    .object({
      /** 全局级·默认审查模型：`provider/model` 或 `{ model, effort }`；空 = 未设置（未设置时按 5.1 零值语义使用执行助手当前模型）。 */
      model: ModelChoiceSchema.default('').volatile(),
      /** 父模型映射（design §6.2）：结构化规则清单，每条含匹配条件（provider 作用范围＋完整纯模型 id）与选择；重复条件装载即拒。 */
      parentModelRules: z.array(ParentModelRuleSchema).default([]).volatile(),
      /** 旧字典仅作兼容输入（design §6.2 兼容链）：未被编辑不自动重写或迁移。 */
      byParentModel: z.dict(ModelChoiceSchema).default({}).volatile(),
      /**
       * 审查超时；涵盖装配（读取配置、解析审查模型、回查本次操作与采集送审证据）与等待审查结论的全过程
       * （requirements §4.2）：装配消耗同一份预算、不补回，`0` = 立即超时（按超时拒绝、不开始尝试）。
       * 毫秒字段统一上限 2147483647（setTimeout 的 32 位符号整数域，requirements §4.2）：超限＝加载失败（报错可见），
       * 不静默钳制——钳制违背「配置意图与行为一致」；human.timeoutMs / concurrency.queueTimeoutMs / breaker.cooldownMs 同此上限。
       */
      timeoutMs: z.natural().max(2147483647).default(REVIEWER_TIMEOUT_DEFAULT_MS).volatile(),
      /**
       * 审查请求的输出上限；`0` = 不向模型传输出上限，由模型／供应商默认值决定，不表示无限输出（design §3.6）。
       * 推理模型可能将额度优先用于推理：上限过小可能导致没有有效结论，具体数值因模型与推理强度而异。
       * 非 0 值才随请求传递；缺省 0 时宿主按模型自己的 `defaultMaxTokens` 材料化。
       */
      maxTokens: z.natural().default(0).volatile(),
      /**
       * 审查采样温度（0–2 的有限数），可不配置：未指定时审查请求不传温度，由所选模型或供应商的
       * 默认采样行为决定（requirements §5.2）——因此无 schema 默认值，缺省即 `undefined`；
       * `0` 是有效温度原样传递，不表示未指定。非有限数双层拒绝：schema 层退化步长 `Number.MIN_VALUE`
       * ＋读取路径 `normalizeConfig` 的有限性检查。区间比较（>、<）对 NaN 恒为假，NaN 靠整除校验拦截：
       * 一切有限双精度数都是 2^-1074 的整数倍，对退化步长取模恰为 0——该步长不排除任何有限值，
       * 只拒非有限数（取模为 NaN）；步长是纯数值元数据，随客户端设置通道的 schema 往返保留。
       * 读取检查保留的原因：volatile 写路径原地更新引用、不过 schema 校验，是程序化写入的最后一层。
       * Config 全树禁 `transform`：回调在第二次序列化时丢失，重组后校验任何值都抛
       * `callback is not a function`，`decode()` 返回 undefined、表单整片全空。
       */
      temperature: z.number().min(0).max(2).step(Number.MIN_VALUE).volatile(),
      /**
       * 工具轮次上限（一次审批所有尝试共享，design §3.6）；超限后追加一条「请直接给出结论」
       * 的 user 消息再请求一次。缺省取已批准生效缺省（`APPROVED_REVIEWER_DEFAULTS.maxToolSteps`＝6，
       * requirements §5.3 已批准并实现）；旧基准 4（`maxToolStepsBaseline`）与候选 24
       * （`maxToolSteps`）都只作对照实验，不作为生效缺省。数值同源见 budget.mjs（单一常量源）。
       */
      maxToolSteps: z.natural().default(APPROVED_REVIEWER_DEFAULTS.maxToolSteps).volatile(),
      /**
       * 单次只读工具调用的超时；超时按工具失败（未取得证据）返回审查器，审查继续判断；
       * 0 = 立即超时（该次调用立即按超时返回失败说明）；上限 2147483647。缺省单源取
       * `BUDGET_CANDIDATES.limits.toolTimeoutMsBaseline`（budget.mjs 已批准缺省行）。
       */
      toolTimeoutMs: z.natural().max(2147483647).default(BUDGET_CANDIDATES.limits.toolTimeoutMsBaseline).volatile(),
      /**
       * 解释器增强提醒开关（design §3.8.1，2026-11-15 批准、缺省开启）：只控制解释器增强提醒
       * （`agent.interpreterHint.powershell`／`.cmd`）与未知解释器中性提醒（`.unknown`）两段可选
       * 文本是否进入送模系统提示；关闭不关闭基本安全判断、H1—H3 或其他既有强制检查，也不授予或
       * 解除任何权限。取证补齐段（3.8.2）不受本键控制。读取路径把既有数值 volatile 字段的复查层
       * 扩展到布尔类型（现有读取复查只覆盖温度／NAT／毫秒与映射表等数值类，布尔复查随本键实现新增）。
       */
      interpreterHints: z.boolean().default(true).volatile(),
    })
    .default({}),
  human: z
    .object({
      /** 人工响应时限；仅在 `fallback: 'ask'` 时生效，0 = 立即拒绝；上限 2147483647。 */
      timeoutMs: z.natural().max(2147483647).default(300000).volatile(),
      /** 计时起点：`request` 从请求进入插件起算，`handoff` 从交人工起算。 */
      timeoutFrom: z.union([z.const('request'), z.const('handoff')]).default('request').volatile(),
    })
    .default({}),
  context: z
    .object({
      /** 会话上下文总字节预算；`0`＝不裁总量（design §3.2）。volatile：设置页保存后下一请求生效。 */
      maxTranscriptBytes: z.natural().default(24576).volatile(),
      /** 单条事件字节预算；`0`＝不裁单条（design §3.2）。volatile：设置页保存后下一请求生效。 */
      maxEntryBytes: z.natural().default(4096).volatile(),
      /** 取最近 N 条事件；`0`＝主动不取事件、不标读取错误（design §3.2）。volatile：设置页保存后下一请求生效。 */
      maxEntries: z.natural().default(40).volatile(),
      /** 是否把工具结果并入上下文（design §3.2）。volatile：设置页保存后下一请求生效。 */
      includeToolResults: z.boolean().default(true).volatile(),
      /** 可信任务与授权上下文初始窗口条数上限；`0`＝主动关闭可信采集与历史补取（design §3.2.2）。volatile：设置页保存后下一请求生效。 */
      trustedMaxEntries: z.natural().default(20).volatile(),
      /** 可信块总字节预算；`0`＝不按字节裁剪，条数与单条预算仍生效（design §3.2.2）。volatile：设置页保存后下一请求生效。 */
      trustedMaxBytes: z.natural().default(8192).volatile(),
      /** 受限历史补取的分页调用次数上限；`0`＝关闭补取（design §3.2.4）。volatile：设置页保存后下一请求生效。 */
      backfillMaxCalls: z.natural().default(4).volatile(),
      /** 受限历史补取的扫描事件量上限；`0`＝关闭补取（design §3.2.4）。volatile：设置页保存后下一请求生效。 */
      backfillMaxScanEvents: z.natural().default(2000).volatile(),
      /** 受限历史补取可纳入的可信事件条数上限；`0`＝关闭补取（design §3.2.4）。volatile：设置页保存后下一请求生效。 */
      backfillMaxEntries: z.natural().default(40).volatile(),
      /** 脱敏清单；作用于提示词、工具结果与审计。 */
      redactPatterns: z.array(z.string()).default([...DEFAULT_REDACT_PATTERNS]),
    })
    .default({}),
  evidence: z
    .object({
      history: z
        .object({
          /**
           * 历史工具总开关（design §6.1/§3.2.4）：默认开启；旧补取零值或可信/上下文条数上限
           * 为 0 时由配置迁移保持关闭，页面改开需先清除对应旧值。关闭只影响专用历史工具，
           * 既有会话上下文采集不受影响。
           */
          enabled: z.boolean().default(true).volatile(),
        })
        .default({}),
      local: z
        .object({
          /**
           * 按工作区追加的取证目录（design §6.1/§7.2.1）：每行 `{ workspace, directories }`，
           * 行数组、默认 `[]`。行级形态校验（绝对路径、判重、缺目录记原因不入生效集合）
           * 在配置迁移层执行；schema 只约束外层形状。
           */
          extraDirectoriesByWorkspace: z
            .array(
              z.object({
                workspace: z.string().default(''),
                directories: z.array(z.string()).default([]),
              }),
            )
            .default([])
            .volatile(),
        })
        .default({}),
      // §3.6 预算 14 键（见 evidenceBudgetNodes）：材料化值即生效值；单次项另有单窗语义
      // 由账本承载（BUDGET_ITEMS 的 window 标注），schema 层只声明值域与缺省。
      ...evidenceBudgetNodes(),
    })
    .default({}),
  authorization: z
    .object({
      /**
       * 跨轮持续授权（design §3.2.2）：默认关闭＝每轮审批独立判定，早前轮次授权只用于
       * 理解；开启后可支撑后续轮次的允许判定，旧版本持续授权文本不自动迁移为开启。
       */
      allowCrossTurn: z.boolean().default(false).volatile(),
    })
    .default({}),
  concurrency: z
    .object({
      /** 全局并发审查上限，保护配额与首 token 延迟；调度器按现值判定共享窗（design §12.4）。 */
      max: z.natural().default(2).volatile(),
      /** 单会话并发上限；默认 1 即现行串行。对单会话的实际限制相当于全局、模型、会话三窗取最小。 */
      perSession: z.natural().default(1).volatile(),
      /**
       * 审查模型到并发上限的映射（design §12.4）：每行 `{ model, max }`，`model` 为完整路由
       * `provider/model`（按首斜杠解析，模型 id 内斜杠保留；无 provider 段的行拒绝）。
       * 未列出的模型不设模型级限制；按解析后的 provider 与 model 组键判重，
       * 装载、volatile 读取与设置页保存三处同口径拒绝（`validateConcurrencyModels`）。
       */
      models: z.array(z.object({ model: z.string().default(''), max: z.natural().default(0) })).default([]).volatile(),
      /** 全局排队上限（跨会话合计）；容量按现值判定，收紧只拒新到、不挤排在队请求。 */
      queueMax: z.natural().default(8).volatile(),
      /** 排队等待上限；超时按 `fallback` 处理；上限 2147483647；入队时武装、随请求绑定。 */
      queueTimeoutMs: z.natural().max(2147483647).default(30000).volatile(),
      /**
       * 排队是否计入审查时限（design §12.4）：默认 `false` 保持 4.2 现行独立计时；
       * `true` 时排队消耗审查预算，等待可耗尽预算并按装配耗尽结算。按请求快照取值。
       */
      queueCountsTowardReview: z.boolean().default(false).volatile(),
    })
    .default({}),
  breaker: z
    .object({
      /** 连续审查拒绝或审查错误达到该值即打开冷却；排队等未执行的调度失败不计数。 */
      consecutiveDenials: z.natural().default(3),
      windowSize: z.natural().default(50),
      /** 滑动窗口内审查拒绝或审查错误累计达到该值即打开冷却。 */
      windowDenials: z.natural().default(10),
      /** 冷却持续时长；上限 2147483647。 */
      cooldownMs: z.natural().max(2147483647).default(600000),
    })
    .default({}),
  audit: z
    .object({
      enabled: z.boolean().default(true),
      /** 额外写 `phase=prompt` 行（含提示词全文，已脱敏：reason 落笔前统一过 `context.redactPatterns`）。 */
      includePrompt: z.boolean().default(false),
      /** 额外写 `phase=raw` 行（含模型原始输出，已脱敏：同上）。 */
      includeRaw: z.boolean().default(false),
      maxLineBytes: z.natural().default(4096),
    })
    .default({}),
  /** 会话页呈现（design §4.4）：注入范围与长度上限。 */
  ui: z
    .object({
      /** `all` = 允许、拒绝、超时、故障四类通知都发送；`reject` = 仅拒绝、超时、故障（允许不发送）；`off` = 一条都不发送。审查记录视图的显示独立于本开关。 */
      inject: z.union([z.const('all'), z.const('reject'), z.const('off')]).default('all').volatile(),
      /** 单条注入文本的字节上限，超出截断并留痕。 */
      injectMaxBytes: z.natural().default(2048).volatile(),
      /**
       * 轨迹集成（design §8.5）：自有视图、每轮对照、近似行与采集档（只做插件自有呈现；
       * 体积上限走普通配置变更）。
       */
      trace: z
        .object({
          /** 注册插件自有视图（会话视图 + 每轮对照块）。 */
          ownView: z.boolean().default(true).volatile(),
          /** 审查视图里的每轮耗时对照块（`工具总计 X = 执行 Y + 审批 Z`，design §8.5）。 */
          turnSummary: z.boolean().default(true).volatile(),
          /** 记录表近似行（一行「上下文」，与注入行重复，默认关）。 */
          legacyRow: z.boolean().default(false).volatile(),
          /** 采集档：`off` 不采详情；`summary` 只采摘要字段；`full` 采提示词、模型返回的推理文本与输出全文（受上限约束）。 */
          capture: z.union([z.const('off'), z.const('summary'), z.const('full')]).default('summary').volatile(),
          maxRecords: z.natural().default(200),
          /** `full` 档下单字段字节上限，超出截断并置 `truncated`。 */
          maxBytes: z.natural().default(8192),
        })
        .default({}),
      /**
       * 审查期间是否就显示插件自持的人工审批卡片（requirements §4.1；卡片由插件客户端渲染，design §12.5）。
       * `true` = 卡片在审查期间可见、用户可抢先决定；`false` = 只在审查未放行且 `fallback='ask'` 时才显示。
       */
      humanCardDuringReview: z.boolean().default(true).volatile(),
    })
    .default({}),
  /**
   * 中英双语（design §7.5）：两块独立开关。`ui` 管插件自有界面文案
   * （`auto`＝跟随宿主界面语言〔默认〕/`zh`/`en`）；`agent` 管全部送给模型的文本
   * （`zh`/`en`，默认 `en`）。热生效——下一次审查与注入即用新语言。
   */
  language: z
    .object({
      /** 用户文案：插件自有 UI 的取词档。 */
      ui: z.union([z.const('auto'), z.const('zh'), z.const('en')]).default('auto').volatile(),
      /** Agent 提示：系统提示/工具说明/注入文本/轮次用尽指令的取词档。 */
      agent: z.union([z.const('zh'), z.const('en')]).default('en').volatile(),
    })
    .default({}),
});

/** 需要逐组合并默认值的嵌套分节；标量字段直接覆盖。`language` 属于逐组合并分节（部分传入也要返回完整分节）。 */
const NESTED_GROUPS = ['trigger', 'reviewer', 'human', 'context', 'evidence', 'authorization', 'concurrency', 'breaker', 'audit', 'language', 'ui'];

/** 默认值快照；只算一次。 */
let defaults;

/**
 * volatile 引用判定：schemastery 把 `.volatile()` 字段解析为稳定引用对象
 * （cosmokit `Volatile`：冻结的 `{ get }` + 注册在全局符号上的 write 方法）。
 * 与 cosmokit 的 `isVolatile` 同判据（`Symbol.for('cosmokit.volatile.write') in value`）——
 * 用 `Symbol.for` 注册正是为了跨 ESM/CJS 副本能认出同一个协议，本地重实现不引第三方依赖。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否 volatile 引用。
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const isVolatile = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value;

/**
 * 深度解包 volatile 引用：引用 → `.get()` 快照；容器递归。
 * 宿主对「仅 volatile 值变化」原地更新引用（`_commitVolatile`），因此**每次读取都重新解包**——
 * `current()` 现算即热改生效，不需要失效通知参与取值路径。
 * 兼容迁移层（`lib/config-migration.mjs`）读原始用户层时共用本函数：fiber 配置的 volatile
 * 叶子是引用对象，凡按原值判定布尔／数值／数组的读取面都必须先解包，否则真机保存的
 * volatile 值在迁移层恒按「非布尔／非数组／非数值」误判（离线替身不带引用形态测不出）。
 * @param {unknown} value - 任意配置子树。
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
 * 规则清单的装载阶段显式校验（design §6.2 拒绝落点）：跨数组项唯一性不构成声明式 schema 节点，
 * 校验由合并层承载——装载路径与 volatile 读取路径共用本校验，非法条件与重复条件都按装载失败
 * 报错（错误可见，与温度非有限数同型）。
 * @param {unknown} rules - 合并解包后的 `reviewer.parentModelRules`。
 * @returns {void} 非法即抛错。
 */
function validateParentModelRules(rules) {
  if (rules === undefined || rules === null) return;
  if (!Array.isArray(rules)) {
    throw new Error('approve-for-me: reviewer.parentModelRules 必须是规则数组');
  }
  /** 条件键 → 首次出现的序号；同一条件第二次出现即拒绝，不按清单顺序选赢家。 */
  const seen = new Map();
  for (const [index, rule] of rules.entries()) {
    const parent = rule?.parent;
    if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) {
      throw new Error(`approve-for-me: reviewer.parentModelRules[${index}].parent 必须是对象`);
    }
    if (typeof parent.model !== 'string' || parent.model.trim().length === 0) {
      throw new Error(
        `approve-for-me: reviewer.parentModelRules[${index}].parent.model 必须是非空字符串（完整纯模型 id，不按斜杠切分）`,
      );
    }
    const provider = normalizeRuleProvider(parent.provider);
    if (provider === undefined) {
      throw new Error(
        `approve-for-me: reviewer.parentModelRules[${index}].parent.provider 必须是字符串或 null（null = 任意 provider）`,
      );
    }
    const key = parentModelRuleKey(provider, parent.model);
    if (seen.has(key)) {
      throw new Error(
        `approve-for-me: reviewer.parentModelRules 存在重复匹配条件（第 ${seen.get(key) + 1} 项与第 ${index + 1} 项：` +
          `provider=${provider === null ? '任意' : provider}、model=${parent.model.trim()}），重复条件是可见配置错误`,
      );
    }
    seen.set(key, index);
  }
}

/** 读取路径复查毫秒上限的字段清单（schema 声明同集：五个带 2147483647 上限的毫秒字段）。
 *  末位 cooldownMs 非 volatile（冷却时长固定于装载期，其余四个可热改），仍随同集一并复查、
 *  不放宽判据（design §6.1）。 */
const MS_BOUND_FIELDS = Object.freeze([
  ['reviewer', 'timeoutMs'],
  ['reviewer', 'toolTimeoutMs'],
  ['human', 'timeoutMs'],
  ['concurrency', 'queueTimeoutMs'],
  ['breaker', 'cooldownMs'],
]);

/** 读取路径复查非负安全整数的 volatile 数值字段清单（design §6.1：schema 声明同集）。 */
const NAT_BOUND_FIELDS = Object.freeze([
  ['reviewer', 'maxTokens'],
  ['reviewer', 'maxToolSteps'],
  ['ui', 'injectMaxBytes'],
  ['concurrency', 'max'],
  ['concurrency', 'perSession'],
  ['concurrency', 'queueMax'],
  // 可信上下文与历史补取五键（design §3.2.2）：volatile 数值字段同集复查——volatile 写路径
  // 原地更新引用、不过 schema 校验，读取路径是程序化写入的最后一层。
  ['context', 'trustedMaxEntries'],
  ['context', 'trustedMaxBytes'],
  ['context', 'backfillMaxCalls'],
  ['context', 'backfillMaxScanEvents'],
  ['context', 'backfillMaxEntries'],
  // 上下文采集三键（design §3.2/§7.2 设置页控件同集）：volatile 数值字段，同集复查
  // （volatile 写路径原地更新引用、不过 schema 校验，读取路径是程序化写入的最后一层）。
  ['context', 'maxTranscriptBytes'],
  ['context', 'maxEntryBytes'],
  ['context', 'maxEntries'],
  // evidence.* 预算 14 键（design §3.6/§6.1）：与 schema 声明同集（EVIDENCE_BUDGET_KEYS），
  // 逐键字面列出——check-docs 从本清单源码解析事实，派生式不可解析。
  ['evidence', 'maxToolCalls'],
  ['evidence', 'maxModelCalls'],
  ['evidence', 'maxCapturedEvents'],
  ['evidence', 'maxScannedEvents'],
  ['evidence', 'maxCapturedBytes'],
  ['evidence', 'maxScannedBytes'],
  ['evidence', 'maxDirectories'],
  ['evidence', 'maxFileCandidates'],
  ['evidence', 'maxModelOutputBytes'],
  ['evidence', 'maxCumulativeModelOutputBytes'],
  ['evidence', 'maxResultBytes'],
  ['evidence', 'maxReturnedBytes'],
  ['evidence', 'maxModelInputBytes'],
  ['evidence', 'maxCumulativeModelInputBytes'],
]);

/**
 * 解析并发映射行的完整路由（design §12.4）：按首斜杠拆 `provider/model`，模型 id 内斜杠保留；
 * 无 provider 段（空串、无斜杠、斜杠开头）不可解析。设置页行级判重用同一口径。
 * @param {string} model - 行内 `model` 字段原文。
 * @returns {{provider: string, model: string} | undefined} 解析结果；不可解析返回 `undefined`。
 */
export function parseConcurrencyModelRef(model) {
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

/**
 * 并发模型映射的装载阶段显式校验（design §12.4 三处同口径）：行必须是对象、`model` 为可解析
 * 完整路由、`max` 为非负安全整数；行间重复路由（按解析后的 provider 与 model 组键）拒绝。
 * 装载路径与 volatile 读取路径共用本校验，非法或重复都按加载失败报错（requirements §5.2）。
 * @param {unknown} models - 合并解包后的 `concurrency.models`。
 * @returns {void} 非法即抛错。
 */
export function validateConcurrencyModels(models) {
  if (models === undefined || models === null) return;
  if (!Array.isArray(models)) {
    throw new Error('approve-for-me: concurrency.models 必须是映射行数组');
  }
  /** 路由键 → 首次出现的序号；同一路由第二次出现即拒绝，不按清单顺序选赢家。 */
  const seen = new Map();
  for (const [index, row] of models.entries()) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`approve-for-me: concurrency.models[${index}] 必须是对象`);
    }
    if (!Number.isSafeInteger(row.max) || row.max < 0) {
      throw new Error(`approve-for-me: concurrency.models[${index}].max 必须是非负安全整数`);
    }
    const ref = parseConcurrencyModelRef(row.model);
    if (ref === undefined) {
      throw new Error(
        `approve-for-me: concurrency.models[${index}].model 必须是完整路由 provider/model（无 provider 段的行拒绝）`,
      );
    }
    const key = JSON.stringify([ref.provider, ref.model]);
    if (seen.has(key)) {
      throw new Error(
        `approve-for-me: concurrency.models 存在重复路由（第 ${seen.get(key) + 1} 项与第 ${index + 1} 项：` +
          `${ref.provider}/${ref.model}），重复路由是可见配置错误`,
      );
    }
    seen.set(key, index);
  }
}

/**
 * 正式写入前的写通道校验（design §6.1「配置与写通道」／§6.2 重复条件）：宿主设置保存
 * （dsh-config-editor 的 `edit()`）在 resolveConfig 与落盘之前经 `internal/config` 瀑布
 * 钩子把写入值回调给本包——本函数只校验写入值中**在场**的字段（保存可以是部分分节），
 * 冲突／非法即拒绝，宿主按钩子抛错中止本次保存、文件保持旧值；读取层抛错与设置页行级
 * 判重都不能替代正式写入通道的正确性。
 * 额外目录行（§6.1/§3.4）在此只拦绝对形态与行间规范身份判重：不查空目录——「工作区
 * 已填而目录全空」是无害退化行（不构成任何授权），由读取归一层按行拒绝，钩子不为它
 * 阻断同文件其他字段的手工写入（design §7.2 三层分工）。
 * @param {unknown} value - 写通道回传的原始写入值（volatile 引用防御性解包）。
 * @returns {{ok: true} | {ok: false, reason: string}} 校验结果：`ok:false` 的 reason 是
 *   可见冲突说明（重复条件指明第几项与第几项），钩子包装层据此抛错。
 */
export function validateConfigWrite(value) {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: true };
  }
  const config = unwrapVolatiles(value);
  try {
    validateParentModelRules(config.reviewer?.parentModelRules);
    validateConcurrencyModels(config.concurrency?.models);
    // 额外目录行：workspace 与 directories 逐项绝对形态、行间按规范身份键判重——与
    // 读取归一层（normalizeExtraDirectories）和客户端行级同键同判（design §6.1/§3.4）。
    const extraRows = config.evidence?.local?.extraDirectoriesByWorkspace;
    if (Array.isArray(extraRows)) {
      const seen = new Map();
      for (const [index, row] of extraRows.entries()) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
        const workspace = typeof row.workspace === 'string' ? row.workspace.trim() : '';
        if (workspace.length === 0) continue;
        if (isAbsoluteLike(workspace) !== true) {
          throw new Error(`approve-for-me: evidence.local.extraDirectoriesByWorkspace 第 ${index + 1} 项 workspace 必须是绝对路径`);
        }
        const key = extraWorkspaceKey(workspace);
        if (seen.has(key)) {
          throw new Error(
            `approve-for-me: evidence.local.extraDirectoriesByWorkspace 存在重复工作区（第 ${seen.get(key) + 1} 项与第 ${index + 1} 项：` +
              '不同拼写视为同一工作区），同一工作区只能一行',
          );
        }
        seen.set(key, index);
        const directories = Array.isArray(row.directories) ? row.directories : [];
        for (const [dirIndex, dir] of directories.entries()) {
          if (typeof dir !== 'string' || dir.trim().length === 0) continue;
          if (isAbsoluteLike(dir.trim()) !== true) {
            throw new Error(
              `approve-for-me: evidence.local.extraDirectoriesByWorkspace 第 ${index + 1} 项 directories 第 ${dirIndex + 1} 条必须是绝对路径`,
            );
          }
        }
      }
    }
    // NAT 数值字段（含 §3.6 预算 14 键）：volatile 写路径不经过 schema 校验，写通道按
    // 在场键同口径复查（缺省键不在部分保存里出现，不因缺席拒绝）。
    for (const [group, key] of NAT_BOUND_FIELDS) {
      const node = config[group];
      if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      const num = node[key];
      if (!Number.isSafeInteger(num) || num < 0) {
        throw new Error(`approve-for-me: ${group}.${key} 必须是非负安全整数`);
      }
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true };
}

/**
 * 把任意配置补齐为完整生效值。
 * 宿主 `Config` 带 volatile 字段：defaults 与传入值两侧都可能含 volatile 引用，
 * 合并后统一深度解包（design §6.1）；缺省分节照旧补齐，保证下游拿到完整结构。
 * 输出契约：输入允许部分分节；输出保证 `NESTED_GROUPS` 全部分节完整——直接调用方无须依赖「先过 schema」前提。
 * @param {object | undefined} value - 组合配置入口值（volatile 字段为稳定引用）。
 * @returns {object} 补齐并解包后的配置。
 */export function normalizeConfig(value) {
  if (defaults === undefined) defaults = Config({});
  const merged = { ...defaults, ...(value ?? {}) };
  for (const group of NESTED_GROUPS) {
    merged[group] = { ...defaults[group], ...(value?.[group] ?? {}) };
  }
  // `ui.trace` 是唯一的两层分节：浅合并会把没提到的键整段丢掉，所以单独再并一次。
  merged.ui.trace = { ...defaults.ui.trace, ...(value?.ui?.trace ?? {}) };
  // `evidence.history/local` 同为两层分节（design §6.1 L588）：部分输入只带其中一节时另一节不丢。
  merged.evidence.history = { ...defaults.evidence.history, ...(value?.evidence?.history ?? {}) };
  merged.evidence.local = { ...defaults.evidence.local, ...(value?.evidence?.local ?? {}) };
  const out = unwrapVolatiles(merged);
  // 装载路径拒绝：schema 的 min/max 对 NaN 比较恒为假，挡不住非有限数；Config 全树禁 `transform`
  // （回调不随序列化往返，design §6.1）。温度可缺省（requirements §5.2：未指定＝审查请求不传温度，
  // 由模型或供应商默认采样行为决定）：`undefined` 放行；已指定的值查全值域——非有限数与 0–2
  // 区间外的有限数都按加载失败处理，报错可见。
  const temperature = out.reviewer.temperature;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error('approve-for-me: reviewer.temperature 必须是 0–2 的有限数');
  }
  // volatile 数值字段读取路径复查的其余成员（design §6.1）：maxTokens／maxToolSteps／injectMaxBytes
  // 是非负安全整数——volatile 由宿主原地更新引用、不过 schema 校验，读取路径是程序化写入的
  // 最后一层，越限按加载失败处理、报错可见，不静默钳制。
  for (const [group, key] of NAT_BOUND_FIELDS) {
    const num = out[group][key];
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error(`approve-for-me: ${group}.${key} 必须是非负安全整数`);
    }
  }
  // 毫秒字段读取路径复查（requirements §4.2）：volatile 字段由宿主原地更新引用、不过 schema 校验，
  // 其余毫秒字段一并同查——与温度有限性同一层防线，0–2147483647 的整数在读取时再核一次，
  // 超限按加载失败处理、报错可见，不静默钳制。
  for (const [group, key] of MS_BOUND_FIELDS) {
    const ms = out[group][key];
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647) {
      throw new Error(`approve-for-me: ${group}.${key} 必须是 0–2147483647 的整数毫秒值`);
    }
  }
  // 规则清单同口径：装载与 volatile 读取共用一次校验，重复条件与非法条件都让本次读取失败（design §6.2）。
  validateParentModelRules(out.reviewer.parentModelRules);
  // 并发模型映射同口径（design §12.4）：装载与 volatile 读取共用，非法路由与重复路由都让本次读取失败。
  validateConcurrencyModels(out.concurrency.models);
  // 布尔复查（design §3.8.1/§6.1）：把既有数值 volatile 字段的读取路径复查层扩展到布尔类型——
  // 现有读取复查只覆盖数值类，布尔复查随 interpreterHints 实现；volatile 原地更新不过 schema
  // 校验，非布尔值按加载失败处理、报错可见，不静默钳制。
  if (out.reviewer.interpreterHints !== undefined && typeof out.reviewer.interpreterHints !== 'boolean') {
    throw new Error('approve-for-me: reviewer.interpreterHints 必须是布尔值');
  }
  return out;
}
