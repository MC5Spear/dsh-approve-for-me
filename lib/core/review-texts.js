/**
 * 审查调用、结论与工具结果的两语文案（design §5.1、§5.5、§6.4、§4.5）。
 *
 * 这里只放 W4/W5 内部使用的固定文案：安全拒绝约束、失败/超时/取消原因与工具状态说明。
 * 用户界面与通知的定稿整句分别由 `decision-texts.js`（入口层）和 W7/W8 负责，不在这里另造界面文案。
 * 中文与英文表达同一含义；技术标识、模型 ID 与错误码保持原样。
 *
 * @module dsh-approve-for-me/core/review-texts
 */

/**
 * 英文安全拒绝约束：逐字保留 Codex `completion.rs:19-25` 的 REJECTION_INSTRUCTIONS（Apache-2.0，
 * 固定来源与改动见 NOTICE）。这四条句子进入英文系统提示原样，并可供安全拒绝通知复用。
 */
export const SAFETY_REFUSAL_EN = 'The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.';

/** 中文安全拒绝下一步：逐字取自需求 §6.4.6 的对应原文。 */
export const SAFETY_REFUSAL_ZH = '不得用变通办法、间接执行或规避策略来达到同一危险结果。请选择实质更安全的方案，或在策略允许、已说明风险并取得用户明确批准后重新申请。否则停止该操作；确需用户选择时，询问下一步方向。';

/**
 * 发给审查模型的模型时间提示（需求 §6.4.6 `copy-notify`「发给审查模型，每次调用前替换上一行」）。
 * 两语原文逐字取自需求；`{elapsed}`、`{remaining}`、`{total}` 均为整秒。它只进入模型输入，
 * 不是人工卡片上的倒计时（design §6.4「每轮调用」）。
 */
const REVIEW_TIME_HINT_ZH = '本次自动审查：已用 {elapsed} 秒，剩余约 {remaining} 秒，总时限 {total} 秒。';
const REVIEW_TIME_HINT_EN = 'This review: {elapsed} s elapsed, about {remaining} s remaining, {total} s total.';

/**
 * 生成当轮的时间提示。三个值取同一时刻的读数：`remaining` 由当轮真实剩余毫秒四舍五入并钳制到
 * `[0, total]`，`elapsed = total - remaining` 由同一读数导出，因此逐轮读数单调逼近截止（剩余不增、
 * 已用不减），且二者之和恒等于总时限。`elapsedMs` 仅供调用方核对口径，不参与计算。
 * @param {'zh' | 'en'} language
 * @param {{remainingMs: number, totalMs: number, elapsedMs?: number}} timing - 本次审查的计时基准（毫秒）。
 * @returns {string}
 */
export function reviewTimeHint(language, timing) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const totalS = Math.max(0, Math.round((timing?.totalMs ?? 0) / 1000));
  const remainingS = Math.max(0, Math.min(totalS, Math.round((timing?.remainingMs ?? 0) / 1000)));
  const elapsedS = totalS - remainingS;
  return (lang === 'zh' ? REVIEW_TIME_HINT_ZH : REVIEW_TIME_HINT_EN)
    .replace('{elapsed}', String(elapsedS))
    .replace('{remaining}', String(remainingS))
    .replace('{total}', String(totalS));
}

