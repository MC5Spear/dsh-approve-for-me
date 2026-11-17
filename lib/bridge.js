/**
 * dsh-approve-for-me — host 侧状态服务（供 composer 下拉、设置页、审批卡片与记录视图）。
 *
 * 十一项 RPC（design §7.1／§12.3／§12.5）：读会话级当前值、写/清会话级选择、模型目录与推理强度、审批卡片状态、
 * 人工应答兑现、宿主预设目录、审查记录列表与详情、冷却状态读取与手动解除。
 * 会话级选择存在文件载体（`lib/session-store.js`，design §6.3）：读取顺序＝文件载体 → 旧事件折叠，
 * 写入只写文件载体，不写会话日志事件。客户端不依赖会话投影：下拉状态由 `getState` 现算，
 * 写入成功后客户端本地刷新即可。
 * @module dsh-approve-for-me/bridge
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { collectModelIssues, normalizeModelChoice, parentModelOf, parseModelRef, selectReviewerModel } from './model-resolver.js';
import { resolveActivation } from './mode.js';
import { sessionModelOf } from './session-model.js';

/**
 * 装饰器标记所在的原型属性名。
 * 清单（`./typert`）是主路径；清单因宿主解析问题加载失败时，网关的 SRC 回退靠这个标记认领端点。
 * 纯 JS 没有装饰器语法，故按协议格式手写标记。
 */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * 把服务方法名与调用方式写成网关认领用的标记。
 * @param {readonly string[]} methods - 远程方法名。
 * @returns {object} 标记对象。
 */
function descriptors(methods) {
  return Object.freeze({
    version: 1,
    methods: Object.freeze(
      methods.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) })),
    ),
  });
}

/**
 * 组装会话级选择读取器：文件载体优先，旧事件折叠承接（design §6.3）。
 * 条目 `model: null` 按「清除」返回：清除会话选择，按父模型映射→全局默认继续解析。
 * @param {{read: (id: string) => {model: string | null, effort: string} | undefined} | undefined} store - 文件载体。
 * @param {((session: object | undefined) => object | undefined) | undefined} [legacy] - 旧事件折叠；默认 `lib/session-model.js`。
 * @returns {(session: object | undefined) => object | undefined} 读取器。
 */
export function createSessionChoiceReader(store, legacy = sessionModelOf) {
  return (session) => {
    const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : undefined;
    if (id !== undefined && store !== undefined && store !== null) {
      let entry;
      try {
        entry = store.read(id);
      } catch {
        entry = undefined;
      }
      if (entry !== undefined) {
        return entry.model === null
          ? { kind: 'clear' }
          : { kind: 'set', model: entry.model, effort: entry.effort };
      }
    }
    return legacy(session);
  };
}

/**
 * `traceRecords` 合并列表行的字段（design §8.2：行的组成由 `decision` 与 `outcome` 的在场表达——
 * 有 `decision` 即有审查记录，有 `outcome` 即有结算记录）。`reviewId` 是存储内部字段，不进产品投影。
 */
const TRACE_LIST_FIELDS = Object.freeze([
  'approvalId',
  'callId',
  'toolName',
  'origin',
  'escalation',
  'startedAt',
  'endedAt',
  'queueMs',
  'reviewMs',
  'humanWaitMs',
  'decision',
  'outcome',
  'source',
  'model',
  'effort',
  'risk',
  'auth',
  'reason',
  'subject',
  'truncated',
]);

/** 详情在列表之外允许透出的字段（design §8.2）：环节与解析、取证摘要、标识与全文段。 */
const TRACE_DETAIL_EXTRA = Object.freeze([
  'stage',
  'layer',
  'attempts',
  'tools',
  'capture',
  'fieldsDefaulted',
  'degraded',
  'preset',
  'evidence',
  'trusted',
  // 待处理输入分节摘要（design §3.2.2 queue 行）：竞速窗口撤销的复盘面（与 trusted 同管线）。
  'pending',
  'backfill',
  // 默认摘要的可复盘投影（design §8.2）：来源轮次概要、授权模式、依据结论（refs 落逐条
  // 身份绑定——旧记录的 refs 计数形态照原样透出，由视图按旧形态说明）、取证查询观测、
  // 查询覆盖、材料范围与结算检查——落盘为结构化标识与枚举（trace-store SUMMARY_FIELDS
  // 同名），投影保持对象形态透出，不压成字符串；不占单条文本预算。
  'evidenceSources',
  'authorizationMode',
  'authorizationBasis',
  'evidenceQueries',
  'evidenceQueriesOmitted',
  'coverage',
  'materialScope',
  'settlementChecks',
  'budgetUsage',
  'revalidated',
  'revalidateBaseline',
  'revalidateFailed',
  'probes',
  'configTag',
  'policyTag',
  'tokens',
  'prompt',
  'input',
  'reasoning',
  'output',
]);

