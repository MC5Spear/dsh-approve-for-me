/**
 * 配置迁移检测与状态文件（design §9.5、§9.5.1、§6.2）。
 *
 * 本模块只读取与检测，不改写用户配置：
 * - 列出旧版本证据：退役的送审保护字段曾启用、记录目录中存在无新 `schemaVersion` 的旧记录、
 *   状态文件记录过旧版本，以及配置里逐项写明的旧资料或费用选择；
 * - 维护迁移状态文件：记录旧版本证据与接受记录（接受当前数据发送范围基线、逐项确认的不兼容选择、
 *   来源与时间），不含审查正文；
 * - 核对部署配置的逐项接受键 `migration.acceptedChoices`：只对已识别的不兼容选择按字段名生效，
 *   与状态文件的 `acceptedChoices` 任一命中即算该条已确认（design §9.5.1「两个接受入口」）；
 * - 为仍适用的旧字段提供兼容读取：`reviewer.byParentModel` 字典按 6.2 规则匹配父模型；
 * - 给出旧零值、正文采集与温度选择的保留说明，供设置页与升级说明引用。
 *
 * 数据发送变化的接受是否接管由 W6 决定；本模块只回答「是否处于迁移待确认」。
 * 文件读写经注入的 `fs` 子集（`existsSync`、`readFileSync`、`mkdirSync`、`writeFileSync`、`renameSync`、`readdirSync`），
 * 默认取 `node:fs`，便于离线测试用内存文件系统核对。
 * @module dsh-approve-for-me/config-migration
 */
import * as nodeFs from 'node:fs';
import { dirname, join } from 'node:path';
import { isRetiredPath, normalizeRuleProvider, parentModelRuleKey, retiredFieldsOf, unwrapVolatiles } from './config.js';
import { DATA_DIR_NAME, DATA_SENDING_BASELINE, MIGRATION_STATE_FILE, REQUIREMENTS_BASELINE, REVIEWS_DIR_NAME, SCHEMA_VERSION } from './core/constants.js';

/**
 * 迁移待确认时进入的状态名（design §9.5.1「迁移待确认」）。
 */
export const MIGRATION_PENDING = 'migration-pending';

/** 旧版本证据类别闭集。 */
export const LEGACY_EVIDENCE_KINDS = Object.freeze(['retired-protection-enabled', 'legacy-records', 'state-previous-version']);

/** 扫描旧记录时最多查看的会话文件数；超出部分不读，并标记 `truncated`。 */
export const LEGACY_RECORD_SCAN_MAX_FILES = 512;
/** 单个记录文件只读前若干字节判断 schemaVersion；超过即按「无新版本标记」处理并标记 `truncated`。 */
export const LEGACY_RECORD_HEAD_BYTES = 65536;

/** 显式旧选择的来源：只认配置里写明的值，缺省值不算用户选择。 */
export const LEGACY_CHOICE_SOURCE = 'config';

/**
 * 部署配置里逐项接受旧选择的键（design §9.5.1「两个接受入口」的部署配置一侧）：
 * `migration.acceptedChoices` 列出已接受其升级变化的旧选择字段名，与状态文件的 `acceptedChoices`
 * 同义——正如 `migration.dataSendingAccepted` 之于状态文件的 `dataSendingAccepted`。
 * 只接受字段名精确等于已识别不兼容选择的条目；一般资料发送同意（`dataSendingAccepted`）不覆盖这些项。
 */
export const LEGACY_CHOICE_ACCEPT_KEY = 'migration.acceptedChoices';

/**
 * 显式旧选择的效果码闭集。`preserved` 表示仍有效、不需要另行确认；其余各项都是不能等效承接的
 * 具体变化，客户端按需求原文取对应句。设置页不显示旧选择本身是否被识别以外的敏感清单正文。
 */
export const LEGACY_CHOICE_EFFECTS = Object.freeze([
  'preserved',
  'review-material-unmasked',
  'review-action-unmasked',
  'review-history-unmasked',
  'review-files-unmasked',
  'send-confirmation-removed',
  'custom-masking-removed',
  'history-switch-removed',
  'extra-directories-removed',
  'tool-results-readable',
  'capture-limit-removed',
  'data-limit-removed',
  'usage-limit-removed',
  'tool-round-limit-removed',
  'tool-deadline-removed',
  'authorization-cross-turn',
  'record-limit-removed',
  'tool-list-removed',
  'deny-patterns-removed',
]);

/** 旧二进制或计数上限：值为 0 表示旧上限关闭，新版同样不受该上限约束；正数才是被移除的限制。 */
const capChoice = (field, unit, effect) => Object.freeze({
  field,
  unit,
  effect,
  incompatible: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
});

/** 仍有效的旧选择：按原字段含义继续生效，不需要逐项确认。 */
const preservedChoice = (field, unit) => Object.freeze({ field, unit, effect: 'preserved', incompatible: () => false });

