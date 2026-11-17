/**
 * dsh-approve-for-me — 单次审批的共享资源账本（design §3.6）。
 *
 * 账本从请求入口创建：装配、历史捕获／索引／查询、文件读取、送模、多轮判断、有效性复核
 * 和有限重试均借用同一份预算与计量（排队是否扣时按 design §4.3 另议，不经本账本）。三类接口：
 * - `reserve(item, n)` 预扣：工作开始前按预估占额——累计项按「已落账＋未结预扣」、单次项按
 *   当前单窗投影到界（含 0 值界）即拒绝新增工作；已越界项不再接受预扣；
 * - `settle(item, actual)` 结清：清空该项全部未结预扣（整项清空、不按本次实际量折算）、按实际
 *   用量落账（单次项同入当前单窗）；实际超出上限不回裁成成功——记入 `exceeded` 并如实返回
 *   失败，未完成原因不经此登记，由调用方到界时经 `exhaust` 记录（首次值保留）；
 * - `meter(item, n)` 计量：已发生用量直接落账——重复读、分页、错误返回与重试照常累计，
 *   不因缓存命中免计量；越界同记 `exceeded`。
 * 单次项（单流输入／输出、单次返回）以 `nextWindow` 开新窗：每条流／每次返回开始时重置
 * 单窗计数，累计项不受影响。无上限的观测量（供应商 token、耗时、未完成原因）只记录不设界。
 * 上限随请求快照注入（`evidenceLimitsOf` 从生效配置取数，缺项按候选缺省设界——design §3.6
 * 「缺项不是不设上限」）；候选默认值见 `BUDGET_CANDIDATES`——实施候选、未经长会话验证，
 * 不写入用户默认配置。
 * 中止标志（design §3.6 取消传播）：原请求取消或任一路径结算后经 `abort` 置位（首次原因
 * 保留），`reserve` 此后一律拒绝新增工作；已发生用量的 `meter`／`settle` 照常落账（在飞
 * 作业按 §3.5.1 时限终止，不因中止丢弃已发生的计量）。
 * @module dsh-approve-for-me/budget
 */

/**
 * 计量项表（design §3.6「至少记录」全集）：键为账本项名，`limit` 为配置路径，
 * `window: 'single'` 表示该项另有单次窗（`nextWindow` 开新窗、单次上限约束窗内用量）。
 */
export const BUDGET_ITEMS = Object.freeze({
  /** 累计工具轮：一次审批所有尝试共享（reviewer.maxToolSteps）。 */
  toolRounds: Object.freeze({ limit: 'reviewer.maxToolSteps' }),
  /** 累计取证工具调用（evidence.maxToolCalls）；依据登记同样计调用。 */
  toolCalls: Object.freeze({ limit: 'evidence.maxToolCalls' }),
  /** 模型流次数（evidence.maxModelCalls）：含重试／复核。 */
  modelCalls: Object.freeze({ limit: 'evidence.maxModelCalls' }),
  /** 全审批捕获事件数（evidence.maxCapturedEvents）；重复扫描重新计量。 */
  capturedEvents: Object.freeze({ limit: 'evidence.maxCapturedEvents' }),
  /** 累计扫描事件数（evidence.maxScannedEvents）。 */
  scannedEvents: Object.freeze({ limit: 'evidence.maxScannedEvents' }),
  /** 捕获正文字节，含脱敏前原文（evidence.maxCapturedBytes）。 */
  capturedBytes: Object.freeze({ limit: 'evidence.maxCapturedBytes' }),
  /** 历史＋本地累计扫描字节（evidence.maxScannedBytes）。 */
  scannedBytes: Object.freeze({ limit: 'evidence.maxScannedBytes' }),
  /** 全审批累计目录数（evidence.maxDirectories）；跨工具／翻页累加。 */
  directories: Object.freeze({ limit: 'evidence.maxDirectories' }),
  /** 全审批累计文件候选数（evidence.maxFileCandidates）。 */
  fileCandidates: Object.freeze({ limit: 'evidence.maxFileCandidates' }),
  /** 单流模型输出字节（evidence.maxModelOutputBytes）：文本、推理及工具参数均计。 */
  modelOutputBytes: Object.freeze({ limit: 'evidence.maxModelOutputBytes', window: 'single' }),
  /** 全审批累计模型输出字节（evidence.maxCumulativeModelOutputBytes）。 */
  cumulativeModelOutputBytes: Object.freeze({ limit: 'evidence.maxCumulativeModelOutputBytes' }),
  /** 单次返回字节（evidence.maxResultBytes）。 */
  resultBytes: Object.freeze({ limit: 'evidence.maxResultBytes', window: 'single' }),
  /** 累计返回字节（evidence.maxReturnedBytes）。 */
  returnedBytes: Object.freeze({ limit: 'evidence.maxReturnedBytes' }),
  /** 单次模型输入字节（evidence.maxModelInputBytes）。 */
  modelInputBytes: Object.freeze({ limit: 'evidence.maxModelInputBytes', window: 'single' }),
  /** 累计模型输入字节（evidence.maxCumulativeModelInputBytes）。 */
  cumulativeModelInputBytes: Object.freeze({ limit: 'evidence.maxCumulativeModelInputBytes' }),
});

