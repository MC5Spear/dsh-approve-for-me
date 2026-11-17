/** 深度解包 volatile 引用（与归一层同判据，见 `lib/config.js`）。 */
import { resolve } from 'node:path';
import { unwrapVolatiles } from './config.js';

/**
 * dsh-approve-for-me — 旧配置兼容迁移层（design §6.1「兼容迁移」）。
 *
 * 新配置不自动重写用户层：本模块在**归一读取**时按 §6.1 迁移表把旧关闭意图与旧补取
 * 上限折算进 effective 配置，并给出值的来源（关闭原因、兼容上限、畸形值说明），供
 * 审查装配、预算抽取与设置页展示共用。输入是 `normalizeConfig` 的产物（默认已合并）
 * 与**raw 用户层**引用（design §6.1「用户覆盖来源」：生产实参是 `ctx.fiber._config`——
 * schema 默认只材料化在 `fiber.config`，不在 raw 层；键缺席＝无用户覆盖、在场＝显式值，
 * 按「字段是否存在」识别旧兼容覆盖，不用归一默认值猜显式配置——旧补取正数只在用户层
 * 确实写有该键时才作为兼容上限，字段缺席不材料化旧默认去钳住新默认）。raw 用户层的
 * volatile 叶子是 cosmokit 引用对象，读取前经 `unwrapVolatiles` 解包（与 `lib/config.js`
 * 归一层同判据）。本模块是纯读取层：不写任何文件，也不改用户 YAML。
 *
 * **缺 raw 层回退（§6.1）**：`user` 实参缺席（无 fiber、`_config` 缺席或与材料化配置
 * 同源的直测替身）时不把生效值冒充用户实参——旧补取**正数**兼容上限一律不启用（宁可不
 * 收窄新预算，不误钳）；零值关闭、`evidence.history.enabled=false`、`allowCrossTurn` 与
 * 额外目录行按归一值承接（这些值与归一默认可区分，只能来自显式写入）；记
 * `raw-layer-unavailable` 降级标记供审计与界面说明来源不可辨认。
 *
 * 与预算常量的关系（§3.6/§6.1）：`evidence.*` 预算 14 键的 schema 缺省与 `lib/budget.mjs`
 * 的 `BUDGET_CANDIDATES.limits` 取同一常量源；`reviewer.maxToolSteps` 的生效缺省单源则是
 * `APPROVED_REVIEWER_DEFAULTS.maxToolSteps`（budget.mjs 已批准缺省组，config.js 同源引用）——
 * **材料化值即生效值**，本层不再装填预算键（缺项在归一层即按 schema 缺省材料化，缺项不是不设上限）；
 * 非法值经装载 schema 与读取层复查拒绝（报错可见，不静默改默认）。旧键折算（旧兼容
 * 上限与新总界取较小值）在其后生效。
 *
 * 新字段默认：`evidence.history.enabled=true`、`authorization.allowCrossTurn=false`
 * （没有按旧持续授权文本自动迁移为 true 的路径）、`evidence.local.extraDirectoriesByWorkspace=[]`。
 * @module dsh-approve-for-me/config-migration
 */

/** §6.1 迁移表登记的旧补取三键（零值关闭历史；正数为共享历史兼容上限）。 */
export const LEGACY_BACKFILL_KEYS = Object.freeze(['backfillMaxCalls', 'backfillMaxScanEvents', 'backfillMaxEntries']);

/** 旧补取键 → 兼容上限承载的账本/接线项（§6.1「共享历史调用／扫描／返回事件」）。 */
const LEGACY_CAP_TARGETS = Object.freeze({
  backfillMaxCalls: 'maxToolCalls',
  backfillMaxScanEvents: 'maxScannedEvents',
});

/** 历史工具被主动关闭的原因闭集（§6.1 迁移表各行的关闭语义，优先级自上而下）。 */
export const HISTORY_CLOSED_REASONS = Object.freeze([
  'context.maxEntries=0',
  'context.trustedMaxEntries=0',
  'legacy-backfill-zero',
  'evidence.history.enabled=false',
]);

/**
 * 数值判定：非负安全整数。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否非负安全整数。
 */
const isCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * 读取原始层某节的键值（只认用户层确实写有该键的值）。
 * 原始用户层来自宿主 fiber 配置时，volatile 叶子是 cosmokit 引用对象（冻结的 `{ get }`），
 * 不解包则布尔／数值／数组判定全部失真（真机保存的跨轮开关读成非布尔、额外目录行读成
 * 非数组）——节对象与键值都经 `unwrapVolatiles` 取快照后判定，与归一层同判据。
 * @param {object} user - 原始用户层。
 * @param {string} section - 节名。
 * @param {string} key - 键名。
 * @returns {{present: boolean, value: unknown}} 在场性与原值（已解包）。
 */
