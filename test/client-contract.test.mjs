/**
 * 客户端 ↔ Typert 契约测试（design §8.6、§9.5.1、§10.5）。
 *
 * 两层证据：
 * 1. 共享夹具必须通过 `typert.host.js` 的实际 zod 结果 schema，且键集不超出 schema；
 * 2. `client.js` 在记录视图、审批卡与迁移块里读取的字段，必须全部存在于对应结果 schema。
 *
 * 旧字段读取（readFailed/writeFailed、materialFixed/materialStage、localFileEvidence、
 * record.outcome/decision/subject、detail.reason/tools/tokens/layer/answerable 等）在客户端
 * 零命中——接口面按服务端真实形状统一，防止两端各测一套契约。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { TYPERT } from '../typert.host.js';
import { ApproveForMeService } from '../lib/bridge.js';
import { Config, normalizeConfig, validateEffectiveConfig } from '../lib/config.js';
import {
  traceRow,
  traceDetail,
  pendingEntry,
  traceRecordsResult,
  traceRecordResult,
  pendingStateResult,
  getStateResult,
  migrationStateResult,
  presetCatalogResult,
} from './fixtures/server-shapes.mjs';

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/** 按 Typert 清单名取实际结果 schema。 */
const SCHEMAS = new Map(TYPERT.schemas.map((entry) => [entry.name, entry.create()]));
/**
 * 取 schema；缺失即断言失败。
 * @param {string} name - TYPERT.schemas 中的名称。
 * @returns {object} zod schema。
 */
function schemaOf(name) {
  const found = SCHEMAS.get(name);
  assert.ok(found, `typert.host.js 必须导出 ${name} 结果 schema`);
  return found;
}

/**
 * 取 client.js 中两个标记之间的源码段。
 * @param {string} startMarker - 起始标记。
 * @param {string} endMarker - 结束标记（自起始标记之后查找）。
 * @returns {string} 源码段。
 */
function sectionOf(startMarker, endMarker) {
  const start = CLIENT.indexOf(startMarker);
  assert.ok(start >= 0, `client.js 缺少起始标记：${startMarker}`);
  const end = CLIENT.indexOf(endMarker, start);
  assert.ok(end > start, `client.js 缺少结束标记：${endMarker}`);
  return CLIENT.slice(start, end);
}

/**
 * 取某对象名的属性访问字段（含可选链），用于从客户端源码反推实际读取面。
 * @param {string} source - 源码段。
 * @param {string} name - 对象变量名。
 * @returns {string[]} 去重字段名。
 */
function accessedFields(source, name) {
  // 排除字典键字符串（如 t("detail.outcome")）：只看代码里的属性读取。
  const pattern = new RegExp(`(?<![A-Za-z0-9_$"'])${name}\\??\\.([A-Za-z_$][A-Za-z0-9_$]*)`, 'gu');
  return [...new Set([...source.matchAll(pattern)].map((match) => match[1]))];
}

const recordsSchema = schemaOf('TraceRecordsResult');
const recordResultSchema = schemaOf('TraceRecordResult');
const pendingSchema = schemaOf('PendingState');
const migrationSchema = schemaOf('MigrationState');
const LIST_KEYS = Object.keys(recordsSchema.shape.records.element.shape);
const DETAIL_KEYS = Object.keys(recordResultSchema.shape.record.unwrap().shape);
const PENDING_KEYS = Object.keys(pendingSchema.shape.entries.element.shape);
const MIGRATION_KEYS = Object.keys(migrationSchema.shape);
const DATA_SENDING_KEYS = Object.keys(migrationSchema.shape.dataSending.shape);

test('共享夹具通过 typert 结果 schema 校验（真实服务端形状）', () => {
  recordsSchema.parse(traceRecordsResult());
  recordResultSchema.parse(traceRecordResult());
  pendingSchema.parse(pendingStateResult());
  schemaOf('GetStateResult').parse(getStateResult());
  migrationSchema.parse(migrationStateResult());
  schemaOf('PresetCatalog').parse(presetCatalogResult());
});

