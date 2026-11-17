/**
 * dsh-approve-for-me — host 半（插件入口）。
 *
 * 只做接线：把 `approval/request` 应答者 prepend 到审批 waterfall、组装 gate 需要的运行时契约（design §1.2）。
 * 决策逻辑都在 `lib/` 的纯模块里。配置经宿主行 `Config`（volatile 字段为稳定引用）热改生效；
 * 设置服务的调用不存在（行 id 即命名空间，读写全在 profile patch 通道）。
 * 审查请求不带 `sessionId`、不注册工具，因此审查自身不会触发新的审批。
 * 跨代协调（design §5.1.1）：apply 的每次调用是一个配置代次——调度门面与 trace 存储租约经
 * 协调域取得，三窗计数、队列、冷却与存储实例跨代共用；注册表与请求租约不归单代 fiber 清空。
 * @module dsh-approve-for-me
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { agentT } from './agent-texts.js';
import { createBasisFacade } from './authorization-basis.js';
import { classifyAction } from './action-classify.js';
import { AUDIT_VERSION, createAudit } from './audit.js';
import { ApproveForMeService, createSessionChoiceReader } from './bridge.js';
import { Config, normalizeConfig, REVIEWER_TIMEOUT_DEFAULT_MS, validateConfigWrite } from './config.js';
import { createBudget, evidenceLimitsOf } from './budget.mjs';
import { acquireDomain } from './coordinator.mjs';
import { applyConfigMigration } from './config-migration.mjs';
import { agentLangOf, ApprovalPassthroughError, clipInject, errorText, onApprovalRequest } from './gate.js';
import { createLocalEvidenceSession } from './local-evidence.js';
import { createMode } from './mode.js';
import { HUMAN_CHANNEL_CLOSED } from './human-channel.js';
import { createResolver, normalizeModelChoice } from './model-resolver.js';
import { DEFAULT_REDACT_PATTERNS, screen } from './policy.js';
import * as prompt from './prompt.js';
import { createReadonlyTools, dshHome } from './readonly-tools.js';
import { createReviewer, PLUGIN_STOP_ABORT_MESSAGE } from './reviewer.js';
import { assembleHistoryForRequest, historyClosedReasonOf, hostSessionFacts } from './review-arguments.js';
import { ISOLATION_CODES, ISOLATION_LIMITS, setIsolationDispatchCheck, setIsolationMeter } from './isolation.mjs';
import { sessionModelOf } from './session-model.js';
import { createSessionStore } from './session-store.js';
import { createTraceStore } from './trace-store.js';
import { injectionMessage } from './source.js';
import { collectContext, collectEvidence, locate, pendingInboxDigestOf, redactBatchField, redactField } from './transcript.js';
import { createSubagentCoverage } from './subagents.js';

/** cordis 插件名；bundle patch 以 `dsh-approve-for-me` 引用本行。 */
export const name = 'dsh-approve-for-me';

/** 审批、模型与会话服务都必须在场：缺任何一个都无法完成审查（设置服务不在依赖内）。 */
export const inject = ['approval', 'llm', 'sessions'];

/**
 * 组装 gate 的运行时契约。
 * @param {object} ctx - cordis 上下文。
 * @param {() => object} current - 读取当前生效配置。
 * @param {object} parts - 各模块实例。
 * @returns {object} `rt`。
 */