/** 显式旧选择识别表；顺序即设置页逐项显示的顺序。 */
const LEGACY_CHOICE_DEFS = Object.freeze([
  // 送审保护：旧值 true 表示当时要求插件先遮蔽；新版不再遮蔽，属于资料发送范围变化。
  { field: 'reviewProtection.enabled', unit: '', effect: 'review-material-unmasked', incompatible: (value) => value !== false },
  { field: 'reviewProtection.operation', unit: '', effect: 'review-action-unmasked', protection: true, incompatible: (value) => value === true },
  { field: 'reviewProtection.history', unit: '', effect: 'review-history-unmasked', protection: true, incompatible: (value) => value === true },
  { field: 'reviewProtection.local', unit: '', effect: 'review-files-unmasked', protection: true, incompatible: (value) => value === true },
  { field: 'reviewProtection.askOnFailure', unit: '', effect: 'send-confirmation-removed', protection: true, incompatible: (value) => value === true },
  {
    field: 'reviewProtection.patterns',
    unit: '条规则',
    effect: 'custom-masking-removed',
    protection: true,
    summary: 'count',
    incompatible: (value) => !(Array.isArray(value) && value.length === 0),
  },
  // 历史读取、额外目录与工具结果：旧值关掉了某类资料读取；新版按当前规则读取。
  { field: 'evidence.history.enabled', unit: '', effect: 'history-switch-removed', incompatible: (value) => value !== true },
  {
    field: 'evidence.local.extraDirectoriesByWorkspace',
    unit: '项',
    effect: 'extra-directories-removed',
    summary: 'count',
    incompatible: (value) => !(Array.isArray(value) && value.length === 0),
  },
  { field: 'context.includeToolResults', unit: '', effect: 'tool-results-readable', incompatible: (value) => value !== true },
  // 旧采集上限：正数才表示当时主动收窄；0 表示该旧上限关闭。
  capChoice('context.maxTranscriptBytes', '字节', 'capture-limit-removed'),
  capChoice('context.maxEntryBytes', '字节', 'capture-limit-removed'),
  capChoice('context.maxActionBytes', '字节', 'capture-limit-removed'),
  capChoice('context.maxEntries', '条', 'capture-limit-removed'),
  capChoice('context.trustedMaxEntries', '条', 'capture-limit-removed'),
  capChoice('context.trustedMaxBytes', '字节', 'capture-limit-removed'),
  capChoice('context.backfillMaxCalls', '次', 'capture-limit-removed'),
  capChoice('context.backfillMaxScanEvents', '个事件', 'capture-limit-removed'),
  capChoice('context.backfillMaxEntries', '条', 'capture-limit-removed'),
  capChoice('evidence.maxToolCalls', '次', 'data-limit-removed'),
  capChoice('evidence.maxCapturedEvents', '个事件', 'data-limit-removed'),
  capChoice('evidence.maxScannedEvents', '个事件', 'data-limit-removed'),
  capChoice('evidence.maxCapturedBytes', '字节', 'data-limit-removed'),
  capChoice('evidence.maxScannedBytes', '字节', 'data-limit-removed'),
  capChoice('evidence.maxDirectories', '个', 'data-limit-removed'),
  capChoice('evidence.maxFileCandidates', '个', 'data-limit-removed'),
  capChoice('evidence.maxResultBytes', '字节', 'data-limit-removed'),
  capChoice('evidence.maxReturnedBytes', '字节', 'data-limit-removed'),
  // 模型用量上限：旧值限制输入、输出或调用量；新版不再按这些旧值扣减或拒读。
  capChoice('evidence.maxModelCalls', '次', 'usage-limit-removed'),
  capChoice('evidence.maxModelInputBytes', '字节', 'usage-limit-removed'),
  capChoice('evidence.maxCumulativeModelInputBytes', '字节', 'usage-limit-removed'),
  capChoice('evidence.maxModelOutputBytes', '字节', 'usage-limit-removed'),
  capChoice('evidence.maxCumulativeModelOutputBytes', '字节', 'usage-limit-removed'),
  // 旧工具轮数与单工具时限：旧值曾限制调查范围，退役后调查轮数与模型用量都可能增加。
  // 旧单项时限为 0 表示“每次调用立即超时”，是比旧审查总时限更严的限制；0 与更严的正值都列出并要求确认，
  // 不小于总时限的旧值没有可承接的实际收窄，按保留项处理。旧轮数为 0 表示“零轮即失败”，同样要求确认。
  { field: 'reviewer.maxToolSteps', unit: '轮', effect: 'tool-round-limit-removed', incompatible: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 },
  {
    field: 'reviewer.toolTimeoutMs',
    unit: '毫秒',
    effect: 'tool-deadline-removed',
    incompatible: (value, context) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < (context?.timeoutMs ?? 180000),
  },
  // 持续授权：旧值 false 要求跨轮重新取得授权，新版按实际含义跨轮有效。
  { field: 'authorization.allowCrossTurn', unit: '', effect: 'authorization-cross-turn', incompatible: (value) => value !== true },
  // 旧记录行数上限只在本机已有旧记录时说明：新版不再限制磁盘保留，显式值仍可能影响列表显示。
  {
    field: 'ui.trace.maxRecords',
    unit: '条',
    effect: 'record-limit-removed',
    incompatible: (value, context) => context?.hasLegacyRecords === true && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  },
  // 退役的工具名单与用户文本拒绝规则（design §9.3、§9.5.1）：只有长度大于零的数组才列出并要求逐项确认，
  // 空数组、非数组与未设置都不列出；原值只给条数，不带工具名或规则正文。
  {
    field: 'tools',
    unit: '条',
    effect: 'tool-list-removed',
    summary: 'count',
    omitIfPreserved: true,
    incompatible: (value) => Array.isArray(value) && value.length > 0,
  },
  {
    field: 'denyPatterns',
    unit: '条',
    effect: 'deny-patterns-removed',
    summary: 'count',
    omitIfPreserved: true,
    incompatible: (value) => Array.isArray(value) && value.length > 0,
  },
  // 仍按原值生效的旧选择：显示为保留项，不要求确认。
  preservedChoice('reviewer.maxTokens', 'token'),
  preservedChoice('reviewer.timeoutMs', '毫秒'),
  preservedChoice('human.timeoutMs', '毫秒'),
  preservedChoice('concurrency.max', '个'),
  preservedChoice('concurrency.perSession', '个'),
  preservedChoice('concurrency.queueMax', '个'),
  preservedChoice('concurrency.queueTimeoutMs', '毫秒'),
  preservedChoice('ui.trace.capture', ''),
]);

