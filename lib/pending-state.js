/**
 * dsh-approve-for-me — 审批卡片的自动审批状态（供客户端轮询）。
 *
 * gate 在接管路径上把当前状态写进来，客户端从 `approveForMe/pendingState` 读，在插件接管卡
 * （输入条上方，design §12.5）里显示「正在自动审批 / 等待你决定」与倒计时（design §7.4）。
 * 轮询失败由客户端降级显示：保留最后一次成功条目并标注刷新失败，从未成功读取时不渲染
 * 卡片；服务端审批与时限不因显示失败取消或重置（requirements §6.3）。
 *
 * 这是**内存态**：由协调域创建并跨配置代次共用（design §5.1.1——重建后新代仍读得到
 * 旧代条目），进程重启即丢失；条目在结算收尾删除（gate 的 `finally`）。客户端只是显示方，
 * 状态、时限与材料固定状态（materialFixed，design §7.4）的唯一权威在本模块的写入方（gate），
 * 客户端不推测——deadlineAt／deadlineKind 只服务倒计时，不从截止时刻推断材料状态。
 * 交人工条目另带终态评分投影（评分投影来源区分·复审）：字段名与终态记录同源，只在判定确实携带时
 * 在场；模型原理由原文不在此透传（只在审查记录的安全摘要里可读）。
 * @module dsh-approve-for-me/pending-state
 */

import { AUTHORIZATION_LEVEL_VALUES, RISK_LEVEL_VALUES, RISK_POLICY_CONTRADICTION } from './risk-policy.js';
import { MASKED_PROJECTION } from './record-fields.js';

/**
 * 允许的状态取值（design §7.4）：审查中与已交人工；写错值按 `reviewing` 处理，避免把未知状态抛给界面。
 * 【发送确认暂停恢复】（design §4.2b/§5.1.2）增列发送确认等待两态：`waiting-evidence`＝审查暂停在确认
 * 面（三窗已释放、票据在场，人工面此时不可答）、`resuming-evidence`＝作答已生效、续体
 * 已按 FIFO 重入调度（只读投影，不可作答）。
 */
export const PENDING_STATES = Object.freeze(['reviewing', 'waiting-human', 'waiting-evidence', 'resuming-evidence']);

/** 交人工条目的原因类别（design §7.4）：`deny` 模型判定拒绝、`timeout` 审查超时、`queue-timeout` 排队等待超时（审查未执行，结算环节 stage=queue；转人工时不冒充审查超时）、`error` 通道故障。 */
export const PENDING_CAUSES = Object.freeze(['deny', 'timeout', 'queue-timeout', 'error']);

/** 时限归属：审查时限或人工时限。 */
export const DEADLINE_KINDS = Object.freeze(['review', 'human']);

/**
 * 材料阶段（design §12.5 材料状态权威）：服务端按固定范围是否实际建立投影六态——
 * `queued`＝排队未固定、`sealing`＝正在建立（已取得执行位、封存未落定）、`sealed`＝已固定
 * （封存路径确认建立，与 materialFixed=true 同拍）、`seal-failed`＝建立失败、`unreviewed`＝
 * 从未进入审查（排队超时、队列已满、冷却未执行）、`unknown`＝缺失或非法（保守呈现）。
 * 不能用同一个 false 猜测原因；迟到的封存结果不得重新登记已结束条目（以结算为界）。
 */
export const MATERIAL_STAGES = Object.freeze(['queued', 'sealing', 'sealed', 'seal-failed', 'unreviewed', 'unknown']);

/**
 * 终态评分投影的逐字段报告状态闭集（评分投影来源区分·复审，与审查结论的 `fieldStatus` 同源）：
 * `reported`＝模型给出有效值、`missing`＝字段缺席、`invalid`＝值在场但不在协议闭集；
 * 理由（`reasonStatus`）只有 `reported`／`missing` 两值。缺失或非法在状态表里归 `unknown`。
 */
export const PENDING_FIELD_STATUSES = Object.freeze(['reported', 'missing', 'invalid']);

/** 理由字段的报告状态闭集（没有「值非法」形态：空串与非字符串都按未提供）。 */
export const PENDING_REASON_STATUSES = Object.freeze(['reported', 'missing']);

