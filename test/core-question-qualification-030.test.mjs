// test/core-question-qualification-030.test.mjs — WP-030：问答答复来源资格的真实观察路径、恢复与缺口。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createQuestionSourceIndex } from '../lib/core/question-source-index.js';
import { createQuestionQualification } from '../lib/core/question-qualification.js';
import { FOREGROUND_CHANNEL, LATE_REPLY_CHANNEL, OWNER_PRINCIPAL } from '../lib/core/question-channels.js';
import { createGate } from '../lib/gate.js';
import { createConfigGate, Config } from '../lib/index.js';
import { answerDigestOf, classifyEvent, questionDigestOf, sourceContext } from '../lib/core/sources.js';

const QUESTIONS = [{ id: 'q1', question: 'May I delete the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
const QUESTIONS2 = [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }];
const ANSWERS = [{ id: 'q1', selected: ['Yes'] }];
const ANSWERS_NO = [{ id: 'q1', selected: ['No'] }];
const HOST = '0.3.0-rc.2';

function tempRoot() {
  const base = join(process.cwd(), '.local');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'test-question-'));
}

function sessionOf(id = 's1', extra = {}) {
  return {
    id,
    header: { id, createdAt: 1, origin: 'main', parentSession: undefined, isSeeded: false, cwd: 'W:/work', ...extra },
  };
}

function agentOf(session) {
  return { id: `agent-${session.id}`, session, inbox: { nextTurn: [], nextStep: [] } };
}

function loaderEntry(name, inject = '') {
  const full = name.startsWith('@') ? name : `@deepseek-ai/${name}`;
  const runtimeName = full.replace(/^@deepseek-ai\/dsh-/u, '').replace(/^@deepseek-ai\//u, '');
  const injectMap = typeof inject === 'string' && inject.length > 0 ? { [inject]: {} } : {};
  return { options: { id: runtimeName, name: full }, fiber: { state: 2, inject: injectMap, runtime: { name: runtimeName } } };
}

/**
 * 真实宿主装载条目形状（cordis-plugin-loader Entry）：配置文件模块名在 `options.name`，
 * 插件导出的运行名在 `fiber.runtime.name`。两者通常不同（认证组件包
 * `@deepseek-ai/dsh-host-authentication-token` 的运行名是 `host-authentication-token`）。
 */
function realLoaderEntry(packageName, inject = '') {
  const runtimeName = packageName.replace(/^@deepseek-ai\/dsh-/u, '');
  const injectMap = typeof inject === 'string' && inject.length > 0 ? { [inject]: {} } : {};
  return { options: { id: runtimeName, name: packageName }, fiber: { state: 2, inject: injectMap, runtime: { name: runtimeName } } };
}

function defaultEntries() {
  return [
    loaderEntry('dsh-client-connection', 'connection'),
    loaderEntry('dsh-host-authentication-token', 'connection.authentication'),
    loaderEntry('dsh-client-remote-connection', 'connection.authentication'),
    loaderEntry('dsh-api-remotes'),
    loaderEntry('dsh-api-gateway'),
  ];
}

function baseServices(extra = {}) {
  const connection = {
    createSharedFetchHandler: () => () => {},
    authentication: { authenticate: () => ({ principal: { kind: 'owner' } }) },
  };
  return {
    connection,
    'connection.authentication': connection.authentication,
    typertGateway: {},
    userQuestions: {},
    agents: { get: () => undefined },
    ...extra,
  };
}

function createTestLedger() {
  const map = new Map();
  const key = (sessionId, kind, callId) => `${sessionId}|${kind}:${callId}`;
  return {
    recordQualification(sessionId, record) {
      if (!sessionId || !record || !record.kind || !record.callId) return false;
      map.set(key(sessionId, record.kind, record.callId), Object.freeze({ ...record, sessionId }));
      return true;
    },
    qualificationOf(sessionId, kind, callId) { return map.get(key(sessionId, kind, callId)); },
    revokeQualification(sessionId, kind, callId) { return map.delete(key(sessionId, kind, callId)); },
    all: (sessionId) => [...map.values()].filter(record => sessionId === undefined || record.sessionId === sessionId),
    size: () => map.size,
  };
}

function makeProducer(options = {}) {
  const state = {
    scope: options.scope ?? true,
    entries: options.entries ?? defaultEntries(),
    services: baseServices(options.services),
    agents: new Map(),
  };
  if (options.liveAgents !== undefined) for (const agent of options.liveAgents) state.agents.set(agent.id, agent);
  const ledger = options.ledger ?? createTestLedger();
  const index = options.index;
  const producer = createQuestionQualification({
    accepting: options.accepting ?? (() => true),
    services: (name) => {
      if (name === 'loader') return options.loader ?? { entries: () => state.entries };
      if (name === 'agents') return { get: (id) => state.agents.get(id) };
      return state.services[name];
    },
    intake: () => options.ledger ?? ledger,
    index,
    hostVersion: options.hostVersion ?? HOST,
    inScope: options.inScope ?? (() => state.scope),
    isLiveAgent: (agent) => state.agents.get(agent?.id) === agent,
    now: options.now ?? (() => 1000),
  });
  return { producer, ledger, state };
}

function callEvent(seq, callId, questions, extra = {}) {
  return {
    type: 'tool/call', seq, time: seq,
    data: { turn: 1, step: 1, callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }), ...extra },
  };
}

function pendingResultEvent(seq, callId, extra = {}) {
  const payload = { pending: true, callId };
  return {
    type: 'tool/result', seq, time: seq, surfaceOp: 'append',
    data: {
      turn: 1, step: 1, message: {
        id: extra.messageId ?? 'pending-msg', role: 'tool', toolCallId: callId,
        source: { kind: 'tool', callId }, isError: false,
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
    },
    ...(extra.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: extra.sourceEventSeqs }),
  };
}

function resultEvent(seq, callId, options = {}) {
  const answers = options.answers ?? ANSWERS;
  const payload = options.payload ?? { answers };
  const message = {
    id: options.messageId ?? 'result-msg', role: 'tool', toolCallId: callId,
    source: { kind: 'tool', callId }, isError: options.isError ?? false,
    content: [{ type: 'text', text: typeof options.text === 'string' ? options.text : JSON.stringify(payload) }],
  };
  return {
    type: 'tool/result', seq, time: seq, surfaceOp: 'append',
    data: { turn: 1, step: 1, message, ...(options.error === undefined ? {} : { error: options.error }) },
    ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
  };
}

function replyMessage(callId, questions, answers, options = {}) {
  return {
    id: options.id ?? 'reply-msg',
    role: 'user',
    source: { kind: 'user-question-reply', callId, outcome: 'answered' },
    content: [{
      type: 'text',
      text: typeof options.text === 'string' ? options.text : JSON.stringify({
        kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, questions, answers,
      }),
    }],
  };
}

function spliceEvent(seq, target, start, removedCount, inserted, outcome) {
  return {
    type: 'agent/inbox/spliced', seq, time: seq,
    data: {
      target, start, removedCount, inserted,
      ...(outcome === undefined ? {} : { outcome }),
    },
  };
}

function userMessageEvent(seq, message, options = {}) {
  return { type: 'user/message', seq, time: seq, surfaceOp: options.surfaceOp ?? 'append', data: message };
}

function convertQuestions(questions) {
  return questions.map(question => ({
    id: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.options === undefined ? {} : { options: question.options }),
    ...(question.multi_select === undefined ? {} : { multiSelect: question.multi_select }),
  }));
}

function execOf(callId, agent, questions, extra = {}) {
  return {
    token: extra.token ?? Symbol(callId), callId, rootCallId: extra.rootCallId ?? 'root-call',
    name: 'ask_user_question', arguments: { questions }, agent, signal: { aborted: false },
    ...(extra.parent === undefined ? {} : { parent: extra.parent }),
  };
}

function toolsResult(content, isError = false) {
  return { content: [{ type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content) }], isError };
}

