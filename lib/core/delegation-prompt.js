/**
 * 子代理模型可见的委派说明（design §5.1 第 2、3 组、§2.8）。
 *
 * 宿主在子会话作用域登记固定 `subagent:delegation`，在默认 `never` 时断言“需要审批的操作会被自动拒绝”。
 * 插件覆盖后实际是 `ask` 并由独立审查作答，固定句会误导子代理放弃重试；本模块只替换这一段固定句，
 * 并补一条状态句。两语文本按 `language.agent` 取，句子只陈述机制，不暗示用户同意任何具体操作。
 *
 * 替换发生在 `system-prompt/assemble` 的装配结果上，不改宿主注册；停用后宿主原文恢复。同一装配内按
 * 名称幂等替换，不唤醒或改写其他会话。
 *
 * @module dsh-approve-for-me/core/delegation-prompt
 */

/** 宿主的固定委派句名称。 */
export const HOST_DELEGATION_NAME = 'subagent:delegation';
/** 插件替换后的委派句名称。 */
export const PLUGIN_DELEGATION_NAME = 'approve-for-me:delegation';
/** 插件状态句名称。 */
export const STATUS_NAME = 'approve-for-me:status';
/** 根会话的子任务委派说明名称。 */
export const GUIDANCE_NAME = 'approve-for-me:delegation-guidance';
/** 状态句紧跟 `approval:policy`（宿主 `APPROVAL_POLICY = 115`）。 */
export const STATUS_ORDER = 116;

const DELEGATION = {
  zh: '你是被委派的子代理。你的权限范围在启动时已经固定，本会话不能扩大它。操作因为沙箱范围被拒绝、而工具结果说可以升权时，按工具说明用 `sandbox_permissions` 和 `justification` 把同一操作重送一次，由本会话的审批应答者决定（见下方状态说明）；不要换别的操作、不要换路径绕过。被拒绝就是对这次操作的终局：不要再重试，在回复里说明限制，让委派你的代理处理。其他代理发来的消息以 “Agent <名称> sent a message:” 开头；其他用户消息来自直接阅读本对话的人类用户。你仍可以给其他代理发消息协调，但要回复人类用户。',
  en: 'You are a delegated subagent. Your permission scope was fixed when you were started and cannot be widened from inside this session. When an operation is denied by the sandbox and the tool result says escalation is available, resubmit the same operation once with `sandbox_permissions` and a `justification` as the tool describes; this session\'s approval answerer decides (see the status note below). Do not switch to a different operation or route around the denial with another path. A denial is final for that operation: do not retry it; state the limitation in your reply so the delegating agent can handle it. Messages from other agents begin with "Agent <name> sent a message:". Other user messages come from the human user, who reads this conversation directly. You can still message other agents to coordinate, but answer the human user in your reply.',
};

const STATUS = {
  covered: {
    zh: '本会话的升权申请由 approve-for-me 独立自动审查作答，不会请求人工；拒绝即对这次操作终局。',
    en: 'Escalation requests in this session are answered by an independent approve-for-me review, never by a human; a denial is final for that operation.',
  },
  uncovered: {
    zh: '本会话的升权申请交给宿主配置的审批应答者处理，approve-for-me 当前不接管本会话。',
    en: 'Escalation requests in this session go to the host\'s configured approval answerers; approve-for-me is not covering this session.',
  },
};

const GUIDANCE = {
  zh: '新委派的子任务若由 approve-for-me 接管，在操作被沙箱拒绝且工具允许申请时，可自行申请升权，由独立审查决定。已有子任务按各自当前的审批设置处理。不要替它放宽权限，不要替它转述用户授权，也不要替它执行被拒绝的操作；子任务报告被拒绝时按终局对待，除非用户另行决定。',
  en: 'New subtasks covered by approve-for-me may request sandbox escalation themselves when the sandbox denies an operation and the tool offers escalation; an independent review decides. Existing subtasks follow their own current approval settings. Do not widen their permissions, do not relay user authorization on their behalf, and do not perform a denied operation for them; treat a reported denial as final unless the user decides otherwise.',
};

/**
 * 取当前语言的两语键；只认 `zh`，其余按英文（配置默认 `en`）。
 * @param {object} [cfg]
 * @returns {'zh'|'en'}
 */
export function languageOf(cfg) {
  return cfg?.language?.agent === 'zh' ? 'zh' : 'en';
}

/** @param {'zh'|'en'} lang */
export function delegationTextOf(lang) {
  return DELEGATION[lang] ?? DELEGATION.en;
}

/**
 * 状态句：`ask-written` 是插件曾写入 `ask` 但当前不接管；与 `uncovered` 用同一句。
 * @param {string|undefined} status
 * @param {'zh'|'en'} lang
 * @returns {string|undefined}
 */
export function statusTextOf(status, lang) {
  if (status === 'covered') return STATUS.covered[lang] ?? STATUS.covered.en;
  if (status === 'uncovered' || status === 'ask-written') return STATUS.uncovered[lang] ?? STATUS.uncovered.en;
  return undefined;
}