/** 按点路径读取显式键；只认对象自身写有的键，缺省或继承值不算。 */
function explicitValueAt(plain, fieldPath) {
  const parts = fieldPath.split('.');
  let node = plain;
  for (const part of parts.slice(0, -1)) {
    if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, part)) return { present: false };
    node = node[part];
  }
  const last = parts.at(-1);
  if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, last)) return { present: false };
  return { present: true, value: node[last] };
}

/**
 * 逐项识别配置里显式写明的旧资料或费用选择（design §9.5.1「触发检测」）。
 *
 * 只认用户／部署配置里确实写有的键，不把 schema 缺省当成用户选择；每项给出原设置、原值、单位、
 * 来源与升级后效果码。`equivalent` 为 true 的项按原字段含义继续生效。`incompatible` 为 true
 * 的项再按范围区分：`scope='data-sending'` 属于原资料发送范围，接受数据发送基线即覆盖；
 * `scope='item'` 是基线之外的费用或资料变化，必须在状态文件里逐项确认。
 *
 * 敏感清单（`reviewProtection.patterns`）只返回条数并标 `redacted`，不把清单正文写进状态或 RPC；
 * 额外目录清单同样只返回条数。退役的旧工具名单与文本拒绝规则只在原值是**非空数组**时列出
 * （`omitIfPreserved`）：空数组、非数组与未设置都不写出，避免把默认值或坏类型当成一次用户选择。
 * @param {unknown} rawUserConfig - 原始用户层配置。
 * @param {{hasLegacyRecords?: boolean}} [options] - 旧记录扫描结果；只影响旧记录行数上限的判定。
 * @returns {Array<{field: string, value: unknown, unit: string, source: string, effect: string, scope: 'data-sending'|'item'|'preserved', equivalent: boolean, incompatible: boolean, redacted?: true}>}
 */
export function legacyChoicesOf(rawUserConfig, options = {}) {
  const plain = unwrapVolatiles(rawUserConfig ?? {});
  if (plain === null || typeof plain !== 'object' || Array.isArray(plain)) return [];
  const protectionSection = plain.reviewProtection;
  const protectionOn = protectionSection !== null && typeof protectionSection === 'object' && protectionSection.enabled !== false;
  const timeoutRead = explicitValueAt(plain, 'reviewer.timeoutMs');
  const context = {
    hasLegacyRecords: options.hasLegacyRecords === true,
    timeoutMs: timeoutRead.present === true && typeof timeoutRead.value === 'number' && Number.isFinite(timeoutRead.value)
      ? timeoutRead.value
      : 180000,
  };
  const choices = [];
  for (const def of LEGACY_CHOICE_DEFS) {
    const read = explicitValueAt(plain, def.field);
    if (read.present !== true) continue;
    const incompatible = def.protection === true && protectionOn !== true ? false : def.incompatible(read.value, context) === true;
    // 只在确有退役影响时列出：空数组、非数组与未设置不当作一次旧选择。
    if (def.omitIfPreserved === true && incompatible !== true) continue;
    const redacted = def.summary === 'count';
    const scope = incompatible !== true ? 'preserved' : def.protection === true || def.field === 'reviewProtection.enabled' ? 'data-sending' : 'item';
    choices.push({
      field: def.field,
      value: redacted ? (Array.isArray(read.value) ? read.value.length : 0) : read.value,
      unit: def.unit,
      source: LEGACY_CHOICE_SOURCE,
      effect: incompatible ? def.effect : 'preserved',
      scope,
      equivalent: incompatible !== true,
      incompatible,
      ...(redacted ? { redacted: true } : {}),
    });
  }
  return choices;
}

