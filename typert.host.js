/**
 * dsh-approve-for-me — Typert host 清单。
 *
 * `dsh-typert-loader` 通过包的 `exports['./typert']` 找到本文件并注册进 `ctx.typert`，
 * 网关随后把 `approveForMe/getState` 等端点路由到 `ApproveForMeService`（design §7.1）。
 * schema 必须是 zod v4 实例（本仓 tools/typert-contract.mjs 的离线判据校验 `_zod`；
 * 宿主 loader 本身只要求 `create` 是函数）。
 * @module dsh-approve-for-me/typert
 */
import { z } from 'zod';

/** `getState` 参数：会话 id——宿主会话键，服务按它定位该会话的插件状态。 */
export const getStateArgsSchema = z.object({ sessionId: z.string() });

/** `getState` 结果的审查模型不可用诊断条目（design §7.2.0）：按 `scope` 分置提示位置与回退结果。 */
export const modelIssueSchema = z.object({
  /** `global` 全局默认／`rule` 映射行／`session` 会话选择。 */
  scope: z.string(),
  /** 仅 `rule`：该行条件的 provider（null = 任意 provider）；其余作用域为 null。 */
  ruleProvider: z.string().nullable(),
  /** 仅 `rule`：条件的完整纯模型 id；其余作用域为空串。 */
  ruleModel: z.string(),
  /** 配置的目标模型引用原文。 */
  configured: z.string(),
  /** 可核实的不可用原因。 */
  reason: z.string(),
  /** 实际生效层：`rule`／`session` 条目在直退语义下只会是 `global`／`follow-parent`／`unavailable`；空默认条目按求值上下文取真实解析，另可为 `session`／`parent-map`。 */
  effectiveLayer: z.string(),
  /** 该生效层对应的模型引用；无生效或无会话值可填时为空串。 */
  effectiveModel: z.string(),
});

/** `getState` 结果：会话级当前值（含档位）、全局默认、生效层级、不可用诊断、载体损坏标记、协调域发放状态与接管判定。 */
export const getStateResultSchema = z.object({
  found: z.boolean(),
  /** 本地会话选择文件损坏（requirements §5.1）：保存时会先备份原文件再按空表重建。 */
  storeCorrupt: z.boolean(),
  /**
   * 协调域发放状态（design §5.1.1 状态读回一致性）：'open'＝正常发放；'plugin-unavailable'＝
   * 重建等待或交接未确认；'storage-root-changed'＝存储根切换中；'stopped'＝插件停止。
   * 真实暂停时如实上报，不冒称普通发放。
   */
  issuing: z.string(),
  sessionModel: z.string().nullable(),
  sessionEffort: z.string(),
  globalDefault: z.string(),
  globalEffort: z.string(),
  /** 审查模型不可用诊断（design §7.2.0）：配置目标不可用即出现，与实际是否已回退无关。 */
  modelIssues: z.array(modelIssueSchema),
  effective: z.string(),
  effectiveEffort: z.string(),
  layer: z.string(),
  preset: z.string().nullable(),
  active: z.boolean(),
  /** 轨迹集成（design §8.5）：自有视图开关与采集档；只做插件自有呈现。 */
  trace: z.object({ capture: z.string(), ownView: z.boolean(), turnSummary: z.boolean(), legacyRow: z.boolean() }),
});

/** `modelEfforts` 结果：某模型支持的档位。 */
export const modelEffortsResultSchema = z.object({
  efforts: z.array(z.object({ id: z.string() })),
  defaultEffort: z.string(),
});

/** `setSessionModel` 结果；失败时 `error` 为稳定错误码（或旧版整句），由客户端按界面语言解释；
 * 损坏文件备份成功并按空表重建时附 `backupFile`（备份文件名，不含目录）。 */
export const setSessionModelResultSchema = z.object({ ok: z.boolean(), error: z.string().optional(), backupFile: z.string().optional() });

/** `modelCatalog` 结果：按 provider 分组的模型清单。 */
export const modelCatalogResultSchema = z.object({
  providers: z.array(z.object({ id: z.string(), models: z.array(z.object({ id: z.string() })) })),
});

