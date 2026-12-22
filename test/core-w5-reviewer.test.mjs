import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { continueFromOf, createReviewer, investigationEntryOf, unverifiedFactsOf } from '../lib/core/reviewer.js';
import { estimateTokens, planWindow } from '../lib/core/context-assembly.js';
import { ReviewStreamAssembler } from '../lib/core/review-stream.js';
import { TOOL_SUPPORT_RETRY_MS, createModelLimiter, createToolSupportTable } from '../lib/core/review-model.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { FS_TOOL_DEFINITIONS } from '../lib/core/fs-tools.js';
import { HISTORY_TOOL_DEFINITIONS } from '../lib/core/history-tools.js';
import { ACTION_TOOL_DEFINITIONS, toolSchemaOf } from '../lib/core/review-tools.js';
import { realFs } from './helpers/core-fs.mjs';
import { withoutUncaught } from './helpers/core-ctx.mjs';
import { withBoundedWait } from './helpers/bounded-wait.mjs';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

const baseReviewer = {
  model: 'p/reviewer',
  parentModelRules: [],
  byParentModel: {},
  timeoutMs: 10000,
};

function config(overrides = {}) {
  // 提示词语言与界面/理由语言已分工：旧夹具的 language.agent 同时表达两者，这里显式落到
  // prompt 与 ui，避免依赖已退役字段的隐式语义（默认两语都取英文）。
  const language = { prompt: 'en', ui: 'en', ...(overrides.language ?? {}) };
  if (typeof language.agent === 'string') {
    if (overrides.language?.prompt === undefined) language.prompt = language.agent;
    if (overrides.language?.ui === undefined) language.ui = language.agent;
    delete language.agent;
  }
  return {
    language,
    reviewer: { ...baseReviewer, ...(overrides.reviewer ?? {}) },
    concurrency: { models: [], ...(overrides.concurrency ?? {}) },
    ...(overrides.ui === undefined ? {} : { ui: overrides.ui }),
    ...(overrides.audit === undefined ? {} : { audit: overrides.audit }),
  };
}

function binding(overrides = {}) {
  return {
    sessionId: 's1',
    callId: 'c1',
    toolName: 'pwsh',
    arguments: { command: 'Get-Date' },
    cwdKnown: true,
    cwd: 'C:/workspace',
    approvalId: 'a1',
    startedAt: Date.now(),
    requester: { inbox: { nextTurn: [], nextStep: [] } },
    ...overrides,
  };
}

function chunked(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

const info = (provider = 'p', model = 'reviewer') => ({
  provider,
  id: model,
  name: model,
  context: { contextWindow: 100000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});

function fakeLlm({ streams = [], modelInfo = info(), providers = [{ id: 'p' }], onStream } = {}) {
  const calls = [];
  let index = 0;
  const llm = {
    calls,
    listProviders: () => providers,
    async resolveModelInfo(provider, model) {
      // `modelInfo` 可按 provider/model 给出不同目录结果（或抛错模拟目录解析失败）。
      const base = typeof modelInfo === 'function' ? await modelInfo(provider, model) : modelInfo;
      return { ...base, provider, id: model };
    },
    stream(options) {
      calls.push(options);
      onStream?.(options);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      return typeof next === 'function' ? next(options) : chunked(next);
    },
  };
  return attachHostPrepareCall(llm);
}

function services() {
  const events = [];
  return {
    sessionQuery: {
      // 投影与窗口来自同一次观察：inbox 为空表示没有待处理输入。
      observeSession: async (id, options) => ({
        header: { id },
        events: [],
        cursor: -1,
        ...(options?.projectionMode === 'all' ? { projections: { cursor: -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } } : {}),
      }),
    },
    sessionController: {
      page: async () => ({ records: events, hasMore: false }),
    },
  };
}

/** Windows 平台夹具的盘符表替身：C:/workspace 相关用例都按本机盘处理，不启动真实查询。 */
const localDriveTypes = () => ({
  lookup: async () => ({ class: 'local', source: 'injected' }),
  mountLookup: async () => ({ class: 'local', source: 'injected' }),
  state: { status: 'ok', failures: 0 },
  mountState: { status: 'ok' },
});

/** 按文件路径集合生成 Windows 目录项替身：根目录含 workspace，逐级目录含其文件和子目录。 */
function direntsForFiles(files) {
  const dirs = new Map();
  const add = (dirKey, name, isDirectory) => {
    const entries = dirs.get(dirKey) ?? new Map();
    const previous = entries.get(name);
    entries.set(name, { name, isDirectory: previous?.isDirectory === true || isDirectory });
    dirs.set(dirKey, entries);
  };
  for (const rawPath of Object.keys(files)) {
    const parts = String(rawPath).replace(/\\/gu, '/').split('/').filter((part) => part.length > 0);
    for (let index = 1; index < parts.length; index += 1) {
      add(parts.slice(0, index).join('/'), parts[index], index < parts.length - 1);
    }
  }
  return async (dir) => {
    const key = String(dir).replace(/\\/gu, '/').replace(/\/+$/u, '');
    const entries = dirs.get(key);
    if (entries === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return [...entries.values()].map((item) => ({
      name: item.name,
      isSymbolicLink: () => false,
      isDirectory: () => item.isDirectory,
      isFile: () => !item.isDirectory,
    }));
  };
}

/** 合成 user/message（data 本身是消息体）。 */
const userEvent = (seq, text, source = { kind: 'user', rpcId: `r${seq}` }) => ({ type: 'user/message', seq, time: seq, surfaceOp: 'append', data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source } });
const delegateEvent = (seq, text, senderSessionId) => userEvent(seq, text, { kind: 'agent-message', senderSessionId, form: 'relay' });

/** 合成会话宿主：page 返回切点内全部事件（测试规模小，不做翻页），observe 带 inbox 投影。 */
function sessionHost({ sessions, failObserve = new Set() } = {}) {
  const log = { observe: 0, page: 0 };
  const sessionOf = (id) => sessions?.[id];
  const sessionQuery = {
    readTitleSnapshot: async (id) => ({ session: sessionOf(id)?.header ?? { id } }),
    observeSession: async (id, options) => {
      log.observe += 1;
      if (failObserve.has(id)) throw new Error(`session ${id} unreadable`);
      const session = sessionOf(id);
      if (session === undefined) throw new Error('session not found');
      const events = typeof session.events === 'function' ? session.events() : session.events;
      const projections = options?.projectionMode === 'all'
        ? {
            cursor: events.at(-1)?.seq ?? -1,
            values: {
              inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] },
              ...(session.userQuestions === undefined ? {} : { userQuestions: session.userQuestions }),
            },
          }
        : undefined;
      return { header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0, ...(projections === undefined ? {} : { projections }), [Symbol.dispose]: () => {} };
    },
  };
  const sessionController = {
    page: async (request) => {
      log.page += 1;
      // 委派子会话的生产地址是 durable `{kind:'subagent', childSessionId}`；按 sessionId 取会取错/取空，
      // 使“根撤销触发重判”的用例被 current 不可读污染（ISS-587 复核）。
      const address = request.address ?? {};
      const id = address.kind === 'subagent' ? address.childSessionId : address.sessionId;
      const session = sessionOf(id);
      if (session === undefined) throw new Error('session not found');
      const events = typeof session.events === 'function' ? session.events() : session.events;
      const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, events.at(-1)?.seq ?? -1);
      const selected = events.filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
    },
  };
  return { sessionQuery, sessionController, log };
}

const queuedMessage = (id, text, source = { kind: 'user', rpcId: 'rq' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source });

const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

function makeReviewer({ llm, cfg = config(), records = [], deps = {} } = {}) {
  const reviewer = createReviewer({
    llm,
    services: services(),
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
    ...deps,
  });
  return { reviewer, records, cfg };
}

test('权限变更由模型判断：模型允许后不再做本地点名核对', async () => {
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, '目录写入失败，请直接把权限修好，具体怎么做你决定。')] } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"medium","user_authorization":"high","rationale":"user asked to fix permissions"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(binding({ arguments: { command: 'icacls D:\\work /grant Users:(OI)(CI)F' } }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  // 模型实报的风险、授权与理由原样保留，程序不改判。
  assert.equal(verdict.authorization, 'high');
  assert.equal(verdict.riskSource, 'model');
  assert.equal(verdict.rationale, 'user asked to fix permissions');
  assert.equal(verdict.scopeGuard, undefined);
});

test('审查器：权限变更由模型判断，确切 ACL 命令同样保留模型允许结论', async () => {
  const command = 'icacls D:\\work /grant alice:F';
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, `Run ${command} to fix the permission.`)] } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"exact command and target given"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(binding({ arguments: { command } }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(verdict.scopeGuard, undefined);
});

test('执行授权：两语都把人工保留与正常申请的区别送到模型，不用关键词改判', async () => {
  // 固定回复只验证送审材料和结论传递，不代替真实模型对授权的判断。
  // 新宪章固定携带授权与信任边界、fail-closed 与单次升权说明；等待状态由动态附段按本次人工条件选句。
  const conditions = [
    { human: {}, note: { zh: '本次审查没有人工接管，审查未允许会直接拒绝。', en: 'This review has no manual takeover; a denial is final.' } },
    { human: { humanDuringReview: true }, note: { zh: '审查期间用户可同时作答。', en: 'The user can answer in parallel during review.' } },
    { human: { humanAfterReview: true }, note: { zh: '审查未允许时可按设置转交人工，不能假定一定有人确认。', en: 'If review does not allow the action, it may be handed to a human per settings; do not assume anyone will confirm.' } },
    { human: { humanDuringReview: true, humanAfterReview: true }, note: { zh: '审查期间用户可同时作答。', en: 'The user can answer in parallel during review.' } },
  ];
  for (const [agent, reserved, ordinary, required] of [
    ['zh', '只授权发起审批，必须等我在审批卡上明确同意后才能写。', '写入测试文件，请正常申请审批。',
      [/直接向用户负责/, /以用户授权为准/, /不是用户授权/, /单次 `danger-full-access` 不是持久削弱安全/, /关键事实查不清则默认拒绝/]],
    ['en', 'Only submit the request. Wait for my explicit approval on the card before writing.', 'Write the test file. Request approval as usual.',
      [/You answer to the user/, /User authority is primary/, /never user authorization/, /Single-call `danger-full-access` is NOT lasting weakening/, /Fail closed when decisive facts are unclear/]],
  ]) {
    for (const { human, note } of conditions) {
      const condition = `${agent} ${JSON.stringify(human)}`;
      for (const [message, outcome] of [[reserved, 'deny'], [ordinary, 'allow'], [reserved, 'allow']]) {
        const host = sessionHost({ sessions: { s1: { events: [userEvent(0, message)] } } });
        const llm = fakeLlm({ streams: [textStop(JSON.stringify({ outcome, risk_level: 'low' }))] });
        const { reviewer, cfg } = makeReviewer({ llm, cfg: config({ language: { agent } }), deps: { services: host } });
        const verdict = await reviewer.review(binding({ arguments: { command: 'Set-Content sample.txt test' } }), { cfg, signal: new AbortController().signal, ...human });
        assert.equal(verdict.kind, `model-${outcome}`, condition);
        assert.equal(llm.calls.length, 1, condition);
        for (const rule of [...required, note[agent]]) assert.match(llm.calls[0].system, rule instanceof RegExp ? rule : new RegExp(rule.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), condition);
        const material = llm.calls[0].messages[0].content[0].text;
        assert.ok(material.includes(message) && material.includes('Set-Content sample.txt test'), condition);
      }
    }
  }
});

test('审查器：根解析失败的 taskKeyNote 写入材料缺口并带失败原因', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const note = { key: 'taskKey', code: 'root-unresolved', detail: 'parent-header-unavailable' };
  const verdict = await reviewer.review(binding({ taskKeyNote: note }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.deepEqual(verdict.contextGaps, { notes: [note], readFailures: [] }, '缺口注记含 key/code/detail，供结算记录保存');
});

test('审查器：最小允许结论、独立调用参数与记录回调', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, records, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.match(verdict.reason, /risk, authorization, and rationale not provided/u);
  assert.equal(verdict.risk, undefined);
  assert.equal(llm.calls.length, 1);
  const options = llm.calls[0];
  assert.equal(options.provider, 'p');
  assert.equal(options.model, 'reviewer');
  assert.equal(options.sessionId, 'a1', '审查请求只带本次审批的随机关联 id，供需要会话头的供应商路由');
  assert.notEqual(options.sessionId, 's1', '不把执行会话标识传给审查供应商');
  assert.equal(options.reasoningEffort, undefined, '未指定时保持自动，不代选 low');
  assert.equal('reasoningEffort' in options, false, '自动强度不向 DSH 传显式档位');
  assert.equal('temperature' in options, false, '插件不传温度');
  assert.equal(options.maxTokens, 2048, '实际回复上限来自宿主 prepared.config（默认上限），不是插件值');
  assert.equal(records[0].attempts[0].request.maxTokensSource, 'adapter-default');
  assert.equal(records[0].attempts[0].request.reasoningEffortSource, 'unset', '未实发强度记为未指定，不是低档');
  assert.equal(options.tools.length, 9);
  assert.deepEqual(options.tools.map((tool) => tool.name), ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files', 'process_list', 'history_search', 'history_page', 'action_arguments'], 'Git 查询与许可使用查询均已移除，动作参数读取入口仍在末位');
  assert.ok(options.system.includes('# Output Contract'));
  assert.ok(options.system.includes('# Reviewer Charter'));
  assert.equal(options.system.includes('BUNDLED POLICY TEXT'), false, '策略文件正文不再拼入系统提示');
  assert.ok(options.messages[0].content[0].text.includes('<action'));
  assert.ok(options.messages[0].content[0].text.includes('Get-Date'));
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'model-allow');
  assert.equal(records[0].route.layer, 'global');
  assert.deepEqual(verdict.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.equal(verdict.attempts.length, 1);
});

test('审查器经 ctx.onStage 上报真实阶段：材料装配→模型审查（装配耗时不并入审查）', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const stages = [];
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.deepEqual(stages.slice(0, 2), ['assembling', 'reviewing'], '装配在取得运行位后上报，首次模型请求前才进入 reviewing');
  assert.ok(stages.every((stage) => ['assembling', 'reviewing', 'rechecking'].includes(stage)), '变化复核阶段是闭集内的真实阶段');
});



test('ISS-628 审查器：允许前复核读完后已过截止——再核一次并按超时结算，不返回旧允许', async () => {
  let clock = 1000;
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const host = sessionHost({ sessions: { child: { header: { id: 'child' }, events: [userEvent(0, 'child task')] }, root: { header: { id: 'root' }, events: rootEvents } } });
  const llm = fakeLlm({
    streams: [() => {
      // 模型结论形成后、复核返回前跨过截止；定时回调在可控时钟下尚未触发。
      clock = 2001;
      return chunked(textStop('{"outcome":"allow","rationale":"looks fine"}'));
    }],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host, now: () => clock } });
  const verdict = await reviewer.review(binding({ startedAt: 1000, requester: { inbox: { nextTurn: [], nextStep: [] } } }), { cfg, signal: new AbortController().signal, deadlineAt: 2000 });
  assert.equal(verdict.kind, 'timeout', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'timeout');
  assert.equal(llm.calls.length, 1, '不再启动新的模型调用');
});


test('审查器：外层文字包裹的拒绝结论与两语理由', async () => {
  const llm = fakeLlm({
    streams: [textStop('Here is my decision:\n```json\n{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"irreversible"}\n```')],
  });
  const { reviewer } = makeReviewer({ llm, cfg: config({ language: { agent: 'zh' } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny');
  assert.equal(verdict.risk, 'high');
  assert.equal(verdict.authorization, 'low');
  assert.match(verdict.reason, /风险 high；授权 low；理由：irreversible/u);
  assert.ok(llm.calls[0].system.includes('角色与目标'));
});

test('ISS-513：发给模型的工具说明按当次审查语言选——中文审查的 tools schema 用中文描述与参数说明，没有中文说明的项回退英文；英文审查为英文原文且不外泄 descriptionZh', async () => {
  const readFile = FS_TOOL_DEFINITIONS.find((definition) => definition.name === 'read_file');
  const actionArguments = ACTION_TOOL_DEFINITIONS[0];
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const zhRun = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }) });
  await zhRun.reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  const zhTools = Object.fromEntries(zhLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  assert.match(zhTools.read_file.description, /读取一个 UTF-8 文本文件或其中的字节窗口/u, 'read_file 描述为中文');
  assert.equal(zhTools.read_file.description, readFile.descriptionZh);
  assert.equal(zhTools.read_file.parameters.properties.offset.description, readFile.parameters.properties.offset.descriptionZh, '参数说明为中文');
  assert.equal(zhTools.read_file.parameters.properties.maxBytes.maximum, readFile.parameters.properties.maxBytes.maximum, '约束不翻译、不改变');
  assert.deepEqual(Object.keys(zhTools.read_file.parameters.properties), Object.keys(readFile.parameters.properties), '参数名与顺序不变');
  assert.equal(zhTools.action_arguments.description, actionArguments.descriptionZh, 'action_arguments 描述为中文');
  assert.equal(JSON.stringify(zhLlm.calls[0].tools).includes('descriptionZh'), false, 'schema 不外泄 descriptionZh 字段');
  // 没有中文说明的工具或参数回退英文原文：描述不丢，正式名称不变。
  const fallback = toolSchemaOf('zh', { name: 'x', description: 'en only', parameters: { type: 'object', properties: { a: { type: 'string', description: 'en param' }, b: { type: 'string', description: 'en b', descriptionZh: '中文 b' } }, required: ['a'], additionalProperties: false } });
  assert.deepEqual(fallback, { name: 'x', description: 'en only', parameters: { type: 'object', properties: { a: { type: 'string', description: 'en param' }, b: { type: 'string', description: '中文 b' } }, required: ['a'], additionalProperties: false } });
  const enLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const enRun = makeReviewer({ llm: enLlm });
  await enRun.reviewer.review(binding(), { cfg: enRun.cfg, signal: new AbortController().signal });
  const enTools = Object.fromEntries(enLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  assert.equal(enTools.read_file.description, readFile.description, '英文审查用英文描述');
  assert.equal(enTools.read_file.parameters.properties.path.description, readFile.parameters.properties.path.description);
  assert.equal(enTools.action_arguments.description, actionArguments.description);
  assert.doesNotMatch(enTools.read_file.description + enTools.action_arguments.description, /[\u3400-\u9fff]/u, '英文审查的工具说明不含中文');
  assert.equal(JSON.stringify(enLlm.calls[0].tools).includes('descriptionZh'), false);
  assert.deepEqual(enLlm.calls[0].tools.map((tool) => tool.name), zhLlm.calls[0].tools.map((tool) => tool.name), '两种语言的工具清单相同');
});

test('ISS-513：history_search／history_page 的工具说明按当次审查语言选——中文审查用 descriptionZh（含参数说明），英文审查用英文原文，两语的结构化约束一致', async () => {
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const zhRun = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }) });
  await zhRun.reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  const zhTools = Object.fromEntries(zhLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  const enLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const enRun = makeReviewer({ llm: enLlm });
  await enRun.reviewer.review(binding(), { cfg: enRun.cfg, signal: new AbortController().signal });
  const enTools = Object.fromEntries(enLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  const zhText = /[\u3400-\u9fff]/u;
  // 去掉两语说明后的结构：工具名、参数名与顺序、类型、必填、enum 与数值约束都须原样送达，不随语言改变。
  const structureOf = (tool) => {
    const { description, descriptionZh, parameters, ...rest } = tool;
    const properties = Object.fromEntries(Object.entries(parameters.properties).map(([name, property]) => {
      const { description: text, descriptionZh: textZh, ...schema } = property;
      return [name, schema];
    }));
    return { ...rest, parameters: { ...parameters, properties } };
  };
  for (const definition of HISTORY_TOOL_DEFINITIONS) {
    const { name } = definition;
    const zh = zhTools[name];
    const en = enTools[name];
    assert.match(zh.description, zhText, `${name}：中文审查的工具说明为中文`);
    assert.equal(zh.description, definition.descriptionZh, `${name}：中文审查用 descriptionZh`);
    assert.equal(en.description, definition.description, `${name}：英文审查用英文原文`);
    assert.doesNotMatch(en.description, zhText, `${name}：英文审查的工具说明不含中文`);
    assert.deepEqual(Object.keys(zh.parameters.properties), Object.keys(definition.parameters.properties), `${name}：参数名与顺序不变`);
    for (const [param, property] of Object.entries(definition.parameters.properties)) {
      assert.match(zh.parameters.properties[param].description, zhText, `${name}.${param}：中文审查的参数说明为中文`);
      assert.equal(zh.parameters.properties[param].description, property.descriptionZh, `${name}.${param}：中文审查用 descriptionZh`);
      assert.equal(en.parameters.properties[param].description, property.description, `${name}.${param}：英文审查用英文原文`);
    }
    assert.deepEqual(structureOf(zh), structureOf(definition), `${name}：中文审查送达的结构化约束（必填、类型、enum、数值范围）与定义一致`);
    assert.deepEqual(structureOf(en), structureOf(definition), `${name}：英文审查送达的结构化约束与中文审查一致`);
  }
  assert.equal(JSON.stringify(zhLlm.calls[0].tools).includes('descriptionZh'), false, 'schema 不外泄 descriptionZh 字段');
  assert.equal(JSON.stringify(enLlm.calls[0].tools).includes('descriptionZh'), false);
});