function rawAt(user, section, key) {
  const group = unwrapVolatiles(user?.[section]);
  if (group === null || typeof group !== 'object' || Array.isArray(group)) return { present: false, value: undefined };
  const has = Object.prototype.hasOwnProperty.call(group, key);
  return { present: has, value: unwrapVolatiles(group[key]) };
}

/**
 * §6.1 迁移表：旧关闭意图判定。零值只在用户层写有该键（或归一层已折出 0——归一默认
 * 全为正数，0 只能来自显式写入）时成立；`evidence.history.enabled` 是最后一道开关，
 * 前述主动关闭均未命中时它才决定专用历史是否开放——显式关闭按 raw 层在场值判定，
 * 缺 raw 层时按归一值承接（归一默认 true，false 只能来自显式写入）。
 * @param {object} effective - 归一配置（`normalizeConfig` 产物）。
 * @param {object} [user] - raw 用户层（缺 raw 层回退按归一值）。
 * @returns {{closed: string[], enabled: boolean}} 命中的关闭原因（按优先序）与历史工具有效开关。
 */
export function historyClosureOf(effective, user) {
  const closed = [];
  if (effective?.context?.maxEntries === 0) closed.push('context.maxEntries=0');
  if (effective?.context?.trustedMaxEntries === 0) closed.push('context.trustedMaxEntries=0');
  const zeroKeys = LEGACY_BACKFILL_KEYS.filter((key) => {
    const raw = rawAt(user, 'context', key);
    return raw.value === 0 || (raw.present !== true && effective?.context?.[key] === 0);
  });
  if (zeroKeys.length > 0) closed.push('legacy-backfill-zero');
  const rawHistory = rawAt(user, 'evidence', 'history');
  const enabledRaw = rawHistory.value !== null && typeof rawHistory.value === 'object' && !Array.isArray(rawHistory.value)
    ? rawHistory.value.enabled
    : undefined;
  const explicitOff = enabledRaw === false
    || (rawHistory.present !== true && effective?.evidence?.history?.enabled === false);
  if (closed.length === 0 && explicitOff) closed.push('evidence.history.enabled=false');
  return { closed, enabled: closed.length === 0 };
}

/**
 * 旧补取正数的兼容上限（§6.1）：只认用户层写有的正数；调用与扫描折进 `evidence.*`
 * 预算键（与新总界取较小值），返回事件无对应账本项、由历史装配层按请求计数执行。
 * @param {object} user - 原始用户层。
 * @returns {{calls?: number, scannedEvents?: number, returnedEntries?: number}} 兼容上限（缺项不设界）。
 */
export function legacyHistoryCapsOf(user) {
  const caps = {};
  const read = (key) => {
    const raw = rawAt(user, 'context', key);
    return raw.present === true && isCount(raw.value) && raw.value > 0 ? raw.value : undefined;
  };
  const calls = read('backfillMaxCalls');
  const scannedEvents = read('backfillMaxScanEvents');
  const returnedEntries = read('backfillMaxEntries');
  if (calls !== undefined) caps.calls = calls;
  if (scannedEvents !== undefined) caps.scannedEvents = scannedEvents;
  if (returnedEntries !== undefined) caps.returnedEntries = returnedEntries;
  return caps;
}

/**
 * 额外取证目录行归一（§6.1）：每行明确 workspace 与 directories；workspace 非绝对、
 * workspace 重复（按规范身份键——同一工作区不同 Windows 拼写视为重复）、workspace 缺失、
 * 字段非字符串或目录非绝对路径的行不能作为可用授权（合法行照常生效），原因逐行保留供
 * 设置页展示——错误草稿不静默丢弃，也不混入生效集合；无效行不占工作区槽位，同工作区的
 * 后续合法行仍可生效。
 * @param {unknown} raw - `evidence.local.extraDirectoriesByWorkspace` 原值。
 * @returns {{rows: {workspace: string, directories: string[]}[], issues: {index: number, reason: string}[]}}
 *   可用行与问题行。
 */