/**
 * 已批准生产缺省（requirements §5.3 批准组）：`reviewer.timeoutMs`／`reviewer.maxToolSteps`
 * 未显式配置时的生效缺省单源——schema 缺省、账本缺界回落与审计显示都引用本表，不写第二份
 * 数值。旧基准 90000／4 保留在 `BUDGET_CANDIDATES.limits.*Baseline`（对照实验身份），候选
 * 180000／24 仍是验证对照组；两者都不再决定未覆盖用户的生效值。显式覆盖、在途快照与已耗
 * 预算不因本表改变（requirements §5.2）。
 */
export const APPROVED_REVIEWER_DEFAULTS = Object.freeze({
  /** reviewer.timeoutMs 生效缺省（毫秒）；0 立即超时。 */
  timeoutMs: 120000,
  /** reviewer.maxToolSteps 生效缺省（工具轮）；0 不提供工具。 */
  maxToolSteps: 6,
});

/**
 * 实施候选常量表（design §3.6）：**实施候选、未经长会话或真实模型成本验证，不能作为最终
 * 支持声明**；最终默认须连同需求默认表与两语资料同步变更，不写入用户默认配置。单位均为
 * UTF-8 字节（MiB＝1048576 字节）；`*Baseline` 行为对照保留组（验证成本收益用），不是上限项。
 * 其中 timeoutMsBaseline／maxToolStepsBaseline 不是任何生效缺省——两键生效缺省见
 * `APPROVED_REVIEWER_DEFAULTS`；toolTimeoutMsBaseline 例外：它仍是 reviewer.toolTimeoutMs
 * 的生效缺省（config.js 已批准缺省行同源引用）。
 */