/** 失败原因的两语文案。缺省键回退到英文通用句并保留错误码。 */
const FAILURE_TEXTS = Object.freeze({
  'no-llm': {
    zh: '宿主没有提供模型服务（ctx.llm），无法发起审查调用。',
    en: 'The host did not provide a model service (ctx.llm), so no review call can be made.',
  },
  'catalog-empty': {
    zh: '模型目录为空：没有已注册的模型提供方。',
    en: 'The model catalog is empty: no model provider is registered.',
  },
  'unknown-provider': {
    zh: '所选模型的提供方未注册。',
    en: 'The provider of the selected model is not registered.',
  },
  'model-unresolved': {
    zh: '模型目录无法解析所选审查模型。',
    en: 'The model catalog could not resolve the selected review model.',
  },
  'login-missing': {
    zh: '审查模型路由不可用：登录或凭据缺失。',
    en: 'The review model route is not usable because login or credentials are missing.',
  },
  'window-cannot-fit': {
    zh: '路由窗口与输出预留无法容纳审查输入。',
    en: 'The route context window and output reservation cannot fit the review input.',
  },
  'unparsable-model-reference': {
    zh: '模型引用无法解析（需要非空的提供方与模型）。',
    en: 'The model reference is not parsable (a non-empty provider and model are required).',
  },
  'duplicate-parent-rule': {
    zh: '父模型映射存在重复匹配条件，不能按行顺序猜测目标。',
    en: 'The parent-model mapping contains duplicate match conditions; targets cannot be guessed by row order.',
  },
  'global-model-unavailable': {
    zh: '全局默认审查模型不可用，且按规则不再改用其他模型。',
    en: 'The global default review model is unavailable, and no other model is used instead.',
  },
  'execution-model-unavailable': {
    zh: '全局默认为空，且无法用执行助手当前模型发起审查。',
    en: 'The global default is empty and the execution model cannot be used for review.',
  },
  'no-model-configured': {
    zh: '没有可用的审查模型：全局默认为空且执行模型不可得。',
    en: 'No review model is available: the global default is empty and the execution model is unavailable.',
  },
  'reviewer-config-invalid': {
    zh: '审查配置字段无效。',
    en: 'A review configuration field is invalid.',
  },
  'context-assembly-failed': {
    zh: '无法在模型输入预算内完成有效装配。',
    en: 'A valid review input could not be assembled within the model input budget.',
  },
  'service-rejected': {
    zh: '模型服务拒收了过长的输入。',
    en: 'The model service rejected the input as too long.',
  },
  'review-space-insufficient': {
    zh: '调查后剩余空间不足，审查未能继续。',
    en: 'There was not enough space to continue after investigation.',
  },
  'compression-window-too-small': {
    zh: '未能压缩审查材料：模型窗口不足以容纳本次审查所需的材料和回复。',
    en: 'Review context could not be compacted: the model window could not hold the material and reply needed for this review.',
  },
  'compression-single-item-unrepresentable': {
    zh: '未能压缩审查材料：模型窗口不足以容纳本次审查所需的材料和回复。',
    en: 'Review context could not be compacted: the model window could not hold the material and reply needed for this review.',
  },
  'compression-service-rejected': {
    zh: '未能压缩审查材料：模型服务拒收了过长的输入。',
    en: 'Review context could not be compacted: the model service rejected the input as too long.',
  },
  'compression-truncated': {
    zh: '模型达到生成上限，未能完成审查摘要。',
    en: 'The model reached its generation limit before completing the review summary.',
  },
  'compression-failed': {
    zh: '未能压缩审查材料：模型调用失败。',
    en: 'Review context could not be compacted: the model call failed.',
  },
  'compression-no-reduction': {
    zh: '未能压缩审查材料：摘要没有实质缩短下一次请求。',
    en: 'Review context could not be compacted: the summary did not substantively shorten the next request.',
  },
  'compression-no-space': {
    zh: '压缩后仍没有足够空间继续审查。',
    en: 'There was still not enough space to continue after compaction.',
  },
  'recheck-incomplete': {
    zh: '允许前的上下文变化复核不完整，不能确认结论仍然成立。',
    en: 'The pre-allow change recheck was incomplete, so the conclusion cannot be confirmed as still valid.',
  },
  'context-changed': {
    zh: '审查期间上下文发生变化，剩余尝试不足，不能采用旧结论。',
    en: 'The context changed during review and no attempt remained to re-evaluate the old conclusion.',
  },
  'cross-approval-invalidated': {
    zh: '往次分析的适用条件已变化，不能采用旧结论。',
    en: 'The conditions for using earlier analyses changed, so the old conclusion cannot be used.',
  },
  'recheck-failed': {
    zh: '允许前的上下文变化复核失败，不能采用旧结论。',
    en: 'The pre-allow change recheck failed, so the old conclusion cannot be used.',
  },
  'tools-unsupported': {
    zh: '该模型路由明确拒绝调查工具，本次不重试，后续请求将跳过该路由。',
    en: 'This model route explicitly rejected the investigation tools; it is not retried and later requests skip this route.',
  },
  'empty-response': {
    zh: '模型没有给出结论。',
    en: 'The model returned no decision.',
  },
  'parse-invalid': {
    zh: '模型回复不是合法的审查结论 JSON。',
    en: 'The model reply was not a valid review-conclusion JSON object.',
  },
  truncated: {
    zh: '模型达到生成上限，未能给出完整结论。',
    en: 'The model reached its generation limit before completing a decision.',
  },
  'stream-failure': {
    zh: '未能收全模型回复。',
    en: 'The full model reply was not received.',
  },
  timeout: {
    zh: '自动审查总时限已到，未取得有效结论。',
    en: 'The automatic review budget ran out before a valid conclusion was obtained.',
  },
  cancelled: {
    zh: '自动审查已取消。',
    en: 'The automatic review was cancelled.',
  },
  'model-capacity-wait': {
    zh: '模型路由并发已满，等待到本次审查时限仍未取得执行位。',
    en: 'The model route concurrency was full and no execution slot became available within the review budget.',
  },
  'rate-limit-wait-exceeded': {
    zh: '供应商要求等待后重试，但剩余审查时间不足。',
    en: 'The provider asked for a retry wait, but the remaining review time is insufficient.',
  },
  'provider-rate-limited': {
    zh: '模型接口触发并发限流，短退避重试后仍不可用，本次未自动放行。',
    en: 'The model service rate-limited the review even after short backoff retries; this request was not auto-approved.',
  },
  'model-call-failed': {
    zh: '模型调用失败。',
    en: 'The model call failed.',
  },
  'receiver-route-changed': {
    zh: '审查模型路由在发送前发生了变化，本次没有继续发送请求。',
    en: 'The review model route changed before the request was sent, so the request was not sent.',
  },
  'invalid-tool-arguments': {
    zh: '未能收全模型回复。',
    en: 'The full model reply was not received.',
  },
  'missing-finish': {
    zh: '未能收全模型回复。',
    en: 'The full model reply was not received.',
  },
  'data-after-finish': {
    zh: '未能收全模型回复。',
    en: 'The full model reply was not received.',
  },
});

