/**
 * 新审批核心的闭集与固定机制常量（design §1.3、§2、§5.3、§5.4、§7.1、§9.2）。
 *
 * 这些值是代码常量，不进入用户配置（design §9.2「固定机制常量与用户配置分开」）。
 * 本模块不依赖宿主、文件系统或配置，供 W0—W7 各包共同引用，避免各自拼写闭集。
 * @module dsh-approve-for-me/core/constants
 */

/** 审批终态闭集（宿主 `ApprovalOutcome`，`dsh-user-approval/lib/types/types.d.ts:26`，A 级）。 */
export const OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled', 'unavailable']);

/** 宿主沙箱模式闭集（`dsh-sandbox/lib/types/index.d.ts:19-21`，A 级）。 */
export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);

/** 沙箱升权可作为审批目标的闭集；`read-only` 是合法沙箱模式但不是升权目标（design §2.2）。 */
export const ESCALATION_TARGETS = Object.freeze(['workspace-write', 'danger-full-access']);

/** 沙箱模式由窄到宽排序；不在表内的模式视为比任何上限都宽（fail-closed）。 */
export const MODE_RANK = Object.freeze({ 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 });

/** 宿主升权编排的 reason 前缀（`dsh-sandbox/lib/index.js:109`，A 级）；解析只按第一个前缀切分。 */
export const ESCALATION_REASON_PREFIX = 'escalate sandbox to ';

/** 宿主升权编排的展示句式（同上 `:110-112`）；只在 reason 缺失或不匹配时作识别补充。 */
export const ESCALATION_DISPLAY_PREFIXES = Object.freeze({
  en: 'Allow this operation with ',
  zh: '允许本次操作使用 ',
});
export const ESCALATION_DISPLAY_MIDDLE = ' permissions: ';
export const ESCALATION_DISPLAY_MIDDLE_ZH = ' 权限：';

/** 毫秒字段的统一上限（32 位有符号整数域，design §9.4）；`0` 一律表示立即到点。 */
export const MS_MAX = 2147483647;

/**
 * 配置数组容量与文本上限（design §5.4、§9.2、§9.4）。`denyPatterns` 另有单条字符数与总字节上限。
 */
export const LIMITS = Object.freeze({
  tools: 256,
  denyPatterns: 64,
  denyPatternChars: 256,
  denyPatternsBytes: 16 * 1024,
  triggerPresets: 64,
  parentModelRules: 64,
  concurrencyModels: 32,
  byParentModel: 64,
  /** `migration.dataSendingAccepted` 基线串的字符上限（design §9.5.1：精确等于当前迁移基线才算接受）。 */
  dataSendingAcceptedChars: 128,
  /** denyPatterns 扫描范围（design §5.4）：递归深度、字符串数与总字节上限，超限标「扫描不完整」。 */
  denyScanDepth: 8,
  denyScanStrings: 4096,
  denyScanBytes: 1024 * 1024,
  /** H1—H3 包装命令与引号内层的递归深度上限（design §5.3），超出记「内层未完整解析」。 */
  wrapDepth: 4,
});

/** `denyPatterns` 允许显式指定的正则标志闭集；g/y 也接受，其他标志拒绝（design §5.4）。 */
export const DENY_PATTERN_FLAGS = Object.freeze(['i', 'm', 's', 'u', 'g', 'y']);

/**
 * 旁路缓存约束（design §2.4）：同一键最多保留两条记录；条目数上限与保留时限。
 * 清理只影响能否走缓存，不构成审批超时或拒绝。
 */
export const ACTION_CACHE = Object.freeze({
  perKey: 2,
  maxEntries: 1024,
  ttlMs: 60 * 60 * 1000,
});

/** 一次审批的阶段闭集（design §7.1）：`screened` 表示入队前的动作/目标/规则/H1—H3 已完成；终态只有 OUTCOMES 中的四个结果。 */
export const STAGES = Object.freeze(['intake', 'passthrough', 'screened', 'queued', 'assembling', 'reviewing', 'rechecking', 'waiting-human', 'settled']);

/** 结算来源闭集（design §8.4 `decisionSource`）：rule/model/human/timeout/failure/unknown。 */
export const DECISION_SOURCES = Object.freeze(['rule', 'model', 'human', 'timeout', 'failure', 'unknown']);

/** 会话类别闭集（design §2.8）：主会话、分叉、委派子代理；`ambiguous` 表示有父标识但类别不明。 */
export const SESSION_KINDS = Object.freeze(['main', 'fork', 'subagent', 'ambiguous']);

/**
 * 审查记录与迁移状态文件的当前 schema 版本（design §8.4、§9.5.1）。旧记录没有这个字段。
 * 这是记录格式版本，不参与迁移接受是否有效的判断；记录格式升级不使已接受的发送范围失效。
 */
export const SCHEMA_VERSION = 2;

/**
 * 数据发送范围迁移基线（design §9.5.1）：**手工常量**，只在送审数据范围再次变化时递增，
 * 不从需求 HEAD 派生；无关需求修订与记录格式升级不能让已接受配置失效。
 * 接受 = 状态文件 `dataSendingAccepted` 或配置键 `migration.dataSendingAccepted` 任一精确等于此值。
 */
export const DATA_SENDING_BASELINE = 'c71519d:data-sending-v1';

/** 需求基线标识（design §0）：只随接受记录一并保存供核对，不作为接受是否有效的条件。 */
export const REQUIREMENTS_BASELINE = 'c71519dff22cbb693054e2b2c49820e360180049';

/** 插件运行数据目录名（相对 `$DSH_HOME`，design §8.5、§11.5）。 */
export const DATA_DIR_NAME = 'approve-for-me';
/** 插件状态文件名（design §9.5.1）：记录旧版本证据、接受基线/来源/时间与子会话 H4 身份，不含审查正文。 */
export const MIGRATION_STATE_FILE = 'install-state.json';
/** 审查记录目录名（design §8.5）。 */
export const REVIEWS_DIR_NAME = 'reviews';

/** 启动守卫核对的宿主接口依赖（design §11.1）：版本与实体来源须同版同树。 */
export const GUARD_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-typert-protocol',
  '@deepseek-ai/dsh-llm-deepseek',
  '@deepseek-ai/dsh-launch-environment',
]);

/** 卸载时等待已登记在飞工作退出的上限（design §2.10「有界」）；超出后如实记录残留。 */
export const STOP_WAIT_MS = 5000;

/**
 * 判断请求的升权目标是否不超过配置上限（design §5.4）。
 * @param {unknown} requested - 解析出的升权目标。
 * @param {unknown} ceiling - `allowEscalationTo`。
 * @returns {boolean} 任一侧不是合法升权目标时为 `false`（fail-closed）。
 */
export function targetWithinCeiling(requested, ceiling) {
  const requestedRank = MODE_RANK[requested];
  const ceilingRank = MODE_RANK[ceiling];
  if (requestedRank === undefined || ceilingRank === undefined) return false;
  if (!ESCALATION_TARGETS.includes(requested) || !ESCALATION_TARGETS.includes(ceiling)) return false;
  return requestedRank <= ceilingRank;
}
