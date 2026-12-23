/**
 * dsh-approve-for-me — Typert host 清单。
 *
 * `dsh-typert-loader` 通过包 `exports['./typert']` 找到本文件并注册进 `ctx.typert`；网关把
 * `approveForMe/<method>` 路由到 `lib/bridge.js` 的 `ApproveForMeService`。
 *
 * 端点只保留 design §10 的 11 个保留 RPC（含卡片全文 `pendingCommand`）。迁移接受读取/动作
 * （`migrationState`、`acceptDataSending`）随迁移状态机退役（design §12.2）。已退役的 9 个 RPC
 * （`reviewProtectionState`、`answerReviewEvidence`、`reviewEvidenceState`、`reviewEvidenceWatch`、
 * `subscribeReviewEvidence`、`breakerState`、`clearBreaker`、`migrationState`、`acceptDataSending`）不出现在本清单，
 * 也不出现在服务原型标记里。
 *
 * schema 必须是 zod v4 实例（`tools/typert-contract.mjs` 以 `_zod` 判定）；loader 只要求 `create`
 * 是函数。schema、类型声明与成员描述三处必须同步——strict 网关会剥掉未声明的字段。
 * @module dsh-approve-for-me/typert
 */
import { z } from 'zod';

/** `getState` 结果中的审查模型不可用诊断（design §10.3）。 */
export const modelIssueSchema = z.object({
  /** `global` 全局默认／`rule` 执行模型匹配规则行／`session` 会话选择。 */
  scope: z.string(),
  ruleProvider: z.string().nullable(),
  ruleModel: z.string(),
  configured: z.string(),
  reason: z.string(),
  effectiveLayer: z.string(),
  effectiveModel: z.string(),
});

/** 预设目录的一行（design §10.2“名单中的官方 `auto`”）：`isAuto` 标官方自动审查；沙箱与审批策略取宿主实际束，解析不到时省略。 */
export const presetRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  isDefault: z.boolean(),
  isAuto: z.boolean(),
  sandbox: z.string().optional(),
  approval: z.string().optional(),
});

/**
 * `getState` 结果中的生效层接管名单与目录快照（design §10.2“名单中的官方 `auto`”）：设置页只按生效层
 * `list` 判定名单是否含 `auto`，不看草稿；宿主预设目录不可读时 `readable=false`、`catalog=null`。
 */
export const triggerPresetsSchema = z.object({
  list: z.array(z.string()),
  readable: z.boolean(),
  catalog: z.object({ names: z.array(z.string()), presets: z.array(presetRowSchema) }).nullable(),
});

/** 设置页逐字段来源行的一个值（design §9.2、§10.2）；`null` 表示该字段来源未知。 */
const configSourceValueSchema = z.enum(['plugin-default', 'host-config', 'user-setting', 'session-setting', 'unknown']).nullable();

/**
 * 设置页逐字段来源行（design §9.2、§10.2）：键为设置字段路径（含两张表），值为来源枚举；
 * 配置层读不到时整个字段为 `null`。所有设置路径都在 `lib/index.js` 的 `CONFIG_SOURCE_PATHS` 里。
 */
export const configSourcesSchema = z.object({
  'mode': configSourceValueSchema.optional(),
  'allowEscalationTo': configSourceValueSchema.optional(),
  'rules.h2Mode': configSourceValueSchema.optional(),
  'trigger.unknown': configSourceValueSchema.optional(),
  'trigger.subagents': configSourceValueSchema.optional(),
  'trigger.presets': configSourceValueSchema.optional(),
  'reviewer.model': configSourceValueSchema.optional(),
  'reviewer.allowShareReads': configSourceValueSchema.optional(),
  'reviewer.timeoutMs': configSourceValueSchema.optional(),
  'reviewer.parentModelRules': configSourceValueSchema.optional(),
  'fallback': configSourceValueSchema.optional(),
  'ui.cardStyleDuringReview': configSourceValueSchema.optional(),
  'ui.inject': configSourceValueSchema.optional(),
  'ui.trace.ownView': configSourceValueSchema.optional(),
  'ui.trace.capture': configSourceValueSchema.optional(),
  'ui.trace.turnSummary': configSourceValueSchema.optional(),
  'ui.trace.diskKeepSessions': configSourceValueSchema.optional(),
  'ui.trace.diskMaxBytes': configSourceValueSchema.optional(),
  'human.timeoutMs': configSourceValueSchema.optional(),
  'concurrency.models': configSourceValueSchema.optional(),
  'concurrency.max': configSourceValueSchema.optional(),
  'concurrency.perTask': configSourceValueSchema.optional(),
  'language.ui': configSourceValueSchema.optional(),
  'language.prompt': configSourceValueSchema.optional(),
}).nullable();

