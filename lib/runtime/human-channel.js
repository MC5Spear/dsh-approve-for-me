/**
 * 人工卡片通道（design §7.2、§7.3、§7.5；需求 §4.1）。
 *
 * 同一审批 id 对应一张卡片与同一状态源：审查期间显示的可作答卡片（`phase='review'`）与
 * 审查结束后转人工的卡片（`phase='handoff'`）共用登记，切换阶段不更换审批 id。
 *
 * 人工等待时限（design §7.5）：固定从真正转交人工的时刻起算 `human.timeoutMs`（没有 `timeoutFrom` 设置）。
 * `human.timeoutMs=0` 或已经到点时立即超时、不显示可答卡片。
 *
 * 卡片倒计时与人工仲裁分开（design §7.5、§10.4）：审查阶段显示审查预算的真实剩余，
 * 转人工后显示人工等待的剩余；人工截止只用于作答有效性与可答性判定，不冒充审查倒计时。
 * 审查截止由运行时在可知时写入（`setReviewDeadline`）——排队默认不消耗审查预算时未知，
 * 取得执行位后才确定；排队计入审查预算时登记即已知。审查预算到点仍由运行时中止审查，
 * 本模块不据此结束登记。
 *
 * 作答有效性（design §7.2）：应答 RPC 在进入时用单调时钟记录接收时刻；接收时刻在截止之前的答复
 * 有效，即使服务端随后处理时已略过截止。超时任务与有效答复都通过同一登记竞争：先到者兑现，
 * 之后另一方成为迟到（`release` 后的点击返回 `no-pending`，不改判、不重复通知）。
 *
 * 审查期间的人工截止到点只让卡片失效，不结束审查：`awaitAnswer` 只在真实作答时兑现，
 * 审查先结算时由调用方 `endReviewPhase` 断开抢答等待并让卡片不可答。
 *
 * 委派子代理没有人工备用：调用方不会为其 `open`；即便误传，`answer` 也返回 `no-pending`，
 * 不创建可答状态。
 *
 * 卡片动作文本（design §10.4、§10.1、§8.1）：shell 类工具取顶层 `command`／`cmd`，`run_code` 取
 * `code` 程序体；都没有时卡片显示「参数无可展示命令文本」、没有摘要标识、不显示展开。
 * `pendingState` 轮询只带预览（2048 字节，按 UTF-8 边界截断）与全文摘要标识，完整文本经
 * `pendingCommand` 按需取得。审批结算后全文保留 30 秒宽限期（按结算时刻自主计时，不依赖客户端
 * 撤回），宽限期内仍可取，之后返回 `not-found`。空串永远不是完整动作。卡片是面向用户本人的
 * 出口，不做脱敏、不受通知字节裁剪影响、接收方不扩大到其他会话。
 *
 * 本模块是内存态，随运行时生命周期存在；不写宿主事件。时钟与计时器可注入。
 * @module dsh-approve-for-me/runtime/human-channel
 */
import { createHash } from 'node:crypto';
import { monotonicNowMs, wallNowMs, nextArrivalSequence } from '../monotonic-clock.js';
import { PENDING_CAUSES } from './stages.js';

/** 卡片命令预览的字节上限（只影响显示，不影响审批）。 */
const COMMAND_MAX_BYTES = 2048;

/** 结算后全文仍可经 `pendingCommand` 取得的宽限期（毫秒；design §10.1 机制常量，不进配置）。 */
export const COMMAND_GRACE_MS = 30_000;

/** 只保留有限数（其余按未知处理，不从其它值推断截止）。 */
const finiteOrUndefined = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** 按字节上限截断显示文本（退到完整 UTF-8 边界）。 */
function clipText(text, maxBytes) {
  if (typeof text !== 'string') return '';
  const bytes = Buffer.from(text, 'utf8');
  if (maxBytes <= 0 || bytes.length <= maxBytes) return text;
  // 省略号本身占 3 字节：保留空间，保证结果总字节不超上限。
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

/**
 * 从已绑定参数取卡片动作文本（design §10.4）：`run_code` 取顶层 `code` 程序体；其余工具取顶层
 * `command`／`cmd`。只认字符串，空串与缺字段都返回 `''`（空串永远不是完整动作）。
 * @param {unknown} args - 已绑定的工具参数。
 * @param {unknown} [toolName] - 工具名（`run_code` 取 `code`）。
 * @returns {string}
 */
export function commandTextOf(args, toolName) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return '';
  if (toolName === 'run_code') return typeof args.code === 'string' ? args.code : '';
  if (typeof args.command === 'string') return args.command;
  if (typeof args.cmd === 'string') return args.cmd;
  return '';
}