/**
 * 取失败原因文本。
 * @param {'zh' | 'en'} language
 * @param {string} code - 失败码（见 {@link FAILURE_TEXTS} 与调用方扩展码）。
 * @param {string | undefined} [detail] - 结构化补充（模型目录、窗口数值等），原样附加。
 * @returns {string}
 */
export function reviewFailureText(language, code, detail, options = {}) {
  const lang = language === 'zh' ? 'zh' : 'en';
  if (code === 'provider-rate-limited') return providerRateLimitedText(lang, options.rateLimitRetries);
  const table = FAILURE_TEXTS[code];
  let base = table === undefined
    ? (lang === 'zh' ? `审查调用失败（${String(code)}）。` : `The review call failed (${String(code)}).`)
    : table[lang];
  if (code === 'parse-invalid' && options.afterRepair === true) {
    base = lang === 'zh' ? `${stripEnd(base)}；格式修复重试 1 次仍失败。` : `${stripEndPunct(base)}; format repair was retried once and still failed.`;
  }
  if (typeof detail !== 'string' || detail.trim().length === 0) return base;
  return lang === 'zh' ? `${base}（${detail.trim()}）` : `${base} (${detail.trim()})`;
}

/** 去掉句末标点，供 `afterRepair` 等补充句拼接时避免双句号。 */
function stripEndPunct(text) {
  return String(text).replace(/[.。]+$/u, '');
}
function stripEnd(text) {
  return String(text).replace(/[。]+$/u, '');
}

/**
 * 上游限流耗尽后的两语整句（需求 §6.4「上游限流提示」、design-030-r2 §5.3）：按实际短退避次数选句；
 * 0 次（等待前余量检查即未等）不得写成「已重试／短退避重试后」。
 * @param {'zh' | 'en'} language
 * @param {number} [retries]
 * @returns {string}
 */