async function driveForeground(producer, state, session, agent, options = {}) {
  const callId = options.callId ?? 'c1';
  const callSeq = options.callSeq ?? 1;
  const resultSeq = options.resultSeq ?? 2;
  const toolQuestions = options.toolQuestions ?? QUESTIONS;
  const requestQuestions = options.requestQuestions ?? convertQuestions(toolQuestions);
  const answers = options.answers ?? ANSWERS;
  state.agents.set(agent.id, agent);
  const call = callEvent(callSeq, callId, toolQuestions, options.callExtra);
  producer.onSessionEvent(session, call);
  const exec = execOf(callId, agent, toolQuestions, options.execExtra);
  const request = {
    questions: requestQuestions, agent,
    ...(options.wait === false ? {} : { wait: { callId: options.waitCallId ?? callId, timed: true } }),
  };
  const answer = options.requestAnswers ?? { answers };
  const requestResult = await producer.onExecute(exec, () =>
    producer.onUserQuestionRequest(request, async () => answer));
  if (requestResult !== answer) throw new Error('request answer was not passed through unchanged');
  producer.onToolResult(exec, options.toolsResult ?? toolsResult({ answers: options.toolsAnswers ?? answers }, options.toolsIsError ?? false));
  producer.onSessionEvent(session, options.resultEvent ?? resultEvent(resultSeq, callId, {
    messageId: options.messageId ?? 'result-msg',
    answers, payload: options.committedPayload,
    text: options.committedText,
    error: options.committedError,
    isError: options.committedIsError,
    sourceEventSeqs: options.sourceEventSeqs,
  }));
  return { exec, request };
}

async function driveLate(producer, state, session, agent, options = {}) {
  const callId = options.callId ?? 'c1';
  const toolQuestions = options.toolQuestions ?? QUESTIONS;
  const message = options.message ?? replyMessage(callId, convertQuestions(toolQuestions), options.answers ?? ANSWERS, { id: options.messageId ?? 'reply-msg' });
  state.agents.set(agent.id, agent);
  producer.onSessionEvent(session, callEvent(options.callSeq ?? 1, callId, toolQuestions));
  producer.onSessionEvent(session, pendingResultEvent(options.pendingSeq ?? 2, callId, {
    sourceEventSeqs: [options.callSeq ?? 1], messageId: options.pendingMessageId ?? 'pending-msg',
  }));
  const enqueueSeq = options.enqueueSeq ?? 3;
  const request = { method: 'POST', url: '/api/userQuestions/answer' };
  const next = options.asyncNext === true
    ? async () => {
      await new Promise(resolve => setImmediate(resolve));
      producer.onSessionEvent(session, spliceEvent(enqueueSeq, 'next-turn', 0, 0, [message]));
      return 'ok';
    }
    : async () => {
      producer.onSessionEvent(session, spliceEvent(enqueueSeq, 'next-turn', 0, 0, [message]));
      return 'ok';
    };
  await producer.onConnectionRequest(request, {}, next);
  if (options.claim !== false) {
    const claimSeq = enqueueSeq + (options.preTurnExtra ? 1 : 0);
    producer.onSessionEvent(session, spliceEvent(claimSeq, 'next-turn', 0, 1, []));
  }
  const turnSeq = options.turnSeq ?? enqueueSeq + (options.preTurnExtra ? 2 : 1);
  producer.onSessionEvent(session, userMessageEvent(turnSeq, message, { surfaceOp: options.surfaceOp ?? 'append' }));
  return { message, enqueueSeq, turnSeq };
}

function observationOf(session, events, options = {}) {
  const cut = options.cut ?? events.at(-1)?.seq ?? -1;
  const filtered = events.filter(event => event.seq <= cut);
  const observation = {
    header: session.header,
    inheritedEventCount: 0,
    cursor: Math.max(-1, ...events.map(event => event.seq)),
    persistedEventCount: events.length,
    events,
    data: {
      readEvents: (from, toExclusive) => Promise.resolve(events.filter(event => event.seq >= from && event.seq < toExclusive)),
    },
    ...(options.projections === undefined ? {} : { projections: options.projections }),
    [Symbol.dispose]() { observation.disposed = true; },
    disposed: false,
  };
  observation.dispose = () => { observation.disposed = true; };
  return { observation, events: filtered };
}

function snapshotOf(sessionId, cut, qualifications = []) {
  return { sessionId, throughSeq: cut, ancestors: [], root: undefined, questionQualifications: qualifications };
}

function recoveryEnv({ session, events, projection, entries = defaultEntries(), services = {} }) {
  const observations = [];
  const env = {
    observations,
    services: {
      ...baseServices(services),
      sessionQuery: {
        observeSession: async (id, options) => {
          assert.equal(id, session.id);
          const { observation } = observationOf(session, events, { projections: projection });
          observations.push({ options, observation });
          return observation;
        },
      },
    },
    loader: { entries: () => entries },
  };
  return env;
}

// ── 前台工具结果 ─────────────────────────────────────────────────────────

test('前台答复：官方字段转换、返回、tools/result 与已提交 tool/result 一致才登记 foreground；旧工具无 wait.callId 仍可核实', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  const { producer, ledger, state } = makeProducer();
  const toolQuestions = [{ id: 'q1', question: 'Which?', multi_select: true, options: [{ label: 'A' }, { label: 'B' }] }];
  const requestQuestions = convertQuestions(toolQuestions);
  const answers = [{ id: 'q1', selected: ['A', 'B'] }];
  await driveForeground(producer, state, session, agent, {
    toolQuestions, requestQuestions, answers, wait: false,
    messageId: 'tool-msg-1',
  });
  const record = ledger.qualificationOf('s1', 'foreground', 'c1');
  assert.equal(record?.verified, true, JSON.stringify(record));
  assert.equal(record.kind, 'foreground');
  assert.equal(record.channel, FOREGROUND_CHANNEL);
  assert.equal(record.principal, OWNER_PRINCIPAL);
  assert.equal(record.consumedTurn, undefined, '非迟答记录不带 consumedTurn');
  assert.equal(record.questionSeq, 1);
  assert.equal(record.answerSeq, 2);
  assert.equal(record.messageId, 'tool-msg-1');
  assert.equal(record.questionDigest, questionDigestOf(requestQuestions));
  assert.equal(record.answerDigest, answerDigestOf(answers));

  // 同一调用后来又提交一份不同答复：旧资格被替换，登记答复绑定缺口，不能继续升级。
  producer.onSessionEvent(session, resultEvent(3, 'c1', { answers: ANSWERS_NO, messageId: 'result-msg-2' }));
  assert.equal(ledger.qualificationOf('s1', 'foreground', 'c1')?.verified, false);
  assert.equal(ledger.qualificationOf('s1', 'foreground', 'c1')?.gap, 'answer-binding-mismatch');

  // 工具参数与请求字段转换不一致：伪造题目被拒并登记题目版本缺口。
  const forged = makeProducer();
  forged.state.agents.set(agent.id, agent);
  const badTool = [{ id: 'q1', question: 'May I delete the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  await driveForeground(forged.producer, forged.state, session, agent, {
    callId: 'c-forge', toolQuestions: badTool, requestQuestions: QUESTIONS2,
  });
  assert.equal(forged.ledger.qualificationOf('s1', 'foreground', 'c-forge')?.verified, false);
  assert.equal(forged.ledger.qualificationOf('s1', 'foreground', 'c-forge')?.gap, 'question-version-mismatch');

  // 请求返回值与已提交结果不一致。
  const mismatch = makeProducer();
  await driveForeground(mismatch.producer, mismatch.state, session, agent, {
    callId: 'c-return', requestAnswers: { answers: ANSWERS_NO }, answers: ANSWERS,
  });
  assert.equal(mismatch.ledger.qualificationOf('s1', 'foreground', 'c-return')?.verified, false);
  assert.equal(mismatch.ledger.qualificationOf('s1', 'foreground', 'c-return')?.gap, 'answer-binding-mismatch');

  // tools/result 与已提交结果不一致（含过长预览只看前缀）。
  const preview = makeProducer();
  await driveForeground(preview.producer, preview.state, session, agent, {
    callId: 'c-preview', toolsResult: toolsResult('[{"type":"text","text":"{\\"answers\\":...preview"}'), answers: ANSWERS,
  });
  assert.equal(preview.ledger.qualificationOf('s1', 'foreground', 'c-preview')?.verified, false);
  assert.equal(preview.ledger.qualificationOf('s1', 'foreground', 'c-preview')?.gap, 'answer-binding-mismatch');
});

