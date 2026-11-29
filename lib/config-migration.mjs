/**
 * 配置迁移检测与状态文件（design §9.5、§9.5.1、§6.2）。
 *
 * 本模块只读取与检测，不改写用户配置：
 * - 列出旧版本证据：退役的送审保护字段曾启用、记录目录中存在无新 `schemaVersion` 的旧记录、
 *   状态文件记录过旧版本；
 * - 维护迁移状态文件：记录旧版本证据与接受记录（接受当前数据发送范围基线，来源与时间），不含审查正文；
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
 * 汇总旧版本证据（design §9.5.1）。
 * @param {object} options
 * @param {unknown} options.rawUserConfig - 原始用户层配置。
 * @param {object} [options.recordsScan] - {@link scanLegacyRecords} 结果；缺席时不检查记录目录。
 * @param {object} [options.stateRead] - {@link readMigrationState} 结果；缺席时不检查状态文件。
 * @returns {{present: boolean, items: Array<{kind: string, detail: string}>}}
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
  return { present: items.length > 0, items };
}

/**
 * 迁移状态判定（design §9.5.1）：有旧版本证据且没有接受当前数据发送范围基线 → `pending`。
 * 接受有两条等价路径，**任一精确等于当前基线即有效**：状态文件 `dataSendingAccepted`（设置页写入），
 * 或配置键 `migration.dataSendingAccepted`（部署配置）。另一方的旧基线/无效值只标“已忽略”，
 * 不构成冲突，也不把已接受的部署打回待确认。插件版本与需求基线只随记录保存供核对，不是有效条件。
 * @param {object} options
 * @param {object} options.evidence - {@link legacyEvidenceOf} 结果。
 * @param {object} [options.stateRead] - 状态文件读取结果。
 * @param {unknown} [options.dataSendingAccepted] - 配置键 `migration.dataSendingAccepted` 的值（非字符串按未接受）。
 * @param {string} [options.baseline] - 当前数据发送范围基线。
 * @returns {{pending: boolean, accepted: boolean, acceptedVia?: 'state-file' | 'config', acceptedFor?: object, ignored: {stateFile?: 'stale-baseline' | 'invalid' | 'corrupt', config?: 'stale-baseline' | 'invalid'}, values: {stateFile?: unknown, config?: unknown}, items: Array<object>}}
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
  return {
    pending: evidence.present === true && acceptedFor === undefined,
    accepted: acceptedFor !== undefined,
    acceptedVia: viaState ? 'state-file' : viaConfig ? 'config' : undefined,
    acceptedFor,
    ignored,
    values: { stateFile: stateValue, config: configValue },
    items: evidence.items ?? [],
  };
}

/**
 * 构造一条设置页接受记录（design §9.5.1）：保存当前数据发送范围基线、来源、时间，
 * 以及当时的插件版本与需求基线（仅供核对，不作为有效条件）。
 * @param {object} options
 * @param {string} [options.pluginVersion]
 * @param {string} [options.requirementsBaseline]
 * @param {string} [options.baseline]
 * @param {() => string} [options.now] - 时间戳函数。
 * @returns {object}
 */
export function acceptanceRecordOf({ pluginVersion, requirementsBaseline = REQUIREMENTS_BASELINE, baseline = DATA_SENDING_BASELINE, now = () => new Date().toISOString() } = {}) {
  return { dataSendingAccepted: baseline, source: 'settings', pluginVersion, requirementsBaseline, acceptedAt: now() };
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
  legacyEvidenceOf,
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
