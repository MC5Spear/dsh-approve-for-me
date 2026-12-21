/**
 * 一次性许可的使用查询与原子提交（design §7.1、需求 §3.1.3、§6.4.6、§6.6.3）。
 *
 * 本模块只服务于插件自动审批：`permission_usage` 是只读调查工具，返回可核实的来源位置、
 * 关联操作状态和缺项，不读取旁支会话正文，不预留、消耗或授予许可。每次自动或人工允许
 * 前，`commitAllow` 在同一同步段内核对本地记录中的许可版本、绑定、取消、停止与结算状态，
 * 通过后才登记一项「可能执行」的操作并发出允许；并发请求不能各自得到一次允许。
 *
 * 记录只保存在本进程最小关联状态中（热重载保留，测试可显式重置）。记录不含正文、凭据、
 * 旁支会话参数或模型分析；对外只给本次审查自己的操作代号与安全依据类别。
 * @module dsh-approve-for-me/core/permission-usage
 */
import { randomBytes } from 'node:crypto';
import {
  askAnswerTextOf,
  classifyEvent,
  createAskCallIndex,
  indexAskCall,
  messageOf,
  originalPosition,
  parseRelation,
  relationOf,
  roleOfDepth,
  sourceContext,
  sourceFacts,
  textOf,
} from './sources.js';

export const PERMISSION_USAGE_TOOL_NAME = 'permission_usage';
export const PERMISSION_USAGE_PAGE_SIZE = 20;
export const PERMISSION_UNITS = Object.freeze(['attempt', 'effect', 'unknown']);

/** 工具定义：两语描述、参数说明与 JSON Schema 严格一致。 */
export const PERMISSION_USAGE_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: PERMISSION_USAGE_TOOL_NAME,
    description: 'Check which actions might count against a limited permission, whether they can still run and what is known to have happened. This read-only query returns verifiable facts and gaps, not text from sibling sessions. It does not reserve, consume or grant permission.',
    descriptionZh: '只读查询次数受限的许可可能涉及哪些操作、这些操作是否仍可能执行、已知发生了什么。只返回可核实的关联事实和缺项，不读取旁支会话正文。查询不会预留、消耗或授予许可。',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['sources'],
      properties: Object.freeze({
        sources: Object.freeze({
          type: 'array',
          minItems: 1,
          description: 'List one or more sources of this limit. Use scope and eventSeq to identify the session and event containing the user’s instruction, answer or direction to use a particular source of authorization. If one event covers several limits, you can use offset to point to the relevant text, counting characters from 0. Different positions do not necessarily mean separate permissions.',
          descriptionZh: '列出这项限制的一个或多个来源。用 scope 指明会话，用 eventSeq 指明用户消息或答复的序号。用户指定按文件或工单执行时，指向作出这项委托的原话。同一条有多项限制时，可用 offset 指明相关事项在原文中的字符位置，从 0 开始。位置不同不一定是两次许可。',
          items: Object.freeze({
            type: 'object',
            additionalProperties: false,
            required: ['scope', 'eventSeq'],
            properties: Object.freeze({
              scope: Object.freeze({
                type: 'string',
                minLength: 1,
                description: 'Session source: current, parent, root or ancestor:N with N a positive integer.',
                descriptionZh: '会话来源：current、parent、root 或 ancestor:N（N 为正整数）。',
              }),
              eventSeq: Object.freeze({
                type: 'integer',
                minimum: 0,
                description: 'Event number of the user message or answer in that session.',
                descriptionZh: '该会话中用户消息或答复的事件序号。',
              }),
              offset: Object.freeze({
                type: 'integer',
                minimum: 0,
                description: 'Character position of the relevant passage in the original text, counting from 0. Omit when the event has only one relevant matter.',
                descriptionZh: '相关事项在原文字符串中的位置，从 0 开始。整条原文只有一个相关事项时可省略。',
              }),
            }),
          }),
        }),
        unit: Object.freeze({
          type: 'string',
          enum: Object.freeze(['attempt', 'effect', 'unknown']),
          description: 'Use attempt if the user limits attempts, effect if the limit is on actual effects, or unknown if uncertain. Defaults to unknown.',
          descriptionZh: '用户限制尝试次数时填 attempt，限制实际产生效果的次数时填 effect。不能确定时填 unknown，也是默认值。',
        }),
        once: Object.freeze({
          type: 'boolean',
          description: 'Set to true only if the user limited this specific action to one in total. It does not mean one is left. Otherwise omit it. Omission does not authorize a repeat.',
          descriptionZh: '只有用户把这个具体事项的总次数限定为一次时才填 true。不表示还剩一次。其他情况省略，省略不表示可以重复执行。',
        }),
        cursor: Object.freeze({
          type: 'string',
          minLength: 1,
          description: 'If nextCursor is returned, keep the query unchanged and pass that value back as cursor to continue. Do not also supply afterPath or afterLine. If the position is no longer valid, follow the instructions to locate it again.',
          descriptionZh: '若返回 nextCursor，沿用原查询，把该值原样传给 cursor 继续。不要同时传 afterPath 或 afterLine。位置失效时按提示重新定位。',
        }),
      }),
    }),
  }),
]);

/** 许可冲突时给模型/记录/通知的固定句（需求 §6.4.6）。 */
export const PERMISSION_CONFLICT_TEXT = Object.freeze({
  'in-use': Object.freeze({
    zh: '另一项操作仍可能使用同一次许可，不能重复自动批准。',
    en: 'Another action may still use the same one-time permission. Automatic review cannot grant it twice.',
  }),
  exhausted: Object.freeze({
    zh: '该次许可已用完，不能再次自动批准。',
    en: 'This permission was used up and cannot support another automatic approval.',
  }),
  unknown: Object.freeze({
    zh: '无法确认这次许可是否仍可使用，本次未自动批准。',
    en: 'It is unclear whether this permission is still available. The request was not automatically approved.',
  }),
});

const TOOL_CODES = Object.freeze([
  'INVALID_ARGUMENTS', 'SCOPE_UNAVAILABLE', 'EVENT_NOT_FOUND', 'EVENT_UNAVAILABLE', 'SOURCE_NOT_USER',
  'INVALID_TEXT_OFFSET', 'CURSOR_INVALID', 'CURSOR_MISMATCH', 'CURSOR_EXPIRED',
  'APPROVAL_BINDING_MISMATCH', 'CANCELLED', 'TIMEOUT', 'INTERNAL',
]);

/** 许可工具自己的两语说明；与审查工具公共码保持同一措辞来源。 */
const TOOL_TEXT = Object.freeze({
  INVALID_ARGUMENTS: { zh: '参数不合法，未查询许可使用情况。', en: 'The arguments are invalid; permission usage was not queried.' },
  SCOPE_UNAVAILABLE: { zh: '无法核实该会话来源或它在收到申请时的可读范围；没有改用最新历史。', en: 'The session source or its readable range at intake could not be verified; the latest history was not substituted.' },
  EVENT_NOT_FOUND: { zh: '该事件序号在本次可读范围内不存在或不包含用户来源；空结果不证明没有相关要求。', en: 'That event number does not exist as a user source within the readable range; an empty result does not rule out relevant instructions.' },
  EVENT_UNAVAILABLE: { zh: '无法取得这条事件的原文，不能据此认定没有相关要求。', en: 'The original event is unavailable. This does not rule out relevant instructions.' },
  SOURCE_NOT_USER: { zh: '这个位置不是已核实的用户授权原文；不据此查询或扩大许可范围。', en: 'This position is not a verified user-authority original; it is not used to query or widen a permission.' },
  INVALID_TEXT_OFFSET: { zh: '位置超出了该条原文范围；请使用原文中的字符位置。', en: 'The position is outside that original text; use a character position within the original.' },
  CURSOR_INVALID: { zh: 'cursor 无效或不属于当前工具；请原样复制上次返回的 nextCursor。', en: 'The cursor is invalid or does not belong to this tool; copy nextCursor exactly from the previous result.' },
  CURSOR_MISMATCH: { zh: 'cursor 与当前查询不一致；请沿用原查询原样传回 nextCursor。', en: 'The cursor does not match the current query; keep the original query unchanged and pass back nextCursor exactly.' },
  CURSOR_EXPIRED: { zh: '原位置已失效。请在本次可读范围内重新定位。', en: 'The previous position is no longer valid. Locate the material again within the readable range.' },
  APPROVAL_BINDING_MISMATCH: { zh: '本次查询的审批绑定与已记录的不一致；不能复用旧的许可记录。', en: 'This query’s approval binding differs from the recorded one; the old permission record cannot be reused.' },
  CANCELLED: { zh: '本次调查已取消。', en: 'The investigation was cancelled.' },
  TIMEOUT: { zh: '调查未完成，审查时限已到。', en: 'The review deadline expired before the investigation finished.' },
  INTERNAL: { zh: '调查工具运行失败。', en: 'The investigation tool failed internally.' },
});

/** 动作状态到需求 §6.6.3 固定句的映射。 */
const ACTION_TEXT = Object.freeze({
  'may-still-run': { zh: '仍可能执行。', en: 'May still run.' },
  'not-started': { zh: '已确认没有启动。', en: 'Confirmed not to have started.' },
  attempted: { zh: '已尝试执行。', en: 'An attempt was made.' },
  'failed-before-effect': { zh: '在产生受限效果之前失败。', en: 'Failed before the limited effect occurred.' },
  'effect-occurred': { zh: '已产生受限效果。', en: 'The limited effect occurred.' },
  'unknown-start': { zh: '无法确认是否已启动。', en: 'It is unclear whether execution started.' },
  'unknown-effect': { zh: '无法确认是否已产生受限效果。', en: 'It is unclear whether the limited effect occurred.' },
});