export function providerRateLimitedText(language, retries = 0) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const count = Number.isSafeInteger(retries) && retries > 0 ? retries : 0;
  if (count === 0) {
    return lang === 'zh'
      ? '模型接口触发并发限流，剩余审查时间不足以等待，本次未自动放行。请稍后重试，或降低该模型的并发上限。'
      : 'The model service rate-limited the review and the remaining review time was insufficient to wait; this request was not auto-approved. Retry later or lower the concurrency limit for this model.';
  }
  return lang === 'zh'
    ? `模型接口触发并发限流，短退避重试 ${count} 次后仍不可用，本次未自动放行。请稍后重试，或降低该模型的并发上限。`
    : 'The model service rate-limited the review even after short backoff retries; this request was not auto-approved. Retry later or lower the concurrency limit for this model.';
}

/**
 * 格式修复续推的用户指令（design-030-r2 §5.2）：只要求按输出契约重出合法 JSON，不调查、不解释、不带工具。
 * @param {'zh' | 'en'} language
 * @param {string} parseCode
 * @returns {string}
 */
export function formatRepairInstruction(language, parseCode) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const code = typeof parseCode === 'string' && parseCode.length > 0 ? parseCode : 'parse-invalid';
  return lang === 'zh'
    ? `上次回复未能按契约解析（${code}）。不要调查，不要解释，只重新给出一个合法 JSON 对象。`
    : `The previous reply could not be parsed under the output contract (${code}). Do not investigate or explain; return only a single valid JSON object.`;
}

/**
 * 中止后模型流未能确认退出时的残留说明；退出已确认时返回 `undefined`，不添加多余文字。
 * 说明进入超时／取消原因、记录理由与通知，让用户知道供应商侧可能仍在结束本次调用。
 * @param {'zh' | 'en'} language
 * @param {{status: string, waitedMs?: number, error?: string}} exit - {@link consumeWithAbort} 的退出结局。
 * @returns {string | undefined}
 */
export function streamExitText(language, exit) {
  const lang = language === 'zh' ? 'zh' : 'en';
  if (exit?.status === 'unconfirmed') {
    const waited = Number.isFinite(exit.waitedMs) ? Math.round(exit.waitedMs) : 0;
    return lang === 'zh'
      ? `中止后等待 ${waited}ms 仍不能确认模型流已退出，供应商侧可能仍在结束本次调用`
      : `waited ${waited}ms after abort without confirming the model stream exited; the provider side may still be finishing this call`;
  }
  if (exit?.status === 'rejected') {
    const detail = typeof exit.error === 'string' && exit.error.length > 0 ? exit.error : 'unknown error';
    return lang === 'zh'
      ? `中止后模型流退出报错：${detail}`
      : `the model stream failed to exit after abort: ${detail}`;
  }
  return undefined;
}

