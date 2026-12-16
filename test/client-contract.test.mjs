/**
 * 客户端 ↔ Typert 契约测试（design §8.6、§10.2、§10.3）。
 *
 * 两层证据：
 * 1. 共享夹具必须通过 `typert.host.js` 的实际 zod 结果 schema，且键集不超出 schema；
 * 2. `client.js` 在记录视图、审批卡与设置页里读取的字段，必须全部存在于对应结果 schema。
 *
 * 迁移/数据发送接受机制已随 requirements §5.3.1 退役：没有 `MigrationState` schema、没有
 * `migration-pending` 阻断原因，设置页不再读 `migrationState`。安装状态与本地文件服务不可用的
 * 说明改由 `getState.install` 承载。接口面按服务端真实形状统一，防止两端各测一套契约。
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
const getStateSchema = schemaOf('GetStateResult');
const presetCatalogSchema = schemaOf('PresetCatalog');
const LIST_KEYS = Object.keys(recordsSchema.shape.records.element.shape);
const DETAIL_KEYS = Object.keys(recordResultSchema.shape.record.unwrap().shape);
const PENDING_KEYS = Object.keys(pendingSchema.shape.entries.element.shape);
const GETSTATE_KEYS = Object.keys(getStateSchema.shape);
const PRESET_ROW_KEYS = Object.keys(presetCatalogSchema.shape.presets.element.shape);

test('共享夹具通过 typert 结果 schema 校验（真实服务端形状）', () => {
  recordsSchema.parse(traceRecordsResult());
  recordResultSchema.parse(traceRecordResult());
  pendingSchema.parse(pendingStateResult());
  getStateSchema.parse(getStateResult());
  presetCatalogSchema.parse(presetCatalogResult());
});

test('共享夹具键集不超出 typert schema（新增字段必须先出现在服务端清单）', () => {
  for (const key of Object.keys(traceRow())) assert.ok(LIST_KEYS.includes(key), `列表夹具字段 ${key} 不在 TraceRecordRow schema`);
  for (const key of Object.keys(traceDetail())) assert.ok(DETAIL_KEYS.includes(key), `详情夹具字段 ${key} 不在 TraceRecordDetail schema`);
  for (const key of Object.keys(pendingEntry())) assert.ok(PENDING_KEYS.includes(key), `待决夹具字段 ${key} 不在 PendingEntry schema`);
  for (const key of Object.keys(getStateResult())) assert.ok(GETSTATE_KEYS.includes(key), `getState 夹具字段 ${key} 不在 GetStateResult schema`);
  for (const row of presetCatalogResult().presets) {
    for (const key of Object.keys(row)) assert.ok(PRESET_ROW_KEYS.includes(key), `预设目录行字段 ${key} 不在 PresetRow schema`);
  }
});

test('迁移机制已退役：清单没有 MigrationState schema，blockedBy 闭集不含 migration-pending，客户端不再读迁移端点', () => {
  assert.equal(SCHEMAS.has('MigrationState'), false, 'typert.host.js 不得再导出 MigrationState 结果 schema');
  assert.equal(/approveForMe\/migrationState/u.test(CLIENT), false, '客户端不得再调用 approveForMe/migrationState');
  assert.equal(/approveForMe\/acceptDataSending/u.test(CLIENT), false, '客户端不得再调用 approveForMe/acceptDataSending');
  const declaration = TYPERT.model.services.flatMap((service) => service.types ?? []).find((type) => type.name === 'GetStateResult')?.declaration ?? '';
  assert.equal(declaration.includes('migration-pending'), false, 'GetStateResult 类型声明不得登记 migration-pending');
  assert.throws(() => getStateSchema.parse(getStateResult({ blockedBy: 'migration-pending' })), '退役的 migration-pending 不在 blockedBy 闭集');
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
  for (const field of accessedFields(review, 'record')) {
    assert.ok(LIST_KEYS.includes(field), `客户端读取列表行 record.${field}，但 TraceRecordRow schema 未声明`);
  }
  // 本工作树基线 typert 尚未并入服务端工作树声明的新记录字段；合并后应去掉对应项，恢复为全部由 schema 声明。
  // - modelSource / fallbackRecovery / rationaleTruncated：记录详情字段（design §8.4、§10.5），P2 的 ae626ee
  //   尚未声明，待服务端补进 TraceRecordDetail schema 后移出。
  // - streamSuspendThreshold：记录详情里的熔断恢复阈值。P2 的 ae626ee 已在 getState.concurrency 声明它，
  //   但 TraceRecordDetail 尚未声明；记录视图读的是 detail.streamSuspendThreshold，待服务端补进后移出。
  const pendingServerFields = new Set(['modelSource', 'fallbackRecovery', 'rationaleTruncated', 'streamSuspendThreshold']);
  for (const field of accessedFields(review, 'detail')) {
    assert.ok(DETAIL_KEYS.includes(field) || pendingServerFields.has(field), `客户端读取 detail.${field}，但 traceRecordDetailSchema 未声明且不在待并入的服务端字段清单`);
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
  assert.ok(dock.includes('commandIssue === "unavailable"'), '取不到全文（未证结束）写暂不可取句');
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

test('设置页读取的 getState 字段存在于 typert schema：接管状态、平台、生效层名单、安装视图', () => {
  // 设置页消费的全局状态字段（design §10.2、§10.3）：全部在 GetStateResult schema 内。
  for (const field of ['takeover', 'platform', 'triggerPresets', 'install', 'driveTypes', 'modelIssues', 'configError']) {
    assert.ok(GETSTATE_KEYS.includes(field), `客户端消费 getState.${field}，但 GetStateResult schema 未声明`);
  }
  for (const read of ['response.value?.takeover', 'response.value?.platform', 'response.value?.triggerPresets', 'response.value?.modelIssues', 'response.value?.driveTypes', 'response.value?.install']) {
    assert.ok(CLIENT.includes(read), `设置页必须消费 getState 字段：${read}`);
  }
  // 生效层名单形状：list/readable/catalog；目录行带 isAuto/sandbox/approval（design §10.2“名单中的官方 auto”）。
  // schema 为 `.nullable().optional()`：先剥 optional 再剥 nullable（旧服务端或缺或为 null）。
  const triggerPresets = getStateSchema.shape.triggerPresets.unwrap().unwrap();
  assert.equal(getStateSchema.shape.triggerPresets.isOptional(), true, 'triggerPresets 对旧服务端可选');
  assert.equal(getStateSchema.shape.triggerPresets.isNullable(), true, 'triggerPresets 对旧服务端可为 null');
  assert.deepEqual(Object.keys(triggerPresets.shape).sort(), ['catalog', 'list', 'readable'], 'triggerPresets 形状为 list/readable/catalog');
  const row = triggerPresets.shape.catalog.unwrap().shape.presets.element;
  for (const key of ['id', 'label', 'description', 'isDefault', 'isAuto']) assert.ok(key in row.shape, `目录行应声明 ${key}`);
  // 安装视图（ISS-612）：状态三态与文件服务单列，不据此把安装判为失败；对旧服务端可选。
  const installOuter = getStateSchema.shape.install;
  const install = installOuter.isNullable() ? installOuter.unwrap().unwrap() : installOuter.unwrap();
  assert.ok('status' in install.shape && 'fileService' in install.shape, 'getState.install 带 status 与 fileService');
  assert.equal(CLIENT.includes('localFileEvidence'), false, 'getState.localFileEvidence 已退役，客户端不得读取');
  assert.equal(/\breadFailed\b/u.test(CLIENT), false, '客户端仍读取 traceRecords.readFailed');
  assert.equal(/\bwriteFailed\b/u.test(CLIENT), false, '客户端仍读取 traceRecords.writeFailed');
});

test('设置页健康行读取的 concurrency 字段：已由 typert 声明，或登记为待并入的服务端字段', () => {
  // 健康行（design §10.2“排队与并发”行、§7.4、15.1 第 10 项 2a）从 getState.concurrency 读数。
  // 本工作树基线 typert 没有 concurrency 视图；服务端工作树 P2 的 ae626ee 已在 zod schema 与
  // ConcurrencyView 类型声明里登记 unconfirmedStreams / routeSuspended / streamSuspendThreshold /
  // reservedSlots，合并后这四项由 schema 断言接管、从 pending 清单移出。
  // - globalReserved：保留位之和。P2 的 ae626ee 尚未声明，待服务端实现 Typert 后移出；缺失时客户端按
  //   reservedSlots[].count 求和。
  // - capMax：服务端尚未声明，健康行本包不消费，只登记待并入；并入后如需读取再按 schema 断言。
  const pendingConcurrencyFields = new Set(['unconfirmedStreams', 'routeSuspended', 'streamSuspendThreshold', 'reservedSlots', 'globalReserved', 'capMax']);
  const concurrencySchema = getStateSchema.shape.concurrency;
  const concurrencyKeys = concurrencySchema === undefined ? [] : Object.keys(concurrencySchema.unwrap().shape);
  const health = sectionOf('const healthNotice = (() => {', 'const fieldNamesOf = (paths) => {');
  const accessed = accessedFields(health, 'concurrency');
  for (const field of ['unconfirmedStreams', 'streamSuspendThreshold', 'routeSuspended', 'reservedSlots', 'globalReserved']) {
    assert.ok(accessed.includes(field), `健康行必须读取 concurrency.${field}`);
  }
  for (const field of accessed) {
    assert.ok(concurrencyKeys.includes(field) || pendingConcurrencyFields.has(field), `客户端读取 concurrency.${field}，但 typert 未声明且不在待并入清单`);
  }
  // 保留位之和优先取 globalReserved，缺失时按 reservedSlots[].count 求和；两种来源都在代码里。
  assert.match(health, /concurrency\.globalReserved/u, '保留位之和优先取 globalReserved');
  assert.match(health, /reservedSlots\.reduce\(\(sum, slot\) => sum \+ Math\.floor\(slot\.count\), 0\)/u, '没有 globalReserved 时按 reservedSlots[].count 求和');
  // 上限句只出现一次：未确认计数行之后，或保留位行之后。
  assert.match(health, /let limitShown = false;/u, '上限句用 limitShown 去重');
  assert.equal((health.match(/limitShown = true/gu) ?? []).length, 3, '三处可能追加上限句的位置都标记已显示');
});

test('presetCatalog 目录行带 isAuto：官方 auto 不作为可新增选项，已在名单中时可见并标“不接管”', () => {
  const schema = schemaOf('PresetCatalog');
  const parsed = schema.parse({
    presets: [{ id: 'auto-approve', label: '自动审批', description: '', isDefault: true, isAuto: false, sandbox: 'workspace-write', approval: 'ask' }],
    configured: ['auto-approve', 'auto'],
  });
  assert.equal(parsed.presets[0].isAuto, false);
  assert.equal(parsed.configured.includes('auto'), true, '已配置的 auto 原样回显，不被过滤');
  assert.ok(PRESET_ROW_KEYS.includes('isAuto'), 'PresetRow schema 声明 isAuto');
  // 客户端：目录里的 auto 不作为可新增选项；已在暂存名单中时可见并带标记。
  const picker = sectionOf('function PresetPicker(', 'const limitQuantityTextOf =');
  assert.match(picker, /\.filter\(\(row\) => row\.id !== "auto"\)/u, '多选过滤掉目录里的 auto');
  assert.match(picker, /selected\.includes\("auto"\)/u, '已在名单中时才列出 auto 行');
  assert.match(picker, /row\.isAuto \? jsxRuntime\.jsx\("span", \{ className: "dsafm_tag dsafm_tag_auto"/u, 'auto 行带“官方自动审查，不接管”标记');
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
  assert.match(review, /if \(tool\.truncated === true\) segments\.push\(t\("invest\.truncated"\)\)/u, '截断只在服务端标 true 时输出');
  assert.match(review, /if \(tool\.incomplete === true\) segments\.push\(t\("invest\.incomplete"\)\)/u, '未查完只在服务端标 true 时输出');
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

/** 会话控件不接管原因的闭集（design §10.3）：一种全局原因在前，六种会话可接管性原因在后；0.3.0 线没有 migration-pending。 */
const BLOCKED_BY = Object.freeze([
  'config-blocked',
  'mode-off', 'preset-unknown', 'preset-not-listed', 'root-not-takeover', 'subagents-skip', 'subagents-unknown', 'official-auto',
]);