/** `getState` 结果（design §10.3）：会话值、全局默认、生效层、诊断、接管判定与记录开关。 */
export const getStateResultSchema = z.object({
  found: z.boolean(),
  /** 本地会话选择文件损坏（保存时先备份再按空表重建）。 */
  storeCorrupt: z.boolean(),
  /** 本会话会话选择读取态（design §6.2）：none/set/unreadable/corrupt/damaged。 */
  sessionStoreState: z.enum(['none', 'set', 'unreadable', 'corrupt', 'damaged']).optional(),
  /** 清除本会话选择后将实际使用的默认去向；没有可用默认时为 null。 */
  restoreDefault: z.object({ layer: z.string(), model: z.string() }).nullable().optional(),
  /** 会话选择不可读/损坏导致回退到全局默认时的稳定原因码（design §6.2）。 */
  fallbackReason: z.string().optional(),
  sessionModel: z.string().nullable(),
  sessionEffort: z.string(),
  /** 实际委派根的显式选择（design §10.3、§6.1）：只在根有显式选择、本会话未单独选择时非空。 */
  rootChoiceModel: z.string().nullable(),
  rootChoiceEffort: z.string(),
  globalDefault: z.string(),
  globalEffort: z.string(),
  modelIssues: z.array(modelIssueSchema),
  effective: z.string(),
  effectiveEffort: z.string(),
  layer: z.string(),
  preset: z.string().nullable(),
  active: z.boolean(),
  /**
   * 实际不接管的原因（design §10.3）：会话自身的接管资格先于全局原因。`config-blocked` 是全局原因，
   * 客户端在原座位说明并给出设置入口；其余七种是会话可接管性原因，客户端只隐藏控件（`official-auto`
   * 表示本会话或其根正在用宿主官方自动审查）。null 表示没有原因（可接管，或服务端取不到委派事实交客户端推导）。
   * 0.3.0 线没有 `migration-pending`。
   */
  blockedBy: z.enum([
    'config-blocked',
    'mode-off',
    'preset-unknown',
    'preset-not-listed',
    'root-not-takeover',
    'subagents-skip',
    'subagents-unknown',
    'official-auto',
  ]).nullable(),
  /** 记录视图开关与采集档（design §8.5）；只做插件自有呈现。 */
  trace: z.object({ capture: z.string(), ownView: z.boolean(), turnSummary: z.boolean() }),
  /** 会话当前生效的执行模型（需求 §6.2、design §9.1）：首条消息前按会话选择投影／宿主默认模型回退；都读不到为 null。 */
  executionModel: z.object({ provider: z.string(), model: z.string() }).nullable().optional(),
  /** 执行模型来源层：`request-header`／`agent-options`／`session-selection`／`host-default`；读不到为 null。 */
  executionModelSource: z.enum(['request-header', 'agent-options', 'session-selection', 'host-default']).nullable().optional(),
  /** 全局接管状态（design §10 RPC 边界）：配置健康为 active/blocked；不按默认预设折算。 */
  takeover: z.object({
    active: z.boolean(),
    blocked: z.boolean(),
    reason: z.enum(['config-blocked']).nullable(),
  }),
  /** 插件所在宿主平台（requirements 第 442 行）：设置页据此决定是否显示共享盘平台限制。 */
  platform: z.string(),
  /** 已保存名单包含 auto 和本会话使用官方 auto 可独立核实，不表示配置生效。 */
  savedAutoListed: z.boolean().optional(),
  currentOfficialAuto: z.boolean().optional(),
  /** 生效名单与宿主预设目录快照；配置无效时为 null。 */
  triggerPresets: triggerPresetsSchema.nullable().optional(),
  /** 配置读取降级原因；正常读取时不出现。 */
  configError: z.string().optional(),
  /**
   * 设置页逐字段来源行（design §9.2、§10.2）：键为字段路径（含两张表），值为来源枚举；
   * `null` 表示配置层读不到，整个字段不可用；缺键表示该字段来源未知。
   */
  configSources: configSourcesSchema.optional(),
  /** 生效配置的实时快照（design §10.1、§10.2）：保存无响应后「重新读取」据此核对不含 unset 的批次；
   *  `configError` 在场（读取降级）或旧服务端时缺席。 */
  configEffective: z.record(z.string(), z.unknown()).optional(),
  /**
   * 配置健康（design §6.6、§10.2）：正常 `takeover='active'`；配置无效 `takeover='blocked'`、
   * `reason='config-invalid'` 并带校验原因 `detail`。
   */
  configHealth: z.object({
    status: z.string().optional(),
    takeover: z.enum(['active', 'blocked']),
    reason: z.string().optional(),
    detail: z.string().optional(),
  }).nullable().optional(),
  /**
   * 未确认模型流、路由熔断、预留位与并发读数（design §7.4、§10.1）：从进程级残留登记表实时读取，
   * `routeSuspended` 只列达到阈值的路由，`reservedSlots` 只列保留位大于 0 的路由（条目的 `admittedCap` 是该路由
   * 各保留位取得执行位时有效上限的最大值，未知时省略）；`globalReserved` 是全部保留位之和，全局准入按
   * `max − globalReserved − 本实例在途` 扣除；`capMax` 列出相关条目非空路由的 `CapMax_R`（在途上界用），
   * `capMaxSource` 注明它来自登记表读数（`registry`）还是按保留位/残留条目推导的下界（`derived`）。
   * 上限与当前运行/排队数来自生效配置与运行时调度读数；当前运行数包括登记表转存的路由保留位。
   */
  concurrency: z.object({
    /** 全局执行位；`null`＝不限（配置 `""`）。非法配置由 `configError` 报出，不在这里投影。 */
    max: z.number().nullable().optional(),
    /** 同一任务树（根会话及其委派子代理）的执行位，默认 1。 */
    perTask: z.number().optional(),
    models: z.array(z.object({
      provider: z.string(),
      model: z.string(),
      max: z.number(),
    })).optional(),
    running: z.number().optional(),
    queued: z.number().optional(),
    unconfirmedStreams: z.number(),
    unconfirmedStreamsOverflowed: z.number(),
    routeSuspended: z.array(z.object({
      provider: z.string(),
      model: z.string(),
      unconfirmedOutstanding: z.number(),
    })),
    reservedSlots: z.array(z.object({
      provider: z.string(),
      model: z.string(),
      count: z.number(),
      /** 按持位原因分类计数（design §7.4、§10.2）；一个作业可有多个原因，分类数不能相加当作名额数。 */
      reasonCounts: z.object({
        'model-wait': z.number().optional(),
        investigation: z.number().optional(),
        'host-read': z.number().optional(),
        'other-work': z.number().optional(),
      }).optional(),
      admittedCap: z.number().optional(),
    })).optional(),
    globalReserved: z.number().optional(),
    capMax: z.array(z.object({
      provider: z.string(),
      model: z.string(),
      capMax: z.number(),
    })).optional(),
    capMaxSource: z.enum(['registry', 'derived']).optional(),
    streamSuspendThreshold: z.number(),
  }).optional(),
  /**
   * 登记表交付状态（design §7.4、§8.4、§8.5、§10.1）：活动残留事件、失败/不确定出口的有界摘要、
   * 溢出计数与文件写队列未空闲项。失败条目里 `outlet: 'audit-file'` 是运行时正常审计触发的轮转/删除失败，
   * 没有 `eventId`/`residualId`（空串），带 `path` 与 `operation`；`fileWriters[].headOperation` 是队首操作类型。
   */
  delivery: z.object({
    events: z.array(z.object({
      eventId: z.string(),
      residualId: z.string(),
      eventKind: z.string(),
      recordDone: z.boolean(),
      auditDone: z.boolean(),
      writingOutlets: z.array(z.enum(['record', 'audit'])),
    })),
    failures: z.array(z.object({
      eventId: z.string(),
      residualId: z.string(),
      outlet: z.enum(['record', 'audit', 'audit-file']),
      state: z.enum(['failed', 'uncertain']),
      attempts: z.number(),
      lastError: z.string(),
      path: z.string().optional(),
      operation: z.enum(['append', 'rotate', 'delete']).optional(),
    })),
    failureOverflowed: z.number(),
    fileWriters: z.array(z.object({
      path: z.string(),
      headOperation: z.enum(['append', 'rotate', 'delete']),
      queued: z.number(),
    })),
    /**
     * 普通记录的有界暂存读数（design §8.5 第 5 条）：行数与字节按宿主进程合计（含新旧运行时），
     * `dropped` 是随进程保留的累计丢失计数（详情／阶段行／基础行），`uncertain` 是写入结果不确定的当前行数，
     * `lost` 只列最近受影响项（会话、审批、行种类与缺失类别，不含正文），超出以 `lostOverflowed` 累计。
     */
    records: z.object({
      rows: z.number(),
      bytes: z.number(),
      maxRows: z.number(),
      maxBytes: z.number(),
      reservedRows: z.number(),
      reservedBytes: z.number(),
      uncertain: z.number(),
      pendingWriters: z.number(),
      dropped: z.object({ detail: z.number(), stage: z.number(), base: z.number() }),
      lost: z.array(z.object({
        sessionId: z.string(),
        reviewId: z.string(),
        approvalId: z.string(),
        kind: z.string(),
        missing: z.array(z.string()),
        bytes: z.number(),
      })),
      lostOverflowed: z.number(),
    }).optional(),
  }).optional(),
  /**
   * 安装视图（design §10.3、§4.7）：文件服务单列三态；不可用时带 `FS_UNAVAILABLE`，不据此把安装判为失败。
   * `detail` 是失败原因详情（缺失时客户端显示“未提供原因。”）；省略时客户端按未知呈现，不冒充可用。
   */
  install: z.object({
    status: z.string(),
    reason: z.string().optional(),
    detail: z.string().optional(),
    fileService: z.object({
      status: z.enum(['available', 'unavailable', 'unknown']),
      code: z.literal('FS_UNAVAILABLE').optional(),
    }).optional(),
    stateFile: z.object({ exists: z.boolean(), corrupt: z.boolean().optional(), error: z.string().optional() }).optional(),
    probeFailed: z.boolean().optional(),
  }).optional(),
});

/** `setSessionModel` 结果：失败时 `error` 为稳定错误码；损坏文件备份成功时附备份文件名与备份类型；`lostSessions` 是保存后仍需重选的会话键（ISS-672）。 */
export const setSessionModelResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  backupFile: z.string().optional(),
  backupKind: z.enum(['corrupt', 'damaged']).optional(),
  lostSessions: z.array(z.string()).optional(),
});

/** `setUiLanguage` 结果：客户端上报的 `zh`／`en` 以外的值返回 `invalid`，插件继续按上次上报或回退语言取词。 */
export const setUiLanguageResultSchema = z.object({
  status: z.enum(['ok', 'invalid']),
});

/** `modelEfforts` 结果。 */
export const modelEffortsResultSchema = z.object({
  efforts: z.array(z.object({ id: z.string() })),
  defaultEffort: z.string(),
});

/** `modelCatalog` 结果。 */
export const modelCatalogResultSchema = z.object({
  providers: z.array(z.object({ id: z.string(), models: z.array(z.object({ id: z.string() })) })),
});

/**
 * 本次故障的定位事实：真实字段、请求进入时的生效上限（含单位）、本次用量、来源与缺失项。
 * 卡片与记录共用同一形状；`field` 为 null 表示限制由模型服务决定或没有对应字段。
 */
export const limitFactSchema = z.object({
  category: z.string(),
  field: z.string().nullable(),
  fieldRow: z.string().optional(),
  adjustable: z.enum(['plugin', 'service', 'none']),
  value: z.number().nullable(),
  unit: z.string().nullable(),
  /** 上限来源（design §9.2）：五值之一，或模型服务决定的限制为 null。 */
  source: z.string().nullable(),
  usage: z.number().nullable(),
  usageUnit: z.string().nullable(),
  missing: z.array(z.enum(['limit', 'usage'])),
});

/**
 * 变化复核没能核实的事实（需求 §4.3、§6.4.4 第 542 行）：来源与成因各记一项。
 * `role`／`kind` 是审查端口给出的闭集值；`sessionId`／`sourceRole`／`detail` 只在端口给出时存在。
 * `permissionTarget` 标记这是点名核对（需求 §6.4.5 第 623 行）留下的事实，人工卡据此显示
 * 「已有授权是否覆盖本次权限变更」，不能被宿主结果 schema 丢掉。
 */
export const unverifiedFactSchema = z.object({
  role: z.string(),
  kind: z.string(),
  sessionId: z.string().optional(),
  sourceRole: z.string().optional(),
  detail: z.string().optional(),
  permissionTarget: z.boolean().optional(),
});

/** 复核确实留下的有界续核位置（需求 §4.3）：会话与事件序号区间。 */
export const continueFromSchema = z.object({
  sessionId: z.string(),
  sourceRole: z.string().optional(),
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
});

/** 模型结论的结构化快照：拒绝原因只由这些字段推导，不从理由文本反推。 */
export const conclusionSchema = z.object({
  risk: z.string().nullable().optional(),
  authorization: z.string().nullable().optional(),
  rationale: z.string().nullable().optional(),
  riskSource: z.string().nullable().optional(),
  authorizationSource: z.string().nullable().optional(),
  rationaleSource: z.string().nullable().optional(),
  policyLoaded: z.boolean().optional(),
  prohibitedScope: z.string().nullable().optional(),
  scope: z.string().nullable().optional(),
  /** 已核实用户撤销：卡片用它显示撤销原因，不写「仍需核对」缺项。 */
  revoked: z.boolean().optional(),
  /** 模型拒绝时给出的未覆盖范围与未能核实的事实（design §5.2、§5.5）：普通字符串，只用于通知与卡片选句。 */
  missingScope: z.string().nullable().optional(),
  /**
   * 模型给出的未能核实的事实（字符串，design §5.5）与旧复核缺项（结构化数组，design §8.6 旧记录回读）：
   * 两者同名，网关按实际类型保留。
   */
  unverifiedFact: z.union([z.string(), z.array(unverifiedFactSchema)]).optional(),
  /** 旧复核缺项的续核位置（只在端口给出时出现；没有缺项时不带该键）。 */
  continueFrom: z.array(continueFromSchema).optional(),
});