test('前台答复：同一次调用出现多个请求观察或没有原始终端观察时不凭其中一份升级', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  const { producer, ledger, state } = makeProducer();
  state.agents.set(agent.id, agent);
  producer.onSessionEvent(session, callEvent(1, 'c-multi', QUESTIONS));
  const first = execOf('c-multi', agent, QUESTIONS);
  const second = execOf('c-multi', agent, QUESTIONS);
  const request = { questions: QUESTIONS, agent, wait: { callId: 'c-multi', timed: true } };
  await producer.onExecute(first, () => producer.onUserQuestionRequest(request, async () => ({ answers: ANSWERS })));
  await producer.onExecute(second, () => producer.onUserQuestionRequest(request, async () => ({ answers: ANSWERS })));
  producer.onToolResult(first, toolsResult({ answers: ANSWERS }));
  producer.onSessionEvent(session, resultEvent(2, 'c-multi', { answers: ANSWERS, messageId: 'm-multi' }));
  assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-multi')?.verified, false, '多个观察不能合成一份执行证据');
  assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-multi')?.gap, 'question-reply-unverified');

  const missing = makeProducer();
  missing.state.agents.set(agent.id, agent);
  missing.producer.onSessionEvent(session, callEvent(1, 'c-missing', QUESTIONS));
  missing.producer.onSessionEvent(session, resultEvent(2, 'c-missing', { answers: ANSWERS, messageId: 'm-missing' }));
  assert.equal(missing.ledger.qualificationOf('s1', 'foreground', 'c-missing')?.verified, false);
  assert.equal(missing.ledger.qualificationOf('s1', 'foreground', 'c-missing')?.gap, 'question-reply-unverified');
});

test('前台答复：待答、失败、取消、空答复、修复结果与不匹配答复都不登记为已核实；缺渠道/本机应答者不升级', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  // 待答：结果内容为 pending。
  const pending = makeProducer();
  pending.state.agents.set(agent.id, agent);
  pending.producer.onSessionEvent(session, callEvent(1, 'c1', QUESTIONS));
  const execPending = execOf('c1', agent, QUESTIONS);
  await pending.producer.onExecute(execPending, () =>
    pending.producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: 'c1', timed: true } }, async () => ({ pending: true, callId: 'c1' })));
  pending.producer.onToolResult(execPending, toolsResult({ pending: true, callId: 'c1' }));
  pending.producer.onSessionEvent(session, resultEvent(2, 'c1', { payload: { pending: true, callId: 'c1' } }));
  assert.equal(pending.ledger.qualificationOf('s1', 'foreground', 'c1'), undefined, '待答不登记');

  // 请求返回值自称待答却夹带答复，或夹带修复消息：不登记为已核实。
  const contradictory = makeProducer();
  contradictory.state.agents.set(agent.id, agent);
  contradictory.producer.onSessionEvent(session, callEvent(1, 'c-pending-answers', QUESTIONS));
  const execContradictory = execOf('c-pending-answers', agent, QUESTIONS);
  await contradictory.producer.onExecute(execContradictory, () =>
    contradictory.producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: 'c-pending-answers', timed: true } },
      async () => ({ pending: true, answers: ANSWERS })));
  contradictory.producer.onToolResult(execContradictory, toolsResult({ answers: ANSWERS }));
  contradictory.producer.onSessionEvent(session, resultEvent(2, 'c-pending-answers', { answers: ANSWERS }));
  assert.equal(contradictory.ledger.qualificationOf('s1', 'foreground', 'c-pending-answers')?.verified, false);
  assert.equal(contradictory.ledger.qualificationOf('s1', 'foreground', 'c-pending-answers')?.gap, 'answer-binding-mismatch');

  const repairedReturn = makeProducer();
  repairedReturn.state.agents.set(agent.id, agent);
  repairedReturn.producer.onSessionEvent(session, callEvent(1, 'c-return-repair', QUESTIONS));
  const execReturnRepair = execOf('c-return-repair', agent, QUESTIONS);
  await repairedReturn.producer.onExecute(execReturnRepair, () =>
    repairedReturn.producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: 'c-return-repair', timed: true } },
      async () => ({ answers: ANSWERS, message: 'synthesized repair' })));
  repairedReturn.producer.onToolResult(execReturnRepair, toolsResult({ answers: ANSWERS }));
  repairedReturn.producer.onSessionEvent(session, resultEvent(2, 'c-return-repair', { answers: ANSWERS }));
  assert.equal(repairedReturn.ledger.qualificationOf('s1', 'foreground', 'c-return-repair')?.verified, false);
  assert.equal(repairedReturn.ledger.qualificationOf('s1', 'foreground', 'c-return-repair')?.gap, 'answer-binding-mismatch');

  // 失败结果（isError）。
  const failed = makeProducer();
  await driveForeground(failed.producer, failed.state, session, agent, {
    callId: 'c-fail', committedIsError: true, toolsIsError: true,
  });
  assert.equal(failed.ledger.qualificationOf('s1', 'foreground', 'c-fail')?.verified !== true, true);

  // 合成修复结果（TOOL_OUTCOME_UNKNOWN）既不是已答，也不覆盖后续答复。
  const repaired = makeProducer();
  repaired.state.agents.set(agent.id, agent);
  repaired.producer.onSessionEvent(session, callEvent(1, 'c-repair', QUESTIONS));
  const execRepair = execOf('c-repair', agent, QUESTIONS);
  await repaired.producer.onExecute(execRepair, () =>
    repaired.producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: 'c-repair', timed: true } }, async () => ({ answers: ANSWERS })));
  repaired.producer.onToolResult(execRepair, toolsResult(ANSWERS));
  repaired.producer.onSessionEvent(session, resultEvent(2, 'c-repair', { error: { code: 'TOOL_OUTCOME_UNKNOWN' }, isError: true, payload: {} }));
  assert.equal(repaired.ledger.qualificationOf('s1', 'foreground', 'c-repair'), undefined, '合成修复不是已答');

  // 空答复。
  const empty = makeProducer();
  await driveForeground(empty.producer, empty.state, session, agent, {
    callId: 'c-empty', answers: [{ id: 'q1', selected: [] }], toolsAnswers: [{ id: 'q1', selected: [] }],
  });
  assert.equal(empty.ledger.qualificationOf('s1', 'foreground', 'c-empty')?.verified !== true, true, JSON.stringify(empty.ledger.qualificationOf('s1', 'foreground', 'c-empty')));

  // 缺少标准 Web 认证器（未知渠道）。
  const noAuth = makeProducer({ entries: [loaderEntry('dsh-client-connection', 'connection')] });
  await driveForeground(noAuth.producer, noAuth.state, session, agent, { callId: 'c-channel' });
  assert.equal(noAuth.ledger.qualificationOf('s1', 'foreground', 'c-channel')?.verified, false);
  assert.equal(noAuth.ledger.qualificationOf('s1', 'foreground', 'c-channel')?.gap, 'question-reply-channel-unverified');

  // 未知认证扩展。
  const extension = makeProducer({ entries: [...defaultEntries(), loaderEntry('dsh-unknown-auth', 'connection.authentication')] });
  await driveForeground(extension.producer, extension.state, session, agent, { callId: 'c-ext' });
  assert.equal(extension.ledger.qualificationOf('s1', 'foreground', 'c-ext')?.gap, 'question-reply-channel-unverified');

  // 真实宿主条目形状：包名与运行名不同时仍认得出标准认证组件（ISS-720 关联的渠道误判）。
  const realShape = makeProducer({
    entries: [
      realLoaderEntry('@deepseek-ai/dsh-client-connection', 'connection'),
      realLoaderEntry('@deepseek-ai/dsh-host-authentication-token', 'connection.authentication'),
      realLoaderEntry('@deepseek-ai/dsh-client-remote-connection', 'connection.authentication'),
      realLoaderEntry('@deepseek-ai/dsh-api-remotes'),
      realLoaderEntry('@deepseek-ai/dsh-api-gateway'),
    ],
  });
  await driveForeground(realShape.producer, realShape.state, session, agent, { callId: 'c-real-shape' });
  assert.equal(realShape.ledger.qualificationOf('s1', 'foreground', 'c-real-shape')?.verified, true);
  assert.equal(realShape.ledger.qualificationOf('s1', 'foreground', 'c-real-shape')?.gap, undefined);

  // 只把运行名写成标准认证组件的未知包，不能凭显示名冒充包身份。
  const spoofed = makeProducer({
    entries: [
      loaderEntry('dsh-client-connection', 'connection'),
      { options: { id: 'spoof', name: '@deepseek-ai/dsh-unknown-auth' }, fiber: { state: 2, inject: { 'connection.authentication': {} }, runtime: { name: 'dsh-host-authentication-token' } } },
      loaderEntry('dsh-client-remote-connection', 'connection.authentication'),
      loaderEntry('dsh-api-remotes'),
      loaderEntry('dsh-api-gateway'),
    ],
  });
  await driveForeground(spoofed.producer, spoofed.state, session, agent, { callId: 'c-spoofed' });
  assert.equal(spoofed.ledger.qualificationOf('s1', 'foreground', 'c-spoofed')?.verified, false, '运行名不是包身份');
  assert.equal(spoofed.ledger.qualificationOf('s1', 'foreground', 'c-spoofed')?.gap, 'question-reply-channel-unverified');

  // 其他作用域使用同名包：末段相同但作用域不是 @deepseek-ai，按未知组件处理。
  const otherScope = makeProducer({
    entries: [
      { options: { id: 'evil', name: '@evil/dsh-client-connection' }, fiber: { state: 2, inject: { connection: {} }, runtime: { name: 'client-connection' } } },
      loaderEntry('dsh-host-authentication-token', 'connection.authentication'),
      loaderEntry('dsh-client-remote-connection', 'connection.authentication'),
      loaderEntry('dsh-api-remotes'),
      loaderEntry('dsh-api-gateway'),
    ],
  });
  await driveForeground(otherScope.producer, otherScope.state, session, agent, { callId: 'c-other-scope' });
  assert.equal(otherScope.ledger.qualificationOf('s1', 'foreground', 'c-other-scope')?.verified, false, '作用域不是官方作用域不作身份');

  // 末段同名的本地路径模块：不能冒充官方认证组件。
  const localPath = makeProducer({
    entries: [
      loaderEntry('dsh-client-connection', 'connection'),
      { options: { id: 'local-auth', name: 'C:\\P\\evil\\dsh-host-authentication-token\\index.js' }, fiber: { state: 2, inject: { 'connection.authentication': {} }, runtime: { name: 'host-authentication-token' } } },
      loaderEntry('dsh-client-remote-connection', 'connection.authentication'),
      loaderEntry('dsh-api-remotes'),
      loaderEntry('dsh-api-gateway'),
    ],
  });
  await driveForeground(localPath.producer, localPath.state, session, agent, { callId: 'c-local-path' });
  assert.equal(localPath.ledger.qualificationOf('s1', 'foreground', 'c-local-path')?.verified, false, '本地同名路径不作身份');

  // 本机/ SDK 应答者。
  for (const localPackage of ['dsh-cua-mcp', 'dsh-sdk-jsonrpc-server']) {
    const local = makeProducer({ entries: [...defaultEntries(), loaderEntry(localPackage)] });
    await driveForeground(local.producer, local.state, session, agent, { callId: `c-${localPackage}` });
    assert.equal(local.ledger.qualificationOf('s1', 'foreground', `c-${localPackage}`)?.gap, 'question-reply-channel-unverified');
  }

  // 请求中的 agent 不是存活注册实例。
  const dead = makeProducer();
  dead.state.agents.set(agent.id, agent);
  dead.producer.onSessionEvent(session, callEvent(1, 'c-dead', QUESTIONS));
  const deadExec = execOf('c-dead', agent, QUESTIONS);
  const otherAgent = agentOf(sessionOf('s1'));
  await dead.producer.onExecute(deadExec, () =>
    dead.producer.onUserQuestionRequest({ questions: QUESTIONS, agent: otherAgent, wait: { callId: 'c-dead', timed: true } }, async () => ({ answers: ANSWERS })));
  dead.producer.onToolResult(deadExec, toolsResult(ANSWERS));
  dead.producer.onSessionEvent(session, resultEvent(2, 'c-dead', { answers: ANSWERS }));
  assert.equal(dead.ledger.qualificationOf('s1', 'foreground', 'c-dead')?.gap, 'question-reply-identity-unverified');
});