/** @param {'zh'|'en'} lang */
export function guidanceTextOf(lang) {
  return GUIDANCE[lang] ?? GUIDANCE.en;
}

/**
 * 在一个装配结果上做幂等替换。只改 `presentation.contexts`，不改变宿主 section、工具或变量。
 * @param {{contexts?: Array<{name?: string, text?: string}>}} presentation
 * @param {object} options
 * @param {object} [options.session] - 本次装配的会话。
 * @param {{promptStateOf: (id: string) => ({managed: boolean, status: string}|undefined)}} options.gate
 * @param {object} options.cfg - 生效配置。
 * @param {string} [options.currentPreset] - 根/主会话当前预设（仅根引导用）。
 * @param {(header: object) => {kind: string}} [options.classify] - 会话类别判定（测试可注入）。
 * @returns {boolean} 是否改动了装配。
 */
export function adaptPresentation(presentation, { session, gate, cfg, currentPreset, classify } = {}) {
  const contexts = Array.isArray(presentation?.contexts) ? presentation.contexts : undefined;
  const sessionId = typeof session?.id === 'string' ? session.id : undefined;
  if (contexts === undefined || sessionId === undefined) return false;
  const lang = languageOf(cfg);
  let changed = false;

  const state = typeof gate?.promptStateOf === 'function' ? gate.promptStateOf(sessionId) : undefined;
  if (state?.managed === true) {
    const text = statusTextOf(state.status, lang);
    if (text !== undefined) {
      // 先替换宿主固定句；没有该句（宿主已抑制）时不新增，避免改变没有委派说明的提示。
      const delegationIndex = contexts.findIndex((item) => item?.name === HOST_DELEGATION_NAME || item?.name === PLUGIN_DELEGATION_NAME);
      if (delegationIndex >= 0) {
        const current = contexts[delegationIndex];
        const nextText = delegationTextOf(lang);
        if (current.name !== PLUGIN_DELEGATION_NAME || current.text !== nextText) {
          contexts[delegationIndex] = { ...current, name: PLUGIN_DELEGATION_NAME, text: nextText };
          changed = true;
        }
      }
      // 状态句与固定句同一步进入装配：宿主在本步装配时还没有看到刚登记的 provider，必须手写进去。
      const statusIndex = contexts.findIndex((item) => item?.name === STATUS_NAME);
      if (statusIndex >= 0) {
        if (contexts[statusIndex].text !== text) {
          contexts[statusIndex] = { ...contexts[statusIndex], text };
          changed = true;
        }
      } else {
        const policyIndex = contexts.findIndex((item) => item?.name === 'approval:policy');
        const row = { name: STATUS_NAME, order: STATUS_ORDER, text };
        if (policyIndex >= 0) contexts.splice(policyIndex + 1, 0, row);
        else contexts.push(row);
        changed = true;
      }
    }
  }

  // 根侧说明只给命中接管名单、且插件确实接管子代理的主会话/分叉；`subagents=skip` 或 `mode=off`
  // 时子会话会交宿主，父会话不能继续声称“由独立审查决定”（design §5.1 第 2 组）。
  const kind = typeof classify === 'function' ? classify(session.header)?.kind : undefined;
  const listed = typeof currentPreset === 'string' && currentPreset !== 'auto' && Array.isArray(cfg?.trigger?.presets) && cfg.trigger.presets.includes(currentPreset);
  const reviewsSubagents = (cfg?.mode ?? 'rules') === 'rules' && (cfg?.trigger?.subagents ?? 'review') === 'review';
  if ((kind === 'main' || kind === 'fork') && listed && reviewsSubagents) {
    const lines = [guidanceTextOf(lang)];
    for (const [childId, rootId] of gate?.registeredRootOf ?? []) {
      if (rootId !== sessionId) continue;
      const child = gate.promptStateOf(childId);
      if (child?.status === 'never') {
        lines.push(`${JSON.stringify(childId)}: ${lang === 'zh' ? '宿主禁止申请升权' : 'the host does not permit escalation requests'}`);
        continue;
      }
      if (!child?.managed) continue;
      const answerer = child.status === 'covered'
        ? (lang === 'zh' ? '由 approve-for-me 独立审查' : 'independent approve-for-me review')
        : (lang === 'zh' ? '由宿主处理，approve-for-me 不接管' : 'handled by the host, not by approve-for-me');
      lines.push(`${JSON.stringify(childId)}: ${answerer}`);
    }
    const text = lines.join('\n');
    const guidanceIndex = contexts.findIndex((item) => item?.name === GUIDANCE_NAME);
    if (guidanceIndex >= 0) {
      if (contexts[guidanceIndex].text !== text) {
        contexts[guidanceIndex] = { ...contexts[guidanceIndex], text };
        changed = true;
      }
    } else {
      contexts.push({ name: GUIDANCE_NAME, text });
      changed = true;
    }
  }
  return changed;
}