/**
 * 投影一条记录的标量字段：缺失标量给安全默认（`null`、`truncated` false），未知字段不透出——
 * 网关按声明 schema 逐字段校验，多给的键没有消费方。
 * @param {object} source - 取值来源记录。
 * @param {readonly string[]} fields - 字段清单。
 * @returns {object} 投影行。
 */
function projectFields(source, fields) {
  const row = {};
  for (const field of fields) {
    const value = source?.[field];
    row[field] =
      field === 'truncated'
        ? value === true
        : typeof value === 'number' && Number.isFinite(value)
          ? value
          : typeof value === 'string'
            ? value
            : null;
  }
  return row;
}

/**
 * 详情补充字段的取值口径：字符串、有限数值与布尔原样透出；对象／数组（§8.2 可复盘最小集的
 * 结构化计数与枚举摘要）经 JSON 往返克隆——落盘行本就是 JSON 载体，往返保证投影行上没有
 * 对存储对象的活引用，也不可序列化形态（不该出现的脏值）不透出，客户端按缺段说明处理。
 * @param {unknown} value - 存储行字段值。
 * @returns {unknown} 投影值；不透出时 undefined。
 */
function extraValueOf(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (value === null || typeof value !== 'object') return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/**
 * 把同一审批的审查记录与结算记录合并成一条列表行（design §8.2/§8.5）：
 * `startedAt` 取两类记录中最早的在场起点（§8.5 装配差值口径：结算记录起点＝请求进入
 * 锚点，装配——读取配置、解析模型、回查与证据采集——全部计入审批跨度；审查记录起点＝
 * 出队后任务首步，晚于请求进入，取最早即保持请求进入锚点）；`endedAt` 取结算记录终点、
 * 结算缺失时取审查记录终点（审批跨度口径）。审查侧字段（decision/model/effort/risk/auth/
 * reason/queueMs/reviewMs）取自审查记录，结算侧字段（outcome/source/humanWaitMs）取自结算
 * 记录；subject 与 truncated 先审查后结算／任一置真。旧格式行独立成行、不合并不改写。
 * @param {{review?: object, settle?: object, legacy?: object}} pair - 两类记录（或旧格式行）。
 * @returns {object} 合并列表行。
 */
function traceRowOf(pair) {
  const { review, settle, legacy } = pair;
  if (legacy !== undefined) {
    return projectFields(legacy, TRACE_LIST_FIELDS);
  }
  const row = projectFields(review ?? settle, TRACE_LIST_FIELDS);
  const overlay = (source, fields) => {
    for (const field of fields) {
      const value = source[field];
      if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) row[field] = value;
    }
  };
  // 结算侧字段（outcome/source/humanWaitMs）与审查侧字段（判定与模型观测）各归各的来源；
  // 单边存在时以在场一方为准，缺的保持 null（在场表达，design §8.2）。
  if (settle !== undefined) overlay(settle, ['outcome', 'source', 'humanWaitMs']);
  if (review !== undefined) overlay(review, ['decision', 'model', 'effort', 'risk', 'auth', 'reason', 'queueMs', 'reviewMs']);
  if (review !== undefined && settle !== undefined) {
    // 起点取最早在场值（§8.5：保持结算记录的请求进入锚点——装配段计入审批跨度的前提）；
    // 两边都没有有限值时置 null（在场表达，design §8.2）。
    const anchors = [review.startedAt, settle.startedAt].filter((value) => Number.isFinite(value));
    row.startedAt = anchors.length > 0 ? Math.min(...anchors) : null;
    row.endedAt = Number.isFinite(settle.endedAt) ? settle.endedAt : review.endedAt ?? null;
    if (typeof settle.subject === 'string' && settle.subject.length > 0 && row.subject === null) {
      row.subject = settle.subject;
    }
    row.truncated = review.truncated === true || settle.truncated === true;
  }
  return row;
}

/**
 * 投影一条审批的合并详情（design §8.2）：列表字段之外补充环节、解析层级、取证摘要与标识；
 * 全文段是否在场由写入时的 `capture` 决定（存储层已按档裁剪，这里不补造）。
 * 详情补充字段一律审查记录优先、缺失回落结算记录；补充字段里 `stage` 只在结算记录、
 * `preset` 由 gate 经 `opts.trace` 注入审查记录。列表字段里 `outcome`／`source`／
 * `humanWaitMs` 为结算侧来源，由 `traceRowOf` 的结算侧 overlay 补齐（design §8.2）。
 * @param {{review?: object, settle?: object, legacy?: object}} pair - 两类记录（或旧格式行）。
 * @returns {object} 详情行。
 */