/** 工具状态/错误码的两语说明；未登记的码保留 `message` 原文。 */
const TOOL_TEXTS = Object.freeze({
  CANCELLED: { zh: '调查已取消。', en: 'The investigation was cancelled.' },
  TIMEOUT: { zh: '调查总时限已到。', en: 'The investigation deadline was reached.' },
  CWD_UNKNOWN: { zh: '工作目录未知。请提供绝对路径。', en: 'The working directory is unknown. Provide an absolute path.' },
  INVALID_PATH: { zh: '路径无效。', en: 'The path is invalid.' },
  INVALID_PATTERN: { zh: '文件名匹配规则无效。', en: 'The filename pattern is invalid.' },
  INVALID_QUERY: { zh: '查询无效或过长。', en: 'The query is invalid or too long.' },
  INVALID_ARGUMENTS: { zh: '调查工具的参数无效。', en: 'The investigation tool arguments are invalid.' },
  // 调用宿主文件接口之前拒绝的路径形态，以及目录项识别出的链接与短名段（两语与 design §4.3、§4.4 同义）。
  PATH_NETWORK_UNSUPPORTED: {
    zh: '该路径指向网络位置（UNC 或网络设备命名空间）；解析它就可能连接远端，因此没有调用文件接口。请改用本机路径。',
    en: 'The path names a network location (UNC or a network device namespace); resolving it could contact a remote host, so the file interface was not called. Use a local path.',
  },
  PATH_DEVICE_UNSUPPORTED: {
    zh: '该路径属于设备命名空间，不是可调查的普通文件路径；没有调用文件接口。',
    en: 'The path is in a device namespace, not an ordinary file path; the file interface was not called.',
  },
  PATH_URI_UNSUPPORTED: {
    zh: '调查不接受 URI；请改用普通文件系统路径。',
    en: 'Investigation does not accept URIs; use a plain filesystem path.',
  },
  PATH_AMBIGUOUS: {
    zh: '该盘符路径没有根分隔符，实际目标取决于该盘的当前目录；请写出完整路径。',
    en: 'The drive-relative path has no root separator; its target depends on that drive\'s current directory. Give a full path.',
  },
  PATH_DRIVE_NETWORK: {
    zh: '该盘符已确认为网络驱动器；没有解析或读取该路径。',
    en: 'The drive is confirmed to be a network drive; the path was not resolved or read.',
  },
  // 查不到盘符类型（盘符表不可用，或表里没有这个盘符）：与上一句“已确认的网络驱动器”分开说，只说无法确认
  // 是否为本机磁盘、本次没有查询，不说“必须联网才能确认”。这个码只在共享盘读取关闭时出现，不追加说明。
  // 中文采用设计 §4.4 的建议句，英文按中文含义翻译。中英文都待需求负责人定稿（design §15.1 第 10 项）。
  PATH_DRIVE_UNVERIFIED: {
    zh: '无法确认这个盘符是否为本机磁盘，因此本次没有查询这条路径。',
    en: 'It could not be confirmed whether this drive is a local disk, so this path was not queried.',
  },
  CWD_PATH_UNSUPPORTED: {
    zh: '已记录的工作目录位于网络位置或盘符类型不可确认；相对路径没有解析。可改用可确认的本地绝对路径。',
    en: 'The recorded working directory is on a network location or its drive type cannot be confirmed; the relative path was not resolved. Use a confirmed local absolute path.',
  },
  // 非 Windows 的挂载路径无法确认（没有挂载表或挂载类型在闭集之外），只在关闭态出现；与盘符的整句同理。
  PATH_MOUNT_UNVERIFIED: {
    zh: '无法确认这条路径是否在本机磁盘上，因此本次没有查询这条路径。',
    en: 'The mount type of this path could not be confirmed as a local disk, so this path was not queried this time.',
  },
  PATH_SYMLINK_UNSUPPORTED: {
    zh: '该路径本身是符号链接；为避免跟随到网络目标，未解析或读取。需要时请给出链接指向的实际路径。',
    en: 'The path itself is a symbolic link; to avoid following it to a network target, it was not resolved or read. Give the actual target path if needed.',
  },
  // `PATH_SEGMENT_UNVERIFIED` 按 `pathClass` 分两句：`short-name-unverified` 是 8.3 短名（现有原文），
  // 其余（`segment-not-matched`：尾随点或空格、保留设备名、通配符、冒号）是可被 Win32 改写成另一个名字的段（design §4.4）。
  PATH_SEGMENT_UNVERIFIED: {
    zh: '路径中有一段是 8.3 短名（如 PROGRA~1），父目录只列出长名，无法核实它指向什么；没有解析或读取。请改用长名路径。',
    en: 'A path segment is an 8.3 short name (such as PROGRA~1); the parent directory lists only long names, so what it refers to cannot be verified. The path was not resolved or read. Use the long-name path instead.',
  },
  PATH_SEGMENT_UNVERIFIED_SEGMENT_NOT_MATCHED: {
    zh: '路径中有一段的写法可能被 Windows 解析成另一个名字，例如带尾随点或空格的别名；不访问就无法核实它指向什么，所以没有交给 DSH 解析，也没有访问该路径。请写出准确的长名路径。',
    en: 'A path segment is written in a form Windows may resolve to a different name, such as an alias with a trailing dot or space. What it refers to cannot be verified without accessing it, so it was not passed to DSH for resolution and the path was not accessed. Write the exact long-name path.',
  },
  UNSUPPORTED_OPERATION: { zh: '调查工具不支持这项操作。', en: 'The investigation tools do not support this operation.' },
  FS_UNAVAILABLE: { zh: '本地文件读取不可用：宿主组合缺少 ctx.fs。', en: 'Local file reading is unavailable: the host composition has no ctx.fs.' },
  FS_PERMISSION_DENIED: { zh: 'DSH 不允许读取此对象。', en: 'DSH does not permit this object to be read.' },
  FS_NOT_TEXT: { zh: '无法按 UTF-8 文本读取该内容。', en: 'This content could not be read as UTF-8 text.' },
  FS_NOT_FOUND: { zh: '找不到此路径。', en: 'The path was not found.' },
  FS_PATH_TYPE_MISMATCH: {
    zh: '目标或中间路径的类型不符合读取要求。',
    en: 'The target or an intermediate path component has the wrong type for this read.',
  },
  FS_NOT_REGULAR_FILE: { zh: '目标不是普通文件。', en: 'The target is not a regular file.' },
  FS_NOT_DIRECTORY: { zh: '目标不是目录。', en: 'The target is not a directory.' },
  SCOPE_UNAVAILABLE: { zh: '本次任务没有可读取的对应会话。', en: 'There is no readable session for that scope in this task.' },
  BEYOND_CUT: { zh: '请求的位置不在本次可读取的范围内。', en: 'The requested position is outside the readable range for this review.' },
  INVALID_BEFORE_SEQ: { zh: '续查位置无效，必须原样回填上次返回的 nextBeforeSeq（非负整数）。', en: 'The continue position is invalid; pass back nextBeforeSeq from the previous result (a non-negative integer).' },
  CONTINUE_SEQ_LOST: { zh: '续查位置晚于该会话当前可读的最新事件，那段材料可能已被压缩或替换；请不带续查位置重新搜索。', en: 'The continue position is beyond the latest readable event in that session; that material may have been compacted or replaced. Run the search again without it.' },
  UNKNOWN_TOOL: { zh: '模型请求的调查工具不可用。', en: 'The requested investigation tool is unavailable.' },
  INTERNAL: { zh: '调查工具内部错误。', en: 'The investigation tool failed internally.' },
});

