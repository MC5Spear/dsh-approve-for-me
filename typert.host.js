/**
 * dsh-approve-for-me — Typert host 清单。
 *
 * `dsh-typert-loader` 通过包 `exports['./typert']` 找到本文件并注册进 `ctx.typert`；网关把
 * `approveForMe/<method>` 路由到 `lib/bridge.js` 的 `ApproveForMeService`。
 *
 * 端点只保留 design §10 的 10 个保留 RPC，另加迁移接受读取/动作两个最小命名端点
 * （`migrationState`、`acceptDataSending`，design §9.5.1）。已退役的 7 个 RPC
 * （`reviewProtectionState`、`answerReviewEvidence`、`reviewEvidenceState`、`reviewEvidenceWatch`、
 * `subscribeReviewEvidence`、`breakerState`、`clearBreaker`）不出现在本清单，也不出现在服务原型标记里。
 *
 * schema 必须是 zod v4 实例（`tools/typert-contract.mjs` 以 `_zod` 判定）；loader 只要求 `create`
 * 是函数。schema、类型声明与成员描述三处必须同步——strict 网关会剥掉未声明的字段。
 * @module dsh-approve-for-me/typert
 */
import { z } from 'zod';

/** `getState` 结果中的审查模型不可用诊断（design §10.3）。 */
export const modelIssueSchema = z.object({
  /** `global` 全局默认／`rule` 映射行／`session` 会话选择。 */
  scope: z.string(),
  ruleProvider: z.string().nullable(),
  ruleModel: z.string(),
  configured: z.string(),
  reason: z.string(),
  effectiveLayer: z.string(),
  effectiveModel: z.string(),
});

/** `getState` 结果（design §10.3）：会话值、全局默认、生效层、诊断、接管判定与记录开关。 */
export const getStateResultSchema = z.object({
  found: z.boolean(),
  /** 本地会话选择文件损坏（保存时先备份再按空表重建）。 */
  storeCorrupt: z.boolean(),
  sessionModel: z.string().nullable(),
  sessionEffort: z.string(),
  globalDefault: z.string(),
  globalEffort: z.string(),
  modelIssues: z.array(modelIssueSchema),
  effective: z.string(),
  effectiveEffort: z.string(),
  layer: z.string(),
  preset: z.string().nullable(),
  active: z.boolean(),
  /** 记录视图开关与采集档（design §8.5）；只做插件自有呈现。 */
  trace: z.object({ capture: z.string(), ownView: z.boolean(), turnSummary: z.boolean(), legacyRow: z.boolean() }),
  /** 配置读取降级原因；正常读取时不出现。 */
  configError: z.string().optional(),
});

/** `setSessionModel` 结果：失败时 `error` 为稳定错误码；损坏文件备份成功时附备份文件名。 */
export const setSessionModelResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  backupFile: z.string().optional(),
});

/** `modelEfforts` 结果。 */
export const modelEffortsResultSchema = z.object({
  efforts: z.array(z.object({ id: z.string() })),
  defaultEffort: z.string(),
});

/** `modelCatalog` 结果。 */
export const modelCatalogResultSchema = z.object({
  providers: z.array(z.object({ id: z.string(), models: z.array(z.object({ id: z.string() })) })),
});

/** 审批卡片条目（design §7.2、§7.5、§10.4）：真实阶段、分阶段倒计时与应答寻址键。 */
export const pendingEntrySchema = z.object({
  approvalId: z.string(),
  callId: z.string(),
  /** 审查中可作答或已转入人工等待。 */
  state: z.enum(['reviewing', 'waiting-human']),
  stage: z.string(),
  /** 人工卡片原因：拒绝、故障、超时、排队超时。 */
  cause: z.string(),
  reason: z.string(),
  startedAt: z.number(),
  deadlineAt: z.number().nullable(),
  /** 倒计时归属：审查阶段的审查预算（`review`）或转人工后的人工等待（`human`）；未知为 null。 */
  deadlineKind: z.enum(['review', 'human']).nullable(),
  remainingMs: z.number().nullable().optional(),
  answerable: z.boolean(),
  toolName: z.string(),
  command: z.string(),
  escalationReason: z.string(),
  updatedAt: z.number(),
});