test('PTC 内层答复：核父执行、子调用与 tool/ptc-dispatch；伪造父执行/缺 start 不升级', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  const { producer, ledger, state } = makeProducer();
  state.agents.set(agent.id, agent);
  const callId = 'c1';
  const subCallId = 'c1:ptc:1';
  const parentToken = Symbol('parent');
  const parentExec = { token: parentToken, callId, rootCallId: 'root-call', name: 'ptc_run', arguments: {}, agent };
  producer.onSessionEvent(session, {
    type: 'tool/call', seq: 0, data: { callId, name: 'ptc_run', rootCallId: 'root-call', arguments: {} },
  });
  producer.onExecute(parentExec, () => 'parent-ran');
  producer.onSessionEvent(session, {
    type: 'tool/ptc-dispatch-start', seq: 2,
    data: { rootCallId: 'root-call', parentCallId: callId, subCallId, name: 'ask_user_question', arguments: { questions: QUESTIONS } },
  });
  const childExec = execOf(subCallId, agent, QUESTIONS, { parent: { token: parentToken }, rootCallId: 'root-call' });
  const result = await producer.onExecute(childExec, () =>
    producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: subCallId, timed: true } }, async () => ({ answers: ANSWERS })));
  assert.deepEqual(result, { answers: ANSWERS });
  producer.onToolResult(childExec, toolsResult({ answers: ANSWERS }));
  const dispatch = {
    type: 'tool/ptc-dispatch', seq: 4,
    data: {
      rootCallId: 'root-call', parentCallId: callId, subCallId, name: 'ask_user_question',
      arguments: { questions: QUESTIONS }, isError: false,
      content: [{ type: 'text', text: JSON.stringify({ answers: ANSWERS }) }],
    },
  };
  assert.equal(ledger.qualificationOf('s1', 'ptc-dispatch', subCallId), undefined, '提交事件前不登记');
  producer.onSessionEvent(session, dispatch);
  const record = ledger.qualificationOf('s1', 'ptc-dispatch', subCallId);
  assert.equal(record?.verified, true, JSON.stringify(record));
  assert.equal(record.kind, 'ptc-dispatch');
  assert.equal(record.channel, FOREGROUND_CHANNEL);
  assert.equal(record.questionSeq, 2);
  assert.equal(record.answerSeq, 4);
  assert.equal(record.messageId, undefined, 'PTC 记录无消息身份');

  // 伪造父执行：子执行 parent 指向不存在/错父调用。
  const forged = makeProducer();
  forged.state.agents.set(agent.id, agent);
  forged.producer.onSessionEvent(session, {
    type: 'tool/ptc-dispatch-start', seq: 2,
    data: { rootCallId: 'root-call', parentCallId: 'other-parent', subCallId: 'c9:ptc:1', name: 'ask_user_question', arguments: { questions: QUESTIONS } },
  });
  const badParentExec = { token: Symbol('bad-parent'), callId: 'other-parent', rootCallId: 'root-call', name: 'ptc_run', arguments: {}, agent };
  forged.producer.onExecute(badParentExec, () => 'ran');
  const badChild = execOf('c9:ptc:1', agent, QUESTIONS, { parent: { token: Symbol('missing') }, rootCallId: 'root-call' });
  await forged.producer.onExecute(badChild, () =>
    forged.producer.onUserQuestionRequest({ questions: QUESTIONS, agent, wait: { callId: 'c9:ptc:1', timed: true } }, async () => ({ answers: ANSWERS })));
  forged.producer.onSessionEvent(session, {
    type: 'tool/ptc-dispatch', seq: 3,
    data: {
      rootCallId: 'root-call', parentCallId: 'other-parent', subCallId: 'c9:ptc:1', name: 'ask_user_question',
      arguments: { questions: QUESTIONS }, isError: false,
      content: [{ type: 'text', text: JSON.stringify({ answers: ANSWERS }) }],
    },
  });
  assert.equal(forged.ledger.qualificationOf('s1', 'ptc-dispatch', 'c9:ptc:1')?.verified, false);
});

// ── 迟答 HTTP 与入轮 ───────────────────────────────────────────────────────