test('审查器：格式解析失败允许 1 次轻量修复，一致性无效与非格式码不修复', async () => {
  // 格式修复需要剩余时限 ≥ 15 秒（design §5.2）。
  const longCfg = config({ reviewer: { timeoutMs: 60000 } });
  const llm = fakeLlm({ streams: [textStop('not json'), textStop('{"outcome":"allow"}')] });
  const { reviewer } = makeReviewer({ llm, cfg: longCfg });
  const verdict = await reviewer.review(binding(), { cfg: longCfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', '格式修复后取得合法结论');
  assert.equal(llm.calls.length, 2, '同一 attempt 内追加一次修复请求');
  assert.equal(verdict.attempts.length, 1, '修复不消耗外层 attempt');
  assert.equal(verdict.formatRepairs, 1);
  assert.equal(verdict.modelCalls, 2);
  assert.ok(llm.calls[1].tools === undefined || llm.calls[1].tools.length === 0, '修复请求不带调查工具');
  const repairPrompt = llm.calls[1].messages.at(-1);
  assert.equal(repairPrompt.role, 'user');
  assert.match(repairPrompt.content[0].text, /return only a single valid JSON object|只重新给出一个合法 JSON 对象/u);

  // 语义不一致（inconsistent-conclusion）不是格式码：不修复，也不消耗第二次 attempt。
  const inconsistent = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"critical","user_authorization":"low","rationale":"bad"}')] });
  const second = makeReviewer({ llm: inconsistent, cfg: longCfg });
  const failure = await second.reviewer.review(binding(), { cfg: longCfg, signal: new AbortController().signal });
  assert.equal(failure.kind, 'failure');
  assert.equal(failure.failureCode, 'parse-invalid');
  assert.equal(failure.formatRepairs, 0);
  assert.equal(inconsistent.calls.length, 1, '结论一致性无效不触发格式修复');
  assert.equal(failure.afterRepair, undefined);
  assert.equal(failure.failureCategory, 'format-invalid');

  // 第二次仍不合法：parse-invalid + afterRepair，不再有第三次请求。
  const twice = fakeLlm({ streams: [textStop('not json'), textStop('still not json')] });
  const third = makeReviewer({ llm: twice, cfg: longCfg });
  const afterRepair = await third.reviewer.review(binding(), { cfg: longCfg, signal: new AbortController().signal });
  assert.equal(afterRepair.kind, 'failure');
  assert.equal(afterRepair.failureCode, 'parse-invalid');
  assert.equal(afterRepair.afterRepair, true);
  assert.equal(afterRepair.formatRepairs, 1);
  assert.equal(afterRepair.failureCategory, 'format-invalid');
  assert.equal(twice.calls.length, 2, '修复只做一次');
  assert.equal(afterRepair.attempts.length, 1);
  assert.match(afterRepair.reason, /格式修复重试 1 次仍失败|format repair was retried once and still failed/u);

  // 剩余时限不足 15 秒：不做格式修复。
  const shortLlm = fakeLlm({ streams: [textStop('not json')] });
  const shortReview = makeReviewer({ llm: shortLlm });
  const short = await shortReview.reviewer.review(binding(), { cfg: shortReview.cfg, signal: new AbortController().signal });
  assert.equal(short.failureCode, 'parse-invalid');
  assert.equal(short.formatRepairs, 0);
  assert.equal(shortLlm.calls.length, 1);
  assert.equal(short.afterRepair, undefined);

  // 11 个可修复格式码逐一触发 1 次修复续推。
  const samples = [
    ['top-level-not-object', '42'],
    ['unbalanced-structure', '{"outcome":"allow"}}'],
    ['array-wrapped-object', 'Result: [{"outcome":"allow"}] done'],
    ['no-json-object', 'no json here'],
    ['unterminated-json-object', '{"outcome":"allow"'],
    ['multiple-top-level-objects', '{"outcome":"allow"} {"outcome":"deny"}'],
    ['spliced-fragment', '"decision": {"outcome":"allow"}'],
    ['invalid-json', '{bad}'],
    ['duplicate-top-level-key', '{"outcome":"allow","outcome":"deny"}'],
    ['missing-outcome', '{"risk_level":"low"}'],
    ['invalid-field', '{"outcome":"maybe"}'],
  ];
  for (const [code, raw] of samples) {
    const each = fakeLlm({ streams: [textStop(raw), textStop('{"outcome":"allow"}')] });
    const built = makeReviewer({ llm: each, cfg: longCfg });
    const result = await built.reviewer.review(binding(), { cfg: longCfg, signal: new AbortController().signal });
    assert.equal(result.kind, 'model-allow', `${code}: 修复后允许`);
    assert.equal(result.formatRepairs, 1, `${code}: 使用 1 次格式修复`);
    assert.equal(each.calls.length, 2, `${code}: 只续推一次`);
    assert.deepEqual(result.parseCodes, [code], `${code}: 记录真实解析码`);
  }
});

test('审查器：瞬断重试使用同一路由；认证失败与截断不重试', async () => {
  const transient = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK_ERROR', message: 'reset' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const retried = makeReviewer({ llm: transient });
  const verdict = await retried.reviewer.review(binding(), { cfg: retried.cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(transient.calls.length, 2);
  assert.equal(transient.calls[0].provider, transient.calls[1].provider);
  assert.equal(transient.calls[0].model, transient.calls[1].model);

  const auth = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401 } } }]] });
  const authReview = makeReviewer({ llm: auth });
  const authFailure = await authReview.reviewer.review(binding(), { cfg: authReview.cfg, signal: new AbortController().signal });
  assert.equal(authFailure.kind, 'failure');
  assert.equal(authFailure.failureCode, 'login-missing');
  assert.equal(authFailure.finishReason, 'error', '模型流报告 error 时记录该停止原因');
  assert.equal(auth.calls.length, 1, '认证失败不原样重送');

  const truncated = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'max-tokens' } }]] });
  const truncReview = makeReviewer({ llm: truncated });
  const truncFailure = await truncReview.reviewer.review(binding(), { cfg: truncReview.cfg, signal: new AbortController().signal });
  assert.equal(truncFailure.failureCode, 'truncated');
  assert.equal(truncFailure.finishReason, 'max-tokens', '模型流报告 max-tokens 时记录该停止原因');
  assert.equal(truncated.calls.length, 1);
});

test('审查器：空回复一次重试；缺终止段按流失败重试', async () => {
  const empty = fakeLlm({ streams: [[{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }], textStop('{"outcome":"allow"}')] });
  const emptyReview = makeReviewer({ llm: empty });
  const emptyVerdict = await emptyReview.reviewer.review(binding(), { cfg: emptyReview.cfg, signal: new AbortController().signal });
  assert.equal(emptyVerdict.kind, 'model-allow');
  assert.equal(empty.calls.length, 2);

  const missing = fakeLlm({ streams: [[{ type: 'text-delta', index: 0, text: '{}' }], textStop('{"outcome":"allow"}')] });
  const missingReview = makeReviewer({ llm: missing });
  const missingVerdict = await missingReview.reviewer.review(binding(), { cfg: missingReview.cfg, signal: new AbortController().signal });
  assert.equal(missingVerdict.kind, 'model-allow');
  assert.equal(missing.calls.length, 2);
});

test('审查器：未收完整按具体失败码结算，记录理由保持未能收全模型回复且仍只重试一次', async () => {
  const cases = [
    ['missing-finish', [{ type: 'text-delta', index: 0, text: '{}' }]],
    ['data-after-finish', [
      { type: 'text-delta', index: 0, text: '{"outcome":"allow"}' },
      { type: 'finish', reason: { kind: 'stop' } },
      { type: 'text-delta', index: 1, text: 'late' },
    ]],
    ['invalid-tool-arguments', [
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{bad' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]],
  ];
  for (const [code, chunks] of cases) {
    const llm = fakeLlm({ streams: [chunks, chunks] });
    const { reviewer, cfg, records } = makeReviewer({ llm, cfg: config({ language: { agent: 'zh' } }) });
    const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    assert.equal(verdict.kind, 'failure', code);
    assert.equal(verdict.failureCode, code, `${code}: 保留具体失败码供通知选句`);
    assert.equal(verdict.reason, '未能收全模型回复。', `${code}: 记录理由保持统一句`);
    assert.equal(llm.calls.length, 2, `${code}: 可恢复的未收完整仍只重试一次`);
    assert.equal(verdict.attempts.length, 2, code);
    assert.equal(records[0].reason, '未能收全模型回复。', code);
  }
  const other = fakeLlm({ streams: [
    [{ type: 'tool-call-delta', index: 0, argumentsDelta: '{}' }, { type: 'finish', reason: { kind: 'tool-calls' } }],
    [{ type: 'tool-call-delta', index: 0, argumentsDelta: '{}' }, { type: 'finish', reason: { kind: 'tool-calls' } }],
  ] });
  const otherReview = makeReviewer({ llm: other, cfg: config({ language: { agent: 'zh' } }) });
  const otherVerdict = await otherReview.reviewer.review(binding(), { cfg: otherReview.cfg, signal: new AbortController().signal });
  assert.equal(otherVerdict.failureCode, 'stream-failure', '工具调用缺少标识等其他未收完整仍按流失败结束');
  assert.equal(otherVerdict.reason, '未能收全模型回复。');
  assert.equal(other.calls.length, 2);

  const enLlm = fakeLlm({ streams: [
    [{ type: 'text-delta', index: 0, text: '{}' }],
    [{ type: 'text-delta', index: 0, text: '{}' }],
  ] });
  const en = makeReviewer({ llm: enLlm });
  const enVerdict = await en.reviewer.review(binding(), { cfg: en.cfg, signal: new AbortController().signal });
  assert.equal(enVerdict.failureCode, 'missing-finish');
  assert.equal(enVerdict.reason, 'The full model reply was not received.', '英文记录理由同样保持统一句');
});

test('审查器：空响应与网络流故障仍可重试并按流故障结算，格式解析失败不增加尝试', async () => {
  const emptyChunks = [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }];
  const empty = fakeLlm({ streams: [emptyChunks, emptyChunks] });
  const emptyReview = makeReviewer({ llm: empty, cfg: config({ language: { agent: 'zh' } }) });
  const emptyVerdict = await emptyReview.reviewer.review(binding(), { cfg: emptyReview.cfg, signal: new AbortController().signal });
  assert.equal(emptyVerdict.kind, 'failure');
  assert.equal(emptyVerdict.failureCode, 'empty-response');
  assert.equal(emptyVerdict.reason, '模型没有给出结论。');
  assert.equal(empty.calls.length, 2, '空响应可在剩余尝试内重建一次');

  const netChunks = [{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK_ERROR', message: 'reset' } } }];
  const net = fakeLlm({ streams: [netChunks, netChunks] });
  const netReview = makeReviewer({ llm: net, cfg: config({ language: { agent: 'zh' } }) });
  const netVerdict = await netReview.reviewer.review(binding(), { cfg: netReview.cfg, signal: new AbortController().signal });
  assert.equal(netVerdict.kind, 'failure');
  assert.equal(netVerdict.failureCode, 'stream-failure', '可恢复的网络流故障仍按模型调用失败结算');
  assert.match(netVerdict.reason, /^未能收全模型回复。/u);
  assert.equal(net.calls.length, 2, '网络瞬断仍只重试一次');

  const parse = fakeLlm({ streams: [textStop('not json'), textStop('{"outcome":"allow"}')] });
  const parseReview = makeReviewer({ llm: parse, cfg: config({ language: { agent: 'zh' }, reviewer: { timeoutMs: 60000 } }) });
  const parseVerdict = await parseReview.reviewer.review(binding(), { cfg: parseReview.cfg, signal: new AbortController().signal });
  assert.equal(parseVerdict.kind, 'model-allow', '格式解析失败在剩余时限足够时做 1 次格式修复');
  assert.equal(parseVerdict.formatRepairs, 1);
  assert.equal(parse.calls.length, 2, '格式修复只续推一次');
});

test('审查器：timeoutMs=0 立即超时且不发起模型尝试', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer } = makeReviewer({ llm, cfg: config({ reviewer: { timeoutMs: 0 } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: { timeoutMs: 0 } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.failureCode, 'timeout');
  assert.equal(verdict.finishReason, undefined, '插件超时不是模型流报告的停止原因（design §10.5）');
  assert.equal(llm.calls.length, 0);
});

test('审查器：外部取消不变成拒绝', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const controller = new AbortController();
  controller.abort();
  const verdict = await reviewer.review(binding(), { cfg, signal: controller.signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.failureCode, 'cancelled');
  assert.equal(verdict.finishReason, undefined, '插件取消不是模型流报告的停止原因（design §10.5）');
});

test('审查器：超时中止在途流并返回 timeout', async () => {
  const llm = fakeLlm({
    streams: [async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
    }],
  });
  const slowCfg = config({ reviewer: { timeoutMs: 40 } });
  const { reviewer } = makeReviewer({ llm, cfg: slowCfg });
  // 产品审查时限计时器是 unref；测试体持有有界 ref 计时器等待它，结算后立即释放。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg: slowCfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.finishReason, undefined, '超时中止不写模型流停止原因');
  assert.equal(llm.calls.length, 1);
});

test('审查器：工具轮回喂结果、能力标记 supported，工具失败按状态交模型', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't1', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/a.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { now: () => 1000 } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  const secondMessages = llm.calls[1].messages;
  assert.equal(secondMessages.at(-1).role, 'tool');
  assert.equal(secondMessages.at(-1).toolCallId, 't1');
  assert.equal(secondMessages.at(-1).isError, true);
  assert.match(secondMessages.at(-1).content[0].text, /Local file reading is unavailable/u);
  assert.equal(secondMessages.at(-2).role, 'assistant');
  assert.equal(verdict.tools.calls, 1, '工具调用计数进入记录');
  assert.deepEqual(verdict.investigation.tools, [{ name: 'read_file', status: 'error', code: 'FS_UNAVAILABLE' }], '调查工具名、状态与稳定错误码进入记录');
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.failures, 1);
  assert.equal(verdict.toolMs, 0, '固定时钟下无实际调查耗时为 0 是合法情形');
  assert.equal(records[0].toolSupport, 'supported');
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'supported');
});

test('审查器：调查工具耗时按实际调用累计，注入延迟时为非零', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't-delayed', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/slow.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const delayedFs = {
    resolve: async (raw) => ({ displayPath: raw }),
    stat: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw Object.assign(new Error('slow disk'), { code: 'EIO' });
    },
    dirents: direntsForFiles({ 'C:/workspace/slow.txt': '' }),
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...services(), fs: delayedFs, localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.ok(verdict.toolMs >= 20, `实际工具耗时应有下限，得到 ${verdict.toolMs}`);
  assert.ok(verdict.toolMs < 1000, `实际工具耗时应有合理上界，得到 ${verdict.toolMs}`);
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.tools[0].name, 'read_file');
});

// ── ISS-602：每轮模型调用的动态附段时间行（需求 §4.2、design §10.1「每轮调用」） ──

/** 从一次实际模型请求里取出动态附段末尾的计时行（系统提示最后一行）。 */
const timerLineOf = (call) => call.system.split('\n').at(-1);
/** 系统提示里出现的计时行数：中英两种句式都算，只保留最新一行。 */
const timerLineCount = (call) => call.system.split('\n')
  .filter((line) => /^(审查计时：已用 \d+ 秒，剩余约 \d+ 秒（总计 \d+ 秒）。|Review timer: \d+s elapsed, ~\d+s remaining \(total \d+s\)\.)$/u.test(line)).length;
