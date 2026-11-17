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
 * @module dsh-approve-for-me/pending-state
 */

/** 允许的状态取值（design §7.4）：审查中与已交人工；写错值按 `reviewing` 处理，避免把未知状态抛给界面。 */
export const PENDING_STATES = Object.freeze(['reviewing', 'waiting-human']);

/** 交人工条目的原因类别（design §7.4）：`deny` 模型判定拒绝、`timeout` 审查超时、`queue-timeout` 排队等待超时（审查未执行，结算环节 stage=queue；转人工时不冒充审查超时）、`error` 通道故障。 */
export const PENDING_CAUSES = Object.freeze(['deny', 'timeout', 'queue-timeout', 'error']);

/** 时限归属：审查时限或人工时限。 */
export const DEADLINE_KINDS = Object.freeze(['review', 'human']);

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
 * 创建状态登记表。
 * @param {{now?: () => number}} [deps] - 注入点；`now` 便于测试注入时钟。
 * @returns {{set: (sessionId: string, record: object) => void, clear: (sessionId: string, callId: string) => void, list: (sessionId: string) => object[]}} 登记表。
 */
export function createPendingState(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  /** sessionId → (callId → 记录)；用 Map 保持写入顺序，客户端按 callId 取自己那一条。 */
  const bySession = new Map();

  /**
   * 归一化一条记录；缺字段填安全默认，非法状态按 `reviewing`、非法原因类别按 `error`
   * （原因子句走「未取得有效结论」，design §7.4）。materialFixed 取布尔三值（design §7.4）：
   * true＝审查开始回调已触达（材料截止位置已定）、false＝排队段或未进入审查即转人工、
   * null＝缺失或非法（未知按保守呈现，客户端不推测）。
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
      // H7 应答寻址与卡片自带内容（design §12.5）：approvalId 供 answerPending 按址兑现本条；
      // toolName、command 与 escalationReason 让接管卡不再依赖会话投影查工具名、命令与理由
      // （toolName 服务于理由缺席时「工具 {toolName} 请求越权执行」模板回落）。缺席给安全默认
      // （空串＝客户端隐藏对应区块；approvalId 空串的条目不可应答，只展示）。escalationReason
      // 是 `string | {en, zh?}` union（normalizeEscalationReason 归一）。
      approvalId: typeof record?.approvalId === 'string' ? record.approvalId : '',
      toolName: typeof record?.toolName === 'string' ? record.toolName : '',
      command: typeof record?.command === 'string' ? record.command : '',
      escalationReason: normalizeEscalationReason(record?.escalationReason),
      updatedAt: now(),
    };
  }

  return {
    /**
     * 写入（或覆盖）一条状态。
     * @param {string} sessionId - 会话 id。
     * @param {object} record - `{ callId, state, cause?, reason?, startedAt?, deadlineAt?, deadlineKind?, materialFixed?, approvalId?, toolName?, command?, escalationReason? }`
     * （`escalationReason` 为 `string | {en, zh?}`，design §12.5；`materialFixed` 为
     * `boolean | null`，design §7.4）。
     * @returns {void}
     */
    set(sessionId, record) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const entry = normalize(record);
      if (entry.callId.length === 0) return;
      let bucket = bySession.get(sessionId);
      if (bucket === undefined) {
        bucket = new Map();
        bySession.set(sessionId, bucket);
      }
      bucket.set(entry.callId, entry);
    },

    /**
     * 删除一条状态；会话桶空了就一并移除。
     * @param {string} sessionId - 会话 id。
     * @param {string} callId - 调用 id。
     * @returns {void}
     */
    clear(sessionId, callId) {
      const bucket = bySession.get(sessionId);
      if (bucket === undefined) return;
      bucket.delete(callId);
      if (bucket.size === 0) bySession.delete(sessionId);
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
  };
}

export default createPendingState;