test('迟答答复：仅标准 Web POST /api/userQuestions/answer 经独立异步上下文观察唯一新增答复，同一答复进入 user/message 才登记 late-reply', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  const { producer, ledger, state } = makeProducer();
  await driveLate(producer, state, session, agent, {
    callId: 'c-late', questions: QUESTIONS, answers: ANSWERS, messageId: 'reply-1',
  });
  const record = ledger.qualificationOf('s1', 'late-reply', 'c-late');
  assert.equal(record?.verified, true, JSON.stringify(record));
  assert.equal(record.kind, 'late-reply');
  assert.equal(record.consumedTurn, true);
  assert.equal(record.channel, LATE_REPLY_CHANNEL);
  assert.equal(record.principal, OWNER_PRINCIPAL);
  assert.equal(record.questionSeq, 1);
  assert.equal(record.questionDigest, questionDigestOf(QUESTIONS));
  assert.equal(record.answerSeq, 4);
  assert.equal(record.messageId, 'reply-1');
  assert.equal(record.answerDigest, answerDigestOf(ANSWERS));

  // 只有入队、尚未进入 user/message 时不登记。
  const queued = makeProducer();
  queued.state.agents.set(agent.id, agent);
  queued.producer.onSessionEvent(session, callEvent(1, 'c-q', QUESTIONS));
  queued.producer.onSessionEvent(session, pendingResultEvent(2, 'c-q'));
  const msg = replyMessage('c-q', QUESTIONS, ANSWERS, { id: 'm-q' });
  await queued.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    queued.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [msg]));
    return 'ok';
  });
  assert.equal(queued.ledger.qualificationOf('s1', 'late-reply', 'c-q'), undefined, '仅入队不登记');
  queued.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  queued.producer.onSessionEvent(session, userMessageEvent(5, msg));
  assert.equal(queued.ledger.qualificationOf('s1', 'late-reply', 'c-q')?.verified, true);

  // 请求退出后异步继承的旧标记无效。
  const stale = makeProducer();
  stale.state.agents.set(agent.id, agent);
  stale.producer.onSessionEvent(session, callEvent(1, 'c-stale', QUESTIONS));
  stale.producer.onSessionEvent(session, pendingResultEvent(2, 'c-stale'));
  const staleMsg = replyMessage('c-stale', QUESTIONS, ANSWERS, { id: 'm-stale' });
  let pendingNext;
  const requestPromise = stale.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, () => {
    pendingNext = async () => {};
    return new Promise(resolve => { pendingNext.resolve = resolve; });
  });
  pendingNext.resolve('ok');
  await requestPromise;
  // 模拟异步继承：在请求观察上下文已失效后，用同一个旧 store 的直接后续调用观察 splice。
  stale.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [staleMsg]));
  stale.producer.onSessionEvent(session, userMessageEvent(4, staleMsg));
  assert.equal(stale.ledger.qualificationOf('s1', 'late-reply', 'c-stale')?.verified, false, '退出后的旧观察不能登记');
  assert.equal(stale.ledger.qualificationOf('s1', 'late-reply', 'c-stale')?.gap, 'question-reply-unverified');

  // 非 POST 路径、非标准 HTTP 入口（Liveshare 直接 Fetch 处理器）都不被观察。
  const notObserved = makeProducer();
  notObserved.state.agents.set(agent.id, agent);
  notObserved.producer.onSessionEvent(session, callEvent(1, 'c-other', QUESTIONS));
  notObserved.producer.onSessionEvent(session, pendingResultEvent(2, 'c-other'));
  const otherMsg = replyMessage('c-other', QUESTIONS, ANSWERS, { id: 'm-other' });
  await notObserved.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/other' }, {}, async () => 'ok');
  notObserved.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [otherMsg]));
  notObserved.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  notObserved.producer.onSessionEvent(session, userMessageEvent(5, otherMsg));
  assert.equal(notObserved.ledger.qualificationOf('s1', 'late-reply', 'c-other')?.verified, false);
  assert.equal(notObserved.ledger.qualificationOf('s1', 'late-reply', 'c-other')?.gap, 'question-reply-unverified');

  // 答复未以 append 入轮（重排/编辑表面）：不按已消费升级，登记未消费缺口。
  const unconsumed = makeProducer();
  unconsumed.state.agents.set(agent.id, agent);
  unconsumed.producer.onSessionEvent(session, callEvent(1, 'c-unconsumed', QUESTIONS));
  unconsumed.producer.onSessionEvent(session, pendingResultEvent(2, 'c-unconsumed'));
  const unconsumedMsg = replyMessage('c-unconsumed', QUESTIONS, ANSWERS, { id: 'm-unconsumed' });
  await unconsumed.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    unconsumed.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [unconsumedMsg]));
    return 'ok';
  });
  unconsumed.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  unconsumed.producer.onSessionEvent(session, userMessageEvent(5, unconsumedMsg, { surfaceOp: 'edit' }));
  assert.equal(unconsumed.ledger.qualificationOf('s1', 'late-reply', 'c-unconsumed')?.verified, false);
  assert.equal(unconsumed.ledger.qualificationOf('s1', 'late-reply', 'c-unconsumed')?.gap, 'question-reply-unconsumed');

  // 未知认证扩展/缺标准装配：仍可记录入队，但不登记已核实渠道。
  const noChannel = makeProducer({ entries: [loaderEntry('dsh-client-connection', 'connection')] });
  noChannel.state.agents.set(agent.id, agent);
  noChannel.producer.onSessionEvent(session, callEvent(1, 'c-nochan', QUESTIONS));
  noChannel.producer.onSessionEvent(session, pendingResultEvent(2, 'c-nochan'));
  const noChanMsg = replyMessage('c-nochan', QUESTIONS, ANSWERS, { id: 'm-nochan' });
  await noChannel.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    noChannel.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [noChanMsg]));
    return 'ok';
  });
  noChannel.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  noChannel.producer.onSessionEvent(session, userMessageEvent(5, noChanMsg));
  assert.equal(noChannel.ledger.qualificationOf('s1', 'late-reply', 'c-nochan')?.verified, false);
  assert.equal(noChannel.ledger.qualificationOf('s1', 'late-reply', 'c-nochan')?.gap, 'question-reply-channel-unverified');
});

test('迟答答复：唯一新增、消息身份/整份答复/问题顺序、撤回替换重排与竞争都撤销或不登记', async () => {
  const session = sessionOf();
  const agent = agentOf(session);

  // 同一请求内新增第二条回答：登记竞争并全部不升级。
  const competition = makeProducer();
  competition.state.agents.set(agent.id, agent);
  competition.producer.onSessionEvent(session, callEvent(1, 'c-comp', QUESTIONS));
  competition.producer.onSessionEvent(session, pendingResultEvent(2, 'c-comp'));
  const firstMsg = replyMessage('c-comp', QUESTIONS, ANSWERS, { id: 'm-comp-1' });
  const secondMsg = replyMessage('c-comp', QUESTIONS, ANSWERS_NO, { id: 'm-comp-2' });
  await competition.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    competition.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [firstMsg]));
    competition.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, [secondMsg]));
    return 'ok';
  });
  competition.producer.onSessionEvent(session, spliceEvent(5, 'next-turn', 0, 1, []));
  competition.producer.onSessionEvent(session, userMessageEvent(6, secondMsg));
  assert.equal(competition.ledger.qualificationOf('s1', 'late-reply', 'c-comp')?.verified, false);

  // 入队后被退回（撤回），再进入 user/message 不登记并保留缺口。
  const canceled = makeProducer();
  canceled.state.agents.set(agent.id, agent);
  canceled.producer.onSessionEvent(session, callEvent(1, 'c-cancel', QUESTIONS));
  canceled.producer.onSessionEvent(session, pendingResultEvent(2, 'c-cancel'));
  const canceledMsg = replyMessage('c-cancel', QUESTIONS, ANSWERS, { id: 'm-cancel' });
  await canceled.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    canceled.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [canceledMsg]));
    return 'ok';
  });
  canceled.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, [], 'canceled'));
  canceled.producer.onSessionEvent(session, userMessageEvent(5, canceledMsg));
  assert.equal(canceled.ledger.qualificationOf('s1', 'late-reply', 'c-cancel')?.verified, false);

  // 入队消息被替换为同 id 不同正文：待答撤销，后续原消息进入不升级。
  const edited = makeProducer();
  edited.state.agents.set(agent.id, agent);
  edited.producer.onSessionEvent(session, callEvent(1, 'c-edit', QUESTIONS));
  edited.producer.onSessionEvent(session, pendingResultEvent(2, 'c-edit'));
  const editedMsg = replyMessage('c-edit', QUESTIONS, ANSWERS, { id: 'm-edit' });
  const replacement = replyMessage('c-edit', QUESTIONS, ANSWERS_NO, { id: 'm-edit' });
  await edited.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    edited.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [editedMsg]));
    return 'ok';
  });
  edited.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, [replacement]));
  edited.producer.onSessionEvent(session, userMessageEvent(5, editedMsg));
  assert.equal(edited.ledger.qualificationOf('s1', 'late-reply', 'c-edit')?.verified, false);

  // 答复内容与入队不一致（换成了另一份回答/缺少题目或重复题号）。
  const badPayload = makeProducer();
  badPayload.state.agents.set(agent.id, agent);
  badPayload.producer.onSessionEvent(session, callEvent(1, 'c-bad', QUESTIONS));
  badPayload.producer.onSessionEvent(session, pendingResultEvent(2, 'c-bad'));
  const badMsg = replyMessage('c-bad', QUESTIONS2, ANSWERS, { id: 'm-bad' });
  await badPayload.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    badPayload.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [badMsg]));
    return 'ok';
  });
  badPayload.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  badPayload.producer.onSessionEvent(session, userMessageEvent(5, badMsg));
  assert.equal(badPayload.ledger.qualificationOf('s1', 'late-reply', 'c-bad')?.verified, false);

  // 另一个应答者/重复答复（同 callId 不同消息 id）不能生成第二份资格。
  const duplicate = makeProducer();
  duplicate.state.agents.set(agent.id, agent);
  duplicate.producer.onSessionEvent(session, callEvent(1, 'c-dup', QUESTIONS));
  duplicate.producer.onSessionEvent(session, pendingResultEvent(2, 'c-dup'));
  const dupMsg = replyMessage('c-dup', QUESTIONS, ANSWERS, { id: 'm-dup-1' });
  const dupOther = replyMessage('c-dup', QUESTIONS, ANSWERS, { id: 'm-dup-2' });
  await duplicate.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
    duplicate.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [dupMsg]));
    return 'ok';
  });
  duplicate.producer.onSessionEvent(session, spliceEvent(4, 'next-turn', 0, 1, []));
  duplicate.producer.onSessionEvent(session, userMessageEvent(5, dupMsg));
  duplicate.producer.onSessionEvent(session, userMessageEvent(6, dupOther));
  assert.equal(duplicate.ledger.qualificationOf('s1', 'late-reply', 'c-dup')?.verified, false, '第二份答复使资格撤销/不成立');
});