/** 逐字段取值来源闭集（`model`＝模型实报、`plugin-default`＝插件按既有规则补写）。 */
export const PENDING_FIELD_SOURCES = Object.freeze(['model', 'plugin-default']);

/** 模型原建议闭集：只认协议值 allow／deny，其余形态不落状态表。 */
export const PENDING_REPORTED_OUTCOMES = Object.freeze(['allow', 'deny']);

/**
 * 终态评分投影的字段名（评分投影来源区分·复审，与 gate 的 `scoreRecordProjectionOf` 同键名）：
 * 风险／授权判定携带值、模型原建议、逐字段报告状态与取值来源、非通道否决分类。模型原理由
 * 原文（`modelReason`）**不在此表**——它只在审查记录的安全摘要里可读（已脱敏并按字节界
 * 裁剪），状态表即使收到该键也丢弃，不向客户端透传。
 */
const SCORE_PROJECTION_KEYS = Object.freeze([
  'risk',
  'auth',
  'reportedOutcome',
  'riskStatus',
  'authStatus',
  'reasonStatus',
  'riskSource',
  'authSource',
  'reasonSource',
  'nonChannelVeto',
]);

/**
 * 归一化升权申请理由（design §12.5 `string | LocalizedText` union 承载）：字符串原样
 * （含空串——旧后端条目与「无理由」都走这支）；对象只认字符串键 en/zh，且 `en`
 * （协议必填回退键）须非空才成立——`zh` 允许空串原样保留（空分支是合法值，键缺席才回退
 * en，design §12.5）——与 gate 侧 validation 同口径；其余形态按缺省（空串）处理，客户端按
 * 「工具 {toolName} 请求越权执行」模板回落。对象不再丢弃、不在服务端压成字符串：语言分支
 * 的选择发生在各客户端页面。
 * @param {unknown} value - 原始字段值。
 * @returns {string | {en: string, zh?: string}} 归一化理由。
 */
function normalizeEscalationReason(value) {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.en === 'string' && value.en.length > 0) {
      const branches = { en: value.en };
      if (typeof value.zh === 'string') branches.zh = value.zh;
      return branches;
    }
  }
  return '';
}

/**
 * 归一一条记录的终态评分投影（评分投影来源区分·复审）：字段只在写入记录确实携带投影时出现——与
 * gate 的投影同口径，旧判定／门面替身缺项不补造，无投影的条目保持旧形状。携带时值字段取
 * 已知闭集：`risk`／`auth` 只认审查器同一闭集内的等级（risk-policy 共享常量），
 * `nonChannelVeto` 只认已知稳定分类（目前仅 `risk-policy-contradiction`），闭集外与空串
 * 一律 null；状态／来源不在闭集内归 `unknown`；`modelReason` 不接收。未知键仍由
 * `normalize` 的固定字段白名单丢弃（不整体透传）。
 * @param {object} record - 原始记录。
 * @returns {object | undefined} 投影字段；记录未携带任何投影键时为 `undefined`。
 */
function scoreProjectionOf(record) {
  if (record === null || typeof record !== 'object') return undefined;
  if (!SCORE_PROJECTION_KEYS.some((key) => record[key] !== undefined)) return undefined;
  const statusOf = (value, known) => (known.includes(value) ? value : 'unknown');
  const valueOf = (value, known) => (known.includes(value) ? value : null);
  return {
    risk: valueOf(record.risk, RISK_LEVEL_VALUES),
    auth: valueOf(record.auth, AUTHORIZATION_LEVEL_VALUES),
    reportedOutcome: PENDING_REPORTED_OUTCOMES.includes(record.reportedOutcome)
      ? record.reportedOutcome
      : null,
    riskStatus: statusOf(record.riskStatus, PENDING_FIELD_STATUSES),
    authStatus: statusOf(record.authStatus, PENDING_FIELD_STATUSES),
    reasonStatus: statusOf(record.reasonStatus, PENDING_REASON_STATUSES),
    riskSource: statusOf(record.riskSource, PENDING_FIELD_SOURCES),
    authSource: statusOf(record.authSource, PENDING_FIELD_SOURCES),
    reasonSource: statusOf(record.reasonSource, PENDING_FIELD_SOURCES),
    nonChannelVeto: record.nonChannelVeto === RISK_POLICY_CONTRADICTION ? record.nonChannelVeto : null,
  };
}