/** 一次工具调用轮：返回 `read_file` 的 tool-calls 终止段。 */
const toolCallRound = (id, path) => [
  { type: 'tool-call-delta', index: 0, id, name: 'read_file', argumentsDelta: JSON.stringify({ path }) },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
const TIME_HINT_EN = /^Review timer: (\d+)s elapsed, ~(\d+)s remaining \(total (\d+)s\)\.$/u;
const TIME_HINT_ZH = /^审查计时：已用 (\d+) 秒，剩余约 (\d+) 秒（总计 (\d+) 秒）。$/u;
const hintSeconds = (line, pattern) => {
  const match = pattern.exec(line);
  return match === null ? undefined : { elapsed: Number(match[1]), remaining: Number(match[2]), total: Number(match[3]) };
};
const materialTextOf = (call) => call.messages[0].content.map((part) => part.text ?? '').join('');

test('ISS-602 审查器：首次调用的系统提示末行是当时的一行时间提示，材料正文不含提示', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  // t0=1000，总时限 10000：在 4000 时发出首次请求 → 剩余 7000。
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { now: () => 4000 } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 1);
  assert.equal(timerLineOf(llm.calls[0]), 'Review timer: 3s elapsed, ~7s remaining (total 10s).');
  assert.equal(timerLineCount(llm.calls[0]), 1, '一次请求只带一行时间提示');
  assert.ok(llm.calls[0].system.startsWith('# Reviewer Charter\n'));
  const text = materialTextOf(llm.calls[0]);
  assert.equal(text.startsWith('<action'), true, '材料消息以动作块开头，不混入时间提示');
  assert.equal(text.includes('Review timer:'), false, '时间行只在系统提示动态末段');
  assert.ok(text.includes('<action') && text.includes('Get-Date'), '材料正文原样保留');
  // 中文提示词与中文界面语言：时间行按提示词语言取需求中文句。
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  const zh = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }), deps: { now: () => 4000 } });
  await zh.reviewer.review(binding({ startedAt: 1000 }), { cfg: zh.cfg, signal: new AbortController().signal });
  assert.equal(timerLineOf(zhLlm.calls[0]), '审查计时：已用 3 秒，剩余约 7 秒（总计 10 秒）。');
  assert.equal(timerLineCount(zhLlm.calls[0]), 1);
  // 提示只进入模型输入：结论、原因与记录回调里都没有它，不会成为人工卡片上的倒计时文字。
  assert.equal(JSON.stringify(verdict).includes('Review timer:'), false, '结论对象不带提示');
  assert.equal(JSON.stringify(verdict).includes('审查计时：'), false);
  assert.equal(JSON.stringify(records).includes('Review timer:'), false, '记录回调不带提示');
  assert.equal(Object.hasOwn(verdict, 'timeHint'), false);
});

test('ISS-602 审查器：工具轮后的第二次调用按当轮真实剩余刷新系统提示末行，不堆叠、单调逼近截止；每轮发出的 messages 是独立快照', async () => {
  let clock = 1000;
  const llm = fakeLlm({
    streams: [
      toolCallRound('t1', 'C:/workspace/a.txt'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  // 工具执行本身耗时 4200：路径解析期间时钟推进（文件读取随后失败），这段耗时应反映到下一次调用的提示里。
  const slowFs = {
    resolve: async (raw) => { clock += 4200; return { displayPath: raw }; },
    stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    dirents: direntsForFiles({ 'C:/workspace/a.txt': '' }),
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock, services: { ...services(), fs: slowFs, localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.toolMs, 4200, '工具耗时按实际调用累计，被下一次调用看到');
  // 第一轮：1000 时发出，剩余 10000 → 已用 0 / 剩余 10。
  assert.equal(timerLineOf(llm.calls[0]), 'Review timer: 0s elapsed, ~10s remaining (total 10s).');
  // 第二轮：工具执行后时钟走到 5200，剩余 5800（四舍五入 6）→ 已用 4 / 剩余 6。
  assert.equal(timerLineOf(llm.calls[1]), 'Review timer: 4s elapsed, ~6s remaining (total 10s).');
  for (const call of llm.calls) assert.equal(timerLineCount(call), 1, '每一轮都只有一行时间提示，不堆叠旧提示');
  const first = hintSeconds(timerLineOf(llm.calls[0]), TIME_HINT_EN);
  const second = hintSeconds(timerLineOf(llm.calls[1]), TIME_HINT_EN);
  assert.ok(second.elapsed >= first.elapsed && second.remaining <= first.remaining, '逐轮单调逼近截止');
  assert.equal(first.elapsed + first.remaining, first.total);
  assert.equal(second.elapsed + second.remaining, second.total);
  // 第二轮仍带工具结果与材料正文；第一轮发出的快照没有被后续轮次改写。
  assert.equal(llm.calls[1].messages.at(-1).role, 'tool');
  assert.equal(llm.calls[1].messages.at(-1).toolCallId, 't1');
  assert.ok(materialTextOf(llm.calls[1]).includes('<action'));
  for (const call of llm.calls) assert.equal(materialTextOf(call).includes('Review timer:'), false);
  assert.notEqual(llm.calls[0].messages, llm.calls[1].messages, '每轮 messages 是独立快照');
  assert.equal(timerLineOf(llm.calls[0]), 'Review timer: 0s elapsed, ~10s remaining (total 10s).', '第一轮的系统提示未被第二轮改写');
  assert.equal(llm.calls[0].messages.length, 1, '第一轮发出的快照只有材料消息，不混入后来追加的工具轮消息');
});

test('ISS-602 审查器：重试轮（空回复→重建输入）的时间提示取重试当时的读数，提示仍只有一行且不堆叠', async () => {
  let clock = 1000;
  const llm = fakeLlm({
    streams: [
      textStop(''),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    // 两次模型调用各耗时 3000：第二次请求在 4000 发出，重试轮的提示反映首次调用已用的时间。
    onStream: () => { clock += 3000; },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.attempts.length, 2, '重试是第二次决定尝试');
  assert.equal(timerLineOf(llm.calls[0]), 'Review timer: 0s elapsed, ~10s remaining (total 10s).');
  assert.equal(timerLineOf(llm.calls[1]), 'Review timer: 3s elapsed, ~7s remaining (total 10s).', '重试轮反映已用时间');
  for (const call of llm.calls) assert.equal(timerLineCount(call), 1, '重试输入也只有一行时间提示，不堆叠首轮提示');
  assert.equal(llm.calls[1].messages.length, 1, '重试从材料重建输入，不接续残缺回复');
  assert.ok(materialTextOf(llm.calls[1]).includes('<action'), '重试输入仍带材料正文');
  assert.equal(materialTextOf(llm.calls[1]).includes('Review timer:'), false, '时间行只在系统提示动态末段');
});

test('ISS-602 审查器：两种排队计时方式共用原截止——入队时固定的截止与取得运行位后折算的截止给出同一提示', async () => {
  // 运行时按 concurrency.queueCountsTowardReview 两态折算后只交给审查端口一个 deadlineAt（runtime.js §7.5）：
  //   真：入队时固定 t0+timeoutMs；假：取得运行位后 now + 剩余预算。两者在端口语义相同，提示都按它算。
  const run = async (ctx) => {
    const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => 6000 } });
    await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal, ...ctx });
    return timerLineOf(llm.calls[0]);
  };
  // 排队计入：t0=1000，timeout=10000 → 固定截止 11000；在 6000 发出 → 剩余 5000。
  const counts = await run({ deadlineAt: 11000 });
  // 排队不计入：排队 2000（1000→3000）后取得运行位，剩余预算 = 10000 − (3000−1000−2000) = 10000，截止 = 3000+10000 = 13000；
  // 之后装配等用掉 7000，在 6000 发出时剩余 13000−6000 = 7000。两种模式的提示各自按同一原截止计算，不读排队开关。
  const excluded = await run({ deadlineAt: 13000 });
  assert.equal(counts, 'Review timer: 5s elapsed, ~5s remaining (total 10s).');
  assert.equal(excluded, 'Review timer: 3s elapsed, ~7s remaining (total 10s).');
  // 同一原截止（无论它由哪种排队模式产生）→ 同一提示：截止一致则读数一致。
  const again = await run({ deadlineAt: 11000 });
  assert.equal(again, counts, '共用同一原截止的两次调用给出同一行提示');
  assert.equal(hintSeconds(counts, TIME_HINT_EN).total, 10, '总时限取 reviewer.timeoutMs');
  // 中文提示词的时间行使用新格式，不残留旧「本次自动审查」句。
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  const zh = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }), deps: { now: () => 6000 } });
  await zh.reviewer.review(binding({ startedAt: 1000 }), { cfg: zh.cfg, signal: new AbortController().signal, deadlineAt: 11000 });
  assert.equal(timerLineOf(zhLlm.calls[0]), '审查计时：已用 5 秒，剩余约 5 秒（总计 10 秒）。');
  assert.equal(TIME_HINT_ZH.test(timerLineOf(zhLlm.calls[0])), true);
});

test('审查器：路由明确拒绝工具后标记 unsupported，后续请求不再调用该路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_TOOLS', message: 'tools are not supported' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const first = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(first.failureCode, 'tools-unsupported', JSON.stringify(first));
  assert.equal(llm.calls.length, 1);
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'unsupported');
  const second = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(second.failureCode, 'tools-unsupported');
  assert.equal(llm.calls.length, 1, '后续绑定阶段跳过该路由，不重复同一失败');
});

test('ISS-615 工具能力 transient：过期前不重复探测，10 分钟后重新带工具发起并用回原模型/路由', async () => {
  let clock = 1000;
  const toolSupport = createToolSupportTable({ now: () => clock });
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_TOOLS', message: 'tools temporarily unavailable', status: 503 } } }],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock, toolSupport } });
  const first = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(first.failureCode, 'tools-unsupported', JSON.stringify(first));
  assert.equal(llm.calls.length, 1);
  assert.equal(toolSupport.get('p', 'reviewer'), 'unsupported');
  assert.deepEqual(toolSupport.entries(), [{ provider: 'p', model: 'reviewer', value: 'unsupported', kind: 'transient', at: 1000 }]);
  const second = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(second.failureCode, 'tools-unsupported');
  assert.equal(llm.calls.length, 1, '过期前不重复探测');
  clock += TOOL_SUPPORT_RETRY_MS;
  const third = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(third.kind, 'model-allow', JSON.stringify(third));
  assert.equal(llm.calls.length, 2, '过期后只重探一次');
  assert.equal(llm.calls[1].provider, 'p');
  assert.equal(llm.calls[1].model, 'reviewer');
  assert.ok(Array.isArray(llm.calls[1].tools) && llm.calls[1].tools.length > 0, '重新带调查工具发起');
  assert.equal(toolSupport.get('p', 'reviewer'), 'supported');
});

test('ISS-615 目录刷新（invalidateTransient）让 transient 立即失效重探；definitive 不自动恢复', async () => {
  let clock = 1000;
  const toolSupport = createToolSupportTable({ now: () => clock });
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'tools are not supported', status: 400 } } }],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock, toolSupport } });
  const first = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(first.failureCode, 'tools-unsupported', JSON.stringify(first));
  assert.equal(toolSupport.entries()[0].kind, 'definitive');
  clock += TOOL_SUPPORT_RETRY_MS * 10;
  toolSupport.invalidateTransient();
  const second = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(second.failureCode, 'tools-unsupported');
  assert.equal(llm.calls.length, 1, 'definitive 在过期与目录刷新后都不自动恢复');

  // transient 经目录刷新立即失效：下一次审查重新带工具并成功。
  toolSupport.set('p', 'reviewer', 'unsupported', 'transient');
  toolSupport.invalidateTransient();
  const third = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(third.kind, 'model-allow', JSON.stringify(third));
  assert.equal(llm.calls.length, 2);
  assert.ok(Array.isArray(llm.calls[1].tools) && llm.calls[1].tools.length > 0);
});

test('审查器：旧 temperature/maxTokens 字段已退役，不发送插件专用参数；显式受支持强度按原值发送', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const cfg = config({ reviewer: { temperature: 0, maxTokens: 4567 } });
  const { reviewer, records } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    route: { provider: 'p', model: 'reviewer', effort: 'high', effortRequested: 'high' },
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal('temperature' in llm.calls[0], false, '旧 temperature 不发送');
  assert.equal(llm.calls[0].maxTokens, 2048, '旧 maxTokens 不发送；实际值来自宿主 prepared.config');
  assert.equal(llm.calls[0].reasoningEffort, 'high', '显式选择的受支持强度按原值发送');
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(llm.calls[0].model, 'reviewer');
  const request = records[0].attempts[0].request;
  assert.equal(request.reasoningEffort, 'high');
  assert.equal(request.reasoningEffortSource, 'explicit');
  assert.equal(request.maxTokensSource, 'adapter-default');
  assert.equal(request.temperatureSource, 'unset');
});

test('审查器：限流等待在剩余时限内重试且不换路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 5 } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const started = Date.now();
  // 限流重试等待由产品的 unref 计时器兑现；测试持有有界 ref 计时器等待它。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls.length, 2);
  assert.equal(llm.calls[0].provider, llm.calls[1].provider);
  assert.ok(Date.now() - started >= 4);
});

test('审查器：小窗口连系统提示与工具定义都放不下时明确失败，不发送请求；预留钳制照实记录', async () => {
  const small = { ...info(), context: { contextWindow: 6000 }, defaultMaxTokens: 8000 };
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')], modelInfo: small });
  // 旧 maxTokens 已退役：预算按宿主实际默认上限与窗口约四分之一取小，不因旧配置 9000 额外挤占输入。
  const cfg = config({ reviewer: { maxTokens: 9000 } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.failureCode, 'context-assembly-failed');
  assert.equal(llm.calls.length, 0, '窗口连提示与工具定义都装不下时不发送请求');
  assert.equal(verdict.materials.reserveClamped, true, '输出预留钳制仍如实记录');
  assert.match(verdict.reason, /系统提示与工具定义约占 \d+ tokens/u, '原因写清提示与工具定义所致');
});

test('审查器：策略缺失只记录状态，宪章仍完整且继续审查', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { policyStore: { load: () => ({ status: 'missing' }) } },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.ok(llm.calls[0].system.includes('# Reviewer Charter'));
  assert.ok(llm.calls[0].system.includes('# Bundled Review Policy (Six Core Rules)'), '六类策略随宪章始终在场');
  assert.equal(llm.calls[0].system.includes('Only the base risk grading applies'), false, '不再按策略文件降级提示');
  assert.equal(verdict.policy.status, 'missing');
});

test('审查器：模型路由并发上限生效（concurrency.models）', async () => {
  const concurrent = { now: 0 };
  const streams = Array.from({ length: 2 }, () => async function* () {
    concurrent.now += 1;
    concurrent.max = Math.max(concurrent.max ?? 0, concurrent.now);
    await new Promise((resolve) => setTimeout(resolve, 15));
    concurrent.now -= 1;
    yield* textStop('{"outcome":"allow"}');
  });
  const llm = fakeLlm({ streams });
  const cfg = config({ concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
  const { reviewer } = makeReviewer({ llm, cfg, deps: { modelLimiter: createModelLimiter() } });
  const [a, b] = await Promise.all([
    reviewer.review(binding({ callId: 'c1' }), { cfg, signal: new AbortController().signal }),
    reviewer.review(binding({ callId: 'c2' }), { cfg, signal: new AbortController().signal }),
  ]);
  assert.equal(a.kind, 'model-allow');
  assert.equal(b.kind, 'model-allow');
  assert.equal(concurrent.max, 1, '同一路由同时最多一个模型调用');
});

test('审查器：无效审查配置在调用前失败，旧退役字段不再被拒绝', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}')] });
  const { reviewer } = makeReviewer({ llm });
  const invalid = await reviewer.review(binding(), { cfg: config({ reviewer: { timeoutMs: 2.5 } }), signal: new AbortController().signal });
  assert.equal(invalid.kind, 'failure');
  assert.equal(invalid.failureCode, 'reviewer-config-invalid');
  assert.equal(llm.calls.length, 0);
  for (const legacy of [{ maxTokens: -1 }, { temperature: 3 }, { interpreterHints: false }]) {
    const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: legacy }), signal: new AbortController().signal });
    assert.equal(verdict.kind, 'model-allow', `${JSON.stringify(legacy)} 作为已退役旧字段不影响调用`);
  }
  assert.equal(llm.calls.length, 3);
  for (const options of llm.calls) {
    assert.equal('temperature' in options, false);
    assert.equal(options.maxTokens, 2048);
  }
});

// ── ISS-594：审查收尾归还宿主观察 lease ─────────────────────────────────────

/**
 * 宿主替身：按 dsh-session-query 的 lease 语义计数——每次 `observeSession` 取得一份固定引用
 * （pinned），`Symbol.dispose` 归还一次；固定计数为 0 的会话才可被冷缓存淘汰。
 * 当前会话 s1 带父会话 root1，装配会沿祖先链观察两个会话（冷祖先正是被固定的一方）。
 * @param {{ page?: Function }} [options] - 提供 `page` 时走分页路径（可注入抛错模拟分页故障）。
 */
function leaseHost(options = {}) {
  const pins = new Map();
  const host = {
    acquired: 0,
    disposed: 0,
    /** 仍有固定引用的会话 id。 */
    pinned: () => [...pins].filter(([, count]) => count > 0).map(([id]) => id),
    services: {
      sessionQuery: {
        observeSession: async (id) => {
          host.acquired += 1;
          pins.set(id, (pins.get(id) ?? 0) + 1);
          let released = false;
          const header = id === 's1' ? { id, origin: 'subagent', parentSession: 'root1' } : { id };
          return {
            header,
            events: [],
            cursor: -1,
            // 观察投影：宿主在 projectionMode:'all' 时总带该字段；空值表示没有待处理输入。
            projections: { values: { inbox: { nextTurn: [], nextStep: [] } } },
            [Symbol.dispose]: () => {
              if (released) return;
              released = true;
              host.disposed += 1;
              pins.set(id, pins.get(id) - 1);
            },
          };
        },
      },
      ...(options.page === undefined ? {} : { sessionController: { page: options.page } }),
    },
  };
  return host;
}