test('getState.blockedBy 闭集：八种原因与 null 都过 typert 结果 schema 与类型声明，退役值仍被拒绝', () => {
  const schema = schemaOf('GetStateResult');
  for (const reason of [...BLOCKED_BY, null]) {
    assert.equal(schema.parse(getStateResult({ blockedBy: reason })).blockedBy, reason, `blockedBy=${reason} 应通过 GetStateResult schema`);
  }
  assert.throws(() => schema.parse(getStateResult({ blockedBy: 'config-rule-only' })), '退役的 config-rule-only 不在闭集');
  assert.throws(() => schema.parse(getStateResult({ blockedBy: 'migration-pending' })), '退役的 migration-pending 不在闭集');
  // 网关按类型声明序列化、客户端按声明取用：zod 枚举与手写声明必须同步。
  const declaration = TYPERT.model.services.flatMap((service) => service.types ?? []).find((type) => type.name === 'GetStateResult')?.declaration ?? '';
  assert.ok(declaration.length > 0, '清单应有 GetStateResult 类型声明');
  for (const reason of BLOCKED_BY) assert.ok(declaration.includes(`"${reason}"`), `GetStateResult 类型声明应登记 ${reason}`);
  // 客户端只把全局原因渲染成提醒句键；会话可接管性原因只隐藏控件。
  const composer = sectionOf('function ComposerModelSelect', 'const seatDescription');
  assert.ok(composer.includes('risk.takeover.configBlocked'), '会话控件应消费全局原因句键 risk.takeover.configBlocked');
  assert.equal(composer.includes('composer.migrationPending'), false, '会话控件不再消费迁移待接受句键');
});