function createRuntime(ctx, current, parts) {
  const { audit, resolver, reviewer, scheduler, tools, mode, pending, coverage, settingsSnapshot, onSettle, traceStoreOf, humanChannel, domain, generation } = parts;
  // 会话头查询（design §3.2.1 统一分段）：fork 继承段的归属会话经 sessions 服务逐层上数；
  // 服务缺席／读取异常＝该层不可观察（分段原语按保守 null 处理，不冒充已证身份）。
  const headerOf = (sessionId) => {
    try {
      const service = ctx.get?.('sessions');
      const sessions = typeof service?.list === 'function' ? service.list() : [];
      const hit = Array.isArray(sessions) ? sessions.find((item) => item?.id === sessionId) : undefined;
      return hit?.header ?? null;
    } catch {
      return null;
    }
  };
  /**
   * 装配前置运行时（design §3.6「账本创建时机」/§5.1.1 请求登记）：请求租约＋共享账本＋
   * 停止中止桥的统一创建点——modelKey 与绝对截此刻就绪、先于首项计量工作（初始窗口与受限
   * 补取从第一项工作起经同一账本实时预扣结清）。gate 装配段经 rt.beginAssembly 调用、句柄
   * 随 opts.assemblyHandle 传回 rt.review 复用；不经 gate 的直调契约在 rt.review 入口同一
   * 位置调用。登记内容与既有契约一致：稳定 requestId 与配置快照、原中止信号、绝对截止、
   * 结算守卫与资源清理函数——普通重建期间旧请求依赖的资源作为租约存活。账本随租约在场；
   * 域停止等登记不到租约时缺席（审计登记、隔离作业按机制上限运行）。
   * @param {object} request - 审批请求。
   * @param {object} cfg - 生效配置（装配解析产物）。
   * @param {{id?: string}} opts - 请求 opts（取 requestId）。
   * @param {{signal?: object, deadlineAt?: number}} [guard] - 装配护栏（取消计时基准信号与绝对
   *   截止；rt.review 直调形态传请求信号、无绝对截止）。
   * @returns {{lease?: object, budget?: object, stopAbort: object, finish: Function}} 句柄。
   */
  const beginRequestRuntime = (request, cfg, opts, guard = {}) => {
    // 停止中止桥（design §5.1.1 第 6 行）：宿主信号不可外部中止，本侧以自有控制器经
    // AbortSignal.any 并入原信号——真实停止（停用／卸载／依赖丢失／宿主退出）时协调器经
    // 租约登记的中止口径中止在飞审查；桥接不改变既有取消语义（原信号先到仍按原口径结算）。
    const stopAbort = new AbortController();
    const baseSignal = guard?.signal === undefined || guard?.signal === null
      ? stopAbort.signal
      : AbortSignal.any([guard.signal, stopAbort.signal]);
    // 模型窗键（design §12.4）：以装配解析出的审查模型完整路由为键——模型解析在装配竞速内
    // 完成、先于许可获取，键随运行键传入调度器；解析层为 unavailable 时无键，该请求只经
    // 全局与会话窗，审查按现行 unavailable 故障路径结算。
    const resolution = cfg?.resolution;
    const modelKey = resolution?.layer !== 'unavailable' &&
      typeof resolution?.provider === 'string' && resolution.provider.length > 0 &&
      typeof resolution?.model === 'string' && resolution.model.length > 0
      ? `${resolution.provider}/${resolution.model}`
      : undefined;
    const reviewTimeoutMs = Number.isFinite(cfg?.reviewer?.timeoutMs)
      ? cfg.reviewer.timeoutMs
      : REVIEWER_TIMEOUT_DEFAULT_MS;
    // 登记应用所属代次 token（design §5.1.1 请求登记）：协调器按 token 记账本代在飞数——
    // token 不匹配的迟到发布与重复释放才可忽略；代次句柄本身不进登记。
    const lease = domain?.registerRequest?.({
      requestId: opts?.id,
      generation: typeof generation?.token === 'string' ? generation.token : undefined,
      signal: baseSignal,
      deadlineAt: Number.isFinite(guard?.deadlineAt) ? guard.deadlineAt : Date.now() + reviewTimeoutMs,
      abortRequest: () => stopAbort.abort(new Error(PLUGIN_STOP_ABORT_MESSAGE)),
      snapshot: {
        model: modelKey,
        capture: cfg?.ui?.trace?.capture,
        reviewTimeoutMs,
        queueTimeoutMs: cfg?.concurrency?.queueTimeoutMs,
      },
    });
    if (lease !== undefined && lease !== null) {
      // 共享资源账本（design §3.6）：从请求入口创建、随租约存活；上限按请求快照注入
      //（生效配置缺项按候选缺省设界，候选值不写入用户配置——evidenceLimitsOf 以生效
      // 配置为源），审查循环与取证工具经租约取用同一份预算与计量。
      lease.attachBudget(createBudget({ limits: evidenceLimitsOf(cfg), now: () => Date.now() }));
    } else {
      // 未取得账本（域停止中登记不到租约）：隔离作业按 §3.5.1 机制时限与容量上限运行，
      // 共享字节计量缺席——审计登记，不静默（design §3.6「未注入计量的隔离作业不得
      // 无界运行」的处置：机制上限仍设界，计量缺席可观测）。
      audit({
        id: opts?.id ?? '-',
        phase: 'review',
        source: 'assembly',
        reason: '共享账本缺席：隔离作业按机制上限运行、共享字节计量未接入',
      });
    }
    return {
      lease,
      budget: lease !== undefined && lease !== null ? lease.budget : undefined,
      stopAbort,
      // 请求结算收尾（幂等）：审查侧收尾通知与 gate finally 都调用，coordinator 的 settled
      // 守卫保证二次调用零副作用。
      finish: (reason) => lease?.finish?.(reason),
    };
  };
  return {
    nextId: () => globalThis.crypto.randomUUID(),
    mode: (request) => mode.mode(request),
    // 本次触发接管命中的权限预设名（design §8.2 `preset`）：委派子会话按根会话命中名；未命中/取不到时 undefined。
    preset: (request) => mode.presetOf?.(request),
    // gate 跳过路径的审计去重（去重状态存放在 mode 闭包）；缺省真＝不去重（保底可观测）。
    gateSkip: (sessionId, why) => mode.gateSkip?.(sessionId, why) ?? true,
    // 无头判定：委派子会话没有人工通道，gate 据此关闭弹卡与 handoff。
    isHeadless: (request) => coverage?.isDelegated(request?.agent?.session) === true,
    // 结算记录落盘（design §8.4）：gate 是唯一写入者，每审批恰一条；与审查记录经 approvalId 合并。
    onSettle,
    pending,
    configFor: (request, snapshot) => resolver.configFor(request, snapshot),
    // 配置快照（design §4.1 单请求单配置快照）：gate 同步筛选在请求进入时同步读取一次，
    // 经 configFor 的快照参数与模型解析共用；读取抛错由 gate 外层 catch fail-closed。
    settingsSnapshot: () => settingsSnapshot(),
    // 装配期超时计数通道（design §5.3）：gate 在 rt.review 之前按装配环节超时结算时，
    // 经此与真实审查超时同一路径计数（record 对 deny 与 error 同权计数、allow 清零；超时按 error 判定计入）。
    countTimeout: () => scheduler.record('error'),
    locate: (request) => locate(request),
    // （design §3.2.5 时机）装配段不采集送审证据——初始内容提取与判定面输入建立移到
    // 审查开始回调之后的封存段（rt.review 任务体内，审查计时之内）；gate 装配竞速只剩配置
    // 读取、模型解析与规则准备。旧补取兼容上限与 turnMeta 的消费面不变（封存段就地传入
    // collectContext，§6.1「字段缺席不材料化旧默认」；turnMeta＝callId 定位 data.turn、
    // allowCrossTurn 取请求快照——可信行的 [eligibility: …] 标注由此推导；headerOf 供原始
    // 会话身份分段逐层上数 fork 继承段的归属会话，design §3.2.1 统一分段）。
    // 装配前置运行时（design §3.6「账本创建时机」）：gate 装配段在首项计量工作前调用——
    // 请求租约与共享账本随 guard.budget 透传采集层（初始窗口与受限补取实时预扣结清），
    // 句柄经 opts.assemblyHandle 传回 rt.review 复用；替身无此方法时 gate 照旧不建、
    // rt.review 直调形态自行登记。
    beginAssembly: (request, cfg, guard, requestId) => beginRequestRuntime(request, cfg, { id: requestId }, guard),
    screen: (request, located, cfg, opts) => screen(request, located, cfg, opts),
    async review(request, located, pre, cfg, opts) {
      const session = request?.agent?.session;
      // 记录存储按请求入口快照（design §8.2 在飞请求配置快照）：进入调度器之前取当前实例，排队与
      // 在飞期间的配置热改不换走本请求的采集档/字节预算；脱敏清单仍由存储在写入时现读（requirements §5.2 的出口例外）。
      const storeSnapshot = traceStoreOf();
      // 调度与收尾回调、装配句柄从 opts 解出，不透传给审查器（送审证据不经 opts——由封存段
      // 建立，见下方注记）：onReviewStart 是 gate 的审查计时器武装回调（design §5.1），
      // 在出队交接复核后、发起审查前触发；onQueueEnter 是 gate 的调度入口回调（design §4.3
      //「等待点一律入已武装竞速」）——进入调度器排队前同步触发，gate 借此清除装配计时器；
      // assemblyHandle 是装配段经 rt.beginAssembly 创建的请求运行时句柄（design §3.6 账本
      // 创建时机），此处复用不重复登记；onRequestSettle 是 gate 的请求级收尾登记回调
      //（design §5.1.1）——审查承诺先返回不等于请求结算，交人工的请求要等人工通道收尾
      //（人工超时／答复／截止）后租约才收尾。
      const { onReviewStart, onRequestSettle, onQueueEnter, assemblyHandle, ...reviewerOpts } = opts ?? {};
      // 证据对象、历史门面与依据门面在**封存段**（审查开始回调之后的任务体内，见 sealOf）
      // 建立（design §3.2.5）：初始内容提取与判定面输入建立不发生在装配段或排队前——
      // 排队等待不预取正文、不签发历史 ref；封存后固定范围不再并入后续事件（无重判）。
      let evidence;
      let historyFacade;
      let basisFacade;
      // 采集与回查降级标记随装配透传给审查器：并入审查侧降级清单落记录与审计，读取失败时送审证据段附说明行（design §3.2／§3.1）。
      // 可信块两路结果（trustedText／省略与淘汰信息／补取小结，design §3.2.1–3.2.4）与待处理
      // 输入分节（pendingText／省略信息，design §3.2.2 queue 行）同经 pre 透传，
      // 由审查器装配进证据段说明行与记录字段（trusted/backfill）。
      const mergedOf = (evidenceObj) => ({
        ...pre,
        evidence: evidenceObj.execution.text,
        evidenceDegraded: Array.isArray(evidenceObj.degraded) ? evidenceObj.degraded : [],
        locatedDegraded: Array.isArray(located?.degraded) ? located.degraded : [],
        trustedText: evidenceObj.trusted?.text,
        trustedDisabled: evidenceObj.trusted?.disabled === true,
        ...(evidenceObj.trusted?.omitted !== undefined ? { trustedOmitted: evidenceObj.trusted.omitted } : {}),
        ...(evidenceObj.trusted?.evicted !== undefined ? { trustedBytesOmitted: evidenceObj.trusted.evicted } : {}),
        ...(evidenceObj.pending?.text !== undefined ? { pendingText: evidenceObj.pending.text } : {}),
        ...(evidenceObj.pending?.omitted !== undefined ? { pendingOmitted: evidenceObj.pending.omitted } : {}),
        ...(evidenceObj.execution?.omitted !== undefined ? { entriesOmitted: evidenceObj.execution.omitted } : {}),
        ...(evidenceObj.backfill !== undefined ? { backfill: evidenceObj.backfill } : {}),
        transcriptDisabled: evidenceObj.transcriptDisabled === true,
        // 封存捕获被拒缺证旗标（§3.2.5 步骤4）：随降级标记 material-scope-incomplete 透传，
        // 证据段说明行按预算到界语义渲染（不是读取失败、也不是会话本无事件）。
        evidenceCaptureRefused: evidenceObj.captureRefused === true,
        // 来源轮次概要素材（design §8.2 evidenceSources）：当前动作轮次与可信行资格表随
        // 证据对象透传，审查器只投影计数与枚举（不展开原文）；封存证据在审查开始后一次建立。
        currentTurn: Number.isSafeInteger(evidenceObj?.currentTurn) ? evidenceObj.currentTurn : null,
        trustedRows: Array.isArray(evidenceObj?.trusted?.rows) ? evidenceObj.trusted.rows : [],
      });
      // 工具上下文随请求绑定——进入调度器之前按本请求快照构造，经 opts.tools 以门面传入审查循环；
      // 在飞任务不共享实例状态：并发下后到请求不改写在飞任务的基准目录/文案语言/超时/遮蔽清单
      //（热改语义不变：改配置自**下一次**审查生效）。相对路径基准与发起工具的实际执行目录一致
      //（design §3.1 两级折算；执行目录缺失时不设基准，相对目标按 cwd-unavailable 回喂并随证据附说明行）。
      const agentLang = agentLangOf(cfg);
      // 装配前置运行时（design §3.6「账本创建时机」）：gate 装配段经 rt.beginAssembly 在首项
      // 计量工作前创建的请求租约＋共享账本＋停止中止桥随 opts.assemblyHandle 传入，此处复用
      //（占位、清理与预算同一份，不重复登记）；直调契约（不经 gate 装配）句柄缺省时在入口
      // 同一位置自行创建——时序等价（modelKey 与绝对截此刻就绪、先于本函数任何计量工作）。
      const handle = assemblyHandle ?? beginRequestRuntime(request, cfg, opts, { signal: opts?.signal, deadlineAt: undefined });
      const stopAbort = handle.stopAbort;
      const reviewSignal =
        opts?.signal === undefined || opts?.signal === null
          ? stopAbort.signal
          : AbortSignal.any([opts?.signal, stopAbort.signal]);
      // 本地取证读取会话（design §3.4「范围」）：随请求快照冻结——宿主确认的工作区根与
      // `evidence.local.extraDirectoriesByWorkspace` 匹配行的额外目录在首次本地取证时注册成
      // 受限读绑定的授权根（lib/local-evidence.js；行匹配按规范路径整段比较，不按前缀猜
      // 工作区，一个工作区的目录不传给另一个工作区）。会话头 cwd 即宿主事实：宿主
      // sandboxPolicy 服务在场时以其 resolve({session}).workspaceRoot 为确认口径（该服务把
      // session.header.cwd 作为工作区，见 dsh-sandbox-policy 的 resolve 实现），服务不可达时
      // 以 header.cwd 为准；没有会话 cwd 时不把进程级 fallback 冒充已确认工作区（工具回喂
      // workspace-unavailable）。根句柄的取得是惰性的（首次取证才注册），请求结束 dispose
      //（租约清理与正常收尾两处幂等）。
      const localEvidence = createLocalEvidenceSession({
        session,
        sandboxPolicyOf: () => {
          try {
            return ctx.get?.('sandboxPolicy');
          } catch {
            return undefined;
          }
        },
        extraDirectories: cfg?.evidence?.local?.extraDirectoriesByWorkspace,
        signal: reviewSignal,
      });
      const toolContext = {
        // 相对目标只按本次已核实执行目录解析（design §3.1：不回退插件进程目录）——located.cwd 缺席即不提供基准，工具层按 cwd-unavailable 回喂。
        rootDir: located?.cwd,
        lang: agentLang,
        toolTimeoutMs: cfg.reviewer.toolTimeoutMs,
        // 快照持值拷贝：宿主若以原地改数组的方式更新清单，也不得穿透在飞任务（字段级替换之外的防御）。
        redactPatterns: [...cfg.context.redactPatterns],
        // 本地取证读取会话（design §3.4）：四个取证工具经受限读绑定在授权根内相对打开；
        // 无会话 cwd／无经证明适配器／根身份失效按稳定错误码回喂，不退回 node:fs 路径 API。
        localEvidence,
        // budget（共享账本）与 correlationKey（请求键）在租约登记后随批挂入（见下方
        // 「本地工具计量接线」——design §3.6 本地计量进共享账本）。
      };
      const taskTools = {
        schemas: agentT(agentLang, 'tool.schemas'),
        run: (toolName, toolArgs, signal) => tools.run(toolName, toolArgs, signal, toolContext),
      };
      const sessionId = typeof session?.id === 'string' ? session.id : '-';
      // 模型窗键（design §12.4）：以装配解析出的审查模型完整路由为键——模型解析在装配竞速内
      // 完成、先于许可获取，键随运行键传入调度器；解析层为 unavailable 时无键，该请求只经
      // 全局与会话窗，审查按现行 unavailable 故障路径结算。
      const resolution = cfg?.resolution;
      const modelKey = resolution?.layer !== 'unavailable' &&
        typeof resolution?.provider === 'string' && resolution.provider.length > 0 &&
        typeof resolution?.model === 'string' && resolution.model.length > 0
        ? `${resolution.provider}/${resolution.model}`
        : undefined;
      // 请求租约与共享账本（design §3.6「账本创建时机」/§5.1.1 请求登记）：装配路径经
      // rt.beginAssembly 在装配段首项计量工作前创建、句柄随 opts.assemblyHandle 传入——此处
      // 直接复用（占位、清理与预算同一份，不重复登记）；直调契约句柄缺省时已在入口同一位置
      // 创建（见上方 handle）。未取得账本（域停止中登记不到租约）的审计登记在创建点完成。
      const lease = handle.lease;
      /** 本请求共享账本（§3.6）：随租约在场；域停止等登记不到租约时缺席（创建点审计可见）。 */
      const requestBudget = handle.budget;
      // 请求键（隔离计量路由与只读工具 correlation 前缀共用）：稳定 requestId。
      const routeKey = typeof opts?.id === 'string' && opts.id.length > 0 ? opts.id : undefined;
      if (requestBudget !== undefined && requestBudget !== null) {
        // 取消传播（design §3.6）：请求取消（中止信号任一来源）或任一路径结算（租约清理）
        // 即置账本中止标志——隔离队列不再派发新作业，在飞作业按 §3.5.1 时限终止；首个
        // 原因保留。隔离计量路由同批登记：隔离记录 correlation 按请求键归并到本账本。
        const onAbortForBudget = () => requestBudget.abort?.('cancelled');
        try {
          reviewSignal.addEventListener('abort', onAbortForBudget, { once: true });
        } catch { /* 信号不可监听时仅保留结算处置位的中止 */ }
        if (routeKey !== undefined) isolationBudgetRoutes.set(routeKey, requestBudget);
        lease.addCleanup(() => {
          try {
            reviewSignal.removeEventListener('abort', onAbortForBudget);
          } catch { /* 摘除失败不影响其余清理 */ }
          if (routeKey !== undefined) isolationBudgetRoutes.delete(routeKey);
          requestBudget.abort?.('request-settled');
        });
      }
      // 本地工具计量接线（design §3.6 本地计量进共享账本）：toolContext 挂共享账本与
      // 请求键——只读工具的目录／候选／扫描字节经 meter 落同一账本（到界停止遍历、
      // 拒读并按稳定码回喂）；隔离作业 correlation 以请求键前缀化（read-file-whole／
      // tool-result／readonly-tool），经派发前检查预扣 scannedBytes（到界不再派发新
      // 隔离作业）、结算记录按实际输入结清。账本缺席时挂 undefined，工具面无操作。
      toolContext.budget = requestBudget ?? undefined;
      toolContext.correlationKey = routeKey;
      if (lease !== undefined && lease !== null) {
        // 撤卡与人工通道释放（design §5.1.1 真实停止）：停止路径经租约清理执行；正常结算
        // 由 gate 收尾自行承担，两处清理幂等。
        lease.addCleanup(() => {
          try {
            pending.clear(sessionId, request?.callId);
          } catch { /* 撤卡失败不阻塞其余清理。 */ }
          try {
            humanChannel.release(sessionId, opts?.id);
          } catch { /* 同上。 */ }
          try {
            void localEvidence.dispose();
          } catch { /* 同上：绑定根句柄收尾幂等、不外抛。 */ }
        });
      }
      // 专用历史工具装配前置（design §3.2.4/§3.2.5）：此处只做**不依赖已获授权正文**的
      // 准备——共享账本引用、脱敏清单快照、脱敏预算与关闭意图判定；事实面观察、初始采集与
      // 门面签发全部移到审查开始回调之后的封存段（任务体内，见 sealOf）——排队等待不预取
      // 正文、不签发历史 ref（§3.2.5 封存时机＝执行槽位取得；初始内容提取与判定面输入
      // 建立在 start 回调之后、审查计时之内）。生效配置快照同批冻结，后来的配置不能扩权
      // 在飞请求；请求结束 dispose（scope/ref/游标清空，此后一切复用返回 stale）：租约清理
      // 与正常收尾两处幂等调用，停止路径同样释放。
      const historyBudget = requestBudget;
      let historyPatterns;
      let historyBudgetMs;
      try {
        const listed = cfg?.context?.redactPatterns;
        // 快照持值拷贝（与下方 toolContext 同款）：宿主若以原地改数组的方式更新清单，也不得
        // 穿透在飞请求的脱敏清单（design §3.4 清单随快照冻结——送出边界脱敏用）。
        historyPatterns = Array.isArray(listed) ? [...listed] : [...DEFAULT_REDACT_PATTERNS];
        // 工具时限 0 透传（requirements §5.3「0 立即超时」）：零预算在隔离层即占位、不悬停；
        // 仅缺省／非法（非有限数或负值）回退 5s 缺省预算。
        const toolTimeout = cfg?.reviewer?.toolTimeoutMs;
        historyBudgetMs = Number.isFinite(toolTimeout) && toolTimeout >= 0 ? toolTimeout : 5000;
      } catch {
        historyPatterns = [...DEFAULT_REDACT_PATTERNS];
        historyBudgetMs = 5000;
      }
      // 关闭意图先于封存（design §3.2.4 接线次序）：历史工具或上下文总开关关闭
      //（迁移层关闭原因／context.maxEntries=0／evidence.history.enabled=false）时不调用
      // hostSessionFacts——不取观察租约、不预取父链，委派会话也不能借封存路径触达上级历史；
      // 门面经同一关闭原因求值直接呈现禁用态（两侧判定同源，见 historyClosedReasonOf）。
      const historyClosed = historyClosedReasonOf(cfg);
      // 送出边界页批脱敏通道（§3.2.4 惰性送出边界）：事实面捕获原文、判定面消费原文；
      // 装配不派发任何脱敏作业——本通道只在历史工具**返回前**对本页入选条目一次批量执行
      //（一次批量调用，内部按 1 MiB 输入上限分成若干串行隔离作业），失败换占位不回原文（§3.5.1 隔离批次、主线程不执行配置正则）。
      const historyRedactBatch = (texts, suffix) => redactBatchField(texts, historyPatterns, {
        budgetMs: historyBudgetMs,
        signal: reviewSignal,
        correlation: `history:${opts?.id ?? 'unknown'}${suffix}`,
      });
      /**
       * 固定范围封存（design §3.2.5；时机＝执行槽位取得、审查开始之后）：单一库存一次
       * 观察——`hostSessionFacts` 按源独立截断（先本会话、后父链逐层），本会话封存数组
       * 同时供初始采集（sealed session facade——补取翻页读固定版本）与历史工具视图消费；
       * 判定面（识别、片段核验、关系核验）在原文上执行（§3.2.4），装配不产生脱敏作业；
       * 脱敏只在历史工具返回前的送出边界按页批量执行（一次批量调用，内部按 1 MiB 输入上限分成若干串行隔离作业，条目不跨作业拆分；送出体按 scope
       * 分桶缓存、同事件跨工具复用）。捕获四键（§3.6）按原文预扣结清；本会话捕获被共享账本拒绝时
       * 初始采集按缺证处理（不活读原会话，稳定标记 material-scope-incomplete 进结算检查
       * 与 materialScope 覆盖结论）；读取失败形回退原会话由采集亲见失败如实标记。本会话
       * 来源覆盖结论无条件 sealed 的依据见 assembleHistoryForRequest 的 rc.5 核验注记
       *（宿主待处理队列即日志事件投影，同源重放可证覆盖完整），不虚构覆盖、不静默等待。
       * 封存后：不并入新消息／更正／撤销，不重判、不重启审查（旧「版本变化→重采→重判」
       * 接线已删）；原请求取消仍经 reviewSignal 即时停止；内部重试（审查循环回喂补正）复用
       * 同一 materialScope 与预算，不重新封存。
       * @param {string} suffix - reviewId 后缀（重试用同一封存，无新后缀）。
       * @returns {Promise<{evidence: object, facade: object, bundle: object|null}>} 封存产物。
       */
      const sealOf = async (suffix) => {
        const bundle = historyClosed === null
          ? await hostSessionFacts({
            session,
            includeToolResults: cfg?.context?.includeToolResults !== false,
            sessionQuery: () => {
              try {
                return ctx.get?.('sessionQuery');
              } catch {
                return undefined;
              }
            },
            signal: reviewSignal,
            // 共享账本（§3.6 捕获预扣）：会话快照与父链预取按原文预扣结清四项捕获预算，
            // 到界停止捕获并按 markers 如实登记；账本缺席（直调路径）保持现行行为。
            budget: historyBudget,
          })
          : null;
        const facts = bundle?.facts ?? null;
        // 本会话封存数组（固定版本）：脱离宿主租约的拷贝——初始采集经 facade 读它，
        // 封存后宿主追加（新消息/更正/撤销）不再并入；翻页语义与宿主 snapshotEvents 相同
        //（Array.slice）。
        const sealedRaw = typeof facts?.rawEventsOf === 'function' ? facts.rawEventsOf(session.id) : null;
        // sealedRaw 缺席二分（§3.2.5 步骤4 缺证判别）：「读取失败／接口缺面」
        //（bundle.own.readFailed，含 facts 为 null 的会话形态不可用；historyClosed 时
        // bundle 为 null、从未尝试捕获，同属可回退形）回退原会话——collectContext 的
        // readEvents 亲自撞见失败并记 transcript-read-failed，不拿空数组冒充成功读取；
        // 「读取成功但捕获被共享账本拒绝」（readFailed=false 且 captured=false）**不得**
        // 以原会话活读替代——那是一次未计量、未封存的新观察，会绕开刚拒绝它的捕获预算。
        // 初始采集按缺证处理（collectContext 以 captureRefused 短路，全程不触碰快照），
        // 稳定标记 material-scope-incomplete 进降级清单、settlementChecks 的
        // fixedVersion.reason 与 materialScope 覆盖子形态。
        const ownCaptureRefused = bundle !== null && bundle.own?.readFailed !== true && Array.isArray(sealedRaw) !== true;
        const sealedSession = Array.isArray(sealedRaw)
          ? {
            ...session,
            snapshotEvents: (from, to) => (from === undefined ? [...sealedRaw] : sealedRaw.slice(from, to)),
          }
          : session;
        const sealedEvidence = await collectContext(
          sealedSession,
          cfg.context,
          {
            budget: historyBudget,
            signal: reviewSignal,
            ...(ownCaptureRefused ? { captureRefused: true } : {}),
          },
          cfg?.migration?.legacyHistoryCaps,
          { callId: request?.callId, allowCrossTurn: cfg?.authorization?.allowCrossTurn === true, headerOf },
        );
        const facade = await assembleHistoryForRequest({
          reviewId: `${opts?.id}${suffix}`,
          session,
          cfg,
          budget: historyBudget,
          deps: {
            facts,
            delegationMarkers: bundle?.markers,
            ...(ownCaptureRefused ? { ownCaptureRefused: true } : {}),
            lang: agentLang,
            signal: reviewSignal,
            redactBatch: (texts) => historyRedactBatch(texts, suffix),
          },
        });
        // materialScope 补记未消费输入投影（§3.2.5 单一库存记录面）：封存时点的 pending
        // 摘要随记录携带，供结算复核与 §8.2 投影；封存后到达的输入不并入（不静默等待）。
        if (facade.enabled === true) {
          try {
            facade.materialScope.pendingDigest = typeof sealedEvidence.pendingDigest === 'string'
              ? sealedEvidence.pendingDigest
              : (Array.isArray(sealedRaw) ? pendingInboxDigestOf(sealedRaw) : null);
          } catch { /* 摘要不可得＝如实空值，不改判 */ }
        }
        return { evidence: sealedEvidence, facade, bundle };
      };
      // 依据登记门面（design §3.2.2/§3.2.4，允许出口的依据核验＋结算记录）：按请求快照装配——
      // 动作结构分类固定 effect 下限、初始可信行资格表（seq 引用核验面）、历史 ref 查询
      //（historyFacade.refInfo，含指令片段清单）与历史可用性（必须核对路径的实际调用前提）。
      // 封存段（sealOf 之后）以封存证据建立；封存后不重建（无重判——§3.2.5）。
      const classifyOf = () => classifyAction({ toolName: request?.toolName, command: located?.command ?? request?.command });
      const basisFacadeOf = (evidenceObj, facade) => createBasisFacade({
        lang: agentLang,
        allowCrossTurn: cfg?.authorization?.allowCrossTurn === true,
        // 轮次锚点组（design §3.2.2 会话内轮次空间）：own 行按发起会话当前轮在本日志
        // 空间比较；来源 scope 的 ref 经历史门面的 provenTurnOf（已证明派出轮，属来源
        // 会话空间）判定——不退回跨日志数值比较。
        turnAnchors: {
          currentTurn: Number.isSafeInteger(evidenceObj?.currentTurn) ? evidenceObj.currentTurn : null,
          provenTurnOf: (scopeKey) => (typeof facade?.provenTurnOf === 'function' ? facade.provenTurnOf(scopeKey) : undefined),
        },
        classify: classifyOf(),
        trustedRows: Array.isArray(evidenceObj?.trusted?.rows) ? evidenceObj.trusted.rows : [],
        refInfo: (token) => facade.refInfo(token),
        // 补齐回喂数据源（§3.2.2）：seq 路径完整性错误按送达键取存活 ref 与已读区间——
        // 注入缺席时登记面回落无区间文案并仍拒绝（fail-closed）。
        refTokenOf: (scopeKey, seq) => (typeof facade.refTokenOf === 'function' ? facade.refTokenOf(scopeKey, seq) : null),
        deliveriesOf: (scopeKey, seq) => (typeof facade.deliveriesOf === 'function' ? facade.deliveriesOf(scopeKey, seq) : null),
        historyAvailable: facade.enabled === true,
        // 承载面已送达正文查询（design §4.6 授权引文核对的①原文对应面）：seq→初始可信行
        // 送出正文（trusted.rows[].text，§4.6 seq 承载面）；ref→历史视图该事件已送达脱敏
        // 正文（facade.deliveredTextOf）。文本不可得＝undefined，basis 侧按 quote-not-in-row
        // fail-closed 拒（不静默跳过核对）。
        citedTextOf: (cited) => {
          if (cited === null || typeof cited !== 'object') return undefined;
          if (typeof cited.ref === 'string' && cited.ref.length > 0) {
            return facade.enabled === true && typeof facade.deliveredTextOf === 'function'
              ? facade.deliveredTextOf(cited.ref)
              : undefined;
          }
          if (Number.isSafeInteger(cited.seq) === true) {
            const row = (Array.isArray(evidenceObj?.trusted?.rows) ? evidenceObj.trusted.rows : [])
              .find((candidate) => candidate?.seq === cited.seq);
            return typeof row?.text === 'string' && row.text.length > 0 ? row.text : undefined;
          }
          return undefined;
        },
        // 引用后可信变更的提供核验（design §3.2.2）：历史门面持视图与列举/送达记账；
        // 发起会话的初始可信行由本侧按当前证据行表注入（「初始在场」通道，键语法见
        // `initialProvidedKeysOf`——初始省略的输入＝未提供，经历史工具逐输入列举／读取
        // 补齐；消费状态不改变「已呈现」事实）。
        ownScopeKey: () => (facade.enabled === true ? facade.ownScopeKey() : undefined),
        laterCheck: (cited) => {
          if (facade.enabled !== true) return [];
          const own = facade.ownScopeKey();
          if (own === undefined) return [];
          const provided = new Map([[own, initialProvidedKeysOf(evidenceObj?.trusted?.rows, evidenceObj?.pending?.rows)]]);
          return facade.provisionFailures(cited, provided);
        },
        // 请求内 localRef 记录表查询（design §3.2.1 designated 关联项）：read_file
        // 成功页的签发记录挂 toolContext 键控的请求状态（readonly-tools 的 WeakMap），经
        // localRefInfoOf 只读暴露；跨请求 token 查不到。历史禁用态（disabledFacade）与
        // 查询面不可用按「不可用」返回 undefined——basis 侧对带 designated 的引用拒绝，
        // 不静默通过。绑定面条目做防御性获准根复核（校验项 c）：记录表记录的读取路径经
        // mapPath 仍落在同一授权根才有效（root-rejected 后签发的不可能存在，此处复核）。
        localRefInfo: (token) => {
          if (facade.enabled !== true) return undefined;
          const info = typeof tools.localRefInfoOf === 'function' ? tools.localRefInfoOf(toolContext, token) : undefined;
          if (info === undefined) return undefined;
          if (info.face === 'nt') {
            try {
              const mapped = toolContext.localEvidence?.mapPath?.(info.path);
              if (mapped?.ok !== true || mapped.rootPath !== info.rootPath) return undefined;
            } catch {
              return undefined;
            }
          }
          return info;
        },
        // 请求内 localRef 记录表枚举（design §3.4 程序侧锚定的只读投影）：面不可用
        //（历史禁用态、工具实例缺方法）返回 undefined——锚定扫描整体缺席，不锚定也不
        // 拒绝；nt 条目做与 localRefInfo 同口径的防御性获准根复核，复核不过的条目不进投影。
        localRefListOf: () => {
          if (facade.enabled !== true) return undefined;
          if (typeof tools.localRefListOf !== 'function') return undefined;
          let list;
          try {
            list = tools.localRefListOf(toolContext);
          } catch {
            return undefined;
          }
          if (Array.isArray(list) !== true) return undefined;
          return list.filter((info) => {
            if (info === null || typeof info !== 'object') return false;
            if (info.face !== 'nt') return true;
            try {
              const mapped = toolContext.localEvidence?.mapPath?.(info.path);
              return mapped?.ok === true && mapped.rootPath === info.rootPath;
            } catch {
              return false;
            }
          });
        },
        // 引用时再核（design §3.2.1 designated 四查之 b／c；§3.4）：依据登记时经绑定面
        // 重开句柄比对对象身份（文件 id）＋重读整文件比对 SHA-256 与登记代次，并复核
        // 获准根与敏感围栏——身份变化＝同名替换、哈希变化＝改写，均拒绝。查询面不可用＝
        // 门面按不可用拒绝（不静默通过）。
        localRefReverify: (token) => (typeof tools.reverifyLocalRef === 'function'
          ? tools.reverifyLocalRef(toolContext, token)
          : undefined),
        // 登记钉住通道（design §3.4「已被依据登记引用的 token 从容量淘汰中钉住」）：依据
        // 登记成功时由门面对 designated 引用的 token 调用——钉住条目不参与记录表容量淘汰，
        // 已成立指定不自我失效（结算点再核仍可命中）。通道故障不改变登记判定。
        pinLocalRef: (token) => {
          if (typeof tools.pinLocalRef === 'function') tools.pinLocalRef(toolContext, token);
        },
        // 指令根族查询（design §3.2.1 designated 第四件事路径同一性核对）：`~/` 形
        // originPath 展开所需主目录根（宿主全局指令候选所在）与工作区根（宿主确认
        // workspaceRoot，§3.4）。对应根缺席＝该根族不可证，指定例外 fail-closed 拒绝，
        // 不按 localRef 的任意获准根比对（防仓库内可控片段与主目录同名文件互冒）。
        instructionRoots: () => {
          const workspaceRoot = toolContext.localEvidence?.workspaceRoot;
          return {
            homeRoot: homedir(),
            workspaceRoot: typeof workspaceRoot === 'string' && workspaceRoot.length > 0 ? workspaceRoot : undefined,
          };
        },
      });
      if (lease !== undefined && lease !== null) {
        lease.addCleanup(() => {
          try {
            historyFacade?.dispose();
          } catch { /* dispose 失败不阻塞其余清理。 */ }
        });
      }
      let result;
      // 租约结束时机（design §5.1.1）：收尾分双点——gate 在请求级收尾（人工等待落定、通知
      // 与结算记录全部写完）回调登记的通知是「请求终态点」（settle）；任务体收尾（含模型流
      // 退净）是「任务退出点」（workExited）。占位 token、request 登记与清理在双点到齐后由
      // 租约恰一次执行：仅先返回审批结果而任务未退出时不提早释放（三窗计数不越界）；任务先
      // 退出而人工等待仍在收尾时清理不提早执行（撤卡与人工通道释放随请求结算）。
      // 无登记回调的直调契约没有人工段，只有任务退出一点——finish 在任务体收尾全量执行。
      let leaseSettleChannel = false;
      if (typeof onRequestSettle === 'function') {
        try {
          onRequestSettle(() => {
            lease?.settle();
          });
          leaseSettleChannel = true;
        } catch {
          leaseSettleChannel = false;
        }
      }
      // 审查记录收束落盘（design §8.2「审查收束只产一条 review」）：请求级记录回调不直接写
      // 存储——暂存本请求的记录素材，任务体收束时落同一条盘；外层 finally 覆盖任务体异常路径
      //（封存结论缺失如实，不伪造）。记录回调在收尾界脱敏后异步触发：收束前有界等待它到达
      //（收尾脱敏预算 1s 量级，等待上限 2s），等待超时的迟到回调自落——记录通道不阻塞审批
      // 收束。
      let reviewEntry;
      let reviewEntrySeq = 0;
      let reviewEntryRecorded = false;
      let reviewEntryArrived = Promise.resolve();
      let reviewEntryWaiter;
      let reviewClosed = false;
      const recordReviewEntry = () => {
        if (reviewEntryRecorded === true || reviewEntry === undefined) return;
        reviewEntryRecorded = true;
        try {
          storeSnapshot.record({ ...reviewEntry }, reviewEntry?.tracePlan);
        } catch { /* 记录通道故障不改变审批（trace-store 永不 reject，此处双保险） */ }
      };
      /** 收束一次审查记录：有界等待素材到达后落盘（幂等；重复调用零开销）。 */
      const closeReviewRecord = async () => {
        reviewClosed = true;
        await Promise.race([
          reviewEntryArrived,
          new Promise((resolvePromise) => setTimeout(resolvePromise, 2000)),
        ]);
        recordReviewEntry();
      };
      try {
        // 调度入口回调（design §4.3「等待点一律入已武装竞速」）：进入调度器排队前同步触发
        //（装配段只剩配置读取/路由解析/规则准备，事实面观察与初始采集全部在审查
        // 开始回调之后的封存段——排队等待不预取正文、不签发历史 ref），入队即清装配计时器
        //（排队段预算另行按两态承担，见 gate 的 armReviewBudget）；回调故障不改变调度。
        try {
          onQueueEnter?.();
        } catch { /* 调度入口回调故障不改变排队 */ }
        result = await scheduler.run(
          { sessionId, callId: request?.callId, ...(modelKey !== undefined ? { modelKey } : {}) },
          async (queueMs) => {
            // 审查开始回调（design §5.1）：出队交接复核后、发起审查前触发——gate 借此在同一
            // 同步块清除排队段预算计时器并按剩余预算武装真实审查计时器（排队是否计入预算按
            // 请求快照的 concurrency.queueCountsTowardReview 两态，默认不计入，见
            // armReviewBudget）并补写卡片审查截止；默认态回调未触达（本任务体不执行）时计时器
            // 保持占位，队列段的超时由排队上限结算；开启态由 gate 的排队段预算计时器承担，
            // 不按审查超时补计。
            onReviewStart?.(queueMs);
            // 计时锚点（design §8.5 reviewMs 口径）：审查开始回调之后、范围封存（sealOf）
            // 之前记录并注入审查器——reviewMs 自范围建立起算（含封存与历史门面装配段），
            // 不含排队段（queueMs 另行随响应透传）；锚点缺失时审查器回退入口时点并如实
            // 缺段，不倒推伪造。
            const reviewStartedAt = Date.now();
            // —— 固定范围封存（design §3.2.5）：执行槽位取得、审查开始回调之后执行（初始
            // 初始内容提取与判定面输入建立在审查计时之内；排队等待不预取正文、不签发历史
            // ref）。单一库存一次观察，封存后不并入新消息／更正／撤销——见 sealOf 注记。 ——
            const sealed = await sealOf('');
            evidence = sealed.evidence;
            historyFacade = sealed.facade;
            basisFacade = basisFacadeOf(evidence, historyFacade);
            /**
             * 单次审查执行（封存产物随请求固定；内部重试复用同一封存——§3.2.5 不重新封存）。
             */
            const reviewOnce = (reviewId, evidenceObj, facade, basis) => {
              const seq = reviewEntrySeq + 1;
              reviewEntrySeq = seq;
              reviewEntryArrived = new Promise((resolvePromise) => {
                reviewEntryWaiter = resolvePromise;
              });
              return reviewer.review(request, located, mergedOf(evidenceObj), cfg, {
              ...reviewerOpts,
              id: reviewId,
              tools: taskTools,
              // 历史工具门面（§3.2.4）与共享账本（§3.6）随请求进入审查循环：工具并入送模工具表、
              // scope 清单行随证据段，账本由循环按预扣-结清执行；门面 dispose 在请求收尾（见上）。
              history: facade,
              // 依据登记门面（§3.2.2/§3.2.4）：record_authorization_basis 并入送模工具表、允许出口
              // 由审查器结算前核验（缺依据的 allow 不兑现，回喂一次补正后仍缺按 error 收敛）。
              basis,
              budget: historyBudget,
              queueMs,
              // reviewMs 计时锚点（design §8.5）：范围建立（封存）前记录的时点——审查器
              // 据此把封存段计入 reviewMs；缺失时按审查器入口时点回退（见上锚点注记）。
              reviewStartedAt,
              // 停止中止桥的信号（含原信号全部取消来源）随请求进入审查器——中止分类按
              // signal.reason 现读，桥接不改判原取消口径。
              signal: reviewSignal,
              // 请求级记录回调覆盖（design §8.2）：本请求的审查记录进入口快照存储，采集计划随
              // entry.tracePlan 透传——在飞请求不被后续配置改写采集档；实际写入发生在任务体
              // 收束点（见 closeReviewRecord）。
              onReview: (entry) => {
                if (seq !== reviewEntrySeq) return;
                reviewEntry = entry;
                reviewEntryWaiter?.();
                // 收束已过（等待超时后迟到）：立即落盘暂存素材。
                if (reviewClosed === true) recordReviewEntry();
              },
            });
            };
            let value = await reviewOnce(opts?.id, evidence, historyFacade, basisFacade);
            // —— 允许出口核验（design §4.5 步骤2；§3.2.5 修订）——
            // 旧「重新观察→版本比对→作废重判」接线已删：固定范围封存后不并入新事件（新
            // 消息／更正／撤销一概不进本请求），步骤2 的依据／固定范围核验在同一请求内注册
            // 面上执行——依据门面（basisFacade）在 reviewer 结算前核验：refs 命中请求内签发
            // 注册（封存 scope、固定版本）、指令引用片段合格、整事件送达记账成立；refs 的
            // 签发与核验共用同一注册，不可能越出封存范围。人工竞速与原请求取消按既有口径：
            // gate 竞速先结算即弃置迟到结论（superseded），取消经 reviewSignal 即时中止在飞
            // 流。封存后到达的更正／撤销属后续请求的材料，不并入、不重判、不重启审查。
            // 计数接线（design §5.3）：record 在任务体内结算；superseded（gate 他路先结算中止，
            // 非通道故障）不计数（一次审批恰一次）。
            if (value.superseded !== true) scheduler.record(value.decision);
            // 审查收束落唯一一条记录：旧允许前复核结论字段（revalidated 等）随固定范围封存
            // 不再产生（记录 schema 保留兼容读取，requirements §7.1 的复盘诉求由 materialScope、
            // 封存降级标记与 §8.2 投影承接）。
            await closeReviewRecord();
            // 拒绝通知的授权上下文说明素材（gate 的 authInsufficiencyOf）随判定携带（装配段
            // 不采集证据，deny 通知按审查实际消费的封存证据说明采集面缺口）。
            return { ...value, evidence };
          },
          // 取消贯通（design §5.1）＋占位登记（design §5.1.1）：审查中止信号（桥接信号，含原
          // 信号全部取消来源）进调度器——排队中被中止即移出队列、许可交接处复核，已中止不执行
          // 任务（不发起 llm.stream）；取得许可时的一次性占位 token 登记进请求租约，三窗计数在
          // 任务真正结束或已确认停止后才释放。
          {
            signal: reviewSignal,
            ...(lease !== undefined && lease !== null ? { onPermit: (token) => lease.takePlaceholder(token) } : {}),
          },
        );
      } finally {
        // 收束回退：任务体异常（封存段采集抛错等）未经收束点时，已暂存的审查记录素材仍落盘
        //（封存结论缺失如实）；正常路径 closeReviewRecord 已执行，此处幂等零开销。
        await closeReviewRecord();
        // 结算守卫（任务退出点，design §5.1.1）：审查任务结束即释放调度占位与历史门面
        // （幂等；租约缺位路径同样释放 scope/ref/游标）。租约收尾双点汇合——有请求级收尾
        // 通知通道时此处只标记任务退出（workExited），占位与清理等请求终态点到齐后恰一次
        // 执行；直调契约无第二点，finish 在此全量收尾。本地取证会话同批收尾——绑定根句柄
        // 全部关闭（幂等）。
        try {
          historyFacade?.dispose();
        } catch { /* dispose 失败不影响结算。 */ }
        try {
          await localEvidence.dispose();
        } catch { /* 同上。 */ }
        if (leaseSettleChannel) lease?.workExited();
        else lease?.finish();
      }
      if (result.ok !== true) {
        if (result.aborted === true) {
          // 排队中止（请求已取消，design §5.1）：审查未执行——取消的结算与审计由 gate 的竞速
          // 路径承担（cancelled/signal），此处不写 error 审计行、不计数，只按被替代形状返回
          // 观测值；迟到到达时被 gate 竞速丢弃，不改判、不重复通知。审查计时器在出队回调才
          // 武装，排队段不出现审查超时中止形态（design §5.1）。
          return {
            decision: 'error',
            reason: agentT(agentLangOf(cfg), 'sched.notRun').replaceAll('{reason}', String(result.reason)),
            toolCalls: 0,
            fields: {
              degraded: result.reason,
              tools: 0,
              reason: agentT(agentLangOf(cfg), 'sched.notRun').replaceAll('{reason}', String(result.reason)),
            },
            superseded: true,
            stage: 'queue',
          };
        }
        // 并发/排队/冷却未执行审查：按审查失败处理，由 gate 依 fallback 结算（error 判定 → 通道故障模板）。
        // 排队超时属于「没等到结论」，标记 timedOut 并带上真实环节与时限，让注入文案写明是排队超时、时限是排队等待上限
        // （design §4.4 的超时模板；写成「审查超时 <reviewer.timeoutMs>」会是假信息）。
        // 冷却未执行点明冷却语义：拒绝密集或故障密集都会打开，主模型得到「稍后重试或报告用户」的指引。
        // 结果说明随请求语言渲染（需求 §5.6：language.agent 管辖插件自产文案；环节码原值保留）。
        const reason = result.reason === 'breaker-open'
          ? agentT(agentLangOf(cfg), 'sched.breakerOpen')
          : agentT(agentLangOf(cfg), 'sched.notRun').replaceAll('{reason}', String(result.reason));
        const fields = { degraded: result.reason, tools: 0, reason };
        audit({ id: opts?.id, phase: 'review', source: 'queue', decision: 'error', ...fields });
        return {
          decision: 'error',
          reason,
          toolCalls: 0,
          fields,
          // 结算记录的环节观测（design §8.4）：队列已满与冷却未执行发生在调度环节（stage=queue）；
          // 排队超时是 timeout＋stage=queue，实际等待时长由 queueMs 承载；时限取失败包络携带的
          // 实例等待上限（design §5.1）——不在结算时现读配置，排队期间的配置变化既不改实际时限、
          // 也不改写通知内容；包络为纯数值，缺失时由 gate 按审查时限回退。
          stage: 'queue',
          ...(result.reason === 'queue-timeout'
            ? {
              timedOut: true,
              timeoutStage: 'queue',
              timeoutMs: result.timeoutMs,
              queueMs: result.queueMs,
            }
            : {}),
          // 交接处冷却复查拒绝携带实际排队时长（design §5.1／§8.4）：转人工超时结算经审查结论
          // 带入该字段；入队前的冷却拒绝没有等待期、字段缺失。
          ...(result.reason === 'breaker-open' && result.queueMs !== undefined
            ? { queueMs: result.queueMs }
            : {}),
        };
      }
      return result.value;
    },
    timer(ms, onFire, label) {
      let settle;
      const promise = new Promise((resolvePromise) => {
        settle = resolvePromise;
      });
      // 入参上界由 config 层保证 ≤ 2^31-1（毫秒字段 .max(2147483647)），setTimeout 不会溢出。
      const handle = setTimeout(() => {
        let value;
        try {
          value = onFire();
        } catch (error) {
          // 回调抛错按固定错误形状结算，不产生 undefined——undefined 会让 gate 取 `first.kind` 抛
          // TypeError、退化成 error 结算，超时语义与「计时回调抛错」标记双双丢失；
          // label 由 gate 的 armTimer 传入，闭集为 'review'/'human'/'assembly'（'assembly'
          // 的竞速结果在 gate 装配分支就地结算），结算据此选超时环节。
          value = { kind: 'callback-error', side: 'timer', label, error };
        }
        settle(value);
      }, ms);
      return {
        promise,
        clear() {
          clearTimeout(handle);
        },
      };
    },
    onAbort(signal, onFire, label) {
      if (signal === undefined || signal === null) {
        return { promise: new Promise(() => {}), clear() {} };
      }
      let settle;
      const promise = new Promise((resolvePromise) => {
        settle = resolvePromise;
      });
      // 监听器抛错不得冒泡成未捕获异常——按取消方向的固定错误形状结算，由 gate 按本义结算为 cancelled。
      const listener = () => {
        try {
          settle(onFire());
        } catch (error) {
          settle({ kind: 'callback-error', side: 'abort', label, error });
        }
      };
      if (signal.aborted === true) queueMicrotask(listener);
      else signal.addEventListener('abort', listener, { once: true });
      return {
        promise,
        clear() {
          signal.removeEventListener('abort', listener);
        },
      };
    },
    // 人工应答通道（design §12.5）：接管请求的人工应答不再下传宿主瀑布，gate 经此登记
    // 「等待人工」，answerPending RPC 兑现；内存态由协调域持有、跨配置代次共用（design
    // §5.1.1），随域真实停止清空。
    humanAnswer: (sessionId, approvalId) => humanChannel.wait(sessionId, approvalId),
    humanRelease: (sessionId, approvalId) => humanChannel.release(sessionId, approvalId),
    // 真实关闭的判定标记（design §12.5）：gate 先查它在场再比对错误 `code`——无 code 的普通
    // 错误不得因与缺省值全等误判为关闭，缺省装配（无此键）时全部按普通内部异常处置。
    humanClosedCode: HUMAN_CHANNEL_CLOSED,
    inject(agent, text) {
      // 消息源必须是 v4 生产者自有形状（lib/source.js 单一权威）；kind 取字面量 `plugin`
      // 的形状会被宿主行准入拒绝并中断当轮。
      // 宿主 inject 的异常原样上抛，交 gate 注入通道的 catch 留痕（decide 行 degraded 并入
      // inject-fail，design §4.4／§8.2）——这里不吞异常，否则该降级标记在生产路径不可达。
      agent?.inject?.(injectionMessage(text));
    },
    audit,
    cfg: current,
  };
}