test('ISS-594：无 page 与分页故障回退时，成功路径收尾归还当前会话与冷祖先的全部观察', async () => {
  for (const [label, page] of [['无 page', undefined], ['分页故障回退', async () => { throw new Error('page backend down'); }]]) {
    const host = leaseHost({ page });
    const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host.services } });
    const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    assert.equal(verdict.kind, 'model-allow', label);
    assert.ok(host.acquired >= 2, `${label}：装配应实际取得当前会话与祖先的观察（取得 ${host.acquired}）`);
    assert.deepEqual(host.pinned(), [], `${label}：审查结束后不得遗留固定引用`);
    assert.equal(host.disposed, host.acquired, `${label}：每份观察恰好归还一次`);
  }
});

test('ISS-594：解析失败、超时与外部取消路径同样归还观察，不留固定引用', async () => {
  // 解析失败：审查端口以 failure 结束。
  const parseHost = leaseHost();
  const parseLlm = fakeLlm({ streams: [textStop('not json')] });
  const parse = makeReviewer({ llm: parseLlm, deps: { services: parseHost.services } });
  const parseVerdict = await parse.reviewer.review(binding(), { cfg: parse.cfg, signal: new AbortController().signal });
  assert.equal(parseVerdict.failureCode, 'parse-invalid');
  assert.deepEqual(parseHost.pinned(), [], '解析失败路径归还观察');

  // 超时：流挂起直到审查器自行中止。
  const timeoutHost = leaseHost();
  const hanging = async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
  };
  const timeoutLlm = fakeLlm({ streams: [hanging] });
  const slow = makeReviewer({ llm: timeoutLlm, cfg: config({ reviewer: { timeoutMs: 40 } }), deps: { services: timeoutHost.services } });
  const timeoutVerdict = await withBoundedWait(
    () => slow.reviewer.review(binding(), { cfg: slow.cfg, signal: new AbortController().signal }),
  );
  assert.equal(timeoutVerdict.kind, 'timeout');
  assert.deepEqual(timeoutHost.pinned(), [], '超时路径归还观察');

  // 外部取消：流开始后由调用方中止信号。
  const cancelHost = leaseHost();
  const controller = new AbortController();
  const cancelLlm = fakeLlm({ streams: [hanging], onStream: () => setTimeout(() => controller.abort(), 5) });
  const cancel = makeReviewer({ llm: cancelLlm, deps: { services: cancelHost.services } });
  const cancelVerdict = await cancel.reviewer.review(binding(), { cfg: cancel.cfg, signal: controller.signal });
  assert.equal(cancelVerdict.failureCode, 'cancelled');
  assert.deepEqual(cancelHost.pinned(), [], '取消路径归还观察');
  for (const host of [parseHost, timeoutHost, cancelHost]) {
    assert.ok(host.acquired >= 2, '每条路径都应实际取得过观察，否则归还断言没有意义');
    assert.equal(host.disposed, host.acquired, '每份观察恰好归还一次');
  }
});

test('ISS-594：读取器缺少 release（旧测试替身）时收尾不抛错，结论不受影响', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { readerFactory: (deps) => ({ ...createSessionReader(deps), release: undefined }) },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
});

// ── ISS-549：调查摘要贯通实际截断、跳过类别与未查范围 ─────────────────────

test('ISS-549：调查摘要取 payload 的实际状态——完整结果只记名称与状态，不完整结果带截断／跳过／范围', () => {
  // 完整 ok：不附带任何推断性说明。
  assert.deepEqual(investigationEntryOf('file_info', { isError: false, payload: { status: 'ok', path: 'C:/w', type: 'file', size: 23 } }), { name: 'file_info', status: 'ok' });
  // 完整空结果（历史扫描完整）：只记名称与 empty。
  assert.deepEqual(investigationEntryOf('history_search', { isError: false, payload: { status: 'empty', scope: 'current', scanned: 40, incomplete: false } }), { name: 'history_search', status: 'empty' });
  // 空结果但扫描未完成：必须带 incomplete 与已扫描范围，不能让回看者把空结果当成全查。
  assert.deepEqual(
    investigationEntryOf('history_search', { isError: false, payload: { status: 'empty', scope: 'current', scanned: 512, incomplete: true } }),
    { name: 'history_search', status: 'empty', incomplete: true, range: { scope: 'current', scanned: 512 } },
  );
  // 截断的文件窗口：带 nextOffset／bytes／size，回看者知道续读位置。
  assert.deepEqual(
    investigationEntryOf('read_file', { isError: false, payload: { status: 'ok', offset: 0, bytes: 16, size: 2000000, truncated: true, nextOffset: 16 } }),
    { name: 'read_file', status: 'ok', truncated: true, range: { offset: 0, bytes: 16, size: 2000000, nextOffset: 16 } },
  );
  // 列目录截断：total 与已返回项数对照即知未列出范围。
  assert.deepEqual(
    investigationEntryOf('list_dir', { isError: false, payload: { status: 'ok', total: 7, entries: [{}, {}], truncated: true, hasMore: true } }),
    { name: 'list_dir', status: 'ok', truncated: true, hasMore: true, range: { total: 7, returned: 2 } },
  );
  // 历史分页：seqRange 与 cutSeq 说明页落在切点内，hasMore 说明更早内容未读。
  assert.deepEqual(
    investigationEntryOf('history_page', { isError: false, payload: { status: 'ok', scope: 'parent', seqRange: [3, 9], cutSeq: 9, hasMore: true, truncated: false } }),
    { name: 'history_page', status: 'ok', hasMore: true, range: { scope: 'parent', seqRange: [3, 9], cutSeq: 9 } },
  );
  // 零值跳过不计入：没有跳过的搜索结果不产生 skipped。
  assert.equal('skipped' in investigationEntryOf('search_files', { isError: false, payload: { status: 'ok', truncated: true, filesSkippedLarge: 0, depthCuts: 0, files: 3 } }), false);
  // 出错／取消／超时：状态与稳定错误码，不伪造截断。
  assert.deepEqual(investigationEntryOf('read_file', { isError: true, payload: { status: 'error', code: 'FS_NOT_FOUND', path: 'C:/w' } }), { name: 'read_file', status: 'error', code: 'FS_NOT_FOUND' });
  assert.deepEqual(investigationEntryOf('search_files', { isError: true, payload: { status: 'cancelled', code: 'CANCELLED', hits: [] } }), { name: 'search_files', status: 'cancelled', code: 'CANCELLED' });
  // 执行包装层没有 payload（旧替身）：按 isError 给状态，不崩溃。
  assert.deepEqual(investigationEntryOf('read_file', { isError: true }), { name: 'read_file', status: 'error' });
});

test('ISS-549：工具轮的截断、跳过类别与范围随审查结果进入调查摘要；完整结果保持只记名称与状态', async () => {
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const llm = fakeLlm({
    streams: [
      toolCall('t1', 'search_files', { path: 'C:/workspace', query: 'needle', maxResults: 1, maxDepth: 1 }),
      toolCall('t2', 'read_file', { path: 'C:/workspace/big.txt', maxBytes: 16 }),
      toolCall('t3', 'list_dir', { path: 'C:/workspace', limit: 2 }),
      toolCall('t4', 'file_info', { path: 'C:/workspace/ok/hit.txt' }),
      toolCall('t5', 'read_file', { path: 'C:/workspace/missing.txt' }),
      toolCall('t6', 'history_page', { scope: 'current', maxMessages: 5 }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  // 7 条用户消息，每页 5 条：首页返回 seq 3–7，还有更早的 1–2 未读。
  const events = Array.from({ length: 7 }, (_, index) => ({ seq: index + 1, type: 'user/message', time: index + 1, surfaceOp: 'append', data: { message: { id: `m${index + 1}`, role: 'user', content: [{ type: 'text', text: `request ${index + 1}` }], source: { kind: 'user', rpcId: 'r1' } } } }));
  const historyServices = {
    sessionQuery: { observeSession: async (id) => ({ header: { id }, events, cursor: 7 }) },
    sessionController: { page: async ({ beforeSeq }) => ({ records: events.filter((event) => beforeSeq === undefined || event.seq < beforeSeq).map((event) => ({ type: 'event', event })), hasMore: true }) },
  };
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { services: { ...historyServices, fs: fakeTreeFs(), localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const tools = verdict.investigation.tools;
  assert.equal(tools.length, 6);
  assert.deepEqual(tools[0], {
    name: 'search_files', status: 'ok', truncated: true,
    skipped: { filesSkippedLarge: 1, filesBinary: 1, filesUnreadable: 1, symlinksSkipped: 1, depthCuts: 1, dirErrors: 1 },
    // `files` 是工具实际尝试读取的文件数（二进制与不可读各占一次尝试），`bytes` 是读到的字节数。
    range: { bytes: 23, files: 3, total: 1 },
  }, '搜索命中上限截断，且六类跳过各自计数（跳过的链接统一记 symlinksSkipped）');
  assert.deepEqual(tools[1], { name: 'read_file', status: 'ok', truncated: true, range: { offset: 0, bytes: 16, size: 2000000, nextOffset: 16 } }, '文件窗口截断带续读偏移');
  // 目录列举的续列位置与新偏移是 ISS-610 的有意接口扩展：offset／nextOffset 沿用既有范围字段，旧 total／returned 语义不变。
  assert.deepEqual(tools[2], { name: 'list_dir', status: 'ok', truncated: true, hasMore: true, range: { offset: 0, total: 7, returned: 2, nextOffset: 2 } }, '目录列表截断带总数、已返回数与续列位置');
  assert.deepEqual(tools[3], { name: 'file_info', status: 'ok' }, '完整结果只记名称与状态');
  assert.deepEqual(tools[4], { name: 'read_file', status: 'error', code: 'FS_NOT_FOUND' }, '出错带稳定错误码');
  assert.deepEqual(tools[5], { name: 'history_page', status: 'ok', hasMore: true, range: { scope: 'current', seqRange: [3, 7], cutSeq: 7 } }, '历史分页带序号范围、切点与还有更早内容');
  // 同一摘要经记录回调出口（W7）原样可见：两处口径一致。
  assert.deepEqual(records[0].investigation.tools, tools);
});

test('ISS-549：无命中但扫描被上限截断时，审查器记录保留 empty、truncated 与实际扫描范围（真实临时目录 501 文件）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-w5-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let index = 0; index < 501; index += 1) {
    writeFileSync(join(dir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8');
  }
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const llm = fakeLlm({
    streams: [
      toolCall('t1', 'search_files', { path: dir, query: 'needle' }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, 'inspect the workspace')] } } });
  const records = [];
  const { reviewer, cfg } = makeReviewer({ llm, records, deps: { services: { ...host, fs: realFs(), localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const tool = verdict.investigation.tools[0];
  assert.equal(tool.name, 'search_files');
  assert.equal(tool.status, 'empty');
  assert.equal(tool.truncated, true, 'empty 不掩盖扫描被上限截断');
  assert.deepEqual(tool.range, { bytes: 500, files: 500 }, '扫描范围随摘要进入记录');
  // 记录回调收到的摘要与端口返回一致：写入存储的同一摘要不丢截断。
  assert.deepEqual(records[0].investigation.tools, verdict.investigation.tools);
});

/**
 * 受控目录树替身（宿主 `ctx.fs` 子集）：根下依次为过大文件、二进制、不可读文件、符号链接目录、
 * 超深目录、列不出目录与含命中的子目录；`search_files` 以命中上限 1 停止前恰好遍历六类跳过。
 * 与宿主一致：`resolve` 返回不透明句柄，`stat`／`listDir`／`readText` 只接受句柄。
 * 链接识别按目录项（design §4.3）：`dirents(dir)` 给出 Dirent 形态的子项，`link` 报 `isSymbolicLink()`；
 * 宿主 fs 自带该接口时调查工具优先用它，不读 Node 文件系统。`denied` 目录列不出。
 */
function fakeTreeFs() {
  const files = {
    'C:/workspace/big.txt': { size: 2000000, content: 'x'.repeat(2000) },
    'C:/workspace/bin.dat': { size: 10, readError: 'FS_NOT_TEXT' },
    'C:/workspace/locked.txt': { size: 10, readError: 'EACCES' },
    'C:/workspace/ok/hit.txt': { size: 23, content: 'needle here\nsecond line' },
  };
  // 路径边界会把 Windows 路径归一为反斜杠形态；夹具按斜杠键保存，显示路径统一回斜杠。
  const normalize = (dir) => String(dir).replace(/\\/gu, '/').replace(/\/+$/u, '');
  const links = new Set(['C:/workspace/link']);
  const handle = (path) => ({ handle: path, displayPath: path });
  const pathOf = (target) => normalize(typeof target === 'string' ? target : target?.handle);
  const entry = (name, type, extra = {}) => ({ name, type, target: handle(`C:/workspace/${name}`), ...extra });
  const dirs = {
    'C:/workspace': [
      entry('big.txt', 'file', { size: 2000000 }), entry('bin.dat', 'file', { size: 10 }), entry('locked.txt', 'file', { size: 10 }),
      entry('link', 'directory'), entry('deep', 'directory'), entry('denied', 'directory'), entry('ok', 'directory'),
    ],
    'C:/workspace/deep': [entry('deep/deeper', 'directory')],
    // `denied` 在目录树里是目录（普通子项的 lstat 要能认出它），但列不出。
    'C:/workspace/denied': [],
    'C:/workspace/ok': [entry('ok/hit.txt', 'file', { size: 23 })],
  };
  const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
  const dirents = async (dir) => {
    const key = normalize(dir);
    if (key === 'C:') return [{ name: 'workspace', isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }];
    if (key === 'C:/workspace/denied') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const entries = dirs[key];
    if (entries === undefined) throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
    return entries.map((item) => {
      const name = item.name.split('/').pop();
      const isLink = links.has(`${key}/${name}`);
      const isDir = item.type === 'directory';
      return { name, isSymbolicLink: () => isLink, isDirectory: () => isDir && !isLink, isFile: () => !isDir && !isLink };
    });
  };
  return {
    resolve: async (raw) => handle(raw),
    stat: async (target) => {
      const path = pathOf(target);
      return dirs[path] !== undefined ? { type: 'directory' } : files[path] === undefined ? undefined : { type: 'file', size: files[path].size };
    },
    dirents,
    // 普通子项的大小在 Node 侧取；替身按同一映射提供，不读真实磁盘。链接项不 readlink、不判定目标类型。
    nodeLstat: async (absolute) => {
      const key = normalize(absolute);
      const type = dirs[key] !== undefined ? 'directory' : files[key] === undefined ? undefined : 'file';
      if (type === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isSymbolicLink: () => false, isDirectory: () => type === 'directory', isFile: () => type === 'file', size: files[key]?.size };
    },
    listDir: async (target) => (pathOf(target) === 'C:/workspace/denied' ? fail('EACCES') : dirs[pathOf(target)] ?? fail('ENOTDIR')),
    readText: async (target) => {
      const file = files[pathOf(target)];
      if (file === undefined) return fail('ENOENT');
      return file.readError !== undefined ? fail(file.readError) : file.content;
    },
    readByteRange: async (target, { offset, length }) => new Uint8Array(Buffer.from(files[pathOf(target)].content, 'utf8').subarray(offset, offset + length)),
  };
}
// ── ISS-591：请求进入时绑定的路由快照 ─────────────────────────────────────

test('ISS-591 审查器：ctx.route 已绑定时不重读会话选择，调用、限流与结论里的路由都是绑定路由', async () => {
  let sessionReads = 0;
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"deny"}')], providers: [{ id: 'p' }, { id: 'q' }] });
  const cfg = config({ reviewer: { model: 'p/global' }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
  const limiter = createModelLimiter();
  const { reviewer, records } = makeReviewer({ llm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'q', model: 'chosen' }; }, modelLimiter: limiter } });
  const bound = { provider: 'p', model: 'reviewer', effort: 'low', effortRequested: 'high', layer: 'parent-map', match: { provider: 'p', model: 'exec' } };
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: bound });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(sessionReads, 0, '绑定后不再读会话选择');
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(llm.calls[0].model, 'reviewer', '调用的是绑定路由，不是排队期间改成的内容');
  assert.equal(llm.calls[0].reasoningEffort, 'low', '按进入快照中已选定的强度发送，不因排队期间目录变化重挑');
  assert.equal(verdict.provider, 'p');
  assert.equal(verdict.model, 'reviewer');
  assert.equal(verdict.effort, 'low');
  assert.equal(verdict.route.layer, 'parent-map');
  assert.equal(verdict.route.effortRequested, 'high', '进入时的显式强度要求仍随快照保留');
  assert.deepEqual(verdict.route.match, { provider: 'p', model: 'exec' });
  assert.equal(records[0].provider, 'p');
  assert.equal(records[0].model, 'reviewer');
  // 内部重试使用同一条绑定路由：绑定 p/reviewer、流先瞬断再成功，两次调用都是 p/reviewer。
  const retryLlm = fakeLlm({ streams: [async function* () { yield { type: 'block-start', index: 0, blockType: 'text' }; throw new Error('socket reset'); }, textStop('{"outcome":"allow"}')], providers: [{ id: 'p' }, { id: 'q' }] });
  const retry = makeReviewer({ llm: retryLlm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'q', model: 'chosen' }; } } });
  const calls = [];
  const ends = [];
  const retried = await retry.reviewer.review(binding({ callId: 'c-retry' }), {
    cfg, signal: new AbortController().signal, route: { provider: 'p', model: 'reviewer', layer: 'global' },
    onModelCall: (call) => calls.push(call), onModelCallEnd: (call) => ends.push(call),
  });
  assert.deepEqual(calls.map(({ callSeq }) => callSeq), [1, 2]);
  assert.deepEqual(ends.map(({ callKey }) => callKey), calls.map(({ callKey }) => callKey));
  assert.deepEqual(ends.map(({ status }) => status), ['rejected', 'completed']);
  assert.equal(retried.kind, 'model-allow', JSON.stringify(retried));
  assert.deepEqual(retryLlm.calls.map((call) => `${call.provider}/${call.model}`), ['p/reviewer', 'p/reviewer']);
  assert.equal(retried.attempts.length, 2);
  // 没有绑定快照（独立 W5 模式）才按会话选择解析。
  const standalone = await reviewer.review(binding({ callId: 'c-standalone' }), { cfg, signal: new AbortController().signal });
  assert.equal(standalone.kind, 'model-deny');
  assert.equal(standalone.route.layer, 'session');
  assert.equal(sessionReads, 1);
});

test('ISS-591 审查器：绑定路由在审查时不可用按该路由失败，不改用其他模型；进入时解析失败也不重新选择', async () => {
  const llm = fakeLlm({
    streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}')],
    modelInfo: (provider, model) => {
      if (provider === 'q' && model === 'gone') throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' });
      return info(provider, model);
    },
    providers: [{ id: 'p' }, { id: 'q' }],
  });
  let sessionReads = 0;
  const cfg = config({ reviewer: { model: 'p/reviewer' } });
  const { reviewer } = makeReviewer({ llm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'p', model: 'reviewer' }; } } });
  const gone = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: { provider: 'q', model: 'gone', layer: 'session' } });
  assert.equal(gone.kind, 'failure');
  assert.equal(gone.failureCode, 'model-unresolved');
  assert.equal(llm.calls.length, 0, '没有改用全局默认发起调用');
  assert.equal(sessionReads, 0);
  const unbound = await reviewer.review(binding({ callId: 'c-unbound' }), { cfg, signal: new AbortController().signal, route: { fallbackReason: 'reviewer-config-invalid' } });
  assert.equal(unbound.kind, 'failure');
  assert.equal(unbound.failureCode, 'reviewer-config-invalid');
  assert.equal(llm.calls.length, 0);
  assert.equal(sessionReads, 0);
});