test('共享夹具键集不超出 typert schema（新增字段必须先出现在服务端清单）', () => {
  for (const key of Object.keys(traceRow())) assert.ok(LIST_KEYS.includes(key), `列表夹具字段 ${key} 不在 TraceRecordRow schema`);
  for (const key of Object.keys(traceDetail())) assert.ok(DETAIL_KEYS.includes(key), `详情夹具字段 ${key} 不在 TraceRecordDetail schema`);
  for (const key of Object.keys(pendingEntry())) assert.ok(PENDING_KEYS.includes(key), `待决夹具字段 ${key} 不在 PendingEntry schema`);
  for (const key of Object.keys(migrationStateResult())) assert.ok(MIGRATION_KEYS.includes(key), `迁移夹具字段 ${key} 不在 MigrationState schema`);
  for (const key of Object.keys(migrationStateResult().dataSending)) {
    assert.ok(DATA_SENDING_KEYS.includes(key), `迁移 dataSending.${key} 不在 schema`);
  }
});

test('记录视图读取的字段全部存在于 typert 记录 schema', () => {
  const review = sectionOf('function ReviewView(', 'function legacyRowDefinition(');
  // 列表结果顶层与详情结果顶层（不按属性扫描：value 是段内通用变量名）。
  for (const field of ['status', 'records', 'hasUnpersisted', 'reason', 'degraded']) {
    assert.ok(Object.keys(recordsSchema.shape).includes(field), `traceRecords 结果字段 ${field} 不在 typert schema`);
  }
  for (const field of ['status', 'record', 'reason', 'degraded']) {
    assert.ok(Object.keys(recordResultSchema.shape).includes(field), `traceRecord 结果字段 ${field} 不在 typert schema`);
  }
  // 行/详情字段：从客户端实际属性访问反推，逐个对照 schema。`record` 是列表投影行，
  // 必须对照列表 schema（LIST_KEYS）；`detail` 才是 traceRecord 详情，对照 DETAIL_KEYS。
  // 旧断言把 `record.*` 也对照 DETAIL_KEYS，列表行误读详情字段（如 record.callId）因此不会被检出。
  for (const field of accessedFields(review, 'record')) {
    assert.ok(LIST_KEYS.includes(field), `客户端读取列表行 record.${field}，但 TraceRecordRow schema 未声明`);
  }
  for (const field of accessedFields(review, 'detail')) {
    assert.ok(DETAIL_KEYS.includes(field), `客户端读取 detail.${field}，但 traceRecordDetailSchema 未声明`);
  }
  // 旧字段读取不得回潮。
  for (const retired of [/record\.outcome\b/u, /record\.decision\b/u, /record\.subject\b/u, /detail\.reason\b/u, /detail\.tools\b/u, /detail\.tokens\b/u, /detail\.layer\b/u, /detail\.answerable\b/u, /detail\.stopCause\b/u, /detail\.fieldsDefaulted\b/u, /detail\.configTag\b/u, /detail\.policyTag\b/u, /detail\.reportedOutcome\b/u, /detail\.nonChannelVeto\b/u, /detail\.modelReason\b/u]) {
    assert.equal(retired.test(CLIENT), false, `客户端仍读取退役字段：${retired}`);
  }
});

test('审批卡读取的待决字段全部存在于 pendingState schema', () => {
  const helpers = sectionOf('const pendingStatusOf', 'function createPendingBadgeManager');
  const dock = sectionOf('function ApprovalDockCard', 'function ReviewView(');
  for (const source of [helpers, dock]) {
    for (const field of accessedFields(source, 'entry')) {
      assert.ok(PENDING_KEYS.includes(field), `客户端读取 entry.${field}，但 pendingEntrySchema 未声明`);
    }
  }
  assert.equal(/\bmaterialFixed\b/u.test(CLIENT), false, '客户端仍读取 materialFixed');
  assert.equal(/\bmaterialStage\b/u.test(CLIENT), false, '客户端仍读取 materialStage');
});