/**
 * 审查记录目录（design §8.3）：`$DSH_HOME/approve-for-me/reviews/`。
 * home 取法与拒止围栏同源（lib/readonly-tools.js 的 `dshHome`）：自己写在哪就拒读到哪。
 * @returns {string} 绝对路径。
 */
function reviewsDir() {
  return join(dshHome(), 'approve-for-me', 'reviews');
}

/**
 * 跨代唯一的审查记录存储提供器（design §8.3「跨代唯一存储」/§5.1.1）。
 * 实例按存储根登记在进程注册表：同一审批域全部代次取得同一 traceStore 租约——会话窗口、
 * 写队列、轮转、清扫、保护登记与未持久化状态不按代次复制；不同域指向同目录不打开第二写者
 * （storage-owner-conflict，记录缺失可见），存储根变化不静默切换。事实源仍是 JSONL：实例只
 * 维护回读窗口并按需重放，签名只含 `capture|maxRecords|maxBytes`——它们改变落盘形状，变化时
 * 在原实例上 `reconfigure`（窗口即时裁剪到新上限），不重建实例；**只有当前配置所有者可发布
 * trace 重配**：旧代 provider 的迟到调用（首调复用与签名变化两路）都被 `isCurrent` 守卫拦下，
 * 不得以自身读取器覆盖新值。脱敏清单不在签名里、也不在本代闭包里（跨代脱敏读取要求）：读取器经
 * 协调域按消费时点取当前所有者的生效配置（`domain.currentOwnerConfig()`），模式热改即时生效、
 * 跨代换所有者即时生效，均不依赖签名变化触发的重配，也不依赖新代 provider 的惰性首调；重配
 * 与换发仅覆盖落盘形状（capture／maxRecords／maxBytes）的变更。导出供
 * test/trace-store.test.mjs 直测跨代换发与守卫行为。
 * @param {object} domain - 协调域（存储租约所有者）。
 * @param {object} generation - 本代句柄（mount 返回值；租约随本代请求落定释放）。
 * @param {() => object} current - 读取当前生效配置。
 * @param {(fields: object) => void} audit - 审计入口。
 * @returns {() => object} 取存储实例的函数（同域恒为同一实例）。
 */