/**
 * 原文态理由投影（design §8.2.1，与 gate 的 `maskedReasonProjectionOf` 同口径）：非空自由文本
 * 换固定遮蔽标记；空串保持空——原本没有自由文本的理由（超时等）不补造遮蔽。已是遮蔽标记
 * 的文本原样返回（幂等）。
 * @param {unknown} text - 理由文本（归一化后为字符串；非字符串原样返回）。
 * @returns {unknown} 遮蔽后的文本。
 */
function maskedReasonTextOf(text) {
  return typeof text === 'string' && text.length > 0 ? MASKED_PROJECTION : text;
}

/**
 * 就地遮蔽一条条目的全部自由理由字段（同意生效重投影，design §8.2.1）：`escalationReason`
 * 的字符串形态或 en／zh 各分支（请求的 `displayReason`／`reason` 由写入方归一到此字段），
 * 以及 `reason`（审查结论带出的卡片理由，与审计 `fields.reason` 同源）。对象形态换新对象
 * （写入方可能仍持有原对象）；结构化字段（状态、原因类别、评分投影）不在此处。
 * @param {object} entry - 归一化后的条目。
 * @returns {boolean} 是否有字段发生变化。
 */
function maskReasonFieldsOf(entry) {
  const escalation = entry.escalationReason;
  let escalationChanged = false;
  if (typeof escalation === 'string') {
    if (maskedReasonTextOf(escalation) !== escalation) {
      entry.escalationReason = MASKED_PROJECTION;
      escalationChanged = true;
    }
  } else if (escalation !== null && typeof escalation === 'object') {
    const masked = { en: maskedReasonTextOf(escalation.en) };
    if (typeof escalation.zh === 'string') masked.zh = maskedReasonTextOf(escalation.zh);
    if (masked.en !== escalation.en || masked.zh !== escalation.zh) {
      entry.escalationReason = masked;
      escalationChanged = true;
    }
  }
  const reason = maskedReasonTextOf(entry.reason);
  const reasonChanged = reason !== entry.reason;
  if (reasonChanged) entry.reason = reason;
  return escalationChanged || reasonChanged;
}

/**
 * 创建状态登记表。
 * @param {{now?: () => number}} [deps] - 注入点；`now` 便于测试注入时钟。
 * @returns {{set: (sessionId: string, record: object) => void, clear: (sessionId: string, approvalId: string) => void, list: (sessionId: string) => object[]}} 登记表。
 */
