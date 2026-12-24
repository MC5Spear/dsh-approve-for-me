/**
 * dsh-approve-for-me — 会话级选择的文件载体（design §6.2）。
 *
 * 会话级选择存在 `$DSH_HOME/approve-for-me/session-models.json`，不写会话日志：
 * 宿主持久化读路径拒绝日志里的未知事件类型（`dsh-session-persistence/lib/index.js:184`，
 * 除非 `ignorable: true`），写入事件会让该会话在重启后无法恢复（design §6.2／§8.5，不写会话事件）。
 * 容量策略（会话选择存储容量／requirements §5.1「存储压力下保留已有选择并说明不能保存的新选择」）：
 * 条目数达到上限时**明确拒存新会话条目**（`write` 返回 `false` 并经 `lastWriteIssue` 报
 * `capacity-full`），不按更新时间淘汰、也不检查会话是否仍有效——有效会话的显式选择不因
 * 另一会话新增选择而静默失效；更新已有条目恒允许。清除即删除条目，不写入 `{model: null}`
 * 空值，也不占名额；腾出容量后新会话条目恢复可存。
 *
 * 读取返回五态（design §6.2）：`none`（文件不存在或该会话没有条目）、`set`（该会话有合法选择）、
 * `unreadable`（文件存在但读不到）、`damaged`（文件可解析但该会话条目损坏）、`corrupt`（整文件
 * 损坏）。`damaged` 只落在已确认受影响的会话上，文件里别的坏条目不会让本会话变成损坏。
 * 读取按空表呈现的部分只用于不阻断审批的展示；写路径一律绕过读缓存、按当前磁盘字节复检。
 *
 * 备份重建不丢提示（ISS-672）：部分损坏的文件在备份后按合法条目重建，坏条目的键写进重建文件的顶层
 * `lost`；这些会话继续读到 `damaged` 与重选提示，直到该会话被显式写入或清除。整文件损坏时无从得知受影响
 * 会话，不登记丢失键（读态本来就是 `corrupt`，保存其他会话后整文件已重建）。
 *
 * 保存前备份（requirements §5.1）：只要读态是 `corrupt` 或 `damaged`，写或清除前先把原文件
 * 当前磁盘字节完整备份到同目录 `session-models-backups/`（带时间戳命名、保留最近 3 份、回读
 * 核对）；备份失败拒绝本次写入、原文件保持原样。备份成功后整文件损坏从空表重建，部分损坏
 * 保留合法条目、只去掉坏条目。备份文件只给用户看，不交给模型。
 * 写路径区分「文件尚不存在」与「读失败」——读失败未恢复时保守拒绝写入，不以空表为底本覆盖原表。
 * @module dsh-approve-for-me/session-store
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 读缓存的存活时间（毫秒）；写入成功后缓存立即刷新，读一致不依赖它。 */
export const READ_TTL_MS = 1000;

/** 条目上限的默认值（design §6.2）。 */
export const MAX_ENTRIES = 200;

/** 损坏备份的保留份数（requirements §5.1：不能无限积累）。 */
export const BACKUP_KEEP = 3;

/** 备份文件名（不含目录）：`session-models.corrupt-`＋本地毫秒时间戳＋两位零填充序号＋`.json`。 */
const BACKUP_NAME = /^session-models\.corrupt-\d{8}T\d{9}(-\d{2})?\.json$/u;

/**
 * 归一化会话 id：去掉单层 `session-` 前缀，`session-<uuid>` 与 `<uuid>` 两种形态指向同一条目（design §6.2）。
 * @param {unknown} sessionId - 会话 id。
 * @returns {string | undefined} 归一化后的键；空值返回 `undefined`。
 */
function keyOf(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  const text = sessionId.trim();
  if (text.length === 0) return undefined;
  const prefix = 'session-';
  return text.startsWith(prefix) && text.length > prefix.length ? text.slice(prefix.length) : text;
}