export function createTraceStoreProvider(domain, generation, current, audit) {
  let store;
  let owned = false;
  let signature = '';
  let reported;
  /**
   * 构造本代详情字段脱敏读取器闭包（被调用时按消费时点经协调域取当前所有者的生效配置）：
   * 清单取 `context.redactPatterns`，预算取 `reviewer.toolTimeoutMs`；详情字段走隔离通道
   * （§3.5.1），`redactField` 在工作者内编译与替换、永不拒绝，写队列按 Promise 等待。
   * 读取器不捕获本代配置（同一跨代读取要求）：经 `domain.currentOwnerConfig()` 取当前所有者
   * 的 `readConfig` 结果——新代挂载 commit 后即使其 provider 尚未激活（惰性首调未发生），
   * 共享实例上残留的旧代闭包也按消费时点读到新代清单；旧代 ctx 拆除导致本代 `current`
   * 抛错的形态同样不再回退固定默认清单。域读取器整体不可用（所有者未登记、无读取器或
   * 读取抛错）时按 `DEFAULT_REDACT_PATTERNS` 占位——这是唯一保留的默认清单回退形态。
   * @returns {(text: string) => Promise<string>} 详情字段脱敏函数。
   */
  const traceRedactReader = () => (text) => {
    let listed;
    let budgetMs;
    const cfg = domain.currentOwnerConfig?.();
    try {
      listed = cfg?.context?.redactPatterns;
      // 工具时限 0 透传（requirements §5.3「0 立即超时」）：零预算在隔离层即占位、
      // 不悬停；仅缺省／非法（非有限数或负值）回退 5s 缺省预算。
      const toolTimeout = cfg?.reviewer?.toolTimeoutMs;
      budgetMs = Number.isFinite(toolTimeout) && toolTimeout >= 0 ? toolTimeout : 5000;
    } catch {
      listed = undefined;
      budgetMs = 5000;
    }
    return redactField(text, Array.isArray(listed) ? [...listed] : [...DEFAULT_REDACT_PATTERNS], {
      budgetMs,
      correlation: 'trace',
    });
  };
  return () => {
    // 生效配置读取防抛（design §4.1）：读取抛错时按默认采集档（summary｜200｜8192）继续落盘。
    let trace = {};
    try {
      trace = current()?.ui?.trace ?? {};
    } catch {
      trace = {};
    }
    const next = `${trace.capture ?? 'summary'}|${trace.maxRecords ?? 200}|${trace.maxBytes ?? 8192}`;
    if (store === undefined) {
      // 共享存储租约（design §5.1.1/§8.3）：按存储根取得唯一写入所有者登记下的同一实例。
      const acquired = domain.acquireTraceStore({
        root: reviewsDir(),
        factory: () =>
          createTraceStore({
            dir: reviewsDir(),
            capture: trace.capture,
            maxRecords: trace.maxRecords,
            maxBytes: trace.maxBytes,
            redact: traceRedactReader(),
            onDegrade: (fields) => audit(fields),
          }),
      });
      // 取得租约才缓存实例：降级（conflict／root-changed／unverified）期间继续返回当次
      // 结果但不缓存——根变更在旧根排空收尾后即可取得新根租约，下次调用重新求取即可
      // 完成切换；同一原因只审计一行，切换完成后如再降级可重新各审计一行。
      if (acquired.ok === true) {
        store = acquired.store;
        owned = true;
        reported = undefined;
        generation?.attachTraceLease?.(acquired.lease);
        signature = next;
        // 跨代复用同一实例时按本代现值原地重配并换发本代脱敏读取器（记录出口按消费时点
        // 生效清单脱敏）；仅当前配置所有者可重配——旧代 provider 迟到的首调（实例已由
        // 新代创建或复用）被 isCurrent 守卫拦下，不以旧代读取器覆盖新代。
        if (acquired.created !== true && generation?.isCurrent?.() !== false) {
          store.reconfigure({
            capture: trace.capture,
            maxRecords: trace.maxRecords,
            maxBytes: trace.maxBytes,
            redact: traceRedactReader(),
          });
        }
      } else if (reported !== acquired.reason) {
        // storage-owner-conflict：第二域不得打开写者或混读旧域记录——审批结算照常、记录缺失
        // 可见，不伪称已保存；storage-root-changed：不静默把旧请求写到新根，暂停新接管启动、
        // 继续服务原实例，旧根排空后自动取得新根租约；storage-root-unverified：根缺失。
        reported = acquired.reason;
        audit({
          phase: 'trace',
          action: 'skip',
          source: 'trace',
          degraded: acquired.reason,
          reason: `共享存储租约不可用（${acquired.reason}）：记录缺失可见，不伪称已保存`,
        });
      }
      return acquired.store;
    } else if (owned && next !== signature) {
      // 签名变化原地重配：在飞请求的采集档不受影响（record 携带请求入口快照的采集计划覆盖），
      // 无计划的写入（结算记录）按重配后的现行值整形；仅当前配置所有者可发布重配（design
      // §8.3），重配同时换发本代脱敏读取器（清单热改本就不依赖重配，换发覆盖跨代所有者
      // 变更后旧闭包仍被共享实例引用的形态）。
      if (generation?.isCurrent?.() !== false) {
        signature = next;
        store.reconfigure({
          capture: trace.capture,
          maxRecords: trace.maxRecords,
          maxBytes: trace.maxBytes,
          redact: traceRedactReader(),
        });
      }
    }
    return store;
  };
}