const EVIDENCE_TEXT = Object.freeze({
  'approval-committed': {
    zh: '本次审批已允许，尚未确认宿主结果',
    en: 'this approval was allowed; no host result is confirmed yet',
  },
  'host-aborted-before-dispatch': {
    zh: '宿主确认在分派前中止',
    en: 'the host confirmed it aborted before dispatch',
  },
  'host-aborted-after-dispatch': {
    zh: '宿主在分派后中止，未确认是否已启动',
    en: 'the host aborted after dispatch; execution start was not confirmed',
  },
  'host-tool-failed': {
    zh: '宿主工具报错或结束，未确认是否已启动',
    en: 'the host tool failed or ended; execution start was not confirmed',
  },
  'host-tool-succeeded-effect-unconfirmed': {
    zh: '宿主工具成功结束，未证明受限效果已发生',
    en: 'the host tool ended successfully; the limited effect was not established',
  },
  'host-result-invalid': {
    zh: '工具调用已结束，但结果不足以确认执行状态',
    en: 'the tool call ended, but its result does not establish the execution state',
  },
  'operation-cancelled-before-start': {
    zh: '宿主确认没有启动',
    en: 'the host confirmed it did not start',
  },
  'target-state-verified': {
    zh: '可核实的目标状态',
    en: 'verifiable target state',
  },
  'explicit-evidence': {
    zh: '已记录的直接证据',
    en: 'recorded direct evidence',
  },
});

const UNIT_LABEL = Object.freeze({
  attempt: { zh: '限制尝试次数', en: 'Limit on attempts' },
  effect: { zh: '限制实际产生效果的次数', en: 'Limit on actual effects' },
  // 固定句原文是「无法确认按什么计次」；保持与需求逐字一致。
  unknown: { zh: '无法确认按什么计次', en: 'What counts toward the limit is unclear' },
});

const TOOL_TEXT_PAIRS = Object.freeze({
  noRelated: { zh: '已查范围内没有找到相关操作，不能据此认定许可仍可用。', en: 'No related actions were found in the range checked. This does not establish that permission remains available.' },
  related: { zh: '以下操作可能与这项限制有关。请核对是否共用同一次许可。', en: 'These actions may be relevant to the limit. Check whether they rely on the same permission.' },
  changed: { zh: '相关操作的状态有变化。请结合新事实核对许可是否仍可用，再决定本次申请。', en: 'The status of a related action has changed. Check whether permission is still available in light of the new facts, then decide this request.' },
  sourcePosition: { zh: '仅凭原文位置不能确定两项操作是否共用一次许可。', en: 'Source positions alone do not establish whether two actions use the same permission.' },
});

const langOf = (language) => (language === 'zh' ? 'zh' : 'en');
const textOfCode = (code, language) => TOOL_TEXT[code]?.[langOf(language)] ?? code;
const conflictOfState = (state) => (state === 'in-use' ? 'in-use' : state === 'exhausted' ? 'exhausted' : 'unknown');
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const aborted = (signal) => signal?.aborted === true;
const TOKEN_IDS = new WeakMap();
let TOKEN_SEQUENCE = 0;
const tokenKeyOf = (token) => {
  if (token === undefined || token === null) return undefined;
  if (typeof token === 'string') return token.length > 0 ? `s:${token}` : undefined;
  if (typeof token === 'number') return Number.isFinite(token) ? `n:${token}` : undefined;
  if (typeof token === 'object' && token !== null) {
    let id = TOKEN_IDS.get(token);
    if (id === undefined) {
      id = `w:${++TOKEN_SEQUENCE}`;
      TOKEN_IDS.set(token, id);
    }
    return id;
  }
  if (typeof token === 'function') {
    let id = TOKEN_IDS.get(token);
    if (id === undefined) {
      id = `f:${++TOKEN_SEQUENCE}`;
      TOKEN_IDS.set(token, id);
    }
    return id;
  }
  return undefined;
};
const digestText = (value) => {
  try {
    const raw = JSON.stringify(value ?? null);
    let hash = 0;
    for (let i = 0; i < raw.length; i += 1) hash = ((hash * 31) + raw.charCodeAt(i)) >>> 0;
    return `${raw.length}:${hash.toString(16)}`;
  } catch {
    return 'unserializable';
  }
};

const identityOf = (binding, approvalId) => {
  const sessionId = binding?.sessionId ?? binding?.sessionInfo?.id;
  const callId = binding?.callId;
  const toolName = binding?.toolName;
  const executionTokenKey = tokenKeyOf(binding?.executionToken);
  return {
    approvalId,
    sessionId,
    callId,
    toolName,
    executionTokenKey,
    rootCallId: binding?.rootCallId,
    parentCallId: binding?.parentCallId,
    rootSessionId: binding?.rootSessionId ?? binding?.sessionInfo?.rootSessionId,
    digest: digestText({
      sessionId,
      rootSessionId: binding?.rootSessionId ?? binding?.sessionInfo?.rootSessionId ?? null,
      parentSessionId: binding?.parentSessionId ?? binding?.sessionInfo?.parentSessionId ?? null,
      callId: callId ?? null,
      rootCallId: binding?.rootCallId ?? null,
      parentCallId: binding?.parentCallId ?? null,
      toolName: toolName ?? null,
      arguments: binding?.arguments ?? null,
      argumentsUnparsed: binding?.argumentsUnparsed === true,
      target: binding?.target ?? null,
      escalation: binding?.escalation === undefined ? null : binding.escalation,
      executionTokenKey: executionTokenKey ?? null,
      toolCallSeq: binding?.toolCallSeq ?? null,
      approvalId: approvalId ?? null,
    }),
  };
};

const BASE_LINEAGE = Object.freeze([]);
const limitRefFor = (approval, limitId) => {
  const refs = approval.limitRefs ?? (approval.limitRefs = new Map());
  for (const [ref, id] of refs) if (id === limitId) return ref;
  const ref = `L${refs.size + 1}`;
  refs.set(ref, limitId);
  return ref;
};
const actionRefFor = (approval, operationId) => {
  let ref = approval.actionRefs.get(operationId);
  if (ref === undefined) {
    ref = `A${approval.nextActionRef}`;
    approval.nextActionRef += 1;
    approval.actionRefs.set(operationId, ref);
  }
  return ref;
};
const baseKeyOf = (sessionId, eventSeq) => (typeof sessionId === 'string' && Number.isSafeInteger(eventSeq) && eventSeq >= 0
  ? `${sessionId}\u0000${eventSeq}` : undefined);
const refKeyOf = (source) => {
  const base = baseKeyOf(source.sessionId, source.eventSeq);
  return base === undefined ? undefined : `${base}\u0000${source.offset}`;
};

/**
 * 把本次审查实际可读的用户授权材料整理成最小来源位置（只含会话与事件序号，不含正文），
 * 供提交段把操作关联回它可能依据的许可来源。只有装配中出现的 user-authority 块算可见来源；
 * 继承的别名按原始会话位置归一，与 `permission_usage` 的查询归一规则一致。
 */
export function permissionSourcesOfMaterials(materials) {
  const blocks = Array.isArray(materials?.blocks) ? materials.blocks : [];
  const sources = [];
  const seen = new Set();
  for (const block of blocks) {
    if (block?.category !== 'user-authority') continue;
    const inherited = block.facts?.inherited === true || block.inherited === true;
    const sessionId = inherited
      ? (block.facts?.originalSession ?? block.originalSession ?? block.sessionId)
      : (block.sessionId ?? block.facts?.sessionId);
    const eventSeq = block.facts?.originalSeq ?? block.seq ?? block.facts?.seq;
    const base = baseKeyOf(sessionId, eventSeq);
    if (base === undefined || seen.has(base)) continue;
    seen.add(base);
    sources.push({ sessionId, eventSeq });
  }
  return sources;
}

// ── 进程内最小记录 ─────────────────────────────────────────────────────────