export function normalizeExtraDirectories(raw) {
  const rows = [];
  const issues = [];
  if (raw === undefined || raw === null) return { rows, issues };
  if (Array.isArray(raw) !== true) return { rows, issues: [{ index: -1, reason: 'not-an-array' }] };
  const seen = new Set();
  raw.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push({ index, reason: 'not-an-object' });
      return;
    }
    const workspaceRaw = entry.workspace;
    if (workspaceRaw === undefined || workspaceRaw === null ||
        (typeof workspaceRaw === 'string' && workspaceRaw.trim().length === 0)) {
      issues.push({ index, reason: 'workspace-missing' });
      return;
    }
    if (typeof workspaceRaw !== 'string') {
      issues.push({ index, reason: 'workspace-invalid' });
      return;
    }
    const workspace = workspaceRaw.trim();
    if (isAbsoluteLike(workspace) !== true) {
      issues.push({ index, reason: 'workspace-not-absolute' });
      return;
    }
    // 判重按规范身份键（§6.1/§3.4）：同一工作区不同 Windows 拼写（大小写、正反斜杠、
    // 尾分隔符）视为重复，按行拒绝并留痕，不静默择一保留。
    if (seen.has(extraWorkspaceKey(workspace))) {
      issues.push({ index, reason: 'workspace-duplicate' });
      return;
    }
    const rawDirectories = Array.isArray(entry.directories) ? entry.directories : [];
    const directories = rawDirectories
      .filter((dir) => typeof dir === 'string' && dir.trim().length > 0)
      .map((dir) => dir.trim());
    const nonStringDir = rawDirectories.some((dir) => typeof dir !== 'string');
    const notAbsolute = directories.some((dir) => isAbsoluteLike(dir) !== true);
    // 槽位占用只认目录合法行：坏行不 add——同工作区的后续合法行不被挡成重复。
    if (nonStringDir || notAbsolute || directories.length === 0) {
      issues.push({
        index,
        reason: nonStringDir ? 'directory-invalid' : directories.length === 0 ? 'directories-empty' : 'directory-not-absolute',
      });
      return;
    }
    seen.add(extraWorkspaceKey(workspace));
    rows.push({ workspace, directories });
  });
  return { rows, issues };
}

/**
 * 绝对路径形态判定（平台常见三形态：Windows 盘符、UNC 与 POSIX 根）。
 * 目录真实解析与可用性核验在宿主侧执行；此处只做保存前的形态防线（§7.2）。
 * @param {string} text - 路径文本。
 * @returns {boolean} 是否绝对路径形态。
 */
export function isAbsoluteLike(text) {
  return /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text) || text.startsWith('/');
}

/**
 * 额外目录工作区的规范身份键（§6.1/§3.4）：与运行匹配 `lib/local-evidence.js` 的
 * `containmentKey` 同判定语义——`node:path` 的 `resolve` 词法归一（`.`／`..` 折叠、
 * 正斜杠归一）后小写折叠、剥尾分隔符（盘根保留单分隔符）。客户端行级、读取归一与
 * 写前钩子三层与运行匹配共用本键：同一工作区不同 Windows 拼写判为重复；词法层不可
 * 核验的别名（联结点、符号链接、短名、subst）不由此猜同一或不同，对象同一性由首次
 * 取证的句柄核验。浏览器客户端无 node:path，在 client.js 以同语义词法复刻
 * （`edirWorkspaceKey`），测试断言两侧对同一输入集产出相同键。
 * @param {string} pathText - 工作区路径文本。
 * @returns {string} 规范身份键。
 */
export function extraWorkspaceKey(pathText) {
  const normalized = resolve(String(pathText)).replaceAll('/', '\\').toLowerCase();
  if (/^[a-z]:\\?$/u.test(normalized)) return normalized.endsWith('\\') ? normalized : `${normalized}\\`;
  return normalized.replace(/\\+$/u, '');
}

/**
 * 兼容迁移主入口：折算 §6.1 迁移表，产出带 `evidence`／`authorization` 分节与
 * `migration` 来源块的 effective 配置。畸形新键不静默钳制：按字段默认继续，并把
 * 原始非法值记入 `migration.notes`（可见、可回读）。
 * @param {object} effective - `normalizeConfig` 产物。
 * @param {object} [user] - raw 用户层（§6.1「用户覆盖来源」：生产实参 `ctx.fiber._config`）。
 *   缺席＝缺 raw 层回退——不把生效值冒充用户实参：旧补取正数兼容上限一律不启用，
 *   零值关闭与显式布尔按归一值承接，记 `raw-layer-unavailable` 降级标记。
 * @returns {object} 迁移后的 effective 配置（新对象；不改入参）。
 */