/**
 * 读取部署配置里逐项接受旧选择的键 {@link LEGACY_CHOICE_ACCEPT_KEY}（design §9.5.1 部署配置入口）。
 *
 * 只认非空字符串组成的数组：每一项都须是字段名，否则整表按无效处理、一项也不接受（不猜操作者意图，
 * 也不让坏值部分生效）。字段名是否对应已识别的不兼容旧选择由 {@link legacyEvidenceOf} 逐项核对，
 * 未知字段名不产生接受效果。该键只经宿主配置变更（重载）生效，与 `migration.dataSendingAccepted` 一致。
 * @param {unknown} rawUserConfig - 原始用户层配置（volatile 引用会被解包）。
 * @returns {{fields: string[], invalid: boolean}} `fields` 为有效字段名（去重、保持书写顺序）；`invalid` 表示键存在但不是字符串数组。
 */
export function deploymentAcceptanceOf(rawUserConfig) {
  const plain = unwrapVolatiles(rawUserConfig ?? {});
  const section = plain !== null && typeof plain === 'object' && !Array.isArray(plain) ? plain.migration : undefined;
  const value = section !== null && typeof section === 'object' && !Array.isArray(section)
    && Object.prototype.hasOwnProperty.call(section, 'acceptedChoices') ? section.acceptedChoices : undefined;
  if (value === undefined) return { fields: [], invalid: false };
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) return { fields: [], invalid: true };
  return { fields: [...new Set(value)], invalid: false };
}

/** 运行数据目录（design §8.5）。 */
export const dataDirOf = (dshHome) => join(dshHome, DATA_DIR_NAME);
/** 迁移状态文件路径。 */
export const migrationStatePathOf = (dshHome) => join(dataDirOf(dshHome), MIGRATION_STATE_FILE);
/** 审查记录目录路径。 */
export const reviewsDirOf = (dshHome) => join(dataDirOf(dshHome), REVIEWS_DIR_NAME);

/** 默认文件系统子集（`node:fs` 的同步接口）；测试可注入内存实现。 */
export const defaultFs = {
  existsSync: nodeFs.existsSync,
  readFileSync: nodeFs.readFileSync,
  mkdirSync: nodeFs.mkdirSync,
  writeFileSync: nodeFs.writeFileSync,
  renameSync: nodeFs.renameSync,
  readdirSync: nodeFs.readdirSync,
};

/**
 * 判断退役的送审保护字段是否「曾启用」（design §9.5.1）：分节内有实际字段且总开关不是显式 `false`。
 * schema 为退役分节材料化的空对象 `{}` 不是用户值，不算证据（否则 `fiber._config` 不可读、退回材料化入口值时
 * 会把全新安装误判为待确认）。只看旧值，不进入生效配置。
 * @param {unknown} rawUserConfig - 原始用户层配置（volatile 引用会被解包）。
 * @returns {boolean}
 */
export function retiredProtectionEnabled(rawUserConfig) {
  const plain = unwrapVolatiles(rawUserConfig ?? {});
  const section = plain?.reviewProtection;
  if (section === null || typeof section !== 'object') return false;
  if (Object.keys(section).length === 0) return false;
  return section.enabled !== false;
}

/**
 * 扫描记录目录，判断是否存在无新 `schemaVersion` 的旧记录（design §9.5.1）。
 * 逐文件只读前若干字节，解析到第一条带 `schemaVersion` 的行即可停止；损坏行跳过。
 * @param {object} fs
 * @param {string} dir - 记录目录。
 * @param {number} [schemaVersion] - 当前记录 schema 版本。
 * @returns {{legacyPresent: boolean, filesScanned: number, legacyFiles: string[], truncated: boolean, unreadable: string[]}}
 */
export function scanLegacyRecords(fs, dir, schemaVersion = SCHEMA_VERSION) {
  const result = { legacyPresent: false, filesScanned: 0, legacyFiles: [], truncated: false, unreadable: [] };
  if (typeof dir !== 'string' || !fs.existsSync(dir)) return result;
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    result.unreadable.push(dir);
    return result;
  }
  for (const name of names.slice(0, LEGACY_RECORD_SCAN_MAX_FILES)) {
    result.filesScanned += 1;
    let text;
    try {
      text = fs.readFileSync(join(dir, name), 'utf8');
    } catch {
      result.unreadable.push(name);
      continue;
    }
    const head = typeof text === 'string' ? text : String(text);
    if (head.length > LEGACY_RECORD_HEAD_BYTES) result.truncated = true;
    let sawCurrent = false;
    let sawAnyRecord = false;
    for (const line of head.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (record === null || typeof record !== 'object') continue;
      sawAnyRecord = true;
      if (record.schemaVersion === schemaVersion) {
        sawCurrent = true;
        break;
      }
    }
    if (sawAnyRecord && !sawCurrent) {
      result.legacyPresent = true;
      result.legacyFiles.push(name);
    }
  }
  if (names.length > LEGACY_RECORD_SCAN_MAX_FILES) result.truncated = true;
  return result;
}