/**
 * 取手写接口声明里的顶层属性（忽略嵌套对象内部的字段）：按花括号深度为 0 的 `;` 切分，每段取开头的属性名与可选标记。
 * @param {string} declaration - `export interface X { ... }` 形态的声明字符串。
 * @returns {{name: string, optional: boolean}[]} 顶层属性。
 */
function topLevelProps(declaration) {
  const body = declaration.slice(declaration.indexOf('{') + 1, declaration.lastIndexOf('}'));
  const props = [];
  let depth = 0;
  let segment = '';
  const push = () => {
    const match = /^\s*([A-Za-z_$][\w$]*)(\?)?\s*:/u.exec(segment);
    if (match) props.push({ name: match[1], optional: match[2] === '?' });
    segment = '';
  };
  for (const ch of body) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (ch === ';' && depth === 0) push();
    else segment += ch;
  }
  push();
  return props;
}

test('GetStateResult 类型声明与 zod schema 顶层字段同步：漏登记、多登记或可选性不一致都失败（install 不再漏）', () => {
  const declaration = TYPERT.model.services.flatMap((service) => service.types ?? []).find((type) => type.name === 'GetStateResult')?.declaration ?? '';
  const declared = new Map(topLevelProps(declaration).map((prop) => [prop.name, prop.optional]));
  for (const [field, schema] of Object.entries(getStateSchema.shape)) {
    assert.ok(declared.has(field), `GetStateResult 类型声明漏登记 schema 字段 ${field}`);
    assert.equal(declared.get(field), schema.isOptional(), `GetStateResult.${field} 的可选性在 schema 与类型声明间不一致`);
  }
  for (const name of declared.keys()) {
    assert.ok(name in getStateSchema.shape, `GetStateResult 类型声明多出 schema 没有的字段 ${name}`);
  }
  assert.ok(declared.has('install'), 'install 已在 schema 与客户端读取，类型声明必须登记');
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
  const configOf = (overrides, health) => ({
    read: () => ({ ok: true, cfg: { ...normalizeConfig(Config(overrides)), ...(health ? { configHealth: health } : {}) } }),
  });
  const stateOf = async (ctx, overrides, core = {}, health) =>
    getStateSchema.parse(await new ApproveForMeService(ctx, { core: { state: 'accepting', runtime: null, ...core }, config: configOf(overrides, health) }).getState('sub'));
  const listed = { trigger: { presets: ['auto-approve'] } };
  const both = (current, extra = {}) => ctxOf({ headers: { root: mainHeader, sub: subHeader }, current, ...extra });
  // 全局阻断只有一个来源：生效配置整体无效（config-blocked）。
  const blocked = { takeover: 'blocked' };

  // 资格成立（子代理预设在名单内、覆盖开启、根在名单内）时才套全局原因：配置受阻 → config-blocked，不显示为已接管。
  let state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), listed, {}, blocked);
  assert.equal(state.blockedBy, 'config-blocked', '有接管资格的会话才收到配置受阻原因');
  assert.equal(state.active, false);
  // 同一会话无全局原因：null，显示为已接管。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), listed);
  assert.equal(state.blockedBy, null);
  assert.equal(state.active, true);
  // mode-off 先于预设折算：关闭模式不被套上配置受阻。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), { ...listed, mode: 'off' }, {}, blocked);
  assert.equal(state.blockedBy, 'mode-off');
  assert.equal(state.preset, 'auto-approve', 'mode=off 时预设照常上报');
  // 已开始但预设读不到（连默认预设也读不到；null 不会触发参数默认值）：preset-unknown；
  // trigger.unknown=review 把 active 折为 true 也不改判。
  state = await stateOf(both({}, { defaultPreset: null }), { trigger: { presets: ['auto-approve'], unknown: 'review' } }, {}, blocked);
  assert.equal(state.preset, null);
  assert.equal(state.blockedBy, 'preset-unknown', '不以部署默认冒充实际预设，也不被套上配置受阻');
  // 预设已给出但不在名单内：preset-not-listed，优先于配置受阻。
  state = await stateOf(both({ root: 'auto-approve', sub: 'workspace-write' }), listed, {}, blocked);
  assert.equal(state.blockedBy, 'preset-not-listed');
  // 子代理覆盖不是 review：subagents-skip（与根预设无关）。
  state = await stateOf(both({ root: 'auto-approve', sub: 'auto-approve' }), { trigger: { presets: ['auto-approve'], subagents: 'skip' } }, {}, blocked);
  assert.equal(state.blockedBy, 'subagents-skip');
  // 覆盖开启但委派链根已切出名单：root-not-takeover，优先于配置受阻。
  state = await stateOf(both({ root: 'workspace-write', sub: 'auto-approve' }), { trigger: { presets: ['auto-approve'], subagents: 'review' } }, {}, blocked);
  assert.equal(state.blockedBy, 'root-not-takeover');
  // 委派链不可读（父会话头取不到）：服务端不下结论，仍是全局原因，由客户端按它掌握的委派事实继续推导。
  state = await stateOf(ctxOf({ headers: { sub: subHeader }, current: { sub: 'auto-approve' } }), { trigger: { presets: ['auto-approve'], subagents: 'review' } }, {}, blocked);
  assert.equal(state.blockedBy, 'config-blocked', '链不可读时不冒充 root-not-takeover，也不隐藏全局原因');
  // 没有会话头（旧宿主、会话已结束）：不做委派判定。
  state = await stateOf(ctxOf({ current: { sub: 'auto-approve' } }), { trigger: { presets: ['auto-approve'], subagents: 'skip' } }, {}, blocked);
  assert.equal(state.blockedBy, 'config-blocked');
  // 主会话不受子代理覆盖设置影响：仍是全局原因。
  const mainState = getStateSchema.parse(await new ApproveForMeService(both({ root: 'auto-approve' }), { core: { state: 'accepting', runtime: null }, config: configOf({ trigger: { presets: ['auto-approve'], subagents: 'skip' } }, blocked) }).getState('root'));
  assert.equal(mainState.blockedBy, 'config-blocked', '主会话不看 trigger.subagents');
});