/** 只在共享盘读取关闭时出现的码（design §4.4）：补读跳过说明与工具文案据此区分原因；`PATH_MOUNT_UNVERIFIED` 仅非 Windows。 */
export const SHARE_OFF_ONLY_CODES = Object.freeze(['PATH_NETWORK_UNSUPPORTED', 'PATH_DRIVE_NETWORK', 'PATH_DRIVE_UNVERIFIED', 'CWD_PATH_UNSUPPORTED', 'PATH_MOUNT_UNVERIFIED']);

/**
 * 非 Windows 的三句整句（design §4.4）：称呼改为“挂载的网络共享”与“挂载类型”，不借用 UNC、盘符说法；
 * 关闭句已包含在整句末尾，不再追加 Windows 的 `SHARE_OFF_APPENDIX`。
 */
const NON_WINDOWS_TOOL_TEXTS = Object.freeze({
  PATH_NETWORK_UNSUPPORTED: {
    zh: '该路径位于挂载的网络共享上（如 NFS、SMB）；查询它就会访问远端，因此没有调用文件接口。请改用本机路径。共享盘读取已关闭。',
    en: 'The path is on a mounted network share (such as NFS or SMB); querying it would contact the remote host, so the file interface was not called. Use a local path. Reading network shares is turned off.',
  },
  CWD_PATH_UNSUPPORTED: {
    zh: '已记录的工作目录位于挂载的网络共享上，或其挂载类型无法确认；相对路径没有解析。可改用可确认的本地绝对路径。共享盘读取已关闭。',
    en: 'The recorded working directory is on a mounted network share, or its mount type could not be confirmed; the relative path was not resolved. Use a confirmed local absolute path. Reading network shares is turned off.',
  },
});

/**
 * 父目录列不出、逐段 lstat 也无法核实时的说明（design §4.3）：说清缺的是目录列举与逐段核实，
 * 不把宿主对父目录的权限拒绝说成目标文件不可读。这是开发方按问题写的补充句，两语都待需求负责人定稿。
 */
const PARENT_UNLISTABLE_TEXT = Object.freeze({
  zh: '无法列出上级目录，无法逐段核实；这不等于目标文件不可读。',
  en: 'The parent directory could not be listed and could not be verified segment by segment; this does not mean the target file is unreadable.',
});