/**
 * 校验并归一化一个条目；非法条目（含缺失、空串、`model: null`）返回 `undefined`，由调用方记为损坏键。
 * @param {unknown} value - 文件里的条目值。
 * @returns {{model: string, effort: string, updatedAt: number} | undefined} 条目。
 */
function entryOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (typeof value.model !== 'string' || value.model.trim().length === 0) return undefined;
  return {
    model: value.model.trim(),
    effort: typeof value.effort === 'string' ? value.effort.trim() : '',
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  };
}

/**
 * 解析文件文本；整体不合法（含空文本与带 BOM，JSON.parse 都不接受）标记整文件损坏并按空表承接；
 * 非法条目逐个跳过并记入损坏键，不牵连合法项（design §6.2／requirements §5.1）。
 * 顶层 `lost` 是备份重建时记下的损坏键（ISS-672）：重建后的文件已没有这些坏条目，但受影响会话仍要读到
 * `damaged` 与重选提示，直到该会话被显式写入。容错读取：不是字符串数组就按空处理。
 * @param {string} text - 文件内容。
 * @returns {{entries: Record<string, {model: string, effort: string, updatedAt: number}>, damagedKeys: string[], lost: string[], lostAll: boolean, recovered: string[], corrupt: boolean}}
 *   条目表、损坏键、重建时留下的丢失键、整文件损坏后的全局重选标记与已显式重选的键、整文件损坏标记。
 */
function parseTable(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], corrupt: true };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], corrupt: true };
  if (parsed.version !== 1) return { entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], corrupt: true };
  const raw = parsed.entries;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], corrupt: true };
  const entries = {};
  const damagedKeys = [];
  for (const [key, value] of Object.entries(raw)) {
    // 旧版用 `{model: null}` 记录“清除选择”；升级时按没有选择处理并跳过，不算损坏，下次写入自然清掉。
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.model === null) continue;
    const entry = entryOf(value);
    if (entry !== undefined) entries[key] = entry;
    else damagedKeys.push(key);
  }
  const lost = Array.isArray(parsed.lost) ? parsed.lost.filter((key) => typeof key === 'string' && key.length > 0 && !Object.hasOwn(entries, key)) : [];
  // 整文件损坏重建后无从知道原来有哪些会话，`lostAll` 让没有健康条目的会话继续提示重选；
  // `recovered` 记录已显式重选/清除的会话，避免重建后每个新会话永久被当成损坏。
  const recovered = Array.isArray(parsed.recovered) ? parsed.recovered.filter((key) => typeof key === 'string' && key.length > 0) : [];
  return { entries, damagedKeys, lost, lostAll: parsed.lostAll === true, recovered, corrupt: false };
}

/** 错误摘要：带错误码（文件系统错误可按码辨认）与消息，供审计与测试断言。 */
const describe = (error) =>
  error instanceof Error
    ? `${error.code !== undefined ? `${error.code}: ` : ''}${error.message}`
    : String(error);

/** 空表读取结果。 */
const emptyFresh = () => ({ entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], unreadable: false, corrupt: false });

/** 去重排序的键集合。 */
const sortedKeys = (keys) => [...new Set(keys)].sort();

/**
 * 创建会话级选择的文件载体。
 * @param {object} options - 选项。
 * @param {string} options.file - 载体文件路径。
 * @param {number} [options.max] - 条目上限，默认 200。
 * @param {() => number} [options.now] - 时间源（毫秒），默认 `Date.now`。
 * @param {(issue: {event: string, error: string, file?: string}) => void} [options.onIssue] - 非阻断
 *   异常回调（备份保留清点删除失败等；备份失败本身经 `lastWriteIssue` 交写入口拒写，不走此回调）。
 * @returns {object} 存储实例：`read` / `write` / `clear` / `all` / `corrupt` / `lastWriteIssue` / `lastBackupFile`。
 */