/**
 * 隔离计量路由表（design §3.6 隔离计量接线／取消传播）：请求键 → 该请求共享账本。装配期
 * 登记、请求结算（租约清理）即移除；模块级单表服务全部并发请求，不随请求重建。
 */
const isolationBudgetRoutes = new Map();

/**
 * 隔离记录的 correlation（`history:<id>`／`review-input:<id>`／只读工具的
 * `read-file-whole:<id>`／`tool-result:<id>`／`readonly-tool:<id>`）去首个冒号前缀后的
 * 请求键（旧重判轮次的 `-rvN` 后缀形态一并归并到原请求——历史记录兼容）。无法归请求（无冒号、未登记）为 `null`。
 */
function isolationRouteKeyOf(correlation) {
  if (typeof correlation !== 'string') return null;
  const at = correlation.indexOf(':');
  if (at <= 0) return null;
  const key = correlation.slice(at + 1);
  if (key.length === 0) return null;
  if (isolationBudgetRoutes.has(key)) return key;
  const base = key.replace(/-rv\d+$/u, '');
  if (base !== key && isolationBudgetRoutes.has(base)) return base;
  return null;
}

/**
 * 隔离派发前检查回调（design §3.6 预扣／取消传播，经 `setIsolationDispatchCheck` 注入）：
 * 账本中止（请求取消／任一路径结算）拒绝派发（CANCELLED）——隔离队列不再派发新作业；
 * `review-input` 等送模前脱敏按输入字节预扣 `scannedBytes`（隔离输入＝脱敏前原文扫描量，
 * 重试与重复出口照常计量），到界拒绝（BUDGET）。`history:*` 预脱敏不另预扣——其渠道字节
 * 数由 `hostSessionFacts` 的捕获预扣整体承担（同一段正文只计一次），只接受中止拒绝。
 * finalize 收尾与无法归请求的记录（审计分片、规则扫描、本地工具）不拦截：收尾界与机制
 * 上限自身设界，不复活已结算账本；回调抛错不改变隔离结果。
 * @param {object} record - 派发记录（`phase:'dispatch'`）。
 * @returns {{ok?: boolean, code?: string} | undefined} 拒绝时带稳定码。
 */
function isolationDispatchCheck(record) {
  if (record?.finalize === true) return undefined;
  const routeKey = isolationRouteKeyOf(record?.correlation);
  if (routeKey === null) return undefined;
  const budget = isolationBudgetRoutes.get(routeKey);
  if (budget === undefined || budget === null) return undefined;
  if (budget.isAborted?.() === true) return { ok: false, code: ISOLATION_CODES.CANCELLED };
  if (typeof record.correlation === 'string' && record.correlation.startsWith('history:')) return undefined;
  let reserved;
  try {
    reserved = budget.reserve('scannedBytes', record.inputBytes ?? 0);
  } catch {
    return undefined;
  }
  if (reserved !== undefined && reserved.ok !== true) {
    return { ok: false, code: ISOLATION_CODES.BUDGET };
  }
  return undefined;
}

/**
 * 隔离计量回调（design §3.6/§3.5.1，经 `setIsolationMeter` 注入执行器）：每个作业的结算
 * 记录按实际输入结清派发预扣——实际启动过（`queued`）的作业按实际输入落账（中途终止不退
 * 还额度），未启动（派发被拒／队满／零预算）只清预扣、不落账（未扫描的输入不冒充已扫描）。
 * `history:*` 渠道字节数由捕获预扣整体承担，不在此结清；模式字节与输出字节随记录可观测
 * ——账本暂无对应计量项，界仍由 §3.5.1 机制上限承担。无法归请求的记录不路由。
 * @param {object} record - 结算记录（`phase:'settle'`）。
 * @returns {void}
 */