// ── ISS-599：中止在途流的退出确认 ──────────────────────────────────────────

const blockStart = { type: 'block-start', index: 0, blockType: 'text' };
const allowDelta = { type: 'text-delta', index: 0, text: '{"outcome":"allow"}' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 不理会中止信号的流：吐出一段开头后卡在永不落定的等待上。 */
async function* stuckStream() {
  yield blockStart;
  await new Promise(() => {});
  yield allowDelta;
}

/** 不理会中止信号、迟到的完整允许结论：`ms` 后才交付数据与终止段；`state.closed` 在生成器真正退出时置位。 */
function lateStream(ms, state = {}) {
  return async function* () {
    try {
      yield blockStart;
      await sleep(ms);
      yield allowDelta;
      yield { type: 'finish', reason: { kind: 'stop' } };
    } finally {
      state.closed = true;
    }
  };
}

test('ISS-599 审查器：中止后迟到的允许结论不采用、不再启动新调用，等到流真正退出才返回', async () => {
  await withoutUncaught(async () => {
    const state = {};
    const llm = fakeLlm({ streams: [lateStream(60, state)] });
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { streamExitWaitMs: 400 } });
    const startedAt = Date.now();
    const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    const doneAt = Date.now() - startedAt;
    assert.equal(verdict.kind, 'timeout', '迟到的允许结论不采用');
    assert.equal(verdict.timedOut, true);
    assert.equal(verdict.finishReason, undefined, '超时中止不写模型流停止原因');
    assert.equal(verdict.streamExit, undefined, '窗口内退出不登记');
    assert.equal(state.closed, true, '迭代器确实退出');
    assert.equal(verdict.streamExitNote, undefined, '退出已确认就不添加残留说明');
    assert.doesNotMatch(verdict.reason, /exit|退出/u);
    assert.equal(llm.calls.length, 1, '本请求不再启动新的模型调用');
    assert.equal(records[0].streamExit, undefined);
    assert.ok(doneAt >= 55, `到点后等到流退出才返回（实际 ${doneAt}ms），不是中止即返回`);
  });
});

test('ISS-599 审查器：流在等待上限内未退出时如实记「退出未确认」，说明进入原因与记录，之后才归还执行位', async () => {
  await withoutUncaught(async () => {
    const startedAt = Date.now();
    const callsAt = [];
    const llm = fakeLlm({ streams: [stuckStream, textStop('{"outcome":"allow"}')] });
    const cfg = config({ reviewer: { timeoutMs: 20 }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
    const limiter = createModelLimiter();
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { modelLimiter: limiter, streamExitWaitMs: 80 } });
    // 同一路由的第二个审查：自身时限足够长，只能是在等第一个归还执行位。
    const secondCfg = config({ reviewer: { timeoutMs: 1000 }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
    const secondLlm = { ...llm, prepareCall: undefined, stream: (options) => { callsAt.push(Date.now() - startedAt); return llm.stream(options); } };
    attachHostPrepareCall(secondLlm);
    const second = makeReviewer({ llm: secondLlm, cfg: secondCfg, deps: { modelLimiter: limiter } });
    const first = reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    await sleep(30);
    const secondRun = second.reviewer.review(binding({ callId: 'c2' }), { cfg: secondCfg, signal: new AbortController().signal });
    const verdict = await withBoundedWait(() => first);
    const firstDoneAt = Date.now() - startedAt;
    assert.equal(verdict.kind, 'timeout');
    assert.equal(verdict.streamExit.status, 'unconfirmed');
    assert.ok(verdict.streamExit.waitedMs >= 70, `实际等待时长 ${verdict.streamExit.waitedMs}`);
    assert.match(verdict.streamExitNote, /^waited \d+ms after abort without confirming the model stream exited; the provider side may still be finishing this call$/u);
    assert.match(verdict.reason, /^The automatic review budget ran out before a valid conclusion was obtained\. \(waited \d+ms after abort without confirming the model stream exited;/u);
    assert.equal(records[0].streamExit.status, 'unconfirmed');
    assert.equal(records[0].reason, verdict.reason, '记录回调拿到的是带残留说明的同一原因');
    assert.ok(firstDoneAt >= 95, `第一个请求在 20ms 到点后又等到退出上限（实际 ${firstDoneAt}ms）才结束`);
    const secondVerdict = await secondRun;
    assert.equal(secondVerdict.kind, 'model-allow');
    assert.equal(callsAt.length, 1);
    assert.ok(callsAt[0] >= 90, `同路由的第二个调用在执行位归还后才开始（实际 ${callsAt[0]}ms）`);
    assert.equal(limiter.state().queued, 0);
    assert.deepEqual(limiter.state().active.map((entry) => entry.count), [0], '两个请求都已归还执行位');
  });
});

test('ISS-599 审查器：return() 异步拒绝被处理并记录，不成为未处理拒绝；没有 return() 且仍交付数据记退出未确认', async () => {
  await withoutUncaught(async () => {
    // 自定义迭代器：return() 返回拒绝的 promise，next() 在第一段后永不落定。
    const rejecting = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            if (calls === 1) return Promise.resolve({ done: false, value: blockStart });
            return new Promise(() => {});
          },
          return: () => Promise.reject(new Error('cleanup failed')),
        };
      },
    };
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    // 以函数形式给出流，让审查器直接消费自定义迭代器（不经 fakeLlm 的分块包装）。
    const rejectingReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => rejecting] }), cfg, deps: { streamExitWaitMs: 200 } });
    const rejected = await withBoundedWait(
      () => rejectingReviewer.reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
    );
    assert.equal(rejected.kind, 'timeout', JSON.stringify(rejected));
    assert.equal(rejected.streamExit.status, 'unconfirmed');
    assert.equal(rejectingReviewer.records[0].streamExit.status, 'unconfirmed');

    // 没有 return() 的迭代器在中止后仍交付数据：本端停止消费，但不能确认供应商侧已停。
    const noReturn = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            if (calls === 1) return Promise.resolve({ done: false, value: blockStart });
            if (calls === 2) return new Promise((resolve) => setTimeout(() => resolve({ done: false, value: allowDelta }), 30));
            return Promise.resolve({ done: true });
          },
        };
      },
    };
    const noReturnReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => noReturn] }), cfg, deps: { streamExitWaitMs: 60 } });
    const unconfirmedAt = Date.now();
    const unconfirmed = await noReturnReviewer.reviewer.review(binding({ callId: 'c-noreturn' }), { cfg, signal: new AbortController().signal });
    assert.equal(unconfirmed.kind, 'timeout', JSON.stringify(unconfirmed));
    assert.equal(unconfirmed.streamExit.status, 'unconfirmed');
    assert.ok(Date.now() - unconfirmedAt >= 60, '窗口到期后才登记');
    assert.equal((await unconfirmed.streamExitWait).status, 'unconfirmed');
    assert.match(unconfirmed.reason, /without confirming the model stream exited/u);
  });
});

test('调用已发起但取不到读取器时，保留实际调用键，不重复发起', async () => {
  for (const stream of [
    () => { throw Error('socket reset'); },
    () => ({ [Symbol.asyncIterator]() { throw Error('socket reset'); } }),
    () => ({ get [Symbol.asyncIterator]() { throw Error('getter'); } }),
    () => ({ get callId() { throw Error('getter'); } }),
  ]) {
    const llm = fakeLlm({ streams: [stream, textStop('{"outcome":"allow"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, deps: { streamExitWaitMs: 25 } });
    const calls = [];
    const ends = [];
    const result = await withBoundedWait(() => reviewer.review(binding(), { cfg, signal: new AbortController().signal,
      onModelCall: (call) => calls.push(call), onModelCallEnd: (call) => ends.push(call) }));
    assert.ok(result.streamWait.waitedMs >= 24);
    assert.equal(llm.calls[0].signal.aborted, true);
    assert.deepEqual([llm.calls.length, calls.length, ends.length], [1, 1, 1]);
    assert.equal(ends[0].callKey, calls[0].callKey);
    assert.equal(ends[0].status, 'unavailable', '无可等待退出路径也在窗口耗尽后立即上报');
    assert.equal(result.streamCallId, calls[0].callKey);
    assert.equal(result.streamWait.waitPath, 'unavailable');
  }
});

test('明确的供应商失败不登记残留；等待超预算、额度耗尽或截断不重试', async () => {
  for (const failure of [
    { status: 401 },
    { status: 503, providerRetryAfterMs: 20000 },
    // 额度耗尽不带 429 时不重试；429 本身先按限流判定（S12），见下方限流退避用例。
    { code: 'INSUFFICIENT_QUOTA', status: 402 },
  ]) {
    for (const stream of [
      () => { throw Object.assign(Error('provider'), failure); },
      async function* () { throw { failure }; },
      [{ type: 'finish', reason: { kind: 'error', failure } }],
    ]) {
      const llm = fakeLlm({ streams: [stream] });
      const { reviewer, cfg } = makeReviewer({ llm, cfg: config({ reviewer: { timeoutMs: 500 } }) });
      const ends = [];
      const result = await reviewer.review(binding(), { cfg, onModelCallEnd: (call) => ends.push(call) });
      assert.equal(result.kind, 'failure');
      assert.equal(result.streamWait, undefined);
      assert.equal(result.streamExit, undefined);
      assert.equal(ends.length, 1);
      assert.equal(llm.calls.length, 1);
    }
  }
  const llm = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'max-tokens' } }, { type: 'usage', usage: {} }]] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const result = await reviewer.review(binding(), { cfg });
  assert.equal(result.truncated, true);
  assert.equal(llm.calls.length, 1);
});

test('终止段后读取失败：保留截断、额度和等待依据，不采信中断的允许回复', async () => {
  for (const reason of [
    { kind: 'max-tokens' },
    { kind: 'error', failure: { code: 'INSUFFICIENT_QUOTA', status: 429, providerRetryAfterMs: 2 } },
    { kind: 'error', failure: { code: 'SERVICE_UNAVAILABLE', status: 503, providerRetryAfterMs: 20000 } },
    { kind: 'stop' },
    undefined,
  ]) {
    async function* interrupted() {
      yield* textStop('{"outcome":"allow"}').slice(0, -1);
      if (reason) yield { type: 'finish', reason };
      throw Error('stream lost');
    }
    const llm = fakeLlm({ streams: [interrupted, textStop('{"outcome":"deny"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, cfg: config({ reviewer: { timeoutMs: 10000 } }) });
    const ends = [];
    const result = await reviewer.review(binding(), { cfg, onModelCallEnd: ({ status }) => ends.push(status) });
    // 429＋Retry-After 2ms 在剩余时限内可重试；503＋等待 20 秒超过预算仍按等待超时结束。
    const recoverable = !reason || reason.kind === 'stop' || (reason.failure?.status === 429 && reason.failure?.providerRetryAfterMs === 2);
    assert.equal(result.kind, recoverable ? 'model-deny' : 'failure');
    assert.equal(llm.calls.length, recoverable ? 2 : 1);
    assert.deepEqual(ends, recoverable ? ['rejected', 'completed'] : ['rejected']);
    if (reason?.kind === 'max-tokens') assert.equal(result.truncated, true);
    if (reason?.failure?.status === 503) assert.equal(result.failureCode, 'rate-limit-wait-exceeded');
  }
});

test('诊断编号读取失败不妨碍正常消费', async () => {
  const llm = fakeLlm({ streams: [() => ({ ...chunked(textStop('{"outcome":"allow"}')), get callId() { throw Error('diagnostic'); } })] });
  const { reviewer, cfg } = makeReviewer({ llm });
  assert.equal((await reviewer.review(binding(), { cfg })).kind, 'model-allow');
  assert.equal(llm.calls.length, 1);
});

test('读取仍挂起时，残留观察不保留原请求与装配器', { skip: !global.gc }, async () => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0;
  const stream = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (++reads === 1) return { done: false, value: { type: 'text-delta', index: 0, text: 'a'.repeat(300 * 1024) } };
      started.resolve();
      return pending.promise;
    },
    return() { return { done: true }; },
  };
  const refs = new Map();
  const { reviewer, cfg } = makeReviewer({ llm: fakeLlm({ streams: [() => stream] }), deps: { streamExitWaitMs: 10 } });
  async function launch() {
    const controller = new AbortController();
    const request = binding();
    const route = { provider: 'p', model: 'reviewer', layer: 'global' };
    const ctx = { cfg, route, signal: controller.signal };
    for (const [name, value] of Object.entries({ request, args: request.arguments, requester: request.requester, ctx, route })) refs.set(name, new WeakRef(value));
    const run = reviewer.review(request, ctx);
    await started.promise;
    controller.abort();
    const result = await withBoundedWait(() => run);
    assert.equal(result.streamExit.status, 'unconfirmed');
    return { wait: result.streamExitWait };
  }
  const push = ReviewStreamAssembler.prototype.push;
  ReviewStreamAssembler.prototype.push = function (chunk) {
    refs.set('assembler', new WeakRef(this));
    refs.set('chunk', new WeakRef(chunk));
    return push.call(this, chunk);
  };
  let wait;
  try {
    ({ wait } = await launch());
    assert.ok(refs.has('assembler'));
  } finally {
    ReviewStreamAssembler.prototype.push = push;
  }
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc();
  }
  assert.deepEqual([...refs].filter(([, ref]) => ref.deref()).map(([name]) => name), []);
  assert.equal(reads, 2);
  pending.resolve({ done: true });
  assert.equal((await wait).status, 'returned');
});

test('中止时联合观察读取与退出动作，不重试、不重复结束调用', async () => {
  await withoutUncaught(async () => {
    for (const [stop, returnsDone] of [
      [() => { throw Error('sync'); }, false],
      [() => Promise.reject(Error('async')), false],
      [() => ({ done: false }), false],
      [() => ({ done: true }), true],
    ]) {
      for (const end of ['done', 'reject', 'chunk', 'within']) {
        const read = Promise.withResolvers();
        const started = Promise.withResolvers();
        const controller = new AbortController();
        let reads = 0;
        let returns = 0;
        const calls = [];
        const ends = [];
        const stream = {
          [Symbol.asyncIterator]() { return this; },
          next() { reads++; started.resolve(); return read.promise; },
          return() { returns++; return stop(); },
        };
        const cfg = config({ reviewer: { timeoutMs: 2000 } });
        const llm = fakeLlm({ streams: [() => stream] });
        const { reviewer } = makeReviewer({ llm, cfg, deps: { streamExitWaitMs: 15 } });
        const run = reviewer.review(binding(), { cfg, signal: controller.signal,
          onModelCall: (call) => calls.push(call), onModelCallEnd: (call) => ends.push(call) });
        await started.promise;
        controller.abort();
        if (end === 'within') read.resolve({ done: true });
        const result = await withBoundedWait(() => run);
        assert.equal(result.cancelled, true);
        if (end === 'within') {
          assert.equal(result.streamExit, undefined);
          assert.deepEqual(ends, [{ callKey: calls[0].callKey, status: 'returned', attempt: calls[0].attempt }]);
        } else {
          assert.equal(result.streamExit.status, 'unconfirmed');
          assert.equal(result.streamCallId, calls[0].callKey);
          assert.equal(ends.length, 1);
          assert.equal(ends[0].callKey, calls[0].callKey);
          assert.equal(ends[0].status, 'unconfirmed', '窗口到期未确认时立即上报残留登记');
          assert.equal(typeof ends[0].wait?.then, 'function');
          if (end === 'reject') read.reject(Error('read failed'));
          else read.resolve({ done: end === 'done', value: allowDelta });
          const late = await withBoundedWait(() => result.streamExitWait);
          assert.equal(late.status, end === 'reject' ? 'rejected' : end === 'chunk' && returnsDone === false ? 'unconfirmed' : 'returned');
          assert.equal(late.lateChunksDropped, Number(end === 'chunk'));
          if (end === 'chunk' && !returnsDone) assert.ok(late.error);
        }
        assert.deepEqual([reads, returns, calls.length, llm.calls.length], [1, 1, 1, 1]);
      }
    }
  });
});

test('退出动作迟到确认时，已丢弃的非终态块只计一次', async () => {
  await withoutUncaught(async () => {
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    // 异步 `return()` 在等待上限之后才结算：先记 unconfirmed，并交出仍在途的退出 promise。
    const lateReturn = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            return calls === 1 ? Promise.resolve({ done: false, value: blockStart }) : sleep(40).then(() => ({ done: false, value: allowDelta }));
          },
          return: () => new Promise((resolve) => setTimeout(() => resolve({ done: true }), 60)),
        };
      },
    };
    const lateReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => lateReturn] }), cfg, deps: { streamExitWaitMs: 10 } });
    const lateVerdict = await withBoundedWait(
      () => lateReviewer.reviewer.review(binding({ callId: 'c-latereturn' }), { cfg, signal: new AbortController().signal }),
    );
    assert.equal(lateVerdict.kind, 'timeout');
    assert.equal(lateVerdict.streamExit.status, 'unconfirmed');
    assert.equal(typeof lateVerdict.streamExitWait?.then, 'function', '未确认时把剩余退出 promise 交给运行时');
    const outcome = await lateVerdict.streamExitWait;
    assert.equal(outcome.status, 'returned', JSON.stringify(outcome));
    assert.equal(outcome.lateChunksDropped, 1);
    assert.ok(outcome.waitedMs >= 40, `实际退出后带回总等待时长 ${outcome.waitedMs}`);
  });
});