export const BUDGET_CANDIDATES = Object.freeze({
  note: '实施候选、未经长会话验证：design §3.6 候选表的原样数据化，不能作为最终支持声明，不写入用户默认配置。',
  limits: Object.freeze({
    /** reviewer.timeoutMs 候选；0 立即到点。 */
    timeoutMs: 180000,
    /** reviewer.toolTimeoutMs 候选；0 立即到点。 */
    toolTimeoutMs: 10000,
    /** 对照保留：timeoutMs 旧基准 90000（已由 120000 取代为生效缺省）；toolTimeoutMs 5000
     *  仍是该键生效缺省（config.js 引用本行），见本表头注的 Baseline 身责区分。 */
    timeoutMsBaseline: 90000,
    toolTimeoutMsBaseline: 5000,
    /** reviewer.maxToolSteps 候选（轮）；对照保留＝旧批准基准 4（已由 6 取代为生效缺省，
     *  Baseline 仅作对照实验；候选 24 只作验证对照组，design §3.6「默认来源两档」）。 */
    maxToolSteps: 24,
    maxToolStepsBaseline: 4,
    /** evidence.maxToolCalls 候选（次）；0 不开放取证工具。 */
    maxToolCalls: 64,
    /** evidence.maxModelCalls 候选（次），含重试／复核；0 不启动模型。 */
    maxModelCalls: 32,
    /** evidence.maxCapturedEvents 候选（事件）。 */
    maxCapturedEvents: 100000,
    /** evidence.maxScannedEvents 候选（事件）；0 关闭扫描。 */
    maxScannedEvents: 200000,
    /** evidence.maxCapturedBytes 候选（字节，64 MiB）。 */
    maxCapturedBytes: 64 * 1048576,
    /** evidence.maxScannedBytes 候选（字节，64 MiB），历史＋本地合计。 */
    maxScannedBytes: 64 * 1048576,
    /** evidence.maxDirectories 候选（目录）。 */
    maxDirectories: 16000,
    /** evidence.maxFileCandidates 候选（文件）。 */
    maxFileCandidates: 3200,
    /** evidence.maxModelOutputBytes 候选（字节，128 KiB）。 */
    maxModelOutputBytes: 128 * 1024,
    /** evidence.maxCumulativeModelOutputBytes 候选（字节，512 KiB）。 */
    maxCumulativeModelOutputBytes: 512 * 1024,
    /** evidence.maxResultBytes 候选（字节，64 KiB）。 */
    maxResultBytes: 64 * 1024,
    /** evidence.maxReturnedBytes 候选（字节，1 MiB）。 */
    maxReturnedBytes: 1048576,
    /** evidence.maxModelInputBytes 候选（字节，384 KiB）。 */
    maxModelInputBytes: 384 * 1024,
    /** evidence.maxCumulativeModelInputBytes 候选（字节，4 MiB）。 */
    maxCumulativeModelInputBytes: 4 * 1048576,
    /** 初始可信装配候选起点：20 条／8192 字节。 */
    initialTrustedEntries: 20,
    initialTrustedBytes: 8192,
    /** 初始执行装配候选起点：40 条／24576 字节，单条 4096 字节。 */
    initialExecutionEntries: 40,
    initialExecutionBytes: 24576,
    initialSingleEntryBytes: 4096,
  }),
});

/**
 * 模型类预算项清单（design §3.6「模型输入／输出的强制执行」的项类划分的描述性导出）：
 * **不再是**结算前 allow 兑现守卫的否决集合——全预算口径（requirements 3.1.5：预算未
 * 耗尽＝没有任何预算项越界）下，审查器收敛出口与 gate 侧防线按「任一 `exceeded` 非空」
 * 否决，不再按项类别过滤。本清单仅保留项类划分的单一命名源，供项类描述与测试引用。
 */
export const MODEL_BUDGET_ITEMS = Object.freeze([
  'modelCalls',
  'modelInputBytes',
  'cumulativeModelInputBytes',
  'modelOutputBytes',
  'cumulativeModelOutputBytes',
]);

/**
 * 非负安全整数判定（design §3.6/§6.1 预算键的装载／读取同口径校验）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否非负安全整数。
 */
const isCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * 从生效配置抽取账本上限（design §3.6：以生效配置为源，缺项按候选缺省设界，缺项不是
 * 不设上限）：在场值须为非负安全整数——非法值不采用（不静默钳制），按缺项同样回落候选
 * 缺省。候选值不在此写入任何配置，用户显式覆盖仍优先生效。
 * @param {object} [cfg] - 生效配置（`reviewer`／`evidence` 分节）。
 * @returns {Record<string, number>} 项名 → 上限（全部计量项都在场）。
 */