/** `pendingState` 结果：运行时未接入时 `failed`，不伪造空成功。 */
export const pendingStateResultSchema = z.object({
  status: z.enum(['ok', 'failed']),
  revision: z.number().int().nonnegative(),
  entries: z.array(pendingEntrySchema),
  reason: z.string().optional(),
});

/** `answerPending` 结果（design §7.2）：迟到或不存在为 `no-pending`。 */
export const answerPendingResultSchema = z.object({
  status: z.enum(['answered', 'no-pending', 'not-answerable', 'failed']),
  late: z.boolean().optional(),
  reason: z.string().optional(),
});

/** `pendingSessions` 结果（design §10.6）。 */
export const pendingSessionsResultSchema = z.object({
  status: z.enum(['ok', 'failed']),
  revision: z.number().int().nonnegative(),
  entries: z.array(z.object({ sessionId: z.string(), actionable: z.boolean(), revision: z.number().int().nonnegative() })),
  reason: z.string().optional(),
});

/** `presetCatalog` 结果（design §10.2）。 */
export const presetCatalogResultSchema = z.object({
  presets: z.array(z.object({ id: z.string(), label: z.string(), description: z.string(), isDefault: z.boolean() })),
  configured: z.array(z.string()),
});

/**
 * 记录列表行（design §8.6 列表字段）：模型给出的 `null` 表示该行未携带该字段，
 * 不从最终结果倒推；`legacy` 标记旧版本记录。
 */