/**
 * 读取迁移状态文件。文件缺失返回 `{exists: false}`；损坏返回 `{exists: true, corrupt: true}`，不覆盖原文件。
 * @param {object} fs
 * @param {string} path - 状态文件路径。
 * @returns {{exists: boolean, state?: object, corrupt?: boolean, error?: string}}
 */
export function readMigrationState(fs, path) {
  if (!fs.existsSync(path)) return { exists: false };
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    return { exists: true, corrupt: true, error: String(error?.message ?? error) };
  }
  try {
    const parsed = JSON.parse(typeof text === 'string' ? text : String(text));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, corrupt: true, error: '状态文件不是对象' };
    return { exists: true, state: parsed };
  } catch (error) {
    return { exists: true, corrupt: true, error: String(error?.message ?? error) };
  }
}

/**
 * 写入迁移状态文件：先写临时文件再改名，目录不存在时创建。写失败抛错，调用方只记录不阻断。
 * @param {object} fs
 * @param {string} path - 状态文件路径。
 * @param {object} state - 完整状态对象。
 * @returns {void}
 */
export function writeMigrationState(fs, path, state) {
  fs.mkdirSync(dirname(path), { recursive: true });
  const body = `${JSON.stringify({ ...state, schemaVersion: SCHEMA_VERSION }, null, 2)}\n`;
  const temp = `${path}.tmp`;
  fs.writeFileSync(temp, body, 'utf8');
  fs.renameSync(temp, path);
}

/**
 * 判断状态文件是否记录过旧版本：文件存在但 `schemaVersion` 不是当前值，或保存的接受基线
 * 不是当前发送范围基线（旧基线按“已忽略”处理，不构成接受）。
 * @param {object} readResult - {@link readMigrationState} 的结果。
 * @param {string} [baseline] - 当前数据发送范围基线。
 * @returns {boolean}
 */
export function stateRecordsPreviousVersion(readResult, baseline = DATA_SENDING_BASELINE) {
  if (readResult?.exists !== true || readResult.corrupt === true) return readResult?.exists === true;
  const state = readResult.state;
  if (state.schemaVersion !== SCHEMA_VERSION) return true;
  const accepted = acceptedBaselineOfState(state);
  if (accepted === undefined) return false;
  return accepted !== baseline;
}

/** 读取状态文件中保存的接受基线（顶层 `dataSendingAccepted`；兼容旧形态 `accepted.dataSendingAccepted`）。 */
function acceptedBaselineOfState(state) {
  if (state === null || state === undefined || typeof state !== 'object') return undefined;
  const direct = state.dataSendingAccepted;
  if (typeof direct === 'string') return direct;
  const nested = state.accepted?.dataSendingAccepted;
  return typeof nested === 'string' ? nested : undefined;
}

/**
 * 汇总旧版本证据（design §9.5.1）：三类历史证据，加上配置里逐项写明的旧资料或费用选择。
 *
 * 只有不兼容的显式选择才算「需要接受」的证据；等效保留的选择也随条目带出供设置页显示，
 * 但单独存在时不进入待确认（无旧选择的新安装不为此多一步确认）。
 *
 * 部署配置的逐项接受（{@link LEGACY_CHOICE_ACCEPT_KEY}）在这里核对到每个不兼容选择上：字段名被列出的
 * 条目带 `configAccepted: true`。接受事实随 `choices` 一起挂在携带条目上，生产装配只把 `items` 交给
 * 状态服务时仍能读到；键本身无效时另以 `configAcceptance.invalid` 标出，供状态判定记为「已忽略」。
 * @param {object} options
 * @param {unknown} options.rawUserConfig - 原始用户层配置。
 * @param {object} [options.recordsScan] - {@link scanLegacyRecords} 结果；缺席时不检查记录目录。
 * @param {object} [options.stateRead] - {@link readMigrationState} 结果；缺席时不检查状态文件。
 * @returns {{present: boolean, items: Array<{kind: string, detail: string}>, choices: Array<object>, configAcceptance: {fields: string[], invalid: boolean}}}
 */