test('pendingCommand 结果 schema 与客户端展开取全文一致（design §10.1、§10.4）', () => {
  const commandSchema = schemaOf('PendingCommandResult');
  commandSchema.parse({ status: 'ok', approvalId: 'a1', command: 'npm test', commandDigest: 'sha256:0123456789abcdef:8', commandBytes: 8 });
  commandSchema.parse({ status: 'not-found', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'not-found' });
  commandSchema.parse({ status: 'failed', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'runtime-unavailable' });
  const dock = sectionOf('function ApprovalDockCard', 'function ReviewView(');
  for (const marker of ['approveForMe/pendingCommand', 'entry.commandDigest', 'entry.commandBytes', 'entry.actionKind', 'value.commandDigest', 'fullCommandByKey', 'previewTruncated', 'dock.commandMissing', 'dock.commandEnded', 'dock.commandUnavailable', 'dock.reloadFull', 'approveForMe/pendingState']) {
    assert.ok(dock.includes(marker), `客户端审批卡必须消费：${marker}`);
  }
  // 展开态显示取回的全文，收起恢复预览；读取失败／暂不可取／已确证结束分别成句，不用预览冒充全文。
  assert.ok(dock.includes('expanded && typeof fullCommandText === "string" ? fullCommandText : previewText'), '展开用全文、收起恢复预览');
  assert.ok(dock.includes('commandIssue === "read-failed"'), '读取失败显示对应句并保留预览');
  assert.ok(dock.includes('commandIssue === "unavailable"'), '取不到全文（未证结束）显示暂不可取句');
  assert.ok(dock.includes('value.reason === "no-command-text"'), '服务端确认无文本时不冒充读取失败或结束');
  assert.ok(dock.includes('fresh === undefined'), '全文取不到时独立核对待决集合，只在不含本审批时写结束');
  // 开合、取全文与收起只改显示状态：审批卡不移动焦点、不持有输入框、不派发应答。
  assert.equal(/\.focus\(/u.test(dock), false, '展开/取全文/收起不移动键盘焦点');
  assert.equal(/<(?:input|textarea)\b/u.test(dock), false, '审批卡不持有输入框，开合不改草稿');
  const toggleAt = dock.indexOf('const toggleExpanded');
  assert.ok(toggleAt >= 0, '展开/收起动作集中在 toggleExpanded');
  const toggleBody = dock.slice(toggleAt, dock.indexOf('if (sessionId.length === 0) return null;', toggleAt));
  assert.equal(/\banswer\(/u.test(toggleBody), false, '展开/收起不触发审批应答');
  assert.equal(/focus\(|\.value\b/u.test(toggleBody), false, '展开/收起不移动焦点、不写输入值');
  assert.ok(dock.includes('approveForMe/answerPending'), '应答只走按钮与键盘路径');
});

test('设置页迁移块与 getState 读取的字段存在于 typert schema', () => {
  const migration = sectionOf('const migrationNotice =', 'return jsxRuntime.jsxs("div", {');
  for (const field of accessedFields(migration, 'state')) {
    assert.ok(MIGRATION_KEYS.includes(field), `客户端读取 migrationState.${field}，但 MigrationState schema 未声明`);
  }
  for (const field of ['accepted', 'acceptedVia', 'acceptedValue', 'source', 'baseline']) {
    assert.ok(DATA_SENDING_KEYS.includes(field), `迁移块读取 dataSending.${field}，但 schema 未声明`);
  }
  assert.equal(CLIENT.includes('localFileEvidence'), false, 'getState.localFileEvidence 已退役，客户端不得读取');
  assert.equal(/\breadFailed\b/u.test(CLIENT), false, '客户端仍读取 traceRecords.readFailed');
  assert.equal(/\bwriteFailed\b/u.test(CLIENT), false, '客户端仍读取 traceRecords.writeFailed');
});

test('客户端确实消费新字段（契约测试不是只查缺席）', () => {
  for (const read of [
    'record.finalOutcome',
    'record.modelOutcome',
    'sourceRow.decisionSource',
    'sourceRow.actualModel',
    'sourceRow.authorization',
    'sourceRow.riskSource',
    'record.unpersisted',
    'record.legacy',
    'detail.rationale',
    'detail.routeLayer',
    'detail.investigation',
    'detail.usage',
    'detail.finishReason',
    'detail.persisted',
    'detail.capture',
    'value.hasUnpersisted',
    'entry?.stage',
    'state.dataSending?.acceptedVia',
  ]) {
    assert.ok(CLIENT.includes(read), `客户端必须消费服务端字段/标记：${read}`);
  }
  // answerable 不能只用子串证明：该词在 answerableIds 等标识符中也会出现。直接核对
  // 审批卡对服务端 answerable 投影的两处真实消费（应答前守卫与按钮渲染条件）。
  const dock = sectionOf('function ApprovalDockCard', 'function ReviewView(');
  assert.match(dock, /entry\.answerable === false/u, 'answer() 在服务端 answerable=false 时不派发应答');
  assert.match(dock, /entry\.answerable !== false/u, 'renderEntry 读 answerable 决定是否渲染应答按钮');
});

test('设置页写出的父模型规则与并发映射行直接通过服务端 schema（H-1/H-2）', () => {
  // 真实保存时客户端写出的值形状：父模型规则 `{match,target,effort}`、并发行 `{provider,model,max}`。
  const rules = [{ match: { provider: 'deepseek', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }];
  const rows = [{ provider: 'openrouter', model: 'a/b', max: 2 }];
  const cfg = normalizeConfig(Config({ reviewer: { parentModelRules: rules }, concurrency: { models: rows } }));
  assert.deepEqual(validateEffectiveConfig(cfg), [], '客户端写出的设置形状与 lib/config.js 生效校验同形');
  // 源码契约：读取路径读服务端 `match`/`target`（旧 `parent`/`choice` 不得回潮），
  // 写入路径按 target 分列 provider/model、并发按 provider/model/max 落库。
  const readTable = sectionOf('function tableOf(', 'function persistableOf(');
  assert.match(readTable, /rule\.match/u, 'tableOf 读服务端 match');
  assert.match(readTable, /rule\.target/u, 'tableOf 读服务端 target');
  assert.equal(/rule\?\.parent\b/u.test(readTable) || /rule\.parent\b/u.test(readTable), false, 'tableOf 不得再读旧 parent 形状');
  const writeRules = sectionOf('function persistableOf(', 'function splitRef(');
  assert.match(writeRules, /match: \{/u, 'persistableOf 写 match');
  assert.match(writeRules, /target: \{ provider: target\.provider, model: target\.model \}/u, 'persistableOf 把目标引用拆成 target.provider/model');
  assert.match(writeRules, /const target = ruleTargetOf\(row\.ref\);\s*if \(target === null\) continue;/u, 'persistableOf 丢弃审查模型引用为空的规则行');
  const writeConc = sectionOf('const concPersistableOf =', 'const concSeedPersistable');
  assert.match(writeConc, /provider: parsed\?\.provider/u, '并发映射写 provider');
  assert.match(writeConc, /model: parsed\?\.model/u, '并发映射写 model');
});

test('ISS-549：调查摘要在两语详情里按状态、错误码、截断、跳过类别与范围本地化，字典键两语齐全', () => {
  const review = sectionOf('function ReviewView(', 'function legacyRowDefinition(');
  assert.match(review, /metaOf\("detail\.investigation", detail\?\.investigation, investigationTextOf\)/u, '调查摘要经本地化格式器输出，不再原样输出 JSON');
  for (const read of ['tool.truncated', 'tool.incomplete', 'tool.hasMore', 'tool.skipped', 'tool.range', 'tool.code', 'investigation.calls', 'investigation.failures']) {
    assert.ok(review.includes(read), `客户端必须读取调查摘要字段 ${read}`);
  }
  // 完整结果不补推断：格式器只在对应标记为 true 时才输出截断／未查完。
  assert.match(review, /if \(tool\.truncated === true\) segments\.push\(t\("invest\.truncated"\)\)/u, '截断只在服务端标 true 时输出');
  assert.match(review, /if \(tool\.incomplete === true\) segments\.push\(t\("invest\.incomplete"\)\)/u, '未查完只在服务端标 true 时输出');
  // 两语字典：zh 与 en 的 invest.* 键集合一致，缺一键即失败。
  const keysOf = (block) => new Set([...block.matchAll(/"(invest\.[^"]+)":/gu)].map((match) => match[1]));
  const zhStart = CLIENT.indexOf('const zh = {');
  const enStart = CLIENT.indexOf('const en = {');
  assert.ok(zhStart >= 0 && enStart > zhStart, 'client.js 应有 zh 与 en 两份字典');
  const zhKeys = keysOf(CLIENT.slice(zhStart, enStart));
  const enKeys = keysOf(CLIENT.slice(enStart));
  assert.ok(zhKeys.size >= 30, `zh 字典应含完整的调查摘要键（实得 ${zhKeys.size}）`);
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), 'invest.* 字典键两语不一致');
  for (const required of ['invest.truncated', 'invest.incomplete', 'invest.hasMore', 'invest.skipped', 'invest.range', 'invest.skip.filesSkippedLarge', 'invest.skip.depthCuts', 'invest.range.nextOffset', 'invest.range.seqRange', 'invest.status.ok', 'invest.status.empty']) {
    assert.ok(zhKeys.has(required), `字典缺少 ${required}`);
  }
});

/** 会话控件不接管原因的闭集（design §10.3）：两种全局原因在前，六种会话可接管性原因在后。 */
const BLOCKED_BY = Object.freeze([
  'migration-pending', 'config-blocked',
  'mode-off', 'preset-unknown', 'preset-not-listed', 'root-not-takeover', 'subagents-skip', 'subagents-unknown',
]);

test('getState.blockedBy 闭集：八种原因与 null 都过 typert 结果 schema 与类型声明，退役值仍被拒绝', () => {
  const schema = schemaOf('GetStateResult');
  for (const reason of [...BLOCKED_BY, null]) {
    assert.equal(schema.parse(getStateResult({ blockedBy: reason })).blockedBy, reason, `blockedBy=${reason} 应通过 GetStateResult schema`);
  }
  assert.throws(() => schema.parse(getStateResult({ blockedBy: 'config-rule-only' })), '退役的 config-rule-only 不在闭集');
  // 网关按类型声明序列化、客户端按声明取用：zod 枚举与手写声明必须同步。
  const declaration = TYPERT.model.services.flatMap((service) => service.types ?? []).find((type) => type.name === 'GetStateResult')?.declaration ?? '';
  assert.ok(declaration.length > 0, '清单应有 GetStateResult 类型声明');
  for (const reason of BLOCKED_BY) assert.ok(declaration.includes(`"${reason}"`), `GetStateResult 类型声明应登记 ${reason}`);
  // 客户端只把两种全局原因渲染成提醒句键；会话可接管性原因只隐藏控件。
  const composer = sectionOf('function ComposerModelSelect', 'const seatDescription');
  for (const key of ['composer.migrationPending', 'risk.takeover.configBlocked']) assert.ok(composer.includes(key), `会话控件应消费全局原因句键 ${key}`);
});

test('getState.blockedBy 按当前会话折算：会话自身的接管资格先于全局原因；委派链不可读时不下结论', async () => {
  // 主会话 root 与委派子代理 sub（parentSession=root、delegationDepth=1）；会话对象自带 header。
  const mainHeader = { id: 'root' };
  const subHeader = { id: 'sub', parentSession: 'root', delegationDepth: 1 };
  const ctxOf = ({ headers = {}, current = {}, defaultPreset = 'auto-approve' } = {}) => ({
    sessions: {
      get: (id) => (headers[id] === undefined ? undefined : { id: headers[id].id, header: headers[id] }),
      list: () => Object.values(headers).map((header) => ({ id: header.id, header })),
    },
    reflect: { provide() {} },
    get: () => undefined,
    permissionPresets: { current: (session) => current[session?.id], defaultPreset, presets: {}, names: ['auto-approve', 'workspace-write'] },
  });
  const configOf = (overrides) => ({ read: () => ({ ok: true, cfg: normalizeConfig(Config(overrides)) }) });
  const stateOf = async (ctx, overrides, core = {}) =>
    schemaOf('GetStateResult').parse(await new ApproveForMeService(ctx, { core: { state: 'accepting', runtime: null, ...core }, config: configOf(overrides) }).getState('sub'));
  const listed = { trigger: { presets: ['auto-approve'] } };
  const both = (current, extra = {}) => ctxOf({ headers: { root: mainHeader, sub: subHeader }, current, ...extra });
  const pending = { migration: { pending: true } };

  // 资格成立（子代理预设在名单内、覆盖开启、根在名单内）时才套全局原因：迁移待接受 → migration-pending，不显示为已接管。
  let state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), listed, pending);
  assert.equal(state.blockedBy, 'migration-pending', '有接管资格的会话才收到升级待接受原因');
  assert.equal(state.active, false);
  // 同一会话无全局原因：null，显示为已接管。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), listed);
  assert.equal(state.blockedBy, null);
  assert.equal(state.active, true);
  // mode-off 先于预设折算：关闭模式不被套上升级提醒。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), { ...listed, mode: 'off' }, pending);
  assert.equal(state.blockedBy, 'mode-off');
  assert.equal(state.preset, 'auto-approve', 'mode=off 时预设照常上报');
  // 已开始但预设读不到（连默认预设也读不到；null 不会触发参数默认值）：preset-unknown；
  // trigger.unknown=review 把 active 折为 true 也不改判。
  state = await stateOf(both({}, { defaultPreset: null }), { trigger: { presets: ['auto-approve'], unknown: 'review' } }, pending);
  assert.equal(state.preset, null);
  assert.equal(state.blockedBy, 'preset-unknown', '不以部署默认冒充实际预设，也不被套上升级提醒');
  // 预设已给出但不在名单内：preset-not-listed，优先于迁移待接受。
  state = await stateOf(both({ root: 'auto-approve', sub: 'workspace-write' }), listed, pending);
  assert.equal(state.blockedBy, 'preset-not-listed');
  // 子代理覆盖不是 review：subagents-skip（与根预设无关）。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), { trigger: { presets: ['auto-approve'], subagents: 'skip' } }, pending);
  assert.equal(state.blockedBy, 'subagents-skip');
  // 覆盖开启但委派链根已切出名单：root-not-takeover，优先于迁移待接受。
  state = await stateOf(both({ root: 'workspace-write', sub: 'auto-approve' }), { trigger: { presets: ['auto-approve'], subagents: 'review' } }, pending);
  assert.equal(state.blockedBy, 'root-not-takeover');
  // 委派链不可读（父会话头取不到）：服务端不下结论，仍是全局原因，由客户端按它掌握的委派事实继续推导。
  state = await stateOf(ctxOf({ headers: { sub: subHeader }, current: { sub: 'auto-approve' } }), { trigger: { presets: ['auto-approve'], subagents: 'review' } }, pending);
  assert.equal(state.blockedBy, 'migration-pending', '链不可读时不冒充 root-not-takeover，也不隐藏全局原因');
  // 没有会话头（旧宿主、会话已结束）：不做委派判定。
  state = await stateOf(ctxOf({ current: { sub: 'auto-approve' } }), { trigger: { presets: ['auto-approve'], subagents: 'skip' } }, pending);
  assert.equal(state.blockedBy, 'migration-pending');
  // 主会话不受子代理覆盖设置影响：仍是全局原因。
  const mainState = schemaOf('GetStateResult').parse(await new ApproveForMeService(both({ root: 'auto-approve' }), { core: { state: 'accepting', runtime: null, ...pending }, config: configOf({ trigger: { presets: ['auto-approve'], subagents: 'skip' } }) }).getState('root'));
  assert.equal(mainState.blockedBy, 'migration-pending', '主会话不看 trigger.subagents');
});