export const traceRecordListRowSchema = z.object({
  approvalId: z.string(),
  sessionId: z.string().nullable(),
  toolName: z.string().nullable(),
  origin: z.string().nullable(),
  escalation: z.string().nullable(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  queueMs: z.number().nullable(),
  assembleMs: z.number().nullable().optional(),
  reviewMs: z.number().nullable(),
  toolMs: z.number().nullable().optional(),
  humanWaitMs: z.number().nullable(),
  finalOutcome: z.string().nullable(),
  decisionSource: z.string().nullable(),
  modelOutcome: z.string().nullable(),
  actualModel: z.string().nullable(),
  effort: z.string().nullable(),
  risk: z.string().nullable(),
  riskSource: z.string().nullable(),
  authorization: z.string().nullable(),
  authorizationSource: z.string().nullable(),
  failureCategory: z.string().nullable(),
  /** 该审批有未持久化内容（重启会丢）。 */
  unpersisted: z.boolean(),
  legacy: z.boolean().optional(),
});

/** `traceRecords` 结果：读取失败与部分可读分开，不用空列表冒充读取成功。 */
export const traceRecordsResultSchema = z.object({
  status: z.enum(['ok', 'partial', 'failed']),
  records: z.array(traceRecordListRowSchema),
  hasUnpersisted: z.boolean(),
  reason: z.string().optional(),
  degraded: z.string().optional(),
});

/** 记录详情（design §8.6）：列表字段＋阶段、上下文、路由、用量与写出状态。 */
export const traceRecordDetailSchema = traceRecordListRowSchema.extend({
  preset: z.string().nullable().optional(),
  delegationDepth: z.number().nullable().optional(),
  stage: z.string().nullable().optional(),
  stages: z.array(z.object({ stage: z.string(), startedAt: z.number(), endedAt: z.number(), ms: z.number() })).optional(),
  attempts: z.number().nullable().optional(),
  failureStage: z.string().nullable().optional(),
  rationale: z.string().nullable().optional(),
  rationaleSource: z.string().nullable().optional(),
  requestedProvider: z.string().nullable().optional(),
  requestedModel: z.string().nullable().optional(),
  actualProvider: z.string().nullable().optional(),
  routeLayer: z.string().nullable().optional(),
  fallbackReason: z.string().nullable().optional(),
  contextSources: z.unknown().optional(),
  contextOmissions: z.unknown().optional(),
  usedSummary: z.string().nullable().optional(),
  pendingInputs: z.unknown().optional(),
  investigation: z.unknown().optional(),
  estimatedInput: z.unknown().optional(),
  usage: z.unknown().optional(),
  finishReason: z.string().nullable().optional(),
  truncated: z.boolean().nullable().optional(),
  providerWaitMs: z.number().nullable().optional(),
  capture: z.string().nullable().optional(),
  persisted: z.boolean().nullable().optional(),
  writeError: z.string().nullable().optional(),
  recordedAt: z.number().nullable().optional(),
  schemaVersion: z.number().nullable().optional(),
  cwd: z.string().nullable().optional(),
  cwdKnown: z.boolean().nullable().optional(),
  requestReason: z.string().nullable().optional(),
  toolArgsSummary: z.string().nullable().optional(),
  callId: z.string().nullable().optional(),
  reviewId: z.string().nullable().optional(),
  /** 仅当写入时 `capture=full` 且实际取得时在场（design §8.5）。 */
  prompt: z.string().optional(),
  input: z.string().optional(),
  reasoning: z.string().optional(),
  output: z.string().optional(),
});

/** `traceRecord` 结果：状态闭集把「确认缺失」与「读取失败」分开。 */
export const traceRecordResultSchema = z.object({
  status: z.enum(['ok', 'partial', 'failed', 'not-found']),
  record: traceRecordDetailSchema.nullable(),
  reason: z.string().optional(),
  degraded: z.string().optional(),
});

/** 数据发送配置侧的读取状态（design §9.5.1）。 */
export const dataSendingValueStateSchema = z.enum(['current', 'stale-baseline', 'empty', 'invalid', 'absent', 'corrupt']);

/** 迁移/安装状态（design §9.5.1、§11.5；客户端迁移入口按此显示）。 */
export const migrationStateResultSchema = z.object({
  ok: z.boolean(),
  reason: z.string().optional(),
  schemaVersion: z.number().int().optional(),
  /** 状态文件保存的 schema 版本；无状态文件为 null（不是数据发送基线）。 */
  acceptedSchemaVersion: z.number().int().nullable(),
  hasPendingChange: z.boolean(),
  pending: z.boolean(),
  dataSending: z.object({
    accepted: z.boolean(),
    baseline: z.string(),
    acceptedVia: z.enum(['state-file', 'config']).nullable(),
    acceptedValue: z.string(),
    source: z.string(),
    acceptedAt: z.union([z.string(), z.number()]).nullable(),
    pluginVersion: z.string().nullable(),
    requirementsBaseline: z.string().nullable(),
    configValue: z.string(),
    configState: dataSendingValueStateSchema,
    stateValue: z.string(),
    stateState: dataSendingValueStateSchema,
  }),
  ignored: z.object({ stateFile: z.string().optional(), config: z.string().optional() }),
  evidence: z.array(z.object({ kind: z.string(), detail: z.string() })),
  legacyEvidencePresent: z.boolean(),
  install: z.object({ status: z.enum(['complete', 'incomplete', 'failed', 'unknown']), reason: z.string().optional() }),
  statePath: z.string().optional(),
});

/** `acceptDataSending` 结果：幂等；写失败如实返回并保留当前状态。 */
export const acceptDataSendingResultSchema = z.object({
  ok: z.boolean(),
  changed: z.boolean(),
  state: migrationStateResultSchema,
  error: z.string().optional(),
  corruptDiscarded: z.boolean().optional(),
});

/**
 * 组装一个端点的参数声明。网关把载荷里的 `args` 对象按 `wire` 名字逐字段对应，
 * 因此这里直接列出字段，不再包一层 `args`。
 * @param {object[]} [fields]
 * @returns {object[]}
 */
function params(fields) {
  return (fields ?? []).map(({ name, schema, optional }) => ({
    name,
    wire: name,
    source: 'json',
    ...(optional === true ? { acceptsUndefined: true } : {}),
    codec: { mode: 'strict', typeSymbol: `dsh-approve-for-me/types#${name}`, create: () => schema },
  }));
}

/** 结果 codec。 */
const resultOf = (typeSymbol, schema) => ({
  mode: 'strict',
  typeSymbol: `dsh-approve-for-me/types#${typeSymbol}`,
  create: () => schema,
});

/** 每条 invocation 的公共外壳。 */
const invocationOf = (method, parameters, typeSymbol, schema) => ({
  id: `dsh-approve-for-me#approveForMe/${method}`,
  service: 'approveForMe',
  namespace: 'approveForMe',
  method,
  invocation: { kind: 'direct' },
  parameters,
  result: resultOf(typeSymbol, schema),
});

export const TYPERT = {
  package: 'dsh-approve-for-me',
  face: 'host',
  schemas: [
    { name: 'GetStateResult', create: () => getStateResultSchema },
    { name: 'ModelIssue', create: () => modelIssueSchema },
    { name: 'SetSessionModelResult', create: () => setSessionModelResultSchema },
    { name: 'ModelEfforts', create: () => modelEffortsResultSchema },
    { name: 'ModelCatalog', create: () => modelCatalogResultSchema },
    { name: 'PendingState', create: () => pendingStateResultSchema },
    { name: 'AnswerPendingResult', create: () => answerPendingResultSchema },
    { name: 'PendingSessionsResult', create: () => pendingSessionsResultSchema },
    { name: 'PresetCatalog', create: () => presetCatalogResultSchema },
    { name: 'TraceRecordsResult', create: () => traceRecordsResultSchema },
    { name: 'TraceRecordResult', create: () => traceRecordResultSchema },
    { name: 'MigrationState', create: () => migrationStateResultSchema },
    { name: 'AcceptDataSendingResult', create: () => acceptDataSendingResultSchema },
  ],
  invocations: [
    invocationOf('getState', params([{ name: 'sessionId', schema: z.string() }]), 'GetStateResult', getStateResultSchema),
    invocationOf('setSessionModel', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'model', schema: z.string().nullable() },
      { name: 'effort', schema: z.string(), optional: true },
    ]), 'SetSessionModelResult', setSessionModelResultSchema),
    invocationOf('modelEfforts', params([{ name: 'provider', schema: z.string() }, { name: 'model', schema: z.string() }]), 'ModelEfforts', modelEffortsResultSchema),
    invocationOf('modelCatalog', params([]), 'ModelCatalog', modelCatalogResultSchema),
    invocationOf('pendingState', params([{ name: 'sessionId', schema: z.string() }]), 'PendingState', pendingStateResultSchema),
    invocationOf('answerPending', params([
      { name: 'sessionId', schema: z.string() },
      { name: 'approvalId', schema: z.string() },
      { name: 'outcome', schema: z.enum(['allowed-once', 'rejected']) },
    ]), 'AnswerPendingResult', answerPendingResultSchema),
    invocationOf('pendingSessions', params([{ name: 'sessionIds', schema: z.array(z.string()) }]), 'PendingSessionsResult', pendingSessionsResultSchema),
    invocationOf('presetCatalog', params([]), 'PresetCatalog', presetCatalogResultSchema),
    invocationOf('traceRecords', params([{ name: 'sessionId', schema: z.string() }]), 'TraceRecordsResult', traceRecordsResultSchema),
    invocationOf('traceRecord', params([{ name: 'sessionId', schema: z.string() }, { name: 'approvalId', schema: z.string() }]), 'TraceRecordResult', traceRecordResultSchema),
    invocationOf('migrationState', params([]), 'MigrationState', migrationStateResultSchema),
    invocationOf('acceptDataSending', params([]), 'AcceptDataSendingResult', acceptDataSendingResultSchema),
  ],
  model: {
    services: [
      {
        key: 'approveForMe',
        exportName: 'ApproveForMeService',
        description: 'Read and write the per-session reviewer model, approval cards, review records and installation migration state.',
        summary: 'Automatic approval control plane for the web client.',
        tags: [],
        jsDoc:
          '/**\n * Control-plane RPC for automatic approval: reviewer model selection, pending approval cards, one-shot human answers, review records and the one-time data-sending migration acceptance.\n */',
        members: [
          {
            kind: 'method',
            name: 'getState',
            signature: '@Remote("getState") getState(args: { sessionId: string }): Promise<GetStateResult>',
            summary: 'Read the effective reviewer model, its layer and model diagnostics for one session.',
            jsDoc:
              '/**\n * Read one session reviewer model state.\n * @param args - session id.\n * @returns session value, global default, the effective layer, modelIssues rows (scope/ruleProvider/ruleModel/configured/reason/effectiveLayer/effectiveModel), storeCorrupt for a corrupt local selection file, the takeover preset/active flag and the trace view switches. A degraded config read reports configError instead of throwing.\n */',
          },
          {
            kind: 'method',
            name: 'setSessionModel',
            signature: '@Remote("setSessionModel") setSessionModel(args: { sessionId: string; model: string | null; effort?: string }): SetSessionModelResult',
            summary: 'Set or clear the per-session reviewer model and its reasoning effort.',
            jsDoc:
              '/**\n * Set or clear the per-session reviewer model (only the file carrier is written; no host session event).\n * @param args - session id, model reference (null clears), optional effort.\n * @returns `{ ok }`, `{ ok: true, backupFile }` when a corrupt selection file was backed up, or `{ ok: false, error }` with a stable code.\n */',
          },
          {
            kind: 'method',
            name: 'modelEfforts',
            signature: '@Remote("modelEfforts") modelEfforts(args: { provider: string; model: string }): ModelEfforts',
            summary: 'List the reasoning efforts one model supports.',
            jsDoc: '/**\n * List one model reasoning efforts for the effort dropdown.\n * @param args - provider and model id.\n * @returns supported efforts and the model default effort; read failure returns empty values.\n */',
          },
          {
            kind: 'method',
            name: 'modelCatalog',
            signature: '@Remote("modelCatalog") modelCatalog(args: {}): ModelCatalog',
            summary: 'List selectable reviewer models grouped by provider.',
            jsDoc: '/**\n * List selectable models grouped by provider.\n * @returns providers with their models; read failure returns an empty catalog.\n */',
          },
          {
            kind: 'method',
            name: 'pendingState',
            signature: '@Remote("pendingState") pendingState(args: { sessionId: string }): PendingState',
            summary: 'List the in-flight auto-approval cards of one session.',
            jsDoc:
              '/**\n * List the in-flight auto-approval cards of one session.\n * @param args - session id.\n * @returns status ok/failed (runtime unavailable reports failed, never a fake empty success), a server revision, and entries with approvalId for answering, stage, cause (deny/error/timeout/queue-timeout), command, escalation reason, a per-phase real deadline (deadlineKind review/human, null when unknown) and answerable flag. During review the countdown is the review budget; after handoff it is the human wait. Risk/authorization levels and material-fixed state are record fields (traceRecord), not card fields.\n */',
          },
          {
            kind: 'method',
            name: 'answerPending',
            signature: '@Remote("answerPending") answerPending(sessionId: string, approvalId: string, outcome: "allowed-once" | "rejected"): AnswerPendingResult',
            summary: 'Answer one pending approval from the card; late answers are no-pending.',
            jsDoc:
              '/**\n * Answer one waiting approval. The receive time is recorded with the monotonic clock inside the runtime; the answer races review, cancellation and deadlines through the single settlement token.\n * @param sessionId - session id.\n * @param approvalId - the approvalId from a pendingState entry.\n * @param outcome - the human outcome.\n * @returns answered, no-pending (settled/unknown/late), not-answerable, or failed when the runtime is unavailable.\n */',
          },
          {
            kind: 'method',
            name: 'pendingSessions',
            signature: '@Remote("pendingSessions") pendingSessions(args: { sessionIds: string[] }): PendingSessionsResult',
            summary: 'Report which sessions still have an answerable approval card.',
            jsDoc:
              '/**\n * Report per-session answerability for the host pending interaction marker.\n * @param args - visible session ids.\n * @returns status/revision and `{ sessionId, actionable, revision }` rows; a read failure reports failed and marks nothing.\n */',
          },
          {
            kind: 'method',
            name: 'presetCatalog',
            signature: '@Remote("presetCatalog") presetCatalog(args: {}): PresetCatalog',
            summary: 'List host permission presets and the configured takeover preset ids.',
            jsDoc: '/**\n * List host permission presets for the takeover preset multi-select.\n * @returns display rows and the configured ids (unknown configured ids are kept and shown, not fabricated).\n */',
          },
          {
            kind: 'method',
            name: 'traceRecords',
            signature: '@Remote("traceRecords") traceRecords(args: { sessionId: string }): TraceRecordsResult',
            summary: 'List one session review and settle records merged by approvalId.',
            jsDoc:
              '/**\n * List one session review and settle records merged by approvalId (list fields only).\n * @param args - session id.\n * @returns status ok/partial/failed (a first read failure is never an empty success), merged rows, hasUnpersisted for rows lost on restart, and an optional degraded reason. Details are fetched per approval via traceRecord.\n */',
          },
          {
            kind: 'method',
            name: 'traceRecord',
            signature: '@Remote("traceRecord") traceRecord(args: { sessionId: string; approvalId: string }): TraceRecordResult',
            summary: 'Read one approval merged detail by approvalId with a structured read status.',
            jsDoc:
              '/**\n * Read one approval merged detail by approvalId.\n * @param args - session id and approvalId from a traceRecords row.\n * @returns status ok/partial/failed/not-found; a confirmed absent record is not-found with record null, read failure is failed with reason, partial means the file is partly corrupt (incompleteness never confirms absence). record.capture is the capture tier at write time (off/summary/full), record.persisted is false when any row is unpersisted, and full-text fields exist only when capture=full captured them. Legacy rows expose known fields only; retired fields are not projected.\n */',
          },
          {
            kind: 'method',
            name: 'migrationState',
            signature: '@Remote("migrationState") migrationState(args: {}): MigrationState',
            summary: 'Read the installation and data-sending migration state for the client migration entry.',
            jsDoc:
              '/**\n * Read the installation/migration state (design 9.5.1).\n * @returns acceptedSchemaVersion (state-file schema version), hasPendingChange, dataSending acceptance with source/config/state values, legacy evidence, installed status and both acceptance paths (state file or config key) without claiming a default value as a user choice.\n */',
          },
          {
            kind: 'method',
            name: 'acceptDataSending',
            signature: '@Remote("acceptDataSending") acceptDataSending(args: {}): AcceptDataSendingResult',
            summary: 'One-time idempotent acceptance of the current data-sending scope from the settings page.',
            jsDoc:
              '/**\n * Accept the current data-sending baseline through the settings-page path, writing install-state.json with source=settings and the acceptance record. Idempotent: an already accepted state returns changed=false without writing. A write failure reports ok=false with the read-back state; it never pretends success.\n * @returns ok, changed, the read-back state and an optional error/corruptDiscarded marker.\n */',
          },
        ],
        types: [
          { name: 'GetStateResult', declaration: 'export interface GetStateResult { found: boolean; storeCorrupt: boolean; sessionModel: string | null; sessionEffort: string; globalDefault: string; globalEffort: string; modelIssues: ModelIssue[]; effective: string; effectiveEffort: string; layer: string; preset: string | null; active: boolean; trace: { capture: string; ownView: boolean; turnSummary: boolean; legacyRow: boolean }; configError?: string }' },
          { name: 'ModelIssue', declaration: 'export interface ModelIssue { scope: string; ruleProvider: string | null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string }' },
          { name: 'SetSessionModelResult', declaration: 'export interface SetSessionModelResult { ok: boolean; error?: string; backupFile?: string }' },
          { name: 'ModelEfforts', declaration: 'export interface ModelEfforts { efforts: { id: string }[]; defaultEffort: string }' },
          { name: 'ModelCatalog', declaration: 'export interface ModelCatalog { providers: { id: string; models: { id: string }[] }[] }' },
          { name: 'PendingState', declaration: 'export interface PendingState { status: "ok" | "failed"; revision: number; entries: PendingEntry[]; reason?: string }' },
          { name: 'PendingEntry', declaration: 'export interface PendingEntry { approvalId: string; callId: string; state: "reviewing" | "waiting-human"; stage: string; cause: string; reason: string; startedAt: number; deadlineAt: number | null; deadlineKind: "review" | "human" | null; remainingMs?: number | null; answerable: boolean; toolName: string; command: string; escalationReason: string; updatedAt: number }' },
          { name: 'AnswerPendingResult', declaration: 'export interface AnswerPendingResult { status: "answered" | "no-pending" | "not-answerable" | "failed"; late?: boolean; reason?: string }' },
          { name: 'PendingSessionsResult', declaration: 'export interface PendingSessionsResult { status: "ok" | "failed"; revision: number; entries: { sessionId: string; actionable: boolean; revision: number }[]; reason?: string }' },
          { name: 'PresetCatalog', declaration: 'export interface PresetCatalog { presets: { id: string; label: string; description: string; isDefault: boolean }[]; configured: string[] }' },
          { name: 'TraceRecordsResult', declaration: 'export interface TraceRecordsResult { status: "ok" | "partial" | "failed"; records: TraceRecordRow[]; hasUnpersisted: boolean; reason?: string; degraded?: string }' },
          { name: 'TraceRecordRow', declaration: 'export interface TraceRecordRow { approvalId: string; sessionId: string | null; toolName: string | null; origin: string | null; escalation: string | null; startedAt: number | null; endedAt: number | null; queueMs: number | null; assembleMs?: number | null; reviewMs: number | null; toolMs?: number | null; humanWaitMs: number | null; finalOutcome: string | null; decisionSource: string | null; modelOutcome: string | null; actualModel: string | null; effort: string | null; risk: string | null; riskSource: string | null; authorization: string | null; authorizationSource: string | null; failureCategory: string | null; unpersisted: boolean; legacy?: boolean }' },
          { name: 'TraceRecordResult', declaration: 'export interface TraceRecordResult { status: "ok" | "partial" | "failed" | "not-found"; record: Record<string, unknown> | null; reason?: string; degraded?: string }' },
          { name: 'MigrationState', declaration: 'export interface MigrationState { ok: boolean; reason?: string; schemaVersion?: number; acceptedSchemaVersion: number | null; hasPendingChange: boolean; pending: boolean; dataSending: { accepted: boolean; baseline: string; acceptedVia: "state-file" | "config" | null; acceptedValue: string; source: string; acceptedAt: string | number | null; pluginVersion: string | null; requirementsBaseline: string | null; configValue: string; configState: string; stateValue: string; stateState: string }; ignored: { stateFile?: string; config?: string }; evidence: { kind: string; detail: string }[]; legacyEvidencePresent: boolean; install: { status: "complete" | "incomplete" | "failed" | "unknown"; reason?: string }; statePath?: string }' },
          { name: 'AcceptDataSendingResult', declaration: 'export interface AcceptDataSendingResult { ok: boolean; changed: boolean; state: MigrationState; error?: string; corruptDiscarded?: boolean }' },
        ],
      },
    ],
    events: [],
    objects: [],
  },
};

export default TYPERT;