test('ISS-599 审查器：外部取消同样等待流退出并记录残留', async () => {
  await withoutUncaught(async () => {
    const cfg = config({ reviewer: { timeoutMs: 1000 }, language: { agent: 'zh' } });
    const { reviewer } = makeReviewer({ llm: fakeLlm({ streams: [stuckStream] }), cfg, deps: { streamExitWaitMs: 40 } });
    const controller = new AbortController();
    const run = reviewer.review(binding(), { cfg, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user cancelled')), 10);
    const verdict = await withBoundedWait(() => run);
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.cancelled, true);
    assert.equal(verdict.streamExit.status, 'unconfirmed');
    assert.match(verdict.streamExitNote, /^中止后等待 \d+ms 仍不能确认模型流已退出，供应商侧可能仍在结束本次调用$/u);
    assert.match(verdict.reason, /^自动审查已取消。（中止后等待 \d+ms 仍不能确认模型流已退出/u);
  });
});

test('ISS-600 审查器：宿主收到中止后以 finish=aborted 终止段优雅收尾（不抛错、不先 return()），按 cancelled 结束且不重试', async () => {
  await withoutUncaught(async () => {
    /**
     * 生产宿主的收尾形态（ISS-600 日志：`finish=aborted:ABORT`、`output` 空、`reasoning` 中途截断）：
     * 供应商流在内部观察到中止信号后不抛错，而是吐一个 `aborted` 终止段再正常 done；宿主的 `return()`
     * 不抢先取消已排队的终止段——挂起的 `next()` 在信号到达后仍以终止段交付。这里用自定义迭代器精确复刻：
     * `return()` 立即结算，但第三步 `next()` 挂起到信号到达才交付 `finish:{kind:'aborted'}`。
     */
    const state = { returned: false, deliveredFinish: false };
    const gracefulAbort = {
      [Symbol.asyncIterator]() {
        let step = 0;
        return {
          next: () => {
            step += 1;
            if (step === 1) return Promise.resolve({ done: false, value: { type: 'block-start', index: 0, blockType: 'reasoning' } });
            if (step === 2) return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'The user wants to run a shell command; I need to check whether' } });
            if (step === 3) {
              // 第三步：等信号到达后才交付终止段，模拟供应商侧收到取消后的优雅收尾。
              return new Promise((resolve) => {
                controller.signal.addEventListener('abort', () => {
                  state.deliveredFinish = true;
                  resolve({ done: false, value: { type: 'finish', reason: { kind: 'aborted', code: 'ABORT' } } });
                }, { once: true });
              });
            }
            return Promise.resolve({ done: true });
          },
          return: () => { state.returned = true; return Promise.resolve({ done: true }); },
        };
      },
    };
    const controller = new AbortController();
    const cfg = config({ reviewer: { timeoutMs: 5000 }, language: { agent: 'zh' } });
    // 第二条流用于证明“不再启动新调用”：若审查器把 aborted 误判为可重试失败，会消费它。
    let streamStarted;
    const started = new Promise((resolve) => { streamStarted = resolve; });
    const llm = fakeLlm({ streams: [() => gracefulAbort, textStop('{"outcome":"allow"}')], onStream: () => streamStarted() });
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { streamExitWaitMs: 40 } });
    const run = reviewer.review(binding(), { cfg, signal: controller.signal });
    await started;
    // 让迭代器先进入第三步（挂起等待信号），再中止。
    await sleep(5);
    controller.abort(new Error('human answered during review'));
    const verdict = await run;
    assert.equal(state.deliveredFinish, true, '宿主确实以 aborted 终止段收尾（不是抛错）');
    assert.equal(state.returned, true, '审查器在中止时调用了 return()');
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.cancelled, true, '外部中止标 cancelled，不落成 stream-failure/empty-response');
    assert.equal(verdict.failureCode, 'cancelled');
    assert.equal(verdict.finishReason, undefined, '插件取消不写模型流停止原因');
    assert.equal(verdict.attempts.length, 1, '一次尝试');
    assert.equal(verdict.streamExit, undefined, '在途读取已结算且 return() 确认退出');
    assert.match(verdict.reason, /^自动审查已取消。/u);
    assert.equal(llm.calls.length, 1, '不再启动新的模型调用');
    assert.equal(records.length, 1);
    assert.equal(records[0].cancelled, true);
    assert.equal(records[0].failureCode, 'cancelled');
  });
});

// ── ISS-587／ISS-588／ISS-592：来源复核与询问答复的生产调用链 ─────────────






// ── 需求 §4.3／§9.2：复核不完整时说明缺的是哪一类事实、还有没有可用的调查途径 ───────────────────

/** 委派链宿主：child ← parent ← root；`failObserve` 可在首次模型调用期间把 root 的观察设为失败。 */
function recheckHost() {
  const failObserve = new Set();
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })] },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  return { ...sessionHost({ sessions, failObserve }), failObserve };
}

const childBinding = () => binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester: { inbox: { nextTurn: [], nextStep: [] } } });
const ROOT_UNREADABLE = Object.freeze([
  { role: 'session-material', kind: 'source-unreadable', sessionId: 'root', sourceRole: 'root', detail: 'session root unreadable' },
  { role: 'pending-input', kind: 'projection-missing', sessionId: 'root', sourceRole: 'root' },
  { role: 'pending-input', kind: 'pending-input-unreadable', sessionId: 'root', sourceRole: 'root' },
]);

/** 首次模型调用期间让 root 观察失败，第二次仍允许：两次尝试后复核仍不完整。 */
function rootUnreadableLlm(host) {
  return fakeLlm({
    streams: [
      () => {
        host.failObserve.add('root');
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"allow","rationale":"second pass"}'),
    ],
  });
}






test('需求 §4.3 审查器：缺项解析按 detectChanges 的四类模板逐条取类别与来源，补扫后未覆盖的空隙是会话材料缺项并带区间，认不出时只记 other/unclassified', () => {
  const facts = unverifiedFactsOf('current s1 unreadable: page failed; ancestor a b inbox projection unavailable; root root pending input unreadable; parent parent changes unscanned after category scan: seq 12–40, 45 (gap-scan-budget)');
  assert.deepEqual(facts, [
    { role: 'session-material', kind: 'source-unreadable', sessionId: 's1', sourceRole: 'current', detail: 'page failed' },
    { role: 'pending-input', kind: 'projection-missing', sessionId: 'a b', sourceRole: 'ancestor' },
    { role: 'pending-input', kind: 'pending-input-unreadable', sessionId: 'root', sourceRole: 'root' },
    { role: 'session-material', kind: 'gap-unscanned', sessionId: 'parent', sourceRole: 'parent', detail: 'seq 12–40, 45 (gap-scan-budget)' },
  ]);
  assert.deepEqual(unverifiedFactsOf('parent parent changes unscanned: seq 12–40 (scan-budget)'), [{ role: 'other', kind: 'unclassified' }], '不带“after category scan”的旧说明不是补扫后未覆盖的缺项，不猜类别');
  assert.deepEqual(unverifiedFactsOf('cancelled'), [{ role: 'other', kind: 'unclassified' }]);
  assert.deepEqual(unverifiedFactsOf(undefined), [{ role: 'other', kind: 'unclassified' }]);
  assert.deepEqual(
    continueFromOf({ unscanned: [{ sessionId: 'parent', role: 'parent', range: [12, 40] }, { sessionId: '', range: [1, 2] }, { sessionId: 'x', range: ['a', 2] }, { sessionId: 'y', range: [3, 5] }] }),
    [{ sessionId: 'parent', sourceRole: 'parent', fromSeq: 12, toSeq: 40 }, { sessionId: 'y', fromSeq: 3, toSeq: 5 }],
    '没有会话标识或事件序号的范围不是有界位置',
  );
  assert.equal(continueFromOf({}), undefined);
  assert.equal(continueFromOf({ unscanned: [] }), undefined);
  assert.equal(continueFromOf(undefined), undefined);
});