function createLedger() {
  const state = {
    sequence: 0,
    cursorSequence: 0,
    limits: new Map(),
    sourceLimits: new Map(),
    operations: new Map(),
    byToken: new Map(),
    byCall: new Map(),
    approvals: new Map(),
    cursors: new Map(),
  };

  const addToIndex = (index, key, value) => {
    if (key === undefined) return;
    let set = index.get(key);
    if (set === undefined) {
      set = new Set();
      index.set(key, set);
    }
    set.add(value);
  };
  const removeFromIndex = (index, key, value) => {
    if (key === undefined) return;
    const set = index.get(key);
    if (set === undefined) return;
    set.delete(value);
    if (set.size === 0) index.delete(key);
  };
  const approvalKeyOf = (approvalId, binding) => {
    if (typeof approvalId === 'string' && approvalId.length > 0) return approvalId;
    if (typeof binding?.approvalId === 'string' && binding.approvalId.length > 0) return binding.approvalId;
    const sessionId = binding?.sessionId ?? binding?.sessionInfo?.id;
    if (typeof sessionId === 'string' && typeof binding?.callId === 'string') return `approval:${sessionId}:${binding.callId}`;
    return undefined;
  };
  const taskKeyOf = (binding) => {
    const rootSessionId = binding?.rootSessionId ?? binding?.sessionInfo?.rootSessionId;
    if (typeof rootSessionId === 'string' && rootSessionId.length > 0) return `root:${rootSessionId}`;
    const sessionId = binding?.sessionId ?? binding?.sessionInfo?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) return `session:${sessionId}`;
    return undefined;
  };
  const identityMatches = (approval, identity) => approval.identity !== undefined && approval.identity.digest === identity.digest;
  const approvalFor = (approvalId, binding, now) => {
    const identity = identityOf(binding, approvalId);
    let approval = state.approvals.get(approvalId);
    if (approval === undefined) {
      approval = {
        approvalId,
        identity,
        firstSeenOrder: ++state.sequence,
        firstSeenAt: now,
        taskKey: taskKeyOf(binding),
        limitIds: new Set(),
        candidateLimitIds: new Set(),
        observedVersions: new Map(),
        cursorIds: new Set(),
        actionRefs: new Map(),
        nextActionRef: 1,
        committed: undefined,
        queryCount: 0,
      };
      state.approvals.set(approvalId, approval);
      return { ok: true, approval };
    }
    if (!identityMatches(approval, identity)) return { ok: false, approval, code: 'APPROVAL_BINDING_MISMATCH' };
    approval.identity = identity;
    return { ok: true, approval };
  };
  const sourceEntryOf = (source) => ({
    baseKey: baseKeyOf(source.sessionId, source.eventSeq),
    refKey: refKeyOf(source),
    sessionId: source.sessionId,
    eventSeq: source.eventSeq,
    offset: source.offset,
    offsetProvided: source.offsetProvided === true,
    // 对外只回显本次调用者自己请求的位置。
    request: {
      scope: source.scope,
      eventSeq: source.eventSeq,
      ...(source.offsetProvided === true ? { offset: source.offset } : {}),
    },
  });
  const addSourceToLimit = (limit, item) => {
    if (item.baseKey === undefined) return false;
    for (const existing of limit.sourceRefs.values()) {
      if (existing.refKey === item.refKey) return false;
    }
    const entry = sourceEntryOf(item);
    limit.sourceRefs.set(entry.refKey, entry);
    limit.bases.add(entry.baseKey);
    addToIndex(state.sourceLimits, entry.baseKey, limit.id);
    return true;
  };
  const createLimit = (sources, unit, now) => {    const id = `limit-${++state.sequence}`;
    const limit = {
      id,
      order: state.sequence,
      createdAt: now,
      updatedAt: now,
      version: 0,
      sourceRefs: new Map(),
      bases: new Set(),
      units: new Set(),
      operations: new Set(),
      candidateOperations: new Set(),
      once: true,
      taskKeys: new Set(),
    };
    state.limits.set(id, limit);
    if (unit !== undefined) limit.units.add(unit);
    for (const source of sources) addSourceToLimit(limit, source);
    return limit;
  };
  const mergeLimitInto = (target, other, now) => {
    for (const entry of other.sourceRefs.values()) {
      if (!target.bases.has(entry.baseKey) && !target.sourceRefs.has(entry.refKey) && !target.sourceRefs.size && entry.refKey) {
        // 源条目按引用键合并；同源无偏移与有偏移可共存，下面按引用键去重。
      }
      if (target.sourceRefs.has(entry.refKey)) continue;
      target.sourceRefs.set(entry.refKey, entry);
      target.bases.add(entry.baseKey);
      addToIndex(state.sourceLimits, entry.baseKey, target.id);
    }
    for (const unit of other.units) target.units.add(unit);
    for (const operationId of other.candidateOperations) target.candidateOperations.add(operationId);
    for (const operationId of other.operations) {
      target.operations.add(operationId);
      const op = state.operations.get(operationId);
      if (op !== undefined) {
        op.limitIds.delete(other.id);
        op.limitIds.add(target.id);
        removeFromIndex(state.byToken, op.tokenKey, operationId);
        if (op.tokenKey !== undefined) addToIndex(state.byToken, op.tokenKey, operationId);
      }
    }
    for (const taskKey of other.taskKeys) target.taskKeys.add(taskKey);
    target.version += 1;
    target.updatedAt = now;
    state.limits.delete(other.id);
    for (const [base, set] of state.sourceLimits) {
      if (set.has(other.id)) {
        set.delete(other.id);
        if (set.size === 0) state.sourceLimits.delete(base);
      }
    }
  };
  /**
   * 把与某项已识别限制来源相交、但从未查询该限制的历史操作列为候选事实。
   * 只展示其状态，不计入该限制的使用；模型据此判断是否同一次许可，程序不按来源或
   * 命令匹配替模型认定（需求 3.1.3、design §7.1「把候选和已识别共用分开」）。
   * @param {object} limit 已识别限制
   */
  const addCandidateOperationsForLimit = (limit) => {
    for (const op of state.operations.values()) {
      if (op.limitIds.has(limit.id)) continue;
      if (op.sourceKeys.size === 0) continue;
      for (const key of op.sourceKeys) {
        if (limit.bases.has(key)) {
          limit.candidateOperations.add(op.id);
          break;
        }
      }
    }
  };
  const operationSourceKeys = (binding) => {
    const keys = new Set();
    // 审查器装配后交来的最小来源位置优先；测试/旧路径没有它时仍可从材料块位置读取。
    const declared = Array.isArray(binding?.permissionSources) ? binding.permissionSources : undefined;
    if (declared !== undefined) {
      for (const source of declared) {
        const key = baseKeyOf(source?.sessionId, source?.eventSeq);
        if (key !== undefined) keys.add(key);
      }
      return keys;
    }
    for (const source of permissionSourcesOfMaterials(binding?.materials)) {
      const key = baseKeyOf(source.sessionId, source.eventSeq);
      if (key !== undefined) keys.add(key);
    }
    return keys;
  };
  const sourceMatchLevel = (limit, item) => {
    // 同一原文上的多条限制：精确位置相同，或任一方未指明位置时，视为同一来源；双方都指明不同位置时是候选关系。
    let same = 0;
    let exact = 0;
    for (const entry of limit.sourceRefs.values()) {
      if (entry.baseKey !== item.baseKey) continue;
      if (entry.offset === item.offset) {
        same += 1;
        if (entry.offsetProvided && item.offsetProvided) exact += 1;
      } else if (!entry.offsetProvided || !item.offsetProvided) {
        same += 1;
      }
    }
    return { same, exact };
  };
  const limitsOnBase = (baseKey) => {
    const ids = state.sourceLimits.get(baseKey);
    if (ids === undefined) return [];
    return [...ids].map((id) => state.limits.get(id)).filter(Boolean);
  };
  const stateForStatus = (status, mode) => {
    switch (status) {
      case 'may-still-run': return 'in-use';
      case 'not-started': return 'available';
      case 'effect-occurred': return 'exhausted';
      case 'attempted':
        if (mode === 'attempt') return 'exhausted';
        return 'unknown';
      case 'failed-before-effect':
        if (mode === 'attempt') return 'exhausted';
        if (mode === 'effect') return 'available';
        return 'unknown';
      case 'unknown-start':
      case 'unknown-effect':
      default:
        return 'unknown';
    }
  };
  const combineStatesInMode = (states) => {
    if (states.length === 0) return 'available';
    if (states.includes('in-use')) return 'in-use';
    if (states.includes('exhausted')) return 'exhausted';
    if (states.includes('unknown')) return 'unknown';
    return 'available';
  };
  const factsOfLimit = (limit) => {
    const units = [...limit.units];
    const modes = units.length === 0 || units.includes('unknown') || units.length !== 1
      ? ['attempt', 'effect', 'unknown']
      : units;
    const ops = [...limit.operations].map((id) => state.operations.get(id)).filter(Boolean);
    const facts = {};
    for (const mode of modes) facts[mode] = combineStatesInMode(ops.map((op) => stateForStatus(op.status, mode)));
    return facts;
  };
  const unitSummaryOf = (limit) => {
    const units = [...limit.units];
    if (units.length === 0 || units.includes('unknown') || units.length !== 1) {
      return { unit: 'unknown', unitConflict: units.length > 1 };
    }
    return { unit: units[0], unitConflict: false };
  };
  const stateForLimit = (limit) => {
    const units = [...limit.units];
    const modes = units.length === 0 || units.includes('unknown') || units.length !== 1
      ? ['attempt', 'effect', 'unknown']
      : units;
    const ops = [...limit.operations].map((id) => state.operations.get(id)).filter(Boolean);
    const modeStates = modes.map((mode) => combineStatesInMode(ops.map((op) => stateForStatus(op.status, mode))));
    if (modeStates.includes('in-use')) return 'in-use';
    if (modeStates.every((item) => item === 'exhausted')) return 'exhausted';
    if (modeStates.every((item) => item === 'available')) return 'available';
    return 'unknown';
  };

  const ledger = {
    /** 只读查询许可使用情况；不会修改操作状态或推进版本（关联历史操作时建立限制记录）。 */
    query({
      approvalId,
      binding,
      sources,
      unit = 'unknown',
      once,
      onceProvided = false,
      previousQuery,
      now = Date.now(),
    } = {}) {
      const entry = approvalFor(approvalId, binding, now);
      if (entry.ok !== true) {
        const items = sources.map((source) => ({
          ...source,
          baseKey: baseKeyOf(source.sessionId, source.eventSeq),
          refKey: refKeyOf(source),
        }));
        return { approvalId: undefined, code: entry.code ?? 'APPROVAL_BINDING_MISMATCH', sourceItems: items };
      }
      const approval = entry.approval;
      approval.queryCount += 1;
      const priorObserved = new Map(approval.observedVersions);
      // 本次请求自己读到的原文位置（只用于记录与回显，不读取其他会话）。
      const items = sources.map((source) => ({
        ...source,
        baseKey: baseKeyOf(source.sessionId, source.eventSeq),
        refKey: refKeyOf(source),
      }));
      // 每条限制按本次查询的所有来源条目汇总：至少一条精确/同事项匹配才纳入已识别，
      // 只有位置不同的条目才作为候选，不因另一条来源匹配而把已经识别的关系删掉。
      const sameHits = new Set();
      const diffHits = new Set();
      let ambiguous = false;
      for (const item of items) {
        for (const limit of limitsOnBase(item.baseKey)) {
          const match = sourceMatchLevel(limit, item);
          if (match.same > 0) {
            sameHits.add(limit.id);
            if (item.offsetProvided !== true && limitsOnBase(item.baseKey).length > 1) ambiguous = true;
            if (match.exact === 0 && match.same > 1 && !item.offsetProvided) ambiguous = true;
          } else {
            diffHits.add(limit.id);
          }
        }
      }
      // 双方都给了明确但不同的 offset：模型已区分事项，本次不属于该限制；只作为候选状态。
      const candidateLimits = new Set([...diffHits].filter((id) => !sameHits.has(id)));
      const sameLimits = new Set(sameHits);
      // 本次查询读到的来源位置（只记位置，不含正文），供同一任务并发提交时核对相关限制。
      if (items.some((item) => item.baseKey !== undefined)) {
        approval.visibleSourceKeys ??= new Set();
        for (const item of items) {
          if (item.baseKey !== undefined) approval.visibleSourceKeys.add(item.baseKey);
        }
      }
      let limit;
      const matched = [...sameLimits].map((id) => state.limits.get(id)).filter(Boolean);
      if (once === true && onceProvided) {
        if (!ambiguous && matched.length > 0) {
          // 同一查询里的多个已识别限制合并为同一次许可；来自不同来源的占用只共用，不增加可用次数。
          const target = matched[0];
          for (const other of matched.slice(1)) {
            if (other.id === target.id) continue;
            mergeLimitInto(target, other, now);
            candidateLimits.delete(other.id);
          }
          limit = target;
        } else if (!ambiguous && matched.length === 0) {
          limit = createLimit(items, unit, now);
          // 新限制只把已经由模型识别并关联到该限制的操作计入；仅为来源相交、未查询许可的
          // 历史操作不能自动算作同一许可的使用（需求 3.1.3「程序负责防止已识别的同一次许可」，
          // 不靠来源或命令匹配判断两笔授权相同）。同一条消息里的另一事项不能被本限制永久占用。
        } else if (ambiguous) {
          for (const matchedLimit of matched) candidateLimits.add(matchedLimit.id);
          limit = undefined;
        }
        } else if (matched.length === 1) {
        // 未填 once：不创建限制，也不把已有占用抹掉；只把已有同源限制作为关联事实返回。
        // 模型明确查询了该来源且只有一个匹配限制时，这项限制就是本笔已识别的事实；
        // 提交段必须按它当前的 in-use／exhausted／unknown 核对，不能因未填 once 就跳过。
        limit = matched[0];
        approval.limitIds.add(limit.id);
        addCandidateOperationsForLimit(limit);
      }
      // 未填 once 但同源已有多个限制：全部作为候选，不选一个代表。
      if (once === true && onceProvided && limit !== undefined) {
        for (const item of items) addSourceToLimit(limit, item);
        for (const matchedLimit of matched) if (matchedLimit.id !== limit.id) mergeLimitInto(limit, matchedLimit, now);
        limit.units.add(unit);
        limit.once = true;
        if (approval.taskKey !== undefined) limit.taskKeys.add(approval.taskKey);
        // 合并同一次查询里的多个已识别限制；不按来源相交把未识别的历史操作并入本限制的使用，
        // 只把它们作为候选事实交模型判断（design §7.1「把候选和已识别共用分开」）。
        approval.limitIds.add(limit.id);
        addCandidateOperationsForLimit(limit);
      }
      for (const id of candidateLimits) {
        const candidate = state.limits.get(id);
        if (candidate !== undefined && candidate.id !== limit?.id) approval.candidateLimitIds.add(id);
      }
      // 关联操作：来自已识别限制，或来自候选限制（仅本次可见的来源位置与安全代号）。
      const relatedOps = new Set();
      if (limit !== undefined) {
        for (const opId of limit.operations) relatedOps.add(opId);
      }
      // 没有建立限制但同源查询到的操作：不越过模型未声明的许可限制，但仍返回已核实事实线索。
      if (limit === undefined && once !== true) {
        for (const op of state.operations.values()) {
          for (const item of items) {
            if (item.baseKey !== undefined && op.sourceKeys.has(item.baseKey)) {
              relatedOps.add(op.id);
              break;
            }
          }
        }
      }
      const candidates = [...candidateLimits]
        .map((id) => state.limits.get(id))
        .filter((candidate) => candidate !== undefined && candidate.id !== limit?.id)
        .map((candidate) => ({
          limit: candidate,
          ref: limitRefFor(approval, candidate.id),
          state: stateForLimit(candidate),
          facts: factsOfLimit(candidate),
          actionIds: [...candidate.operations],
        }));
      const candidateOps = new Set();
      for (const candidate of candidates) for (const id of candidate.actionIds) candidateOps.add(id);
      // 去重合并到本次可见操作集合，保持登记顺序；已识别限制的候选操作只展示状态，
      // 不计入 stateForLimit 的使用（需求 3.1.3 不靠来源匹配认定同一许可）。
      const allOps = [...new Set([...relatedOps, ...candidateOps, ...(limit?.candidateOperations ?? [])])]
        .map((id) => state.operations.get(id))
        .filter(Boolean)
        .sort((a, b) => a.order - b.order);
      const pageStart = 0; // 分页在工具层用 cursor 记录起始索引；此处返回完整安全事实。
      const unitInfo = limit === undefined ? { unit: unit === 'attempt' || unit === 'effect' ? unit : 'unknown', unitConflict: false } : unitSummaryOf(limit);
      const limitVersion = limit?.version;
      const previousVersion = limit === undefined ? undefined : previousQuery?.limitVersion;
      const observedBefore = limit === undefined ? undefined : priorObserved.get(limit.id);
      const changed = limit !== undefined && (
        (previousVersion !== undefined && previousVersion !== limit.version)
        || (observedBefore !== undefined && observedBefore !== limit.version)
      );
      // 版本推进只来自操作事实变化；这里只记录本次观察到的版本。
      if (limit !== undefined) approval.observedVersions.set(limit.id, limit.version);
      for (const candidate of candidates) approval.observedVersions.set(candidate.limit.id, candidate.limit.version);
      return {
        approvalId,
        taskKey: approval.taskKey,
        limit,
        pageStart,
        allOps,
        limitRef: limit === undefined ? undefined : limitRefFor(approval, limit.id),
        limitVersion,
        limitState: limit === undefined ? undefined : stateForLimit(limit),
        facts: limit === undefined ? undefined : factsOfLimit(limit),
        unitInfo,
        changed,
        candidates,
        sourceItems: items,
        querySignature: querySignature({ sources: items, unit, once, onceProvided }),
      };
    },

    /** 读取当前许可状态供提交前核对（只读；供测试/诊断）。 */
    inspectApproval(approvalId) {
      const approval = state.approvals.get(approvalId);
      if (approval === undefined) return undefined;
      const limits = [...approval.limitIds].map((id) => state.limits.get(id)).filter(Boolean).map((limit) => ({
        id: limit.id,
        version: limit.version,
        state: stateForLimit(limit),
        facts: factsOfLimit(limit),
        operations: [...limit.operations].map((id) => {
          const op = state.operations.get(id);
          return op === undefined ? undefined : { id: op.id, status: op.status, started: op.started, effect: op.effect, order: op.order };
        }).filter(Boolean),
      }));
      return { committed: approval.committed, limits, observedVersions: Object.fromEntries(approval.observedVersions) };
    },

    inspectOperation(operationId) {
      const op = state.operations.get(operationId);
      if (op === undefined) return undefined;
      return {
        id: op.id,
        approvalId: op.approvalId,
        status: op.status,
        started: op.started,
        effect: op.effect,
        order: op.order,
        limitIds: [...op.limitIds],
        tokenKey: op.tokenKey,
        evidence: op.evidence.map((item) => item.code),
      };
    },

    operationIdForApproval(approvalId) {
      return state.approvals.get(approvalId)?.committed?.operationId;
    },

    /**
     * 原子提交一次允许：核对绑定、取消/停止/结算、相关限制的当前版本和可用状态；全部通过后
     * 在同一同步段内登记操作（可能执行）并推进相关许可版本，再返回成功。
     */
    commitAllow({
      approvalId,
      binding,
      kind = 'model',
      cancelled = false,
      stopped = false,
      settled = false,
      deadlineAt,
      now = Date.now(),
    } = {}) {
      const key = approvalKeyOf(approvalId, binding);
      if (key === undefined) return { ok: false, code: 'APPROVAL_BINDING_MISMATCH', state: 'unknown', reason: 'missing-approval-identity' };
      if (cancelled === true || aborted(binding?.signal) === true) return { ok: false, code: 'cancelled' };
      if (stopped === true) return { ok: false, code: 'plugin-stopped' };
      if (settled === true) return { ok: false, code: 'already-committed', state: 'unknown', reason: 'already-settled' };
      // 自动允许在提交段内复核截止；人工决定的有效期由人工作答入口与卡片截止核对，不拿审查截止代替。
      if (kind !== 'human' && Number.isFinite(deadlineAt) && now >= deadlineAt) {
        return { ok: false, code: 'deadline-expired', state: 'unknown', reason: 'review-deadline' };
      }
      let entry = approvalFor(key, binding, now);
      if (entry.ok !== true) return { ok: false, code: entry.code ?? 'APPROVAL_BINDING_MISMATCH', state: 'unknown', reason: 'binding-mismatch' };
      const approval = entry.approval;
      if (approval.committed !== undefined) {
        return {
          ok: false,
          code: 'already-committed',
          operationId: approval.committed.operationId,
          state: 'unknown',
          reason: 'already-committed',
        };
      }
      const identity = approval.identity;
      if (identity.digest !== identityOf(binding, key).digest) {
        return { ok: false, code: 'APPROVAL_BINDING_MISMATCH', state: 'unknown', reason: 'binding-mismatch' };
      }
      // 本次提交时可见的原文位置：已装配材料中的用户授权来源，加上本次审查自己通过工具查到的位置。
      const visible = new Set([...operationSourceKeys(binding), ...(approval.visibleSourceKeys ?? [])]);
      const priorObserved = new Map(approval.observedVersions);
      const relevant = new Set(approval.limitIds);
      // 本笔尚未指明次数限制时，只把审查期间新增的占用或结果作为必须重新核对的新事实：
      // 旧的使用记录已在材料或查询结果中可见，不能仅因同一条用户原文覆盖多个事项就永久拦下其他
      // 已授权工作（需求 §3.1.3、design §7.1 第 3 条）。本笔自己指明的限制始终核对。
      if (approval.limitIds.size === 0) {
        const startAt = Number.isFinite(binding?.startedAt) ? binding.startedAt : undefined;
        for (const limit of state.limits.values()) {
          if (relevant.has(limit.id)) continue;
          // 本次查询已作为候选展示给模型、模型明确区分而未识别的限制，由模型判断是否同一次；不在这里重复锁住。
          if (approval.candidateLimitIds.has(limit.id)) continue;
          const overlaps = visible.size === 0
            ? (approval.taskKey !== undefined && limit.taskKeys.has(approval.taskKey) && limit.operations.size > 0)
            : [...visible].some((base) => limit.bases.has(base));
          if (!overlaps) continue;
          // 没有审查开始时间时无法说明该占用早于本笔，保守地交给本次提交核对；有开始时间时只看审查期间新增的事实。
          if (startAt !== undefined && !(limit.updatedAt >= startAt)) continue;
          relevant.add(limit.id);
        }
      }
      const checks = [...relevant].map((id) => state.limits.get(id)).filter(Boolean).map((limit) => ({
        limit,
        ref: limitRefFor(approval, limit.id),
        state: stateForLimit(limit),
        version: limit.version,
        facts: factsOfLimit(limit),
      }));
      if (kind !== 'human') {
        const states = checks.map((item) => item.state);
        let state;
        if (states.includes('in-use')) state = 'in-use';
        else if (states.includes('unknown')) state = 'unknown';
        else if (states.includes('exhausted')) state = 'exhausted';
        else state = 'available';
        if (state !== 'available') {
          // 只有本笔确实观察过该限制、而版本已推进时才算版本冲突；未识别限制的普通申请直接按当前占用/不明拒绝。
          const versionConflict = checks.some((item) => {
            const observed = priorObserved.get(item.limit.id);
            return observed !== undefined && observed !== item.version;
          });
          return {
            ok: false,
            code: versionConflict ? 'version-conflict' : 'permission-unavailable',
            state: conflictOfState(state),
            conflictState: state,
            versionConflict,
            reason: PERMISSION_CONFLICT_TEXT[conflictOfState(state)][langOf(binding?.language ?? 'zh')],
            limits: checks.map((item) => ({
              ref: item.ref,
              version: item.version,
              state: item.state,
              facts: item.facts,
            })),
          };
        }
      }
      // 同步段内登记操作并推进相关许可版本；这里没有 await，也没有第二次机会重试。
      // 操作关联到哪些许可来源：本笔自己指明的限制最可靠；本笔没有指明任何次数限制时，才使用
      // 材料中可见的来源。这样同一份材料里另一事项的授权不会在后续查询中顶替本笔许可。
      const identifiedBases = new Set();
      for (const id of approval.limitIds) {
        const limit = state.limits.get(id);
        if (limit === undefined) continue;
        for (const base of limit.bases) identifiedBases.add(base);
      }
      const opSourceKeys = approval.limitIds.size > 0 ? identifiedBases : visible;
      const op = {
        id: `op-${++state.sequence}`,
        order: state.sequence,
        approvalId: key,
        taskKey: approval.taskKey,
        identity,
        status: 'may-still-run',
        started: 'unknown',
        effect: 'unknown',
        active: true,
        kind,
        sourceKeys: opSourceKeys,
        limitIds: new Set(),
        tokenKey: identity.executionTokenKey,
        evidence: [{ code: 'approval-committed', at: now, order: state.sequence }],
        createdAt: now,
        updatedAt: now,
      };
      state.operations.set(op.id, op);
      addToIndex(state.byToken, op.tokenKey, op.id);
      addToIndex(state.byCall, `${identity.sessionId ?? ''}\u0000${identity.callId ?? ''}`, op.id);
      const appliedLimits = [];
      for (const check of checks) {
        op.limitIds.add(check.limit.id);
        check.limit.operations.add(op.id);
        check.limit.version += 1;
        check.limit.updatedAt = now;
        appliedLimits.push({ id: check.limit.id, ref: check.ref, version: check.limit.version });
      }
      approval.committed = { operationId: op.id, kind, at: now, limitIds: [...op.limitIds], versionConflict: false };
      approval.visibleSourceKeys = visible;
      approval.visibleSources = visible;
      approval.limitIds = new Set(op.limitIds);
      approval.candidateLimitIds = new Set([...approval.candidateLimitIds].filter((id) => !op.limitIds.has(id)));
      for (const check of checks) approval.observedVersions.set(check.limit.id, check.limit.version);
      return {
        ok: true,
        code: 'committed',
        operationId: op.id,
        order: op.order,
        limits: appliedLimits,
        versionConflict: false,
      };
    },

    /** 记录宿主工具结果（只记录安全事实；永不把报错、中止、超时或迟到记为受限效果成功）。 */
    observeToolResult(exec, result, now = Date.now()) {
      if (exec === null || typeof exec !== 'object') return { updated: 0 };
      const tokenKey = tokenKeyOf(exec.token);
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? exec?.sessionId;
      const callId = exec?.callId;
      const callKey = typeof callId === 'string' ? `${sessionId ?? ''}\u0000${callId}` : undefined;
      let ids = [];
      if (tokenKey !== undefined && state.byToken.has(tokenKey)) ids = [...state.byToken.get(tokenKey)];
      else if (callKey !== undefined && state.byCall.has(callKey)) {
        // 没有匹配的执行令牌时只接受尚未记录令牌的唯一操作，绝不把结果记到另一次执行上。
        const candidates = [...state.byCall.get(callKey)].map((id) => state.operations.get(id)).filter(Boolean);
        if (candidates.length === 1 && candidates[0].tokenKey === undefined) ids = [candidates[0].id];
      }
      if (ids.length === 0) return { updated: 0 };
      const isError = result?.isError === true;
      const code = typeof result?.error?.info?.code === 'string' ? result.error.info.code
        : typeof result?.error?.code === 'string' ? result.error.code
          : typeof result?.info?.code === 'string' ? result.info.code : undefined;
      let next;
      if (isError === true) {
        if (code === 'ABORTED_BEFORE_DISPATCH') {
          next = { status: 'not-started', started: 'no', effect: 'none', evidence: 'host-aborted-before-dispatch' };
        } else if (code === 'ABORTED') {
          next = { status: 'unknown-start', started: 'unknown', effect: 'unknown', evidence: 'host-aborted-after-dispatch' };
        } else {
          next = { status: 'unknown-start', started: 'unknown', effect: 'unknown', evidence: 'host-tool-failed' };
        }
      } else if (result !== null && typeof result === 'object' && result.isError === false) {
        next = { status: 'attempted', started: 'yes', effect: 'unknown', evidence: 'host-tool-succeeded-effect-unconfirmed' };
      } else if (result === undefined || result === null) {
        next = { status: 'unknown-effect', started: 'unknown', effect: 'unknown', evidence: 'host-result-invalid' };
      } else {
        next = { status: 'unknown-start', started: 'unknown', effect: 'unknown', evidence: 'host-result-invalid' };
      }
      let updated = 0;
      for (const id of ids) {
        const op = state.operations.get(id);
        if (op === undefined) continue;
        if (tokenKey !== undefined && op.tokenKey !== undefined && op.tokenKey !== tokenKey) continue;
        let target = next;
        if (op.status === 'effect-occurred') {
          // 已经确认的受限效果不会被之后较弱或迟到的事实抹掉；仍可追加依据，不改版本。
          continue;
        }
        if (op.status === 'not-started') {
          if (next.status === 'not-started') continue;
          // 确认未启动之后又收到成功/失败结果：不能把旧拒绝改写成成功，也不能恢复旧许可；记为结果不明。
          target = { status: 'unknown-effect', started: 'unknown', effect: 'unknown', evidence: next.evidence };
        } else if (op.status === 'attempted') {
          // 已尝试执行后到达的失败/中止只说明尝试已结束，不证明受限效果发生；保持 attempt 事实。
          if (next.status === 'not-started') {
            target = { status: 'unknown-effect', started: 'unknown', effect: 'unknown', evidence: next.evidence };
          } else if (next.status === 'attempted') {
            continue;
          } else {
            target = { status: 'attempted', started: 'yes', effect: 'unknown', evidence: next.evidence };
          }
        } else if (op.status === 'failed-before-effect' || op.status === 'effect-occurred') {
          if (next.status === 'not-started') continue;
          target = { status: 'unknown-effect', started: 'unknown', effect: 'unknown', evidence: next.evidence };
        } else if (op.status === 'may-still-run' || op.status === 'unknown-start' || op.status === 'unknown-effect') {
          target = next;
        } else {
          target = next;
        }
        const changed = op.status !== target.status || op.started !== target.started || op.effect !== target.effect;
        if (!changed) {
          if (!op.evidence.some((item) => item.code === target.evidence)) {
            op.evidence.push({ code: target.evidence, at: now, order: op.evidence.length + 1 });
          }
          continue;
        }
        op.status = target.status;
        op.started = target.started;
        op.effect = target.effect;
        op.active = target.status === 'may-still-run';
        op.updatedAt = now;
        op.evidence.push({ code: target.evidence, at: now, order: op.evidence.length + 1 });
        for (const limitId of op.limitIds) {
          const limit = state.limits.get(limitId);
          if (limit !== undefined) {
            limit.version += 1;
            limit.updatedAt = now;
          }
        }
        updated += 1;
      }
      return { updated };
    },

    /**
     * 记录已核实的直接证据（测试与后续宿主适配器用）：只接受明确的执行/效果事实，
     * 不把普通工具输出文本当成已发生受限效果的证明。
     */
    recordEvidence(operationId, evidence = {}, now = Date.now()) {
      const op = state.operations.get(operationId);
      if (op === undefined) return { updated: 0 };
      const effect = evidence.effect; // 'occurred' | 'before-effect-failed' | 'none' | 'unknown'
      const started = evidence.started; // 'yes' | 'no' | 'unknown'
      const code = typeof evidence.evidence === 'string' ? evidence.evidence : 'target-state-verified';
      let target;
      if (effect === 'occurred') target = { status: 'effect-occurred', started: 'yes', effect: 'occurred', evidence: code };
      else if (effect === 'before-effect-failed') target = { status: 'failed-before-effect', started: 'yes', effect: 'none', evidence: code };
      else if (started === 'no' || effect === 'none') target = { status: 'not-started', started: 'no', effect: 'none', evidence: code };
      else if (started === 'yes') target = { status: 'attempted', started: 'yes', effect: 'unknown', evidence: code };
      else if (started === 'unknown' && effect === 'unknown') target = { status: 'unknown-start', started: 'unknown', effect: 'unknown', evidence: code };
      else target = { status: 'unknown-effect', started: 'unknown', effect: 'unknown', evidence: code };
      const changed = op.status !== target.status || op.started !== target.started || op.effect !== target.effect;
      if (!changed) {
        if (!op.evidence.some((item) => item.code === code)) op.evidence.push({ code, at: now, order: op.evidence.length + 1 });
        return { updated: 0 };
      }
      // 已确认的受限效果不可撤销；直接证据也不能把已发生的效果改回未发生。
      if (op.status === 'effect-occurred' && target.status !== 'effect-occurred') return { updated: 0 };
      op.status = target.status;
      op.started = target.started;
      op.effect = target.effect;
      op.active = target.status === 'may-still-run';
      op.updatedAt = now;
      op.evidence.push({ code, at: now, order: op.evidence.length + 1 });
      for (const limitId of op.limitIds) {
        const limit = state.limits.get(limitId);
        if (limit !== undefined) {
          limit.version += 1;
          limit.updatedAt = now;
        }
      }
      return { updated: 1 };
    },

    reset() {
      state.sequence = 0;
      state.cursorSequence = 0;
      state.limits.clear();
      state.sourceLimits.clear();
      state.operations.clear();
      state.byToken.clear();
      state.byCall.clear();
      state.approvals.clear();
      state.cursors.clear();
    },

    _state: state,
  };

  return ledger;
}