/** 卡片默认摘要的参数排除键：正文、程序体与命令本身不因较短就进入默认视图。 */
const SUMMARY_EXCLUDED_KEYS = new Set([
  'content', 'code', 'text', 'body', 'patch', 'diff', 'old_string', 'new_string',
  'command', 'cmd', 'program', 'script', 'stdin', 'input', 'output', 'data',
]);
const SUMMARY_VALUE_MAX_CODEPOINTS = 200;
const SUMMARY_VALUE_LINES = 4;
const SUMMARY_MAX_LINES = 8;
const SUMMARY_MAX_BYTES = 512;
/** 缩进是排版：续行固定 4 个空格，计入 512 字节（design §10.4）。 */
const SUMMARY_CONTINUATION_INDENT = '    ';

/** 显示行切分：只按 LF、CR 切分，CRLF 算一行；保留原分隔符以便输出仍按真实字符显示。 */
function splitDisplayLines(text) {
  const lines = [];
  let start = 0;
  const pattern = /\r\n|\r|\n/gu;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    lines.push({ text: text.slice(start, match.index), breakAfter: match[0] });
    start = match.index + match[0].length;
  }
  lines.push({ text: text.slice(start), breakAfter: '' });
  return lines;
}

/** 把一项的显示行拼回文本：行间沿用原分隔符（缩进已在续行文本里）。 */
function joinDisplayLines(entries) {
  return entries
    .map((entry, index) => `${entry.text}${index < entries.length - 1 ? entry.breakAfter : ''}`)
    .join('');
}

/**
 * 参数摘要：只处理顶层键，返回 `key=value` 行；正文键、超长值与和申请理由相同的值不进入。
 * 字符串值原样显示（反斜杠、引号、`=`、制表符、换行与回车都是真实字符，换行分隔符不改写），
 * 多行值的续行缩进 4 个空格；单个值至多占 4 个显示行（超出时省略号加在第 4 行末尾、丢掉收尾
 * 引号），摘要至多 8 个显示行（按最终文本行计，加到会超出的项只保留放得下的整行并在最后一行
 * 末尾加省略号、其后键不再加入），512 字节按最终文本的 UTF-8 字节数。对象、数组值与含其他控制
 * 或换行字符（制表、换行、回车以外的其余 0x00–0x1F 控制字符、DEL、0x80–0x9F 控制字符、U+2028、U+2029）的字符串
 * 值不进入摘要，展开后看原始 JSON。
 * 返回空串表示没有可默认显示的行，但仍可展开全文。
 * @param {Record<string, unknown>} args
 * @param {string} [reason]
 * @returns {string}
 */
export function actionSummaryOf(args, reason = '') {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return '';
  const lines = [];
  // 8 行按显示后的文本行计：多行值占它的显示行数，不是一项一行。
  let usedLines = 0;
  for (const [key, value] of Object.entries(args)) {
    if (SUMMARY_EXCLUDED_KEYS.has(key)) continue;
    if (value === undefined) continue;
    let entries; // 该项的显示行：首行带 `key=` 前缀（字符串值带开引号），续行带缩进。
    let closing = null; // 完整显示时最后一行要补的收尾引号（被截断的字符串值不补）。
    if (typeof value === 'string') {
      // 长度限制按原值码点，不把引号与缩进开销算进用户值。
      if ([...value].length > SUMMARY_VALUE_MAX_CODEPOINTS) continue;
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) continue;
      entries = splitDisplayLines(value).map((line, index) => ({
        text: `${index === 0 ? `${key}="` : SUMMARY_CONTINUATION_INDENT}${line.text}`,
        breakAfter: line.breakAfter,
      }));
      closing = '"';
    } else if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      entries = [{ text: `${key}=${String(value)}`, breakAfter: '' }];
    } else {
      continue; // 对象与数组不进入摘要：展开后看原始 JSON。
    }
    if (reason.length > 0) {
      const serialized = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
      if (serialized === reason) continue;
    }
    // 单值至多占 4 个显示行：超出部分截去，省略号加在第 4 行末尾，丢掉收尾引号（展开后看全文）。
    if (entries.length > SUMMARY_VALUE_LINES) {
      entries = entries.slice(0, SUMMARY_VALUE_LINES);
      entries[entries.length - 1].text += '…';
      entries[entries.length - 1].breakAfter = '';
      closing = null;
    }
    const remaining = SUMMARY_MAX_LINES - usedLines;
    if (remaining <= 0) break;
    if (entries.length > remaining) {
      // 按 8 行预算：加到会超出 8 行的这一项只保留放得下的整行（不做字节内切），省略号加在
      // 最后保留行的末尾（与字节截断同一个省略号，不单独占一行）；连第一行都放不下时不保留
      // 任何行（不留只有省略号的行）。被截断的这一项及其后的键都不再加入。
      const kept = entries.slice(0, remaining);
      kept[kept.length - 1].text += '…';
      kept[kept.length - 1].breakAfter = '';
      lines.push(joinDisplayLines(kept));
      usedLines += kept.length;
      break;
    }
    if (closing !== null) entries[entries.length - 1].text += closing;
    lines.push(joinDisplayLines(entries));
    usedLines += entries.length;
  }
  if (lines.length === 0) return '';
  const text = lines.join('\n');
  return Buffer.byteLength(text, 'utf8') > SUMMARY_MAX_BYTES ? clipText(text, SUMMARY_MAX_BYTES) : text;
}

