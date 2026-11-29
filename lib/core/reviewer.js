/**
 * 审查器工厂（design §5、§6；W4 提示与输出契约 + W5 路由与调用循环）。
 *
 * 与 gate 的 `review(binding, {cfg, signal})` 端口对接：成功返回 `model-allow` / `model-deny`，
 * 未取得有效结论返回 `timeout` / `failure`，由 gate 按 fallback/人工/结算路径处理。审查调用独立于
 * 执行会话：不传 `sessionId`、不接续执行会话历史、不把结论写回执行模型上下文。
 *
 * 一次审查的预算从 `binding.startedAt` 起算，覆盖路由/目录解析、材料装配、模型与工具轮、内部重试；
 * 最多首次加一次重试，共用总时限。路由只在开始前解析一次，重试不换供应商。工具轮不设独立轮数上限，
 * 受剩余总时限与实际模型额度约束。
 *
 * 阶段经 `ctx.onStage` 上报（design §7.1）：材料装配为 `assembling`，首次模型请求前进入 `reviewing`，
 * 允许前变化复核为 `rechecking`，复核中重新装配时回到 `assembling`。运行时据此分列 `assembleMs` 与
 * `reviewMs`，不假定端口调用即审查开始。
 *
 * @module dsh-approve-for-me/core/reviewer
 */
import { MS_MAX } from './constants.js';
import { createSessionReader } from './session-read.js';
import { assembleContext, detectChanges } from './context-assembly.js';
import { interpreterHintOf } from './interpreter-hints.js';
import { parseConclusion } from './output-contract.js';
import { buildMaterialsMessage, buildSystemPrompt } from './prompt.js';
import { reviewConclusionDetail } from './decision-texts.js';
import { retryFormatReminder, reviewFailureText } from './review-texts.js';
import { policyStore as defaultPolicyStore } from './policy-files.js';
import { createModelLimiter, createToolSupportTable, parentModelOf, resolveReviewerRoute } from './review-model.js';
import { classifyStreamFailure, finishTag, ReviewStreamAssembler } from './review-stream.js';
import { createReviewTools } from './review-tools.js';

/** 同一次审批最多首次加一次重试。 */
export const MAX_REVIEW_ATTEMPTS = 2;

/** 审查记录里保留的 usage 字段；只累计宿主实际提供的值，不补造。 */
const USAGE_KEYS = Object.freeze(['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']);

function addUsage(total, usage) {
  if (usage === null || typeof usage !== 'object') return total;
  for (const key of USAGE_KEYS) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

function copyUsage(usage) {
  return addUsage({}, usage);
}

/** 可中止的等待；返回先到的结局。计时器不阻止进程退出。 */
function waitUntil(ms, signal, deadlineAt, now) {
  if (signal?.aborted === true) return Promise.resolve('aborted');
  if (deadlineAt !== undefined && deadlineAt - now() <= 0) return Promise.resolve('deadline');
  if (ms <= 0) return Promise.resolve('elapsed');
  const remaining = deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - now();
  if (ms >= remaining) return Promise.resolve('deadline');
  return new Promise((resolve) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve('aborted');
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve('elapsed');
    }, ms);
    timer.unref?.();
  });
}

/**
 * 消费一次模型流，并在信号中止时主动结束迭代器。若适配器不理会中止，仍由调用方按超时结算并记录
 * 该后台消费无法确认退出；不把未退出的读端写成已清理。
 */
function consumeWithAbort(iterable, assembler, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let iterator;
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      try {
        iterator?.return?.();
      } catch {
        // 适配器拒绝提前收尾；失败已由超时/取消状态承接。
      }
      settle(resolve, { aborted: true });
    };
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      iterator = iterable[Symbol.asyncIterator]();
    } catch (error) {
      settle(reject, error);
      return;
    }
    (async () => {
      try {
        while (settled !== true) {
          const step = await iterator.next();
          if (settled === true) return;
          if (step.done === true) {
            settle(resolve, { aborted: false });
            return;
          }
          assembler.push(step.value);
        }
      } catch (error) {
        if (settled !== true) settle(reject, error);
      }
    })();
  });
}

const textMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }] });

/**
 * 建立审查器。
 * @param {object} deps
 * @param {object | (() => object)} deps.llm - 宿主 `ctx.llm`，或返回它的读取函数。
 * @param {() => number} [deps.now]
 * @param {{warn: Function}} [deps.log]
 * @param {object} [deps.policyStore] - 随包策略加载器；缺省用进程内共享实例。
 * @param {object} [deps.cache] - W2 提取缓存。
 * @param {object | (() => object)} [deps.services] - 宿主服务：`sessionQuery`、`sessionController`、`fs`、
 *   `sessionQuery.filterEvents`、`readCurrentInstructions`。
 * @param {(deps: object, options?: object) => object} [deps.readerFactory]
 * @param {(sessionId: string, binding: object) => unknown} [deps.sessionChoiceOf] - 会话级审查模型选择。
 * @param {object} [deps.modelLimiter] - 模型路由并发窗口；传 `false` 表示由 W6 调度器负责。
 * @param {object} [deps.toolSupport] - 共享的工具能力表；缺省每个工厂一个。
 * @param {(summary: object) => void} [deps.record] - 审查汇合记录出口（W7）；只读摘要，不改变结论。
 * @returns {{review: Function, toolSupport: object, modelLimiter: object | null}}
 */
export function createReviewer(deps = {}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? { warn: () => {} };
  const policyStore = deps.policyStore ?? defaultPolicyStore;
  const toolSupport = deps.toolSupport ?? createToolSupportTable();
  const limiter = deps.modelLimiter === false ? null : (deps.modelLimiter ?? createModelLimiter({ now }));
  const readerFactory = typeof deps.readerFactory === 'function' ? deps.readerFactory : createSessionReader;
  let messageSeq = 0;
  const nextMessageId = () => `afm-review-${(messageSeq += 1).toString(36)}`;

  const llmOf = () => (typeof deps.llm === 'function' ? deps.llm() : deps.llm);
  const servicesOf = (binding) => (typeof deps.services === 'function' ? deps.services(binding) : (deps.services ?? {}));

  /**
   * 审查一次审批请求。
   * @param {object} binding - W1 动作绑定。
   * @param {{cfg: object, signal?: AbortSignal}} ctx - gate 传入的生效配置与复合信号。
   * @returns {Promise<{kind: 'model-allow'|'model-deny'|'timeout'|'failure', reason: string, risk?: string,
   *   failureCode?: string, timedOut?: boolean, cancelled?: boolean, route?: object, attempts?: object[],
   *   usage?: object, finish?: string, toolSupport?: string, degraded?: object[], policy?: object}>}
   */
  async function review(binding, ctx = {}) {
    const cfg = ctx.cfg ?? {};
    const language = cfg.language?.agent === 'zh' ? 'zh' : 'en';
    const reviewer = cfg.reviewer ?? {};
    const timeoutMs = reviewer.timeoutMs;
    const meta = {
      approvalId: binding?.approvalId,
      callId: binding?.callId,
      sessionId: binding?.sessionId,
      language,
      route: undefined,
      attempts: [],
      usage: {},
      finish: undefined,
      policy: undefined,
      materials: undefined,
      tools: { rounds: 0, calls: 0, failures: 0 },
      toolMs: 0,
      degraded: [],
      failureCode: undefined,
      timedOut: false,
      cancelled: false,
      reviewerTimeoutMs: timeoutMs,
    };
    let recorded = false;
    const record = (result) => {
      if (recorded) return result;
      recorded = true;
      meta.kind = result.kind;
      meta.reason = result.reason;
      meta.risk = result.risk;
      meta.failureCode = result.failureCode;
      try {
        deps.record?.({ ...meta });
      } catch (error) {
        log.warn(`审查记录回调失败：${String(error?.message ?? error)}`);
      }
      return result;
    };
    const resultWithMeta = (fields) => ({ ...meta, ...fields });
    const failure = (code, detail, extra = {}) => record(resultWithMeta({
      kind: 'failure',
      reason: reviewFailureText(language, code, detail),
      failureCode: code,
      ...(meta.finish === undefined ? {} : { finishReason: meta.finish }),
      ...(meta.truncated === true ? { truncated: true } : {}),
      ...extra,
    }));
    const timeout = (code = 'timeout', detail) => {
      meta.timedOut = true;
      return record(resultWithMeta({
        kind: 'timeout',
        reason: reviewFailureText(language, code, detail),
        failureCode: code,
        finishReason: 'timeout',
      }));
    };
    const cancelled = () => {
      meta.cancelled = true;
      return record(resultWithMeta({
        kind: 'failure',
        reason: reviewFailureText(language, 'cancelled'),
        failureCode: 'cancelled',
        finishReason: 'cancelled',
      }));
    };

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MS_MAX) {
      return failure('reviewer-config-invalid', 'reviewer.timeoutMs');
    }
    const startedAt = Number.isFinite(binding?.startedAt) ? binding.startedAt : now();
    const deadlineAt = Number.isFinite(ctx.deadlineAt) ? ctx.deadlineAt : startedAt + timeoutMs;
    if (timeoutMs === 0 || now() >= deadlineAt) {
      meta.timedOut = true;
      return timeout('timeout');
    }
    if (ctx.signal?.aborted === true) {
      meta.cancelled = true;
      return cancelled();
    }

    const temperature = reviewer.temperature;
    if (temperature !== undefined && !(typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2)) {
      return failure('reviewer-config-invalid', 'reviewer.temperature');
    }
    const maxTokens = reviewer.maxTokens;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) return failure('reviewer-config-invalid', 'reviewer.maxTokens');

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let timer;
    let releaseSlot;
    const onAbort = () => {
      externallyAborted = true;
      controller.abort(ctx.signal?.reason);
    };
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      ctx.signal?.removeEventListener?.('abort', onAbort);
    };
    const stopState = () => {
      if (externallyAborted || ctx.signal?.aborted === true) return 'cancelled';
      if (timedOut || deadlineAt - now() <= 0) return 'timeout';
      return undefined;
    };
    const stopResult = () => {
      const state = stopState();
      if (state === 'cancelled') {
        meta.cancelled = true;
        return cancelled();
      }
      if (state === 'timeout') {
        meta.timedOut = true;
        return timeout('timeout');
      }
      return undefined;
    };
    const signal = controller.signal;
    const remaining = () => Math.max(0, deadlineAt - now());
    try {
      ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('review-timeout'));
      }, remaining());
      timer.unref?.();

      const llm = llmOf();
      const direct = stopResult();
      if (direct !== undefined) return direct;
      if (llm === null || llm === undefined) return failure('no-llm');

      let parent;
      try {
        parent = parentModelOf(binding?.requester);
      } catch {
        parent = undefined;
      }
      let sessionChoice;
      if (typeof deps.sessionChoiceOf === 'function') {
        try {
          sessionChoice = await deps.sessionChoiceOf(binding?.sessionId, binding);
        } catch (error) {
          meta.degraded.push({ layer: 'session', code: 'session-choice-read-failed', detail: String(error?.message ?? error) });
          log.warn(`会话级审查模型读取失败，按未设置继续：${String(error?.message ?? error)}`);
        }
      }
      const routeResult = await resolveReviewerRoute({
        llm,
        reviewer,
        sessionChoice,
        parent,
        toolSupport,
        signal,
      });
      meta.degraded.push(...(routeResult.notes ?? []));
      const afterRoute = stopResult();
      if (afterRoute !== undefined) return afterRoute;
      if (routeResult.ok !== true) return failure(routeResult.code, routeResult.detail);
      const route = routeResult.route;
      meta.route = {
        layer: route.layer,
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        effortRequested: route.effortRequested,
        followParent: route.followParent,
        match: route.match,
        contextWindow: route.contextWindow,
        defaultMaxTokens: route.defaultMaxTokens,
        toolSupport: route.toolSupport,
        windowKnown: route.plan?.windowKnown,
        inputBudget: route.plan?.inputBudget,
        outputReserve: route.plan?.outputReserve,
        reserveClamped: route.plan?.reserveClamped,
        minimumInput: route.plan?.minimumInput,
        rawReserve: route.plan?.rawReserve,
        windowNotes: route.plan?.notes,
      };
      for (const note of route.notes ?? []) log.warn(`审查路由降级：${note.layer}:${note.code}${note.detail ? ` (${note.detail})` : ''}`);

      if (limiter !== null) {
        try {
          limiter.update(cfg.concurrency?.models);
          releaseSlot = await limiter.acquire(route, { signal, deadlineAt });
        } catch (error) {
          const state = stopState();
          if (state === 'cancelled') return cancelled();
          if (state === 'timeout') return timeout('model-capacity-wait');
          return failure(error?.code === 'timeout' ? 'model-capacity-wait' : 'model-call-failed', String(error?.message ?? error));
        }
        const afterSlot = stopResult();
        if (afterSlot !== undefined) return afterSlot;
      }

      const services = servicesOf(binding) ?? {};
      const reader = readerFactory({ sessionQuery: services.sessionQuery, sessionController: services.sessionController, signal });
      let materials;
      const assembleReviewMaterials = () => assembleContext({
        binding,
        cfg,
        reader,
        cache: deps.cache,
        agent: binding?.requester,
        signal,
        now,
        modelInfo: {
          contextWindow: route.contextWindow,
          defaultMaxTokens: route.defaultMaxTokens,
          maxTokens,
        },
        readCurrentInstructions: services.readCurrentInstructions,
      });
      // 阶段上报（design §7.1）：取得运行位后的材料装配属于 `assembling`，首次模型请求前才进入 `reviewing`；
      // 运行时据此分列 assembleMs 与 reviewMs，不在端口之外假定装配已经结束。
      ctx.onStage?.('assembling');
      try {
        materials = await assembleReviewMaterials();
      } catch (error) {
        return failure('context-assembly-failed', String(error?.message ?? error));
      }
      const afterAssembly = stopResult();
      if (afterAssembly !== undefined) return afterAssembly;
      meta.materials = {
        cutSeq: materials.cutSeq,
        incomplete: materials.incomplete === true,
        cacheAction: materials.cacheAction,
        estimatedTokens: materials.budget?.estimatedTokens,
        estimatedBytes: materials.budget?.estimatedBytes,
        estimatedChars: materials.budget?.estimatedChars,
        windowKnown: materials.budget?.windowKnown,
        contextWindow: materials.budget?.contextWindow,
        inputBudget: materials.budget?.inputBudget,
        outputReserve: materials.budget?.outputReserve,
        reserveClamped: materials.budget?.reserveClamped,
        minimumInput: materials.budget?.minimumInput,
        rawReserve: materials.budget?.rawReserve,
        assemblyFailed: materials.budget?.assemblyFailed === true,
        omissions: materials.materialStatus?.omissions?.length ?? 0,
        readFailures: materials.materialStatus?.readFailures?.length ?? 0,
      };
      const materialStatus = materials.materialStatus ?? {};
      meta.contextSources = Array.isArray(materialStatus.sources) ? materialStatus.sources : [];
      meta.contextOmissions = Array.isArray(materialStatus.omissions) ? materialStatus.omissions : [];
      meta.usedSummary = Array.isArray(materialStatus.summaries) ? materialStatus.summaries : [];
      meta.pendingInputs = materialStatus.pendingInput ?? { nextTurn: 0, nextStep: 0 };
      meta.investigation = { rounds: 0, calls: 0, failures: 0, tools: [] };
      if (materials.budget?.assemblyFailed === true) {
        return failure('context-assembly-failed', materials.budget.assemblyFailureReason);
      }

      let policyResult;
      try {
        policyResult = policyStore.load(language);
      } catch (error) {
        policyResult = { status: 'read-failed', reason: String(error?.message ?? error) };
      }
      meta.policy = {
        status: policyResult?.status ?? 'not-loaded',
        ...(policyResult?.digest === undefined ? {} : { digest: policyResult.digest }),
        ...(Array.isArray(policyResult?.missing) ? { missing: policyResult.missing } : {}),
        ...(policyResult?.reason === undefined ? {} : { reason: policyResult.reason }),
      };

      let tools;
      const prepareTools = (nextMaterials) => createReviewTools({
        fs: services.fs,
        reader,
        materials: nextMaterials,
        binding,
        signal,
        deadline: remaining,
        now,
        language,
        filterEvents: services.sessionQuery?.filterEvents,
      });
      try {
        tools = prepareTools(materials);
      } catch (error) {
        return failure('context-assembly-failed', `investigation tools: ${String(error?.message ?? error)}`);
      }
      const toolSchemas = tools.definitions.map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }));
      const interpreterHint = reviewer.interpreterHints === true ? interpreterHintOf(binding) : undefined;
      const system = buildSystemPrompt({
        language,
        policy: policyResult,
        interpreterHint,
        toolDefinitions: tools.definitions,
      });
      let materialsText = buildMaterialsMessage(materials, language);
      let reminder;
      let lastFailure;

      ctx.onStage?.('reviewing');
      for (let attemptNo = 1; attemptNo <= MAX_REVIEW_ATTEMPTS; attemptNo += 1) {
        const beforeAttempt = stopResult();
        if (beforeAttempt !== undefined) return beforeAttempt;
        const text = reminder === undefined ? materialsText : `${materialsText}\n\n${reminder}`;
        const messages = [textMessage(text)];
        const attempt = await runAttempt({ attemptNo, messages, toolSchemas, system, route, language, llm, tools });
        attempt.meta.outcome = attempt.kind;
        attempt.meta.failureCode = attempt.code;
        attempt.meta.detail = attempt.detail;
        if (attempt.meta.finish !== undefined) meta.finish = attempt.meta.finish;
        for (const field of ['prompt', 'input', 'reasoning', 'output', 'truncated']) {
          if (attempt.meta[field] !== undefined) meta[field] = attempt.meta[field];
        }
        meta.attempts.push(attempt.meta);
        addUsage(meta.usage, attempt.meta.usage);
        if (attempt.kind === 'conclusion') {
          const conclusion = attempt.conclusion;
          meta.toolSupport = toolSupport.get(route.provider, route.model) ?? route.toolSupport;
          if (conclusion.outcome === 'allow') {
            // 允许前变化复核（design §3.8）：模型结论形成后，按原切点只看新增相关材料与 inbox。
            ctx.onStage?.('rechecking');
            let changes;
            try {
              changes = await detectChanges({ materials, reader, agent: binding?.requester, signal, now });
            } catch (error) {
              return failure('recheck-failed', String(error?.message ?? error));
            }
            meta.recheck = {
              changed: changes.changed === true,
              incomplete: changes.incomplete === true,
              relevant: changes.relevant?.length ?? 0,
              inbox: changes.inbox?.length ?? 0,
              ...(changes.reason === undefined ? {} : { reason: changes.reason }),
            };
            // 页游标竞争或瞬时读取失败：有界重新装配后重试一次，只有仍无法确认完整才拒绝。
            // 重新装配后的材料是新的切点，按“上下文已变化”重判，不能用旧结论直接允许。
            let reassembledDuringRecheck = false;
            if (changes.incomplete === true) {
              const stop = stopState();
              if (stop === 'cancelled') return cancelled();
              if (stop === 'timeout') return timeout();
              if (attemptNo >= MAX_REVIEW_ATTEMPTS) return failure('recheck-incomplete', changes.reason ?? 'changes-incomplete');
              ctx.onStage?.('assembling');
              try {
                materials = await assembleReviewMaterials();
                reassembledDuringRecheck = true;
                meta.recheck.recovered = true;
                meta.recheck.changed = true;
                meta.recheck.incomplete = false;
                changes = { changed: true, incomplete: false, relevant: [], inbox: [], recovered: true, reason: changes.reason };
              } catch (error) {
                return failure('recheck-incomplete', `recheck reassembly: ${String(error?.message ?? error)}`);
              }
            }
            if (changes.changed === true) {
              if (attemptNo >= MAX_REVIEW_ATTEMPTS) return failure('context-changed', 'materials changed during review');
              if (reassembledDuringRecheck !== true) {
                ctx.onStage?.('assembling');
                try {
                  materials = await assembleReviewMaterials();
                } catch (error) {
                  return failure('context-assembly-failed', `recheck assembly: ${String(error?.message ?? error)}`);
                }
              }
              meta.materials = {
                cutSeq: materials.cutSeq,
                incomplete: materials.incomplete === true,
                cacheAction: materials.cacheAction,
                estimatedTokens: materials.budget?.estimatedTokens,
                assemblyFailed: materials.budget?.assemblyFailed === true,
                omissions: materials.materialStatus?.omissions?.length ?? 0,
                readFailures: materials.materialStatus?.readFailures?.length ?? 0,
              };
              const materialStatus = materials.materialStatus ?? {};
              meta.contextSources = Array.isArray(materialStatus.sources) ? materialStatus.sources : [];
              meta.contextOmissions = Array.isArray(materialStatus.omissions) ? materialStatus.omissions : [];
              meta.usedSummary = Array.isArray(materialStatus.summaries) ? materialStatus.summaries : [];
              meta.pendingInputs = materialStatus.pendingInput ?? { nextTurn: 0, nextStep: 0 };
              if (materials.budget?.assemblyFailed === true) return failure('context-assembly-failed', materials.budget.assemblyFailureReason);
              materialsText = buildMaterialsMessage(materials, language);
              try {
                tools = prepareTools(materials);
              } catch (error) {
                return failure('context-assembly-failed', `recheck investigation tools: ${String(error?.message ?? error)}`);
              }
              ctx.onStage?.('reviewing');
              reminder = language === 'zh'
                ? '审查期间请求上下文发生了变化。请只根据最新材料重新判断，返回一个完整 JSON 结论。'
                : 'The request context changed during review. Re-evaluate using only the latest materials and return one complete JSON conclusion.';
              continue;
            }
          }
          return record(resultWithMeta({
            kind: conclusion.outcome === 'allow' ? 'model-allow' : 'model-deny',
            reason: reviewConclusionDetail(language, conclusion),
            risk: conclusion.risk_level,
            authorization: conclusion.user_authorization,
            rationale: conclusion.rationale,
            riskSource: conclusion.riskSource,
            authorizationSource: conclusion.authorizationSource,
            rationaleSource: conclusion.rationaleSource,
            truncated: meta.truncated === true || conclusion.rationaleTruncated === true,
            finishReason: meta.finish,
          }));
        }
        if (attempt.kind === 'timeout') {
          meta.timedOut = true;
          return timeout(attempt.code ?? 'timeout', attempt.detail);
        }
        if (attempt.kind === 'cancelled') {
          meta.cancelled = true;
          return cancelled();
        }
        lastFailure = attempt;
        if (attempt.retryable !== true || attemptNo >= MAX_REVIEW_ATTEMPTS) break;
        if (attempt.parseFailure === true) reminder = retryFormatReminder(language, attempt.parseCode ?? 'invalid JSON');
        else reminder = undefined;
        if (attempt.waitMs !== undefined && attempt.waitMs > 0) {
          if (attempt.waitMs >= remaining()) {
            return failure('rate-limit-wait-exceeded');
          }
          const waited = await waitUntil(attempt.waitMs, signal, deadlineAt, now);
          if (waited === 'aborted') {
            const state = stopResult();
            return state ?? cancelled();
          }
          if (waited === 'deadline') return timeout('timeout');
        }
      }
      if (lastFailure === undefined) return failure('stream-failure');
      if (lastFailure.parseFailure === true) return failure('parse-invalid', lastFailure.parseCode);
      if (lastFailure.code === 'empty-response') return failure('empty-response');
      if (lastFailure.toolRejected === true) return failure('tools-unsupported', lastFailure.detail);
      const finalCode = lastFailure.code;
      if (finalCode === 'truncated') return failure('truncated');
      if (finalCode === 'rate-limited' || finalCode === 'provider-wait-unavailable') return failure('rate-limit-wait-exceeded', lastFailure.detail);
      if (finalCode === 'missing-finish' || finalCode === 'data-after-finish' || finalCode === 'invalid-tool-arguments'
        || finalCode === 'invalid-tool-call' || finalCode === 'invalid-chunk') {
        return failure('stream-failure', finalCode);
      }
      if (typeof finalCode === 'string' && /AUTH|CREDENTIAL|API_KEY|LOGIN|FORBIDDEN/u.test(finalCode)) return failure('login-missing', finalCode);
      return failure('stream-failure', finalCode ?? lastFailure.detail);
    } catch (error) {
      log.warn(`审查内部异常：${String(error?.message ?? error)}`);
      return failure('stream-failure', String(error?.message ?? error));
    } finally {
      if (typeof releaseSlot === 'function') releaseSlot();
      cleanup();
      if (controller.signal.aborted !== true) {
        try {
          controller.abort();
        } catch {
          // 收尾中止失败不影响已形成的结论。
        }
      }
    }

    /**
     * 执行一次“决定尝试”。尝试内部的工具轮不单独计为尝试；每次重建输入不接续残缺回复。
     * @param {object} input
     * @returns {Promise<object>}
     */
    async function runAttempt({ attemptNo, messages, toolSchemas, system, route, language: attemptLanguage, llm, tools }) {
      const attemptMeta = {
        attempt: attemptNo,
        startedAt: now(),
        toolRounds: 0,
        toolCalls: 0,
        toolFailures: 0,
        toolMs: 0,
        usage: {},
        finish: undefined,
        route: { provider: route.provider, model: route.model, effort: route.effort, layer: route.layer },
      };
      const captureFull = cfg.ui?.trace?.capture === 'full';
      if (captureFull || cfg.audit?.includePrompt === true) {
        attemptMeta.prompt = system.text;
        attemptMeta.input = messages.map((message) => (Array.isArray(message.content)
          ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '')).join('\n');
      }
      let assistantSeq = 0;
      try {
        while (true) {
          const state = stopState();
          if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
          if (state === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          const options = {
            provider: route.provider,
            model: route.model,
            messages,
            tools: toolSchemas,
            signal,
            system: system.text,
          };
          if (route.effort !== 'none') options.reasoningEffort = route.effort;
          if (reviewer.temperature !== undefined) options.temperature = reviewer.temperature;
          if (reviewer.maxTokens > 0) options.maxTokens = reviewer.maxTokens;
          let iterable;
          try {
            iterable = llm.stream(options);
          } catch (error) {
            const classification = classifyStreamFailure({ thrown: error, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          if (iterable === null || iterable === undefined || typeof iterable[Symbol.asyncIterator] !== 'function') {
            return {
              kind: 'failure',
              retryable: false,
              code: 'stream-failure',
              detail: 'llm.stream did not return an AsyncIterable',
              meta: attemptMeta,
            };
          }
          const assembler = new ReviewStreamAssembler();
          let consumed;
          try {
            consumed = await consumeWithAbort(iterable, assembler, signal);
          } catch (error) {
            const classification = classifyStreamFailure({ thrown: error, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          if (consumed.aborted === true) {
            const state = stopState();
            if (state === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
            return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
          }
          const assembled = assembler.result();
          addUsage(attemptMeta.usage, assembled.usage);
          attemptMeta.finish = finishTag(assembled.finish);
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.reasoning !== undefined) attemptMeta.reasoning = assembled.reasoning;
          if ((captureFull || cfg.audit?.includeRaw === true) && assembled.text !== undefined) attemptMeta.output = assembled.text;
          if (assembled.finish?.kind === 'max-tokens') attemptMeta.truncated = true;
          if (assembled.ok !== true) {
            const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          const finish = assembled.finish;
          if (finish.kind === 'stop' || finish.kind === 'tool-calls' || finish.kind === 'max-tokens') {
            toolSupport.set(route.provider, route.model, 'supported');
          }
          if (finish.kind === 'max-tokens') {
            return { kind: 'failure', retryable: false, code: 'truncated', meta: attemptMeta };
          }
          if (finish.kind === 'error' || finish.kind === 'aborted') {
            const classification = classifyStreamFailure({ assembled, timedOut, cancelled: externallyAborted });
            return attemptFailure(classification, attemptMeta, route);
          }
          if (finish.kind === 'tool-calls') {
            messages.push({
              id: nextMessageId(),
              role: 'assistant',
              source: { kind: 'model', provider: route.provider, model: route.model },
              content: [
                ...(assembled.text.length > 0 ? [{ type: 'text', text: assembled.text }] : []),
                ...assembled.toolCalls.map((call) => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.raw })),
              ],
            });
            for (const call of assembled.toolCalls) {
              const toolState = stopState();
              if (toolState === 'cancelled') return { kind: 'cancelled', meta: attemptMeta, code: 'cancelled' };
              if (toolState === 'timeout') return { kind: 'timeout', meta: attemptMeta, code: 'timeout' };
              let execution;
              const toolStartedAt = now();
              try {
                execution = await tools.execute(call.name, call.arguments);
              } finally {
                const elapsed = Math.max(0, now() - toolStartedAt);
                attemptMeta.toolMs += elapsed;
                meta.toolMs += elapsed;
              }
              attemptMeta.toolCalls += 1;
              if (execution.isError === true) {
                attemptMeta.toolFailures += 1;
                meta.tools.failures += 1;
              }
              meta.investigation.calls += 1;
              if (execution.isError === true) meta.investigation.failures += 1;
              meta.investigation.tools.push({
                name: call.name,
                status: execution.isError === true ? 'error' : 'ok',
                ...(execution.truncated === true ? { truncated: true } : {}),
              });
              messages.push({
                id: nextMessageId(),
                role: 'tool',
                source: { kind: 'tool', callId: call.id },
                toolCallId: call.id,
                isError: execution.isError === true,
                content: [{ type: 'text', text: execution.text }],
              });
            }
            attemptMeta.toolRounds += 1;
            meta.tools.rounds += 1;
            meta.tools.calls += assembled.toolCalls.length;
            meta.investigation.rounds = meta.tools.rounds;
            continue;
          }
          if (assembled.text.trim().length === 0) {
            return { kind: 'failure', retryable: true, code: 'empty-response', meta: attemptMeta };
          }
          const parsed = parseConclusion(assembled.text);
          if (parsed.ok !== true) {
            return {
              kind: 'failure',
              // 需求 §4.4：解析失败与结论一致性无效不擅自增加重试；只按首次结论未取得处理。
              retryable: false,
              parseFailure: true,
              parseCode: parsed.code,
              code: 'parse-invalid',
              detail: parsed.detail,
              meta: attemptMeta,
            };
          }
          return { kind: 'conclusion', conclusion: parsed.conclusion, meta: attemptMeta };
        }
      } catch (error) {
        return {
          kind: 'failure',
          retryable: false,
          code: 'stream-failure',
          detail: String(error?.message ?? error),
          meta: attemptMeta,
        };
      }
    }

    function attemptFailure(classification, attemptMeta, route) {
      if (classification === undefined) {
        return { kind: 'failure', retryable: false, code: 'stream-failure', meta: attemptMeta };
      }
      if (classification.toolRejected === true) {
        toolSupport.set(route.provider, route.model, 'unsupported');
        meta.toolSupport = 'unsupported';
      }
      if (classification.kind === 'timeout') return { kind: 'timeout', code: classification.code, meta: attemptMeta };
      if (classification.kind === 'cancelled') return { kind: 'cancelled', code: classification.code, meta: attemptMeta };
      return {
        kind: 'failure',
        retryable: classification.retryable,
        code: classification.code,
        detail: classification.detail,
        waitMs: classification.waitMs,
        toolRejected: classification.toolRejected,
        meta: attemptMeta,
      };
    }
  }

  return { review, toolSupport, modelLimiter: limiter };
}