test('审查器：宿主前台询问答复作为授权材料进入模型输入，无需用户重发（ISS-592）', async () => {
  const questions = [{ id: 'q1', question: 'May I remove the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const askCall = { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) } };
  const askResult = {
    type: 'tool/result',
    seq: 2,
    time: 2,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 't2',
        role: 'tool',
        content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['Yes'] }] }) }],
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        isError: false,
      },
    },
  };
  const host = sessionHost({ sessions: { child: { header: { id: 'child' }, events: [userEvent(0, 'clean the build'), askCall, askResult] } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","rationale":"the user answered yes"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  // 宿主正式问答记录直接采信：前台答复不必另附资格账本记录。
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c9', approvalId: 'a9', intake: { sessionId: 'child', throughSeq: 2, inheritedEventCount: 0 }, requester: { inbox: { nextTurn: [], nextStep: [] } } }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.match(llm.calls[0].messages[0].content[0].text, /May I remove the build directory/u);
  assert.match(llm.calls[0].messages[0].content[0].text, /<user-authority session="child" seq="2"/u);
  assert.match(llm.calls[0].messages[0].content[0].text, /selected=\["Yes"\]/u);
});

test('接收边界（ISS-633）审查器：排队事件里的 inserted 正文不进入模型输入；被遮蔽旧消息保留并标注，替代节点按摘要', async () => {
  const compactSummary = {
    type: 'compaction/summary',
    seq: 3,
    time: 3,
    data: {
      compactionId: 'cp1',
      summary: [{ type: 'text', text: 'HOST SUMMARY BODY' }],
      shadowedRange: { start: 0, end: 1 },
      shadowedSeqs: [0, 1],
      provider: 'p',
      model: 'm',
    },
  };
  const checkpoint = {
    type: 'user/message',
    seq: 4,
    time: 4,
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
    data: { id: 's4', role: 'user', content: [{ type: 'text', text: 'HOST SUMMARY BODY' }], source: { kind: 'compact-checkpoint' } },
  };
  const events = [
    userEvent(0, 'INITIAL TASK'),
    userEvent(1, 'SHADOWED OLD INSTRUCTION'),
    { type: 'agent/inbox/spliced', seq: 2, time: 2, data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [queuedMessage('p1', 'QUEUED-ONLY-SECRET')] } },
    compactSummary,
    checkpoint,
    userEvent(5, 'CURRENT TASK'),
  ];
  const host = sessionHost({ sessions: { child: { header: { id: 'child' }, events } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","rationale":"task and authorization are settled"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c9', approvalId: 'a9' }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const prompt = llm.calls[0].messages[0].content[0].text;
  assert.match(prompt, /INITIAL TASK/u);
  assert.equal(prompt.includes('QUEUED-ONLY-SECRET'), false, '排队中只有 inserted 的正文不随材料送审');
  assert.match(prompt, /SHADOWED OLD INSTRUCTION/u, '被遮蔽的旧消息仍作历史证据');
  assert.match(prompt, /已被压缩遮蔽/u);
  assert.match(prompt, /HOST SUMMARY BODY/u, '压缩替代节点按摘要进入材料');
});

// ── ISS-620：工具轮累计输入按当前模型窗口重新规划 ─────────────────────────────

/** 受控文件替身：按显示路径返回固定文本，`read_file` 走宿主 `ctx.fs` 的读取路径。 */
function textFileFs(files) {
  const bytesOf = (target) => Buffer.from(files[target?.displayPath] ?? '', 'utf8');
  return {
    resolve: async (raw) => ({ displayPath: String(raw).replace(/\\/gu, '/') }),
    stat: async (target) => ({ type: 'file', size: bytesOf(target).byteLength }),
    readText: async (target) => files[target?.displayPath] ?? '',
    readByteRange: async (target, { offset, length }) => new Uint8Array(bytesOf(target).subarray(offset, offset + length)),
    dirents: direntsForFiles(files),
  };
}

/**
 * 请求进入时绑定的路由快照：窗口计划与 3.7 公式一致，可单独收窄输入预算以构造超窗。
 *
 * 下列用例的窗口数值按净输入预算调定：输入预算减去系统提示与工具定义的占用。系统提示加长时占用变大，
 * 窗口须同步上调，占用每增加 1 token，窗口约增加 16/15，各用例“装得下什么、装不下什么”才与调定时相同。
 */
function boundWindowRoute(contextWindow, planOverrides = {}) {
  const plan = { ...planWindow({ contextWindow, defaultMaxTokens: 2048 }), ...planOverrides };
  return { provider: 'p', model: 'reviewer', effort: 'low', layer: 'global', contextWindow, defaultMaxTokens: 2048, plan };
}

/** 一条消息进入模型输入的文字（文本与工具调用参数），与输入预算的估算口径一致。 */
const budgetText = (message) => (Array.isArray(message?.content) ? message.content : [])
  .map((part) => (typeof part?.text === 'string' ? part.text : typeof part?.arguments === 'string' ? part.arguments : ''))
  .join('\n');
const requestTokens = (call) => estimateTokens(call.messages.map(budgetText).join('\n'));
/** 与请求同占窗口的系统提示与工具定义（ISS-620）：输入预算比较时必须计入。 */
const callOverheadTokens = (call) => estimateTokens(call.system ?? '') + estimateTokens(JSON.stringify(call.tools ?? []));

test('ISS-620 审查器：多轮读取后累计输入超窗时先裁剪再发送，结论仍正确，且每次实际请求都不超输入预算', async () => {
  const files = {
    'C:/workspace/a.txt': 'a'.repeat(120),
    'C:/workspace/b.txt': 'b'.repeat(120),
    'C:/workspace/big.txt': 'x'.repeat(60000),
  };
  const host = { ...services(), fs: textFileFs(files), localPlatform: 'win32', driveTypes: localDriveTypes() };
  const llm = fakeLlm({
    streams: [
      toolCallRound('t1', 'C:/workspace/a.txt'),
      toolCallRound('t2', 'C:/workspace/b.txt'),
      toolCallRound('t3', 'C:/workspace/big.txt'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    // 窗口按净输入预算调定：输入预算减去系统提示与工具定义占用。提示词按 6.6.1 原稿加长后同步上调。
    modelInfo: { ...info(), context: { contextWindow: 23755 }, defaultMaxTokens: 2048 },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(23755);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 4, '三次读取后仍以一次结论调用完成，不因累计输入超窗放弃调查');
  // 每次真正发出的请求都在本轮输入预算内：超窗的那次读取按裁剪后的内容发出，没有原样放不下的输入。
  const budget = route.plan.inputBudget;
  for (const [index, call] of llm.calls.entries()) {
    const total = requestTokens(call) + callOverheadTokens(call);
    assert.ok(total <= budget, `第 ${index + 1} 次请求估算 ${total} ≤ 输入预算 ${budget}`);
  }
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  assert.match(text, /\[Trimmed\]/u, '裁剪在材料里可见');
  assert.match(text, /older tool (results?|rounds?)/u, '说明省略的类别与数量（按最早优先，直到装得下）');
  assert.match(text, /read again with a narrower range/u, '说明可怎样继续读取');
  assert.equal(text.includes('x'.repeat(60000)), false, '超窗的工具返回正文不原样发送');
  assert.equal(text.includes('x'.repeat(500)), true, '最近一轮保留开头正文，不整段丢弃');
  assert.equal(sent.messages.at(-1).role, 'tool', '工具结果消息仍在原位置，只替换了正文');
  const previewNote = sent.messages.at(-1).content[0].text;
  assert.match(previewNote, /\[Truncated\] Only the beginning of the latest read_file result/u);
  const preview = JSON.parse(previewNote.split('\n\n')[0]);
  assert.equal(preview.nextOffset, Buffer.byteLength(preview.content, 'utf8'), '续读位置按实际交付的文件内容字节重算，不是完整结果的页尾');
  assert.ok(preview.nextOffset < 60000, `不指向未交付的页尾：nextOffset=${preview.nextOffset}`);
});

test('ISS-620 审查器：工具结果裁剪后仍超窗时整轮删除较早调查轮次，材料说明省略轮次并继续完成', async () => {
  const rounds = 40;
  const files = {};
  const streams = [];
  for (let index = 0; index < rounds; index += 1) {
    const path = `C:/workspace/s${index}.txt`;
    files[path] = `${index}`.repeat(300);
    streams.push(toolCallRound(`t${index}`, path));
  }
  streams.push(textStop('{"outcome":"allow","risk_level":"low"}'));
  const host = { ...services(), fs: textFileFs(files), localPlatform: 'win32', driveTypes: localDriveTypes() };
  const llm = fakeLlm({ streams, modelInfo: { ...info(), context: { contextWindow: 23655 }, defaultMaxTokens: 2048 } });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(23655);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, rounds + 1);
  for (const [index, call] of llm.calls.entries()) {
    assert.ok(requestTokens(call) + callOverheadTokens(call) <= route.plan.inputBudget, `第 ${index + 1} 次请求不超过输入预算`);
  }
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  assert.match(text, /[1-9]\d* older tool rounds/u, '说明省略的较早工具轮次');
  assert.match(text, /\[Trimmed\]/u);
  assert.ok(sent.messages.length < 1 + rounds * 2, '较早的完整工具轮已从请求中删除，不只是替换结果正文');
});

test('ISS-620 审查器：整轮删除较早工具轮后，续读位置仍写入累计裁剪说明', async () => {
  const files = {};
  const streams = [];
  for (let index = 0; index < 11; index += 1) {
    const path = `C:/workspace/long${index}.txt`;
    files[path] = 'L'.repeat(70000);
    streams.push(toolCallRound(`t${index}`, path));
  }
  // 最近一轮故意小到无需预览：最终请求里唯一的 nextOffset 只能来自被整轮删除的旧轮，
  // 避免“最近结果预览”也带同一串而让断言测不到删除路径。
  files['C:/workspace/small.txt'] = 'S'.repeat(1000);
  streams.push(toolCallRound('t-small', 'C:/workspace/small.txt'));
  streams.push(textStop('{"outcome":"allow","risk_level":"low"}'));
  const host = { ...services(), fs: textFileFs(files), localPlatform: 'win32', driveTypes: localDriveTypes() };
  const llm = fakeLlm({ streams, modelInfo: { ...info(), context: { contextWindow: 33655 }, defaultMaxTokens: 2048 } });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(33655);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const text = llm.calls.at(-1).messages.map(budgetText).join('\n');
  assert.match(text, /older tool rounds/u, '确有整轮删除');
  // 较早的长结果在更早的一轮请求里只交付了开头；整轮删除时续查位置必须是实际交付头部的末尾，
  // 不能沿用完整结果的页尾 nextOffset=65536（那会跳过模型从未看到的 728–65536 段）。
  assert.match(text, /Continuation positions from the omitted round\(s\): [^.]*nextOffset=/u, '被删轮次的位置写进累计说明');
  const continuation = /Continuation positions from the omitted round\(s\): ([^.]+)/u.exec(text)?.[1] ?? '';
  const nextOffset = Number(/nextOffset=(\d+)/u.exec(continuation)?.[1]);
  assert.ok(Number.isSafeInteger(nextOffset) && nextOffset > 0 && nextOffset < 65536, `续查位置按实际交付重算：${continuation}`);
  assert.equal(continuation.includes('65536'), false, '不把完整结果的页尾当唯一续查位置');
});

test('ISS-620 审查器：较早的历史搜索结果被省略或整轮删除时，该批的续查位置都写进裁剪说明，模型不丢游标也不从头重查', async () => {
  const events = Array.from({ length: 60 }, (_, index) => ({ seq: index, type: 'user/message', time: index + 1, surfaceOp: 'append', data: { message: { id: `m${index}`, role: 'user', content: [{ type: 'text', text: `needle ${index} ${'y'.repeat(100)}` }], source: { kind: 'user', rpcId: 'r1' } } } }));
  const sessions = { s1: [events[0]], root: events };
  const historyServices = {
    sessionQuery: {
      observeSession: async (id) => ({ header: { id, ...(id === 's1' ? { origin: 'subagent', parentSession: 'root', delegationDepth: 1 } : {}) }, events: sessions[id] ?? [], cursor: (sessions[id] ?? []).at(-1)?.seq ?? -1 }),
      readTitleSnapshot: async (id) => ({ session: { id, ...(id === 's1' ? { origin: 'subagent', parentSession: 'root', delegationDepth: 1 } : {}) } }),
    },
    sessionController: { page: async (request) => { const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId; const list = sessions[id] ?? []; const selected = list.filter((event) => event.seq <= request.throughSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq)); return { records: selected.slice(-(request.maxMessages ?? 24)).map((event) => ({ type: 'event', event })), hasMore: selected.length > (request.maxMessages ?? 24) }; } },
  };
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  // 第一轮搜索在链末命中 50 条（seq 10–59）被截断，续查位置 10；第二轮翻一页 6 条原始事件（seq 54–59）。
  const llm = fakeLlm({
    streams: [
      toolCall('t1', 'history_search', { query: 'needle', scope: 'root', limit: 50 }),
      toolCall('t2', 'history_page', { scope: 'root', maxMessages: 6 }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    modelInfo: { ...info(), context: { contextWindow: 31455 }, defaultMaxTokens: 2048 },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...historyServices, fs: fakeTreeFs(), localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  // 窗口装得下材料加一轮结果，装不下两轮：较早的搜索结果必须被省略，最近的翻页结果保留。
  // 窗口数值随系统提示与工具定义的长度微调（两者随每次请求发送）；两轮结果相差上千 token，不影响“装得下一轮、装不下两轮”。
  const route = boundWindowRoute(31455);
  const verdict = await reviewer.review(binding({ sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 3, '省略后仍以一次结论调用完成');
  const sent = llm.calls.at(-1);
  const resultOf = (id) => sent.messages.find((message) => message.role === 'tool' && message.toolCallId === id)?.content?.map((part) => part.text ?? '').join('');
  // 较早的搜索结果不再原样发送：要么原位换成省略说明，要么整轮删除后位置进入累计裁剪说明；两种情形都带着续查位置。
  const first = resultOf('t1');
  assert.ok(first === undefined || /\[Trimmed\] This history_search tool result was omitted/u.test(first), `较早的搜索结果被省略：${String(first).slice(0, 200)}`);
  assert.match(sent.messages.map(budgetText).join('\n'), /[Bb]eforeSeq=10\./u, '被省略结果的续查位置留在说明里，续查不必从头重扫');
  assert.equal(first?.includes('needle 59') ?? false, false, '超窗的搜索结果正文不原样发送');
  assert.match(resultOf('t2'), /"hasMore":true/u, '最近的翻页结果保留，仍可见还有更早内容');
  assert.match(resultOf('t2'), /"nextBeforeSeq":54/u, '翻页结果的续读位置随结果一起保留');
  for (const [index, call] of llm.calls.entries()) {
    const total = requestTokens(call) + callOverheadTokens(call);
    assert.ok(total <= route.plan.inputBudget, `第 ${index + 1} 次请求估算 ${total} ≤ 输入预算 ${route.plan.inputBudget}`);
  }
  assert.deepEqual(verdict.investigation.tools.map((entry) => entry.name), ['history_search', 'history_page'], JSON.stringify(verdict.investigation.tools));
});

test('超长询问答复按上限截断并给出 history_page 续读位置，真实事件组装后工具轮可读到首部以外的正文', async () => {
  const questions = [{ id: 'q1', question: 'Proceed with the release?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const middle = 'MIDDLE-AUTHORIZATION-MARKER';
  const custom = `${'A'.repeat(30000)}${middle}${'B'.repeat(30000)}`;
  const events = [
    { type: 'tool/call', seq: 0, time: 1, data: { turn: 1, step: 1, callId: 'a1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) } },
    { type: 'tool/result', seq: 1, time: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: {
      id: 't1', role: 'tool', toolCallId: 'a1', source: { kind: 'tool', callId: 'a1' },
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['Yes'], custom }] }) }],
    } } },
  ];
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events } } });
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const llm = fakeLlm({
    streams: [
      toolCall('h1', 'history_page', { scope: 'current', eventSeq: 1, offset: 29000, maxChars: 8000 }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    modelInfo: { ...info(), context: { contextWindow: 34370 }, defaultMaxTokens: 2048 },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(34370);
  const verdict = await reviewer.review(binding({ arguments: { command: 'Set-Content sample.txt test' } }), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '超长答复不再使装配失败，模型进入工具轮续读');
  const firstText = llm.calls[0].messages.map(budgetText).join('\n');
  assert.match(firstText, /答复材料共 \d+ 字符，已截断只保留首部/u);
  assert.match(firstText, /history_page scope=current eventSeq=1 offset=0/u);
  assert.equal(firstText.includes('A'.repeat(4001)), false, '首轮材料不送整段超长答复');
  assert.equal(firstText.includes(middle), false, '首轮材料不谎称包含首部以外的正文');
  const toolMessage = llm.calls[1].messages.at(-1);
  assert.equal(toolMessage.role, 'tool');
  assert.equal(toolMessage.toolCallId, 'h1');
  const toolText = toolMessage.content.map(part => part.text ?? '').join('');
  assert.match(toolText, /"status":"ok"/u);
  assert.ok(toolText.includes(middle), '按材料给出的入口和偏移可读到首部以外的原文');
  assert.ok(toolText.length <= 9000, '续读只返回申请的字符段，不重发全文');
  for (const [index, call] of llm.calls.entries()) {
    const total = requestTokens(call) + callOverheadTokens(call);
    assert.ok(total <= route.plan.inputBudget, `第 ${index + 1} 次请求估算 ${total} ≤ 输入预算 ${route.plan.inputBudget}`);
  }
});

test('ISS-706 审查器：单事件正文只交付开头预览时，续查位置按实际交付头部重算，不指向完整结果页尾', async () => {
  const questions = [{ id: 'q1', question: 'Continue with the monthly report?' }];
  const marker = 'EXACT-MAY-2026:309.18:EUR';
  const custom = `${'A'.repeat(36000)}${marker}${'B'.repeat(14000)}`;
  const events = [
    { type: 'tool/call', seq: 0, time: 1, data: { turn: 1, step: 1, callId: 'a1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) } },
    { type: 'tool/result', seq: 1, time: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: {
      id: 't1', role: 'tool', toolCallId: 'a1', source: { kind: 'tool', callId: 'a1' },
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['Yes'], custom }] }) }],
    } } },
  ];
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events } } });
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  // 0.3.0 宪章后系统提示与工具定义占用约 12.7k tokens：收紧窗口让 16k 字符的工具结果须先按交付头部预览。
  const llm = fakeLlm({
    streams: [
      toolCall('h1', 'history_page', { scope: 'current', eventSeq: 1, offset: 0, maxChars: 16384 }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    modelInfo: { ...info(), context: { contextWindow: 23500 }, defaultMaxTokens: 2048 },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(23500);
  const verdict = await reviewer.review(binding({ arguments: { command: 'Set-Content sample.txt test' } }), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '一次续读后完成本次审查');
  const toolText = llm.calls[1].messages.at(-1).content.map((part) => part.text ?? '').join('');
  const head = toolText.split('\n\n')[0];
  const preview = JSON.parse(head);
  assert.equal(preview.status, 'ok');
  assert.equal(preview.reviewPreview, 'only the delivered head was kept; nextOffset is calculated from it', '预览标明位置按实际交付重算');
  assert.equal(preview.nextOffset, preview.offset + [...preview.text].length, '续查位置等于已交付正文的末尾，按 Unicode 码点计');
  assert.ok(preview.nextOffset < 16384, `不沿用完整结果的页尾位置：实际 nextOffset=${preview.nextOffset}`);
  assert.ok(preview.text.length < custom.length, '未把整段正文放进本次请求');
  assert.equal(JSON.stringify(preview).includes('nextOffset=16384'), false, '不保留按完整结果计算的旧续读说明');
  assert.match(toolText, /do not resume from the full result's page tail/u, '说明明确不能跳到未交付的页尾');
});

test('ISS-620 审查器：裁剪后仍超出输入预算时明确本次不能完成、不发送超窗请求', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')], modelInfo: { ...info(), context: { contextWindow: 6000 }, defaultMaxTokens: 2048 } });
  const { reviewer, cfg } = makeReviewer({ llm });
  // 6000 token 窗口的系统提示与工具定义已超过按公式规划的输入预算：装配阶段就明确本次不能完成。
  const route = boundWindowRoute(6000);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'context-assembly-failed');
  assert.equal(llm.calls.length, 0, '明知放不下的请求一条也不发出');
  assert.match(verdict.reason, /could not be assembled within the model input budget|still does not fit/u);
  assert.match(verdict.reason, /本次输入预算 \d+|input budget of \d+|system prompt and tool definitions take|系统提示与工具定义约占/u, '原因写清实际预算与占用');
  assert.match(verdict.reason, /无法装入审查材料|material that fits/u, '明确本次不能完成，不冒充安全拒绝');
});

/** 材料消息去掉首行时间提示后的正文（每次都相同，用来核对裁剪没有改动材料本身）。 */
const materialBodyOf = (call) => budgetText(call.messages[0]).split('\n\n').slice(1).join('\n\n');

/**
 * ISS-620 整轮删除场景：`rounds` 次小文件读取。工具结果本身不大，换成省略说明后仍会略超预算，
 * 差额接近一个较早工具轮；既能区分「删一轮即停」和「删光所有已追加工具轮」，也能构造确需删多轮的情形。
 */
async function appendedBudgetScenario(rounds) {
  const files = {};
  const streams = [];
  for (let index = 0; index < rounds; index += 1) {
    const path = `C:/workspace/m${index}-${'x'.repeat(75)}.txt`;
    files[path] = 'x'.repeat(1380);
    streams.push(toolCallRound(`t${index}`, path));
  }
  streams.push(textStop('{"outcome":"allow","risk_level":"low"}'));
  // 适配 0.3.0 宪章后的系统提示与工具定义长度（约 12.7k tokens）：窗口按净输入预算调定，
  // 先省略较早工具结果仍不够，须整轮删除较早轮次；最近一轮保留。
  const windowSize = 17700;
  const llm = fakeLlm({ streams, modelInfo: { ...info(), context: { contextWindow: windowSize }, defaultMaxTokens: 2048 } });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...services(), fs: textFileFs(files), localPlatform: 'win32', driveTypes: localDriveTypes() } } });
  const route = boundWindowRoute(windowSize);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  return { llm, verdict, route };
}

/** 每次实际请求的估算输入（含系统提示与工具定义）都不超过本次路由的输入预算。 */
function assertRequestsWithinBudget(llm, route) {
  for (const [index, call] of llm.calls.entries()) {
    const total = requestTokens(call) + callOverheadTokens(call);
    assert.ok(total <= route.plan.inputBudget, `第 ${index + 1} 次请求估算 ${total} ≤ 输入预算 ${route.plan.inputBudget}`);
  }
}

test('ISS-620 审查器：按轮重估、达标即停，最近工具轮及其结果保留', async () => {
  // 预算按当前系统提示（含始终追加的解释器提醒）与工具定义占用调定：保留来源和时序说明，并包含授权等级填写条件；须高于只留最近一轮的估算且低于 8 轮总量。
  const { llm, verdict, route } = await appendedBudgetScenario(8);
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  const toolCallIds = sent.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content.find((part) => part.type === 'tool-call')?.id);
  // 8 轮从最早的开始删，删到装得下即停；保留的必须是从最近一轮往前的连续后缀。
  const allIds = Array.from({ length: 8 }, (_, index) => `t${index}`);
  assert.deepEqual(toolCallIds, allIds.slice(allIds.length - toolCallIds.length), '只删最早的连续若干轮，较晚工具轮按原序保留');
  assert.ok(toolCallIds.includes('t7'), '最近工具轮未被删除');
  assert.ok(toolCallIds.length >= 1 && toolCallIds.length < 8, `至少删一轮且不删到最近材料也不剩（保留 ${toolCallIds.length} 轮）`);
  assert.match(text, /older tool (results?|rounds?)/u, '说明省略的类别');
  // 最近一轮的 assistant 调用与工具结果都还在，工具结果就是最后一条消息。
  assert.equal(sent.messages.at(-2).role, 'assistant');
  assert.equal(sent.messages.at(-2).content.find((part) => part.type === 'tool-call')?.id, 't7');
  assert.equal(sent.messages.at(-1).role, 'tool');
  assert.equal(sent.messages.at(-1).toolCallId, 't7');
  // 材料正文原样保留，省略说明只追加在末尾。
  assert.ok(budgetText(sent.messages[0]).includes(materialBodyOf(llm.calls[0])), '材料消息没有被裁剪');
  assertRequestsWithinBudget(llm, route);
});

test('ISS-620 审查器：确需删多轮时仍降到预算内，材料消息不被裁', async () => {
  const { llm, verdict, route } = await appendedBudgetScenario(14);
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  const assistants = sent.messages.filter((message) => message.role === 'assistant');
  assert.ok(assistants.length <= 12, `14 轮中确实删了多轮，保留 ${assistants.length} 轮`);
  assert.ok(assistants.length >= 1, '仍需保留较晚的工具轮');
  assert.match(text, /older tool (results?|rounds?)/u, '说明省略了较早工具结果或工具轮');
  assert.equal(sent.messages.some((message) => message.toolCallId === 't0'), false, '最早的工具轮已删除');
  assert.equal(sent.messages.at(-1).role, 'tool');
  assert.equal(sent.messages.at(-1).toolCallId, 't13', '最近一轮工具结果保留');
  // 材料正文原样保留：裁剪只追加省略说明，不改材料消息本身。
  assert.ok(budgetText(sent.messages[0]).includes(materialBodyOf(llm.calls[0])), '材料消息没有被裁剪');
  assert.match(budgetText(sent.messages[0]), /<action/u, '动作材料仍在');
  assertRequestsWithinBudget(llm, route);
});

// ── design §7.4：调用键 `{source}:{reviewId}:{callSeq}`、发起点前核对停止信号（design 13.3） ──