function querySignature({ sources, unit, once, onceProvided }) {
  const parts = sources.map((source) => `${source.baseKey ?? ''}:${source.offsetProvided ? source.offset : '*'}`).sort();
  return JSON.stringify({ sources: parts, unit, once: onceProvided === true ? once === true : null });
}

const REGISTRY_KEY = Symbol.for('dsh-approve-for-me.permission-usage-registry');
function registry() {
  if (globalThis[REGISTRY_KEY] === undefined) {
    Object.defineProperty(globalThis, REGISTRY_KEY, { value: createLedger(), configurable: true, writable: false, enumerable: false });
  }
  return globalThis[REGISTRY_KEY];
}

/** 当前进程的许可使用与提交账本（热重载沿用；测试可显式重置）。 */
export function permissionUsageLedger() {
  return registry();
}

/** 清空进程级账本；仅供测试与隔离实例清理。 */
export function resetPermissionUsageLedger() {
  registry().reset();
}

export { TOOL_CODES as PERMISSION_USAGE_TOOL_CODES };

// ── 只读查询工具 ───────────────────────────────────────────────────────────

function createPermissionTools(input) {
  const language = langOf(input.language);
  const signal = input.signal;
  const deadline = typeof input.deadline === 'function' ? input.deadline : () => Infinity;
  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const reader = input.reader ?? { observe: async () => ({ ok: false, error: { message: 'session reader unavailable' } }) };
  const binding = input.binding ?? {};
  const approvalId = typeof input.approvalId === 'string' && input.approvalId.length > 0
    ? input.approvalId
    : approvalIdOf(binding);
  const ledger = permissionUsageLedger();
  const chain = input.chain ?? { current: binding.sessionId, parent: null, root: null };
  const chainCurrent = typeof chain.current === 'string' ? chain.current : binding.sessionId;
  const cutSeq = input.cutSeq;
  const cutMissing = typeof input.cutMissing === 'string' && input.cutMissing.length > 0 ? input.cutMissing : undefined;
  const cutSeqs = isPlainObject(input.cutSeqs) ? input.cutSeqs : undefined;
  const currentCut = cutMissing === undefined && Number.isSafeInteger(cutSeq) && cutSeq >= -1 ? cutSeq : undefined;
  const intake = input.intake ?? binding.intake;
  const askCalls = Array.isArray(input.askCalls) ? input.askCalls : [];
  const askIndex = createAskCallIndex();
  const contexts = new Map();
  let queryCount = 0;
  const PERMISSION_USAGE_PAGE_SIZE = 20;

  const stop = () => {
    if (aborted(signal)) return 'cancelled';
    if (Number.isFinite(deadline()) && deadline() <= 0) return 'timeout';
    return undefined;
  };
  const fail = (code, extra = {}) => ({
    status: code === 'CANCELLED' ? 'cancelled' : code === 'TIMEOUT' ? 'timeout' : 'error',
    code,
    tool: PERMISSION_USAGE_TOOL_NAME,
    message: textOfCode(code, language),
    ...(language === 'zh' ? { note: TOOL_TEXT[code]?.zh } : {}),
    ...extra,
  });
  const invalid = (field, reason, extra = {}) => fail('INVALID_ARGUMENTS', {
    argument: field,
    field,
    reason,
    message: language === 'zh' ? `请核对 ${field}：${reason}。` : `Check ${field}: ${reason}.`,
    ...extra,
  });
  const stopResult = () => {
    const state = stop();
    return state === undefined ? undefined : fail(state === 'cancelled' ? 'CANCELLED' : 'TIMEOUT');
  };

  const ancestorLevels = () => {
    if (Array.isArray(chain.levels) && chain.levels.length > 0) {
      return { perLevel: true, levels: chain.levels.map((level, index) => ({
        sessionId: typeof level?.sessionId === 'string' ? level.sessionId : undefined,
        depth: level?.depth === null ? null : Number.isSafeInteger(level?.depth) ? level.depth : index + 1,
        throughSeq: level?.throughSeq,
        role: typeof level?.role === 'string' ? level.role : relationOf(index + 1),
      })) };
    }
    if (Array.isArray(chain.ancestors) && chain.ancestors.length > 0) {
      return { perLevel: true, levels: chain.ancestors.map((sessionId, index) => ({
        sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        depth: index + 1,
        throughSeq: undefined,
        role: roleOfDepth(index + 1, chain.root === sessionId || (chain.root === undefined && index === chain.ancestors.length - 1)),
      })) };
    }
    const levels = [];
    if (typeof chain.parent === 'string') levels.push({ sessionId: chain.parent, depth: 1, throughSeq: undefined, role: 'parent' });
    if (typeof chain.root === 'string' && chain.root !== chain.parent && chain.root !== chainCurrent) levels.push({ sessionId: chain.root, depth: levels.length + 1, throughSeq: undefined, role: 'root' });
    return { perLevel: false, levels };
  };

  const scopeUnavailable = (scope, reason, fields, text) => fail('SCOPE_UNAVAILABLE', {
    scope, reason, ...fields,
    message: language === 'zh' ? text.zh : text.en,
    ...(language === 'zh' ? { note: text.zh } : {}),
  });
  const resolveScope = (scope) => {
    const relation = parseRelation(scope);
    if (relation.kind === 'ancestor' && relation.invalid === true) {
      return { ok: false, result: invalid('scope', 'ancestor:N 的 N 必须是正整数', { scope }) };
    }
    if (relation.kind === 'unknown') {
      return { ok: false, result: fail('SCOPE_UNAVAILABLE', {
        scope, reason: 'unknown-scope',
        message: language === 'zh' ? `scope "${String(scope)}" 只能是 current、parent、root 或 ancestor:N` : `scope "${String(scope)}" must be current, parent, root or ancestor:N`,
        ...(language === 'zh' ? { note: 'scope 只能是 current、parent、root 或 ancestor:N' } : {}),
      }) };
    }
    const { levels, perLevel } = ancestorLevels();
    let level;
    let depth;
    let role;
    if (relation.kind === 'root') {
      level = chain.root === chainCurrent ? { sessionId: chainCurrent, depth: 0 }
        : levels.find((item) => item.sessionId === chain.root) ?? (chain.root === undefined ? levels.find((item) => item.role === 'root') : undefined);
      if (level === undefined || level.sessionId === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'beyond-chain', { level: null, chainDepth: levels.length }, {
          en: `root has no session above the current one: this approval chain has ${levels.length} ancestor level(s)`,
          zh: `root 在当前会话之上没有对应会话：本次审批的会话链只有 ${levels.length} 级`,
        }) };
      }
      ({ depth } = level);
      role = 'root';
    } else if (relation.kind === 'ancestor') {
      depth = relation.depth;
      if (perLevel !== true && depth >= 2) {
        return { ok: false, result: scopeUnavailable(scope, 'depth-unknown', { level: depth, chainDepth: null }, {
          en: `ancestor:${depth} cannot be placed: this approval chain was handed over without per-level depth (only the direct ancestor and the last level are known); use parent for the direct ancestor or root for the last level`,
          zh: `ancestor:${depth} 无法定位：本次审批的会话链没有逐级深度信息（只知直接上级与链末）；直接上级用 parent，链末用 root`,
        }) };
      }
      level = levels.find((item) => item.depth === depth);
      if (level === undefined || level.sessionId === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'beyond-chain', { level: depth, chainDepth: levels.length }, {
          en: `ancestor:${depth} does not exist: this approval chain has ${levels.length} ancestor level(s) above the current session`,
          zh: `ancestor:${depth} 不存在：本次审批的会话链在当前会话之上只有 ${levels.length} 级`,
        }) };
      }
      role = relation.alias === 'parent' ? 'parent' : level.role;
    } else {
      if (currentCut === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', { level: 0, role: 'current' }, {
          en: `current session has no confirmed approval cut${cutMissing === undefined ? '' : ` (${cutMissing})`}; its history cannot be read for this approval and the latest history is not used instead`,
          zh: `current 会话没有可确认的接件上界${cutMissing === undefined ? '' : `（${cutMissing}）`}；本次审批不能读取该来源的历史材料，也不改用最新历史`,
        }) };
      }
      return { ok: true, scope, sessionId: chainCurrent, level: 0, role: 'current', bound: currentCut, basis: 'current' };
    }
    const { sessionId } = level;
    if (sessionId === chainCurrent) {
      if (currentCut === undefined) {
        return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', { level: 0, role: 'current' }, {
          en: `current session has no confirmed approval cut${cutMissing === undefined ? '' : ` (${cutMissing})`}; its history cannot be read for this approval and the latest history is not used instead`,
          zh: `current 会话没有可确认的接件上界${cutMissing === undefined ? '' : `（${cutMissing}）`}；本次审批不能读取该来源的历史材料，也不改用最新历史`,
        }) };
      }
      return { ok: true, scope, sessionId, level: 0, role: 'current', bound: currentCut, basis: 'current' };
    }
    const levelFields = { level: depth, role };
    if (level.throughSeq === null) {
      return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', levelFields, {
        en: `${role} (ancestor:${depth}) has no confirmed approval cut, so its material cannot be read for this approval`,
        zh: `${role}（ancestor:${depth}）没有可确认的接件上界，本次审批不能读取该来源的材料`,
      }) };
    }
    if (Number.isSafeInteger(level.throughSeq) && level.throughSeq >= -1) return { ok: true, scope, sessionId, ...levelFields, bound: level.throughSeq, basis: 'ancestor' };
    const recorded = cutSeqs === undefined ? undefined : cutSeqs[sessionId];
    if (!Number.isSafeInteger(recorded) || recorded < -1) {
      return { ok: false, result: scopeUnavailable(scope, 'throughSeq-null', levelFields, {
        en: `${role} (ancestor:${depth}) has no confirmed approval cut, so its material cannot be read for this approval`,
        zh: `${role}（ancestor:${depth}）没有可确认的接件上界，本次审批不能读取该来源的材料`,
      }) };
    }
    return { ok: true, scope, sessionId, ...levelFields, bound: recorded, basis: 'ancestor' };
  };

  const contextFor = (id, bound, observedEvents = []) => {
    if (!contexts.has(id)) {
      const context = { ...sourceContext(intake, id, bound), ...createAskCallIndex() };
      if (chain.lineage) {
        context.lineage = chain.lineage;
        const source = chain.lineage.find((item) => item.sessionId === id);
        context.inherited ??= source?.inherited;
        context.from ??= source?.from;
      }
      for (const call of askCalls) {
        if (call.sessionId === id && call.seq <= bound) indexAskCall(context, call.kind, call.callId, call.name, call.arguments, id, call.seq, call);
      }
      contexts.set(id, context);
    }
    const context = contexts.get(id);
    for (const event of observedEvents) {
      if (event.type === 'plugin:timeline/import' && event.data?.continuation?.id) context.controls.add(event.data.continuation.id);
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        const start = event.type !== 'tool/call';
        indexAskCall(context, start ? 'start' : 'call', start ? event.data.subCallId : event.data.callId, event.data.name, event.data.arguments, id, event.seq, event.data);
      }
    }
    return context;
  };

  const fetchEvent = async (sessionId, bound, eventSeq) => {
    if (typeof reader.observe !== 'function') return { ok: false };
    try {
      const observed = await reader.observe(sessionId, { projectionMode: 'none' });
      if (observed?.ok !== true) return { ok: false };
      let events = [];
      if (typeof observed.readRange === 'function') {
        // 只读取目标事件；仍受本来源接件上界约束。
        events = await observed.readRange(eventSeq - 1, Math.min(eventSeq + 1, bound + 1), 1, () => deadline());
      } else if (Array.isArray(observed.events)) {
        events = observed.events.filter((event) => event.seq === eventSeq);
      }
      const event = events.find((item) => item?.seq === eventSeq);
      return { ok: true, event, inheritedEventCount: observed.inheritedEventCount, header: observed.header };
    } catch {
      return { ok: false };
    }
  };

  const query = async (args) => {
    const stopped = stopResult();
    if (stopped !== undefined) return stopped;
    queryCount += 1;
    if (approvalId === undefined) return fail('APPROVAL_BINDING_MISMATCH');
    if (!isPlainObject(args)) return invalid('arguments', 'must be an object');
    for (const key of Object.keys(args)) {
      if (!['sources', 'unit', 'once', 'cursor', 'afterPath', 'afterLine'].includes(key)) {
        return invalid(key, 'unknown-field');
      }
    }
    if (args.afterPath !== undefined || args.afterLine !== undefined) return invalid('cursor', 'do-not-supply-afterPath-or-afterLine');
    if (!Array.isArray(args.sources) || args.sources.length === 0) return invalid('sources', 'must be a non-empty array');
    if (args.unit !== undefined && !PERMISSION_UNITS.includes(args.unit)) return invalid('unit', 'must-be-attempt-effect-or-unknown');
    if (args.once !== undefined && typeof args.once !== 'boolean') return invalid('once', 'must-be-boolean');
    if (args.cursor !== undefined && (typeof args.cursor !== 'string' || args.cursor.length === 0)) return invalid('cursor', 'must-be-non-empty-string');
    if (args.cursor !== undefined && args.sources !== undefined && args.sources.length === 0) return invalid('sources', 'must-be-non-empty-array');
    const rawSources = [];
    for (const item of args.sources) {
      if (!isPlainObject(item)) return invalid('sources', 'each-source-must-be-an-object');
      for (const key of Object.keys(item)) {
        if (!['scope', 'eventSeq', 'offset'].includes(key)) return invalid('sources', `unknown-field:${key}`);
      }
      if (typeof item.scope !== 'string' || item.scope.length === 0) return invalid('sources.scope', 'must-be-non-empty-string');
      if (!Number.isSafeInteger(item.eventSeq) || item.eventSeq < 0) return invalid('sources.eventSeq', 'must-be-non-negative-integer');
      if (item.offset !== undefined && (!Number.isSafeInteger(item.offset) || item.offset < 0)) return invalid('sources.offset', 'must-be-non-negative-integer');
      rawSources.push({
        scope: item.scope,
        eventSeq: item.eventSeq,
        offset: item.offset ?? 0,
        offsetProvided: item.offset !== undefined,
      });
    }
    const unit = args.unit ?? 'unknown';
    const onceProvided = args.once !== undefined;
    const once = args.once === true;
    const ledgerForCall = ledger;
    const bindingApproval = { ...binding, ...(approvalId === undefined ? {} : { approvalId }) };

    // 重新定位来源并核对它们属于已核实用户授权原文；不读取旁支会话正文。
    const resolved = [];
    for (const raw of rawSources) {
      const stoppedNow = stopResult();
      if (stoppedNow !== undefined) return stoppedNow;
      const scope = resolveScope(raw.scope);
      if (!scope.ok) return scope.result;
      const bound = scope.bound;
      if (raw.eventSeq > bound) {
        return fail('EVENT_NOT_FOUND', { scope: raw.scope, eventSeq: raw.eventSeq, message: language === 'zh' ? '该事件序号不在本次可读取的范围内；空结果不证明没有相关要求。' : 'That event number is outside the readable range for this request; an empty result does not rule out relevant instructions.' });
      }
      const fetched = await fetchEvent(scope.sessionId, bound, raw.eventSeq);
      if (!fetched.ok) return fail('EVENT_UNAVAILABLE');
      if (fetched.ok && fetched.event === undefined) {
        return fail('EVENT_NOT_FOUND', { scope: raw.scope, eventSeq: raw.eventSeq });
      }
      const event = fetched.event;
      const context = contextFor(scope.sessionId, bound, []);
      if (context.inherited === undefined) context.inherited = fetched.inheritedEventCount;
      if (context.from === undefined) context.from = fetched.header?.parentSession;
      const classification = classifyEvent(event, context);
      if (classification.category !== 'user-authority') {
        return fail('SOURCE_NOT_USER', { scope: raw.scope, eventSeq: raw.eventSeq });
      }
      const facts = sourceFacts(event, context);
      const canonicalSession = facts.inherited === true ? (facts.originalSession ?? scope.sessionId) : scope.sessionId;
      const canonicalSeq = facts.originalSeq ?? raw.eventSeq;
      const message = messageOf(event);
      const text = textOf(message?.content);
      const answerText = classification.questionAnswer === undefined ? '' : askAnswerTextOf(classification.questionAnswer);
      const originalText = text.length > 0 ? text : answerText;
      if (raw.offsetProvided && (originalText.length === 0 || raw.offset >= originalText.length)) {
        return fail('INVALID_TEXT_OFFSET', {
          scope: raw.scope,
          eventSeq: raw.eventSeq,
          offset: raw.offset,
          ...(originalText.length > 0 ? { last: originalText.length - 1 } : {}),
        });
      }
      resolved.push({
        scope: raw.scope,
        eventSeq: raw.eventSeq,
        offset: raw.offset,
        offsetProvided: raw.offsetProvided,
        sessionId: canonicalSession,
        canonicalSessionId: canonicalSession,
        canonicalSeq,
        inherited: facts.inherited === true,
      });
    }

    const queryKey = querySignature({ sources: resolved.map((item) => ({ baseKey: baseKeyOf(item.sessionId, item.canonicalSeq), offset: item.offset, offsetProvided: item.offsetProvided })), unit, once: once, onceProvided });
    const ledgerSources = resolved.map((item) => ({
      sessionId: item.sessionId,
      eventSeq: item.canonicalSeq,
      offset: item.offset,
      offsetProvided: item.offsetProvided,
      scope: item.scope,
      requestedEventSeq: item.eventSeq,
    }));
    // 记录本次申请读到的来源位置（不含正文），供同一任务并发时的来源核对。
    const approvalRecord = ledgerForCall._state.approvals.get(approvalId);
    if (approvalRecord !== undefined && approvalRecord.identity?.digest !== undefined) {
      const identity = identityOf(bindingApproval, approvalId);
      if (identity.digest !== approvalRecord.identity.digest) return fail('APPROVAL_BINDING_MISMATCH');
      for (const item of resolved) {
        const base = baseKeyOf(item.sessionId, item.canonicalSeq);
        if (base !== undefined) {
          approvalRecord.visibleSourceKeys ??= new Set();
          approvalRecord.visibleSourceKeys.add(base);
        }
      }
    }

    let cursorState;
    if (args.cursor !== undefined) {
      cursorState = ledgerForCall._state.cursors.get(args.cursor);
      if (cursorState === undefined || cursorState.approvalId !== approvalId) return fail('CURSOR_INVALID');
      if (cursorState.queryKey !== queryKey) return fail('CURSOR_MISMATCH');
      if (!Number.isSafeInteger(cursorState.nextIndex) || cursorState.nextIndex < 0) return fail('CURSOR_EXPIRED');
      // 续查时重新定位当前状态；若限制已失效也在下面按当前状态重新给出。
      ledgerForCall._state.cursors.delete(args.cursor);
    }
    const previousQuery = args.cursor !== undefined && cursorState !== undefined ? cursorState.previous : undefined;
    const queried = ledgerForCall.query({
      approvalId,
      binding: bindingApproval,
      sources: ledgerSources,
      unit,
      once,
      onceProvided,
      previousQuery,
      now,
    });
    if (queried.approvalId === undefined) return fail('APPROVAL_BINDING_MISMATCH');
    const approval = ledgerForCall._state.approvals.get(approvalId);
    if (approval === undefined) return fail('APPROVAL_BINDING_MISMATCH');
    const limit = queried.limit;
    const pageStart = cursorState?.nextIndex ?? 0;
    if (cursorState !== undefined && pageStart > queried.allOps.length) return fail('CURSOR_EXPIRED');
    const pageOps = queried.allOps.slice(pageStart, pageStart + PERMISSION_USAGE_PAGE_SIZE);
    const hasMore = pageStart + PERMISSION_USAGE_PAGE_SIZE < queried.allOps.length;
    const actions = pageOps.map((op) => ({
      ref: actionRefFor(approval, op.id),
      status: op.status,
      started: op.started,
      effect: op.effect,
      evidence: op.evidence.map((item) => item.code).filter((code, index, arr) => arr.indexOf(code) === index),
    }));
    const candidateFacts = queried.candidates.map((candidate) => ({
      ref: candidate.ref,
      state: candidate.state,
      facts: candidate.facts,
      sources: resolved.map((item) => ({
        scope: item.scope,
        eventSeq: item.eventSeq,
        ...(item.offsetProvided ? { offset: item.offset } : {}),
      })),
      actions: candidate.actionIds.map((id) => ledgerForCall._state.operations.get(id)).filter(Boolean).map((op) => ({
        ref: actionRefFor(approval, op.id),
        status: op.status,
        evidence: op.evidence.map((item) => item.code).filter((code, index, arr) => arr.indexOf(code) === index),
      })),
    }));

    // 回显位置按本次请求的 scope/eventSeq；同一条里的 offset 只在调用者给出时出现。
    const echoSources = queried.sourceItems.map((item) => ({
      scope: item.scope,
      eventSeq: item.requestedEventSeq ?? item.eventSeq,
      ...(item.offsetProvided === true ? { offset: item.offset } : {}),
    }));

    const messageParts = [];
    if (queried.changed) messageParts.push(TOOL_TEXT_PAIRS.changed[language]);
    else if (actions.length > 0 || candidateFacts.length > 0) messageParts.push(TOOL_TEXT_PAIRS.related[language]);
    else messageParts.push(TOOL_TEXT_PAIRS.noRelated[language]);
    const notes = [];
    // 来源位置：只列本次调用者自己给出的原文位置。
    for (const source of echoSources) {
      notes.push(language === 'zh'
        ? `相关原文：${source.scope}，事件 ${source.eventSeq}。`
        : `Related source: ${source.scope}, event ${source.eventSeq}.`);
      if (source.offset !== undefined) {
        notes.push(language === 'zh' ? `相关事项的字符位置：${source.offset}。` : `Character offset of the relevant passage: ${source.offset}.`);
      }
    }
    const unitInfo = queried.unitInfo;
    if (limit === undefined) {
      // 没有已识别的限制时，不把调用者传入的 unit 回显成已核实事实；仅在确有候选/歧义时说明计次未确认。
      if (once && onceProvided) notes.push(UNIT_LABEL.unknown[language]);
    } else if (unitInfo.unitConflict || unitInfo.unit === 'mixed' || unitInfo.unit === 'unknown') {
      notes.push(UNIT_LABEL.unknown[language]);
      notes.push(UNIT_LABEL.attempt[language]);
      notes.push(UNIT_LABEL.effect[language]);
    } else {
      notes.push(UNIT_LABEL[unitInfo.unit][language]);
    }
    notes.push(TOOL_TEXT_PAIRS.sourcePosition[language]);
    for (const action of actions) {
      const parts = [];
      parts.push(language === 'zh' ? `操作 ${action.ref}` : `Action ${action.ref}`);
      if (ACTION_TEXT[action.status] !== undefined) parts.push(ACTION_TEXT[action.status][language]);
      const evidenceTexts = action.evidence
        .map((code) => EVIDENCE_TEXT[code]?.[language] ?? null)
        .filter((item) => item !== null);
      if (evidenceTexts.length > 0) {
        parts.push(language === 'zh' ? `依据：${evidenceTexts.join('；')}。` : `Evidence: ${evidenceTexts.join('; ')}.`);
      }
      notes.push(parts.join(' '));
    }
    const payload = {
      status: 'ok',
      tool: PERMISSION_USAGE_TOOL_NAME,
      sources: echoSources,
      ...(limit === undefined ? {} : {
        limit: {
          ref: queried.limitRef,
          version: queried.limitVersion,
          unit: unitInfo.unit,
          ...(unitInfo.unitConflict ? { unitConflict: true } : {}),
          facts: queried.facts,
          state: queried.limitState,
          once: true,
        },
      }),
      actions,
      ...(candidateFacts.length > 0 ? { candidates: candidateFacts } : {}),
      gaps: actions.length === 0 && candidateFacts.length === 0 ? ['no-related-actions-in-checked-range'] : [],
      ...(queried.changed ? { changed: true } : {}),
      ...(hasMore ? { hasMore: true, truncated: true } : {}),
      ...(hasMore ? (() => {
        const cursor = `pcur-${++ledgerForCall._state.cursorSequence}-${randomBytes(3).toString('hex')}`;
        ledgerForCall._state.cursors.set(cursor, {
          approvalId,
          queryKey,
          nextIndex: pageStart + PERMISSION_USAGE_PAGE_SIZE,
          previous: { limitVersion: queried.limitVersion },
          at: now,
        });
        approval.cursorIds.add(cursor);
        return { nextCursor: cursor };
      })() : {}),
      message: messageParts.join(' '),
      notes,
    };
    return payload;
  };

  return {
    definitions: PERMISSION_USAGE_TOOL_DEFINITIONS,
    execute: async (name, args) => {
      if (name !== PERMISSION_USAGE_TOOL_NAME) return fail('INVALID_ARGUMENTS', { argument: 'tool' });
      try {
        return await query(args);
      } catch {
        // 只返回固定故障句；内部错误详情不进入模型上下文。
        return fail('INTERNAL');
      }
    },
    state: () => ({ queried: contexts.size, queries: queryCount }),
  };
}

function approvalIdOf(binding) {
  if (typeof binding?.approvalId === 'string' && binding.approvalId.length > 0) return binding.approvalId;
  return undefined;
}

/**
 * 为审查工具集建立许可使用工具。输入与历史工具共享会话链、上界、读取器和时钟。
 */
export function createPermissionUsageTools(input = {}) {
  return createPermissionTools(input);
}
