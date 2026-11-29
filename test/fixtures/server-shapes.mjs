/**
 * 客户端测试夹具：服务端真实返回形状（design §8.6、§9.5.1、§7.2）。
 *
 * 字段集合从 `typert.host.js` 的结果 schema 派生，并由 `test/client-contract.test.mjs`
 * 用实际 zod schema 校验；客户端测试直接复用这些构造器，避免再按旧字段名伪造返回。
 * 只含服务端会投影的字段：列表行不含详情字段，详情在行字段上扩展，待决条目只含
 * `lib/runtime/human-channel.js` 的 `project()` 投影与 `pendingEntrySchema` 声明。
 */

/**
 * 构造一条记录列表行（`traceRecordListRowSchema`）。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 列表行。
 */
export const traceRow = (overrides = {}) => ({
  approvalId: "apA",
  sessionId: "s1",
  toolName: "pwsh",
  origin: "main",
  escalation: null,
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_002_500,
  queueMs: 100,
  reviewMs: 2000,
  humanWaitMs: null,
  finalOutcome: "rejected",
  decisionSource: "human",
  modelOutcome: "allow",
  actualModel: "zai/glm-5.3",
  effort: "low",
  risk: "low",
  riskSource: "model",
  authorization: "high",
  authorizationSource: "model",
  failureCategory: null,
  unpersisted: false,
  ...overrides,
});

/**
 * 构造一份记录详情（`traceRecordDetailSchema`：列表行＋详情字段）。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 详情记录。
 */
export const traceDetail = (overrides = {}) => ({
  ...traceRow(),
  preset: "auto-approve",
  delegationDepth: 0,
  stage: "reviewing",
  attempts: 1,
  failureStage: null,
  rationale: "命令安全",
  rationaleSource: "model",
  requestedProvider: "zai",
  requestedModel: "glm-5.3",
  actualProvider: "zai",
  routeLayer: "session",
  fallbackReason: null,
  contextSources: { session: true },
  contextOmissions: [],
  usedSummary: "summary",
  pendingInputs: [],
  investigation: { tools: [{ name: "read_file", status: "ok", calls: 1 }] },
  estimatedInput: { bytes: 1024, tokens: 300 },
  usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 5 },
  finishReason: "stop",
  truncated: false,
  providerWaitMs: 0,
  capture: "summary",
  persisted: true,
  writeError: null,
  recordedAt: 1_700_000_002_600,
  schemaVersion: 1,
  cwd: "D:/project",
  cwdKnown: true,
  requestReason: "run tests",
  toolArgsSummary: "pwsh -c npm test",
  callId: "call_A",
  reviewId: "s1:call_A:review:apA",
  ...overrides,
});

/**
 * 构造一条待决条目（`pendingEntrySchema` 与 human-channel `project()` 的交集）。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 待决条目。
 */
export const pendingEntry = (overrides = {}) => ({
  approvalId: "a1",
  callId: "call_1",
  state: "waiting-human",
  stage: "waiting-human",
  cause: "deny",
  reason: "删除系统目录",
  startedAt: 1_700_000_000_000,
  deadlineAt: 1_700_000_090_000,
  deadlineKind: "human",
  remainingMs: 90_000,
  answerable: true,
  toolName: "pwsh",
  command: "rm -rf /tmp/x",
  escalationReason: "",
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

/** `traceRecords` 成功结果。 */
export const traceRecordsResult = (overrides = {}) => ({
  status: "ok",
  records: [traceRow()],
  hasUnpersisted: false,
  ...overrides,
});

/** `traceRecord` 成功结果。 */
export const traceRecordResult = (overrides = {}) => ({
  status: "ok",
  record: traceDetail(),
  ...overrides,
});

/** `pendingState` 成功结果。 */
export const pendingStateResult = (overrides = {}) => ({
  status: "ok",
  revision: 1,
  entries: [pendingEntry()],
  ...overrides,
});

/** `getState` 结果。 */
export const getStateResult = (overrides = {}) => ({
  found: true,
  storeCorrupt: false,
  sessionModel: null,
  sessionEffort: "",
  globalDefault: "zai/glm-5.3",
  globalEffort: "low",
  modelIssues: [],
  effective: "zai/glm-5.3",
  effectiveEffort: "low",
  layer: "session",
  preset: "auto-approve",
  active: true,
  trace: { capture: "summary", ownView: true, turnSummary: true, legacyRow: false },
  ...overrides,
});

/** `migrationState` 结果。 */
export const migrationStateResult = (overrides = {}) => ({
  ok: true,
  schemaVersion: 2,
  acceptedSchemaVersion: 2,
  hasPendingChange: false,
  pending: false,
  dataSending: {
    accepted: true,
    baseline: "c71519d:data-sending-v1",
    acceptedVia: "state-file",
    acceptedValue: "c71519d:data-sending-v1",
    source: "settings",
    acceptedAt: "2026-01-01T00:00:00.000Z",
    pluginVersion: "0.2.2-alpha.3+dsh.0.2.1-rc",
    requirementsBaseline: "c71519d",
    configValue: "",
    configState: "absent",
    stateValue: "c71519d:data-sending-v1",
    stateState: "current",
  },
  ignored: {},
  evidence: [],
  legacyEvidencePresent: false,
  install: { status: "complete" },
  ...overrides,
});

/** `presetCatalog` 结果。 */
export const presetCatalogResult = (overrides = {}) => ({
  presets: [
    {
      id: "auto-approve",
      label: "自动审批",
      description: "默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。",
      isDefault: false,
    },
    { id: "workspace-write", label: "workspace-write", description: "", isDefault: true },
  ],
  configured: ["auto-approve"],
  ...overrides,
});