/**
 * 三个只在共享盘读取关闭时出现的码：现行句不变，关闭态在其后追加一句原因。追加句只说明没有访问和原因，
 * 不引导模型劝用户打开开关。追加句的中文暂定，
 * 中英文都待需求负责人定稿（design §15.1 第 10 项）。怎样应对缺项由系统提示“调查方法”段的关闭句统一说明。
 * `PATH_DRIVE_UNVERIFIED` 是整句改写，不在此表。只在 `shareReads !== true` 时追加；
 * 开启态放行 UNC、盘符与相对路径，不会返回这些码。
 */
const SHARE_OFF_APPENDIX = Object.freeze({
  PATH_NETWORK_UNSUPPORTED: {
    zh: '共享盘读取已关闭。',
    en: 'Reading network shares is turned off.',
  },
  PATH_DRIVE_NETWORK: {
    zh: '共享盘读取已关闭；可改用本机路径。',
    en: 'Reading network shares is turned off; use a local path instead if there is one.',
  },
  CWD_PATH_UNSUPPORTED: {
    zh: '共享盘读取已关闭。',
    en: 'Reading network shares is turned off.',
  },
});

/**
 * 材料状态块“说明”行的两语文本（design §4.4）：当前 AGENTS.md 因设置或路径无法核实而跳过的两种原因。
 * 键是 `status.notes` 里结构化说明的标识，装配方按键写入、渲染时按审查语言取句。
 */
export const MATERIAL_NOTE_TEXTS = Object.freeze({
  'agents-file-skipped-share-off': {
    zh: '当前目录的 AGENTS.md 没有补读：执行目录位于共享盘或其盘符类型无法确认，而共享盘读取已关闭，没有访问该路径。',
    en: 'The current directory’s AGENTS.md was not read: the working directory is on a network share or its drive type cannot be confirmed, and reading network shares is turned off, so the path was not accessed.',
  },
  // 非 Windows 版按平台取用（design §4.4）：同一句改成挂载网络共享与挂载类型的说法。
  'agents-file-skipped-share-off-mount': {
    zh: '当前目录的 AGENTS.md 没有补读：执行目录位于挂载的网络共享上，或其挂载类型无法确认，而共享盘读取已关闭，没有访问该路径。',
    en: 'The current directory’s AGENTS.md was not read: the working directory is on a mounted network share, or its mount type cannot be confirmed, and reading network shares is turned off, so the path was not accessed.',
  },
  'agents-file-skipped-unverified': {
    zh: '当前目录的 AGENTS.md 没有补读：到该文件的路径经过符号链接、目录联结点或无法核实的路径段，没有访问该路径。',
    en: 'The current directory’s AGENTS.md was not read: the path to it passes through a symbolic link, a directory junction, or a segment that could not be verified, so the path was not accessed.',
  },
  // 文件不存在、空文件与读取故障分开写；读取故障的原因由装配方另写进材料读取失败清单。
  'agents-file-missing': {
    zh: '当前目录没有 AGENTS.md，没有补读。',
    en: 'There is no AGENTS.md in the current directory, so nothing was read.',
  },
  'agents-file-empty': {
    zh: '当前目录的 AGENTS.md 是空文件，没有可补读的内容。',
    en: 'The current directory’s AGENTS.md is empty, so there was nothing to read.',
  },
  'agents-file-read-failed': {
    zh: '当前目录的 AGENTS.md 读取失败，没有取得内容；原因见材料读取失败清单。',
    en: 'Reading the current directory’s AGENTS.md failed, so its content was not obtained; see the material read failures for the reason.',
  },
  // 非 Windows 挂载表查询持续失败（命令缺失、不可解析、无根挂载条目等）：材料状态说明只查了部分范围；
  // 查询随本次审查取消或到点中止时不写这一句，改写 agents-file-read-stopped（design §4.4“没有挂载表时”）。
  'mount-table-unavailable': {
    zh: '只查了部分范围：本次没有可用的挂载表，无法确认路径是否位于网络挂载上；相关文件调查按未核实跳过，未访问这些路径。',
    en: 'Only part of the range was checked: no usable mount table was available this review, so paths could not be confirmed as local; the related file investigation was skipped as unverified without accessing the paths.',
  },
  // 取消或到点中止的宿主读取；它不是调查残留，也不能伪称已读完。
  'agents-file-read-stopped': {
    zh: '当前目录的 AGENTS.md 补读因取消或到点中止，没有取得完整内容；中止的读取不登记为调查残留。',
    en: 'Reading the current directory’s AGENTS.md was stopped by cancellation or the deadline, so its full content was not obtained; the stopped read is not registered as an investigation residue.',
  },
});