export function createSessionStore({ file, max = MAX_ENTRIES, now = Date.now, onIssue } = {}) {
  const path = typeof file === 'string' && file.length > 0 ? file : undefined;
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_ENTRIES;
  const backupDir = path === undefined ? undefined : join(dirname(path), 'session-models-backups');
  /** 最近一次读取的原始事实：`{at, entries, damagedKeys, unreadable, corrupt}`。 */
  let cache;
  let writeIssue;
  let lastBackup;
  let lastBackupKind;

  /**
   * 读原始字节（备份与复检都用字节，不做编码解释）。
   * @returns {{bytes?: Buffer, error?: unknown}} 读到的字节或错误。
   */
  function readRaw() {
    try {
      return { bytes: readFileSync(path) };
    } catch (error) {
      return { error };
    }
  }

  /**
   * 真读一次文件：ENOENT 按没有文件，解析失败按整文件损坏，其他读失败标记不可读。
   * @returns {{entries: Record<string, object>, damagedKeys: string[], unreadable: boolean, corrupt: boolean}}
   */
  function readFresh() {
    const raw = readRaw();
    if (raw.error !== undefined) {
      if (raw.error?.code !== 'ENOENT') return { entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], unreadable: true, corrupt: false };
      return emptyFresh();
    }
    const table = parseTable(raw.bytes.toString('utf8'));
    return { entries: table.entries, damagedKeys: table.damagedKeys, lost: table.lost, lostAll: table.lostAll, recovered: table.recovered, unreadable: false, corrupt: table.corrupt };
  }

  /** 取读取事实；`READ_TTL_MS` 内复用缓存。 */
  function freshNow() {
    if (path === undefined) return emptyFresh();
    const at = now();
    if (cache !== undefined && at - cache.at < READ_TTL_MS) return cache;
    cache = { at, ...readFresh() };
    return cache;
  }

  /** 把一次写入后的已知健康表登记进缓存，避免写入后仍靠 TTL 等待；`lost` 是重建后仍需提示重选的键。 */
  function cacheHealthy(entries, lost = [], lostAll = false, recovered = []) {
    cache = { at: now(), entries, damagedKeys: [], lost: [...lost], lostAll, recovered: [...recovered], unreadable: false, corrupt: false };
  }

  /**
   * 写前核实（design §6.2／requirements §5.1）：一律绕过读缓存、按当前磁盘字节复检。文件已不存在→
   * 空表底本（不算损坏、不备份）；字节可解析且没有坏条目→按当前表续写、不备份；整文件损坏或
   * 部分条目损坏→先逐字节备份，备份成功给有效底本（整文件损坏为空表，部分损坏保留合法条目），
   * 备份失败记 `writeIssue` 交调用方拒写；其他读失败→保守拒绝（不洗白缓存）。
   * 备份时记下损坏键（ISS-672）：重建后的文件顶层写 `lost`，这些会话继续读到 `damaged`，直到被显式写入。
   * @returns {{entries: Record<string, object>, damagedKeys: string[], lost: string[], unreadable: boolean, corrupt: boolean, backupFile?: string, backupKind?: 'corrupt'|'damaged'} | undefined}
   *   核实后的底本；读失败未恢复或备份失败时 `undefined`（后者原因已记入 `writeIssue`）。
   */
  function verifyForWrite() {
    const at = now();
    const raw = readRaw();
    if (raw.error !== undefined) {
      if (raw.error?.code !== 'ENOENT') {
        // 读失败未恢复：缓存标记不可读，后续写继续拒绝（每次写各重读一次，不刷节流）。
        cache = { at, entries: {}, damagedKeys: [], lost: [], lostAll: false, recovered: [], unreadable: true, corrupt: false };
        return undefined;
      }
      return emptyFresh();
    }
    const table = parseTable(raw.bytes.toString('utf8'));
    if (table.corrupt !== true && table.damagedKeys.length === 0) {
      return { entries: table.entries, damagedKeys: [], lost: table.lost, lostAll: table.lostAll, recovered: table.recovered, unreadable: false, corrupt: false };
    }
    const backup = backupCorruptBytes(raw.bytes, at);
    if (backup.ok !== true) {
      writeIssue = { issue: 'backup-failed', error: backup.error };
      return undefined;
    }
    return {
      entries: table.corrupt === true ? {} : table.entries,
      damagedKeys: [],
      // 整文件损坏时无从得知受影响会话，只有部分损坏才登记具体丢失键；整文件损坏用持久 `lostAll`
      // 让所有尚无健康条目的会话 fail-closed 并提示重选，其他会话保存/重启都不清除。
      lost: table.corrupt === true ? [] : sortedKeys([...table.lost, ...table.damagedKeys]),
      lostAll: table.corrupt === true,
      recovered: table.corrupt === true ? [] : table.recovered,
      unreadable: false,
      corrupt: false,
      backupFile: backup.file,
      backupKind: table.corrupt === true ? 'corrupt' : 'damaged',
    };
  }

  /**
   * 备份损坏文件的原始字节（requirements §5.1）：同名毫秒冲突时追加两位零填充序号（字典序＝
   * 序号序）；临时文件＋rename 落盘，回读字节比对一致才算成功。
   * @param {Buffer} bytes - 损坏文件的原始字节。
   * @param {number} at - 时间源（毫秒），用于备份文件名。
   * @returns {{ok: true, file: string} | {ok: false, error: string}} 备份结果与文件名（不含目录）。
   */
  function backupCorruptBytes(bytes, at) {
    const stamp = (() => {
      const moment = new Date(at);
      const pair = (value, width) => String(value).padStart(width, '0');
      return `${moment.getFullYear()}${pair(moment.getMonth() + 1, 2)}${pair(moment.getDate(), 2)}T` +
        `${pair(moment.getHours(), 2)}${pair(moment.getMinutes(), 2)}${pair(moment.getSeconds(), 2)}${pair(moment.getMilliseconds(), 3)}`;
    })();
    try {
      mkdirSync(backupDir, { recursive: true });
    } catch (error) {
      return { ok: false, error: `备份目录不可创建：${describe(error)}` };
    }
    let name;
    {
      // 序号恒在名内且零填充：同一毫秒内字典序＝创建序（`-` 排在 `.` 前，省缺序号会让后建的
      // 备份排在更早），保留清点按文件名删最旧才不会删错。序号取「该毫秒现存最大值＋１」
      // 单调递增、不回收被清点删掉的旧名：按首个空位探测会在同一毫秒第 5 轮损坏重建起
      // 复用刚删的最旧名，新备份随即被同一次清点按字典序再删——最新损坏字节全丢、保留集
      // 永远停在最旧三份。单调取号使名字不复用，字典序恒＝创建序。
      let max = -1;
      try {
        const taken = new RegExp(`^session-models\\.corrupt-${stamp}-(\\d{2})\\.json$`, 'u');
        for (const entry of readdirSync(backupDir)) {
          const match = taken.exec(entry);
          if (match !== null) max = Math.max(max, Number(match[1]));
        }
      } catch {
        // 目录列举失败按无现存备份处理；真正的落盘问题由下方写入路径报错。
      }
      const sequence = max + 1;
      if (sequence > 99) return { ok: false, error: '同一毫秒的备份序号耗尽' };
      name = `session-models.corrupt-${stamp}-${String(sequence).padStart(2, '0')}.json`;
    }
    const target = join(backupDir, name);
    const temporary = `${target}.tmp`;
    try {
      writeFileSync(temporary, bytes);
      renameSync(temporary, target);
      if (readFileSync(target).equals(bytes) !== true) throw new Error('备份回读字节与原文件不一致');
      return { ok: true, file: name };
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // 临时文件可能不存在或被占位；清理失败不影响备份结果。
      }
      return { ok: false, error: describe(error) };
    }
  }

  /**
   * 备份保留清点：按文件名（毫秒时间戳＋两位序号）删最旧、保留最近 `BACKUP_KEEP` 份；崩溃残留
   * 的备份临时文件（`…json.tmp`）一并回收。本地时间标签在时钟回拨时可能失序，只影响保留集
   * 选择、不影响备份正确性（design §6.2 按此接受）。删除失败不阻断保存，经 `onIssue` 留痕。
   * @returns {void}
   */
  function pruneBackups() {
    let names;
    try {
      names = readdirSync(backupDir);
    } catch {
      return;
    }
    const backups = names.filter((name) => BACKUP_NAME.test(name)).sort();
    const stale = backups.slice(0, Math.max(0, backups.length - BACKUP_KEEP));
    const orphans = names.filter((name) => name.endsWith('.tmp') && BACKUP_NAME.test(name.slice(0, -4)));
    for (const name of [...stale, ...orphans]) {
      try {
        rmSync(join(backupDir, name), { force: true });
      } catch (error) {
        onIssue?.({ event: 'backup-retention-delete-failed', error: describe(error), file: name });
      }
    }
  }

  /**
   * 临时文件 + rename 原子替换；失败保留旧文件并返回 `false`。`lost` 非空时写进顶层，供重启后继续提示重选。
   * @param {Record<string, object>} entries - 完整条目表。
   * @param {string[]} [lost] - 备份重建时记下的损坏键。
   * @returns {boolean} 是否写入成功。
   */
  function persist(entries, lost = [], lostAll = false, recovered = []) {
    if (path === undefined) return false;
    const temporary = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temporary, JSON.stringify({
        version: 1,
        entries,
        ...(lost.length > 0 ? { lost } : {}),
        ...(lostAll ? { lostAll: true } : {}),
        ...(recovered.length > 0 ? { recovered } : {}),
      }), 'utf8');
      renameSync(temporary, path);
      return true;
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // 临时文件可能不存在，或被同名目录占位；清理失败不影响返回值。
      }
      return false;
    }
  }

  /**
   * 容量判定（会话选择存储容量）：新会话条目在表已满时拒存——不按 `updatedAt` 淘汰既有条目
   * （有效会话的显式选择不得因新增另一会话而失效）；更新已有条目不增加条目数，恒放行。
   * @param {Record<string, object>} entries - 复检后的底本条目表。
   * @param {string} key - 本次写入的归一化会话键。
   * @returns {boolean} 本次写入是否可容纳。
   */
  function fits(entries, key) {
    if (Object.hasOwn(entries, key)) return true;
    return Object.keys(entries).length < limit;
  }

  /** 完成一次有备份的写入登记：更新备份文件名、损坏类型并清点保留份数。 */
  function recordBackup(backupFile, backupKind) {
    if (typeof backupFile !== 'string' || backupFile.length === 0) return;
    lastBackup = backupFile;
    lastBackupKind = backupKind;
    pruneBackups();
  }

  return {
    /**
     * 读会话级选择状态（design §6.2）。
     * @param {string} sessionId - 会话 id。
     * @returns {{state: 'none'|'set'|'unreadable'|'corrupt'|'damaged', entry?: {model: string, effort: string}, damagedKeys?: string[], lostAll?: true}}
     *   读取状态；`set` 带条目副本，`damaged` 带本文件全部损坏键（已排序）；整文件损坏重建后仅因
     *   `lostAll` 推断为 damaged 时带 `lostAll: true`（并非本会话自己的损坏条目，供委派子代理按根状态判定）。
     *   其余状态不带条目。
     */
    read(sessionId) {
      const key = keyOf(sessionId);
      if (key === undefined || path === undefined) return { state: 'none' };
      const fresh = freshNow();
      if (fresh.unreadable === true) return { state: 'unreadable' };
      if (fresh.corrupt === true) return { state: 'corrupt' };
      // 备份重建后记在 `lost` 里的会话继续按损坏读（ISS-672）：提示重选不能因保存其他会话而消失。
      if (fresh.damagedKeys.includes(key) || (fresh.lost ?? []).includes(key)) {
        return { state: 'damaged', damagedKeys: sortedKeys([...fresh.damagedKeys, ...(fresh.lost ?? [])]) };
      }
      const entry = fresh.entries[key];
      // 整文件损坏重建后，还没有健康条目、也没有显式重选过的会话继续按 damaged 读取。
      // `lostAll: true` 标记这是全局待重选推断，不是本会话自己登记的损坏条目：委派子代理继承根时
      // 据此以根的恢复状态为准（根已显式重选/清除后的新子代理不被永久当成损坏，ISS-672）。
      if (entry === undefined && fresh.lostAll === true && !(fresh.recovered ?? []).includes(key)) {
        return { state: 'damaged', damagedKeys: [key], lostAll: true };
      }
      return entry === undefined ? { state: 'none' } : { state: 'set', entry: { model: entry.model, effort: entry.effort } };
    },

    /**
     * 写会话级选择（非空模型引用）；清除走 `clear`，写入 `model: null` 会被拒绝。
     * 写前一律绕过读缓存、按当前磁盘字节复检（design §6.2）：整文件或部分条目损坏时先备份原文件，
     * 再按有效底本保存（整文件损坏从空表重建，部分损坏保留合法条目）；备份失败拒绝写入并保留原文件。
     * 容量不足（会话选择存储容量）：表已满时新会话条目明确拒存（`lastWriteIssue` 报 `capacity-full`），
     * 不淘汰既有条目；更新已有条目恒允许。
     * @param {string} sessionId - 会话 id。
     * @param {string} model - 模型引用。
     * @param {string} [effort] - 档位；空串＝自动档位（不传档位，由 DSH 或模型服务按自身默认决定，不代选 low）。
     * @returns {boolean} 是否落盘成功；读失败未恢复、损坏备份失败或容量不足时保守拒绝并返回 `false`。
     */
    write(sessionId, model, effort = '') {
      const key = keyOf(sessionId);
      writeIssue = undefined;
      lastBackup = undefined;
      lastBackupKind = undefined;
      if (key === undefined || path === undefined) return false;
      if (typeof model !== 'string' || model.trim().length === 0) return false;
      const verified = verifyForWrite();
      if (verified === undefined) return false;
      const entries = { ...verified.entries };
      if (fits(entries, key) !== true) {
        // 容量不足：拒存新会话条目，已有选择保持原值（会话选择存储容量：不按更新时间淘汰他人）。
        writeIssue = { issue: 'capacity-full' };
        return false;
      }
      entries[key] = {
        model: model.trim(),
        effort: typeof effort === 'string' ? effort.trim() : '',
        updatedAt: now(),
      };
      // 显式写入即视为该会话已重选：从丢失键里移出，其余丢失键随文件保留；整文件损坏的全局标记
      // 只有在持久 `lostAll` 被清除时才失效，不能靠保存其他会话删除。
      const lost = (verified.lost ?? []).filter((item) => item !== key);
      const recovered = verified.lostAll === true
        ? sortedKeys([...(verified.recovered ?? []), key])
        : (verified.recovered ?? []);
      if (persist(entries, lost, verified.lostAll === true, recovered) !== true) return false;
      cacheHealthy(entries, lost, verified.lostAll === true, recovered);
      recordBackup(verified.backupFile, verified.backupKind);
      return true;
    },

    /**
     * 删除条目并落盘；载体整文件或部分损坏时先备份原文件，再按有效底本重建（删去坏条目与目标键），
     * 不写空值条目、不增加条目数。条目本就不存在且文件健康时不改写文件。
     * @param {string} sessionId - 会话 id。
     * @returns {boolean} 是否成功；条目本就不存在也返回 `true`；读失败未恢复或损坏备份失败时
     *   保守拒绝并返回 `false`。
     */
    clear(sessionId) {
      const key = keyOf(sessionId);
      writeIssue = undefined;
      lastBackup = undefined;
      lastBackupKind = undefined;
      if (key === undefined || path === undefined) return false;
      const verified = verifyForWrite();
      if (verified === undefined) return false;
      const entries = { ...verified.entries };
      const existed = Object.hasOwn(entries, key);
      if (existed) delete entries[key];
      const lost = (verified.lost ?? []).filter((item) => item !== key);
      const lostRemoved = lost.length !== (verified.lost ?? []).length;
      const recoveredBefore = verified.recovered ?? [];
      const recovered = verified.lostAll === true && !recoveredBefore.includes(key)
        ? sortedKeys([...recoveredBefore, key])
        : recoveredBefore;
      const recoveredUpdated = recovered.length !== recoveredBefore.length;
      const mustRewrite = verified.backupFile !== undefined || lostRemoved || recoveredUpdated;
      if ((existed || mustRewrite) && persist(entries, lost, verified.lostAll === true, recovered) !== true) return false;
      if (existed || mustRewrite) cacheHealthy(entries, lost, verified.lostAll === true, recovered);
      recordBackup(verified.backupFile, verified.backupKind);
      return true;
    },

    /**
     * 备份重建后仍需提示重选的会话键（ISS-672）：已排序；文件里的顶层 `lost` 与当前坏条目合并。
     * @returns {string[]} 丢失键。
     */
    lostSessions() {
      if (path === undefined) return [];
      const fresh = freshNow();
      return fresh.corrupt === true || fresh.unreadable === true ? [] : sortedKeys([...fresh.damagedKeys, ...(fresh.lost ?? [])]);
    },

    /**
     * 返回合法条目表副本（测试用）。
     * @returns {Record<string, {model: string, effort: string, updatedAt: number}>} 条目表。
     */
    all() {
      if (path === undefined) return {};
      const fresh = freshNow();
      return Object.fromEntries(Object.entries(fresh.entries).map(([key, entry]) => [key, { ...entry }]));
    },

    /**
     * 判断载体当前是否整文件损坏（design §6.2）。这是状态页的显式健康检查，必须绕过 1 秒读缓存：
     * 外部在缓存窗口内改写文件时，旧缓存不能继续掩盖损坏；检查同时刷新缓存，后续选择读取
     * 不再拿到损坏前的旧条目。部分条目损坏不算整文件损坏，由 `read` 的状态报告。
     * @returns {boolean} 整文件损坏时 `true`；文件不存在、正常、部分损坏或读失败时 `false`。
     */
    corrupt() {
      if (path === undefined) return false;
      const fresh = readFresh();
      cache = { at: now(), ...fresh };
      return fresh.corrupt === true;
    },

    /**
     * 最近一次写拒绝的原因（测试与桥接判错用）：损坏文件备份失败＝`issue: 'backup-failed'`
     * 带 `error` 摘要；容量不足拒存新会话条目＝`issue: 'capacity-full'`（不带 `error`）；
     * 成功或其他失败形态为 `undefined`。
     * @returns {{issue: string, error?: string} | undefined} 拒写原因。
     */
    lastWriteIssue() {
      return writeIssue === undefined ? undefined : { ...writeIssue };
    },

    /**
     * 最近一次成功写入若经历了「备份损坏文件后重建」，返回备份文件名（不含目录）；否则
     * `undefined`。每次写尝试开始时重置。
     * @returns {string | undefined} 备份文件名。
     */
    lastBackupFile() {
      return lastBackup;
    },

    /**
     * 最近一次成功写入经历的损坏文件类型：`corrupt`（整文件损坏，重建后其余会话选择需重设）或
     * `damaged`（部分条目损坏，合法条目保留）；没有备份重建时 `undefined`。每次写尝试开始时重置。
     * @returns {'corrupt'|'damaged'|undefined}
     */
    lastBackupKind() {
      return lastBackupKind;
    },
  };
}