function isolationMeterSink(record) {
  if (record?.finalize === true) return;
  const routeKey = isolationRouteKeyOf(record?.correlation);
  if (routeKey === null) return;
  const budget = isolationBudgetRoutes.get(routeKey);
  if (budget === undefined || budget === null) return;
  if (typeof record.correlation === 'string' && record.correlation.startsWith('history:')) return;
  try {
    if (record.queued === true) budget.settle('scannedBytes', record.inputBytes ?? 0);
    else budget.settle('scannedBytes', 0);
  } catch { /* 计量通道故障不改变隔离结果 */ }
}

/**
 * laterCheck 初始在场键集（design §3.2.2「初始待处理分节」注入面）：trusted 行按
 * `String(seq)`、待处理分节行按 `` `${seq}@${inputIndex}` `` 注入；inputIndex 缺席（防御
 * 形态）不加任何键——该条目按未提供处理，不退回 seq 级整事件豁免；非整数 seq 的行跳过。
 * 提取为纯函数供 laterCheck 装配与单测共用（同一键语法以 `provisionFailures` 的逐输入
 * 键为判源）。防御形态与提取前闭包的差异如实登记：非对象／非整数行**跳过**（提取前
 * trusted 表 null 行会抛 TypeError→laterCheck 抛错→该次登记按拒绝收束；现按「该行
 * 未提供」处理，方向不放松防线）；own scope 缺席由 laterCheck 调用方早退空数组（提取
 * 前以空 Map 调 provisionFailures）——生产接线不可达该差异（ref 引用先被 refFailure
 * 面按 own 缺席拒绝、seq 引用的 cited 构造要求 own 在场）。
 * @param {unknown} trustedRows - 证据对象的初始可信行表（evidence.trusted.rows）。
 * @param {unknown} pendingRows - 证据对象的初始待处理分节行表（evidence.pending.rows）。
 * @returns {Set<string>} 初始在场键集（空输入＝空集）。
 */
export function initialProvidedKeysOf(trustedRows, pendingRows) {
  const keys = new Set();
  for (const row of (Array.isArray(trustedRows) ? trustedRows : [])) {
    if (Number.isSafeInteger(row?.seq) === true) keys.add(String(row.seq));
  }
  for (const row of (Array.isArray(pendingRows) ? pendingRows : [])) {
    if (Number.isSafeInteger(row?.seq) !== true) continue;
    if (Number.isSafeInteger(row?.inputIndex) === true) keys.add(`${row.seq}@${row.inputIndex}`);
  }
  return keys;
}