/**
 * 卡片动作种类与全文：`command`／`program`／`arguments`／`none`。
 * `run_code` 先判 `code`，不再回退到同名 `command` 键；数组根没有参数摘要，只给全文。
 * @param {unknown} args
 * @param {unknown} toolName
 * @param {object} [options]
 * @param {boolean} [options.unparsed]
 * @param {string} [options.reason]
 * @returns {{kind: 'command'|'program'|'arguments'|'none', text: string, summary: string}}
 */
export function actionTextOf(args, toolName, { unparsed = false, reason = '' } = {}) {
  if (args === null || typeof args !== 'object') return { kind: 'none', text: '', summary: '' };
  if (toolName === 'run_code') {
    if (typeof args.code === 'string' && args.code.length > 0) return { kind: 'program', text: args.code, summary: '' };
    return { kind: 'none', text: '', summary: '' };
  }
  if (typeof args.command === 'string' && args.command.length > 0) return { kind: 'command', text: args.command, summary: '' };
  if (typeof args.cmd === 'string' && args.cmd.length > 0) return { kind: 'command', text: args.cmd, summary: '' };
  if (unparsed === true) {
    const raw = typeof args.raw === 'string' ? args.raw : '';
    return raw.length > 0 ? { kind: 'arguments', text: raw, summary: '' } : { kind: 'none', text: '', summary: '' };
  }
  if (Array.isArray(args)) {
    return args.length > 0 ? { kind: 'arguments', text: JSON.stringify(args, null, 2), summary: '' } : { kind: 'none', text: '', summary: '' };
  }
  if (Object.keys(args).length === 0) return { kind: 'none', text: '', summary: '' };
  return { kind: 'arguments', text: JSON.stringify(args, null, 2), summary: actionSummaryOf(args, reason) };
}

/**
 * 全文摘要标识（design §10.4）：由完整文本的 SHA-256 前 16 位与 UTF-8 字节数组成，稳定且随文本
 * 变化；客户端按它缓存全文，`pendingCommand` 原样带回以便核对。
 * @param {string} text - 完整动作文本。
 * @returns {string} 形如 `sha256:<16 hex>:<bytes>`。
 */
export function commandDigestOf(text) {
  const bytes = Buffer.from(text, 'utf8');
  return `sha256:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}:${bytes.length}`;
}

/**
 * 建立人工通道。
 * @param {object} [deps]
 * @param {() => number} [deps.now] - 单调毫秒（缺省 `monotonicNowMs`）。
 * @param {() => number} [deps.wallNow] - 墙钟毫秒（缺省 `wallNowMs`）。
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @returns {object} 通道句柄。
 */