/** 审批卡片条目（design §7.2、§7.5、§10.4；design §11.2）：真实阶段、分阶段倒计时与应答寻址键。 */
export const pendingEntrySchema = z.object({
  approvalId: z.string(),
  callId: z.string(),
  /** 审查中可作答或已转入人工等待；阶段由 `stage` 表达。 */
  state: z.enum(['reviewing', 'waiting-human']),
  stage: z.string(),
  /** 人工卡片原因：拒绝、授权未覆盖、故障、超时、排队超时、装配超时。 */
  cause: z.string(),
  reason: z.string(),
  startedAt: z.number(),
  deadlineAt: z.number().nullable(),
  /** 倒计时归属：审查阶段的审查预算（`review`）、排队阶段的等待上限（`queue`）或转人工后的人工等待（`human`）；未知为 null。 */
  deadlineKind: z.enum(['review', 'queue', 'human']).nullable(),
  remainingMs: z.number().nullable().optional(),
  /** 本次审查实际绑定的接收方；排队早期尚未解析出路由时为 null。 */
  model: z.object({ provider: z.string(), model: z.string() }).nullable().optional(),
  /** 实际推理档位；`null` 或空串表示自动（不显示）。 */
  effort: z.string().nullable().optional(),
  /** FIFO 中排在本条之前的等待条数＋同一任务树中正在审查、占用任务位的条数；不在排队或未知时为 null。 */
  queueAhead: z.number().int().nonnegative().nullable().optional(),
  answerable: z.boolean(),
  toolName: z.string(),
  /** 动作种类：arguments 时 command 是参数摘要（可为空串），其余是命令/程序预览。 */
  actionKind: z.enum(['command', 'program', 'arguments', 'none']),
  /** command/program 的全文预览（≤2048 字节）；arguments 的默认摘要；无文本时为空串。 */
  command: z.string(),
  /** 完整动作文本的摘要标识（`sha256:<16 hex>:<bytes>`）；无文本时为 null，客户端不显示展开。 */
  commandDigest: z.string().nullable(),
  /** 完整动作文本的 UTF-8 字节数；客户端据此判断预览是否被截断。无文本时为 0。 */
  commandBytes: z.number().int().nonnegative(),
  escalationReason: z.string(),
  /** 工具单独指定的执行目录；仅在与会话目录不同时由客户端展示。 */
  cwd: z.string().nullable().optional(),
  /** 本次审批所属会话的工作目录。 */
  sessionCwd: z.string().nullable().optional(),
  cwdKnown: z.boolean().optional(),
  cwdSource: z.string().nullable().optional(),
  updatedAt: z.number(),
  /** 本次故障的定位事实；模型拒绝的申请为 null。 */
  limit: limitFactSchema.nullable().optional(),
  /** 端口故障码，与记录详情同源同值；没有故障码时不带该键。 */
  failureCode: z.string().nullable().optional(),
  /** 模型结论的结构化字段与复核缺项；转人工时按实际可用字段给出。 */
  conclusion: conclusionSchema.nullable().optional(),
});

/** `pendingState` 结果：运行时未接入时 `failed`，不伪造空成功。 */
export const pendingStateResultSchema = z.object({
  status: z.enum(['ok', 'failed']),
  revision: z.number().int().nonnegative(),
  entries: z.array(pendingEntrySchema),
  reason: z.string().optional(),
});

/**
 * `pendingCommand` 结果（design §10.1、§10.4）：`ok` 返回完整动作文本与摘要标识；
 * 审批不存在、参数无可展示文本（空串不是全文）或结算已超过 30 秒宽限期时为 `not-found`；
 * 运行时未接入为 `failed`。不返回预览冒充全文。
 */
export const pendingCommandResultSchema = z.object({
  status: z.enum(['ok', 'not-found', 'failed']),
  approvalId: z.string(),
  command: z.string().nullable(),
  commandDigest: z.string().nullable(),
  commandBytes: z.number().int().nonnegative().nullable(),
  reason: z.string().optional(),
});

/** `answerPending` 结果（design §7.2）：迟到或不存在为 `no-pending`。 */
export const answerPendingResultSchema = z.object({
  status: z.enum(['answered', 'no-pending', 'not-answerable', 'failed']),
  late: z.boolean().optional(),
  reason: z.string().optional(),
});

/** `pendingSessions` 结果（design §10.6）。 */
export const pendingSessionsResultSchema = z.object({
  status: z.enum(['ok', 'failed']),
  revision: z.number().int().nonnegative(),
  entries: z.array(z.object({ sessionId: z.string(), actionable: z.boolean(), revision: z.number().int().nonnegative() })),
  reason: z.string().optional(),
});

/** `presetCatalog` 结果（design §10.2）：目录行带 `isAuto`，`auto` 不作为可新增选项但已在名单中时可见。 */
export const presetCatalogResultSchema = z.object({
  presets: z.array(presetRowSchema),
  configured: z.array(z.string()),
});

/** 补入缺失预设的状态/预览/确认结果（design §11.3；design §9.2）；只带页面可显示的事实和一次性标识。`reason` 在 `not-ready` 时必带。 */
export const presetRepairResultSchema = z.object({
  status: z.string(),
  canAdd: z.boolean().optional(),
  profile: z.string().optional(),
  oldTableOverride: z.boolean().optional(),
  missingReason: z.string().optional(),
  /** `not-ready` 的原因：`restart-required`（停用后重新启用，需重启 DSH）、`composition-unreadable` 或具体服务缺失说明。 */
  reason: z.string().optional(),
  operationId: z.string().optional(),
});

/**
 * 记录列表行（design §8.6 列表字段；design §11.3）：模型给出的 `null` 表示该行未携带该字段，
 * 不从最终结果倒推；`legacy` 标记旧版本记录。`toolArgsSummary`／`requestReason` 在写入时裁到 `SUMMARY_WRITE_CHARS`。
 */
