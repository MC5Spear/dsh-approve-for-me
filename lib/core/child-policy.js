/**
 * 委派子会话初始审批来源核实（design §2.8）：只从子会话**自有**日志判断 `approval/policy:never` 是否仍来自
 * 宿主创建时的委派，不把继承前缀、用户后来改回的 `never` 或来的来历不明 `ask` 当初始状态。
 *
 * 本模块只处理事件元数据（类型、来源、策略/预设/沙箱值），不保存事件正文；根上下文 `session/event`
 * 监听只在热路径记录本实例同步见到的控制事件（含实例 createdAt），供 `subagent/start` 同步判断：
 * 异步入口每次都重新观察并读取自有日志，不能仅凭内存线索充当唯一证据。
 */
import { isDelegatedSessionHeader, sameSessionInstance } from './session-kind.js';

export const CONTROL_EVENT_TYPES = Object.freeze(['approval/policy', 'sandbox/mode', 'permission/preset']);
const CONTROL_TYPES = new Set(CONTROL_EVENT_TYPES);

/** 覆盖依据缺失的稳定审计原因。 */
export const BASIS_MISSING_REASON = 'coverage-basis-missing: approval-policy-unverified';

function pickHeader(header) {
  if (header === null || typeof header !== 'object') return undefined;
  return {
    id: header.id,
    createdAt: header.createdAt,
    origin: header.origin,
    parentSession: header.parentSession,
    isSeeded: header.isSeeded,
    delegationDepth: header.delegationDepth,
  };
}

function pickControl(event) {
  const data = event?.data !== null && typeof event?.data === 'object' ? event.data : {};
  const safe = {};
  if (typeof data.policy === 'string') safe.policy = data.policy;
  if (typeof data.source === 'string') safe.source = data.source;
  if (typeof data.preset === 'string') safe.preset = data.preset;
  if (typeof data.mode === 'string') safe.mode = data.mode;
  return { type: event.type, data: safe };
}

/**
 * 从重放的自有事件提取控制事件，并记录它前面是否隔了非控制事件（用于判断初始建立事件是否紧邻）。
 * @param {Array<object>} events - 已确认全部位于继承前缀之外的自有事件，按日志顺序。
 * @returns {Array<{type: string, data: object, gapBefore: boolean}>}
 */
export function controlEventsOf(events) {
  const controls = [];
  if (!Array.isArray(events)) return controls;
  let previousControlIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || typeof event.type !== 'string' || !CONTROL_TYPES.has(event.type)) continue;
    controls.push({ ...pickControl(event), gapBefore: previousControlIndex >= 0 && index !== previousControlIndex + 1 });
    previousControlIndex = index;
  }
  return controls;
}

/**
 * 核对委派初始建立事件：
 * - 首项可为 `sandbox/mode`（必须 `source:'delegation'`），紧邻 `approval/policy`（`never`、`source:'delegation'`）；
 * - 其后只允许紧邻的一枚初始 `permission/preset`；
 * - 再有任何 `approval/policy`、`sandbox/mode`、`permission/preset` 事件（无论值改回什么）都使来源不再成立。
 * @param {Array<{type: string, data?: object, gapBefore?: boolean}>} controls
 * @returns {{verified: true} | {verified: false, reason: typeof BASIS_MISSING_REASON, detail: string}}
 */