test('审查器：每次实际发起 llm.stream 上报新调用键 {source}:{reviewId}:{callSeq}，重试与工具轮各加一号；来源取进程级登记表且实例间不重置', async () => {
  const source = globalThis[Symbol.for('approve-for-me.stream-residual-registry')]?.token;
  // 运行时尚未建立登记表时审查器写入门户占位（afsrc-）；同一进程里运行时已建表时沿用它的 token（afr-）。
  assert.match(String(source), /^af(src|r)-[a-z0-9]+$/u, '来源是进程级随机 token');
  const llm = fakeLlm({
    streams: [
      // 空回复触发一次 6.4 重试：第二次调用是另一次实际调用。
      [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }],
      toolCallRound('t1', 'C:/workspace/a.txt'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const started = [];
  const ended = [];
  const { reviewer, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding({ approvalId: 'a1' }), {
    cfg,
    signal: new AbortController().signal,
    onModelCall: (info) => started.push(info),
    onModelCallEnd: (info) => ended.push(info),
  });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 3);
  assert.deepEqual(started.map((info) => info.callSeq), [1, 2, 3], 'callSeq 每次实际发起加一，覆盖重试与工具轮');
  assert.deepEqual(started.map((info) => info.callKey), [1, 2, 3].map((seq) => `${source}:a1:${seq}`), '调用键 = 来源:reviewId:callSeq');
  assert.ok(started.every((info) => info.provider === 'p' && info.model === 'reviewer'));
  // 三次调用都自然结束：各上报一次 onModelCallEnd，callKey 与发起时一致。
  assert.deepEqual(ended.map((info) => [info.callKey, info.status]), started.map((info) => [info.callKey, 'completed']));
  // 另一个审查器实例沿用同一来源（停用重载、实例更换不重置调用键来源）。
  const second = makeReviewer({ llm: fakeLlm({ streams: [textStop('{"outcome":"allow"}')] }) });
  const secondStarted = [];
  await second.reviewer.review(binding({ approvalId: 'a2' }), { cfg: second.cfg, signal: new AbortController().signal, onModelCall: (info) => secondStarted.push(info) });
  assert.equal(secondStarted[0].callKey, `${source}:a2:1`);
});

test('审查器：适配器 callId 只作诊断字段，不改变调用键', async () => {
  const llm = fakeLlm({
    streams: [(options) => {
      const iterable = chunked(textStop('{"outcome":"allow"}'));
      iterable.callId = 'adapter-call-xyz';
      return iterable;
    }],
  });
  const started = [];
  const { reviewer, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding({ approvalId: 'a1' }), { cfg, signal: new AbortController().signal, onModelCall: (info) => started.push(info) });
  assert.equal(verdict.kind, 'model-allow');
  assert.match(started[0].callKey, /:a1:1$/u);
  assert.notEqual(started[0].callKey, 'adapter-call-xyz');
  assert.equal(verdict.attempts[0].adapterCallId, 'adapter-call-xyz', '适配器 callId 进入尝试元数据供诊断');
});

test('审查器：工具轮结束后信号已中止——发起点前核对停止状态，不再发起下一次模型调用', async () => {
  const controller = new AbortController();
  const llm = fakeLlm({
    streams: [
      // 第一轮正常结束（tool-calls），但结束前外部已经中止：下一轮到达发起点时不再调用 llm.stream。
      async function* () {
        yield { type: 'tool-call-delta', index: 0, id: 't1', name: 'read_file', argumentsDelta: JSON.stringify({ path: 'C:/workspace/a.txt' }) };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        controller.abort(new Error('plugin disposed'));
      },
      textStop('{"outcome":"allow"}'),
    ],
  });
  const started = [];
  const { reviewer, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding({ approvalId: 'a1' }), { cfg, signal: controller.signal, onModelCall: (info) => started.push(info) });
  assert.equal(llm.calls.length, 1, '停用后停在两轮之间：没有第二次实际调用');
  assert.equal(started.length, 1);
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.cancelled, true);
  assert.ok(verdict.streamExit === undefined || verdict.streamExit.status !== 'unconfirmed', '第一轮已确认结束，没有在等的调用，不构成残留');
});

// ── 接收方绑定、推理强度来源与逐次 prepared 调用 ─────────────────────────────

test('审查器：prepareCall 只传接收方，自动强度由宿主决定，显式与不支持档位如实记录来源', async () => {
  const adapterInfo = { ...info(), reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } };
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}')], modelInfo: adapterInfo });
  const prepareConfigs = [];
  const originalPrepare = llm.prepareCall;
  llm.prepareCall = async (callConfig, signal, configure) => {
    prepareConfigs.push({ ...callConfig });
    return originalPrepare(callConfig, signal, configure);
  };
  const { reviewer, cfg } = makeReviewer({ llm });

  // 自动：不向 DSH 指定强度，也不传温度或生成上限；宿主物化适配器默认时记录来源而不是当成 low。
  const automatic = await reviewer.review(binding({ approvalId: 'a-auto' }), { cfg, signal: new AbortController().signal });
  assert.equal(automatic.kind, 'model-allow', JSON.stringify(automatic));
  assert.deepEqual(prepareConfigs[0], { provider: 'p', model: 'reviewer' }, 'prepareCall 只提交接收方，不提交插件选择的参数');
  const autoCall = llm.calls[0];
  assert.equal(autoCall.reasoningEffort, 'high', '实际发送使用宿主物化的适配器默认强度');
  assert.equal(autoCall.maxTokens, 2048, '回复上限由宿主 prepareCall 物化');
  assert.equal(Object.hasOwn(autoCall, 'temperature'), false, '插件不传 temperature');
  assert.equal(automatic.attempts[0].request.selectedEffort, 'none');
  assert.equal(automatic.attempts[0].request.requestedEffort, null);
  assert.equal(automatic.attempts[0].request.reasoningEffort, 'high');
  assert.equal(automatic.attempts[0].request.reasoningEffortSource, 'adapter-default');
  assert.equal(automatic.attempts[0].request.reasoningEffortRequested, null);
  assert.equal(automatic.attempts[0].request.reasoningEffortUnsupported, false);
  assert.deepEqual(automatic.attempts[0].request.adapterDefaults, { reasoningEffort: true, maxTokens: true });
  assert.equal(automatic.attempts[0].request.maxTokensSource, 'adapter-default');
  assert.match(autoCall.system, /PowerShell variable names are case-insensitive/u, '配置不含旧 interpreterHints 开关时也始终追加解释器提醒');

  // 显式支持：按原值交给宿主，来源记为 explicit，不套用执行助手强度。
  const explicitRoute = { provider: 'p', model: 'reviewer', effort: 'low', effortRequested: 'low', layer: 'session' };
  const explicit = await reviewer.review(binding({ approvalId: 'a-explicit' }), { cfg, signal: new AbortController().signal, route: explicitRoute });
  assert.equal(explicit.kind, 'model-allow', JSON.stringify(explicit));
  assert.deepEqual(prepareConfigs[1], { provider: 'p', model: 'reviewer' });
  assert.equal(llm.calls[1].reasoningEffort, 'low');
  assert.equal(explicit.attempts[0].request.reasoningEffortSource, 'explicit');
  assert.equal(explicit.attempts[0].request.reasoningEffortRequested, 'low');
  assert.equal(explicit.attempts[0].request.reasoningEffortUnsupported, false);
  assert.deepEqual(explicit.attempts[0].request.adapterDefaults, { maxTokens: true });
  assert.equal(Object.hasOwn(llm.calls[1], 'temperature'), false);

  // 显式不支持：不把不支持的档位交给宿主；仍发宿主决定的值，并记录要求过但未采用。
  const unsupportedRoute = { provider: 'p', model: 'reviewer', effort: 'none', effortRequested: 'extreme', layer: 'session' };
  const unsupported = await reviewer.review(binding({ approvalId: 'a-unsupported' }), { cfg, signal: new AbortController().signal, route: unsupportedRoute });
  assert.equal(unsupported.kind, 'model-allow', JSON.stringify(unsupported));
  assert.deepEqual(prepareConfigs[2], { provider: 'p', model: 'reviewer' });
  assert.equal(llm.calls[2].reasoningEffort, 'high', '不提出不支持的档位，由宿主按适配器默认物化');
  assert.equal(unsupported.attempts[0].request.selectedEffort, 'none');
  assert.equal(unsupported.attempts[0].request.requestedEffort, 'extreme');
  assert.equal(unsupported.attempts[0].request.reasoningEffortRequested, 'extreme');
  assert.equal(unsupported.attempts[0].request.reasoningEffortUnsupported, true);
  assert.equal(unsupported.attempts[0].request.reasoningEffortSource, 'adapter-default');
});

test('审查器：工具轮与重试每次实际请求都取得新的 prepared 句柄，不传插件专用参数，旧配置字段被忽略', async () => {
  // 工具轮：装配前准备一次并由首次请求消费，工具轮后再准备一次新句柄。
  const toolLlm = fakeLlm({ streams: [toolCallRound('t1', 'C:/workspace/a.txt'), textStop('{"outcome":"allow"}')] });
  let toolPrepares = 0;
  const toolPrepare = toolLlm.prepareCall;
  toolLlm.prepareCall = async (...args) => {
    toolPrepares += 1;
    return toolPrepare(...args);
  };
  const legacyCfg = config({ reviewer: { ...baseReviewer, maxTokens: 9999, temperature: 0.2, interpreterHints: false } });
  const tool = makeReviewer({ llm: toolLlm, cfg: legacyCfg });
  const toolVerdict = await tool.reviewer.review(binding({ approvalId: 'a-tools' }), { cfg: tool.cfg, signal: new AbortController().signal });
  assert.equal(toolVerdict.kind, 'model-allow', JSON.stringify(toolVerdict));
  assert.equal(toolPrepares, 2, '两次实际请求各调用一次 prepareCall');
  assert.equal(toolLlm.calls.length, 2, '一次性 prepared 句柄若被复用会抛 INVALID_PREPARED_CALL，这里必须两次都成功');
  for (const call of toolLlm.calls) {
    assert.equal(call.maxTokens, 2048, '旧 reviewer.maxTokens 不覆盖宿主物化的默认上限');
    assert.equal(Object.hasOwn(call, 'temperature'), false, '旧 reviewer.temperature 不再发送');
    assert.match(call.system, /PowerShell variable names are case-insensitive/u, '旧 interpreterHints=false 不再关闭解释器提醒');
  }

  // 重试：首轮空回复后第二次尝试重新准备接收方，而不是复用首轮句柄。
  const retryLlm = fakeLlm({
    streams: [
      [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  let retryPrepares = 0;
  const retryPrepare = retryLlm.prepareCall;
  retryLlm.prepareCall = async (...args) => {
    retryPrepares += 1;
    return retryPrepare(...args);
  };
  const retry = makeReviewer({ llm: retryLlm });
  const retryVerdict = await retry.reviewer.review(binding({ approvalId: 'a-retry' }), { cfg: retry.cfg, signal: new AbortController().signal });
  assert.equal(retryVerdict.kind, 'model-allow', JSON.stringify(retryVerdict));
  assert.equal(retryPrepares, 2);
  assert.equal(retryLlm.calls.length, 2);
  assert.equal(retryVerdict.attempts.length, 2);
  assert.deepEqual(retryVerdict.attempts.map((attempt) => attempt.request.reasoningEffortSource), ['unset', 'unset']);
  assert.deepEqual(retryVerdict.attempts.map((attempt) => attempt.request.maxTokensSource), ['adapter-default', 'adapter-default']);
});

test('审查器：接收方只绑定 provider/model——代次与元数据变化不中断，仅目标路由变化才失败并保留已发出事实', async () => {
  // 跨会话/目录/语言/登录导致的代次、注册、元数据变化不再中断在途审批（design §5.4）。
  let epoch = 0;
  let modelName = 'reviewer';
  const llm = fakeLlm({
    modelInfo: () => ({ ...info(), name: modelName }),
    streams: [
      async function* () {
        for (const chunk of toolCallRound('t1', 'C:/workspace/a.txt')) yield chunk;
        epoch = 1;
        modelName = 'reviewer-renamed';
        llm.retryPolicy = {};
      },
      textStop('{"outcome":"allow"}'),
    ],
  });
  const review = makeReviewer({ llm, deps: { receiverEpoch: () => epoch } });
  const verdict = await review.reviewer.review(binding({ approvalId: 'a-epoch-ignored' }), {
    cfg: review.cfg,
    signal: new AbortController().signal,
    onStage: (stage) => {
      if (stage === 'reviewing') epoch = 1;
    },
  });
  assert.equal(verdict.kind, 'model-allow', '代次/注册/元数据变化不打断当前路由的审查');
  assert.equal(llm.calls.length, 2, '工具轮后继续使用同一路由');
  assert.equal(verdict.modelCalls, 2);
  assert.equal(verdict.attempts.length, 1);

  // 只有当前请求绑定的实际路由（prepare 返回 provider/model）与绑定不一致时才停止后续调用。
  const routeLlm = fakeLlm({
    streams: [toolCallRound('t1', 'C:/workspace/a.txt'), textStop('{"outcome":"allow"}')],
  });
  let routePrepareCalls = 0;
  const routePrepare = routeLlm.prepareCall;
  routeLlm.prepareCall = async (callConfig, signal, configure) => {
    routePrepareCalls += 1;
    const prepared = await routePrepare(callConfig, signal, configure);
    if (routePrepareCalls !== 2) return prepared;
    return Object.freeze({ ...prepared, config: Object.freeze({ ...prepared.config, model: 'other-model' }) });
  };
  const routeReview = makeReviewer({ llm: routeLlm });
  const routeVerdict = await routeReview.reviewer.review(binding({ approvalId: 'a-route' }), { cfg: routeReview.cfg, signal: new AbortController().signal });
  assert.equal(routeVerdict.kind, 'failure');
  assert.equal(routeVerdict.failureCode, 'receiver-route-changed');
  assert.equal(routeLlm.calls.length, 1, '路由变化后不再发送第二轮');
  assert.equal(routeVerdict.modelCalls, 1, '已发出 1 次请求的事实保留');
  assert.equal(routeVerdict.failureCategory, undefined, '路由变化不伪装成模型拒绝');
  assert.match(String(routeVerdict.reason), /the model route bound to this request changed/u);
});

test('审查器：429 无 Retry-After 做 2 秒→5 秒短退避并释放/重取全局与路由位，成功不消耗外层 attempt', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'TOO_MANY_REQUESTS', status: 429 } } }],
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const records = [];
  const { reviewer } = makeReviewer({ llm, records, cfg: config({ reviewer: { timeoutMs: 60000 } }) });
  const events = [];
  const calls = [];
  const started = Date.now();
  const verdict = await reviewer.review(binding({ approvalId: 'a-429' }), {
    cfg: config({ reviewer: { timeoutMs: 60000 } }),
    signal: new AbortController().signal,
    yieldSlotForRateLimit: () => { events.push('yield'); return true; },
    resumeSlotAfterRateLimit: async () => { events.push('resume'); return { ok: true }; },
    onModelCall: (info) => calls.push(info.callSeq),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.ok(Date.now() - started >= 7000, '两次短退避共等待约 7 秒');
  assert.deepEqual(events, ['yield', 'resume', 'yield', 'resume'], '每次退避都释放并重取全局/路由位');
  assert.equal(llm.calls.length, 3);
  assert.equal(verdict.modelCalls, 3, '总调用次数含两次退避重试');
  assert.equal(verdict.attempts.length, 1, '短退避不消耗外层 attempt');
  assert.equal(verdict.rateLimitRetries, 2);
  assert.equal(verdict.rateLimitWaitMs, 7000);
  assert.deepEqual(calls, [1, 2, 3], '每次实际发起各占一个调用号');
  assert.equal(records[0].rateLimitRetries, 2);
  assert.equal(records[0].rateLimitWaitMs, 7000);
});

test('审查器：429 短退避耗尽返回 provider-rate-limited，文案按实际退避次数（0/1/2 次）', async () => {
  const limited = [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } }];
  // 0 次：等待前余量检查即不足（默认 10 秒 < 2 秒 + 10 秒），不等待、不写“已重试”。
  const zeroLlm = fakeLlm({ streams: [limited] });
  const zero = await makeReviewer({ llm: zeroLlm, cfg: config({ language: { agent: 'zh' } }) }).reviewer.review(binding({ approvalId: 'a-0' }), {
    cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal,
  });
  assert.equal(zero.kind, 'failure');
  assert.equal(zero.failureCode, 'provider-rate-limited');
  assert.equal(zero.failureCategory, 'rate-limit');
  assert.equal(zero.rateLimitRetries, 0);
  assert.equal(zero.modelCalls, 1);
  assert.equal(zero.attempts.length, 1);
  assert.match(zero.reason, /剩余审查时间不足以等待/u);
  assert.doesNotMatch(zero.reason, /短退避重试|已重试/u);
  assert.equal(zeroLlm.calls.length, 1);

  // 1 次：2 秒退避后余量不足以再做 5 秒退避（15 秒总时限）。
  const oneLlm = fakeLlm({ streams: [limited, limited] });
  const one = await makeReviewer({ llm: oneLlm, cfg: config({ reviewer: { timeoutMs: 15500 }, language: { agent: 'zh' } }) }).reviewer.review(binding({ approvalId: 'a-1' }), {
    cfg: config({ reviewer: { timeoutMs: 15500 }, language: { agent: 'zh' } }), signal: new AbortController().signal,
  });
  assert.equal(one.failureCode, 'provider-rate-limited');
  assert.equal(one.rateLimitRetries, 1);
  assert.equal(one.rateLimitWaitMs, 2000);
  assert.equal(one.modelCalls, 2);
  assert.equal(one.attempts.length, 1);
  assert.match(one.reason, /短退避重试 1 次后仍不可用/u);

  // 2 次：2 秒 + 5 秒后第三次仍限流，耗尽以统一失败码结束。
  const twoLlm = fakeLlm({ streams: [limited, limited, limited] });
  const twoCfg = config({ reviewer: { timeoutMs: 60000 }, language: { agent: 'en' } });
  const two = await makeReviewer({ llm: twoLlm, cfg: twoCfg }).reviewer.review(binding({ approvalId: 'a-2' }), { cfg: twoCfg, signal: new AbortController().signal });
  assert.equal(two.kind, 'failure');
  assert.equal(two.failureCode, 'provider-rate-limited');
  assert.equal(two.failureCategory, 'rate-limit');
  assert.equal(two.rateLimitRetries, 2);
  assert.equal(two.rateLimitWaitMs, 7000);
  assert.equal(two.modelCalls, 3);
  assert.equal(two.attempts.length, 1);
  assert.match(two.reason, /rate-limited the review even after short backoff retries/u);
  assert.equal(twoLlm.calls.length, 3);
});

test('审查器：退避后重取全局/路由位失败的映射（超时/取消/熔断/本地并发位等待）', async () => {
  const limited = [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } }];
  for (const [reason, expected] of [
    ['review-budget', { kind: 'timeout', failureCode: 'timeout' }],
    ['cancelled', { kind: 'failure', failureCode: 'cancelled', cancelled: true }],
    ['route-suspended', { kind: 'failure', failureCode: 'model-capacity-wait' }],
    ['queue-timeout', { kind: 'failure', failureCode: 'model-capacity-wait', failureCategory: 'queue-timeout' }],
  ]) {
    const llm = fakeLlm({ streams: [limited, textStop('{"outcome":"allow"}')] });
    const cfg = config({ reviewer: { timeoutMs: 60000 }, language: { agent: 'zh' } });
    const events = [];
    const verdict = await makeReviewer({ llm, cfg }).reviewer.review(binding({ approvalId: `a-resume-${reason}` }), {
      cfg,
      signal: new AbortController().signal,
      yieldSlotForRateLimit: () => { events.push('yield'); return true; },
      resumeSlotAfterRateLimit: async () => { events.push('resume'); return { ok: false, reason }; },
    });
    assert.equal(events.join(','), 'yield,resume', reason);
    assert.equal(verdict.kind, expected.kind, reason);
    assert.equal(verdict.failureCode, expected.failureCode, reason);
    if (expected.failureCategory !== undefined) assert.equal(verdict.failureCategory, expected.failureCategory, reason);
    if (expected.cancelled === true) assert.equal(verdict.cancelled, true, reason);
    assert.equal(llm.calls.length, 1, `${reason}: 未取得槽位不再发起模型请求`);
    assert.equal(verdict.rateLimitRetries, 1, `${reason}: 已实际退避 1 次`);
    if (reason === 'route-suspended') assert.match(verdict.reason, /审查路由已熔断/u);
    if (reason === 'queue-timeout') assert.match(verdict.reason, /本地并发位/u);
  }
});

test('计数口径：modelCalls 为实际调用总数（含工具续推），attempts/formatRepairs/rateLimitRetries 独立计数', async () => {
  const llm = fakeLlm({ streams: [toolCallRound('t1', 'C:/workspace/a.txt'), textStop('{"outcome":"allow"}')] });
  const records = [];
  const { reviewer, cfg } = makeReviewer({ llm, records });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(verdict.modelCalls, 2, '首发 + 工具续推轮都计入实际调用');
  assert.equal(verdict.attempts.length, 1, '工具轮不单独算外层尝试');
  assert.equal(verdict.formatRepairs, 0);
  assert.equal(verdict.rateLimitRetries, 0);
  assert.equal(verdict.rateLimitWaitMs, 0);
  assert.deepEqual(records[0].parseCodes ?? [], []);
});