function traceDetailOf(pair) {
  const { review, settle, legacy } = pair;
  if (legacy !== undefined) {
    // 旧格式行（design §8.3）：详情补充字段按「在场才写键」投影——详情 schema 对这些字段声明
    // optional（不接受 null），旧格式行基本不带它们，全量投影会把 null 塞进 optional 字段。
    const row = projectFields(legacy, TRACE_LIST_FIELDS);
    for (const field of TRACE_DETAIL_EXTRA) {
      const present = extraValueOf(legacy[field]);
      if (present !== undefined) {
        row[field] = present;
      }
    }
    row.persisted = legacy.persisted !== false;
    return row;
  }
  const row = traceRowOf(pair);
  for (const field of TRACE_DETAIL_EXTRA) {
    const fromReview = extraValueOf(review?.[field]);
    if (fromReview !== undefined) {
      row[field] = fromReview;
      continue;
    }
    const fromSettle = extraValueOf(settle?.[field]);
    if (fromSettle !== undefined) {
      row[field] = fromSettle;
    }
  }
  // 行级未持久化标注（design §8.3/§8.5）：审查/结算两类行独立落盘，任一行带未持久化标记即
  // `false`——布尔手工投影（projectFields 只投标量，布尔会被投成 null）；旧格式行恒为已落盘。
  row.persisted = !(review?.persisted === false || settle?.persisted === false);
  return row;
}

/**
 * 会话级审查模型 RPC 服务（`approveForMe/*` 端点）。
 */
export class ApproveForMeService extends TypertRemoteService {
  /**
   * @param {object} ctx - 所属 cordis 上下文（需 `sessions` 与 `llm`）。
   * @param {object} deps - 注入点。
   * @param {() => {value?: object}} deps.settingsSnapshot - 读取生效配置的分层快照。
   * @param {object} [deps.sessionStore] - 会话级选择的文件载体（`createSessionStore`，design §6.3）。
   * @param {object} [deps.pending] - 审批卡片状态表（`createPendingState`）；缺省时 `pendingState` 返回空。
   * @param {object} [deps.humanChannel] - 人工应答通道（`createHumanChannel`，design §12.5）；缺省时 `answerPending` 恒 `no-pending`。
   * @param {object} [deps.traceStore] - 审查记录存储（`createTraceStore`，design §8.3）；缺省时两个 trace 端点返回空结果。
   * @param {object} [deps.resolver] - 模型解析器（`createResolver`）；`getState` 经它的 `selectFor`
   *   与审批共用同一选择逻辑与缓存，缺省时退化为无缓存的直接选择。
   * @param {() => object} [deps.domainStatus] - 协调域状态读取器（design §5.1.1 状态读回一致
   *   性）：`getState` 据此如实上报发放状态 `issuing`——真实暂停（重建等待／交接未确认／存储
   *   根切换／插件停止）时不冒称普通发放。缺省或读取失败按 `open` 呈现，不因此向 RPC 抛错。
   * @param {object} [deps.llm] - 宿主 `ctx.llm` 替代注入（`modelIssues` 诊断用）；缺省时取 `ctx.llm`。
   */
  constructor(ctx, deps) {
    super(ctx, 'approveForMe');
    this.ctx = ctx;
    this.deps = deps;
    this.choiceOf = createSessionChoiceReader(deps.sessionStore, sessionModelOf);
  }

  /**
   * @returns {object} 生效配置（`trigger` 判定与预设目录共用本读取）。
   */
  config() {
    return this.deps.settingsSnapshot?.()?.value ?? {};
  }

