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

/** 本机升权 reason 的句式（`dsh-sandbox/src/escalation.ts`，rc.1 与 rc.2 相同）：升级目标之后直接是 `: `。 */
export const ESCALATION_REASON_PREFIX = 'escalate sandbox to ';

/**
 * 远程升权 reason 中升级目标之后的描述（同上）：`on <host> in <directory>: <justification>`，
 * 其中主机显示名与绝对目录取自调用目标（`EscalationHost`）。`<target>` 出现这段描述即属非本机申请。
 */
export const REMOTE_TARGET_ON = ' on ';
export const REMOTE_TARGET_IN = ' in ';

/** 宿主升权编排的本机展示句式（`dsh-sandbox/src/locales.ts`）；只在 reason 缺失或不匹配时作识别补充。 */
export const ESCALATION_DISPLAY_PREFIXES = Object.freeze({
  en: 'Allow this operation with ',
  zh: '允许本次操作使用 ',
});
export const ESCALATION_DISPLAY_MIDDLE = ' permissions: ';
export const ESCALATION_DISPLAY_MIDDLE_ZH = ' 权限：';

/** 远程升权的展示句式（同文件 `escalationIn`）：模式之后是 ` on <host> in <directory>` 再跟权限词与理由。 */
export const ESCALATION_DISPLAY_REMOTE_PREFIXES = Object.freeze({
  en: 'Allow this operation on ',
  zh: '允许本次操作在 ',
});

/** 毫秒字段的统一上限（32 位有符号整数域，design §9.4）；`0` 一律表示立即到点。 */
export const MS_MAX = 2147483647;

/**
 * 配置数组容量与文本上限（design §9.2、§9.4）。`context.redactPatterns` 另有单条字符数与总字节上限。
 */
export const LIMITS = Object.freeze({
  redactPatterns: 64,
  redactPatternChars: 256,
  redactPatternsBytes: 16 * 1024,
  triggerPresets: 64,
  parentModelRules: 64,
  concurrencyModels: 32,
  /** H1—H3 包装命令与引号内层的递归深度上限（design §5.3），超出记「内层未完整解析」。 */
  wrapDepth: 4,
});

/** `context.redactPatterns` 允许显式指定的正则标志闭集；g/y 也接受，其他标志拒绝（design §9.4）。 */
export const REDACT_PATTERN_FLAGS = Object.freeze(['i', 'm', 's', 'u', 'g', 'y']);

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

/** 停止原因闭集（design §8.4、§10.5）：只记模型流结束段报告的五种；插件自己结束审查不写入。 */
export const FINISH_REASONS = Object.freeze(['stop', 'tool-calls', 'max-tokens', 'error', 'aborted']);

/** 会话类别闭集（design §2.8）：主会话、分叉、委派子代理；`ambiguous` 表示有父标识但类别不明。 */
export const SESSION_KINDS = Object.freeze(['main', 'fork', 'subagent', 'ambiguous']);

/**
 * 审查记录的当前 schema 版本（design §8.4）。旧记录没有这个字段。
 * 这是记录格式版本；0.3.0 线没有版本间迁移状态机（design §12.2），记录格式升级不影响任何接受判断。
 */
export const SCHEMA_VERSION = 2;

/** 插件运行数据目录名（相对 `$DSH_HOME`，design §8.5、§11.5）。 */
export const DATA_DIR_NAME = 'approve-for-me';
/**
 * 插件状态文件名：记录子会话 H4 身份（design §2.8、§9.5），不含审查正文。
 * 旧线在同一文件里写过迁移接受条目（`dataSendingAccepted`/`acceptedChoices` 等）；新线不读、不改写、不删除
 * 这些条目（design §9.5 第 7 条、§12.4），文件名沿用以免两份状态文件并存。
 */
export const INSTALL_STATE_FILE = 'install-state.json';
/** 审查记录目录名（design §8.5）。 */
export const REVIEWS_DIR_NAME = 'reviews';

/** 启动守卫核对的宿主接口依赖（design §11.1）：版本与实体来源须同版同树。 */
export const GUARD_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-official-bundles',
  '@deepseek-ai/dsh-typert-protocol',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-permission-presets',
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