/**
 * 注册应答者与状态服务。
 * @param {object} ctx - cordis 上下文（由 `approval`/`llm`/`sessions` 服务增强）。
 * @param {object} [config] - 组合配置入口值；volatile 字段是宿主原地更新的稳定引用。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  // 读通道：config 的 volatile 字段是稳定引用对象，宿主对"仅 volatile 值变化"
  // 原地更新引用、不重启插件——current() 每次现算 normalizeConfig（内部解包引用），重算即热改生效。
  // 兼容迁移层（design §6.1）叠在归一之上：按迁移表折算旧关闭意图与旧补取兼容上限，注入
  // evidence／authorization 分节与 migration 来源块，纯读取、不重写用户配置。
  // 用户覆盖来源（§6.1「用户覆盖来源」）：迁移层的用户层实参是 `ctx.fiber._config`（raw 层）——
  // schema 默认只材料化在 fiber.config（即本函数的 config 入参），不得进入 raw 层；键在 _config
  // 缺席＝无用户覆盖、在场＝显式值。装载构造、fiber.update() 与 volatile-only 提交三条路径都
  // 保持 raw 层最新，current() 每次现读（不缓存引用，fiber.update 换对象也跟随）。_config 缺席
  // 或与 config 同源（直测替身）＝来源不可辨认：不把生效值当用户实参传入——迁移层走缺 raw 层
  // 保守回退（正数兼容上限一律不启用）并记 raw-layer-unavailable 标记。
  const current = () => {
    const rawUserConfig = ctx?.fiber?._config;
    const rawUserUsable = rawUserConfig !== undefined && rawUserConfig !== null && rawUserConfig !== config;
    return applyConfigMigration(normalizeConfig(config), rawUserUsable ? rawUserConfig : undefined);
  };
  // 审计 reason 落笔前统一过 `context.redactPatterns`——并入同一读取器（thunk、热生效），
  // 收尾在 createAudit 层：prompt/raw/review/skip/降级等全部 reason 来源一次覆盖，未来新出口不再漏。
  // 生效配置读取防抛（design §4.1）：读取抛错时审计默认开启，按默认行预算与随包默认脱敏清单继续写。
  const audit = createAudit(() => {
    try {
      return { ...current()?.audit, redactPatterns: current()?.context?.redactPatterns };
    } catch {
      return { redactPatterns: DEFAULT_REDACT_PATTERNS };
    }
  });
  // 隔离执行器接入共享账本（design §3.6 隔离计量接线）：本代装配即注入派发前检查与计量
  // 两个回调——按 correlation 路由到各请求账本（路由表模块级），重复 apply 重复注入同一
  // 组回调，幂等。
  setIsolationDispatchCheck(isolationDispatchCheck);
  setIsolationMeter(isolationMeterSink);

  // 跨代协调域（design §5.1.1）：按宿主根对象与实际审批服务对象定位进程注册表中的域——
  // 服务身份按宿主服务的底层实例判定（approvalServiceOf 已还原 traceable 代理，宿主每次
  // 取回新建代理不构成服务更换）；模块重载只取回不覆盖；真实的服务更换时协调器先关闭旧域
  // 并等待其占位退出，新域在前任退净前保持发放暂停。本插件实例（apply 代次）只取得门面：
  // 注册表与请求租约不归单代 fiber 清空。
  let domain;
  try {
    domain = acquireDomain(hostRootOf(ctx), approvalServiceOf(ctx));
  } catch (error) {
    audit({
      phase: 'screen',
      action: 'skip',
      source: 'error',
      reason: `进程协调域不可用：${String(error?.message ?? error)}`,
    });
    writeStartupLine(current(), 'no answerer registered (coordinator unavailable)');
    return;
  }

  if ((current()?.enabled ?? true) === false) {
    // 真实停用（design §6.1/§5.1.1 第 6 行）：enabled=false 不是配置交接——走真实停止清理，
    // 不被误识别成仅配置交接；冷启动时域内无可清理项，停止收尾立即完成并删除注册表登记。
    // 审计出口同样收尾（§3.5.1 已结算后的必要记录走有界收尾出口；flush 失败不阻断停止）。
    domain
      .stop('disabled')
      .catch(() => {})
      .finally(() => {
        audit.flush?.().catch(() => {});
      });
    writeStartupLine(current(), 'no answerer registered (disabled by configuration)');
    return;
  }

  // 挂载本代（design §5.1.1）：同一审批域的重复插件挂载只允许一个配置所有者——冲突挂载
  // 显示不可用（不注册应答器，审批按宿主原路径继续）。breaker 属普通配置：每次重建随新代
  // 发布阈值，冷却记忆（起点、本次期限、计数与窗口）保留在共享核心，不隐式清零。
  let breakerCfg = {};
  try {
    breakerCfg = current()?.breaker ?? {};
  } catch {
    breakerCfg = {};
  }
  const generation = domain.mount({
    readConcurrency: () => current()?.concurrency,
    // 生效配置读取器（跨代脱敏读取器口径）：登记进协调域的当前所有者，跨代共享的记录脱敏消费面经
    // domain.currentOwnerConfig() 按消费时点取清单——旧代闭包残留不再使旧清单继续应用于
    // 新代全文记录。
    readConfig: current,
    breaker: breakerCfg,
  });
  if (generation.ok !== true) {
    audit({
      phase: 'screen',
      action: 'skip',
      source: 'error',
      reason: `协调域挂载不可用（${generation.reason}）：同域重复挂载与运行中的配置所有者冲突`,
    });
    writeStartupLine(current(), 'no answerer registered (domain owner conflict)');
    return;
  }
  const scheduler = generation.facade;
  // 正式生命周期接线（design §5.1.1「正式生命周期接线」与「预告不等于重建」段）：fiber
  // effect 清理、loader/partial-dispose 与 exit 三路共同辨认交接和停止——预告只锁存标记
  // （volatile-only 保存后 fiber 原样存续，不退役不暂停），预告后的 fiber 真实卸载按三分支
  // 收尾；不能只靠 partial-dispose 一个事件（disabled 分支直接 fiber.dispose 不发事件；移除
  // 路径的事件在本代 fiber 卸载之后才发出，届时本代监听已随 fiber 卸载）。
  wireGenerationLifecycle(ctx, domain, generation, audit);

  /** 模型解析缓存失效器；事件监听可能早于它赋值，故先给空实现。 */
  let invalidate = () => {};

  // 设置快照（供模型解析的缓存键与 getState）：revision 随 volatile 热改递增。
  // 设置服务的调用不存在（describe 有 revision 自增与事件外溢副作用），直接给生效值。
  let settingsRevision = 0;
  const settingsSnapshot = () => ({ revision: settingsRevision, value: current() });

  // 会话级选择的文件载体（design §6.3）；构造不落盘，读写异常由存储内部消化。
  let sessionStore;
  try {
    sessionStore = createSessionStore({
      file: sessionStoreFile(),
      // 备份保留清点等非阻断异常（损坏备份失败经 lastWriteIssue 拒写，不走此回调）。
      onIssue: (issue) => audit({
        phase: 'screen',
        action: 'skip',
        source: 'error',
        reason: `会话选择备份维护异常（${issue.event}${issue.file !== undefined ? `：${issue.file}` : ''}）：${issue.error}`,
      }),
    });
  } catch (error) {
    sessionStore = undefined;
    audit({ phase: 'screen', action: 'skip', source: 'error', reason: `会话级存储初始化失败：${String(error)}` });
  }
  const sessionChoiceOf = createSessionChoiceReader(sessionStore, sessionModelOf);

  const resolver = createResolver({ llm: ctx.llm, settingsSnapshot, sessionModelOf: sessionChoiceOf, audit });
  invalidate = () => resolver.invalidate();
  // volatile 热改（loader/volatile-update）与模型列表变化都使缓存失效；
  // 前者同时递增 settingsRevision，让模型解析的缓存键感知到配置变化。
  ctx.on?.('loader/volatile-update', () => {
    settingsRevision += 1;
    invalidate();
  });
  ctx.on?.('llm/adapters-updated', invalidate);

  // 正式写通道校验（design §6.1「配置与写通道」）：宿主设置保存（dsh-config-editor 的
  // edit()）在 resolveConfig 与落盘之前经 internal/config 瀑布钩子按发起 fiber 回调各包——
  // Fiber 无 [Context.filter]，所有 fiber 的保存都会路过本监听器，必须以 `this === ctx.fiber`
  // 只校验本包自己的写入，其余写入直接透传 `next(config)`。校验失败抛错中止本次保存：宿主
  // 落盘前中止、文件保持旧值，错误文本随设置 RPC 回喂——读取层抛错与页面行级判重都不能
  // 替代正式写入通道的正确性（重复匹配条件等冲突在保存时即拒绝）。
  ctx.on?.('internal/config', function onInternalConfig(config, next) {
    if (this === ctx.fiber) {
      const verdict = validateConfigWrite(config);
      if (verdict.ok !== true) throw new Error(verdict.reason);
    }
    return next(config);
  });

  // 子代理覆盖（design §2.2）：委派子会话按委派链根会话预设判定，翻 approval/policy=ask。
  // 覆盖判定与监听都自行接住异常（session/created 的同步监听器抛错会回滚会话挂载）。
  const coverage = createSubagentCoverage({
    current,
    permissionPresets: () => {
      try {
        return ctx.get?.('permissionPresets');
      } catch {
        return undefined;
      }
    },
    sessionsOf: () => {
      try {
        return ctx.get?.('sessions');
      } catch {
        return undefined;
      }
    },
    audit,
  });

  // 预设判定：只在会话权限预设命中 `trigger.presets` 时接管（design §2.1）；
  // 委派子会话先走 coverage 分支（无预设名可判）。
  const mode = createMode({
    current,
    permissionPresets: () => {
      try {
        return ctx.get?.('permissionPresets');
      } catch {
        return undefined;
      }
    },
    audit,
    coverage,
  });

  const tools = createReadonlyTools({
    // 实例级不设进程目录基准（design §3.1：不回退插件进程目录）——
    // 相对目标一律要求请求绑定或会话核实的执行目录，缺省按 cwd-unavailable 回喂。
    rootDir: undefined,
    timeoutMs: current()?.reviewer?.toolTimeoutMs,
    redactPatterns: current()?.context?.redactPatterns,
    audit,
  });
  // 审查记录存储（design §8.3）：经协调域按存储根取得跨代唯一租约——惰性创建、同域单实例
  // 长存、签名变化原地重配（仅当前配置所有者可发布重配）。JSONL 是事实源、窗口惰性重放；
  // 写入与读回始终同一实例，采集热改期间两组状态互不可见的现象无从产生。
  const traceStoreOf = createTraceStoreProvider(domain, generation, current, audit);
  // RPC 侧的稳定门面（`lib/bridge.js` 按 `deps.traceStore` 读取）：委托到单实例存储，
  // 读路径与写路径同源。
  const traceStore = {
    list: (sessionId) => traceStoreOf().list(sessionId),
    // 详情按审批实例 id 取两类记录的合并详情（design §8.3/§8.5）。
    approval: (sessionId, approvalId) => traceStoreOf().approval(sessionId, approvalId),
    // 某会话的记录读取是否处于降级（读失败或末行撕裂）——页面据此提示「记录读取失败或不完整，列表可能缺少条目」。
    degraded: (sessionId) => traceStoreOf().degraded(sessionId),
    // 某会话是否存在未持久化的记录行（design §8.3 写失败未持久化状态）——页面据此提示
    // 「部分记录未持久化，插件重启后会丢失」；缺这行委托时该提示在生产调用路径永不出现。
    writeFailed: (sessionId) => traceStoreOf().writeFailed(sessionId),
  };
  const reviewer = createReviewer({
    llm: ctx.llm,
    blocks: { BlockAssembler },
    messages: { createUserMessage, createAssistantMessage, createToolResultMessage },
    tools,
    prompt,
    audit,
    // 落审查记录回调（design §8.2）：审批上下文（sessionId/callId/toolName/approvalId/origin/escalation/preset）
    // 由 gate 经 opts.trace 补进 entry，随判定汇合点一起落盘。
    onReview: (entry) => {
      traceStoreOf().record(entry);
    },
  });
  // 调度器门面（design §12.4/§5.1.1）：来自协调域——三窗计数、队列与冷却由共享核心跨配置
  // 代次共用，本代只替换配置发布者（读取器经 mount/commit 登记，旧代读取器在新代交接后
  // 自然失效）；并发分节经读取器现读（保存即生效），读取器抛错时核心按分节默认值继续。
  // 配置更新的重判定（design §12.4）：并发三窗容量（全局/会话/模型映射）实际变化时触发
  // 调度器队列重判定——放宽后无需其他任务释放或取消事件，等待中且新值下有空位的请求即可
  // 启动。归一指纹：全局/会话上限取数，模型映射按 6.1 校验后的行文本归一排序串接（行序
  // 无关）；等值改写与其余字段更新不触发。初值取监听注册时（装配期）的归一值——首个事件
  // 起即有可比基线，装配后的首次放宽不被吞掉。读取抛错返回 `undefined`：保持留存值、
  // 不触发（下次成功读取再比较；装配期即不可读时基线为 `undefined`，首读成功即比较）。
  const concurrencyFingerprint = () => {
    try {
      const concurrency = current()?.concurrency;
      const models = Array.isArray(concurrency?.models)
        ? concurrency.models.map((row) => `${String(row?.model ?? '').trim()}=${Number(row?.max) || 0}`).sort().join(';')
        : '';
      return `${Number(concurrency?.max) || 0}|${Number(concurrency?.perSession) || 0}|${models}`;
    } catch {
      return undefined;
    }
  };
  let lastConcurrency = concurrencyFingerprint();
  ctx.on?.('loader/volatile-update', () => {
    const fingerprint = concurrencyFingerprint();
    if (fingerprint === undefined) return; // 读取抛错：保持留存值、不触发。
    if (fingerprint !== lastConcurrency) {
      lastConcurrency = fingerprint;
      // volatile 容量变化（design §5.1.1 第 1 行）：当前代发布校验后的现值、单一 drain 重判定，
      // 全部旧／新请求共用计数及队列；代次 token 不匹配的发布（旧代迟到的监听）被协调域忽略。
      generation.publish();
    }
  });

  // 审批卡片的自动审批状态表与人工应答通道（design §7.4／§12.5）：实体由协调域持有、
  // 与调度核心同生命周期，本代只取得引用（与 scheduler = generation.facade 同形态的门面
  // 化）——普通重建后新代 answerPending 仍可寻址旧代登记的等待请求（design §5.1.1
  // 「人工应答可寻址旧请求」），人工卡不随代次丢失；真实停止经请求租约清理撤卡并释放
  // 登记，进程退出随域清空。
  const pending = generation.pending;
  const humanChannel = generation.humanChannel;

  let bridge;
  try {
    // resolver 传入状态服务：getState 与审批共用同一模型选择逻辑与缓存（design §6.2／§7.2.0）。
    // scheduler 传入调度器门面（design §12.3）：冷却徽标读 breakerState、解除走 clearBreaker——
    // 都委托到上方创建的同一门面。冷却状态挂在协调域的共享调度核心上：跨配置代次存续，
    // 插件实例（配置代次）重建不清零；只有协调域真实停止（停用／卸载／宿主退出）才随域
    // 收尾（design §5.1.1／§12.3）。
    // coverage 传入子代理覆盖装配（design §2.2）：getState 对委派子会话经其纯判定入口
    // decisionOf 与请求接管共用同一覆盖依据（根预设命中判定），两个方向的显隐一致。
    bridge = new ApproveForMeService(ctx, {
      settingsSnapshot,
      audit,
      sessionStore,
      pending,
      humanChannel,
      traceStore,
      resolver,
      coverage,
      scheduler: { breakerState: () => scheduler.breakerState(), clearBreaker: () => scheduler.clearBreaker() },
      // 协调域状态读取（design §5.1.1 状态读回一致性）：getState 如实上报域的发放状态——
      // 真实暂停（重建等待／交接未确认／存储根切换／插件停止）时不冒称普通发放；域跨代
      // 存续，本读取器不随本代退役失效。
      domainStatus: () => domain.status(),
    });
  } catch (error) {
    // RPC 通道不可用时下拉不渲染；经 RPC 的功能一并不可用——审批卡片读不到状态（不显示、
    // 不能作答）、记录视图拉不到数据；应答者审批路径不经 RPC，自动结算仍继续，等待中的
    // 请求按既有超时结算（design §7.1／§7.3 降级）。
    audit({ phase: 'screen', action: 'skip', source: 'error', reason: `状态服务注册失败：${String(error)}` });
  }

  const rt = createRuntime(ctx, current, {
    audit,
    resolver,
    reviewer,
    scheduler,
    tools,
    mode,
    pending,
    coverage,
    humanChannel,
    // 协调域与本代句柄（design §5.1.1 请求登记）：rt.review 据此向协调器登记请求租约——
    // 占位 token、停止中止桥与清理函数都挂在租约上，登记以代次 token 记账。
    domain,
    generation,
    // 配置快照（design §4.1 单请求单配置快照）：gate 同步筛选在请求进入时读取一次，
    // 筛选与模型解析共用同一份（含 revision，作解析缓存键）；热改自下一请求生效。
    settingsSnapshot,
    // 记录存储提供器（design §8.2 在飞请求配置快照）：rt.review 在请求入口取实例快照。
    traceStoreOf,
    // 结算记录落盘（design §8.4）：与审查记录同一个存储实例（同一 approvalId 命名空间）。
    onSettle: (entry) => {
      traceStoreOf().record(entry);
    },
  });

  const answerer = async (request, next) => {
    try {
      return await onApprovalRequest(request, next, rt);
    } catch (error) {
      // 跳过透传（gate 的 ApprovalPassthroughError 封套）：skip/预设未命中分支下传后 next()
      // 抛出的原始值由宿主处理；本处拆封还原原值，跳过插件的故障拒绝与通知（原值可为冻结 Error、
      // 字符串、null 等任意拒绝理由）原样上抛交宿主瀑布归一（requirements §4.1 不接管不注入不记录）。
      if (error instanceof ApprovalPassthroughError) throw error.cause;
      // gate.js 头注不变量 I2（「接管路径 try 起点之后不抛；跳过透传路径例外——封套上抛
      // 由本出口拆封还原；接管路径 try 之前的逃逸由本 catch 最终保障」）的承接实现：
      // 接管路径的任何逃逸异常一律 fail-closed 为拒绝，并按 `ui.inject` 留痕。
      // 逃逸出口（design §4.1／§4.4）：生效配置读取一律防抛，读取抛错按未取得配置处理、回退 requirements §5.3 默认值——
      // 语言 `en`、脱敏用随包默认清单（静态，不读生效配置）、注入上限 2048、注入开关 `all`；
      // 通知按通道故障模板呈现（与内部异常通知同构，不另维护逃逸专用正文）。
      let escapeCfg;
      try {
        escapeCfg = current();
      } catch {
        escapeCfg = undefined;
      }
      const escapeLang = agentLangOf(escapeCfg);
      const escapeReason = agentT(escapeLang, 'gate.escape.reason').replaceAll('{error}', String(error));
      const patterns = escapeCfg?.context?.redactPatterns ?? DEFAULT_REDACT_PATTERNS;
      // 逃逸出口同样走隔离通道（§3.5.1）：redactField 永不拒绝、失败换占位，不回原文；
      // 预算取收尾档逐条时限（与结算通知同档，不拖长逃逸路径）。
      const clipped = clipInject(
        await redactField(errorText(escapeReason, escapeLang), patterns, {
          budgetMs: ISOLATION_LIMITS.FINALIZE_ITEM_MS,
          correlation: 'escape',
        }),
        escapeCfg?.ui?.injectMaxBytes ?? 2048,
      );
      const inject = (escapeCfg?.ui?.inject ?? 'all') !== 'off';
      // 逃逸注入不外抛（三处注入调用点同口径：gate 的 deliver 与其 catch 分支、本逃逸出口）：
      // 逃逸常由请求对象自身的 getter 触发，同一会话的宿主 inject 再抛时，第二异常不得逃出
      // 本 catch——否则无结算、无审计、不返回 rejected。留痕走下方 error 行 degraded。
      let escapeInjectFailed = false;
      if (inject) {
        try {
          rt.inject(request?.agent, clipped.text);
        } catch {
          escapeInjectFailed = true;
        }
      }
      // design §8.4 应答者逃逸也要有结算记录：gate 的 try 之前的语句抛错时没有经过任何结算分支，
      // 这里补一条只有结算的记录（新 approvalId——该审批从未执行审查，与队列失败同形）。
      // 背景读取防抛（design §4.1）：触发逃逸的可能是请求对象自身的 getter（如 session.id）——
      // 会话 id 取不到时按缺省会话 '-'（与 rt.review 对非字符串会话 id 的约定一致；空串与
      // 空白串在这里也归 '-'，比 rt.review 更严——避免落进会被存储丢弃的空键）；
      // callId/toolName 同款逐字段防抛，无头判定取不到按主会话处理；
      // 逃逸出口不得因背景读取失败丢失结算记录。
      // 存储按 reviewId 去重，即便极端情形重复落也只保留第一条。留痕尽力而为，绝不影响 fail-closed。
      let escapeSessionId = '-';
      try {
        const session = request?.agent?.session;
        if (typeof session?.id === 'string' && session.id.trim().length > 0) escapeSessionId = session.id;
      } catch {
      }
      let escapeCallId;
      try {
        escapeCallId = request?.callId;
      } catch {
        escapeCallId = undefined;
      }
      let escapeToolName;
      try {
        escapeToolName = request?.toolName;
      } catch {
        escapeToolName = undefined;
      }
      let escapeOrigin = 'main';
      try {
        escapeOrigin = rt.isHeadless?.(request) === true ? 'subagent' : 'main';
      } catch {
      }
      try {
        rt.onSettle({
          kind: 'settle',
          approvalId: rt.nextId(),
          sessionId: escapeSessionId,
          origin: escapeOrigin,
          callId: escapeCallId,
          toolName: escapeToolName,
          startedAt: Date.now(),
          endedAt: Date.now(),
          outcome: 'rejected',
          source: 'error',
          reason: `应答者逃逸异常：${String(error)}`,
        });
      } catch {
        // 结算留痕失败只降级，不吞掉拒绝语义。
      }
      audit({
        phase: 'error',
        decision: 'rejected',
        source: 'error',
        inject: inject ? 'yes' : 'no',
        injectBytes: clipped.bytes,
        ...(escapeInjectFailed ? { degraded: 'inject-fail' } : {}),
        reason: `应答者逃逸异常：${String(error)}`,
      });
      return 'rejected';
    }
  };

  // 新代装配收尾（design §5.1.1 生命周期表第 3／4 行）：先原子替换唯一配置所有者并发布完整
  // 现值，交接成功才注册应答器与生效动作；交接未确认（域停止中或被更新代次取代）保持发放
  // 暂停、状态明确不可用——不注册应答器、不写启动行伪称接管成功，审批按宿主原路径继续。
  const commit = generation.commit();
  if (commit.ok !== true) {
    audit({
      phase: 'screen',
      action: 'skip',
      source: 'error',
      reason: `协调域交接未确认（${commit.reason}）：本代不注册应答器，状态明确不可用`,
    });
    writeStartupLine(current(), 'no answerer registered (handover unconfirmed)');
    return;
  }

  ctx.on('approval/request', answerer, true);

  // 子代理覆盖接线（design §2.2）：与应答器同一注册条件——只有 `enabled=false`（非 volatile）
  // 在装载期不注册；`mode` 是 volatile，off 冷启动同样注册，跳过在请求期由 mode()/screen 现判，
  // 只在装载期判断会让「热切 off 再切回」的实例拿不回应答器。追加动作在事件时点判 mode：
  // off 期间不翻子会话策略（见 lib/subagents.js）。监听器内部自行接住异常，这里再包一层——
  // session/created 的同步监听器抛错会回滚会话挂载，双保险是强制要求；装载补扫覆盖插件晚于
  // 会话创建装载的场景（升级/HMR）。
  try {
    ctx.on?.('session/created', (session) => {
      try {
        coverage.onSessionCreated(session);
      } catch (error) {
        audit({ phase: 'screen', action: 'skip', source: 'error', reason: `子代理覆盖监听回退捕获：${String(error)}` });
      }
    });
    // 跟随传播（需求增补 H4，design §12.2）：登记根会话上的 permission/preset、sandbox/mode、
    // approval/policy 事件触发根预设重派生与跟随项改写。监听体内部自接异常，这里再包一层——
    // 与 session/created 同一双保险纪律，不影响宿主的事件分发与其他监听器。
    ctx.on?.('session/event', (session, event) => {
      try {
        coverage.onSessionEvent(session, event);
      } catch (error) {
        audit({ phase: 'screen', action: 'skip', source: 'error', reason: `跟随传播监听回退捕获：${String(error)}` });
      }
    });
    coverage.sweep();
  } catch (error) {
    audit({ phase: 'screen', action: 'skip', source: 'error', reason: `子代理覆盖接线失败：${String(error)}` });
  }
  writeStartupLine(current(), 'answerer registered');
}