export function evidenceLimitsOf(cfg) {
  const reviewer = cfg?.reviewer ?? {};
  const evidence = cfg?.evidence ?? {};
  const limits = {};
  for (const [item, spec] of Object.entries(BUDGET_ITEMS)) {
    const [section, key] = spec.limit.split('.');
    const value = section === 'reviewer' ? reviewer[key] : evidence[key];
    // reviewer.* 项（工具轮）缺项回落已批准生效缺省（APPROVED_REVIEWER_DEFAULTS.maxToolSteps）；
    // evidence.* 项缺项回落候选缺省（生效缺省与候选分离的只有工具轮一项——单一常量源，
    // 旧基准 Baseline 组仅作对照实验）。
    const fallback = key === 'maxToolSteps' ? APPROVED_REVIEWER_DEFAULTS.maxToolSteps : BUDGET_CANDIDATES.limits[key];
    limits[item] = isCount(value) === true ? value : fallback;
  }
  return limits;
}

/**
 * 创建一次审批的共享账本。
 * @param {{limits?: Record<string, number>, now?: () => number}} [options] - 上限表（项名 → 上限，
 *   缺项不设界；`Infinity` 等价不设界）与时钟注入点。
 * @returns {{reserve: Function, settle: Function, meter: Function, nextWindow: Function,
 *   wouldExceed: Function, meterTokens: Function, exhaust: Function, abort: Function,
 *   isAborted: Function, atLimit: Function, snapshot: Function}} 账本。
 */