test('getState.triggerPresets：只回显生效层名单，目录可读时带 names 与逐项快照，auto 标 isAuto', async () => {
  const presets = { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask', name: '自动审批' }, workspaceWrite: undefined };
  const service = {
    current: () => 'auto-approve',
    defaultPreset: 'auto-approve',
    presets: { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask', name: '自动审批' } },
    names: ['auto-approve', 'workspace-write', 'auto'],
    resolve: (name) => (name === 'auto' ? { sandbox: 'danger-full-access', approval: 'ask' } : presets[name]),
  };
  const ctx = {
    sessions: { get: () => undefined, list: () => [] },
    reflect: { provide() {} },
    get: () => undefined,
    permissionPresets: service,
  };
  const config = { read: () => ({ ok: true, cfg: normalizeConfig(Config({ trigger: { presets: ['auto-approve', 'auto'] } })) }) };
  const state = getStateSchema.parse(await new ApproveForMeService(ctx, { core: { state: 'accepting', runtime: null }, config }).getState('root'));
  assert.equal(state.triggerPresets.readable, true, '宿主预设服务在场即可读');
  assert.deepEqual(state.triggerPresets.list, ['auto-approve', 'auto'], '回显生效层名单，含无效的 auto');
  assert.deepEqual(state.triggerPresets.catalog.names, ['auto-approve', 'workspace-write', 'auto']);
  const autoRow = state.triggerPresets.catalog.presets.find((row) => row.id === 'auto');
  assert.equal(autoRow.isAuto, true, '官方 auto 行标 isAuto');
  assert.equal(autoRow.sandbox, 'danger-full-access');
  assert.equal(autoRow.approval, 'ask');
  assert.equal(state.triggerPresets.catalog.presets.find((row) => row.id === 'auto-approve').isAuto, false);
  // 宿主没有预设服务：目录不可读，不猜。
  const bare = getStateSchema.parse(await new ApproveForMeService(
    { sessions: { get: () => undefined, list: () => [] }, reflect: { provide() {} }, get: () => undefined },
    { core: { state: 'accepting', runtime: null }, config },
  ).getState('root'));
  assert.equal(bare.triggerPresets.readable, false);
  assert.equal(bare.triggerPresets.catalog, null);
  assert.deepEqual(bare.triggerPresets.list, ['auto-approve', 'auto'], '名单仍按生效配置回显');
});