export function legacyEvidenceOf({ rawUserConfig, recordsScan, stateRead } = {}) {
  const items = [];
  if (retiredProtectionEnabled(rawUserConfig)) {
    const fields = retiredFieldsOf(rawUserConfig).filter((entry) => entry.path.startsWith('reviewProtection.'));
    items.push({ kind: 'retired-protection-enabled', detail: fields.map((entry) => entry.path).join('、') || 'reviewProtection' });
  }
  if (recordsScan?.legacyPresent === true) {
    items.push({ kind: 'legacy-records', detail: `无新 schemaVersion 的旧记录 ${recordsScan.legacyFiles.length} 个文件` });
  }
  if (stateRead !== undefined && stateRecordsPreviousVersion(stateRead)) {
    items.push({ kind: 'state-previous-version', detail: stateRead.corrupt === true ? '状态文件损坏' : `schemaVersion=${String(stateRead.state?.schemaVersion)}` });
  }
  const configAcceptance = deploymentAcceptanceOf(rawUserConfig);
  const choices = legacyChoicesOf(rawUserConfig, { hasLegacyRecords: recordsScan?.legacyPresent === true })
    .map((choice) => ({ ...choice, configAccepted: choice.incompatible === true && configAcceptance.fields.includes(choice.field) }));
  if (choices.length > 0) {
    // 选择明细随证据条目交给探针，不再额外改变旧证据的类别集合：有旧证据时附在该条目上，
    // 只有选择、没有其它旧证据时才单独建一条携带条目。部署配置的接受事实随同附上。
    let carrier = items[0];
    if (carrier === undefined) {
      carrier = { kind: 'legacy-choice', detail: `显式旧选择 ${choices.length} 项` };
      items.push(carrier);
    }
    carrier.choices = choices;
    carrier.configAcceptance = configAcceptance;
  }
  const legacyItems = items.filter((item) => item.kind !== 'legacy-choice');
  return { present: legacyItems.length > 0 || choices.some((choice) => choice.incompatible === true), items, choices, configAcceptance };
}