export function createBudget(options = {}) {
  const limits = options?.limits ?? {};
  const now = options?.now ?? (() => Date.now());
  const createdAt = now();
  /** 项 → 已落账用量（结清与计量都进这里）。 */
  const used = Object.create(null);
  /** 项 → 预扣占用（reserve 进、settle 归还）。 */
  const reserved = Object.create(null);
  /** 单次项 → 当前窗内用量（nextWindow 重置）。 */
  const windowUsed = Object.create(null);
  /** 已越界项集合（settle／meter 实际越界时记入，不回裁）。 */
  const exceeded = new Set();
  /** 供应商实际 token 用量：最新一次与累计；未提供为 null。 */
  const tokens = { input: null, output: null, reasoning: null };
  const tokensTotal = { input: 0, output: 0, reasoning: 0 };
  let unfinishedReason;
  /** 中止标志（design §3.6 取消传播）：首次原因保留；置位后 reserve 拒绝一切新增工作。 */
  let abortReason;

  const limitOf = (item) => {
    const value = limits[item];
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  };
  const add = (table, item, n) => {
    table[item] = (table[item] ?? 0) + n;
  };

  /**
   * 预扣（计量前预留）：按预估占额并做上限投影。投影基准分两类：累计项取「已落账＋未结
   * 预扣」（多次未结预扣叠加计入）；单次项只取当前单窗用量（预扣不占单窗基准）。已越界的
   * 项不再接受预扣；中止标志置位（取消传播）后同样拒绝一切新增工作。未知项不设账、直接放行。
   * @param {string} item - 账本项名（`BUDGET_ITEMS` 键）。
   * @param {number} n - 预估用量（正数）。
   * @returns {{ok: boolean, item: string, limit?: number, basis?: number, asked: number}} 结果；
   *   `ok=false` 表示到界（或该项已越界）——停止新增工作，不预扣。
   */
  function reserve(item, n) {
    const asked = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (asked === 0) return { ok: true, item, asked: 0 };
    if (abortReason !== undefined) {
      return { ok: false, item, limit: limitOf(item), basis: undefined, asked, aborted: true };
    }
    const spec = BUDGET_ITEMS[item];
    if (spec === undefined) return { ok: true, item, asked };
    if (exceeded.has(item)) {
      return { ok: false, item, limit: limitOf(item), basis: undefined, asked };
    }
    const limit = limitOf(item);
    if (limit !== undefined) {
      const basis = spec.window === 'single' ? (windowUsed[item] ?? 0) : (used[item] ?? 0) + (reserved[item] ?? 0);
      if (basis + asked > limit) return { ok: false, item, limit, basis, asked };
    }
    add(reserved, item, asked);
    return { ok: true, item, limit, asked };
  }

  /**
   * 结清（返回后落账）：清空该项的全部未结预扣（整项清空，不按本次实际量折算——同项多次
   * 未结预扣在首次结清时一并归还）、按实际用量落账（单次项同入当前单窗）；实际越界不回裁
   * ——记入 `exceeded` 并如实返回失败。未完成原因不经本入口登记：调用方到界停止工作时另行
   * 经 `exhaust` 记录，首次值保留。
   * @param {string} item - 账本项名。
   * @param {number} actual - 实际用量。
   * @returns {{ok: boolean, item: string, limit?: number, used?: number}} 结果；`ok=false` 表示
   *   实际用量越界（已如实落账，不裁成成功）。
   */
  function settle(item, actual) {
    const spec = BUDGET_ITEMS[item];
    const amount = Number.isFinite(actual) && actual > 0 ? Math.floor(actual) : 0;
    delete reserved[item];
    if (spec === undefined || amount === 0) return { ok: true, item };
    add(used, item, amount);
    if (spec.window === 'single') add(windowUsed, item, amount);
    const limit = limitOf(item);
    if (limit !== undefined) {
      const total = spec.window === 'single' ? (windowUsed[item] ?? 0) : (used[item] ?? 0);
      if (total > limit) {
        exceeded.add(item);
        return { ok: false, item, limit, used: total };
      }
    }
    return { ok: true, item };
  }

  /**
   * 计量：已发生用量直接落账（不预扣）。到界仍如实累计——错误返回、重复读、分页与重试
   * 照常计量，不因缓存命中免计量；越界记入 `exceeded`。
   * @param {string} item - 账本项名。
   * @param {number} n - 实际用量。
   * @returns {{ok: boolean, item: string, limit?: number, used?: number}} 结果。
   */
  function meter(item, n) {
    const spec = BUDGET_ITEMS[item];
    const amount = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (spec === undefined || amount === 0) return { ok: true, item };
    add(used, item, amount);
    if (spec.window === 'single') add(windowUsed, item, amount);
    const limit = limitOf(item);
    if (limit !== undefined) {
      const total = spec.window === 'single' ? (windowUsed[item] ?? 0) : (used[item] ?? 0);
      if (total > limit) {
        exceeded.add(item);
        return { ok: false, item, limit, used: total };
      }
    }
    return { ok: true, item };
  }

  /**
   * 为单次项开新窗（每次模型流／每次工具返回开始时调用）：单窗计数归零，累计项与 `used` 不动。
   * @param {string} item - 单次项名。
   * @returns {void}
   */
  function nextWindow(item) {
    if (BUDGET_ITEMS[item]?.window !== 'single') return;
    windowUsed[item] = 0;
  }

  /**
   * 记录供应商实际 token 用量（design §3.6：未提供则 null）：最新一次覆盖、总量累计。
   * @param {'input' | 'output' | 'reasoning'} kind - 用量类别。
   * @param {number | null} value - 实际用量；未提供为 null。
   * @returns {void}
   */
  function meterTokens(kind, value) {
    if (kind !== 'input' && kind !== 'output' && kind !== 'reasoning') return;
    tokens[kind] = Number.isFinite(value) && value >= 0 ? value : null;
    if (tokens[kind] !== null) tokensTotal[kind] += tokens[kind];
  }

  /**
   * 登记未完成原因（首次保留）：到界、取消、超时等使审批未走完的原因一经记录不被后续改写。
   * @param {string} reason - 原因。
   * @returns {string | undefined} 生效的未完成原因（首次值）。
   */
  function exhaust(reason) {
    if (unfinishedReason === undefined && typeof reason === 'string' && reason.length > 0) {
      unfinishedReason = reason;
    }
    return unfinishedReason;
  }

  /**
   * 置中止标志（design §3.6 取消传播）：原请求取消或任一路径结算后调用，首次原因保留。
   * 此后 `reserve` 拒绝新增工作；`meter`／`settle` 照常落账（在飞作业按 §3.5.1 时限终止，
   * 已发生用量不因中止丢弃）。
   * @param {string} reason - 中止原因（如 `cancelled`／`request-settled`）。
   * @returns {string | undefined} 生效的中止原因（首次值）。
   */
  function abort(reason) {
    if (abortReason === undefined && typeof reason === 'string' && reason.length > 0) {
      abortReason = reason;
    }
    return abortReason;
  }

  /** 中止标志只读探询：已置位为真。 */
  function isAborted() {
    return abortReason !== undefined;
  }

  /**
   * 到界只读探询（不改账）：该项已越界，或「已落账＋未结预扣」（单次项按当前单窗）已达到
   * 上限——即任何新增正量都放不进。供派发前检查使用（§3.6 预取开始前检查同判据）；无上限
   * 或未知项恒为假。
   * @param {string} item - 账本项名。
   * @returns {boolean} 是否已无余量。
   */
  function atLimit(item) {
    const spec = BUDGET_ITEMS[item];
    if (spec === undefined) return false;
    if (exceeded.has(item)) return true;
    const limit = limitOf(item);
    if (limit === undefined) return false;
    const basis = spec.window === 'single' ? (windowUsed[item] ?? 0) : (used[item] ?? 0) + (reserved[item] ?? 0);
    return basis >= limit;
  }

  /**
   * 到界只读投影（不改账）：与 `reserve` 同一投影基准（累计项＝已落账＋未结预扣、单次项＝
   * 当前单窗），但只回答「再加 n 是否越界」，不落预扣、不查中止标志。供流中检查点使用
   * （design §3.6 按块保守上界累计输出、对照单流与累计两界）：同一笔量随后仍按实际装配
   * 字节经 `settle` 结清，预扣记录表不因流中投影翻倍。已越界项对任何正量返回真。
   * @param {string} item - 账本项名。
   * @param {number} n - 投影增量（正数）。
   * @returns {boolean | undefined} 是否将越界；无上限或未知项为 false，未知项亦不设账。
   */
  function wouldExceed(item, n) {
    const asked = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    const spec = BUDGET_ITEMS[item];
    if (spec === undefined) return false;
    if (asked === 0) return false;
    if (exceeded.has(item)) return true;
    const limit = limitOf(item);
    if (limit === undefined) return false;
    const basis = spec.window === 'single' ? (windowUsed[item] ?? 0) : (used[item] ?? 0) + (reserved[item] ?? 0);
    return basis + asked > limit;
  }

  /**
   * 账本快照：全部计量项的已用／预扣／单窗量、越界项、中止原因、未完成原因、耗时与 token
   * 观测。
   * @returns {{used: Record<string, number>, reserved: Record<string, number>,
   *   window: Record<string, number>, exceeded: string[], aborted: string | undefined,
   *   unfinishedReason: string | undefined, elapsedMs: number,
   *   tokens: {input: number | null, output: number | null, reasoning: number | null},
   *   tokensTotal: {input: number, output: number, reasoning: number}}} 快照。
   */
  function snapshot() {
    return {
      used: { ...used },
      reserved: { ...reserved },
      window: { ...windowUsed },
      exceeded: [...exceeded].sort(),
      aborted: abortReason,
      unfinishedReason,
      elapsedMs: now() - createdAt,
      tokens: { ...tokens },
      tokensTotal: { ...tokensTotal },
    };
  }

  return { reserve, settle, meter, nextWindow, wouldExceed, meterTokens, exhaust, abort, isAborted, atLimit, snapshot };
}