/** `pendingState` 结果：该会话在飞的自动审批状态（接管卡的状态行、倒计时与应答寻址用，design §7.4/§12.5）。 */
export const pendingStateResultSchema = z.object({
  entries: z.array(
    z.object({
      callId: z.string(),
      state: z.string(),
      cause: z.string(),
      reason: z.string(),
      startedAt: z.number(),
      deadlineAt: z.number().nullable(),
      deadlineKind: z.string().nullable(),
      /**
       * 材料固定状态（design §7.4 materialFixed，布尔三值）：true＝审查开始回调已触达
       * （取得执行位、材料截止位置已定，requirements 3.1.5）；false＝排队段（含排队计时
       * 开启、登记即带预算截止的形态）或未进入审查即转人工（queue-timeout、队列已满、冷却
       * 未执行）；null＝缺失或非法（未知，客户端保守呈现）。deadlineAt／deadlineKind 只服务
       * 倒计时，客户端不得由截止时刻推断材料状态。
       */
      materialFixed: z.boolean().nullable(),
      /** 应答寻址（design §12.5）：接管卡的「拒绝／允许一次」按此经 answerPending 兑现；空串条目只展示、不可应答。 */
      approvalId: z.string(),
      /** 触发工具名：理由缺席时卡片按「工具 {toolName} 请求越权执行」模板回落；空串时回落行不渲染。 */
      toolName: z.string(),
      /** 回查所得命令文本；空串时卡片不渲染命令块。 */
      command: z.string(),
      /**
       * 升权申请理由（请求带 displayReason 时优先、否则取 reason；design §12.5）：`string |
       * LocalizedText` union——宿主 displayReason 对象保留完整语言分支透传（`{en, zh?}`，en 为
       * 协议必填回退键），旧后端的字符串原样；空串＝卡片按工具名模板回落。对象各分支送客户端
       * 前已分别安全脱敏；客户端按本页面插件 UI 语言解析，服务端不解析。
       */
      escalationReason: z.union([z.string(), z.object({ en: z.string(), zh: z.string().optional() })]),
      updatedAt: z.number(),
    }),
  ),
});

/** `answerPending` 结果（design §12.5）：兑现一条人工应答；迟到或不存在为 `no-pending`（不改判、不写审计）。 */
export const answerPendingResultSchema = z.object({
  status: z.enum(['answered', 'no-pending']),
});

/** `presetCatalog` 结果：权限预设目录与配置回显（接管预设多选用）。 */
export const presetCatalogResultSchema = z.object({
  presets: z.array(
    z.object({ id: z.string(), label: z.string(), description: z.string(), isDefault: z.boolean() }),
  ),
  configured: z.array(z.string()),
});