/** 补读跳过原因归到材料状态说明：关闭态专用码按平台取共享盘说明，其余是路径无法核实。 */
export function agentsFileSkipNoteKey(code, platform = process.platform) {
  if (SHARE_OFF_ONLY_CODES.includes(code)) {
    return platform === 'win32' ? 'agents-file-skipped-share-off' : 'agents-file-skipped-share-off-mount';
  }
  return 'agents-file-skipped-unverified';
}

/** POSIX 遍历与 `list_dir` 跳过挂载子项时共用的结果说明（design §4.4）；`{n}` 为跳过子项数。 */
export const MOUNT_SKIPPED_TEXTS = Object.freeze({
  zh: '有 {n} 个子项位于网络挂载或无法确认挂载类型的挂载上，已跳过；需要其中的内容时，请按目标的实际路径单独调用。',
  en: '{n} entries were skipped because they are on network mounts or on mounts whose type could not be confirmed; if you need their content, call the tool again with the target’s actual path.',
});

/**
 * @param {'zh' | 'en'} language
 * @param {number} count
 * @returns {string}
 */
export function mountSkippedText(language, count) {
  const lang = language === 'zh' ? 'zh' : 'en';
  return MOUNT_SKIPPED_TEXTS[lang].replace('{n}', String(Number.isFinite(count) ? count : 0));
}

/**
 * 工具结果的两语错误/状态说明。只替换已知的稳定码或状态；结构化字段原样保留。
 * @param {'zh' | 'en'} language
 * @param {{status?: string, code?: string, message?: string, pathClass?: string, [key: string]: unknown}} result
 * @param {{shareReads?: boolean, platform?: string}} [options] - 本次申请的共享盘读取设置与平台；关闭（或缺省）时关闭态专用码说明原因，非 Windows 取挂载共享的整句（design §4.4）。
 * @returns {{message?: string}}
 */
export function localizedToolMessage(language, result, { shareReads, platform } = {}) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const windows = platform === undefined ? process.platform === 'win32' : platform === 'win32';
  const code = typeof result?.code === 'string' ? result.code : undefined;
  // 父目录不可列、逐段核实也失败：消息不能落成“目标不可读”。
  if (code === 'FS_PERMISSION_DENIED' && result?.pathClass === 'parent-unlistable') return { message: PARENT_UNLISTABLE_TEXT[lang] };
  if (code !== undefined && TOOL_TEXTS[code] !== undefined) {
    if (code === 'PATH_SEGMENT_UNVERIFIED' && result?.pathClass !== 'short-name-unverified') {
      return { message: TOOL_TEXTS.PATH_SEGMENT_UNVERIFIED_SEGMENT_NOT_MATCHED[lang] };
    }
    if (!windows && NON_WINDOWS_TOOL_TEXTS[code] !== undefined) return { message: NON_WINDOWS_TOOL_TEXTS[code][lang] };
    const appendix = windows && shareReads !== true ? SHARE_OFF_APPENDIX[code] : undefined;
    if (appendix !== undefined) return { message: `${TOOL_TEXTS[code][lang]}${lang === 'zh' ? '' : ' '}${appendix[lang]}` };
    return { message: TOOL_TEXTS[code][lang] };
  }
  if (result?.status === 'empty') {
    return { message: lang === 'zh' ? '没有匹配结果；空结果不证明没有限制或对象不存在。' : 'No matches; an empty result proves neither that there is no restriction nor that the object is absent.' };
  }
  if (result?.status === 'unavailable') {
    return { message: lang === 'zh' ? '目前无法调查此项。' : 'This item cannot currently be investigated.' };
  }
  return {};
}