  /**
   * 读某会话的配置状态：会话级当前值、全局级默认、最终生效的层级，以及审查模型不可用诊断
   * （design §7.2.0 的 `modelIssues`，三类作用域按层级分置提示）。
   * 会话级读取顺序＝文件载体 → 旧事件折叠（design §6.3）；文件条目的 `model: null` 按清除处理。
   * 生效值与审批共用同一选择逻辑（`selectFor`／`selectReviewerModel`，design §6.2），状态与审批不各算一套。
   * @param {string} sessionId - 会话 id（网关按声明顺序注入参数）。
   * @returns {Promise<{sessionModel: string | null, globalDefault: string, modelIssues: object[],
   *   effective: string, effectiveEffort: string, layer: string, issuing: string, storeCorrupt: boolean}>} 状态；
   *   缺活会话时 `found=false`，会话级选择仍按请求 id 从文件载体回读（design §7.1：没有活会话
   *   不等于会话设置不可写），读不到条目才按「未设置」；载体文件损坏时 `storeCorrupt=true`
   *   （design §6.3）；生效配置读取抛错（volatile 可见配置错误）时按不可用口径
   *   呈现，不向 RPC 抛错。
   */
  async getState(sessionId) {
    const session = this.sessionOf(sessionId);
    // 生效配置读取纳入 try（与下方选择计算同一防抛口径）：volatile 写入重复条件等可见配置错误
    // 会让快照读取本身抛错（current()/normalizeConfig），状态通道按「读不到配置」呈现——reviewer 与
    // trigger/trace 都用这一份降级值，不把错误抛给 RPC；审批路径仍经异常路径按拒绝结算。
    let settings;
    try {
      settings = this.deps.settingsSnapshot?.()?.value ?? {};
    } catch (error) {
      process.stderr?.write?.(
        `approve-for-me: getState 配置读取失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      settings = {};
    }
    const reviewer = settings.reviewer ?? {};
    // 非活会话（found=false）也要读到已落盘的选择，因此再按请求里的 id 查一次。
    const fallbackChoice =
      session === undefined && typeof sessionId === 'string' && sessionId.length > 0
        ? this.choiceOf({ id: sessionId })
        : undefined;
    const choice = this.choiceOf(session) ?? fallbackChoice;
    // 载体文件损坏标记（design §6.3／requirements §5.1）：上面的选择读取已触发实际读，此处只取
    // 标记；旧宿主或桩没有 `corrupt` 方法时按未损坏呈现。
    let storeCorrupt = false;
    try {
      storeCorrupt = this.deps.sessionStore?.corrupt?.() === true;
    } catch {
      storeCorrupt = false;
    }
    const sessionModel = choice?.kind === 'set' ? choice.model : null;
    const sessionEffort = choice?.kind === 'set' ? choice.effort ?? '' : '';
    const global = normalizeModelChoice(reviewer.model);
    const globalDefault = global?.model ?? '';
    const globalEffort = global?.effort ?? '';
    const parent = parentModelOf(session);
    const llm = this.deps.llm ?? this.ctx?.llm;

    // 生效值：与审批同一选择（含缓存）。可见配置错误（如重复条件）不让状态通道抛错——
    // 按无可用模型呈现并在 stderr 留痕，审批路径仍经异常路径按拒绝结算。
    let resolution;
    try {
      resolution =
        typeof this.deps.resolver?.selectFor === 'function'
          ? await this.deps.resolver.selectFor({ sessionChoice: choice, parent })
          : await selectReviewerModel(llm, reviewer, choice, parent);
    } catch (error) {
      process.stderr?.write?.(
        `approve-for-me: getState 模型选择失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      resolution = { layer: 'unavailable', effort: 'none', degraded: 'all' };
    }
    const effective = resolution.layer === 'unavailable' ? '' : `${resolution.provider}/${resolution.model}`;
    // `effort='none'` 是「不传档位」的内部哨兵，对外呈现为空串（与 modelEfforts 的 defaultEffort 口径一致）。
    const effectiveEffort = resolution.effort === 'none' ? '' : resolution.effort;

    // 审查模型不可用诊断（design §6.2/§7.2.0）：global 与 rule 作用域不依赖会话，设置页无会话也能取到；
    // session 作用域仅在会话请求中产生。诊断计算失败时内部已留痕、不新增条目。
    const modelIssues = await collectModelIssues({ llm, reviewer, sessionChoice: choice, parent });

    // 接管判定：与请求接管（coverage 的 `modeOf`）共用同一覆盖依据（design §2.1/§2.2）。
    // 委派子会话先问 coverage 的纯判定入口 `decisionOf`（按委派链根预设判定，不写审计、
    // 不碰去重记忆）——active 与请求期双向一致（auto↔true、off↔false）；`mode=off` 短路
    // 最前（off 下 active 恒 false、预设名仍上报，表达重新启用后命中的预设）。非委派／
    // 分叉与非活会话走 `resolveActivation` 现行路径（本会话预设折算、非活会话
    // defaultPreset 承接；unknown 折算只在非委派分支生效）。coverage 缺席（装配遗漏或
    // 旧形态桩）时按现行路径承接。返回形状（preset/active）不变。
    const delegatedDecision = (() => {
      try {
        return this.deps.coverage?.decisionOf?.(session);
      } catch (error) {
        // 与本函数自家降级纪律同款（settingsSnapshot／resolver 均不把错误抛给 RPC）：
        // 覆盖判定经 current() 现读生效配置，volatile 可见配置错误（如重复条件）会让
        // normalizeConfig 抛错——按「读不到配置」降级到现行路径承接，stderr 留痕。
        process.stderr?.write?.(
          `approve-for-me: getState 覆盖判定失败：${error instanceof Error ? error.message : String(error)}\n`,
        );
        return undefined;
      }
    })();
    const activation =
      delegatedDecision !== undefined
        ? {
            active: settings.mode === 'off' ? false : delegatedDecision.cover,
            preset: delegatedDecision.preset ?? null,
          }
        : resolveActivation(
            { permissionPresets: () => this.permissionPresetsService(), trigger: settings.trigger ?? {}, mode: settings.mode },
            session,
          );

    // 轨迹集成（design §8.5）：自有视图开关与采集档随 getState 下发——客户端没有读插件配置的其它通道；
    // 只做插件自有呈现，无原生记录探测。配置读取抛错时上面已降级为空对象，此处同样按空对象取档默认值。
    const trace = settings.ui?.trace ?? {};
    // 协调域发放状态读回（design §5.1.1 状态读回一致性）：`issuing` 原样转发域状态词汇
    // （'open'＝正常发放；'plugin-unavailable'＝重建等待或交接未确认；'storage-root-changed'＝
    // 存储根切换中；'stopped'＝插件停止）——真实暂停时不冒称普通发放，也不新造状态值；
    // volatile-only 保存形态不触发域暂停（§5.1.1），本字段保持 'open'。读取器缺席（旧桩）或抛错按
    // 'open' 承接：诊断读取不把错误抛给 RPC，与上方各降级纪律同口径。
    let issuing = 'open';
    try {
      const status = this.deps.domainStatus?.();
      if (typeof status?.issuing === 'string' && status.issuing.length > 0) issuing = status.issuing;
    } catch {
      issuing = 'open';
    }
    return {
      found: session !== undefined,
      storeCorrupt,
      issuing,
      sessionModel,
      sessionEffort,
      globalDefault,
      globalEffort,
      modelIssues,
      effective,
      effectiveEffort,
      layer: resolution.layer,
      preset: activation.preset,
      active: activation.active === true,
      trace: {
        capture: typeof trace.capture === 'string' ? trace.capture : 'summary',
        ownView: trace.ownView !== false,
        turnSummary: trace.turnSummary !== false,
        legacyRow: trace.legacyRow === true,
      },
    };
  }

  /**
   * 列出某会话在飞的自动审批状态；供审批卡片显示状态行与倒计时（design §7.4）。
   * 只含本插件接管中的请求；非接管会话返回空数组。内存态：进程重启后为空。
   * @param {string} sessionId - 会话 id。
   * @returns {{entries: object[]}} 状态条目。
   */
  pendingState(sessionId) {
    try {
      return { entries: this.deps.pending?.list?.(sessionId) ?? [] };
    } catch {
      return { entries: [] };
    }
  }

  /**
   * 兑现一条人工应答（design §12.5 人工通道改型）：接管卡的「拒绝／允许一次」按
   * `(sessionId, approvalId)` 寻址到等待中的审批，结果进入 gate 的人工竞速分支。
   * 迟到（条目已结算）或不存在返回 `no-pending`，不写审计、不改判（design §4.2 迟到结果
   * 不复活）；参数非法按 RPC 错误抛出（网关层 zod 先行校验，此处二次校验）。内部故障同样按
   * 异常上抛，由客户端显示失败并保持按钮可重试。
   *
   * 形参为位置参数——typert 网关对 direct invocation 按 `parameters` 声明顺序逐个取
   * `wire` 值、`apply` 到本方法（dsh-typert-protocol `RemoteInfo.invoke`），不是单对象
   * 参数；清单（typert.host.js）与这里的三参顺序一致。
   * @param {string} sessionId - 会话 id。
   * @param {string} approvalId - 审批实例 id。
   * @param {'allowed-once' | 'rejected'} outcome - 人工结果。
   * @returns {{status: 'answered' | 'no-pending'}} 兑现结果。
   */
  answerPending(sessionId, approvalId, outcome) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('approve-for-me: answerPending requires sessionId');
    }
    if (typeof approvalId !== 'string' || approvalId.length === 0) {
      throw new Error('approve-for-me: answerPending requires approvalId');
    }
    if (outcome !== 'allowed-once' && outcome !== 'rejected') {
      throw new Error('approve-for-me: answerPending outcome must be allowed-once or rejected');
    }
    const answered = this.deps.humanChannel?.answer?.(sessionId, approvalId, outcome) === true;
    return { status: answered ? 'answered' : 'no-pending' };
  }

  /**
   * 列出某会话的审查与结算记录合并行（design §8.2）；供审查视图的列表。同一审批的两类记录按
   * `approvalId` 合并，旧格式行独立成行。`readFailed` 标记该会话读取是否降级：
   * 页面据此提示「记录读取失败或不完整，列表可能缺少条目」（`view.readFailed` 文案逐字）。存储缺失或读失败时返回空列表，不抛错（存储内部已降级并审计）。
   * `writeFailed` 标记会话内是否存在未持久化的记录行（design §8.3 写失败未持久化状态）：由窗口
   * 内行级未持久化标记推导，页面据此提示横幅；后续写成功不消除，消除只有轮转重写成功或行滚出
   * 窗口。异常回退路径无证据时按 `false` 呈现，不伪造状态。
   * @param {string} sessionId - 会话 id。
   * @returns {{records: object[], readFailed: boolean, writeFailed: boolean}} 合并行数组（旧在前）、读取降级标记与未持久化标记。
   */
  traceRecords(sessionId) {
    try {
      const store = this.deps.traceStore;
      const rows = store?.list?.(sessionId) ?? [];
      /** 按 approvalId 分组（含旧格式行的合成键）；Map 保插入序＝窗口时间序。 */
      const pairs = new Map();
      for (const row of rows) {
        const approvalId = typeof row.approvalId === 'string' && row.approvalId.length > 0 ? row.approvalId : row.reviewId;
        const pair = pairs.get(approvalId) ?? {};
        if (row.kind === 'settle') pair.settle = row;
        else if (row.kind === 'review') pair.review = row;
        else pair.legacy = row; // 旧格式行（无 kind）独立成行。
        pairs.set(approvalId, pair);
      }
      return {
        records: [...pairs.values()].map(traceRowOf),
        readFailed: store?.degraded?.(sessionId) === true,
        writeFailed: store?.writeFailed?.(sessionId) === true,
      };
    } catch {
      // 异常回退路径同样要承认不完整（requirements §7.2）：list 意外抛错时按读取失败呈现，不伪装成「没有记录」。
      return { records: [], readFailed: true, writeFailed: false };
    }
  }

  /**
   * 按审批实例 id 取一条审批的合并详情（design §8.2/§8.3：详情按 `approvalId` 返回两类记录的合并详情，
   * 不按存储行主键单查）；提示词/输入/模型返回的推理文本/输出是否带全文由写入时的 `capture` 档决定。
   * @param {string} sessionId - 会话 id。
   * @param {string} approvalId - 审批实例 id（`traceRecords` 行里的 `approvalId`；旧格式行为其自身 reviewId）。
   * @returns {{record: object | null}} 详情；窗口内找不到或缺存储时 `null`。
   */
  traceRecord(sessionId, approvalId) {
    try {
      const pair = this.deps.traceStore?.approval?.(sessionId, approvalId) ?? null;
      return { record: pair === null ? null : traceDetailOf(pair) };
    } catch {
      return { record: null };
    }
  }

  /**
   * 列出权限预设目录；供设置页的「接管预设」多选（requirements §6.1）。
   * 展示名优先取宿主给的 `name`（可能与 id 相同＝部署没给标签），说明取宿主 `description`。
   * @returns {{presets: {id: string, label: string, description: string, isDefault: boolean}[], configured: string[]}} 目录与配置回显。
   */
  presetCatalog() {
    const service = this.permissionPresetsService();
    const configured = Array.isArray(this.config()?.trigger?.presets) ? this.config().trigger.presets : [];
    const rows = [];
    const seen = new Set();
    try {
      const table = service?.presets ?? {};
      for (const id of service?.names ?? []) {
        if (typeof id !== 'string' || id.length === 0) continue;
        seen.add(id);
        const spec = table[id] ?? {};
        rows.push({
          id,
          label: typeof spec.name === 'string' && spec.name.length > 0 ? spec.name : id,
          description: typeof spec.description === 'string' ? spec.description : '',
          isDefault: service?.defaultPreset === id,
        });
      }
    } catch {
      // 预设表读取异常时返回已成功读取的目录行与配置回显：部分目录信息仍可用，
      // 优于整体失败；设置页对读不到的部分按服务不可用提示确认权限预设服务后重试。
    }
    return { presets: rows, configured: configured.filter((id) => typeof id === 'string' && id.length > 0) };
  }

  /**
   * 读预设服务；服务缺失时返回 `undefined`。
   * @returns {object | undefined} `permissionPresets` 服务。
   */
  permissionPresetsService() {
    try {
      return this.ctx?.get?.('permissionPresets');
    } catch {
      return undefined;
    }
  }

  /**
   * 写会话级选择；`model` 为 `null` 时写清除条目（含义：清除会话选择，按父模型映射→全局默认继续解析）。
   * 只写文件载体，不写会话日志事件（design §6.3）；写失败时本次选择不落盘并审计。
   * @param {string} sessionId - 会话 id。
   * @param {string | null} model - 目标模型引用；`null` 清除。
   * @param {string} [effort] - 该模型上的档位；空串＝自动档位（支持 low 时选 low，否则不传档位，requirements §5.1）。
   * @returns {{ok: boolean, error?: string, backupFile?: string}} 结果；失败时 `error` 为稳定错误码
   *   （`invalid-model-ref`＝引用形态不合法；`session-store-unwritable`＝文件载体不可写；
   *   `session-store-backup-failed`＝损坏文件备份失败，原文件保留），由客户端按界面语言解释
   *   （design §7.5）。损坏文件备份成功并空表重建时附 `backupFile`（备份文件名，不含目录）。
   */
  setSessionModel(sessionId, model, effort) {
    const session = this.sessionOf(sessionId);
    const target = model ?? null;
    if (target !== null && parseModelRef(target, 'x') === undefined) {
      return { ok: false, error: 'invalid-model-ref' };
    }
    const key = typeof session?.id === 'string' && session.id.length > 0 ? session.id : sessionId;
    let written = false;
    try {
      written = this.deps.sessionStore?.write?.(key, target, effort ?? '') === true;
    } catch {
      written = false;
    }
    if (written) {
      // 「先备份再重建」的实际去向（requirements §5.1）：损坏文件备份成功时空表重建落盘，
      // 备份文件名随结果透出，客户端据此提示备份位置；未经历备份重建时无此字段。
      let backupFile;
      try {
        backupFile = this.deps.sessionStore?.lastBackupFile?.();
      } catch {
        backupFile = undefined;
      }
      if (typeof backupFile === 'string' && backupFile.length > 0) {
        this.deps.audit?.({
          phase: 'screen',
          action: 'skip',
          source: 'config',
          inject: 'no',
          degraded: 'session:store-recovered',
          reason: `损坏的会话选择文件已备份为 ${backupFile} 并按空表重建，本次保存从空表开始（请求：${target ?? 'clear'}/${effort ?? ''}）`,
        });
        return { ok: true, backupFile };
      }
      return { ok: true };
    }
    // 写失败：本次选择不落盘，已存在的旧选择保持原值（写失败不清除、不改动）；
    // 客户端显示错误。审批路径按存储现状解析——未选择会话模型时照常进入父模型映射层
    // （design §6.3／§6.2 层序：会话选择 → 父模型映射 → 全局默认），命中映射即用映射
    // 结果，不保证直接落到全局默认；写失败不改变本次请求的解析路径。
    const issue = (() => {
      try {
        return this.deps.sessionStore?.lastWriteIssue?.();
      } catch {
        return undefined;
      }
    })();
    if (issue?.issue === 'backup-failed') {
      // 损坏文件备份失败（requirements §5.1）：拒写并保留原文件；底层原因进审计保持可辨。
      this.deps.audit?.({
        phase: 'screen',
        action: 'skip',
        source: 'config',
        inject: 'no',
        degraded: 'session:backup-failed',
        reason: `损坏的会话选择文件备份失败，拒写保留原文件（请求：${target ?? 'clear'}/${effort ?? ''}；原因：${issue.error}）`,
      });
      return { ok: false, error: 'session-store-backup-failed' };
    }
    this.deps.audit?.({
      phase: 'screen',
      action: 'skip',
      source: 'config',
      inject: 'no',
      degraded: 'session:file-store-failed',
      reason: `会话级选择写入失败，未落盘（请求：${target ?? 'clear'}/${effort ?? ''}）`,
    });
    return { ok: false, error: 'session-store-unwritable' };
  }

  /**
   * 读冷却状态（design §12.3）：委托调度器门面——冷却记忆在协调核心里跨普通配置代次
   * （会话重载／配置变更的重建）保留，只有核心真实停止才随之清空；各会话的徽标读同一
   * 份。门面缺席或内部失败按 RPC 错误返回，客户端按「读不到不显示」处理，不伪造未
   * 冷却状态。
   * @returns {{open: boolean, openedAt: number | null, cooldownMs: number, remainingMs: number}} 状态快照。
   */
  breakerState() {
    const state = this.deps.scheduler?.breakerState?.();
    if (state === undefined || state === null) throw new Error('breaker-state-unavailable');
    return state;
  }

  /**
   * 手动解除冷却（design §12.3）：实际清除时清空冷却记忆并写一行审计（`phase=screen
   * action=breaker-clear source=human`，`ms` 携带已持续时间，reason 记解除时的连续计数、
   * 窗口计数、已持续时长与配置冷却时长）；未冷却时同样返回 `ok:true`、无动作、不写审计
   * （自然到期先到即等价于已解除）。门面缺席或内部失败按 RPC 错误返回，不伪装成功。
   * @returns {{ok: true}} 解除结果。
   */
  clearBreaker() {
    const clear = this.deps.scheduler?.clearBreaker?.();
    if (clear === undefined || clear === null) throw new Error('breaker-clear-unavailable');
    if (clear.cleared === true) {
      this.deps.audit?.({
        phase: 'screen',
        action: 'breaker-clear',
        source: 'human',
        inject: 'no',
        ms: clear.elapsedMs,
        reason:
          `手动解除冷却：连续 ${clear.consecutive} 次、窗口 ${clear.windowCount} 次、` +
          `已持续 ${clear.elapsedMs} ms（配置冷却时长 ${clear.cooldownMs} ms）`,
      });
    }
    return { ok: true };
  }

  /**
   * 列出某个模型支持的档位；供下拉与设置页联动。
   * @param {string} provider - provider id。
   * @param {string} model - 模型 id。
   * @returns {Promise<{efforts: {id: string}[], defaultEffort: string}>} 档位清单；读取失败时为空。
   */
  async modelEfforts(provider, model) {
    try {
      const info = await this.ctx.llm.resolveModelInfo(provider, model);
      const efforts = (info?.reasoning?.efforts ?? [])
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .map((entry) => ({ id: entry.id }));
      const fallback = typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : '';
      return { efforts, defaultEffort: fallback };
    } catch {
      return { efforts: [], defaultEffort: '' };
    }
  }

  /**
   * 列出可选的审查模型；供下拉分组渲染。
   * `ctx.llm.listModels(provider)` 是异步的（`dsh-llm/lib/types/index.d.ts` 的 `listModels` 声明）。
   * @returns {Promise<{providers: {id: string, models: {id: string}[]}[]}>} 目录；读取失败时返回空目录。
   */
  async modelCatalog() {
    try {
      const providers = this.ctx?.llm?.listProviders?.() ?? [];
      const rows = await Promise.all(
        providers
          .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
          .map(async (entry) => {
            let models = [];
            try {
              models = (await this.ctx.llm.listModels(entry.id)) ?? [];
            } catch {
              models = [];
            }
            return {
              id: entry.id,
              models: models
                .filter((model) => typeof model?.id === 'string' && model.id.length > 0)
                .map((model) => ({ id: model.id })),
            };
          }),
      );
      return { providers: rows };
    } catch {
      return { providers: [] };
    }
  }

  /**
   * 按 id 取会话。
   * 客户端的会话 id 与宿主 store 的 id 可能带不同的前缀（客户端为 `session-<uuid>`），
   * 因此先直接查，再用去前缀的写法回退：与活会话列表逐个比对。
   * @param {unknown} sessionId - 会话 id。
   * @returns {object | undefined} 会话；找不到时 `undefined`。
   */
  sessionOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const store = this.ctx?.sessions;
    if (store === undefined || store === null) return undefined;
    const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
    try {
      const direct = store.get?.(sessionId);
      if (direct !== undefined && direct !== null) return direct;
      const stripped = store.get?.(bare);
      if (stripped !== undefined && stripped !== null) return stripped;
      const all = store.list?.() ?? [];
      return all.find((entry) => {
        const id = typeof entry?.id === 'string' ? entry.id : '';
        return id === sessionId || id === bare || id.endsWith(sessionId) || sessionId.endsWith(id);
      });
    } catch {
      return undefined;
    }
  }
}

Object.defineProperty(ApproveForMeService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: descriptors([
    'getState',
    'setSessionModel',
    'modelEfforts',
    'modelCatalog',
    'pendingState',
    'answerPending',
    'presetCatalog',
    'traceRecords',
    'traceRecord',
    'breakerState',
    'clearBreaker',
  ]),
});

export default ApproveForMeService;