/** 读取状态文件中已逐项确认的字段名（兼容字符串与 `{field}` 两种形态）。 */
function acceptedChoiceFieldsOfState(stateRead) {
  const raw = stateRead?.exists === true && stateRead.corrupt !== true ? stateRead.state?.acceptedChoices : undefined;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => (typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' && typeof entry.field === 'string' ? entry.field : undefined))
    .filter((field) => typeof field === 'string' && field.length > 0);
}

/**
 * 迁移状态判定（design §9.5.1）：有旧版本证据、或有不兼容的显式旧选择，且尚未逐项接受 → `pending`。
 *
 * 资料发送基线与逐项选择分开判断（需求 §5.3.1）：
 * - `dataSendingAccepted` 只代表接受原资料发送范围；状态文件或配置键任一精确等于当前基线即有效。
 * - 显式旧选择逐项判断；等效项自动保留，不兼容项必须逐项确认：状态文件 `acceptedChoices` 或部署配置
 *   `migration.acceptedChoices`（经 {@link legacyEvidenceOf} 标在条目的 `configAccepted` 上）列出字段名即算确认，
 *   两条入口任一命中即有效，另一条不命中不推翻。一般资料发送同意不能替代费用／资料变化的逐项确认，
 *   所以仅接受基线时 `pending` 仍为 true。
 * 另一方的旧基线/无效值只标“已忽略”，不构成冲突，也不把已接受的部署打回待确认。
 * @param {object} options
 * @param {object} options.evidence - {@link legacyEvidenceOf} 结果。
 * @param {object} [options.stateRead] - 状态文件读取结果。
 * @param {unknown} [options.dataSendingAccepted] - 配置键 `migration.dataSendingAccepted` 的值（非字符串按未接受）。
 * @param {string} [options.baseline] - 当前数据发送范围基线。
 * @returns {{pending: boolean, accepted: boolean, dataSendingAccepted: boolean, acceptedVia?: 'state-file' | 'config', acceptedFor?: object, ignored: {stateFile?: 'stale-baseline' | 'invalid' | 'corrupt', config?: 'stale-baseline' | 'invalid', configChoices?: 'invalid'}, values: {stateFile?: unknown, config?: unknown}, items: Array<object>, choices: Array<{acceptedVia: 'state-file' | 'config' | null}>, acceptedChoices: string[], configAcceptedChoices: string[], unconfirmed: string[], requiresConfirmation: boolean, triggering: boolean}}
 */
export function migrationStatusOf({ evidence, stateRead, dataSendingAccepted, baseline = DATA_SENDING_BASELINE }) {
  const stateReadable = stateRead?.exists === true && stateRead.corrupt !== true && stateRead.state !== null && typeof stateRead.state === 'object';
  const stateValue = stateReadable ? acceptedBaselineOfState(stateRead.state) : undefined;
  const configValue = typeof dataSendingAccepted === 'string' ? dataSendingAccepted : undefined;
  const viaState = typeof stateValue === 'string' && stateValue === baseline;
  const viaConfig = typeof configValue === 'string' && configValue.length > 0 && configValue === baseline;
  const acceptedFor = viaState
    ? { dataSendingAccepted: stateValue, source: stateRead.state.source ?? 'settings', pluginVersion: stateRead.state.pluginVersion, requirementsBaseline: stateRead.state.requirementsBaseline, acceptedAt: stateRead.state.acceptedAt }
    : viaConfig
      ? { dataSendingAccepted: configValue, source: 'config' }
      : undefined;
  const ignored = {};
  if (!viaState) {
    if (stateRead?.exists === true && stateRead.corrupt === true) ignored.stateFile = 'corrupt';
    else if (typeof stateValue === 'string' && stateValue.length > 0) ignored.stateFile = 'stale-baseline';
    else if (stateValue !== undefined) ignored.stateFile = 'invalid';
  }
  if (!viaConfig) {
    if (configValue !== undefined && configValue.length > 0) ignored.config = 'stale-baseline';
    else if (dataSendingAccepted !== undefined && dataSendingAccepted !== null && typeof dataSendingAccepted !== 'string') ignored.config = 'invalid';
  }
  const items = Array.isArray(evidence?.items) ? evidence.items : [];
  const choiceCarrier = items.find((item) => Array.isArray(item?.choices));
  const choices = (Array.isArray(evidence?.choices) ? evidence.choices : Array.isArray(choiceCarrier?.choices) ? choiceCarrier.choices : [])
    .map((choice) => ({ ...choice }));
  // 部署配置逐项接受键无效时一项也不接受，只记「已忽略」；有效条目已由证据核对到各 choice.configAccepted。
  const configAcceptance = evidence?.configAcceptance ?? choiceCarrier?.configAcceptance;
  if (configAcceptance?.invalid === true) ignored.configChoices = 'invalid';
  const acceptedChoices = acceptedChoiceFieldsOfState(stateRead);
  const sendingAccepted = viaState || viaConfig;
  const sendingVia = viaState ? 'state-file' : viaConfig ? 'config' : null;
  const choiceViews = choices.map((choice) => {
    const { configAccepted, ...rest } = choice;
    if (choice.incompatible !== true) return { ...rest, confirmed: true, acceptedVia: null };
    if (choice.scope === 'data-sending') return { ...rest, confirmed: sendingAccepted, acceptedVia: sendingVia };
    const viaStateFile = acceptedChoices.includes(choice.field);
    const viaDeployConfig = configAccepted === true;
    return {
      ...rest,
      confirmed: viaStateFile || viaDeployConfig,
      acceptedVia: viaStateFile ? 'state-file' : viaDeployConfig ? 'config' : null,
    };
  });
  // 经部署配置逐项接受的字段名（只含已识别的不兼容选择），与状态文件的 acceptedChoices 分列供回看来源。
  const configAcceptedChoices = choiceViews
    .filter((choice) => choice.incompatible === true && choice.scope !== 'data-sending' && choice.acceptedVia === 'config')
    .map((choice) => choice.field);
  // 原资料发送范围内的变化由资料发送接受统一覆盖；基线之外的费用／资料变化逐项确认。
  const unconfirmed = choiceViews
    .filter((choice) => choice.incompatible === true && choice.scope !== 'data-sending' && choice.confirmed !== true)
    .map((choice) => choice.field);
  const legacyItems = items.filter((item) => item.kind !== 'legacy-choice');
  const triggering = legacyItems.length > 0 || (items.length === 0 && evidence?.present === true) || choiceViews.some((choice) => choice.incompatible === true);
  const accepted = sendingAccepted && unconfirmed.length === 0;
  return {
    pending: triggering && !accepted,
    accepted,
    dataSendingAccepted: sendingAccepted,
    acceptedVia: viaState ? 'state-file' : viaConfig ? 'config' : undefined,
    acceptedFor,
    ignored,
    values: { stateFile: stateValue, config: configValue },
    items,
    choices: choiceViews,
    acceptedChoices,
    configAcceptedChoices,
    unconfirmed,
    requiresConfirmation: unconfirmed.length > 0,
    triggering,
  };
}

/**
 * 构造一条设置页接受记录（design §9.5.1）：保存当前数据发送范围基线、逐项确认的不兼容选择、
 * 来源、时间，以及当时的插件版本与需求基线（仅供核对，不作为有效条件）。
 *
 * `acceptedChoices` 只保存字段名，不保存旧值，避免把敏感清单正文写进状态文件；空列表不写入该键。
 * @param {object} options
 * @param {string} [options.pluginVersion]
 * @param {string} [options.requirementsBaseline]
 * @param {string} [options.baseline]
 * @param {string[]} [options.acceptedChoices] - 已逐项确认的旧选择字段名。
 * @param {() => string} [options.now] - 时间戳函数。
 * @returns {object}
 */
export function acceptanceRecordOf({ pluginVersion, requirementsBaseline = REQUIREMENTS_BASELINE, baseline = DATA_SENDING_BASELINE, acceptedChoices = [], now = () => new Date().toISOString() } = {}) {
  const fields = Array.isArray(acceptedChoices) ? [...new Set(acceptedChoices.filter((field) => typeof field === 'string' && field.length > 0))] : [];
  return {
    dataSendingAccepted: baseline,
    source: 'settings',
    pluginVersion,
    requirementsBaseline,
    acceptedAt: now(),
    ...(fields.length > 0 ? { acceptedChoices: fields } : {}),
  };
}

/**
 * 升级说明条目（design §5.3.1「旧配置迁移」）：仍适用的旧选择与零值含义，供设置页与升级说明引用。
 * 只读取、不改动这些值。
 * @param {unknown} rawUserConfig - 原始用户层配置。
 * @returns {Array<{path: string, note: string, preserved: boolean}>}
 */
export function migrationNotesOf(rawUserConfig) {
  const plain = unwrapVolatiles(rawUserConfig ?? {});
  const notes = [];
  const at = (path) => path.split('.').reduce((node, key) => (node === null || typeof node !== 'object' ? undefined : node[key]), plain);
  const present = (path) => {
    const parts = path.split('.');
    const parent = parts.slice(0, -1).reduce((node, key) => (node === null || typeof node !== 'object' ? undefined : node[key]), plain);
    return parent !== null && typeof parent === 'object' && Object.prototype.hasOwnProperty.call(parent, parts.at(-1));
  };
  for (const path of ['reviewer.timeoutMs', 'concurrency.queueTimeoutMs', 'human.timeoutMs', 'ui.trace.maxRecords', 'ui.trace.maxBytes', 'ui.trace.diskKeepSessions', 'ui.trace.diskMaxBytes', 'reviewer.maxTokens', 'concurrency.max', 'concurrency.perSession', 'concurrency.queueMax', 'audit.maxLineBytes', 'ui.injectMaxBytes']) {
    if (present(path) && at(path) === 0) notes.push({ path, note: '旧零值按原字段含义保留（立即到点／不裁剪／不限制），没有统一改为无限', preserved: true });
  }
  if (present('reviewer.temperature')) {
    notes.push({ path: 'reviewer.temperature', note: `显式温度按原值保留并发送（当前 ${String(at('reviewer.temperature'))}）`, preserved: true });
  }
  if (present('ui.trace.capture')) {
    notes.push({ path: 'ui.trace.capture', note: `正文采集档按原选择保留（当前 ${String(at('ui.trace.capture'))}）；送审脱敏退出不自动打开全文`, preserved: true });
  }
  for (const entry of retiredFieldsOf(plain)) {
    notes.push({ path: entry.path, note: entry.note, preserved: false });
  }
  return notes;
}

/**
 * 旧 `reviewer.byParentModel` 字典的兼容读取（design §6.2）：字典键按首个斜杠拆成
 * `provider/model`；父模型为 `provider/model`。返回按「provider+model 精确」优先、同 provider 通配其次、
 * 全局通配最后的全部命中，顺序稳定；无命中返回空数组。
 * @param {unknown} table - 字典原文。
 * @param {{provider: string, model: string}} parent - 父模型路由。
 * @returns {Array<{key: string, provider: string | null, model: string | null, value: unknown}>}
 */
export function byParentModelCompatOf(table, parent) {
  const plain = unwrapVolatiles(table ?? {});
  if (plain === null || typeof plain !== 'object') return [];
  const hits = [];
  for (const [key, value] of Object.entries(plain)) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (trimmed === '*') {
      hits.push({ rank: 2, key, provider: null, model: null, value });
      continue;
    }
    const slash = trimmed.indexOf('/');
    if (slash <= 0 || slash === trimmed.length - 1) continue;
    const provider = trimmed.slice(0, slash);
    const model = trimmed.slice(slash + 1);
    const rank = model === '*' ? 1 : 0;
    if (rank === 0 && (provider !== parent.provider || model !== parent.model)) continue;
    if (rank === 1 && provider !== parent.provider) continue;
    hits.push({ rank, key, provider, model: model === '*' ? null : model, value });
  }
  return hits
    .sort((a, b) => a.rank - b.rank)
    .map(({ rank, ...rest }) => rest);
}

export { isRetiredPath, normalizeRuleProvider, parentModelRuleKey, REQUIREMENTS_BASELINE, SCHEMA_VERSION };
export default {
  byParentModelCompatOf,
  dataDirOf,
  defaultFs,
  deploymentAcceptanceOf,
  legacyChoicesOf,
  legacyEvidenceOf,
  LEGACY_CHOICE_ACCEPT_KEY,
  LEGACY_CHOICE_EFFECTS,
  LEGACY_CHOICE_SOURCE,
  migrationNotesOf,
  migrationStatusOf,
  migrationStatePathOf,
  MIGRATION_PENDING,
  acceptanceRecordOf,
  readMigrationState,
  reviewsDirOf,
  scanLegacyRecords,
  stateRecordsPreviousVersion,
  writeMigrationState,
};