export function verifyDelegationControls(controls) {
  const fail = (detail) => ({ verified: false, reason: BASIS_MISSING_REASON, detail });
  if (!Array.isArray(controls) || controls.length === 0) return fail('no-approval-policy-event');
  let index = 0;
  if (controls[0]?.type === 'sandbox/mode') {
    if (controls[0].data?.source !== 'delegation') return fail('initial-sandbox-source-not-delegation');
    if (controls.length < 2) return fail('missing-delegation-approval-policy');
    if (controls[1].gapBefore === true) return fail('initial-sandbox-approval-not-adjacent');
    index = 1;
  }
  const baseline = controls[index];
  if (baseline?.type !== 'approval/policy') return fail('missing-initial-delegation-approval');
  if (baseline.data?.policy !== 'never') return fail('initial-policy-not-never');
  if (baseline.data?.source !== 'delegation') return fail('initial-policy-source-not-delegation');
  let next = index + 1;
  if (next < controls.length) {
    const preset = controls[next];
    if (preset?.type !== 'permission/preset') return fail(`subsequent-${String(preset?.type ?? 'event')}`);
    if (preset.gapBefore === true) return fail('initial-preset-not-adjacent');
    next += 1;
  }
  if (next < controls.length) return fail(`subsequent-${String(controls[next]?.type ?? 'event')}`);
  return { verified: true };
}

/**
 * 热路径内存线索：只记录本实例同步见到的自有控制事件。实例创建时间/关系变化时旧线索作废；
 * 任何新控制事件都会进入序列，使后续核实失败（即使值改回 `never`/原沙箱）。
 * @returns {{record: Function, clueOf: Function, invalidateInstance: Function, clear: Function}}
 */
export function createChildPolicyMemory() {
  /** @type {Map<string, {header: object, controls: Array<object>, gapAfterLast: boolean}>} */
  const records = new Map();
  const sameRecordInstance = (record, header) => sameSessionInstance(record.header, pickHeader(header));
  const reset = (id, header) => {
    const record = { header: pickHeader(header), controls: [], gapAfterLast: false };
    records.set(id, record);
    return record;
  };
  const record = (session, event) => {
    try {
      const id = session?.id;
      const header = session?.header;
      if (typeof id !== 'string' || id.length === 0 || header === null || typeof header !== 'object' || !isDelegatedSessionHeader(header)) return;
      let owned = false;
      if (typeof session.isOwnSeq === 'function') {
        try { owned = session.isOwnSeq(event?.seq) === true; } catch { owned = false; }
      } else if (Number.isSafeInteger(session.inheritedEventCount) && Number.isSafeInteger(event?.seq)) {
        owned = event.seq >= session.inheritedEventCount;
      } else if (event?.seq === undefined) {
        // 旧夹具/旧宿主没有序号与 isOwnSeq：事件监听按本实例自有事件处理。
        owned = true;
      }
      if (!owned) return;
      let entry = records.get(id);
      if (entry === undefined || !sameRecordInstance(entry, header)) entry = reset(id, header);
      if (typeof event?.type !== 'string') return;
      if (!CONTROL_TYPES.has(event.type)) {
        if (entry.controls.length > 0) entry.gapAfterLast = true;
        return;
      }
      const control = { ...pickControl(event), gapBefore: entry.controls.length > 0 ? entry.gapAfterLast : false };
      entry.controls.push(control);
      entry.gapAfterLast = false;
      // 只保留有限历史；超出后即使旧序列仍在也必然有后续控制事件，按有后续变化处理。
      if (entry.controls.length > 64) entry.controls.splice(0, entry.controls.length - 64);
    } catch {
      // 内存线索失败只会让同步入口放弃写入，异步入口仍按日志核实。
    }
  };
  const clueOf = (header) => {
    try {
      const id = header?.id;
      if (typeof id !== 'string') return undefined;
      const entry = records.get(id);
      if (entry === undefined || !sameSessionInstance(entry.header, pickHeader(header))) return undefined;
      return entry.controls.map((control) => ({ ...control, data: { ...control.data } }));
    } catch {
      return undefined;
    }
  };
  const invalidateInstance = (id, header) => {
    if (typeof id !== 'string' || id.length === 0) return;
    const entry = records.get(id);
    if (entry === undefined) return;
    if (header === undefined || !sameSessionInstance(entry.header, pickHeader(header))) records.delete(id);
  };
  const clear = (id) => {
    if (typeof id === 'string') records.delete(id);
  };
  return { record, clueOf, invalidateInstance, clear };
}

export default createChildPolicyMemory;