export function createPendingState(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  /** sessionId → (条目键 → 记录)；条目键＝approvalId（投递唯一，design §12.5），用 Map 保持写入
   * 顺序。同 callId 的多次投递各自成键并存；callId 只用于关联原工具调用，不用于定位可答投递。 */
  const bySession = new Map();
  /** 会话级修订号（design §7.1 会话侧栏）：sessionId → 单调递增计数——每次写入／删除
   * 递增，侧栏轻量读取只比修订号即可判定「自上次读取后是否变化」，不必逐条比对。 */
  const revisions = new Map();
  const bumpRevision = (sessionId) => {
    revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
  };

  /**
   * 条目键：可寻址条目（approvalId 非空）用 approvalId；不可寻址条目回落 `call:` 前缀的
   * callId（仅供展示、不可应答；同 callId 的多条此类条目共用一个展示键）。
   * @param {object} entry - 归一化后的记录。
   * @returns {string} 条目键。
   */
  function entryKeyOf(entry) {
    return entry.approvalId.length > 0 ? entry.approvalId : `call:${entry.callId}`;
  }

  /**
   * 归一化一条记录；缺字段填安全默认，非法状态按 `reviewing`、非法原因类别按 `error`
   * （原因子句走「未取得有效结论」，design §7.4）。materialFixed 取布尔三值（design §7.4）：
   * true＝审查开始回调已触达（材料截止位置已定）、false＝排队段或未进入审查即转人工、
   * null＝缺失或非法（未知按保守呈现，客户端不推测）。
   * 终态评分投影（评分投影来源区分·复审）按 `scoreProjectionOf` 白名单接收：只在写入记录确实携带时
   * 在场，未知键丢弃，模型原理由原文不接收。
   * @param {object} record - 原始记录。
   * @returns {object} 归一化结果。
   */
  function normalize(record) {
    const state = PENDING_STATES.includes(record?.state) ? record.state : 'reviewing';
    const cause = PENDING_CAUSES.includes(record?.cause) ? record.cause : 'error';
    const deadlineAt = Number.isFinite(record?.deadlineAt) ? record.deadlineAt : null;
    const deadlineKind = deadlineAt === null || !DEADLINE_KINDS.includes(record?.deadlineKind)
      ? null
      : record.deadlineKind;
    const materialFixed = typeof record?.materialFixed === 'boolean' ? record.materialFixed : null;
    const materialStage = MATERIAL_STAGES.includes(record?.materialStage) ? record.materialStage : 'unknown';
    return {
      callId: typeof record?.callId === 'string' ? record.callId : '',
      state,
      cause,
      reason: typeof record?.reason === 'string' ? record.reason : '',
      startedAt: Number.isFinite(record?.startedAt) ? record.startedAt : now(),
      deadlineAt,
      deadlineKind,
      // 材料固定状态投影（design §7.4）：服务端写入方（gate）是唯一权威——客户端不得由
      // 截止时刻推断材料状态（deadlineAt/deadlineKind 只服务倒计时）。
      materialFixed,
      // 材料阶段（design §12.5 六态）：fixed 布尔之外的成因区分；写入方按封存路径实际建立
      // 投影，与 materialFixed=true 同拍置 sealed。缺失或非法归 unknown，客户端保守呈现。
      materialStage,
      // H7 应答寻址与卡片自带内容（design §12.5）：approvalId 供 answerPending 按址兑现本条，
      // 也是本表的条目键；toolName、command 与 escalationReason 让接管卡不再依赖会话投影查
      // 工具名、命令与理由（toolName 服务于理由缺席时「工具 {toolName} 请求越权执行」模板回落）。
      // 缺席给安全默认（空串＝客户端隐藏对应区块；approvalId 空串的条目不可应答，只展示）。
      // escalationReason 是 `string | {en, zh?}` union（normalizeEscalationReason 归一）。
      approvalId: typeof record?.approvalId === 'string' ? record.approvalId : '',
      toolName: typeof record?.toolName === 'string' ? record.toolName : '',
      command: typeof record?.command === 'string' ? record.command : '',
      // 命令投影的遮蔽档位与备用形态（同意生效重投影：同意生效即时重投影）：commandMasked＝当前
      // 展示的是固定遮蔽标记（真值）；commandDigest＝同命令的遮蔽形态（写入方随卡片一并落，
      // 供 remaskCommand 在同意生效时切换，不在切换点重新生成——与登记时点同源）。
      ...(record?.commandMasked === true ? { commandMasked: true } : {}),
      ...(typeof record?.commandDigest === 'string' && record.commandDigest.length > 0
        ? { commandDigest: record.commandDigest }
        : {}),
      escalationReason: normalizeEscalationReason(record?.escalationReason),
      // 终态评分投影（评分投影来源区分·复审）：与终态记录、审查记录同键名。只在写入记录确实携带
      // 投影时出现（值字段 null／状态来源 unknown 的分支见 scoreProjectionOf），旧条目与
      // 未携带投影的条目不加键——客户端据此区分「本次判定没有投影」与「投影值未知」。
      ...(scoreProjectionOf(record) ?? {}),
      updatedAt: now(),
    };
  }

  return {
    /**
     * 写入（或覆盖）一条状态：按 approvalId 覆盖**同一投递**的阶段更新；同 callId 的其他
     * 投递不受影响（design §12.5）。
     * @param {string} sessionId - 会话 id。
     * @param {object} record - `{ callId, state, cause?, reason?, startedAt?, deadlineAt?, deadlineKind?, materialFixed?, materialStage?, approvalId?, toolName?, command?, escalationReason? }`
     * （`escalationReason` 为 `string | {en, zh?}`，design §12.5；`materialFixed` 为
     * `boolean | null`，design §7.4；`materialStage` 为 MATERIAL_STAGES 闭集，design §12.5；
     * 另可带终态评分投影可选键 `risk?`／`auth?`／`reportedOutcome?`／`riskStatus?`／
     * `authStatus?`／`reasonStatus?`／`riskSource?`／`authSource?`／`reasonSource?`／
     * `nonChannelVeto?`——与 gate 终态记录同键名，评分投影来源区分·复审）。
     * @returns {void}
     */
    set(sessionId, record) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const entry = normalize(record);
      if (entry.approvalId.length === 0 && entry.callId.length === 0) return;
      let bucket = bySession.get(sessionId);
      if (bucket === undefined) {
        bucket = new Map();
        bySession.set(sessionId, bucket);
      }
      bucket.set(entryKeyOf(entry), entry);
      bumpRevision(sessionId);
    },

    /**
     * 删除一条状态；会话桶空了就一并移除。按 approvalId 寻址（与人工应答、自动结算和撤回
     * 的清理口径一致，design §12.5）：清理一条不影响同 callId 的其他投递。
     * @param {string} sessionId - 会话 id。
     * @param {string} approvalId - 审批实例 id。
     * @returns {void}
     */
    clear(sessionId, approvalId) {
      const bucket = bySession.get(sessionId);
      if (bucket === undefined) return;
      bucket.delete(approvalId);
      bucket.delete(`call:${approvalId}`);
      if (bucket.size === 0) bySession.delete(sessionId);
      bumpRevision(sessionId);
    },

    /**
     * 同意生效的重投影（design §8.2.1「同意生效时刷新卡片」，同意生效重投影）：生效 send 同意即
     * 按原文态收敛——该投递条目的**全部自由文本**在同一步换成固定遮蔽标记，不只命令：
     * 命令位换登记时点保存的遮蔽形态（commandDigest）并打 commandMasked；升权理由
     * （escalationReason 的字符串或 en／zh 各分支——请求的 displayReason／reason 由写入方
     * 归一到此字段）与卡片理由（reason，与审计 `fields.reason` 同源）非空即遮蔽，空串保持
     * 空（原本无自由文本的超时等理由不补造）。无命令的条目（command 为空、没有遮蔽备用
     * 形态）同样遮蔽理由。
     * 整次更新在一个同步段内完成：读侧（pendingState 投影、侧栏修订号）不会观察到「命令
     * 已遮蔽、理由仍原文」的中间态。只改本条目——同会话其他投递、结构化字段（状态、原因
     * 类别、评分投影）与其他会话不受影响；非原文态的条目不走本方法，其理由仍按出口清单
     * 脱敏后的形态展示。条目按 approvalId 跨会话寻址（投递唯一键）；修订号只在确有字段
     * 变化时递增——侧栏轮询据此重取。
     * @param {string} approvalId - 审批实例 id。
     * @returns {boolean} 是否发生了遮蔽（条目不存在、不可寻址或已全部遮蔽时为 false）。
     */
    remaskCommand(approvalId) {
      if (typeof approvalId !== 'string' || approvalId.length === 0) return false;
      for (const [sessionId, bucket] of bySession) {
        const entry = bucket.get(approvalId);
        if (entry === undefined) continue;
        let changed = false;
        // 命令位：已示明文（或出口脱敏全文）的命令换登记时点的遮蔽形态并打标记；空命令
        // 没有可切换的命令位。缺遮蔽备用形态却有命令文本时不保留原文——备用形态本就是
        // 固定遮蔽标记（gate 的 maskedProjectionOf），此处取同一常量，不派生任何内容。
        if (entry.commandMasked !== true && entry.command !== '') {
          entry.command = typeof entry.commandDigest === 'string' && entry.commandDigest.length > 0
            ? entry.commandDigest
            : MASKED_PROJECTION;
          entry.commandMasked = true;
          changed = true;
        }
        if (maskReasonFieldsOf(entry)) changed = true;
        if (changed === false) return false;
        entry.updatedAt = now();
        bumpRevision(sessionId);
        return true;
      }
      return false;
    },

    /**
     * 列出某会话的全部在飞状态。
     * @param {string} sessionId - 会话 id。
     * @returns {object[]} 记录数组（无则空数组）。
     */
    list(sessionId) {
      const bucket = bySession.get(sessionId);
      return bucket === undefined ? [] : [...bucket.values()];
    },

    /**
     * 会话级修订号（design §7.1 会话侧栏）：随本会话任何写入／删除单调递增；从未写过的
     * 会话为 0。侧栏读取按「修订号未变＝无需重算」使用，不承载其他语义。
     * @param {string} sessionId - 会话 id。
     * @returns {number} 修订号。
     */
    revisionOf(sessionId) {
      return revisions.get(sessionId) ?? 0;
    },
  };
}

export default createPendingState;