export function createHumanChannel({ now = monotonicNowMs, wallNow = wallNowMs, setTimeout: schedule = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout } = {}) {
  /** approvalId → 登记项。 */
  const entries = new Map();
  /**
   * approvalId → 结算后的全文保留项（design §10.1 宽限期）：`{sessionId, text, digest, expiresMono, timer}`。
   * 只在结算后 30 秒内可经 `pendingCommand` 取得；到期由自设计时器删除，不依赖客户端通知。
   */
  const settled = new Map();
  let revision = 0;
  const stats = { opened: 0, handoffs: 0, answered: 0, late: 0, timedOut: 0, released: 0 };

  const monoAt = () => {
    try {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const wallAt = () => {
    try {
      const value = wallNow();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * 卡片动作元数据（design §10.4）：按工具取源；空串表示参数无可展示文本。绑定在登记期内
   * 不变，取一次后缓存在登记项上——轮询投影、结算保留与取全文共用同一份文本、摘要与字节数。
   * @param {object} entry
   * @returns {{text: string, digest: string | null, bytes: number}}
   */
  const actionOf = (entry) => {
    if (typeof entry.actionText !== 'string') {
      const binding = entry.binding ?? {};
      const reason = typeof binding.justification === 'string' && binding.justification.length > 0
        ? binding.justification
        : typeof binding.requestReason === 'string' ? binding.requestReason : '';
      const action = actionTextOf(binding.arguments, binding.toolName, {
        unparsed: binding.argumentsUnparsed === true,
        reason,
      });
      entry.actionText = action.text;
      entry.actionKind = action.kind;
      entry.actionSummary = action.summary;
      entry.actionDigest = action.text.length === 0 ? null : commandDigestOf(action.text);
      entry.actionBytes = action.text.length === 0 ? 0 : Buffer.byteLength(action.text, 'utf8');
    }
    return {
      text: entry.actionText,
      kind: entry.actionKind ?? 'command',
      summary: entry.actionSummary ?? '',
      digest: entry.actionDigest,
      bytes: entry.actionBytes,
    };
  };

  /**
   * 结算时把全文登记到宽限期（design §10.1）：按结算时刻自主计时，到期删除；同键先清旧项。
   * 没有可展示文本时不登记——`pendingCommand` 对它返回 `not-found`。
   */
  const retainSettled = (entry) => {
    const action = actionOf(entry);
    if (action.text.length === 0) return;
    const previous = settled.get(entry.approvalId);
    if (previous !== undefined) {
      if (previous.timer !== undefined) cancel(previous.timer);
      settled.delete(entry.approvalId);
    }
    const at = monoAt();
    if (at === undefined) return;
    const item = {
      sessionId: entry.sessionId,
      text: action.text,
      digest: action.digest,
      bytes: action.bytes,
      expiresMono: at + COMMAND_GRACE_MS,
      timer: undefined,
    };
    settled.set(entry.approvalId, item);
    item.timer = schedule(() => {
      item.timer = undefined;
      if (settled.get(entry.approvalId) === item) settled.delete(entry.approvalId);
    }, COMMAND_GRACE_MS);
    item.timer?.unref?.();
  };

  const detach = (entry) => {
    if (entry.timer !== undefined) cancel(entry.timer);
    entry.timer = undefined;
    if (entries.get(entry.approvalId) === entry) entries.delete(entry.approvalId);
    // 结算后卡片在下一次轮询移除；全文按宽限期保留，供已显示的卡片展开取全文（design §10.4）。
    retainSettled(entry);
    revision += 1;
  };

  /** 按请求进入时刻或转人工时刻设定人工截止；返回剩余毫秒（非正数＝已到点）。 */
  const armDeadline = (entry) => {
    const at = monoAt();
    if (at === undefined) {
      entry.deadlineMono = Number.NEGATIVE_INFINITY;
      entry.deadlineAt = undefined;
      return 0;
    }
    // 人工等待固定从转交人工时刻起算（design §2、§3.4）。
    entry.deadlineMono = at + entry.timeoutMs;
    entry.deadlineAt = wallAt() !== undefined ? wallAt() + entry.timeoutMs : undefined;
    return entry.deadlineMono - at;
  };

  /**
   * 结束登记：兑现转人工等待；审查期间的抢答等待只在真实作答时兑现。
   */
  const finish = (entry, result) => {
    if (entry.settled) return;
    entry.settled = true;
    entry.answerable = false;
    detach(entry);
    entry.result = result;
    const reviewResolve = entry.reviewResolve;
    const handoffResolve = entry.resolve;
    entry.reviewResolve = undefined;
    entry.resolve = undefined;
    if (result.kind === 'human-allow' || result.kind === 'human-deny') reviewResolve?.(result);
    handoffResolve?.(result);
  };

  /** 审查期间人工截止到点：卡片失效，审查照常进行。 */
  const expire = (entry) => {
    if (entry.settled) return;
    stats.timedOut += 1;
    finish(entry, { kind: 'timeout', reason: 'human-timeout', failureCategory: 'human-timeout', stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human', at: wallAt() });
  };

  const startTimer = (entry) => {
    const at = monoAt();
    if (at === undefined || entry.deadlineMono === undefined) return;
    const remaining = entry.deadlineMono - at;
    if (remaining <= 0) {
      expire(entry);
      return;
    }
    entry.timer = schedule(() => {
      entry.timer = undefined;
      // 计时器可能略早于单调截止触发：到点才超时，否则按剩余时间再等。
      const left = entry.deadlineMono - (monoAt() ?? Number.POSITIVE_INFINITY);
      if (left > 0) {
        startTimer(entry);
        return;
      }
      expire(entry);
    }, remaining);
  };

  const ensureEntry = (info) => {
    const existing = entries.get(info.approvalId);
    if (existing !== undefined) return existing;
    const entry = {
      approvalId: info.approvalId,
      sessionId: info.sessionId,
      agent: info.agent,
      binding: info.binding,
      phase: 'review',
      stage: info.stage,
      cause: undefined,
      reason: '',
      // 故障定位事实与模型结论：由转人工端口按结构化字段传入，卡片原样给出。
      limit: info.limit,
      conclusion: info.conclusion,
      // 端口故障码：与记录详情同源；没有故障码时保持缺失，投影不带该字段。
      failureCode: info.failureCode,
      t0Mono: info.t0Mono ?? monoAt(),
      t0Wall: info.t0Wall ?? wallAt(),
      timeoutMs: info.timeoutMs,
      deadlineMono: undefined,
      deadlineAt: undefined,
      // 审查阶段倒计时（design §7.5、§10.4）：与人工截止分开，`project` 按阶段取用。
      reviewDeadlineMono: finiteOrUndefined(info.reviewDeadlineMono),
      reviewDeadlineAt: finiteOrUndefined(info.reviewDeadlineAt),
      // 排队截止与投影字段（design §11.2）：排队段倒计时取等待上限，审查段取审查预算。
      queueDeadlineMono: undefined,
      model: info.model !== undefined && info.model !== null && typeof info.model.provider === 'string' && typeof info.model.model === 'string'
        ? { provider: info.model.provider, model: info.model.model }
        : null,
      effort: typeof info.effort === 'string' && info.effort.length > 0 ? info.effort : null,
      queueAhead: typeof info.queueAhead === 'function' ? info.queueAhead : null,
      answerable: true,
      openedAtMono: monoAt(),
      updatedAt: wallAt(),
      timer: undefined,
      settled: false,
      resolve: undefined,
      reviewResolve: undefined,
      reviewPromise: undefined,
      result: undefined,
      seq: nextArrivalSequence(),
    };
    entries.set(entry.approvalId, entry);
    stats.opened += 1;
    revision += 1;
    return entry;
  };

  /**
   * 审查期间的可作答卡片：首次出现不早于进入 `queued`。已到点或 `timeoutMs=0` 时不登记，直接超时。
   * @param {object} info - `approvalId`、`sessionId`、`agent`、`binding`、`t0Mono`、`t0Wall`、`timeoutMs`、`stage`；
   *   另可带审查显示截止 `reviewDeadlineMono`／`reviewDeadlineAt`（design §7.5，未知则省略）。
   * @returns {{kind: 'opened'|'timeout'}|undefined}
   */
  function open(info) {
    if (!info || typeof info.approvalId !== 'string') return undefined;
    if (entries.has(info.approvalId)) return { kind: 'opened' };
    if (!Number.isFinite(info.timeoutMs) || info.timeoutMs <= 0) {
      stats.timedOut += 1;
      return { kind: 'timeout' };
    }
    // 单调时钟不可读时 fail-closed：不登记可答卡片。
    if (monoAt() === undefined) {
      stats.timedOut += 1;
      return { kind: 'timeout' };
    }
    const entry = ensureEntry(info);
    // 人工等待固定从转交人工起算：审查阶段不启动人工计时器（design §2、§3.4）。
    return { kind: 'opened' };
  }

  /**
   * 审查期间的抢答等待：只在真实作答（human-allow／human-deny）时兑现；撤回、到点或审查先结算都不兑现。
   * @param {string} approvalId
   * @returns {Promise<object>|undefined} 没有登记时 `undefined`。
   */
  function awaitAnswer(approvalId) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return undefined;
    if (entry.reviewPromise !== undefined) return entry.reviewPromise;
    entry.reviewPromise = new Promise((resolve) => {
      entry.reviewResolve = resolve;
    });
    return entry.reviewPromise;
  }

  /**
   * 更新卡片阶段（审查中卡片从 queued／assembling 进入 reviewing）；不改变可答性。
   * @param {string} approvalId
   * @param {string} stage
   * @returns {boolean} 是否更新了未结算的登记。
   */
  function markStage(approvalId, stage) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    if (typeof stage === 'string' && stage.length > 0) {
      entry.stage = stage;
      if (stage !== 'queued') entry.queueDeadlineMono = undefined;
    }
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 排队阶段的等待截止（绝对单调毫秒，design §4.2、§11.2）：卡片在排队期按等待上限倒计时，
   * 出队取得执行位后由 `markStage` 清除。
   * @param {string} approvalId
   * @param {number} deadlineMono
   * @returns {boolean}
   */
  function setQueueDeadline(approvalId, deadlineMono) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    if (!Number.isFinite(deadlineMono)) return false;
    entry.queueDeadlineMono = deadlineMono;
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 更新审查阶段的显示截止（design §7.5、§10.4）：排队默认不消耗审查预算时截止未知，
   * 取得执行位后才确定；排队计入审查预算时登记即已知。该截止只服务卡片倒计时，
   * 审查预算到点仍由运行时中止审查，不在这里结束登记或改变可答性。
   * @param {string} approvalId
   * @param {{deadlineMono?: number, deadlineAt?: number}} [deadline]
   * @returns {boolean} 是否更新了未结算的登记。
   */
  function setReviewDeadline(approvalId, deadline = {}) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    const mono = finiteOrUndefined(deadline?.deadlineMono);
    if (mono === undefined) return false;
    entry.reviewDeadlineMono = mono;
    entry.reviewDeadlineAt = finiteOrUndefined(deadline?.deadlineAt);
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 审查已结算：断开抢答等待并让卡片不可答。转人工时由 `handoff` 重新开放。
   * @param {string} approvalId
   * @param {string} [stage]
   */
  function endReviewPhase(approvalId, stage) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    entry.reviewResolve = undefined;
    entry.answerable = false;
    if (stage !== undefined) entry.stage = stage;
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 转人工：同一登记切到 `handoff`，从转交人工时刻起算人工等待截止并等待作答。
   * 已到点、`timeoutMs=0` 时不显示卡片，`opened=false` 且 `result` 立即以超时兑现。
   * @param {object} info - 同 `open`，另带 `cause`（`deny`／`error`／`timeout`／`queue-timeout`／`assemble-timeout`／`authorization`）、`reason`、
   *   `limit`（本次故障定位事实）、`failureCode`（端口故障码）与 `conclusion`（模型拒绝或复核缺项的结构化结论）；
   *   都原样进入卡片投影，缺失时不补造。
   * @returns {{opened: boolean, result: Promise<{kind: 'human-allow'|'human-deny'|'timeout'|'closed', outcome?: string, note?: string, reason?: string}>}}
   */
  function handoff(info) {
    const timeoutResult = (reason, stage) => {
      stats.timedOut += 1;
      return { opened: false, result: Promise.resolve({ kind: 'timeout', reason, failureCategory: 'human-timeout', stage }) };
    };
    if (!info || typeof info.approvalId !== 'string') return { opened: false, result: Promise.resolve({ kind: 'failure', reason: 'human-unavailable', failureCategory: 'human-unavailable', stage: 'waiting-human' }) };
    if (!Number.isFinite(info.timeoutMs) || info.timeoutMs <= 0) return timeoutResult('human-timeout', 'waiting-human');
    const entry = ensureEntry(info);
    if (entry.settled) {
      // 审查期间卡片已到点失效：转人工只用剩余时间，没有剩余即超时。
      return timeoutResult('human-timeout', 'waiting-human');
    }
    entry.phase = 'handoff';
    entry.stage = 'waiting-human';
    entry.queueDeadlineMono = undefined;
    entry.cause = PENDING_CAUSES.includes(info.cause) ? info.cause : 'error';
    entry.reason = typeof info.reason === 'string' ? info.reason : '';
    if (info.model !== undefined && info.model !== null && typeof info.model.provider === 'string' && typeof info.model.model === 'string') {
      entry.model = { provider: info.model.provider, model: info.model.model };
    }
    if (typeof info.effort === 'string' && info.effort.length > 0) entry.effort = info.effort;
    // 审查期间已登记的卡片在转人工时补上本次故障事实与结构化模型结论。
    if (info.limit !== undefined) entry.limit = info.limit;
    if (info.conclusion !== undefined) entry.conclusion = info.conclusion;
    if (typeof info.failureCode === 'string') entry.failureCode = info.failureCode;
    entry.answerable = true;
    entry.updatedAt = wallAt();
    stats.handoffs += 1;
    revision += 1;
    // 审查期间卡片的计时器按转人工计时口径重新起算，不让旧计时器与新的并存。
    if (entry.timer !== undefined) {
      cancel(entry.timer);
      entry.timer = undefined;
    }
    if (armDeadline(entry) <= 0) {
      expire(entry);
      return { opened: false, result: Promise.resolve(entry.result) };
    }
    const promise = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    startTimer(entry);
    return { opened: true, result: promise };
  }

  /**
   * 兑现一条人工应答。接收时刻由调用方在 RPC 进入时用单调时钟记录。
   * @param {object} params
   * @param {string} params.sessionId
   * @param {string} params.approvalId
   * @param {'allowed-once'|'rejected'} params.outcome
   * @param {string} [params.note] - 自由文本说明，不改变结论。
   * @param {number} [params.receivedAtMono] - 接收时刻（单调毫秒）；缺省现读。
   * @returns {{status: 'answered'|'no-pending'|'not-answerable', late?: boolean}}
   */
  function answer({ sessionId, approvalId, outcome, note, receivedAtMono }) {
    if (typeof sessionId !== 'string' || typeof approvalId !== 'string') return { status: 'no-pending' };
    if (outcome !== 'allowed-once' && outcome !== 'rejected') return { status: 'no-pending' };
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled || entry.sessionId !== sessionId) return { status: 'no-pending' };
    if (entry.answerable !== true) return { status: 'not-answerable' };
    const at = typeof receivedAtMono === 'number' && Number.isFinite(receivedAtMono) ? receivedAtMono : monoAt();
    if (at === undefined) return { status: 'no-pending' };
    if (entry.deadlineMono !== undefined && at > entry.deadlineMono) {
      stats.late += 1;
      return { status: 'no-pending', late: true };
    }
    stats.answered += 1;
    finish(entry, {
      kind: outcome === 'allowed-once' ? 'human-allow' : 'human-deny',
      outcome,
      // 不在这里按长度截短：人工作答说明会进入记录与理由出口，出口先按规则处理敏感
      // 内容再按显示长度裁剪。先截断会让跨出截断点的敏感值只剩前缀，出口规则匹配不到。
      note: typeof note === 'string' ? note : '',
      receivedAtMono: at,
      receivedAt: wallAt(),
      seq: nextArrivalSequence(),
      stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human',
    });
    return { status: 'answered' };
  }

  /**
   * 撤回登记（结算、取消或停止时）。之后的点击无效。
   * @param {string} approvalId
   * @param {'settled'|'cancelled'|'plugin-stopped'} reason
   */
  function release(approvalId, reason = 'settled') {
    const entry = entries.get(approvalId);
    if (entry === undefined) return false;
    stats.released += 1;
    finish(entry, { kind: 'closed', reason, stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human' });
    return true;
  }

  /** 停止：撤回全部登记，等待中的按 `closed`／`plugin-stopped` 结束；宽限期全文一并释放。 */
  function stopAll(reason = 'plugin-stopped') {
    for (const approvalId of [...entries.keys()]) release(approvalId, reason);
    for (const item of settled.values()) {
      if (item.timer !== undefined) cancel(item.timer);
    }
    settled.clear();
  }

  /**
   * 取完整动作文本（design §10.1、§10.4）：只服务同一会话；未结算登记直接给全文，结算后
   * 30 秒宽限期内从保留项给全文，之后（或参数无可展示文本、审批不存在）返回 `not-found`。
   * 到期即丢弃保留项并取消计时器，回收以结算时刻计时，不依赖客户端来取。不返回预览冒充全文。
   * @param {string} sessionId
   * @param {string} approvalId
   * @returns {{status: 'ok'|'not-found', approvalId: string, command: string|null, commandDigest: string|null, commandBytes: number|null, reason?: string}}
   */
  function pendingCommand(sessionId, approvalId) {
    const notFound = (reason) => ({
      status: 'not-found',
      approvalId: typeof approvalId === 'string' ? approvalId : '',
      command: null,
      commandDigest: null,
      commandBytes: null,
      reason,
    });
    if (typeof sessionId !== 'string' || sessionId.length === 0
      || typeof approvalId !== 'string' || approvalId.length === 0) {
      return notFound('invalid-arguments');
    }
    const entry = entries.get(approvalId);
    if (entry !== undefined && entry.settled !== true && entry.sessionId === sessionId) {
      const action = actionOf(entry);
      if (action.text.length === 0) return notFound('no-command-text');
      return { status: 'ok', approvalId, command: action.text, commandDigest: action.digest, commandBytes: action.bytes };
    }
    const retained = settled.get(approvalId);
    if (retained !== undefined && retained.sessionId === sessionId) {
      const at = monoAt();
      if (at !== undefined && at < retained.expiresMono) {
        return { status: 'ok', approvalId, command: retained.text, commandDigest: retained.digest, commandBytes: retained.bytes };
      }
      // 到点即回收（不依赖计时器准时触发）；其他会话不得借此探测该审批是否存在。
      if (retained.timer !== undefined) cancel(retained.timer);
      settled.delete(approvalId);
    }
    return notFound('not-found');
  }

  /** 单调截止的剩余毫秒；缺失为 `undefined`，时钟不可读按已到点 0。 */
  const remainingFrom = (deadlineMono) => {
    if (deadlineMono === undefined) return undefined;
    const at = monoAt();
    if (at === undefined) return 0;
    return Math.max(0, Math.floor(deadlineMono - at));
  };

  /** 人工截止的剩余毫秒。 */
  const remainingOf = (entry) => remainingFrom(entry.deadlineMono);

  /**
   * 卡片投影（design §7.2、§7.5、§10.4）：审查阶段的项目倒计时取审查预算的剩余，
   * 转人工后取人工等待的剩余；人工截止只决定可答性，不冒充审查倒计时。
   */
  const project = (entry) => {
    const reviewing = entry.phase === 'review';
    const queued = reviewing && entry.queueDeadlineMono !== undefined;
    const humanRemaining = remainingOf(entry);
    const reviewRemaining = reviewing ? remainingFrom(entry.reviewDeadlineMono) : undefined;
    const queueRemaining = queued ? remainingFrom(entry.queueDeadlineMono) : undefined;
    const remaining = reviewing ? (queued ? queueRemaining : reviewRemaining) : humanRemaining;
    const wall = reviewing ? wallAt() : undefined;
    const deadlineKind = reviewing
      ? (queued ? 'queue' : (entry.reviewDeadlineMono === undefined ? null : 'review'))
      : (entry.deadlineMono === undefined ? null : 'human');
    const deadlineAt = reviewing
      ? (queued
        ? (wall !== undefined && queueRemaining !== undefined ? wall + queueRemaining : null)
        : (entry.reviewDeadlineMono === undefined
          ? null
          : (entry.reviewDeadlineAt ?? (wall !== undefined && reviewRemaining !== undefined ? wall + reviewRemaining : null))))
      : (entry.deadlineAt ?? null);
    const binding = entry.binding ?? {};
    const route = entry.model ?? (() => {
      const r = binding.modelRoute ?? binding.route;
      return typeof r?.provider === 'string' && typeof r?.model === 'string' ? { provider: r.provider, model: r.model } : null;
    })();
    const effort = typeof entry.effort === 'string' && entry.effort.length > 0
      ? entry.effort
      : (typeof binding.effort === 'string' && binding.effort.length > 0 ? binding.effort : null);
    const queueAhead = queued && typeof entry.queueAhead === 'function' ? entry.queueAhead() : null;
    // 卡片动作文本（design §10.4）：预览按 UTF-8 边界截到 COMMAND_MAX_BYTES；全文摘要标识只在有
    // 可展示文本时携带（null＝参数无可展示命令文本，客户端不显示展开）。
    const action = actionOf(entry);
    return {
      approvalId: entry.approvalId,
      callId: typeof binding.callId === 'string' ? binding.callId : '',
      state: entry.phase === 'review' ? 'reviewing' : 'waiting-human',
      stage: entry.stage ?? 'reviewing',
      cause: entry.cause ?? '',
      reason: entry.reason,
      // 数据契约（客户端渲染）：limit 为本次故障的真实字段、当时上限（含单位）、用量、来源与缺失项；
      // conclusion 为模型拒绝或复核缺项的结构化结论（风险／授权／理由及来源、策略是否加载、结构化撤销范围、
      // 缺事实与续核位置）；failureCode 与记录详情同源，没有故障码时不带该键。
      limit: entry.limit ?? null,
      conclusion: entry.conclusion ?? null,
      ...(typeof entry.failureCode === 'string' ? { failureCode: entry.failureCode } : {}),
      startedAt: entry.t0Wall,
      deadlineAt,
      deadlineKind,
      remainingMs: remaining,
      model: route,
      effort,
      queueAhead: typeof queueAhead === 'number' ? queueAhead : null,
      answerable: entry.answerable === true && !entry.settled && (humanRemaining === undefined || humanRemaining > 0),
      toolName: typeof binding.toolName === 'string' ? binding.toolName : '',
      actionKind: action.kind,
      // arguments 的默认视图是参数摘要；command/program 才是命令预览。全文、摘要标识与字节数始终描述全文。
      command: action.kind === 'arguments' ? action.summary : (action.text.length === 0 ? '' : clipText(action.text, COMMAND_MAX_BYTES)),
      commandDigest: action.digest,
      commandBytes: action.bytes,
      escalationReason: typeof binding.justification === 'string' ? binding.justification : typeof binding.requestReason === 'string' ? binding.requestReason : '',
      // 执行目录与会话目录分开给出：只有工具另设 cwd 时客户端才显示，避免重复展示同一路径。
      ...(typeof binding.cwd === 'string' && binding.cwd.length > 0 ? { cwd: binding.cwd } : { cwd: null }),
      ...(typeof binding.sessionCwd === 'string' && binding.sessionCwd.length > 0 ? { sessionCwd: binding.sessionCwd } : { sessionCwd: null }),
      cwdKnown: binding.cwdKnown === true,
      cwdSource: typeof binding.cwdSource === 'string' ? binding.cwdSource : null,
      updatedAt: entry.updatedAt,
    };
  };

  return {
    open,
    awaitAnswer,
    markStage,
    setQueueDeadline,
    setReviewDeadline,
    endReviewPhase,
    handoff,
    answer,
    release,
    stopAll,
    /** 某会话的卡片状态。 */
    pendingState(sessionId) {
      const rows = [];
      for (const entry of entries.values()) if (entry.sessionId === sessionId && !entry.settled) rows.push(project(entry));
      return { entries: rows, revision };
    },
    /** 某会话一条审批的完整动作文本（design §10.1、§10.4）；宽限期外与无文本返回 `not-found`。 */
    pendingCommand,
    /** 侧栏：逐会话是否有仍有效且可作答的登记。 */
    pendingSessions(sessionIds) {
      const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string') : [];
      const actionable = new Set();
      for (const entry of entries.values()) {
        if (entry.settled || entry.answerable !== true) continue;
        const remaining = remainingOf(entry);
        if (remaining === 0) continue;
        actionable.add(entry.sessionId);
      }
      return { status: 'ok', entries: ids.map((sessionId) => ({ sessionId, actionable: actionable.has(sessionId), revision })), revision };
    },
    /** 诊断。 */
    stats() {
      return { ...stats, open: entries.size, revision };
    },
    get revision() {
      return revision;
    },
  };
}