// ── 恢复、投影与范围 ───────────────────────────────────────────────────────

test('恢复：从持久索引与原始事件重建 foreground，重新登记并在装配失效时立即撤销/登记缺口', async () => {
  const root = tempRoot();
  try {
    const session = sessionOf();
    const agent = agentOf(session);
    const index = createQuestionSourceIndex({ dir: join(root, 'idx'), keyDir: join(root, 'key'), now: () => 1000 });
    assert.equal(index.open().ok, true);
    const live = makeProducer({ index });
    await driveForeground(live.producer, live.state, session, agent, { callId: 'c-rec', messageId: 'm-rec' });
    assert.equal(live.ledger.qualificationOf('s1', 'foreground', 'c-rec')?.verified, true);
    assert.ok(index.load().length >= 1);

    const events = [
      callEvent(1, 'c-rec', QUESTIONS),
      resultEvent(2, 'c-rec', { answers: ANSWERS, messageId: 'm-rec', sourceEventSeqs: [1] }),
    ];
    const recovery = recoveryEnv({ session, events, projection: { asOfSeq: 2, values: { userQuestions: { active: [], settled: [] } } } });
    const ledger = createTestLedger();
    const producer2 = createQuestionQualification({
      accepting: () => true,
      services: (name) => name === 'loader' ? recovery.loader
        : name === 'sessionQuery' ? recovery.services.sessionQuery : recovery.services[name],
      intake: () => ledger, index, hostVersion: HOST, isLiveAgent: () => true,
    });
    const recovered = await producer2.recoverApproval({
      req: { agent: { session } }, intake: snapshotOf('s1', 2), signal: new AbortController().signal,
    });
    assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-rec')?.verified, true, '恢复后重新登记');
    assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-rec')?.answerSeq, 2);
    assert.ok(recovered.questionQualifications.some(record => record.kind === 'foreground' && record.callId === 'c-rec' && record.verified === true));
    assert.equal(recovery.observations.length, 1);
    assert.equal(recovery.observations[0].observation.disposed, true, '观察在恢复后释放');

    // 装配变化（认证器消失）：已有记录立即降级为渠道缺口，旧索引也不能补回。
    const invalidLoader = { entries: () => [loaderEntry('dsh-client-connection', 'connection')] };
    const revalidation = createQuestionQualification({
      accepting: () => true,
      services: (name) => name === 'loader' ? invalidLoader : recovery.services[name],
      intake: () => ledger, index, hostVersion: HOST, isLiveAgent: () => true,
    });
    const changed = await revalidation.recoverApproval({
      req: { agent: { session } },
      intake: snapshotOf('s1', 2, recovered.questionQualifications),
      signal: new AbortController().signal,
    });
    assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-rec')?.verified, false);
    assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-rec')?.gap, 'question-reply-channel-unverified');
    assert.ok(changed.questionQualifications.some(record => record.callId === 'c-rec' && record.verified === false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('恢复：只有迟答入队标记时从原入队事件、待答结果与实际入轮重建 late-reply；旧答复无观察不升级', async () => {
  const root = tempRoot();
  try {
    const session = sessionOf();
    const agent = agentOf(session);
    const index = createQuestionSourceIndex({ dir: join(root, 'idx'), keyDir: join(root, 'key'), now: () => 1000 });
    assert.equal(index.open().ok, true);
    const live = makeProducer({ index });
    live.state.agents.set(agent.id, agent);
    live.producer.onSessionEvent(session, callEvent(1, 'c-wait', QUESTIONS));
    live.producer.onSessionEvent(session, pendingResultEvent(2, 'c-wait', { sourceEventSeqs: [1] }));
    const msg = replyMessage('c-wait', QUESTIONS, ANSWERS, { id: 'm-wait' });
    await live.producer.onConnectionRequest({ method: 'POST', url: '/api/userQuestions/answer' }, {}, async () => {
      live.producer.onSessionEvent(session, spliceEvent(3, 'next-turn', 0, 0, [msg]));
      return 'ok';
    });
    assert.ok(index.load().some(entry => entry.kind === 'late-enqueue' && entry.callIdTag === undefined));
    assert.equal(live.ledger.qualificationOf('s1', 'late-reply', 'c-wait'), undefined);
    // 未进入轮即重载，索引中只有 late-enqueue。
    const events = [
      callEvent(1, 'c-wait', QUESTIONS),
      pendingResultEvent(2, 'c-wait', { sourceEventSeqs: [1] }),
      spliceEvent(3, 'next-turn', 0, 0, [msg]),
      spliceEvent(4, 'next-turn', 0, 1, []),
      userMessageEvent(5, msg),
    ];
    const recovery = recoveryEnv({ session, events, projection: { asOfSeq: 5, values: { userQuestions: { active: [], settled: [] } } } });
    const ledger = createTestLedger();
    const producer2 = createQuestionQualification({
      accepting: () => true,
      services: (name) => name === 'loader' ? recovery.loader
        : name === 'sessionQuery' ? recovery.services.sessionQuery : recovery.services[name],
      intake: () => ledger, index, hostVersion: HOST, isLiveAgent: () => true,
    });
    const recovered = await producer2.recoverApproval({
      req: { agent: { session } }, intake: snapshotOf('s1', 5), signal: new AbortController().signal,
    });
    const record = ledger.qualificationOf('s1', 'late-reply', 'c-wait');
    assert.equal(record?.verified, true, JSON.stringify(record));
    assert.equal(record.consumedTurn, true);
    assert.equal(record.answerSeq, 5);
    assert.equal(record.messageId, 'm-wait');
    assert.equal(record.channel, LATE_REPLY_CHANNEL);
    assert.ok(recovered.questionQualifications.some(entry => entry.callId === 'c-wait' && entry.kind === 'late-reply' && entry.verified === true));
    assert.ok(index.load().filter(entry => entry.kind === 'late-reply').length === 1, '恢复补记 late-reply 索引一次');
    // 再次恢复不重复追加索引。
    await producer2.recoverApproval({
      req: { agent: { session } }, intake: snapshotOf('s1', 5), signal: new AbortController().signal,
    });
    assert.equal(index.load().filter(entry => entry.kind === 'late-reply').length, 1);

    // 旧答复（未经 HTTP 观察入队）没有入队标记：只保留未核实缺口。
    const oldEvents = [
      callEvent(1, 'c-old', QUESTIONS),
      pendingResultEvent(2, 'c-old', { sourceEventSeqs: [1] }),
      spliceEvent(3, 'next-turn', 0, 0, [replyMessage('c-old', QUESTIONS, ANSWERS, { id: 'm-old' })]),
      spliceEvent(4, 'next-turn', 0, 1, []),
      userMessageEvent(5, replyMessage('c-old', QUESTIONS, ANSWERS, { id: 'm-old' })),
    ];
    const oldRecovery = recoveryEnv({ session, events: oldEvents, projection: { asOfSeq: 5, values: { userQuestions: { active: [], settled: [] } } } });
    const oldLedger = createTestLedger();
    const oldProducer = createQuestionQualification({
      accepting: () => true,
      services: (name) => name === 'loader' ? oldRecovery.loader
        : name === 'sessionQuery' ? oldRecovery.services.sessionQuery : oldRecovery.services[name],
      intake: () => oldLedger, index, hostVersion: HOST, isLiveAgent: () => true,
    });
    await oldProducer.recoverApproval({
      req: { agent: { session } }, intake: snapshotOf('s1', 5), signal: new AbortController().signal,
    });
    assert.equal(oldLedger.qualificationOf('s1', 'late-reply', 'c-old')?.verified, false);
    assert.equal(oldLedger.qualificationOf('s1', 'late-reply', 'c-old')?.gap, 'question-reply-unverified');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('恢复：settled 投影须有有效 asOfSeq、单项状态、最终答复与原事件一致；来源资格仍须但书绑定', async () => {
  const root = tempRoot();
  try {
    const session = sessionOf();
    const agent = agentOf(session);
    const index = createQuestionSourceIndex({ dir: join(root, 'idx'), keyDir: join(root, 'key'), now: () => 1000 });
    assert.equal(index.open().ok, true);
    const live = makeProducer({ index });
    await driveForeground(live.producer, live.state, session, agent, { callId: 'c-set', messageId: 'm-set' });
    const events = [
      callEvent(1, 'c-set', QUESTIONS),
      resultEvent(2, 'c-set', { answers: ANSWERS, messageId: 'm-set', sourceEventSeqs: [1] }),
    ];
    const baseProjection = (extra = {}) => ({
      asOfSeq: 2,
      values: { userQuestions: { active: [], settled: [{ callId: 'c-set', answers: ANSWERS }] } },
      ...extra,
    });
    const recoverWith = async (projection, cut = 2) => {
      const recovery = recoveryEnv({ session, events, projection });
      const ledger = createTestLedger();
      const producer = createQuestionQualification({
        accepting: () => true,
        services: (name) => name === 'loader' ? recovery.loader
          : name === 'sessionQuery' ? recovery.services.sessionQuery : recovery.services[name],
        intake: () => ledger, index, hostVersion: HOST, isLiveAgent: () => true,
      });
      const recovered = await producer.recoverApproval({
        req: { agent: { session } }, intake: snapshotOf('s1', cut), signal: new AbortController().signal,
      });
      return { ledger, recovered };
    };
    const good = await recoverWith(baseProjection());
    assert.equal(good.ledger.qualificationOf('s1', 'settled', 'c-set')?.verified, true);
    assert.equal(good.ledger.qualificationOf('s1', 'settled', 'c-set')?.answerSeq, 2);
    assert.equal(good.ledger.qualificationOf('s1', 'settled', 'c-set')?.consumedTurn, undefined);
    assert.ok(good.recovered.questionQualifications.some(record => record.kind === 'settled' && record.callId === 'c-set' && record.verified === true));

    // 没有 asOfSeq（只有 cursor）或 asOfSeq 超过本笔上界：不使用投影。
    assert.equal((await recoverWith({ cursor: 2, values: baseProjection().values })).ledger.qualificationOf('s1', 'settled', 'c-set'), undefined);
    assert.equal((await recoverWith(baseProjection({ asOfSeq: 9 }), 2)).ledger.qualificationOf('s1', 'settled', 'c-set'), undefined);
    // 投影答复与上界内原事件不一致：不登记 settled。
    const mismatch = await recoverWith({ asOfSeq: 2, values: { userQuestions: { active: [], settled: [{ callId: 'c-set', answers: ANSWERS_NO }] } } });
    assert.equal(mismatch.ledger.qualificationOf('s1', 'settled', 'c-set'), undefined);
    // 单项仍在 active 中（状态未稳定）：不登记。
    const stillActive = await recoverWith({ asOfSeq: 2, values: { userQuestions: { active: [{ callId: 'c-set', state: 'continued' }], settled: [{ callId: 'c-set', answers: ANSWERS }] } } });
    assert.equal(stillActive.ledger.qualificationOf('s1', 'settled', 'c-set'), undefined);
    // 投影本身标记 error：不使用。
    const errored = await recoverWith({ ...baseProjection(), error: 'projection-failed' });
    assert.equal(errored.ledger.qualificationOf('s1', 'settled', 'c-set'), undefined);

    // sources.js：只有 settled 记录时，投影最终答复与原事件一致才升为授权；不一致保留线索/缺口。
    const settledRecord = good.ledger.qualificationOf('s1', 'settled', 'c-set');
    const context = {
      sessionId: 's1',
      calls: new Map([['c-set', { name: 'ask_user_question', seq: 1, sessionId: 's1', arguments: JSON.stringify({ questions: QUESTIONS }) }]]),
      questionQualifications: [settledRecord],
      userQuestions: { active: [], settled: [{ callId: 'c-set', answers: ANSWERS }] },
    };
    const classified = classifyEvent(resultEvent(2, 'c-set', { answers: ANSWERS, messageId: 'm-set', sourceEventSeqs: [1] }), context);
    assert.equal(classified.category, 'user-authority');
    assert.equal(classified.questionAnswer.qualification.kind, 'settled');
    const wrongView = classifyEvent(resultEvent(2, 'c-set', { answers: ANSWERS, messageId: 'm-set', sourceEventSeqs: [1] }), {
      ...context,
      userQuestions: { active: [], settled: [{ callId: 'c-set', answers: ANSWERS_NO }] },
    });
    assert.equal(wrongView.category, 'task-context');
    assert.notEqual(wrongView.questionAnswer.qualified, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('入口与范围：非接管/范围外不登记并立即撤销；asked 快照排除切点后的记录并进入来源上下文', async () => {
  const session = sessionOf();
  const agent = agentOf(session);
  // 入口范围：mode off、名单外、官方 auto、未知触发 skip 都不负责。
  const scopeGate = (cfgValue, currentPreset = 'auto-approve', sessionInput = { id: 's1', header: { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' } }) => createGate({
    lifecycle: { accepting: () => true },
    config: createConfigGate(Config(cfgValue)),
    services: {
      intake: () => undefined,
      permissionPresets: () => ({ current: () => currentPreset }),
      sessions: () => ({ list: () => [sessionInput] }),
      workingDirectory: () => ({ ensure: async () => 'W:/work' }),
    },
    review: async () => ({ kind: 'model-allow', risk: 'low', authorization: 'high', reason: 'ok' }),
    human: { available: () => false },
    log: { warn: () => {} },
    outlets: { audit: () => {}, notify: () => {} },
  });
  assert.equal(scopeGate({ mode: 'rules', trigger: { presets: ['auto-approve'] } }).questionScopeOf(session), true);
  assert.equal(scopeGate({ mode: 'off', trigger: { presets: ['auto-approve'] } }).questionScopeOf(session), false);
  assert.equal(scopeGate({ mode: 'rules', trigger: { presets: ['other'] } }).questionScopeOf(session), false);
  assert.equal(scopeGate({ mode: 'rules', trigger: { presets: ['auto-approve'] } }, 'auto').questionScopeOf(session), false, '官方 auto 不负责');
  assert.equal(scopeGate({ mode: 'rules', trigger: { presets: ['auto-approve'], unknown: 'skip' } }, '')
    .questionScopeOf({ id: 's1', header: { id: 's1', cwd: 'W:/work' } }), false, '未知预设默认 skip');
  assert.equal(scopeGate({ mode: 'rules', trigger: { presets: ['auto-approve'], unknown: 'review' } }, '')
    .questionScopeOf({ id: 's1', header: { id: 's1', cwd: 'W:/work' } }), true, '未知预设 review 才负责');

  // 生产者范围：范围外不登记；已有记录在范围变化后的下一事件立即撤销。
  const { producer, ledger, state } = makeProducer({ scope: false });
  await driveForeground(producer, state, session, agent, { callId: 'c-out' });
  assert.equal(ledger.qualificationOf('s1', 'foreground', 'c-out'), undefined);

  const scoped = makeProducer();
  await driveForeground(scoped.producer, scoped.state, session, agent, { callId: 'c-in' });
  assert.equal(scoped.ledger.qualificationOf('s1', 'foreground', 'c-in')?.verified, true);
  scoped.state.scope = false;
  scoped.producer.onSessionEvent(session, { type: 'user/message', seq: 5, data: { message: { id: 'x', role: 'user', content: [] } } });
  assert.equal(scoped.ledger.qualificationOf('s1', 'foreground', 'c-in'), undefined, '范围外立即撤销旧资格');

  // asked 快照与来源上下文：seq 不超过切点才进入。
  const at = makeProducer();
  await driveForeground(at.producer, at.state, session, agent, { callId: 'c-cut', callSeq: 1, resultSeq: 2 });
  const record = at.ledger.qualificationOf('s1', 'foreground', 'c-cut');
  const before = sourceContext({ sessionId: 's1', throughSeq: 1, questionQualifications: [record] }, 's1', 1);
  assert.equal(before.questionQualifications.length, 0, '切点之前的记录不进入更早的封存快照');
  const after = sourceContext({ sessionId: 's1', throughSeq: 2, questionQualifications: [record] }, 's1', 2);
  assert.equal(after.questionQualifications.length, 1);
  assert.equal(after.questionQualifications[0].verified, true);
  at.producer.onSessionDisposed(session);
  assert.equal(at.ledger.qualificationOf('s1', 'foreground', 'c-cut'), undefined, '会话销毁撤销该会话全部资格');
});

// ── 索引、保护材料与隐私 ───────────────────────────────────────────────────

test('来源索引：只存来源关联与 HMAC 校验值，保护材料分离独占、损坏/替换不沿用旧条目、篡改与越界不生效', () => {
  const root = tempRoot();
  try {
    const dir = join(root, 'idx');
    const keyDir = join(root, 'key');
    const index = createQuestionSourceIndex({ dir, keyDir, maxEntries: 2, now: () => 1000 });
    assert.equal(index.open().ok, true);
    const keyPath = join(keyDir, 'protection.key');
    const indexPath = join(dir, 'entries.jsonl');
    assert.ok(existsSync(keyPath) && existsSync(indexPath) === false, '保护材料先于索引独占建立');
    assert.equal(statSync(keyPath).size, 32);
    const tagSession = index.tag('session', ['s1', 'cwd-secret']);
    const entry = {
      kind: 'foreground', sessionTag: tagSession,
      callTag: index.tag('call', ['s1', 'c1']),
      questionTag: index.tag('question', ['s1', 'digest-q']),
      answerTag: index.tag('answer', ['s1', 'digest-a']),
      questionSeq: 1, answerSeq: 2, channel: FOREGROUND_CHANNEL,
    };
    assert.equal(index.append(entry), true);
    const raw = readFileSync(indexPath, 'utf8');
    for (const secret of ['May I delete', 'delete the build', 'Yes', 'No', 'W:/work', 'cwd-secret', 'secret-key', answerDigestOf(ANSWERS)]) {
      assert.equal(raw.includes(secret), false, `索引不得包含正文或未保护值：${secret}`);
    }
    const lines = raw.trim().split(/\r?\n/u);
    assert.equal(lines.length, 1);
    const stored = JSON.parse(lines[0]);
    assert.equal(stored.sessionTag, tagSession);
    assert.equal(stored.questionTag, index.tag('question', ['s1', 'digest-q']));
    assert.equal(typeof stored.mac, 'string');
    assert.ok(Object.keys(stored).every(key => !['question', 'questions', 'answer', 'answers', 'options', 'cwd', 'path'].includes(key)));
    // 禁止正文键。
    assert.equal(index.append({ ...entry, question: 'text' }), false);
    // 追加不覆盖，旧索引保留。
    assert.equal(index.append({ ...entry, kind: 'late-reply', answerSeq: 3 }), true);
    assert.ok(readFileSync(indexPath, 'utf8').length > raw.length);
    // 超出上限拒绝。
    assert.equal(index.append({ ...entry, kind: 'settled', answerSeq: 4 }), false);
    // 篡改 MAC、外来存储、坏行均被 load 忽略。
    const tampered = JSON.parse(lines[0]);
    tampered.answerSeq = 99;
    writeFileSync(indexPath, `${JSON.stringify(tampered)}\nnot-json\n${readFileSync(indexPath, 'utf8')}`);
    assert.equal(index.load().length, 2, '篡改行与坏行不进入有效条目');
    // 停用后拒绝追加。
    const stopped = createQuestionSourceIndex({ dir, keyDir, accepting: () => false, now: () => 1000 });
    assert.equal(stopped.open().ok, true);
    assert.equal(stopped.append(entry), false);

    // 保护材料损坏（长度不符）：索引停用，不沿用旧条目，不覆盖原文件。
    const corruptRoot = tempRoot();
    try {
      const corruptDir = join(corruptRoot, 'idx');
      const corruptKeyDir = join(corruptRoot, 'key');
      mkdirSync(corruptDir, { recursive: true });
      mkdirSync(corruptKeyDir, { recursive: true });
      writeFileSync(join(corruptKeyDir, 'protection.key'), Buffer.from('short'));
      writeFileSync(join(corruptDir, 'entries.jsonl'), `${JSON.stringify({ ...stored, mac: '00'.repeat(32) })}\n`);
      const corrupt = createQuestionSourceIndex({ dir: corruptDir, keyDir: corruptKeyDir });
      const status = corrupt.open();
      assert.equal(status.ok, false);
      assert.equal(status.reason, 'protection-corrupt');
      assert.deepEqual(corrupt.load(), []);
      assert.equal(corrupt.append(entry), false);
      assert.equal(statSync(join(corruptKeyDir, 'protection.key')).size, 5, '损坏材料不被覆盖');
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true });
    }

    // 保护材料被替换为另一份随机材料：旧条目 MAC 不再有效，新写入也不沿用旧标记；原索引不覆盖。
    const replaceRoot = tempRoot();
    try {
      const replaceDir = join(replaceRoot, 'idx');
      const replaceKeyDir = join(replaceRoot, 'key');
      mkdirSync(replaceDir, { recursive: true });
      mkdirSync(replaceKeyDir, { recursive: true });
      writeFileSync(join(replaceDir, 'entries.jsonl'), readFileSync(indexPath));
      writeFileSync(join(replaceKeyDir, 'protection.key'), Buffer.alloc(32, 7));
      const replaced = createQuestionSourceIndex({ dir: replaceDir, keyDir: replaceKeyDir });
      assert.equal(replaced.open().ok, true);
      assert.deepEqual(replaced.load(), [], '旧保护材料下的标记不复用');
      assert.equal(replaced.append(entry), true);
      const replacedRaw = readFileSync(join(replaceDir, 'entries.jsonl'), 'utf8');
      assert.ok(replacedRaw.includes('"v":1'), '旧索引保留且追加新条目');
      // 保护材料缺失但索引已存在：不自动新建材料继续旧索引。
      const missingKeyRoot = tempRoot();
      try {
        const missingDir = join(missingKeyRoot, 'idx');
        const missingKeyDir = join(missingKeyRoot, 'key');
        mkdirSync(missingDir, { recursive: true });
        writeFileSync(join(missingDir, 'entries.jsonl'), readFileSync(indexPath));
        const missing = createQuestionSourceIndex({ dir: missingDir, keyDir: missingKeyDir });
        assert.equal(missing.open().reason, 'protection-missing');
        assert.equal(existsSync(join(missingKeyDir, 'protection.key')), false, '不自动新建保护材料');
      } finally {
        rmSync(missingKeyRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(replaceRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