/**
 * 宿主根对象（协调域索引键，design §5.1.1）：真宿主取 `ctx.root`；替身上下文缺省时退回
 * 上下文对象本身（每个替身即一个独立宿主根，测试互不串域）。
 * @param {object} ctx - cordis 上下文。
 * @returns {object} 根对象。
 */
function hostRootOf(ctx) {
  return ctx?.root ?? ctx;
}

/**
 * 实际审批服务对象（协调域索引键，design §5.1.1 键条款：身份按宿主服务的底层实例判定）：
 * 经 `ctx.get` 读取；非对象或读取失败按缺席处理（注册表以专用哨兵键落位，不与其他域混同）。
 *
 * 宿主为带 tracker 的服务实例按调用上下文返回 traceable 代理（cordis `getTraceable` 见
 * tracker 即 `createTraceable`，每次取回新建 Proxy），直接以取回对象作域键会把每次重建都
 * 误判成服务更换（旧域被真实停止、冷却与排队语义随新域丢失）。代理的 get 陷阱对
 * `cordis.original`（`Symbol.for` 注册符号，跨模块取同一符号）返回被包装的底层实例，据此
 * 还原；无该通道（裸对象、测试替身）时以原对象为键。真实的服务更换在还原后仍是不同底层
 * 实例，「换服务先关旧域」语义不变。
 * @param {object} ctx - cordis 上下文。
 * @returns {object | undefined} 审批服务对象（traceable 代理已还原为底层实例）。
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original');

function approvalServiceOf(ctx) {
  let service;
  try {
    service = ctx?.get?.('approval');
  } catch {
    service = undefined;
  }
  if (typeof service !== 'object' || service === null) return undefined;
  try {
    const underlying = service[CORDIS_ORIGINAL];
    if (typeof underlying === 'object' && underlying !== null) return underlying;
  } catch {
    // 代理通道读取失败（异常对象面）：按取回对象本身作键。
  }
  return service;
}

/**
 * 预告卸载的默认宽限（毫秒，design §5.1.1「预告不等于重建」段）：预告在场的 fiber 卸载后
 * 等待后继代 commit 的有界宽限；宽限内无后继则升级真实停止收尾，不把「等待重建」无限延续。
 */
const REBUILD_GRACE_DEFAULT_MS = 8000;

/**
 * 正式生命周期接线（design §5.1.1「正式生命周期接线」与「预告不等于重建」段）。三路信号
 * 共同辨认交接与停止：
 * 1. `loader/partial-dispose(entry, legacy, active)`——宿主配置保存链 `entry.update(…,
 *    force=true)` 对每个条目无条件发出（active=true），volatile-only 变更后 fiber 原样存续：
 *    预告**只锁存标记**，不退役本代、不关新请求入口、不暂停发放；移除路径的 active=false
 *    在本代 fiber 卸载**之后**才发出，届时本监听已随 fiber 卸载——不能只靠这一个事件辨认
 *    全部路径（disabled 分支直接 `fiber.dispose`，连该事件也没有）。监听同时写一次性预告
 *    到达诊断（`writeDiagLine`，判别「预告未锁存」备选机制的真机观测）。
 * 2. fiber effect 清理（rc.5 fiber API：effect 的清理器在 fiber 卸载时运行）——本代 fiber
 *    卸载的唯一可靠信号，按三分支收尾：(a) 预告在场→退役本代门面并武装有界宽限仲裁——
 *    宽限期内协调域出现后继代 commit（`successorCommitted`）则维持退役等待交接，无后继
 *    （volatile-only 预告滞留后插件被真实停用、或新代装配失败）则升级真实停止收尾；
 *    (b) 无预告且本代现役（真实停用、disabled、依赖丢失）→真实停止；(c) 无预告且本代
 *    从未成为配置所有者（装配中途失败／交接未确认）→只退役门面，保持暂停等待后续代次，
 *    不按真实停止拒绝等待项。注册表与请求租约不归单代 fiber 清空——本接线退役的只是代次
 *    门面，域级清空只发生在真实停止入口。
 * 3. `exit`（loader Events）——宿主退出，进程退出清理使用同一停止入口。
 * @param {object} ctx - cordis 上下文。
 * @param {object} domain - 协调域。
 * @param {object} generation - 本代句柄（`domain.mount` 返回值）。
 * @param {(fields: object) => void} audit - 审计入口。
 * @param {{rebuildGraceMs?: number}} [options] - 注入点：`rebuildGraceMs` 覆盖宽限默认值
 *   （测试传小值；非有限数或负数回退默认）。
 * @returns {void}
 */
export function wireGenerationLifecycle(ctx, domain, generation, audit, options = {}) {
  const rebuildGraceMs =
    Number.isFinite(options.rebuildGraceMs) && options.rebuildGraceMs >= 0
      ? options.rebuildGraceMs
      : REBUILD_GRACE_DEFAULT_MS;
  let rebuildAnnounced = false;
  /** 预告诊断两形态的一次性标记（writeDiagLine 各至多一记）。 */
  let announceDiagLatched = false;
  let announceDiagUnmatched = false;
  /** 真实停止收尾：先域级收尾（撤卡/中止在飞/trace flush/删注册表），再清审计尾窗（§3.5.1
   * 收尾出口有界；audit.flush 失败不阻断——停止结果以域收尾为准）。stop 幂等。 */
  const stopDomain = (reason) => {
    void domain.stop(reason).finally(() => {
      audit.flush?.().catch(() => {});
    });
  };
  /**
   * 分支(a)的有界宽限仲裁：宽限到点检查协调域——已有晚于本代挂载的已 commit 所有者则
   * 维持退役等待交接（重建确实发生）；无后继则升级真实停止（预告是 volatile-only 保存的
   * 滞留标记、此后插件被真实停用的形态）。计时器不阻止进程退出（unref）。
   */
  const armRebuildArbitration = () => {
    let timer;
    try {
      timer = setTimeout(() => {
        if (domain.successorCommitted(generation.token) === true) return;
        audit({
          phase: 'screen',
          action: 'skip',
          source: 'error',
          reason: `预告卸载宽限（${rebuildGraceMs}ms）内无后继代 commit：升级真实停止（fiber-unload）`,
        });
        stopDomain('fiber-unload');
      }, rebuildGraceMs);
    } catch (error) {
      // 计时器不可用（异常环境）：不能无限等待——按宽限为零立即仲裁。
      audit({ phase: 'screen', action: 'skip', source: 'error', reason: `宽限计时器装配失败：${String(error)}` });
      if (domain.successorCommitted(generation.token) !== true) stopDomain('fiber-unload');
      return;
    }
    timer?.unref?.();
  };
  // 普通更新预告：事件经共享钩表可达本监听（包括其他插件条目的事件），按 entry.fiber 过滤本代。
  ctx.on?.('loader/partial-dispose', (entry, legacy, active) => {
    if (active !== true) return;
    const own = entry?.fiber === undefined ? ctx.fiber === undefined : entry.fiber === ctx.fiber;
    // 预告到达诊断（一次性；writeDiagLine 头注）：已锁存＝本代条目的事件到达并锁存标记；
    // 到达未匹配＝事件可达但非本代条目（含其他插件的保存），不单独构成锁存失败。
    if (own) {
      if (announceDiagLatched !== true) {
        announceDiagLatched = true;
        writeDiagLine('announce-observer kind=announce-locked active=true fiberMatch=true');
      }
    } else if (announceDiagUnmatched !== true) {
      announceDiagUnmatched = true;
      writeDiagLine(
        `announce-observer kind=arrival-unmatched active=true fiberMatch=false entryFiberPresent=${entry?.fiber !== undefined}`,
      );
    }
    if (!own) return;
    // 预告只锁存「重建可能」标记（design §5.1.1 第 2 行）：宿主对 volatile-only 保存也照发
    // 本事件且随后 fiber 原样存续——预告时退役会把门面永久关闭（保存采集档后自动审查持续不可用的实测缺陷形态）。预告后的 fiber
    // 真实卸载才退役本代（下方清理器按三分支收尾）。
    rebuildAnnounced = true;
  });
  // fiber effect 清理：本代卸载的收尾（注册早于本代全部 ctx.on，清理最后执行）。
  try {
    ctx.fiber?.effect?.(() => () => {
      if (rebuildAnnounced) {
        // 分支(a)：退役门面＋武装延迟仲裁（在飞占位、排队计时与冷却保留，交由宽限裁决收尾）。
        generation.retire();
        armRebuildArbitration();
        return;
      }
      if (generation.isCurrent() !== true) {
        // 分支(c)：本代从未成为配置所有者（装配中途失败或交接未确认）：不按真实停止收尾——
        // 保持发放暂停，在飞由原守卫完成、排队项由原截止／取消结算，不按插件停止故障拒绝；
        // 退役门面后域状态读回明确不可用，等待后续代次接管恢复。不武装仲裁：等待项由原
        // 截止结算，宽限到点也不升级。
        generation.retire();
        return;
      }
      // 分支(b)：真实停止（本代是现役所有者的无预告卸载：停用／卸载／依赖丢失）。
      stopDomain('fiber-unload');
    });
  } catch (error) {
    audit({ phase: 'screen', action: 'skip', source: 'error', reason: `生命周期接线失败：${String(error)}` });
  }
  // 宿主退出：真实停止（中止在飞、撤卡、安全 flush，清理完成才删注册表）。
  ctx.on?.('exit', () => {
    stopDomain('host-exit');
  });
}

/**
 * 预告到达诊断（正式维护件：有界一次性，只写 stderr 不进审计面）：跨代重建的预告锁存
 * 判别诊断，排障时据两个稳定形态判断「预告未锁存」类故障的到达面——到达且本代 fiber
 * 匹配＝预告正常锁存（此时若重建偏差仍在，则代理键脱靶机制单独成立）；
 * 到达未匹配＝事件可达但 entry.fiber 非本代（其他插件条目的保存同样经共享钩表到达本监听，
 * 该形态不单独构成锁存失败，判读须结合重建时点）。每代各形态至多一记
 * （announceDiagLatched／announceDiagUnmatched 锁存），不随事件量放大、不记录批次流水；
 * 稳定码 announce-locked／arrival-unmatched 由 test/crossgen-identity.test.mjs 常驻断言。
 * @param {string} text - 诊断正文（key=value 形态）。
 * @returns {void}
 */
function writeDiagLine(text) {
  try {
    process.stderr.write(`[approve-for-me] diag ${text}\n`);
  } catch {
    // 日志写不进去不改变插件行为。
  }
}

/**
 * 启动时写一行生效配置到 stderr；不打印任何凭据。
 * `reviewer.model` 可能是字符串（旧写法）或 `{ model, effort }` 对象（design §6.2），必须
 * 归一化后渲染：直接插值会写成 `model=[object Object]`（design §8.1）。
 * @param {object} cfg - 生效配置。
 * @param {string} note - 说明。
 * @returns {void}
 */
function writeStartupLine(cfg, note) {
  const defaultChoice = normalizeModelChoice(cfg?.reviewer?.model);
  const line =
    `[approve-for-me] v=${AUDIT_VERSION} phase=screen action=skip source=- decision=- inject=no ` +
    `mode=${cfg?.mode ?? 'rules'} enabled=${cfg?.enabled === false ? 'false' : 'true'} ` +
    `fallback=${cfg?.fallback ?? 'reject'} tools=${(cfg?.tools ?? []).length} ` +
    `presets=${(cfg?.trigger?.presets ?? []).join('|') || '-'} ` +
    `subagents=${cfg?.trigger?.subagents ?? 'review'} ` +
    `inject=${cfg?.ui?.inject ?? 'all'} ` +
    `allowEscalationTo=${cfg?.allowEscalationTo ?? 'danger-full-access'} ` +
    `reviewTimeout=${cfg?.reviewer?.timeoutMs ?? REVIEWER_TIMEOUT_DEFAULT_MS} ` +
    `model=${defaultChoice?.model ?? '-'} effort=${defaultChoice?.effort || 'none'} ` +
    `maxTokens=${Number.isFinite(cfg?.reviewer?.maxTokens) && cfg.reviewer.maxTokens > 0 ? cfg.reviewer.maxTokens : 'unset'} ` +
    `reason="${note}"`;
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // 日志写不进去不改变插件行为。
  }
}

/**
 * 会话级选择的文件载体路径（design §6.3）：`$DSH_HOME/approve-for-me/session-models.json`。
 * home 取法与 reviewsDir/拒止围栏同源（lib/readonly-tools.js 的 `dshHome`）。
 * @returns {string} 绝对路径。
 */
function sessionStoreFile() {
  return join(dshHome(), 'approve-for-me', 'session-models.json');
}

export default { name, inject, Config, apply };