export const traceRecordListRowSchema = z.object({
  approvalId: z.string(),
  sessionId: z.string().nullable(),
  toolName: z.string().nullable(),
  /** 待审动作摘要（命令原文或参数摘要），写入时裁到 240 字符；旧记录缺席。 */
  toolArgsSummary: z.string().nullable().optional(),
  /** 执行助手提交的申请理由，写入时同样裁剪；旧记录缺席。 */
  requestReason: z.string().nullable().optional(),
  origin: z.string().nullable(),
  escalation: z.string().nullable(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  queueMs: z.number().nullable(),
  assembleMs: z.number().nullable().optional(),
  reviewMs: z.number().nullable(),
  toolMs: z.number().nullable().optional(),
  humanWaitMs: z.number().nullable(),
  finalOutcome: z.string().nullable(),
  decisionSource: z.string().nullable(),
  modelOutcome: z.string().nullable(),
  actualProvider: z.string().nullable().optional(),
  actualModel: z.string().nullable(),
  effort: z.string().nullable(),
  risk: z.string().nullable(),
  riskSource: z.string().nullable(),
  authorization: z.string().nullable(),
  authorizationSource: z.string().nullable(),
  failureCategory: z.string().nullable(),
  failureCode: z.string().nullable().optional(),
  /** 实际模型调用总次数（含工具续推与压缩调用）；旧记录为 null 或缺席。 */
  modelCalls: z.number().int().nonnegative().nullable().optional(),
  /** 分项计数：外层尝试、同次尝试内的格式修复（≤1）、限流短退避（≤2）；只作归因，不相加当总数。 */
  attempts: z.number().int().nonnegative().nullable().optional(),
  formatRepairs: z.number().int().nonnegative().nullable().optional(),
  rateLimitRetries: z.number().int().nonnegative().nullable().optional(),
  rateLimitWaitMs: z.number().int().nonnegative().nullable().optional(),
  /** 调度任务键（根会话 id；直接传入缺根绑定时防御性回退自身会话 id 并在 notes 记 `root-unresolved`）。 */
  taskKey: z.string().nullable().optional(),
  /** 委派子代理申请时的紧凑标签；普通会话为 null。 */
  subagentLabel: z.string().nullable().optional(),
  /** 决定出自哪种规则（设计 §10.5）：guard 表示点名核对；旧记录没有该字段时为 null。 */
  decisionRuleKind: z.string().nullable(),
  /** 该审批有未持久化内容（重启会丢）。 */
  unpersisted: z.boolean(),
  legacy: z.boolean().optional(),
  /** 记录归属标识（design §8.4、§8.5）：记录所在子会话、父会话与根会话；旧记录缺席。 */
  recordSessionId: z.string().nullable().optional(),
  rootSessionId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
});

/**
 * `traceRecords` 结果：读取失败与部分可读分开，不用空列表冒充读取成功。
 *
 * 读取完整度三态：`readState` 为 `complete`（整文件读到且无损坏，某行缺最终结果即确认未记录）、
 * `partial`（读到但有损坏行或末行不全，缺最终结果只能说无法确认）或 `unreadable`（整文件读不到）。
 * `damagedLines`／`tornLastLine` 只在前两态在场：前者是本次读取跳过的解析失败行数（含末行撕裂的残迹），
 * 后者表示文件没有换行结尾。参数非法的回退与运行时未接入时不带 `readState`，按 `status` 推导。
 */
export const traceRecordsResultSchema = z.object({
  status: z.enum(['ok', 'partial', 'failed']),
  records: z.array(traceRecordListRowSchema),
  hasUnpersisted: z.boolean(),
  reason: z.string().optional(),
  degraded: z.string().optional(),
  readState: z.enum(['complete', 'partial', 'unreadable']).optional(),
  damagedLines: z.number().int().nonnegative().optional(),
  tornLastLine: z.boolean().optional(),
  /** 分页读取：还有更早记录、下一页短游标；旧版结果不带时按没有更多处理。 */
  hasMore: z.boolean().optional(),
  cursor: z.string().nullable().optional(),
});

/**
 * 审查流在请求结束后的退出状态（design §8.4、§7.4）：未确认退出与事后确认退出分开记录。
 */
export const streamExitSchema = z.object({
  status: z.enum(['unconfirmed', 'exited-late']),
  waitedMs: z.number().optional(),
  error: z.string().optional(),
  /** 登记时的退出路径（design §7.4）：只有 window-elapsed / unavailable；stop-unconfirmed 不是 exitPath。 */
  exitPath: z.enum(['window-elapsed', 'unavailable']).optional(),
  /** stream.wait 的等待结果：pending、unconfirmed、unavailable 或迟到退出后的 returned/completed/rejected。 */
  waitResult: z.enum(['pending', 'unconfirmed', 'unavailable', 'returned', 'completed', 'rejected']).optional(),
  /** 结算后丢弃的迟到块计数（至多 1，纯观测；design §8.4）。 */
  lateChunksDropped: z.number().int().min(0).max(1).optional(),
  /** 执行位是否已归还；残留登记后为 true（design §7.4）。 */
  slotReleased: z.boolean().optional(),
});

/**
 * 调查残留三态（design §7.4、§8.4）：`exited-late` 已确认退出（停止阶段直接确认或再核期间确认）；
 * `residual` 复核时仍存活；`unconfirmed` 无法核实（Windows 快照失败没有可核 PID 集合、探测报错或没有退出路径）。
 * 追踪到期的条目 `status` 保持 `unconfirmed` 并带 `tracking: 'expired'`（已停止追踪，仍未确认退出）。
 */
export const investigationStopDetailSchema = z.looseObject({
  tool: z.string().optional(),
  reason: z.string().optional(),
  method: z.string().optional(),
  direct: z.string().optional(),
  descendants: z.string().optional(),
  /** 停止核对的结局（design §4.5）；只在实际核对过或确认根进程已退出时出现，取值是闭集。 */
  outcome: z.enum(['exited', 'still-running', 'untracked-descendant', 'identity-unverified', 'permission-denied', 'recheck-failed', 'pid-reused', 'root-exited', 'unverified']).optional(),
  waitedMs: z.number().optional(),
  exitCode: z.number().optional(),
  pids: z.array(z.number().int()).optional(),
  /** 三态（design §7.4）。 */
  status: z.enum(['residual', 'unconfirmed', 'exited-late']).optional(),
  /** 追踪到期标记：只在时限内不能确认退出、已停止追踪的条目上出现。 */
  tracking: z.literal('expired').optional(),
  /** 已复核次数。 */
  checks: z.number().int().nonnegative().optional(),
  /** 审批位是否已归还。 */
  slotReleased: z.boolean().optional(),
});

/** 调查停止核对的汇总（design §8.4）：`unconfirmed` 是窗口耗尽后未知的项数，`residual` 是窗口内仍占位的项数。 */
export const investigationStopSchema = z.looseObject({
  occurrences: z.number().optional(),
  unconfirmed: z.number().optional(),
  residual: z.number().optional(),
  waitedMs: z.number().optional(),
  details: z.array(investigationStopDetailSchema).optional(),
  detailsOmitted: z.number().optional(),
});

/**
 * 转人工前自动阶段的故障/超时事实（design §8.4「转人工前的事实」、§10.5）：固定当时的失败类别、阶段、
 * 失败码与适用的定位事实，随结算行保存；模型拒绝时没有这份事实。不进入清单就会在 RPC 边界被剥掉。
 */
export const reviewFailureSchema = z.object({
  failureCategory: z.string(),
  failureStage: z.string(),
  failureCode: z.string().optional(),
  limit: limitFactSchema.nullable().optional(),
});

/**
 * 专项规则命中事实（design §8.4「专项规则命中事实」、§5.3）：只在 decisionRuleKind='hard' 的结算行保存，
 * 取自判定器的同一组事实（规则名、形态码、命中命令所在的参数键路径、包装层数），不含命令正文。
 * 不进入清单就会在 RPC 边界被剥掉。
 */
export const ruleHitSchema = z.object({
  rule: z.string(),
  form: z.string(),
  key: z.string(),
  wrapDepth: z.number(),
});

/** 记录详情（design §8.6）：列表字段＋阶段、上下文、路由、用量与写出状态。 */
export const traceRecordDetailSchema = traceRecordListRowSchema.extend({
  /** 端口故障码：与失败类别分开，供定位到具体恢复条件。 */
  failureCode: z.string().nullable().optional(),
  /** 专项规则命中事实（design §8.4、§5.3）：详情「判断理由」据它按界面语言组句。 */
  ruleHit: ruleHitSchema.nullable().optional(),
  /** 审查流在请求结束后的退出状态（design §8.4）：未确认退出与事后确认退出分开记录。 */
  streamExit: streamExitSchema.nullable().optional(),
  /** 残留更新行的进程唯一标识（design §7.4、§8.4）：摄取端按它与事件种类去重。 */
  residualId: z.string().nullable().optional(),
  /** 本次故障的定位事实：字段、当时上限（含单位）、用量、来源与缺失项。 */
  limit: limitFactSchema.nullable().optional(),
  /** 转人工前自动阶段的故障/超时事实（design §8.4）：与最终结果的故障分列；模型拒绝转人工时为空。 */
  reviewFailure: reviewFailureSchema.nullable().optional(),
  preset: z.string().nullable().optional(),
  delegationDepth: z.number().nullable().optional(),
  stage: z.string().nullable().optional(),
  stages: z.array(z.object({ stage: z.string(), startedAt: z.number(), endedAt: z.number(), ms: z.number() })).optional(),
  attempts: z.number().nullable().optional(),
  /** 实际模型调用次数与其中用于压缩的次数（需求 §6.4.6、§6.6），与尝试次数分开。 */
  modelCalls: z.number().nullable().optional(),
  compressionCalls: z.number().nullable().optional(),
  /**
   * 审查内语义压缩的步骤与来源映射（design §6.5）：只有实际压缩调用时出现；不含摘要正文。
   * 对象内步骤字段随实现演进，按 looseObject 透传，避免新增字段时详情读取整体失败。
   */
  compression: z.looseObject({
    label: z.string().optional(),
    calls: z.array(z.looseObject({})).optional(),
    summaries: z.array(z.looseObject({})).optional(),
  }).nullable().optional(),
  failureStage: z.string().nullable().optional(),
  /** 模型给出的范围与事实（design §5.5、§10.5）：只在模型填写时出现，旧记录或没有填写时缺失。 */
  missingScope: z.string().nullable().optional(),
  unverifiedFact: z.union([z.string(), z.array(unverifiedFactSchema)]).nullable().optional(),
  rationale: z.string().nullable().optional(),
  rationaleSource: z.string().nullable().optional(),
  /** 规则原因句（设计 §10.5）：决定出自规则时与通知同一句；模型实报理由仍在 rationale。 */
  decisionReason: z.string().nullable().optional(),
  requestedProvider: z.string().nullable().optional(),
  requestedModel: z.string().nullable().optional(),
  actualProvider: z.string().nullable().optional(),
  routeLayer: z.string().nullable().optional(),
  fallbackReason: z.string().nullable().optional(),
  /** 路由来源标签（design §8.4）。 */
  modelSource: z.string().nullable().optional(),
  /** 回退恢复条件键（design §8.4、§7.4）：未确认模型流确认退出或宿主重启后自动恢复原选择。 */
  fallbackRecovery: z.string().nullable().optional(),
  /** 理由被裁剪（design §8.4、§6.4）：只保存了部分判断理由。 */
  rationaleTruncated: z.boolean().nullable().optional(),
  /** 审批获准后宿主处理工具的执行耗时（design §8.4、§7.3；D9 只在 allowed-once 时估算）。 */
  executionTimeMs: z.number().nullable().optional(),
  contextSources: z.unknown().optional(),
  contextOmissions: z.unknown().optional(),
  /**
   * 材料缺口：补读的结构化说明（文件不存在、空文件、跳过原因、读取失败）与材料读取失败清单；
   * 默认记录即可解释会改变判断的资料为何没取得，不依赖全文采集。
   */
  contextGaps: z.object({
    notes: z.array(z.looseObject({ key: z.string(), code: z.string().optional(), detail: z.string().optional() })).optional(),
    readFailures: z.array(z.looseObject({ kind: z.string().optional(), role: z.string().optional(), reason: z.string().optional() })).optional(),
  }).optional(),
  usedSummary: z.string().nullable().optional(),
  pendingInputs: z.unknown().optional(),
  /**
   * 调查摘要（design §8.4）：工具轮次与逐次调用原样透传，停止核对汇总按三态结构校验。
   * 逐次调用的 `code` 是稳定码（如达到未知残留上限被拒的 `PROCESS_RESIDUAL_LIMIT`——工具返回码而不是调查结果），
   * 码集随工具演进，这里不设闭集校验，避免新增稳定码时详情读取整体失败。
   */
  investigation: z.looseObject({ stop: investigationStopSchema.optional() }).optional(),
  estimatedInput: z.unknown().optional(),
  usage: z.unknown().optional(),
  finishReason: z.string().nullable().optional(),
  truncated: z.boolean().nullable().optional(),
  providerWaitMs: z.number().nullable().optional(),
  capture: z.string().nullable().optional(),
  persisted: z.boolean().nullable().optional(),
  writeError: z.string().nullable().optional(),
  recordedAt: z.number().nullable().optional(),
  schemaVersion: z.number().nullable().optional(),
  cwd: z.string().nullable().optional(),
  cwdKnown: z.boolean().nullable().optional(),
  /** 本次审查读到的 `reviewer.allowShareReads`（design §8.4）：两种设置都记，配置读不到时为 null；不进入清单就会在 RPC 边界被剥掉。 */
  shareReads: z.boolean().nullable().optional(),
  requestReason: z.string().nullable().optional(),
  toolArgsSummary: z.string().nullable().optional(),
  /** 脱敏后的完整命令/操作参数；截断时 toolArgsTruncated=true；capture=off 不出现。 */
  toolArgsFull: z.string().nullable().optional(),
  toolArgsTruncated: z.boolean().nullable().optional(),
  actionKind: z.enum(['command', 'program', 'arguments', 'none']).nullable().optional(),
  callId: z.string().nullable().optional(),
  reviewId: z.string().nullable().optional(),
  /** 仅当写入时 `capture=full` 且实际取得时在场（design §8.5）。 */
  prompt: z.string().optional(),
  input: z.string().optional(),
  reasoning: z.string().optional(),
  output: z.string().optional(),
});

/**
 * `traceRecord` 结果：状态闭集把「确认缺失」与「读取失败」分开。
 *
 * 读取完整度三态与 `traceRecords` 相同。`missing` 只在 `record` 在场时给出，列该审批里缺席、
 * 且因读取不完整而无法确认是否记过的部分（`review`／`settle`）；`complete` 下恒为空——此时缺结算行
 * 就是确认未记录。`not-found`（整文件读到且无损坏）与参数非法的回退保持原形态，不带这些字段。
 */
export const traceRecordResultSchema = z.object({
  status: z.enum(['ok', 'partial', 'failed', 'not-found']),
  record: traceRecordDetailSchema.nullable(),
  reason: z.string().optional(),
  degraded: z.string().optional(),
  readState: z.enum(['complete', 'partial', 'unreadable']).optional(),
  damagedLines: z.number().int().nonnegative().optional(),
  tornLastLine: z.boolean().optional(),
  missing: z.array(z.enum(['review', 'settle'])).optional(),
  /** 指针行详情读子会话文件时带回的来源会话 id（design §8.5）；非指针记录不出现。 */
  recordSessionId: z.string().optional(),
  /** 长字段描述符（design §8.4）：只用于首段预览，续读按字段版本与起始位置取下一段。 */
  fields: z.array(z.object({
    field: z.string(),
    version: z.string(),
    totalChars: z.number().int().nonnegative(),
    previewChars: z.number().int().nonnegative(),
    savedPart: z.boolean(),
    unknownComplete: z.boolean(),
  })).optional(),
  /** 长字段续读结果的一段连续已出口处理文本；失败或已到末尾时为 null/缺省。 */
  segment: z.object({
    field: z.string(),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative(),
    text: z.string(),
    totalChars: z.number().int().nonnegative(),
    complete: z.boolean(),
    version: z.string(),
    savedPart: z.boolean(),
    unknownComplete: z.boolean(),
  }).nullable().optional(),
  fieldState: z.enum(['more', 'complete', 'saved-part', 'unknown-complete', 'removed', 'no-permission']).optional(),
  permissionDenied: z.boolean().optional(),
});

/**
 * 组装一个端点的参数声明。网关把载荷里的 `args` 对象按 `wire` 名字逐字段对应，
 * 因此这里直接列出字段，不再包一层 `args`。
 * @param {object[]} [fields]
 * @returns {object[]}
 */
function params(fields) {
  return (fields ?? []).map(({ name, schema, optional }) => ({
    name,
    wire: name,
    source: 'json',
    ...(optional === true ? { acceptsUndefined: true } : {}),
    codec: { mode: 'strict', typeSymbol: `dsh-approve-for-me/types#${name}`, create: () => schema },
  }));
}

/** 结果 codec。 */
const resultOf = (typeSymbol, schema) => ({
  mode: 'strict',
  typeSymbol: `dsh-approve-for-me/types#${typeSymbol}`,
  create: () => schema,
});

/** 每条 invocation 的公共外壳。 */
const invocationOf = (method, parameters, typeSymbol, schema) => ({
  id: `dsh-approve-for-me#approveForMe/${method}`,
  service: 'approveForMe',
  namespace: 'approveForMe',
  method,
  invocation: { kind: 'direct' },
  parameters,
  result: resultOf(typeSymbol, schema),
});

export const TYPERT = {
  package: 'dsh-approve-for-me',
  face: 'host',
  schemas: [
    { name: 'GetStateResult', create: () => getStateResultSchema },
    { name: 'ModelIssue', create: () => modelIssueSchema },
    { name: 'SetSessionModelResult', create: () => setSessionModelResultSchema },
    { name: 'SetUiLanguageResult', create: () => setUiLanguageResultSchema },
    { name: 'ModelEfforts', create: () => modelEffortsResultSchema },
    { name: 'ModelCatalog', create: () => modelCatalogResultSchema },
    { name: 'PendingState', create: () => pendingStateResultSchema },
    { name: 'PendingCommandResult', create: () => pendingCommandResultSchema },
    { name: 'AnswerPendingResult', create: () => answerPendingResultSchema },
    { name: 'PendingSessionsResult', create: () => pendingSessionsResultSchema },
    { name: 'PresetCatalog', create: () => presetCatalogResultSchema },
    { name: 'PresetRepairResult', create: () => presetRepairResultSchema },
    { name: 'TraceRecordsResult', create: () => traceRecordsResultSchema },
    { name: 'TraceRecordResult', create: () => traceRecordResultSchema },
  ],
  invocations: [
    invocationOf('getState', params([{ name: 'sessionId', schema: z.string() }]), 'GetStateResult', getStateResultSchema),
    invocationOf('setSessionModel', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'model', schema: z.string().nullable() },
      { name: 'effort', schema: z.string(), optional: true },
    ]), 'SetSessionModelResult', setSessionModelResultSchema),
    invocationOf('setUiLanguage', params([
      { name: 'language', schema: z.string() },
    ]), 'SetUiLanguageResult', setUiLanguageResultSchema),
    invocationOf('modelEfforts', params([{ name: 'provider', schema: z.string() }, { name: 'model', schema: z.string() }]), 'ModelEfforts', modelEffortsResultSchema),
    invocationOf('modelCatalog', params([]), 'ModelCatalog', modelCatalogResultSchema),
    invocationOf('pendingState', params([{ name: 'sessionId', schema: z.string() }]), 'PendingState', pendingStateResultSchema),
    invocationOf('pendingCommand', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'approvalId', schema: z.string() },
    ]), 'PendingCommandResult', pendingCommandResultSchema),
    invocationOf('answerPending', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'approvalId', schema: z.string() },
      { name: 'outcome', schema: z.enum(['allowed-once', 'rejected']) },
    ]), 'AnswerPendingResult', answerPendingResultSchema),
    invocationOf('pendingSessions', params([{ name: 'sessionIds', schema: z.array(z.string()) }]), 'PendingSessionsResult', pendingSessionsResultSchema),
    invocationOf('presetCatalog', params([]), 'PresetCatalog', presetCatalogResultSchema),
    invocationOf('presetRepairState', params([]), 'PresetRepairResult', presetRepairResultSchema),
    invocationOf('presetRepairPreview', params([{ name: 'pageId', schema: z.string() }]), 'PresetRepairResult', presetRepairResultSchema),
    invocationOf('presetRepairConfirm', params([
      { name: 'pageId', schema: z.string() },
      { name: 'operationId', schema: z.string() },
    ]), 'PresetRepairResult', presetRepairResultSchema),
    invocationOf('presetRepairCancel', params([
      { name: 'pageId', schema: z.string() },
      { name: 'operationId', schema: z.string(), optional: true },
    ]), 'PresetRepairResult', presetRepairResultSchema),
    invocationOf('traceRecords', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'cursor', schema: z.string(), optional: true },
    ]), 'TraceRecordsResult', traceRecordsResultSchema),
    invocationOf('traceRecord', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'approvalId', schema: z.string() },
      { name: 'field', schema: z.string(), optional: true },
      { name: 'offset', schema: z.number().int().nonnegative(), optional: true },
      { name: 'version', schema: z.string(), optional: true },
    ]), 'TraceRecordResult', traceRecordResultSchema),
  ],
  model: {
    services: [
      {
        key: 'approveForMe',
        exportName: 'ApproveForMeService',
        description: 'Read and write the per-session reviewer model, approval cards and review records.',
        summary: 'Automatic approval control plane for the web client.',
        tags: [],
        jsDoc:
          '/**\n * Control-plane RPC for automatic approval: reviewer model selection, pending approval cards, one-shot human answers and review records.\n */',
        members: [
          {
            kind: 'method',
            name: 'getState',
            signature: '@Remote("getState") getState(args: { sessionId: string }): Promise<GetStateResult>',
            summary: 'Read the effective reviewer model, its layer and model diagnostics for one session.',
            jsDoc:
              '/**\n * Read one session reviewer model state.\n * @param args - session id.\n * @returns session value, the delegated root explicit choice (rootChoiceModel/rootChoiceEffort, only for a subagent session whose root has an explicit choice and that has no own choice), global default, the effective layer, modelIssues rows (scope/ruleProvider/ruleModel/configured/reason/effectiveLayer/effectiveModel), storeCorrupt for a corrupt local selection file, the global takeover state (`takeover`: active/blocked/reason from config health), the host platform (`platform`) used for the non-Windows network-share limit, and the trace view switches. `configSources` carries the per-field source labels of the settings page from the configuration layers (keys are field paths, values are the source enum; null means the configuration layers could not be read, a missing key means unknown). `triggerPresets` carries the effective-layer takeover list with the host preset catalog snapshot (design 10.2: the settings page warns in yellow only when the effective list contains the official `auto`; `readable=false` means the catalog could not be read and the client must not guess). `effective` is resolved by the same route function the approval path uses (five sources: session choice, delegated root explicit choice, execution-model rules, global default, execution model; including the in-process tool-support table): when the selected route is skipped, the row that explains the fallback carries the actual receiver and reason, so the page never names a route the approval will not call. `blockedBy="official-auto"` means the session (or its root) is on the host official auto preset and the control stays hidden. A degraded config read reports configError instead of throwing. `executionModel`/`executionModelSource` carry the session execution model the approval route follows when no agent exists yet (before the first message): request-header/agent-options, session-selection (host 0.3.0 modelSelection projection), host-default, or null.\n */',
          },
          {
            kind: 'method',
            name: 'setSessionModel',
            signature: '@Remote("setSessionModel") setSessionModel(args: { sessionId: string; model: string | null; effort?: string }): SetSessionModelResult',
            summary: 'Set or clear the per-session reviewer model and its reasoning effort.',
            jsDoc:
              '/**\n * Set or clear the per-session reviewer model (only the file carrier is written; no host session event).\n * @param args - session id, model reference (null clears), optional effort.\n * @returns `{ ok }`, `{ ok: true, backupFile }` when a corrupt selection file was backed up (plus `lostSessions` for sessions that still need re-selection), or `{ ok: false, error }` with a stable code.\n */',
          },
          {
            kind: 'method',
            name: 'setUiLanguage',
            signature: '@Remote("setUiLanguage") setUiLanguage(args: { language: string }): SetUiLanguageResult',
            summary: 'Report the resolved DSH interface language (zh/en) so plugin-authored texts follow it when language.ui is auto.',
            jsDoc:
              '/**\n * Report the resolved interface language chosen by the client (design §10.3). Used only when `language.ui` is `auto`: the last report wins, no report falls back to `zh`. Explicit `zh`/`en` in settings always wins. Idempotent; values other than `zh`/`en` return `invalid` and are ignored.\n * @param args - `language`: `zh` or `en`.\n * @returns `{ status: "ok" }` or `{ status: "invalid" }`.\n */',
          },
          {
            kind: 'method',
            name: 'modelEfforts',
            signature: '@Remote("modelEfforts") modelEfforts(args: { provider: string; model: string }): ModelEfforts',
            summary: 'List the reasoning efforts one model supports.',
            jsDoc: '/**\n * List one model reasoning efforts for the effort dropdown.\n * @param args - provider and model id.\n * @returns supported efforts and the model default effort; read failure returns empty values.\n */',
          },
          {
            kind: 'method',
            name: 'modelCatalog',
            signature: '@Remote("modelCatalog") modelCatalog(args: {}): ModelCatalog',
            summary: 'List selectable reviewer models grouped by provider.',
            jsDoc: '/**\n * List selectable models grouped by provider.\n * @returns providers with their models; read failure returns an empty catalog.\n */',
          },
          {
            kind: 'method',
            name: 'pendingState',
            signature: '@Remote("pendingState") pendingState(args: { sessionId: string }): PendingState',
            summary: 'List the in-flight auto-approval cards of one session.',
            jsDoc:
              '/**\n * List the in-flight auto-approval cards of one session.\n * @param args - session id.\n * @returns status ok/failed (runtime unavailable reports failed, never a fake empty success), a server revision, and entries with approvalId for answering, stage, cause (deny/error/timeout/queue-timeout/queue-full/assemble-timeout; 旧记录回读按原值), the action kind (command/program/arguments/none), the action preview or argument summary in command (2048-byte preview for command/program, empty when there is no displayable text), commandDigest (sha256 digest identifier of the full action text, null when no text so the client shows no expand control) and commandBytes (full text size in bytes), escalation reason, a per-phase real deadline (deadlineKind review/queue/human, null when unknown; `queue` is the fixed 180 s queue wait, the client shows no seconds for it) and answerable flag, the bound receiver `model` (null before the route resolves) with `effort` (null or empty = automatic), `queueAhead` (requests ahead in FIFO plus same-task reviews holding the task slot; null when not queued), optional limit and failureCode (this failure locating facts and port code, same source and value as traceRecord; `provider-rate-limited` after 429 backoff is exhausted), and optional conclusion (structured model risk/authorization/rationale plus model-given missingScope/unverifiedFact and legacy scope/unverifiedFact/continueFrom when present). During review the countdown is the review budget; after handoff it is the human wait. Material-fixed state is a record field (traceRecord), not a card field.\n */',
          },
          {
            kind: 'method',
            name: 'pendingCommand',
            signature: '@Remote("pendingCommand") pendingCommand(sessionId: string, approvalId: string): PendingCommandResult',
            summary: 'Read the full action text of one card (preview stays in pendingState); not-found outside the 30-second grace.',
            jsDoc:
              '/**\n * Return the complete action text of one approval card and its digest identifier (design 10.1, 10.4). The same-session pending approval returns ok while still open and for 30 seconds after settlement (counted from settlement, not from a client retraction); afterwards, an unknown approval, a no-text approval, or another session returns not-found. An empty string is never treated as the full action.\n * @param sessionId - session id owning the card.\n * @param approvalId - the approvalId from a pendingState entry.\n * @returns status ok with command/commandDigest/commandBytes, not-found (no full text available), or failed when the runtime is unavailable.\n */',
          },
          {
            kind: 'method',
            name: 'answerPending',
            signature: '@Remote("answerPending") answerPending(sessionId: string, approvalId: string, outcome: "allowed-once" | "rejected"): AnswerPendingResult',
            summary: 'Answer one pending approval from the card; late answers are no-pending.',
            jsDoc:
              '/**\n * Answer one waiting approval. The receive time is recorded with the monotonic clock inside the runtime; the answer races review, cancellation and deadlines through the single settlement token.\n * @param sessionId - session id.\n * @param approvalId - the approvalId from a pendingState entry.\n * @param outcome - the human outcome.\n * @returns answered, no-pending (settled/unknown/late), not-answerable, or failed when the runtime is unavailable.\n */',
          },
          {
            kind: 'method',
            name: 'pendingSessions',
            signature: '@Remote("pendingSessions") pendingSessions(args: { sessionIds: string[] }): PendingSessionsResult',
            summary: 'Report which sessions still have an answerable approval card.',
            jsDoc:
              '/**\n * Report per-session answerability for the host pending interaction marker.\n * @param args - visible session ids.\n * @returns status/revision and `{ sessionId, actionable, revision }` rows; a read failure reports failed and marks nothing.\n */',
          },
          {
            kind: 'method',
            name: 'presetCatalog',
            signature: '@Remote("presetCatalog") presetCatalog(args: {}): PresetCatalog',
            summary: 'List host permission presets and the configured takeover preset ids.',
            jsDoc: '/**\n * List host permission presets for the takeover preset multi-select.\n * @returns display rows (each with `isAuto`; the official `auto` is never offered as a new choice but stays visible when already in the list) and the configured ids (unknown configured ids are kept and shown, not fabricated).\n */',
          },
          {
            kind: 'method',
            name: 'presetRepairState',
            signature: '@Remote("presetRepairState") presetRepairState(args: {}): Promise<PresetRepairResult>',
            summary: 'Read whether Auto approval is missing and whether this local page may add it.',
            jsDoc: '/**\n * Read the safe repair status without writing.\n * @returns the requirement copy status, profile name when confirmed, and no local paths or raw config.\n */',
          },
          {
            kind: 'method',
            name: 'presetRepairPreview',
            signature: '@Remote("presetRepairPreview") presetRepairPreview(args: { pageId: string }): Promise<PresetRepairResult>',
            summary: 'Check local state and sessions, then stage one short-lived addition preview.',
            jsDoc: '/**\n * Start one explicit repair check.\n * @param args - page-generated random correlation value.\n * @returns preview status with a short-lived unpredictable operation id, or a rejection status.\n */',
          },
          {
            kind: 'method',
            name: 'presetRepairConfirm',
            signature: '@Remote("presetRepairConfirm") presetRepairConfirm(args: { pageId: string; operationId: string }): Promise<PresetRepairResult>',
            summary: 'Claim one preview and append the missing host preset declaration.',
            jsDoc: '/**\n * Confirm one staged preview; only the two ids cross the wire.\n * @param args - page correlation value and server operation id.\n * @returns the actual added/unchanged/unknown result; never a second write.\n */',
          },
          {
            kind: 'method',
            name: 'presetRepairCancel',
            signature: '@Remote("presetRepairCancel") presetRepairCancel(args: { pageId: string; operationId?: string }): Promise<PresetRepairResult>',
            summary: 'Revoke this page staged preview; never writes configuration.',
            jsDoc: '/**\n * Revoke one page preview.\n * @param args - page correlation value and optional operation id.\n * @returns cancelled status.\n */',
          },
          {
            kind: 'method',
            name: 'traceRecords',
            signature: '@Remote("traceRecords") traceRecords(args: { sessionId: string; cursor?: string }): TraceRecordsResult',
            summary: 'List one session review and settle records merged by approvalId, one bounded page at a time.',
            jsDoc:
              '/**\n * List one session review and settle records merged by approvalId (list fields only), one bounded page at a time starting with the most recent records.\n * @param args - session id and an optional opaque cursor from the previous page.\n * @returns status ok/partial/failed (a first read failure is never an empty success), merged rows, hasUnpersisted for rows lost on restart, hasMore/cursor for earlier pages, and an optional degraded reason. readState is complete (file read with no damage, so a row with finalOutcome null has confirmed no final outcome recorded), partial (damaged lines or an unterminated last line, so a missing finalOutcome can only be reported as unconfirmable) or unreadable (file could not be read); damagedLines (count of skipped unparsable lines, including a torn residue) and tornLastLine exist only for the first two. The field is absent on the invalid-session fallback. The cursor is bound to the caller, session, file generation and frozen upper bound; writes during browsing do not move earlier page boundaries. Details are fetched per approval via traceRecord.\n */',
          },
          {
            kind: 'method',
            name: 'traceRecord',
            signature: '@Remote("traceRecord") traceRecord(args: { sessionId: string; approvalId: string; field?: string; offset?: number; version?: string }): TraceRecordResult',
            summary: 'Read one approval merged detail by approvalId, or continue one long field by field version and start offset.',
            jsDoc:
              '/**\n * Read one approval merged detail by approvalId, with long fields reduced to a bounded preview and continue descriptors; pass field, offset and version to read the next bounded segment of the same processed field text.\n * @param args - session id, approvalId from a traceRecords row, and optional field continuation parameters.\n * @returns status ok/partial/failed/not-found; a confirmed absent record is not-found with record null, read failure is failed with reason, partial means the file is partly corrupt (incompleteness never confirms absence). readState is complete/partial/unreadable as for traceRecords, with damagedLines and tornLastLine only for the first two; when record is present, missing lists the parts of this approval that are absent and cannot be confirmed as never recorded because the read was incomplete (review/settle; always empty when complete, so finalOutcome null then means confirmed not recorded). not-found and the invalid-arguments fallback keep their original shape without these fields. record.capture is the capture tier at write time (off/summary/full), record.persisted is false when any row is unpersisted, and full-text fields exist only when capture=full captured them; long fields carry preview text plus fields descriptors (version, totalChars, previewChars, savedPart, unknownComplete). A continuation returns segment (contiguous text, nextOffset, complete, version, savedPart, unknownComplete) and fieldState; the server rechecks permission, file identity, field version and offset each time, and never regenerates missing text from notices, audit or a model. Legacy rows expose known fields only; retired fields are not projected.\n */',
          },
        ],
        types: [
          { name: 'PresetRepairResult', declaration: 'export interface PresetRepairResult { status: string; canAdd?: boolean; profile?: string; oldTableOverride?: boolean; missingReason?: "old-table" | "catalog" | "plain" | string; reason?: string; operationId?: string }' },
          { name: 'GetStateResult', declaration: 'export interface GetStateResult { found: boolean; storeCorrupt: boolean; sessionStoreState?: "none" | "set" | "unreadable" | "corrupt" | "damaged"; restoreDefault?: { layer: string; model: string } | null; fallbackReason?: string; sessionModel: string | null; sessionEffort: string; rootChoiceModel: string | null; rootChoiceEffort: string; globalDefault: string; globalEffort: string; modelIssues: ModelIssue[]; effective: string; effectiveEffort: string; layer: string; preset: string | null; active: boolean; blockedBy: "config-blocked" | "mode-off" | "preset-unknown" | "preset-not-listed" | "root-not-takeover" | "subagents-skip" | "subagents-unknown" | "official-auto" | null; takeover: { active: boolean; blocked: boolean; reason: "config-blocked" | null }; configHealth?: ConfigHealth | null; executionModel?: { provider: string; model: string } | null; executionModelSource?: "request-header" | "agent-options" | "session-selection" | "host-default" | null; platform: string; savedAutoListed?: boolean; currentOfficialAuto?: boolean; triggerPresets?: TriggerPresets | null; trace: { capture: string; ownView: boolean; turnSummary: boolean }; configError?: string; configSources?: ConfigSources | null; configEffective?: Record<string, unknown>; concurrency?: ConcurrencyView; delivery?: DeliveryView; install?: InstallView }' },
          { name: 'ConfigSourceValue', declaration: 'export type ConfigSourceValue = "plugin-default" | "host-config" | "user-setting" | "session-setting" | "unknown"' },
          { name: 'ConfigSources', declaration: 'export type ConfigSources = Record<string, ConfigSourceValue | null>' },
          { name: 'ConfigHealth', declaration: 'export interface ConfigHealth { status?: string; takeover: "active" | "blocked"; reason?: string; detail?: string }' },
          { name: 'SuspendedRoute', declaration: 'export interface SuspendedRoute { provider: string; model: string; unconfirmedOutstanding: number }' },
          { name: 'HoldReason', declaration: 'export type HoldReason = "model-wait" | "investigation" | "host-read" | "other-work"' },
          { name: 'ReasonCounts', declaration: 'export interface ReasonCounts { "model-wait"?: number; investigation?: number; "host-read"?: number; "other-work"?: number }' },
          { name: 'ReservedSlot', declaration: 'export interface ReservedSlot { provider: string; model: string; count: number; reasonCounts?: ReasonCounts; admittedCap?: number }' },
          { name: 'ConcurrencyView', declaration: 'export interface ConcurrencyView { max?: number | null; perTask?: number; models?: { provider: string; model: string; max: number }[]; running?: number; queued?: number; unconfirmedStreams: number; unconfirmedStreamsOverflowed: number; routeSuspended: SuspendedRoute[]; reservedSlots: ReservedSlot[]; globalReserved?: number; capMax?: { provider: string; model: string; capMax: number }[]; capMaxSource?: "registry" | "derived"; streamSuspendThreshold: number }' },
          { name: 'DeliveryEvent', declaration: 'export interface DeliveryEvent { eventId: string; residualId: string; eventKind: string; recordDone: boolean; auditDone: boolean; writingOutlets: ("record" | "audit")[] }' },
          { name: 'DeliveryFailure', declaration: 'export interface DeliveryFailure { eventId: string; residualId: string; outlet: "record" | "audit" | "audit-file"; state: "failed" | "uncertain"; attempts: number; lastError: string; path?: string; operation?: "append" | "rotate" | "delete" }' },
          { name: 'FileWriter', declaration: 'export interface FileWriter { path: string; headOperation: "append" | "rotate" | "delete"; queued: number }' },
          { name: 'RecordLostItem', declaration: 'export interface RecordLostItem { sessionId: string; reviewId: string; approvalId: string; kind: string; missing: string[]; bytes: number }' },
          { name: 'RecordBufferView', declaration: 'export interface RecordBufferView { rows: number; bytes: number; maxRows: number; maxBytes: number; reservedRows: number; reservedBytes: number; uncertain: number; pendingWriters: number; dropped: { detail: number; stage: number; base: number }; lost: RecordLostItem[]; lostOverflowed: number }' },
          { name: 'DeliveryView', declaration: 'export interface DeliveryView { events: DeliveryEvent[]; failures: DeliveryFailure[]; failureOverflowed: number; fileWriters: FileWriter[]; records?: RecordBufferView }' },
          { name: 'PendingReview', declaration: 'export interface PendingReview { reservationId: string; callKey: string | null; reviewId: string; attempt?: number; approvalId: string; sessionId?: string | null; recordKey?: string | null; route: { provider: string; model: string }; status: "reserved"; holdReasons?: HoldReason[]; admittedCap?: number; residualId: string | null }' },
          { name: 'ResidualEntry', declaration: 'export interface ResidualEntry { kind: string; residualId?: string; approvalId?: string; sessionId?: string; route?: { provider: string; model: string }; status?: string; exitPath?: "window-elapsed" | "unavailable"; waitResult?: "pending" | "unconfirmed" | "unavailable" | "returned" | "completed" | "rejected"; waitedMs?: number; error?: string; lateChunksDropped?: number; holdsSlot?: boolean; slotReleased?: boolean; stopUnconfirmed?: boolean }' },
          { name: 'StopReport', declaration: 'export interface StopReport { drained?: boolean; pendingExtras?: number; auditQueued?: number; auditWriting?: number; auditFlushed?: boolean; unpersisted?: number; sessions?: number; residuals: ResidualEntry[]; unconfirmedStreams: number; reservedSlots: ReservedSlot[]; pendingReviews: PendingReview[]; residualEvents: DeliveryEvent[]; deliveryFailures: DeliveryFailure[]; failureOverflowed: number; fileWriters: FileWriter[] }' },
          { name: 'TriggerPresets', declaration: 'export interface TriggerPresets { list: string[]; readable: boolean; catalog: { names: string[]; presets: PresetRow[] } | null }' },
          { name: 'PresetRow', declaration: 'export interface PresetRow { id: string; label: string; description: string; isDefault: boolean; isAuto: boolean; sandbox?: string; approval?: string }' },
          { name: 'InstallView', declaration: 'export interface InstallView { status: string; reason?: string; detail?: string; fileService?: { status: "available" | "unavailable" | "unknown"; code?: "FS_UNAVAILABLE" }; stateFile?: { exists: boolean; corrupt?: boolean; error?: string }; probeFailed?: boolean }' },
          { name: 'ModelIssue', declaration: 'export interface ModelIssue { scope: string; ruleProvider: string | null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string }' },
          { name: 'SetSessionModelResult', declaration: 'export interface SetSessionModelResult { ok: boolean; error?: string; backupFile?: string; backupKind?: "corrupt" | "damaged"; lostSessions?: string[] }' },
          { name: 'SetUiLanguageResult', declaration: 'export interface SetUiLanguageResult { status: "ok" | "invalid" }' },
          { name: 'ModelEfforts', declaration: 'export interface ModelEfforts { efforts: { id: string }[]; defaultEffort: string }' },
          { name: 'ModelCatalog', declaration: 'export interface ModelCatalog { providers: { id: string; models: { id: string }[] }[] }' },
          { name: 'PendingState', declaration: 'export interface PendingState { status: "ok" | "failed"; revision: number; entries: PendingEntry[]; reason?: string }' },
          { name: 'PendingEntry', declaration: 'export interface PendingEntry { approvalId: string; callId: string; state: "reviewing" | "waiting-human"; stage: string; cause: string; reason: string; startedAt: number; deadlineAt: number | null; deadlineKind: "review" | "queue" | "human" | null; remainingMs?: number | null; model?: { provider: string; model: string } | null; effort?: string | null; queueAhead?: number | null; answerable: boolean; toolName: string; actionKind: "command" | "program" | "arguments" | "none"; command: string; commandDigest: string | null; commandBytes: number; escalationReason: string; cwd?: string | null; sessionCwd?: string | null; cwdKnown?: boolean; cwdSource?: string | null; updatedAt: number; limit?: LimitFact | null; failureCode?: string | null; conclusion?: Conclusion | null }' },
          { name: 'LimitFact', declaration: 'export interface LimitFact { category: string; field: string | null; fieldRow?: string; adjustable: "plugin" | "service" | "none"; value: number | null; unit: string | null; source: string | null; usage: number | null; usageUnit: string | null; missing: ("limit" | "usage")[] }' },
          { name: 'ReviewFailure', declaration: '/** design 8.4: facts of the automatic-stage failure or timeout that led to the manual handoff; absent when the model denied. */ export interface ReviewFailure { failureCategory: string; failureStage: string; failureCode?: string; limit?: LimitFact | null }' },
          { name: 'UnverifiedFact', declaration: 'export interface UnverifiedFact { role: string; kind: string; sessionId?: string; sourceRole?: string; detail?: string; permissionTarget?: boolean }' },
          { name: 'ContinueFrom', declaration: 'export interface ContinueFrom { sessionId: string; sourceRole?: string; fromSeq: number; toSeq: number }' },
          { name: 'Conclusion', declaration: 'export interface Conclusion { risk?: string | null; authorization?: string | null; rationale?: string | null; riskSource?: string | null; authorizationSource?: string | null; rationaleSource?: string | null; policyLoaded?: boolean; prohibitedScope?: string | null; scope?: string | null; revoked?: boolean; missingScope?: string | null; unverifiedFact?: string | UnverifiedFact[]; continueFrom?: ContinueFrom[] }' },
          { name: 'PendingCommandResult', declaration: 'export interface PendingCommandResult { status: "ok" | "not-found" | "failed"; approvalId: string; command: string | null; commandDigest: string | null; commandBytes: number | null; reason?: string }' },
          { name: 'AnswerPendingResult', declaration: 'export interface AnswerPendingResult { status: "answered" | "no-pending" | "not-answerable" | "failed"; late?: boolean; reason?: string }' },
          { name: 'PendingSessionsResult', declaration: 'export interface PendingSessionsResult { status: "ok" | "failed"; revision: number; entries: { sessionId: string; actionable: boolean; revision: number }[]; reason?: string }' },
          { name: 'PresetCatalog', declaration: 'export interface PresetCatalog { presets: PresetRow[]; configured: string[] }' },
          { name: 'TraceRecordsResult', declaration: 'export interface TraceRecordsResult { status: "ok" | "partial" | "failed"; records: TraceRecordRow[]; hasUnpersisted: boolean; reason?: string; degraded?: string; readState?: "complete" | "partial" | "unreadable"; damagedLines?: number; tornLastLine?: boolean; hasMore?: boolean; cursor?: string | null }' },
          { name: 'TraceRecordRow', declaration: 'export interface TraceRecordRow { approvalId: string; sessionId: string | null; toolName: string | null; toolArgsSummary?: string | null; requestReason?: string | null; origin: string | null; escalation: string | null; startedAt: number | null; endedAt: number | null; queueMs: number | null; assembleMs?: number | null; reviewMs: number | null; toolMs?: number | null; humanWaitMs: number | null; finalOutcome: string | null; decisionSource: string | null; modelOutcome: string | null; actualProvider?: string | null; actualModel: string | null; effort: string | null; risk: string | null; riskSource: string | null; authorization: string | null; authorizationSource: string | null; failureCategory: string | null; failureCode?: string | null; modelCalls?: number | null; attempts?: number | null; formatRepairs?: number | null; rateLimitRetries?: number | null; rateLimitWaitMs?: number | null; taskKey?: string | null; subagentLabel?: string | null; decisionRuleKind: string | null; unpersisted: boolean; legacy?: boolean; recordSessionId?: string | null; rootSessionId?: string | null; parentSessionId?: string | null }' },
          { name: 'RuleHit', declaration: 'export interface RuleHit { rule: string; form: string; key: string; wrapDepth: number }' },
          { name: 'TraceRecordField', declaration: 'export interface TraceRecordField { field: string; version: string; totalChars: number; previewChars: number; savedPart: boolean; unknownComplete: boolean }' },
          { name: 'TraceRecordSegment', declaration: 'export interface TraceRecordSegment { field: string; offset: number; nextOffset: number; text: string; totalChars: number; complete: boolean; version: string; savedPart: boolean; unknownComplete: boolean }' },
          { name: 'TraceRecordResult', declaration: 'export interface TraceRecordResult { status: "ok" | "partial" | "failed" | "not-found"; record: Record<string, unknown> | null; reason?: string; degraded?: string; readState?: "complete" | "partial" | "unreadable"; damagedLines?: number; tornLastLine?: boolean; missing?: ("review" | "settle")[]; recordSessionId?: string; fields?: TraceRecordField[]; segment?: TraceRecordSegment | null; fieldState?: "more" | "complete" | "saved-part" | "unknown-complete" | "removed" | "no-permission"; permissionDenied?: boolean }' },
          { name: 'StreamExit', declaration: 'export interface StreamExit { status: "unconfirmed" | "exited-late"; waitedMs?: number; error?: string; exitPath?: "window-elapsed" | "unavailable"; waitResult?: "pending" | "unconfirmed" | "unavailable" | "returned" | "completed" | "rejected"; lateChunksDropped?: number; slotReleased?: boolean }' },
          { name: 'InvestigationStopDetail', declaration: 'export interface InvestigationStopDetail { tool?: string; reason?: string; method?: string; direct?: string; descendants?: string; outcome?: "exited" | "still-running" | "untracked-descendant" | "identity-unverified" | "permission-denied" | "recheck-failed" | "pid-reused" | "root-exited" | "unverified"; waitedMs?: number; exitCode?: number; pids?: number[]; status?: "residual" | "unconfirmed" | "exited-late"; tracking?: "expired"; checks?: number; slotReleased?: boolean }' },
          { name: 'InvestigationStop', declaration: 'export interface InvestigationStop { occurrences?: number; unconfirmed?: number; residual?: number; waitedMs?: number; details?: InvestigationStopDetail[]; detailsOmitted?: number }' },
          { name: 'InvestigationResidualLimitCode', declaration: '/** design 7.4: process_list returns PROCESS_RESIDUAL_LIMIT when the unknown-residual count is at its limit; the tool call is refused before any child process starts and no approval outcome changes. */ export type InvestigationResidualLimitCode = "PROCESS_RESIDUAL_LIMIT"' },
        ],
      },
    ],
    events: [],
    objects: [],
  },
};

export default TYPERT;