export function applyConfigMigration(effective, user = undefined) {
  const notes = [];
  const base = effective ?? {};
  // 缺 raw 层判定（§6.1）：user 缺席或 null 即回退；绝不把 effective 当 user 传入。
  const rawAvailable = user !== undefined && user !== null;
  const degraded = rawAvailable ? [] : ['raw-layer-unavailable'];
  const closure = historyClosureOf(base, user);
  const rawHistory = rawAt(user, 'evidence', 'history').value;
  const rawEnabled = rawHistory !== null && typeof rawHistory === 'object' && !Array.isArray(rawHistory)
    ? rawHistory.enabled
    : undefined;
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    notes.push(`evidence.history.enabled=${JSON.stringify(rawEnabled)}`);
  }
  const evidenceIn = base.evidence ?? {};
  const evidence = { ...evidenceIn };
  evidence.history = { ...(evidenceIn.history ?? {}), enabled: closure.enabled };
  // 额外目录行的重校验源（§6.1）：raw 层在场按 raw 值；缺 raw 层按归一行承接（直测替身
  // 形态下材料化层即用户层同一对象，行集合等价；生产路径 raw 层恒在场）。
  const extraSource = rawAvailable
    ? rawAt(user, 'evidence', 'local').value?.extraDirectoriesByWorkspace
    : evidenceIn.local?.extraDirectoriesByWorkspace;
  const extra = normalizeExtraDirectories(extraSource);
  for (const issue of extra.issues) notes.push(`evidence.local.extraDirectoriesByWorkspace[${issue.index}]:${issue.reason}`);
  evidence.local = { ...(evidenceIn.local ?? {}), extraDirectoriesByWorkspace: extra.rows };

  // §3.6 预算 14 键与 `reviewer.maxToolSteps`：schema 缺省已与 `BUDGET_CANDIDATES` 取同一
  // 常量源（见 lib/config.js）——材料化值即生效值，本层不再装填预算键（显式值经 schema 进
  // 材料化层；缺项由 schema 缺省设界，缺项不是不设上限）。非法值不回退候选：装载经宿主
  // `resolveConfig` 整包拒绝，volatile 原地写入由读取层 `NAT_BOUND_FIELDS` 复查拒绝——
  // 报错可见，不静默改成默认值（§6.1）。旧键折算（兼容上限与新总界取较小值）在其后继续生效。

  // 旧补取兼容上限折进预算键：只在用户层显式写有正数时启用，与新总界取较小值；
  // 字段缺席不材料化旧默认（§6.1），返回事件上限交给历史装配层按请求执行。
  const caps = legacyHistoryCapsOf(user);
  if (caps.calls !== undefined) {
    evidence.maxToolCalls = isCount(evidence.maxToolCalls) ? Math.min(evidence.maxToolCalls, caps.calls) : caps.calls;
  }
  if (caps.scannedEvents !== undefined) {
    evidence.maxScannedEvents = isCount(evidence.maxScannedEvents)
      ? Math.min(evidence.maxScannedEvents, caps.scannedEvents)
      : caps.scannedEvents;
  }

  // 跨轮开关（§6.1）：raw 层在场按在场值判定（显式 true 才开，非布尔记 notes）；
  // 缺 raw 层按归一值承接——归一默认 false，true 只能来自显式写入。
  const rawAuth = rawAt(user, 'authorization', 'allowCrossTurn');
  if (rawAvailable && rawAuth.value !== undefined && typeof rawAuth.value !== 'boolean') {
    notes.push(`authorization.allowCrossTurn=${JSON.stringify(rawAuth.value)}`);
  }
  const authorization = { ...(base.authorization ?? {}), allowCrossTurn: rawAvailable ? rawAuth.value === true : base.authorization?.allowCrossTurn === true };

  return {
    ...base,
    evidence,
    authorization,
    migration: {
      historyClosedReasons: closure.closed,
      // §8.2 状态词：旧补取零值迁移为历史关闭（即使新 enabled=true 也保持关闭，直到用户清除旧覆盖）；
      // raw-layer-unavailable＝缺 raw 用户层（§6.1），来源不可辨认的保守回退供审计与界面说明。
      degradedMarkers: closure.closed.includes('legacy-backfill-zero')
        ? [...degraded, 'legacy-history-disabled']
        : degraded,
      legacyHistoryCaps: caps,
      extraDirectoryIssues: extra.issues,
      notes,
    },
  };
}

export default applyConfigMigration;