/** `traceRecords` 结果：某会话的审查与结算合并行（design §8.2 摘要字段词汇表；详情按 `approvalId` 经 `traceRecord` 拉取）。 */
export const traceRecordsResultSchema = z.object({
  records: z.array(
    z.object({
      approvalId: z.string(),
      callId: z.string().nullable(),
      toolName: z.string().nullable(),
      origin: z.string().nullable(),
      escalation: z.string().nullable(),
      startedAt: z.number().nullable(),
      endedAt: z.number().nullable(),
      queueMs: z.number().nullable(),
      reviewMs: z.number().nullable(),
      humanWaitMs: z.number().nullable(),
      decision: z.string().nullable(),
      outcome: z.string().nullable(),
      source: z.string().nullable(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      risk: z.string().nullable(),
      auth: z.string().nullable(),
      reason: z.string().nullable(),
      subject: z.string().nullable(),
      truncated: z.boolean(),
    }),
  ),
  readFailed: z.boolean(),
  /** 会话内是否存在未持久化的记录行（design §8.3 写失败未持久化状态）：由窗口内行级标记推导，供视图横幅提示。 */
  writeFailed: z.boolean(),
});

/**
 * 单条引用身份绑定（design §8.2「引用身份绑定」）：锚点（ref token 或 seq 二选一，seq 引用
 * 无 token 记 null）、原会话与 scope 来源种类、证据版本、事件 seq 与类别、逐输入下标
 * （待处理分节条目按 (seq,inputIndex) 投影，§3.2.2；普通事件缺席）、原始轮次（seq 引用
 * 采集行不带轮次，记 null）与来源 scope 的派出轮锚点（仅来源 scope）、允许资格四值、识别判定、
 * 脱敏正文 SHA-1（与 ref 签发同口径）或字段级 `hashUnavailable`（两形态至多其一在场——
 * seq 引用不经签发管线、无同口径哈希可记）、送达区间并集与总字节（读取发生后在场；seq 引用
 * 以 deliveredComplete 表达采集行完整送达）、指令片段序与 originPath（仅指令消息引用）、
 * designated 关联与 excerpt（送出边界已脱敏的正文摘录，固定字节界保首尾、超限另标截断）、
 * 授权引文（design §4.6）——quote＝模型引述的依据原文片段摘记（明确请求句、许可句或指定
 * 声明，已核对为承载面已送达脱敏正文的连续子串，与 excerpt 同界截断）与 quoteCheck＝核对
 * 结果稳定码（ok／quote-not-in-row／quote-not-in-segment，前瞻枚举——失败登记不落记录面、
 * 失败引用不进本绑定，记录面恒 ok；未核对＝门面缺面或直连形态，字段省略）。
 */
const refBindingBaseSchema = z.object({
  /** ref token；seq 引用（初始可信行）无 token，记 null。 */
  ref: z.string().nullable(),
  /** 原会话标识；scope 不可解析（防御形态）为 null。 */
  session: z.string().nullable(),
  /** scope 来源种类：`this-session` 或 `delegated:<边形态>`；未知记 `unknown`。 */
  origin: z.string(),
  /** 引用时点绑定的证据版本（视图版本串＝固定范围标识）。 */
  evidenceVersion: z.string().nullable(),
  seq: z.number().nullable(),
  /** 逐输入条目下标（§8.2）；仅逐输入条目携带——同 seq 多条插入消息各自成绑定。 */
  inputIndex: z.number().int().safe().optional(),
  /** 事件类别（design §3.2.1 闭集；未知记 `unknown`）。 */
  kind: z.string(),
  /** 原始轮次；不可证记 null（seq 引用采集行无轮次面）。 */
  turn: z.number().nullable(),
  /** 来源 scope 的派出轮锚点；仅来源 scope 引用携带。 */
  provenTurn: z.number().nullable().optional(),
  /** 允许资格四值闭集。 */
  eligibility: z.string(),
  /** 识别判定（§3.2.1 两判定面）：ref 与 seq 引用都随行携带；seq 的逐块送达区间仍缺席
   *  （送达记账仅 ref 引用，豁免登记见 8.2）。旧 seq 记录缺该字段按缺席兼容解释，不迁移不回填。 */
  sourceVerified: z.boolean().optional(),
  /** 送达区间并集（§3.2.2 记账）；仅 ref 引用携带。 */
  delivered: z.array(z.object({ start: z.number(), end: z.number() })).optional(),
  /** 整条脱敏原文总字节数；读取发生后在场。 */
  totalBytes: z.number().optional(),
  /** 初始可信行的完整送达旗标（采集行 complete）；仅 seq 引用携带。 */
  deliveredComplete: z.boolean().optional(),
  /** 指令片段序与片段 originPath；指令消息的 ref 与 seq 引用都携带（seq 转写见 8.2；
   *  旧 seq 记录缺字段按旧含义兼容，不迁移不回填）。 */
  segment: z.number().optional(),
  originPath: z.string().nullable().optional(),
  /** designated 关联（经指定路径引用时携带；§8.2 anchoredBy 标记关联来源——`model`＝
   *  模型自附、`program`＝程序侧锚定合成，旧记录缺字段按 model 兼容解释；程序形态无
   *  parentRef——声明行即所引行自身；一引用锚定多 token 时落数组、逐 token 各成关联）。 */
  designated: z
    .union([
      z.object({
        parentRef: z.string().optional(),
        localRef: z.string(),
        parentSegment: z.number().optional(),
        anchoredBy: z.string().optional(),
      }),
      z.array(
        z.object({
          parentRef: z.string().optional(),
          localRef: z.string(),
          parentSegment: z.number().optional(),
          anchoredBy: z.string().optional(),
        }),
      ),
    ])
    .optional(),
  /** 送出边界已脱敏的正文摘录（固定字节界保首尾）。 */
  excerpt: z.string().optional(),
  /** excerpt 超出固定字节界被截断。 */
  excerptTruncated: z.boolean().optional(),
  /** 授权引文摘记（design §4.6）：模型引述的依据原文片段（明确请求句、许可句或指定声明）——
   *  已核对为承载面已送达脱敏正文的连续子串，与 excerpt 同界保首尾截断。 */
  quote: z.string().optional(),
  /** quote 超出固定字节界被截断。 */
  quoteTruncated: z.boolean().optional(),
  /** 引文核对结果稳定码（ok／quote-not-in-row／quote-not-in-segment，前瞻枚举——失败登记
   *  不落记录面、失败引用不进本绑定，记录面恒 ok；design §8.2）。 */
  quoteCheck: z.string().optional(),
  /** 投影时点 ref 不可解析（登记表淘汰等防御形态）；哈希随之缺席。 */
  unresolved: z.boolean().optional(),
});
/** 哈希两形态（design §8.2 哈希缺席形态）：`hash` 与 `hashUnavailable` 至多其一在场、齐缺按形态异常。
 * 两分支取封闭字段集（strict）——多余键（如两态同带）按校验拒绝，互斥由分支承载而非静默剥离。 */
const refBindingSchema = z.union([
  refBindingBaseSchema.strict().extend({ hash: z.string() }),
  refBindingBaseSchema.strict().extend({ hashUnavailable: z.literal(true) }),
]);

/** `traceRecord` 结果：按审批实例 id 合并的详情；全文字段只在写入时 `capture=full` 才存在。 */
export const traceRecordResultSchema = z.object({
  record: z
    .object({
      approvalId: z.string(),
      callId: z.string().nullable(),
      toolName: z.string().nullable(),
      origin: z.string().nullable(),
      escalation: z.string().nullable(),
      startedAt: z.number().nullable(),
      endedAt: z.number().nullable(),
      queueMs: z.number().nullable(),
      reviewMs: z.number().nullable(),
      humanWaitMs: z.number().nullable(),
      decision: z.string().nullable(),
      outcome: z.string().nullable(),
      source: z.string().nullable(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      risk: z.string().nullable(),
      auth: z.string().nullable(),
      reason: z.string().nullable(),
      subject: z.string().nullable(),
      truncated: z.boolean(),
      /** 行级未持久化标注（design §8.3）：审查/结算两类行独立落盘，任一行未持久化即 `false`（插件重启后该部分丢失）。 */
      persisted: z.boolean(),
      stage: z.string().optional(),
      layer: z.string().optional(),
      attempts: z.number().optional(),
      tools: z.number().optional(),
      /** 本条审查记录写入时的全文采集档（`off`／`summary`／`full`，缺省 `summary`）：详情缺段分派「未开启全文采集」的唯一可靠依据。 */
      capture: z.string().optional(),
      fieldsDefaulted: z.string().optional(),
      degraded: z.string().optional(),
      preset: z.string().optional(),
      evidence: z.string().optional(),
      trusted: z.string().optional(),
      /** 待处理输入分节摘要（design §3.2.2 queue 行）：竞速窗口撤销的复盘面（与 trusted 同管线）。 */
      pending: z.string().optional(),
      backfill: z.string().optional(),
      /** 可复盘最小集（design §8.2 默认摘要合同；requirements §7.1/§9）：来源轮次概要（当前轮次＋可信行资格四值计数＋历史工具观测摘要）。 */
      evidenceSources: z
        .object({
          currentTurn: z.number().nullable(),
          eligibility: z.record(z.string(), z.number()),
          trustedDisabled: z.boolean().optional(),
          historyEnabled: z.boolean(),
          historyScopes: z.number().optional(),
          historyChain: z.number().optional(),
          insufficient: z.object({ at: z.string(), missing: z.array(z.string()) }).optional(),
        })
        .optional(),
      /** 授权模式：跨轮授权开关与其配置键正式名称（requirements §6.4 用词）。 */
      authorizationMode: z.object({ allowCrossTurn: z.boolean(), name: z.string() }).optional(),
      /**
       * 依据结论（design §8.2）：status/basis/effect/registeredBy 枚举与标识，missing 携带 reason；
       * refs 落逐条身份绑定（结构见 refBindingSchema——13 要素：锚点、scope 身份、证据版本、seq、
       * 类别、轮次与派出轮、资格四值、识别判定、哈希或 hashUnavailable、送达与总字节、片段定位、
       * designated 关联、excerpt 脱敏摘录，另附 §4.6 授权引文 quote 摘记与 quoteCheck 核对码）。
       * 旧记录只存计数（number），按旧形态兼容读取、不迁移。
       */
      authorizationBasis: z
        .object({
          status: z.string(),
          basis: z.string().optional(),
          effect: z.string().optional(),
          refs: z.union([z.number(), z.array(refBindingSchema)]).optional(),
          /** 绑定条目被防御上限裁剪时的如实标注（同时记 degraded `ref-bindings-omitted`）。 */
          refsOmitted: z.number().optional(),
          policyCategories: z.array(z.string()).optional(),
          registeredBy: z.string().optional(),
          reason: z.string().optional(),
        })
        .optional(),
      /**
       * 取证查询观测（design §8.2「取证查询与覆盖投影」）：逐次取证工具调用的最小观测——
       * 工具名、协议状态稳定枚举、查询词（出口脱敏后按固定字节界截断，截断另标）、
       * 继续游标未走完标记与失败／到界稳定码；不记参数全文与返回正文。
       */
      evidenceQueries: z
        .array(
          z.object({
            tool: z.string(),
            status: z.string(),
            query: z.string().optional(),
            queryTruncated: z.boolean().optional(),
            cursorOpen: z.boolean().optional(),
            code: z.string().optional(),
            /** 跳过计数（design §8.2；docs/issues.md partial query record item）：脱敏跳过总数与分族计数（闭集 large/unverified/redaction/long，仅正计数族在场；旧记录无分族不 backfill）。 */
            redactionSkipped: z.number().optional(),
            skips: z.record(z.string(), z.number()).optional(),
          }),
        )
        .optional(),
      /** 取证查询条目被防御上限裁剪时的如实计数（同时记 degraded `evidence-queries-omitted`）。 */
      evidenceQueriesOmitted: z.number().optional(),
      /**
       * 查询覆盖（design §8.2）：按已签发 scope 聚合——已扫描 seq 区间并集、已知未扫描区间
       * （证明不了没有未见输入时为 null，不冒充全查）、到达起止标记与未覆盖原因稳定码；
       * 另附被引事件送达完整性汇总（全部引用的送达并集覆盖各自正文才为真）。
       */
      coverage: z
        .object({
          scopes: z.array(
            z.object({
              session: z.string().nullable(),
              origin: z.string(),
              scanned: z.array(z.object({ start: z.number(), end: z.number().nullable() })).nullable(),
              unscanned: z.array(z.object({ start: z.number(), end: z.number().nullable() })).nullable(),
              reachedStart: z.boolean(),
              reachedEnd: z.boolean(),
              reason: z.string().optional(),
            }),
          ),
          citationsComplete: z.boolean().optional(),
          citations: z
            .array(z.object({ ref: z.string().nullable(), seq: z.number().nullable(), complete: z.boolean() }))
            .optional(),
        })
        .optional(),
      /**
       * 材料范围投影（design §8.2「材料范围与结算检查投影」）：逐来源有界摘要——封存次序、
       * 截止位置标识（视图版本串）、事件计数、覆盖证明结论与固定版本保留结论、关系证明不足
       * 说明；另记范围建立时刻、已接受待处理输入摘要与 pending 不可得标注。
       */
      materialScope: z
        .object({
          sealedAt: z.number().nullable(),
          coverage: z.string(),
          reason: z.string().optional(),
          sources: z.array(
            z.object({
              sessionId: z.string().nullable(),
              origin: z.string(),
              sealOrder: z.number().nullable(),
              evidenceVersion: z.string().nullable(),
              capturedEvents: z.number().nullable(),
              coverage: z.string(),
              retention: z.string(),
              note: z.string().nullable().optional(),
            }),
          ),
          chain: z.number().optional(),
          insufficient: z.object({ at: z.string(), missing: z.array(z.string()) }).optional(),
          pendingDigest: z.string().nullable().optional(),
          pendingUnavailable: z.boolean().optional(),
        })
        .optional(),
      /**
       * 结算检查投影（design §8.2／§4.5）：允许出口五步机械结果——依据、预算、取消、身份、
       * 固定版本；designated 再核（步骤4）单独衔接：字段在场时为逐 token 结果，缺席时记
       * `pending-integration`（结果待接入），不冒充通过。
       */
      settlementChecks: z
        .object({
          basis: z.object({ passed: z.boolean(), reason: z.string().optional() }),
          budget: z.object({ passed: z.boolean(), items: z.array(z.string()).optional() }),
          cancel: z.object({ passed: z.boolean() }),
          identity: z.object({ passed: z.boolean() }),
          fixedVersion: z.object({ passed: z.boolean(), reason: z.string().optional() }),
          designated: z.union([
            z.object({
              allPassed: z.boolean(),
              perToken: z.array(
                z.object({ token: z.string(), passed: z.boolean(), reason: z.string().optional(), anchoredBy: z.string().optional() }),
              ),
            }),
            z.object({ status: z.string() }),
          ]),
        })
        .optional(),
      /** 账本用量摘要（design §8.2）：已落账用量、到界项与未完成原因。 */
      budgetUsage: z
        .object({
          used: z.record(z.string(), z.number()),
          exceeded: z.array(z.string()),
          unfinishedReason: z.string().optional(),
        })
        .optional(),
      /** 允许前复核结论（design §4.5）：兑现前证据仍有效的复核次数；基线回退与失败形态标记。 */
      revalidated: z.number().optional(),
      revalidateBaseline: z.string().optional(),
      revalidateFailed: z.string().optional(),
      probes: z.string().optional(),
      configTag: z.string().optional(),
      policyTag: z.string().optional(),
      tokens: z.number().optional(),
      prompt: z.string().optional(),
      input: z.string().optional(),
      reasoning: z.string().optional(),
      output: z.string().optional(),
    })
    .nullable(),
});

/** `breakerState` 结果（design §12.3）：实例冷却状态快照（同一实例内跨会话共享）；`remainingMs` 服务端计算。 */
export const breakerStateResultSchema = z.object({
  open: z.boolean(),
  /** 冷却开始时刻；未冷却为 null。 */
  openedAt: z.number().nullable(),
  /** 配置的冷却持续时长。 */
  cooldownMs: z.number(),
  /** 剩余自动解除时长；未冷却为 0。 */
  remainingMs: z.number(),
});

/** `clearBreaker` 结果（design §12.3）：手动解除冷却；未冷却时同样成功（等价于已解除）。 */
export const clearBreakerResultSchema = z.object({
  ok: z.boolean(),
});

/**
 * 组装一个端点的参数声明。
 * 网关把载荷里的 `args` 对象按 `wire` 名字逐个对字段（`assertExactArguments` 要求字段名与 `wire` 一一对应），
 * 因此这里直接列出字段，而不是再包一层 `args`。
 * @param {object[]} [fields] - 字段列表。
 * @returns {object[]} 参数声明数组。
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

export const TYPERT = {
  package: 'dsh-approve-for-me',
  face: 'host',
  schemas: [],
  invocations: [
    {
      id: 'dsh-approve-for-me#approveForMe/getState',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'getState',
      invocation: { kind: 'direct' },
      parameters: params([{ name: 'sessionId', schema: z.string() }]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#GetStateResult',
        create: () => getStateResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/setSessionModel',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'setSessionModel',
      invocation: { kind: 'direct' },
      parameters: params([
        { name: 'sessionId', schema: z.string() },
        { name: 'model', schema: z.string().nullable() },
        { name: 'effort', schema: z.string() },
      ]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#SetSessionModelResult',
        create: () => setSessionModelResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/modelEfforts',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'modelEfforts',
      invocation: { kind: 'direct' },
      parameters: params([{ name: 'provider', schema: z.string() }, { name: 'model', schema: z.string() }]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#ModelEfforts',
        create: () => modelEffortsResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/modelCatalog',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'modelCatalog',
      invocation: { kind: 'direct' },
      parameters: params([]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#ModelCatalog',
        create: () => modelCatalogResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/pendingState',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'pendingState',
      invocation: { kind: 'direct' },
      parameters: params([{ name: 'sessionId', schema: z.string() }]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#PendingState',
        create: () => pendingStateResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/answerPending',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'answerPending',
      invocation: { kind: 'direct' },
      parameters: params([
        { name: 'sessionId', schema: z.string() },
        { name: 'approvalId', schema: z.string() },
        { name: 'outcome', schema: z.enum(['allowed-once', 'rejected']) },
      ]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#AnswerPendingResult',
        create: () => answerPendingResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/presetCatalog',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'presetCatalog',
      invocation: { kind: 'direct' },
      parameters: params([]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#PresetCatalog',
        create: () => presetCatalogResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/traceRecords',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'traceRecords',
      invocation: { kind: 'direct' },
      parameters: params([{ name: 'sessionId', schema: z.string() }]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#TraceRecordsResult',
        create: () => traceRecordsResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/traceRecord',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'traceRecord',
      invocation: { kind: 'direct' },
      parameters: params([
        { name: 'sessionId', schema: z.string() },
        { name: 'approvalId', schema: z.string() },
      ]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#TraceRecordResult',
        create: () => traceRecordResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/breakerState',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'breakerState',
      invocation: { kind: 'direct' },
      parameters: params([]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#BreakerState',
        create: () => breakerStateResultSchema,
      },
    },
    {
      id: 'dsh-approve-for-me#approveForMe/clearBreaker',
      service: 'approveForMe',
      namespace: 'approveForMe',
      method: 'clearBreaker',
      invocation: { kind: 'direct' },
      parameters: params([]),
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-approve-for-me/types#ClearBreakerResult',
        create: () => clearBreakerResultSchema,
      },
    },
  ],
  model: {
    services: [
      {
        key: 'approveForMe',
        exportName: 'ApproveForMeService',
        description:
          'Read and write the per-session reviewer model so the composer dropdown can show and change it.',
        summary: 'Automatic approval reviewer model selection.',
        tags: [],
        jsDoc:
          '/**\n * Read and write the per-session reviewer model and list selectable models.\n */',
        members: [
          {
            kind: 'method',
            name: 'getState',
            signature: '@Remote("getState") getState(args: { sessionId: string }): Promise<GetStateResult>',
            summary: 'Read the effective reviewer model, its layer and model diagnostics for one session.',
            jsDoc:
              '/**\n * Read one session reviewer model state.\n * @param args - session id.\n * @returns session value, global default, the effective layer, modelIssues rows (scope/ruleProvider/ruleModel/configured/reason/effectiveLayer/effectiveModel) flagging configured models that are unavailable and the unset global default (follow-parent status), storeCorrupt flagging a corrupt local selection file (a later save backs it up and rebuilds from an empty table), and issuing mirroring the coordination domain state ("open", "plugin-unavailable" while a rebuild or handover is pending, "storage-root-changed", "stopped") so a real pause is never reported as plain active.\n */',
          },
          {
            kind: 'method',
            name: 'setSessionModel',
            signature: '@Remote("setSessionModel") setSessionModel(args: { sessionId: string; model: string | null; effort: string }): SetSessionModelResult',
            summary: 'Set or clear the per-session reviewer model and its reasoning effort.',
            jsDoc:
              '/**\n * Set or clear the per-session reviewer model.\n * @param args - session id, the model reference (null clears) and the effort (empty is automatic: use `low` when the model supports it, otherwise send no effort and let the model default decide).\n * @returns `{ ok }`, `{ ok: true, backupFile }` when a corrupt selection file was backed up and the save rebuilt from an empty table, or `{ ok: false, error }`.\n */',
          },
          {
            kind: 'method',
            name: 'modelEfforts',
            signature: '@Remote("modelEfforts") modelEfforts(args: { provider: string; model: string }): ModelEfforts',
            summary: 'List the reasoning efforts one model supports, for the model and effort dropdowns.',
            jsDoc:
              '/**\n * List the reasoning efforts one model supports.\n * @param args - provider id and model id.\n * @returns supported efforts and the model default effort.\n */',
          },
          {
            kind: 'method',
            name: 'modelCatalog',
            signature: '@Remote("modelCatalog") modelCatalog(args: {}): ModelCatalog',
            summary: 'List selectable reviewer models grouped by provider.',
            jsDoc:
              '/**\n * List selectable models.\n * @returns providers with their models.\n */',
          },
          {
            kind: 'method',
            name: 'pendingState',
            signature: '@Remote("pendingState") pendingState(args: { sessionId: string }): PendingState',
            summary: 'List the in-flight auto-approval states of one session, for the take-over approval card.',
            jsDoc:
              '/**\n * List the in-flight auto-approval states of one session.\n * @param args - session id.\n * @returns the entries the take-over approval card renders; waiting-human entries carry a cause (deny/timeout/queue-timeout/error — queue-timeout means the queue wait timed out and the review never ran) and the human deadline, plus approvalId for answering and the tool name / command / escalation reason texts. Each entry carries materialFixed (boolean tri-state): true once the review start callback fired (execution slot acquired, the evidence cutoff is fixed), false while queued or handed over before any review ran, null when unknown — deadlines serve the countdown only and never imply material state. The escalation reason is a literal string (legacy backends, shown verbatim) or localized branches `{ en, zh? }` (en is the required fallback key) resolved by each client page to its own plugin UI language; every branch is redacted server-side before delivery.\n */',
          },
          {
            kind: 'method',
            name: 'answerPending',
            signature: '@Remote("answerPending") answerPending(sessionId: string, approvalId: string, outcome: "allowed-once" | "rejected"): AnswerPendingResult',
            summary: 'Answer one pending approval from the take-over card; late answers are no-pending.',
            jsDoc:
              '/**\n * Answer one waiting approval addressed by approvalId; the outcome races review, cancellation and deadlines inside the gate.\n * @param sessionId - session id.\n * @param approvalId - the approvalId from a pendingState entry.\n * @param outcome - the human outcome (allowed-once or rejected).\n * @returns `{ status: "answered" }` on hit; `{ status: "no-pending" }` when the entry already settled or does not exist (no audit, no re-judgement).\n */',
          },
          {
            kind: 'method',
            name: 'presetCatalog',
            signature: '@Remote("presetCatalog") presetCatalog(args: {}): PresetCatalog',
            summary: 'List the deployment permission presets, for the take-over preset multi-select.',
            jsDoc:
              '/**\n * List the deployment permission presets.\n * @returns preset rows plus the ids currently configured.\n */',
          },
          {
            kind: 'method',
            name: 'traceRecords',
            signature: '@Remote("traceRecords") traceRecords(args: { sessionId: string }): TraceRecordsResult',
            summary: 'List one session review and settle records as merged rows, for the review history view.',
            jsDoc:
              '/**\n * List one session review and settle records merged by approvalId (list fields only).\n * @param args - session id.\n * @returns merged rows plus the read-degraded flag and the `writeFailed` flag (some rows are not persisted and would be lost on plugin restart); details are fetched per approval via traceRecord.\n */',
          },
          {
            kind: 'method',
            name: 'traceRecord',
            signature: '@Remote("traceRecord") traceRecord(args: { sessionId: string; approvalId: string }): TraceRecordResult',
            summary: 'Read one approval merged detail, full texts only when captured as full.',
            jsDoc:
              '/**\n * Read one approval merged detail by approvalId.\n * @param args - session id and the approvalId from a traceRecords row.\n * @returns the merged record, or null when it is outside the read-back window. `record.capture` is the full-text capture tier at write time (off/summary/full, default summary). `record.persisted` is false when either the review or settle row is not persisted (lost on plugin restart). Structured replay fields (`authorizationBasis.refs` identity bindings with their granting-quote excerpts and check codes, `evidenceQueries`, `coverage`, `materialScope`, `settlementChecks`) are recorded on the default summary tier; legacy rows keep the old refs count (number) and carry no new fields.\n */',
          },
          {
            kind: 'method',
            name: 'breakerState',
            signature: '@Remote("breakerState") breakerState(args: {}): BreakerState',
            summary: 'Read the plugin-instance cooldown state, for the session input badge.',
            jsDoc:
              '/**\n * Read the plugin-instance review cooldown state (shared across sessions within one plugin instance).\n * @returns open flag, openedAt, configured cooldownMs, and the server-computed remainingMs (0 when closed).\n */',
          },
          {
            kind: 'method',
            name: 'clearBreaker',
            signature: '@Remote("clearBreaker") clearBreaker(args: {}): ClearBreakerResult',
            summary: 'Manually clear the review cooldown; no-op success when already closed.',
            jsDoc:
              '/**\n * Manually clear the review cooldown and reset its counters.\n * @returns `{ ok: true }`; clearing while closed is an equivalent success without an audit row.\n */',
          },
        ],
        types: [
          {
            name: 'GetStateResult',
            declaration:
              'export interface GetStateResult { found: boolean; storeCorrupt: boolean; issuing: string; sessionModel: string | null; sessionEffort: string; globalDefault: string; globalEffort: string; modelIssues: { scope: string; ruleProvider: string | null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string }[]; effective: string; effectiveEffort: string; layer: string; preset: string | null; active: boolean; trace: { capture: string; ownView: boolean; turnSummary: boolean; legacyRow: boolean }; }',
          },
          {
            name: 'ModelIssue',
            declaration:
              'export interface ModelIssue { scope: string; ruleProvider: string | null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string; }',
          },
          {
            name: 'ModelEfforts',
            declaration:
              'export interface ModelEfforts { efforts: { id: string }[]; defaultEffort: string; }',
          },
          {
            name: 'SetSessionModelResult',
            declaration: 'export interface SetSessionModelResult { ok: boolean; error?: string; backupFile?: string; }',
          },
          {
            name: 'ModelCatalog',
            declaration:
              'export interface ModelCatalog { providers: { id: string; models: { id: string }[] }[]; }',
          },
          {
            name: 'PendingState',
            declaration:
              'export interface PendingState { entries: { callId: string; state: string; cause: string; reason: string; startedAt: number; deadlineAt: number | null; deadlineKind: string | null; materialFixed: boolean | null; approvalId: string; toolName: string; command: string; escalationReason: string | { en: string; zh?: string }; updatedAt: number; }[]; }',
          },
          {
            name: 'AnswerPendingResult',
            declaration:
              'export interface AnswerPendingResult { status: "answered" | "no-pending"; }',
          },
          {
            name: 'PresetCatalog',
            declaration:
              'export interface PresetCatalog { presets: { id: string; label: string; description: string; isDefault: boolean }[]; configured: string[]; }',
          },
          {
            name: 'TraceRecordsResult',
            declaration:
              'export interface TraceRecordsResult { records: { approvalId: string; callId: string | null; toolName: string | null; origin: string | null; escalation: string | null; startedAt: number | null; endedAt: number | null; queueMs: number | null; reviewMs: number | null; humanWaitMs: number | null; decision: string | null; outcome: string | null; source: string | null; model: string | null; effort: string | null; risk: string | null; auth: string | null; reason: string | null; subject: string | null; truncated: boolean; }[]; readFailed: boolean; writeFailed: boolean; }',
          },
          {
            name: 'TraceRecordResult',
            declaration:
              'export interface DesignatedAssociation { parentRef?: string; localRef: string; parentSegment?: number; anchoredBy?: string };\nexport interface RefBinding { ref: string | null; session: string | null; origin: string; evidenceVersion: string | null; seq: number | null; inputIndex?: number; kind: string; turn: number | null; provenTurn?: number | null; eligibility: string; sourceVerified?: boolean; delivered?: { start: number; end: number }[]; totalBytes?: number; deliveredComplete?: boolean; segment?: number; originPath?: string | null; designated?: DesignatedAssociation | DesignatedAssociation[]; excerpt?: string; excerptTruncated?: boolean; quote?: string; quoteTruncated?: boolean; quoteCheck?: string; unresolved?: boolean };\nexport type RefBindingHashed = RefBinding & { hash: string };\nexport type RefBindingHashUnavailable = RefBinding & { hashUnavailable: true };\nexport interface EvidenceQuery { tool: string; status: string; query?: string; queryTruncated?: boolean; cursorOpen?: boolean; code?: string; redactionSkipped?: number; skips?: Record<string, number> }\nexport interface CoverageScope { session: string | null; origin: string; scanned: { start: number; end: number | null }[] | null; unscanned: { start: number; end: number | null }[] | null; reachedStart: boolean; reachedEnd: boolean; reason?: string }\nexport interface Coverage { scopes: CoverageScope[]; citationsComplete?: boolean; citations?: { ref: string | null; seq: number | null; complete: boolean }[] }\nexport interface MaterialScopeSource { sessionId: string | null; origin: string; sealOrder: number | null; evidenceVersion: string | null; capturedEvents: number | null; coverage: string; retention: string; note?: string | null }\nexport interface MaterialScope { sealedAt: number | null; coverage: string; reason?: string; sources: MaterialScopeSource[]; chain?: number; insufficient?: { at: string; missing: string[] }; pendingDigest?: string | null; pendingUnavailable?: boolean }\nexport interface SettlementChecks { basis: { passed: boolean; reason?: string }; budget: { passed: boolean; items?: string[] }; cancel: { passed: boolean }; identity: { passed: boolean }; fixedVersion: { passed: boolean; reason?: string }; designated: { allPassed: boolean; perToken: { token: string; passed: boolean; reason?: string; anchoredBy?: string }[] } | { status: string } }\nexport interface TraceRecordResult { record: { approvalId: string; callId: string | null; toolName: string | null; origin: string | null; escalation: string | null; startedAt: number | null; endedAt: number | null; queueMs: number | null; reviewMs: number | null; humanWaitMs: number | null; decision: string | null; outcome: string | null; source: string | null; model: string | null; effort: string | null; risk: string | null; auth: string | null; reason: string | null; subject: string | null; truncated: boolean; persisted: boolean; stage?: string; layer?: string; attempts?: number; tools?: number; capture?: string; fieldsDefaulted?: string; degraded?: string; preset?: string; evidence?: string; trusted?: string; pending?: string; backfill?: string; evidenceSources?: { currentTurn: number | null; eligibility: Record<string, number>; trustedDisabled?: boolean; historyEnabled: boolean; historyScopes?: number; historyChain?: number; insufficient?: { at: string; missing: string[] } }; authorizationMode?: { allowCrossTurn: boolean; name: string }; authorizationBasis?: { status: string; basis?: string; effect?: string; refs?: number | (RefBindingHashed | RefBindingHashUnavailable)[]; refsOmitted?: number; policyCategories?: string[]; registeredBy?: string; reason?: string }; evidenceQueries?: EvidenceQuery[]; evidenceQueriesOmitted?: number; coverage?: Coverage; materialScope?: MaterialScope; settlementChecks?: SettlementChecks; budgetUsage?: { used: Record<string, number>; exceeded: string[]; unfinishedReason?: string }; revalidated?: number; revalidateBaseline?: string; revalidateFailed?: string; probes?: string; configTag?: string; policyTag?: string; tokens?: number; prompt?: string; input?: string; reasoning?: string; output?: string; } | null; }',
          },
          {
            name: 'BreakerState',
            declaration:
              'export interface BreakerState { open: boolean; openedAt: number | null; cooldownMs: number; remainingMs: number; }',
          },
          {
            name: 'ClearBreakerResult',
            declaration: 'export interface ClearBreakerResult { ok: boolean; }',
          },
        ],
      },
    ],
    events: [],
    objects: [],
  },
};

export default TYPERT;
