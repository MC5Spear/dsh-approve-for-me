/**
 * 材料来源目录与核实读取（design §3.5、§3.6；requirements §6.6.3、§6.6.4）。
 *
 * 本模块把两条线接在一起：
 * 1. 原始事件本身能证明的材料：随消息提交的 `type:'file'` 附件引用，按消息身份、块位置与完整
 *    `FileAttachmentRef` 绑定后，用宿主 `attachments.readFileStream` 逐块校验字节数与摘要，
 *    严格按 UTF-8 解码，再按请求窗口交付；校验结束前不发布任何文本。
 * 2. 原始事件只有渲染副本、需要额外执行关联的材料：DSH 另存的工具结果、命令原始 stdout/stderr、
 *    后台作业的完整流副本。只有真实观察器按 design 核对过执行、最终入账事件与来源后，目录才签发
 *    可读 part；事件里看起来像另存提示的文字本身不授予读取权。关联或来源不成立时只保留预览与缺项。
 *
 * part 是本次审批内随机生成的短标识，绑定审批、会话、事件版本与来源；读取始终只取当前审批上界内的
 * 原事件，不预读整份另存正文，也不返回任何存储路径给模型。
 */
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { DATA_DIR_NAME } from './constants.js';
import { messageOf, textOf } from './sources.js';
import { createRestrictedSources } from './restricted-sources.js';

const MESSAGE_TYPES = new Set(['user/message', 'developer/message', 'assistant/message']);
const ATTACHMENT_ID = /^sha256:[0-9a-f]{64}$/u;
const FILE_CHUNK = 64 * 1024;
const ORIGINS = new Set(['attachment', 'spill', 'command', 'job']);

/** 稳定 JSON：对象键排序，用于比较完整附件引用。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function eventVersionOf(event) {
  return event?.version === undefined ? sha256Hex(JSON.stringify(event ?? null)) : String(event.version);
}

function pathModuleOf(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function absPath(value, platform) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const module = pathModuleOf(platform);
  if (!module.isAbsolute(value)) return undefined;
  return module.resolve(value);
}

/** target 是否等于 root 或位于 root 之下（按路径段边界；Windows 忽略大小写）。 */
function withinRoot(root, target, platform) {
  if (typeof root !== 'string' || typeof target !== 'string' || root.length === 0 || target.length === 0) return false;
  const module = pathModuleOf(platform);
  const base = module.resolve(root);
  const candidate = module.resolve(target);
  const relative = module.relative(base, candidate);
  if (relative.length === 0) return true;
  if (module.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${module.sep}`) && !relative.startsWith('../');
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * 校验一个 `FileAttachmentRef` 是否完整：内容寻址标识、非空显示名与非负整数长度。
 * @param {unknown} ref
 * @returns {boolean}
 */
export function isFileAttachmentRef(ref) {
  if (ref === null || typeof ref !== 'object') return false;
  if (typeof ref.attachmentId !== 'string' || !ATTACHMENT_ID.test(ref.attachmentId)) return false;
  if (typeof ref.name !== 'string' || ref.name.length === 0 || /[\0\r\n]/u.test(ref.name)) return false;
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) return false;
  return true;
}

/**
 * 列出消息事件里可绑定的文件附件 occurrence。只认已提交的消息事件；上传回执、草稿、队列操作或
 * 工具结果里形似 file 的块不产生材料。
 * @param {object} event
 * @returns {{messageId: string, blockIndex: number, ref: object, refJson: string}[]}
 */
export function fileAttachmentsOf(event) {
  if (!MESSAGE_TYPES.has(event?.type)) return [];
  const message = messageOf(event);
  if (message === null || typeof message !== 'object') return [];
  if (typeof message.id !== 'string' || message.id.length === 0) return [];
  if (!Array.isArray(message.content)) return [];
  const out = [];
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index];
    if (block === null || typeof block !== 'object') continue;
    if (block.type !== 'file' && block.type !== 'attachment') continue;
    if (!isFileAttachmentRef(block.attachment)) continue;
    out.push({ messageId: message.id, blockIndex: index, ref: block.attachment, refJson: canonicalJson(block.attachment) });
  }
  return out;
}

/**
 * 识别文本末尾的 spill-policy 另存提示。只识别格式，不证明来源或原文；调用方仍需真实关联。
 * @param {string} text
 * @returns {{locator: string, omittedText: string, hint: string, preview: string} | undefined}
 */
export function parseSpillNotice(text) {
  if (typeof text !== 'string' || text.length === 0 || !text.endsWith(')')) return undefined;
  const marker = ' Full formatted result stored at: ';
  let open = -1;
  let search = text.length;
  while (open < 0) {
    const markerAt = text.lastIndexOf(marker, search);
    if (markerAt < 0) return undefined;
    const candidateOpen = text.lastIndexOf('(', markerAt);
    if (candidateOpen < 0) return undefined;
    const before = candidateOpen === 0 ? '' : text.slice(0, candidateOpen);
    if (candidateOpen === 0 || before.endsWith('\n\n') || before.endsWith('\n')) {
      open = candidateOpen;
      break;
    }
    search = markerAt - 1;
  }
  const inside = text.slice(open + 1, -1);
  const markerAt = inside.indexOf(marker);
  if (markerAt <= 0) return undefined;
  const omittedText = inside.slice(0, markerAt);
  const location = inside.slice(markerAt + marker.length);
  const guideAt = location.indexOf('. ');
  if (guideAt <= 0) return undefined;
  const locator = location.slice(0, guideAt);
  const hint = location.slice(guideAt + 2);
  if (hint.length === 0 || !path.isAbsolute(locator)) return undefined;
  if (omittedText.length > 240) return undefined;
  let preview = text.slice(0, open);
  preview = preview.replace(/\n+$/u, '');
  return { locator, omittedText, hint, preview };
}

/** 消息内容块转纯文本（文本块原样拼接，保留模型实际看到的顺序）。 */
export function contentTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('');
}

/** 内容块签名：仅用于判断观察到的执行结果与入账事件是否同一份内容。 */
export function contentSignatureOf(content) {
  if (typeof content === 'string') return JSON.stringify([['text', content]]);
  if (!Array.isArray(content)) return 'null';
  return JSON.stringify(content.map((block) => {
    if (block?.type === 'text' && typeof block.text === 'string') return ['text', block.text];
    if (block?.type === 'image') return ['image', block.attachment?.attachmentId ?? null];
    if (block?.type === 'file') return ['file', block.attachment?.attachmentId ?? null];
    return [String(block?.type ?? 'unknown')];
  }));
}

/** 来源会话在溢出库中的目录名。 */
export function sessionDirName(sessionId) {
  return `session-${sha256Hex(String(sessionId)).slice(0, 12)}`;
}

/** 事件可读文本：tool 结果为消息正文，PTC 派发为日志内容，消息事件为消息内容。 */
function eventContentText(event) {
  if (event?.type === 'tool/result') return textOf(event.data?.message?.content);
  if (event?.type === 'tool/ptc-dispatch') return contentTextOf(event.data?.content);
  return textOf(messageOf(event)?.content);
}

function eventContentBlocks(event) {
  if (event?.type === 'tool/result') return event.data?.message?.content;
  if (event?.type === 'tool/ptc-dispatch') return event.data?.content;
  return messageOf(event)?.content;
}

/**
 * 从部署注入的根和真实观察结果建立受限来源表。拿不到真实根的类别记入缺口，不把未知路径当作普通本机路径。
 * @param {object} [input]
 * @returns {{entries: object[], gaps: string[]}}
 */
export function restrictedEntriesFor(input = {}) {
  const platform = input.platform ?? process.platform;
  const module = pathModuleOf(platform);
  const entries = [];
  const gaps = [];
  const add = (kind, roots, { unknown = false, reason } = {}) => {
    const rawRoots = (Array.isArray(roots) ? roots : [roots]).filter((root) => typeof root === 'string' && root.length > 0);
    const valid = uniqueStrings(rawRoots.map((root) => absPath(root, platform)));
    if (valid.length === 0) {
      gaps.push(typeof kind === 'string'
        ? (rawRoots.some((root) => absPath(root, platform) === undefined) ? `${kind}-root-relative` : `${kind}-root-missing`)
        : 'restricted-root-missing');
      return;
    }
    if (rawRoots.some((root) => absPath(root, platform) === undefined)) gaps.push(`${kind}-root-relative`);
    entries.push({ kind, roots: valid, state: unknown ? 'unknown' : 'restricted', ...(reason === undefined ? {} : { reason }) });
  };
  const dshHome = absPath(input.dshHome, platform);
  const attachmentRoots = [
    input.attachments?.root,
    input.attachmentsRoot,
    dshHome === undefined ? undefined : module.join(dshHome, 'attachments', 'v1'),
  ];
  add('attachment-store', attachmentRoots);
  const spillRoots = [input.spillStore?.root, input.spillRoot];
  add('spill-store', spillRoots);
  const commandRoots = [
    ...(Array.isArray(input.commandOutputDirs) ? input.commandOutputDirs : []),
    ...(Array.isArray(input.commandOutputDirsExtra) ? input.commandOutputDirsExtra : []),
  ];
  if (commandRoots.length > 0) add('command-output', commandRoots);
  else gaps.push('command-output-root-none-observed');
  const privateRoot = input.pluginPrivateRoot ?? (dshHome === undefined ? undefined : module.join(dshHome, DATA_DIR_NAME));
  add('plugin-private', privateRoot);
  const sessionRoots = [
    ...(Array.isArray(input.sessionStorageRoots) ? input.sessionStorageRoots : []),
  ];
  const persistence = input.sessionPersistence;
  if (persistence !== undefined && persistence !== null) {
    if (typeof persistence.config?.root === 'string') sessionRoots.push(persistence.config.root);
    else if (typeof persistence.root === 'string') sessionRoots.push(persistence.root);
  }
  // SQLite 会话查询索引的独立 path 及关联日志同属会话存储来源（design §4.2.1）；:memory: 没有本机文件位置。
  const queryPath = input.sessionQueryPath ?? input.sessionQuery?.config?.path;
  if (typeof queryPath === 'string' && queryPath !== ':memory:' && absPath(queryPath, platform) !== undefined) {
    for (const candidate of [queryPath, `${queryPath}-wal`, `${queryPath}-shm`, `${queryPath}-journal`]) {
      if (absPath(candidate, platform) !== undefined) sessionRoots.push(candidate);
    }
  }
  if (sessionRoots.length > 0) add('session-storage', sessionRoots);
  else gaps.push('session-storage-root-missing');
  for (const extra of Array.isArray(input.restrictedEntries) ? input.restrictedEntries : []) {
    if (extra === null || typeof extra !== 'object') continue;
    const rootsRaw = extra.roots ?? extra.paths ?? (typeof extra.root === 'string' ? [extra.root] : extra.root);
    const rawRoots = (Array.isArray(rootsRaw) ? rootsRaw : [rootsRaw]);
    const roots = uniqueStrings(rawRoots.map((root) => absPath(root, platform)));
    const kindLabel = typeof extra.kind === 'string' && extra.kind.length > 0 ? extra.kind : 'unknown';
    if (roots.length === 0) {
      gaps.push(rawRoots.some((root) => typeof root === 'string' && root.length > 0) ? `${kindLabel}-root-relative` : `${kindLabel}-root-missing`);
      continue;
    }
    if (rawRoots.some((root) => typeof root === 'string' && root.length > 0 && absPath(root, platform) === undefined)) {
      gaps.push(`${kindLabel}-root-relative`);
    }
    entries.push({
      ...(typeof extra.kind === 'string' ? { kind: extra.kind } : { kind: 'unknown' }),
      roots,
      state: extra.state === 'unknown' || extra.unverified === true ? 'unknown' : 'restricted',
      ...(typeof extra.reason === 'string' && extra.reason.length > 0 ? { reason: extra.reason } : {}),
    });
  }
  return { entries, gaps: uniqueStrings(gaps) };
}

/** 本地化文案（中/英含义一致，技术标识保持原样）。 */
function textsFor(zh) {
  const t = (zhText, enText) => (zh ? zhText : enText);
  return {
    attachmentLabel: (name, bytes, verified) => verified
      ? t(`随消息提交的文本文件「${name}」（声明 ${bytes} 字节）`, `Text file "${name}" submitted with the message (declared ${bytes} bytes)`)
      : t(`随消息提交的文件「${name}」（${bytes} 字节，尚未核实为文本）`, `File "${name}" submitted with the message (${bytes} bytes; not yet verified as text)`),
    spillLabel: t('DSH 另存的工具结果原文', 'Saved tool result original text'),
    spillPreviewLabel: t('工具结果中的另存提示与预览', 'Saved-result notice and preview in the tool result'),
    commandLabel: (stream, job) => job
      ? (stream === 'stderr'
        ? t('后台作业的原始标准错误（stderr）', 'Raw standard error (stderr) of the background job')
        : t('后台作业的原始标准输出（stdout）', 'Raw standard output (stdout) of the background job'))
      : (stream === 'stderr'
        ? t('命令的原始标准错误（stderr）', 'Raw standard error (stderr) of the command')
        : t('命令的原始标准输出（stdout）', 'Raw standard output (stdout) of the command')),
    notes: {
      attachment: t(
        '用户自身指令是否把它设为要求，由原消息判断；附件只作为材料，不因存在而扩大授权。',
        'The user\'s own instructions determine whether this file sets requirements; the attachment is material and does not widen authorization by itself.',
      ),
      attachmentRead: t(
        '读取时按原消息身份、块位置与完整附件的字节数和摘要核实；同一文件每次出现分别核实。',
        'Reading verifies the original message identity, block position, and the full attachment bytes and digest; every occurrence of the same file is verified separately.',
      ),
      spill: t(
        '这是另存结果原文，与事件中展示的预览分开；只有真实执行关联与来源核实通过的另存位置才可读。',
        'This is the saved result original, separate from the preview shown in the event; it is readable only when the real execution association and storage source were verified.',
      ),
      spillUnverified: t(
        '工具结果里有另存提示或预览，但没有足够的执行关联与来源核实证据；不能把提示里的位置当作可读原文，只保留事件中已有的文字。',
        'The tool result contains a saved-result notice or preview, but there is not enough evidence of the real execution association and storage source; the notice location is not readable and only the text already in the event is kept.',
      ),
      spillNoAssociation: t(
        '工具结果只有渲染后的文字；未能核实另存正文与原执行的关联，因此不提供另存原文入口。',
        'The tool result has only rendered text; the saved body could not be associated with the original execution, so no saved-original entry is offered.',
      ),
      command: t(
        '这是命令原始输出流的副本，只作执行证据，不是用户授权；事件中展示的文字与这份副本分开。',
        'This copy of the command output stream is execution evidence only, not user authorization; the displayed text in the event is separate from this copy.',
      ),
      commandNoCopy: t(
        '该输出流展示时已被截短，但没有经核实的完整副本位置；完整内容不可用，只保留事件中已有的预览。',
        'This stream was truncated for display and no verified saved copy is available; the full text is unavailable and only the preview in the event is kept.',
      ),
      commandPathUnverified: t(
        '输出流有保存位置，但该位置不在已核实的命令输出目录内或无法通过文件校验；不提供该副本入口。',
        'The stream names a saved location, but it is not inside a verified command-output directory or cannot pass file verification; no copy entry is offered.',
      ),
      jobUnsettled: t(
        '该后台作业在本笔审批上界前尚未结算；为避免引入后来产生的内容，只保留收据中已有的展示，不提供完整原文。',
        'The background job had not settled by this approval\'s cut; to avoid later content, only the existing receipt display is kept and no full original is offered.',
      ),
      jobUnverified: t(
        '无法核实该作业的登记、结算或所有权与这条收据对应；不提供作业原文入口。',
        'The job registration, settlement, or ownership could not be verified against this receipt; no job-output original is offered.',
      ),
      jobNoCopy: t(
        '该后台作业没有可核实的完整输出副本，或输出流与副本无法逐流对应；只保留事件中已有的展示。',
        'The background job has no verifiable complete output copies, or streams cannot be matched to them one by one; only the existing event display is kept.',
      ),
      jobChanged: t(
        '作业的登记、结算或输出副本在读取时已变化；不能按旧版本读取。',
        'The job registration, settlement, or output copies changed at read time; the old version cannot be read.',
      ),
      notText: t(
        '该附件不是可严格按 UTF-8 解码的文本；不发布为文本，也不以空文本或替换字符代替。',
        'This attachment is not strictly valid UTF-8 text; it is not published as text, and neither empty text nor replacement characters stand in for it.',
      ),
      changed: t(
        '原事件、附件绑定或另存来源与签发时不一致，已被替换或改动；不能按旧版本读取。',
        'The original event, attachment binding, or saved source no longer matches what was issued; it was replaced or changed and cannot be read as the old version.',
      ),
      expired: t(
        '该来源对象已不存在、已清理或已过期；不能读取，也不从其他对象替代。',
        'The source object is gone, cleaned up, or expired; it cannot be read and is not substituted from another object.',
      ),
      unavailable: t(
        '当前无法读取该来源（服务不可用、来源根未知或校验条件不满足）；不从其他路径替代读取。',
        'The source cannot be read right now (service unavailable, storage root unknown, or verification conditions not met); it is not read through another path.',
      ),
      previewOnly: t(
        '只有事件中已展示的文字；没有可读的原文材料入口。',
        'Only the text already displayed in the event is available; there is no readable original-material entry.',
      ),
    },
    readHint: (part, scope, eventSeq, kind) => t(
      `材料 part=${part}（${kind}）绑定 scope=${scope}、eventSeq=${eventSeq}。用 history_page 传入 scope、eventSeq、part、offset、maxChars 读取经核实的窗口；按返回的 nextOffset 续读，不预读整份正文。`,
      `Material part=${part} (${kind}) is bound to scope=${scope}, eventSeq=${eventSeq}. Read a verified window with history_page using scope, eventSeq, part, offset, and maxChars; continue with the returned nextOffset and do not pre-read the whole body.`,
    ),
    scopeLabel: (kind, scope, eventSeq, note) => t(
      `材料：${kind}；scope=${scope}，eventSeq=${eventSeq}；${note}`,
      `Material: ${kind}; scope=${scope}, eventSeq=${eventSeq}; ${note}`,
    ),
  };
}

function readError(code, zh, message) {
  return { ok: false, code, message: message ?? zh };
}

/**
 * 创建本次审批的材料目录。
 * @param {object} input
 * @returns {object}
 */
export function createMaterialCatalog(input = {}) {
  if (typeof input.approvalId !== 'string' || input.approvalId.length === 0) {
    throw new TypeError('createMaterialCatalog: approvalId is required');
  }
  const approvalId = input.approvalId;
  const platform = input.platform ?? process.platform;
  const module = pathModuleOf(platform);
  const zh = input.language !== 'en';
  const T = textsFor(zh);
  const fsService = input.fs;
  const attachments = input.attachments ?? input.fsAttachmentStore;
  const spillStore = input.spillStore ?? input.spill;
  const jobs = input.jobs;
  const observer = input.observer ?? input.materialObserver;
  const hostLstat = typeof input.hostLstat === 'function' ? input.hostLstat : undefined;
  const now = input.now ?? Date.now;
  const signal = input.signal;
  const remaining = typeof input.deadline === 'function' ? input.deadline : () => Number.POSITIVE_INFINITY;
  const spillRoot = absPath(spillStore?.root, platform);

  const restricted = restrictedEntriesFor({
    platform,
    dshHome: input.dshHome,
    pluginPrivateRoot: input.pluginPrivateRoot,
    attachments,
    attachmentsRoot: input.attachmentsRoot,
    spillStore,
    spillRoot,
    commandOutputDirs: [
      ...(typeof observer?.commandOutputDirs === 'function' ? observer.commandOutputDirs() : []),
      ...(Array.isArray(input.commandOutputDirs) ? input.commandOutputDirs : []),
    ],
    commandOutputDirsExtra: input.commandOutputDirsExtra,
    sessionStorageRoots: input.sessionStorageRoots,
    sessionPersistence: input.sessionPersistence,
    sessionQuery: input.sessionQuery,
    sessionQueryPath: input.sessionQueryPath,
    restrictedEntries: input.restrictedEntries,
  });
  const restrictedSources = createRestrictedSources({ platform, entries: restricted.entries, gaps: restricted.gaps });
  const commandDirs = new Set(
    restricted.entries.filter((entry) => entry.kind === 'command-output')
      .flatMap((entry) => entry.roots.map((root) => module.resolve(root))),
  );

  const parts = new Map();
  const events = new Map();
  const cuts = new Map();
  let partCounter = 0;

  function newPartId() {
    partCounter += 1;
    return `mp-${randomBytes(8).toString('hex')}`;
  }

  function cutFor(sessionId, explicit) {
    if (Number.isSafeInteger(explicit) && explicit >= -1) return explicit;
    const stored = cuts.get(sessionId);
    return Number.isSafeInteger(stored) && stored >= -1 ? stored : undefined;
  }

  function commandDirKnown(parentDir) {
    const normalized = absPath(parentDir, platform);
    if (normalized === undefined) return false;
    return commandDirs.has(module.resolve(normalized));
  }

  function markChanged(record) {
    record.current = false;
    record.state = 'changed';
  }

  function markExpired(record) {
    record.current = false;
    record.state = 'expired';
  }

  function registerPart({ sessionId, eventSeq, eventVersion, kind, origin, read, record = {}, descriptor = {}, ...rest }) {
    const part = newPartId();
    const entry = {
      part,
      id: part,
      approvalId,
      sessionId,
      eventSeq,
      eventVersion,
      kind,
      origin,
      state: 'unverified',
      current: true,
      createdSeq: partCounter,
      ...rest,
      read,
      ...record,
    };
    parts.set(part, entry);
    return entry;
  }

  function omissionNote(key, record) {
    const notes = T.notes;
    switch (key) {
      case 'association-unverified': return notes.spillNoAssociation;
      case 'not-utf8-text': return notes.notText;
      case 'source-changed': return notes.changed;
      case 'source-expired': return notes.expired;
      case 'source-unavailable': return notes.unavailable;
      case 'job-unsettled-at-cut': return notes.jobUnsettled;
      case 'job-registration-unverified': return notes.jobUnverified;
      case 'job-output-copy-unavailable': return notes.jobNoCopy;
      case 'stream-truncated-no-copy': return notes.commandNoCopy;
      case 'command-path-unverified': return notes.commandPathUnverified;
      case 'preview-only': return notes.previewOnly;
      case 'not-yet-verified-as-text': return '';
      default: return '';
    }
  }

  function descriptorOf(item, scope) {
    const record = item.record;
    const gap = item.gap;
    if (gap !== undefined) {
      return {
        kind: gap.kind,
        origin: gap.origin,
        state: gap.state ?? 'unverified',
        scope,
        eventSeq: gap.eventSeq,
        source: gap.origin,
        range: gap.range ?? { unit: 'unicode-code-points' },
        omissions: gap.omissions ?? ['preview-only'],
        label: gap.label,
        note: gap.note,
        hint: T.scopeLabel(gap.label, scope, gap.eventSeq, gap.note),
      };
    }
    const expired = record.state === 'expired';
    const changed = record.current === false || record.state === 'changed';
    const unavailable = record.state === 'unavailable';
    const notText = record.textState === 'not-text';
    const active = !expired && !changed && !unavailable;
    let state = 'verified';
    const omissions = [];
    if (expired) {
      state = 'expired';
      omissions.push('source-expired');
    } else if (changed) {
      state = 'changed';
      omissions.push('source-changed');
    } else if (unavailable) {
      state = 'unavailable';
      omissions.push('source-unavailable');
    } else if (notText) {
      state = 'unverified';
      omissions.push('not-utf8-text');
    } else if (record.verified !== true) {
      state = 'unverified';
      omissions.push('not-yet-verified-as-text');
    }
    const label = typeof record.label === 'function' ? record.label(record.verified === true, record) : record.label;
    const notes = [record.note?.(record) ?? ''];
    for (const key of omissions) {
      const note = omissionNote(key, record);
      if (note && !notes.includes(note)) notes.push(note);
    }
    if (record.extraNote !== undefined) notes.push(record.extraNote);
    const noteText = notes.filter((item) => item.length > 0).join(' ');
    const partAvailable = active && !notText;
    const range = { ...(record.range ?? { unit: 'unicode-code-points' }) };
    if (record.totalChars !== undefined) range.totalChars = record.totalChars;
    const descriptor = {
      kind: record.kind,
      origin: record.origin,
      state,
      scope,
      eventSeq: record.eventSeq,
      source: record.origin,
      range,
      omissions,
      label,
      note: noteText,
    };
    if (partAvailable) {
      descriptor.part = record.part;
      descriptor.hint = `${T.readHint(record.part, scope, record.eventSeq, record.kind)} ${noteText}`.trim();
      if (record.form === 'job') descriptor.form = 'job';
    } else {
      descriptor.hint = T.scopeLabel(label, scope, record.eventSeq, noteText);
    }
    return descriptor;
  }

  function hintsFromDescriptors(descriptors) {
    return descriptors.map((descriptor) => descriptor.hint);
  }

  // ── 随消息提交的附件 ─────────────────────────────────────────────────────
  function bindAttachmentCandidate(sessionId, eventSeq, eventVersion, occurrence, scope) {
    const { ref } = occurrence;
    const recordBase = {
      occurrence,
      messageId: occurrence.messageId,
      blockIndex: occurrence.blockIndex,
      ref: { ...ref },
      refJson: occurrence.refJson,
      verified: false,
      textState: undefined,
      totalChars: undefined,
      range: { unit: 'unicode-code-points', declaredBytes: ref.bytes },
      origin: 'attachment',
      form: 'file',
      label: (verified) => T.attachmentLabel(ref.name, ref.bytes, verified),
      note: () => `${T.notes.attachment} ${T.notes.attachmentRead}`,
    };
    const read = async ({ event, part, offset, maxChars, signal: readSignal }) => {
      if (part !== undefined && part.part !== record.part && part.id !== record.part) {
        return readError('PART_MISMATCH', 'part 身份不一致', 'part identity mismatch');
      }
      if (readSignal?.aborted || signal?.aborted) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
      if (Number.isFinite(remaining()) && remaining() <= 0) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'no time left to read the material');
      const actual = fileAttachmentsOf(event).find((item) => item.messageId === record.messageId
        && item.blockIndex === record.blockIndex && canonicalJson(item.ref) === record.refJson);
      if (actual === undefined) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      if (typeof attachments?.readFileStream !== 'function') {
        return readError('PART_UNAVAILABLE', T.notes.unavailable);
      }
      const hash = createHash('sha256');
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let bytes = 0;
      let position = 0;
      let windowText = '';
      let windowChars = 0;
      let total = 0;
      let failed;
      const consume = (text) => {
        for (const ch of text) {
          if (position >= offset && windowChars < maxChars) {
            windowText += ch;
            windowChars += 1;
          }
          position += 1;
        }
        total = position;
      };
      try {
        for await (const chunk of attachments.readFileStream({ ...record.ref }, readSignal)) {
          if (readSignal?.aborted || signal?.aborted) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
          if (Number.isFinite(remaining()) && remaining() <= 0) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'no time left to read the material');
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (bytes + data.length > record.ref.bytes) {
            markChanged(record);
            return readError('PART_CHANGED', T.notes.changed);
          }
          hash.update(data);
          bytes += data.length;
          consume(decoder.decode(data, { stream: true }));
        }
        consume(decoder.decode());
      } catch (error) {
        if (error?.name === 'AbortError' || readSignal?.aborted || signal?.aborted) failed = readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
        else if (error?.code === 'ATTACHMENT_NOT_FOUND') {
          markExpired(record);
          failed = readError('PART_EXPIRED', T.notes.expired);
        } else if (error?.code === 'ATTACHMENT_CORRUPT') {
          markChanged(record);
          failed = readError('PART_CHANGED', T.notes.changed);
        } else if (error?.code === 'FS_NOT_TEXT' || error?.code === 'ATTACHMENT_NOT_TEXT' || error instanceof TypeError) {
          record.textState = 'not-text';
          failed = readError('FS_NOT_TEXT', T.notes.notText);
        } else if (error?.code === 'ENOENT') {
          markExpired(record);
          failed = readError('PART_EXPIRED', T.notes.expired);
        } else failed = readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
        return failed;
      }
      if (bytes !== record.ref.bytes || hash.digest('hex') !== record.ref.attachmentId.slice('sha256:'.length)) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      record.verified = true;
      record.state = 'verified';
      record.totalChars = total;
      record.range = { unit: 'unicode-code-points', declaredBytes: record.ref.bytes, totalChars: total };
      return { ok: true, text: windowText, total, windowed: true };
    };
    const record = registerPart({
      ...recordBase,
      sessionId,
      eventSeq,
      eventVersion,
      kind: 'attachment',
      origin: 'attachment',
      read,
      descriptor: { range: recordBase.range },
    });
    record.part = record.id;
    return record;
  }

  // ── 专用文件读取（另存结果、命令输出、作业副本）────────────────────────────
  async function readDedicatedFile(targetPath, offset, maxChars, readSignal, expected = {}) {
    if (typeof fsService?.readByteRange !== 'function' || typeof fsService?.lstat !== 'function'
      || typeof fsService?.resolve !== 'function' || typeof fsService?.stat !== 'function'
      || typeof fsService?.processPathFromHostPath !== 'function') {
      return readError('PART_UNAVAILABLE', T.notes.unavailable);
    }
    if (readSignal?.aborted || signal?.aborted) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
    if (Number.isFinite(remaining()) && remaining() <= 0) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'no time left to read the material');
    const hostPath = absPath(targetPath, platform);
    if (hostPath === undefined) return readError('PART_UNAVAILABLE', T.notes.unavailable);
    if (hostLstat !== undefined) {
      try {
        const info = await hostLstat(hostPath);
        if (info === undefined || info === null) {
          return readError('PART_EXPIRED', T.notes.expired);
        }
        if (typeof info.isSymbolicLink === 'function' && info.isSymbolicLink()) return readError('PART_CHANGED', T.notes.changed);
        if (typeof info.isFile === 'function' && !info.isFile()) return readError('PART_CHANGED', T.notes.changed);
        if (typeof info.nlink === 'number' && info.nlink > 1) return readError('PART_CHANGED', T.notes.changed, 'the source file has extra hard links');
        if (typeof info.nlink === 'bigint' && info.nlink > 1n) return readError('PART_CHANGED', T.notes.changed, 'the source file has extra hard links');
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return readError('PART_EXPIRED', T.notes.expired);
        return readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
      }
    }
    let processPath;
    try {
      processPath = fsService.processPathFromHostPath(hostPath);
    } catch {
      processPath = undefined;
    }
    if (typeof processPath !== 'string' || processPath.length === 0) return readError('PART_UNAVAILABLE', T.notes.unavailable);
    let pathInfo;
    try {
      pathInfo = await fsService.lstat(processPath, {}, readSignal);
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return readError('PART_EXPIRED', T.notes.expired);
      return readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
    }
    if (pathInfo === undefined) return readError('PART_EXPIRED', T.notes.expired);
    if (pathInfo.type !== 'file') return readError('PART_CHANGED', T.notes.changed);
    let target;
    try {
      target = await fsService.resolve(processPath, { signal: readSignal });
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return readError('PART_EXPIRED', T.notes.expired);
      return readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
    }
    let before;
    try {
      before = await fsService.stat(target, readSignal);
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return readError('PART_EXPIRED', T.notes.expired);
      return readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
    }
    if (before === undefined) return readError('PART_EXPIRED', T.notes.expired);
    if (before.type !== 'file') return readError('PART_CHANGED', T.notes.changed);
    // 同一 part 的后续读取必须仍是签发后首次核实的那份文件（版本与长度不变）。
    if (expected.version !== undefined && before.version !== expected.version) return readError('PART_CHANGED', T.notes.changed);
    if (expected.size !== undefined && before.size !== undefined && before.size !== expected.size) return readError('PART_CHANGED', T.notes.changed);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let position = 0;
    let readBytes = 0;
    let windowText = '';
    let windowChars = 0;
    let total = 0;
    const consume = (text) => {
      for (const ch of text) {
        if (position >= offset && windowChars < maxChars) {
          windowText += ch;
          windowChars += 1;
        }
        position += 1;
      }
      total = position;
    };
    const unchanged = async (afterBytes) => {
      let after;
      try {
        after = await fsService.stat(target, readSignal);
      } catch {
        return false;
      }
      if (after === undefined || after.type !== 'file') return false;
      if (after.version !== before.version) return false;
      if (before.size !== undefined && after.size !== before.size) return false;
      if (before.size !== undefined && afterBytes !== before.size) return false;
      return true;
    };
    try {
      if (typeof before.size === 'number' && before.size >= 0) {
        if (before.size === 0) {
          const after = await fsService.stat(target, readSignal);
          if (after === undefined || after.version !== before.version || after.size !== before.size) {
            return readError('PART_CHANGED', T.notes.changed);
          }
        } else {
          while (readBytes < before.size) {
            if (readSignal?.aborted || signal?.aborted) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
            if (Number.isFinite(remaining()) && remaining() <= 0) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'no time left to read the material');
            const range = await fsService.readByteRange(target, { offset: readBytes, length: Math.min(FILE_CHUNK, before.size - readBytes) }, readSignal);
            if (range.length === 0) return readError('PART_CHANGED', T.notes.changed);
            readBytes += range.length;
            consume(decoder.decode(range, { stream: true }));
          }
          const probe = await fsService.readByteRange(target, { offset: before.size, length: 1 }, readSignal);
          if (probe.length > 0) return readError('PART_CHANGED', T.notes.changed);
        }
      } else {
        let eof = false;
        while (!eof) {
          if (readSignal?.aborted || signal?.aborted) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
          if (Number.isFinite(remaining()) && remaining() <= 0) return readError('PART_UNAVAILABLE', T.notes.unavailable, 'no time left to read the material');
          const range = await fsService.readByteRange(target, { offset: readBytes, length: FILE_CHUNK }, readSignal);
          if (range.length === 0) {
            eof = true;
          } else {
            readBytes += range.length;
            consume(decoder.decode(range, { stream: true }));
            if (range.length < FILE_CHUNK) eof = true;
          }
        }
        const probe = await fsService.readByteRange(target, { offset: readBytes, length: 1 }, readSignal);
        if (probe.length > 0) return readError('PART_CHANGED', T.notes.changed);
      }
      consume(decoder.decode());
      if (!await unchanged(readBytes)) return readError('PART_CHANGED', T.notes.changed);
      // 文件路径本身仍须是普通文件：读取后再次做不跟随链接的路径检查。
      const afterPath = await fsService.lstat(processPath, {}, readSignal);
      if (afterPath === undefined) return readError('PART_EXPIRED', T.notes.expired);
      if (afterPath.type !== 'file') return readError('PART_CHANGED', T.notes.changed);
    } catch (error) {
      if (error?.code === 'FS_NOT_TEXT') return readError('FS_NOT_TEXT', T.notes.notText);
      if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return readError('PART_EXPIRED', T.notes.expired);
      if (error?.name === 'AbortError') return readError('PART_UNAVAILABLE', T.notes.unavailable, 'read cancelled');
      if (error instanceof TypeError) return readError('FS_NOT_TEXT', T.notes.notText);
      return readError('PART_UNAVAILABLE', T.notes.unavailable, String(error?.message ?? error));
    }
    return { ok: true, text: windowText, total, version: before.version, size: before.size, windowed: true };
  }

  // ── 真实观察关联的核对 ────────────────────────────────────────────────────
  function observationMatchesEvent(record, event) {
    const obs = record.observation;
    if (obs === undefined) return false;
    if (obs.sessionId !== record.sessionId || obs.eventSeq !== event.seq || obs.eventType !== event.type) return false;
    const actualVersion = eventVersionOf(event);
    if (obs.eventVersion !== actualVersion || record.eventVersion !== actualVersion) return false;
    if (event.type === 'tool/result') {
      const data = event.data ?? {};
      if (obs.call === undefined || obs.call.name !== obs.toolName) return false;
      if (data.message?.toolCallId !== obs.callId) return false;
      if (data.turn !== obs.call.turn || data.step !== obs.call.step) return false;
      if (typeof data.message?.isError === 'boolean' && data.message.isError !== obs.isError) return false;
      if (!Array.isArray(event.sourceEventSeqs) || !event.sourceEventSeqs.includes(obs.call.seq)) return false;
    } else if (event.type === 'tool/ptc-dispatch') {
      const data = event.data ?? {};
      if (obs.call === undefined) return false;
      if (data.subCallId !== obs.call.subCallId || data.name !== obs.call.name) return false;
      if (data.rootCallId !== obs.call.rootCallId || data.parentCallId !== obs.call.parentCallId) return false;
      if (data.subCallId !== obs.callId) return false;
      if (typeof data.isError === 'boolean' && data.isError !== obs.isError) return false;
      if (!Number.isSafeInteger(obs.call.seq) || obs.call.seq >= event.seq) return false;
    } else return false;
    return true;
  }

  function spillLocatorForEvent(record, event) {
    const notice = parseSpillNotice(eventContentText(event));
    if (notice === undefined) return undefined;
    const obs = record.observation;
    if (obs?.spill === undefined) return undefined;
    if (obs.spill.locator !== notice.locator) return undefined;
    if (record.locator !== notice.locator) return undefined;
    if (obs.spill.source !== 'post-execute' && obs.spill.source !== 'ptc-dispatch-log') return undefined;
    return notice;
  }

  function bindSpillCandidate(sessionId, eventSeq, eventVersion, observation, locator, scope, commandRootHint) {
    const record = registerPart({
      sessionId,
      eventSeq,
      eventVersion,
      kind: 'saved-result',
      origin: 'spill',
      observation,
      locator,
      root: spillRoot,
      verified: false,
      totalChars: undefined,
      range: { unit: 'unicode-code-points', container: 'full-saved-copy' },
      form: 'saved-result',
      label: (verified) => `${T.spillLabel}${verified ? '' : ''}`,
      note: () => T.notes.spill,
    });
    const read = async ({ event, part, offset, maxChars, signal: readSignal }) => {
      if (part !== undefined && part.part !== record.part && part.id !== record.part) return readError('PART_MISMATCH', 'part 身份不一致', 'part identity mismatch');
      if (!observationMatchesEvent(record, event)) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      const notice = spillLocatorForEvent(record, event);
      if (notice === undefined) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      if (spillStore === undefined || absPath(spillStore.root, platform) !== record.root || spillRoot === undefined) {
        return readError('PART_UNAVAILABLE', T.notes.unavailable);
      }
      const normalized = absPath(notice.locator, platform);
      if (normalized === undefined || !withinRoot(spillRoot, normalized, platform)) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      const relative = module.relative(module.resolve(spillRoot), module.resolve(normalized));
      const parts = relative.split(/[\\/]+/u).filter((item) => item.length > 0);
      if (parts.length !== 2 || parts[0] !== sessionDirName(record.sessionId) || parts.some((item) => item === '..' || item === '.')) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      const result = await readDedicatedFile(normalized, offset, maxChars, readSignal, {
        version: record.fileVersion,
        size: record.fileSize,
      });
      if (result.ok === true) {
        record.verified = true;
        record.state = 'verified';
        record.totalChars = result.total;
        record.fileVersion = result.version;
        record.fileSize = result.size;
        record.range = { unit: 'unicode-code-points', container: 'full-saved-copy', totalChars: result.total };
      } else if (result.code === 'PART_CHANGED' || result.code === 'PART_EXPIRED') {
        if (result.code === 'PART_EXPIRED') markExpired(record);
        else markChanged(record);
      } else if (result.code === 'FS_NOT_TEXT') {
        record.textState = 'not-text';
      }
      return result;
    };
    record.read = read;
    return record;
  }

  function verifyJob(sessionId, jobId, observation, bound) {
    if (typeof sessionId !== 'string' || typeof jobId !== 'string') return { ok: false, reason: 'job-registration-unverified' };
    const facts = typeof observer?.jobFacts === 'function' ? observer.jobFacts(sessionId, jobId) : undefined;
    if (facts === undefined || facts.registered === undefined) return { ok: false, reason: 'job-registration-unverified' };
    const registered = facts.registered;
    if (registered.owner !== sessionId) return { ok: false, reason: 'job-registration-unverified' };
    if (registered.toolCall === undefined || registered.toolCall.callId !== observation.callId
      || (registered.toolCall.rootCallId !== undefined && observation.rootCallId !== undefined && registered.toolCall.rootCallId !== observation.rootCallId)) {
      return { ok: false, reason: 'job-registration-unverified' };
    }
    if (bound === undefined || registered.seq > bound) return { ok: false, reason: 'job-unsettled-at-cut' };
    if (facts.settled === undefined) return { ok: false, reason: 'job-unsettled-at-cut' };
    if (facts.settled.owner !== sessionId || facts.settled.seq > bound) return { ok: false, reason: 'job-unsettled-at-cut' };
    let view;
    try {
      view = typeof jobs?.get === 'function' ? jobs.get(jobId, sessionId) : undefined;
    } catch {
      view = undefined;
    }
    if (view === undefined || view.id !== jobId || view.owner !== sessionId) return { ok: false, reason: 'job-registration-unverified' };
    if (view.status === 'running' || view.status === 'stopping') return { ok: false, reason: 'job-unsettled-at-cut' };
    return { ok: true, facts, view, spillPaths: Array.isArray(view.output?.spillPaths) ? [...view.output.spillPaths] : [] };
  }

  function bindCommandStream(sessionId, eventSeq, eventVersion, observation, stream, spillPath, scope, bound) {
    const origin = observation.command?.kind === 'background' || observation.command?.kind === 'promoted' ? 'job' : 'command';
    const parent = module.dirname(absPath(spillPath, platform) ?? spillPath);
    const record = registerPart({
      sessionId,
      eventSeq,
      eventVersion,
      kind: stream === 'stderr' ? 'command-stderr' : 'command-stdout',
      origin,
      observation,
      bound,
      path: absPath(spillPath, platform),
      stream,
      parentDir: absPath(parent, platform),
      verified: false,
      totalChars: undefined,
      range: { unit: 'unicode-code-points', container: 'complete-stream-copy' },
      form: origin,
      label: (verified) => T.commandLabel(stream, origin === 'job'),
      note: () => T.notes.command,
    });
    const read = async ({ event, part, offset, maxChars, signal: readSignal }) => {
      if (part !== undefined && part.part !== record.part && part.id !== record.part) return readError('PART_MISMATCH', 'part 身份不一致', 'part identity mismatch');
      if (!observationMatchesEvent(record, event)) {
        markChanged(record);
        return readError('PART_CHANGED', T.notes.changed);
      }
      if (origin === 'command') {
        const field = record.stream === 'stderr' ? observation.command?.stderr : observation.command?.stdout;
        const currentPath = absPath(field?.spillPath, platform);
        if (observation.command?.kind !== 'foreground' || currentPath !== record.path || !commandDirKnown(record.parentDir)) {
          markChanged(record);
          return readError('PART_CHANGED', T.notes.changed);
        }
      } else {
        const text = eventContentText(event);
        if (jobIdFromText(observation.command?.kind, text) !== observation.command?.jobId || observation.command?.jobId === undefined) {
          markChanged(record);
          return readError('PART_CHANGED', T.notes.changed);
        }
        const verified = verifyJob(sessionId, observation.command.jobId, observation, record.bound ?? cutFor(sessionId));
        if (verified.ok !== true) {
          if (verified.reason === 'job-unsettled-at-cut') return readError('PART_UNAVAILABLE', T.notes.jobUnsettled);
          markChanged(record);
          return readError('PART_CHANGED', T.notes.changed);
        }
        const index = record.stream === 'stderr' ? 1 : 0;
        if (verified.spillPaths.length !== 2 || absPath(verified.spillPaths[index], platform) !== record.path) {
          markChanged(record);
          return readError('PART_CHANGED', T.notes.changed);
        }
      }
      const result = await readDedicatedFile(record.path, offset, maxChars, readSignal, {
        version: record.fileVersion,
        size: record.fileSize,
      });
      if (result.ok === true) {
        record.verified = true;
        record.state = 'verified';
        record.totalChars = result.total;
        record.fileVersion = result.version;
        record.fileSize = result.size;
        record.range = { unit: 'unicode-code-points', container: 'complete-stream-copy', totalChars: result.total };
      } else if (result.code === 'PART_CHANGED' || result.code === 'PART_EXPIRED') {
        if (result.code === 'PART_EXPIRED') markExpired(record);
        else markChanged(record);
      } else if (result.code === 'FS_NOT_TEXT') {
        record.textState = 'not-text';
      }
      return result;
    };
    record.read = read;
    return record;
  }

  function jobIdFromText(kind, text) {
    if (kind === 'background') {
      const matches = [...String(text).matchAll(/started background job (\S+)/gu)];
      return matches.length === 1 ? matches[0][1] : undefined;
    }
    if (kind === 'promoted') {
      const matches = [...String(text).matchAll(/moved to background job (\S+?)(?:[;\])]|\s*$)/gu)];
      return matches.length === 1 ? matches[0][1] : undefined;
    }
    return undefined;
  }

  function previewGapFor(eventSeq, kind, origin, noteKey, extra = {}) {
    return {
      kind,
      origin,
      eventSeq,
      state: 'unverified',
      range: { unit: 'unicode-code-points' },
      omissions: [noteKey],
      label: kind === 'saved-result' ? T.spillPreviewLabel : T.commandLabel('stdout', origin === 'job'),
      note: omissionNote(noteKey),
      ...extra,
    };
  }

  function analyzeEvent(sessionId, event, eventSeq, eventVersion, bound, scope) {
    const items = [];
    // 1. 消息附件：只认已提交消息事件中的完整引用；不按内容 id 跨消息扫描。
    for (const occurrence of fileAttachmentsOf(event)) {
      const record = bindAttachmentCandidate(sessionId, eventSeq, eventVersion, occurrence, scope);
      items.push({ record });
    }
    // 2. 真实观察到的另存结果与命令输出。
    const observation = typeof observer?.observationAt === 'function' ? observer.observationAt(sessionId, eventSeq) : undefined;
    const observationValid = observation !== undefined && observation.sessionId === sessionId
      && observation.eventSeq === eventSeq && observation.eventVersion === eventVersion
      && (observation.eventType === 'tool/result' || observation.eventType === 'tool/ptc-dispatch');
    if (observationValid) {
      const matches = observationMatchesEvent({ sessionId, eventVersion, observation }, event);
      if (matches) {
        const contentText = eventContentText(event);
        const notice = parseSpillNotice(contentText);
        if (observation.spill !== undefined && notice !== undefined && notice.locator === observation.spill.locator) {
          if (spillStore !== undefined && spillRoot !== undefined) {
            const record = bindSpillCandidate(sessionId, eventSeq, eventVersion, observation, notice.locator, scope);
            items.push({ record });
          } else {
            items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'source-unavailable') });
          }
        } else if (notice !== undefined) {
          // 有另存提示但没有经核实的执行/存储关联：只保留预览，不签发 part。
          items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'association-unverified') });
        }
        const command = observation.command;
        if (command !== undefined) {
          if (command.kind === 'foreground') {
            for (const stream of ['stdout', 'stderr']) {
              const info = command[stream];
              if (info === undefined) continue;
              if (info.truncated !== true) continue;
              if (info.spillPath === undefined) {
                items.push({ gap: { ...previewGapFor(eventSeq, stream === 'stderr' ? 'command-stderr' : 'command-stdout', 'command', 'stream-truncated-no-copy'), stream } });
                continue;
              }
              const pathValue = absPath(info.spillPath, platform);
              const parent = pathValue === undefined ? undefined : absPath(module.dirname(pathValue), platform);
              if (pathValue === undefined || parent === undefined || !commandDirKnown(parent)) {
                items.push({ gap: { ...previewGapFor(eventSeq, stream === 'stderr' ? 'command-stderr' : 'command-stdout', 'command', 'command-path-unverified'), stream } });
                continue;
              }
              items.push({ record: bindCommandStream(sessionId, eventSeq, eventVersion, observation, stream, pathValue, scope, bound) });
            }
          } else if (command.kind === 'background' || command.kind === 'promoted') {
            const receiptJobId = jobIdFromText(command.kind, contentText);
            const verified = receiptJobId !== undefined && receiptJobId === command.jobId
              ? verifyJob(sessionId, command.jobId, observation, bound)
              : { ok: false, reason: 'job-registration-unverified' };
            if (verified.ok === true) {
              if (verified.spillPaths.length === 2) {
                const stdoutPath = absPath(verified.spillPaths[0], platform);
                const stderrPath = absPath(verified.spillPaths[1], platform);
                if (stdoutPath !== undefined && stderrPath !== undefined && stdoutPath !== stderrPath) {
                  for (const [stream, pathValue] of [['stdout', stdoutPath], ['stderr', stderrPath]]) {
                    items.push({ record: bindCommandStream(sessionId, eventSeq, eventVersion, observation, stream, pathValue, scope, bound) });
                  }
                } else {
                  items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'job', 'job-output-copy-unavailable') });
                }
              } else {
                items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'job', 'job-output-copy-unavailable') });
              }
            } else if (verified.reason === 'job-unsettled-at-cut') {
              items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'job', 'job-unsettled-at-cut') });
            } else {
              items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'job', 'job-registration-unverified') });
            }
          }
        } else if (notice !== undefined && observation.command === undefined && observation.spill === undefined) {
          // 观察已确认但没有另存证据：若事件文本自称另存，仍按预览处理。
          items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'association-unverified') });
        }
      } else {
        // 观察记录与事件对不上：只保留事件里的预览或提示，不认领任何原文。
        if (observation.spill !== undefined || observation.command !== undefined) {
          const notice = parseSpillNotice(eventContentText(event));
          if (notice !== undefined) items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'association-unverified') });
          if (observation.command?.kind === 'background' || observation.command?.kind === 'promoted') {
            items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'job', 'job-registration-unverified') });
          } else if (observation.command?.kind === 'foreground' && (observation.command.stdout?.truncated || observation.command.stderr?.truncated)) {
            items.push({ gap: previewGapFor(eventSeq, 'command-stdout', 'command', 'association-unverified') });
          }
        }
      }
    }
    if (observationValid && observation.spill === undefined && observation.command === undefined) {
      const notice = parseSpillNotice(eventContentText(event));
      if (notice !== undefined) items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'association-unverified') });
    }
    if (!observationValid) {
      // 没有真实观察时：事件文本里的提示只说明有预览，不能据此或按路径识别来源。
      if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
        const notice = parseSpillNotice(eventContentText(event));
        if (notice !== undefined) items.push({ gap: previewGapFor(eventSeq, 'saved-result', 'spill', 'association-unverified') });
      }
    }
    const seen = new Set();
    const uniqueItems = [];
    for (const item of items) {
      const key = item.gap !== undefined
        ? `gap:${item.gap.kind}:${item.gap.origin}:${(item.gap.omissions ?? []).join(',')}`
        : `part:${item.record.kind}:${item.record.part}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (item.record !== undefined && item.record.kind === 'attachment') {
        // 同一消息中相同块位置/引用只出现一次；不同块位置分别绑定、分别核实。
      }
      uniqueItems.push(item);
    }
    return uniqueItems;
  }

  function registerEvent(sessionId, event, options = {}) {
    const result = { descriptors: [], hints: [] };
    if (typeof sessionId !== 'string' || sessionId.length === 0 || event === null || typeof event !== 'object') return result;
    const eventSeq = event.seq;
    if (!Number.isSafeInteger(eventSeq) || eventSeq < 0) return result;
    const explicitBound = Number.isSafeInteger(options.bound) && options.bound >= -1 ? options.bound : undefined;
    const bound = cutFor(sessionId, explicitBound);
    if (explicitBound !== undefined && bound !== undefined && eventSeq > bound) return result;
    const eventVersion = eventVersionOf(event);
    const scope = typeof options.scope === 'string' && options.scope.length > 0 ? options.scope : 'current';
    const key = `${sessionId}\0${eventSeq}`;
    let entry = events.get(key);
    if (entry !== undefined && entry.eventVersion === eventVersion) {
      result.descriptors = entry.items.map((item) => descriptorOf(item, scope));
      result.hints = hintsFromDescriptors(result.descriptors);
      return result;
    }
    if (entry !== undefined) {
      for (const item of entry.items) if (item.record !== undefined) markChanged(item.record);
      events.delete(key);
    }
    const items = analyzeEvent(sessionId, event, eventSeq, eventVersion, bound, scope);
    entry = { eventVersion, items };
    events.set(key, entry);
    // 事件版本变化后，旧 part 仍保留在 parts 中以返回 PART_CHANGED；新事件签发新 part。
    result.descriptors = items.map((item) => descriptorOf(item, scope));
    result.hints = hintsFromDescriptors(result.descriptors);
    return result;
  }

  /**
   * 只描述事件已有材料（不额外签发）；历史工具按来源读取到某事件后调用。
   * @param {string} sessionId
   * @param {object} event - 原始事件（已由历史工具确认在审批上界内）
   * @param {{scope?: string, bound?: number}} [options]
   * @returns {object[]} 脱敏后的材料描述
   */
  function describeMaterials(sessionId, event, options = {}) {
    try {
      if (event === null || typeof event !== 'object' || !Number.isSafeInteger(event.seq)) return [];
      const explicitBound = Number.isSafeInteger(options.bound) && options.bound >= -1 ? options.bound : undefined;
      if (explicitBound !== undefined && event.seq > explicitBound) return [];
      return registerEvent(sessionId, event, { scope: options.scope, bound: explicitBound }).descriptors;
    } catch {
      return [];
    }
  }

  return {
    approvalId,
    restrictedEntries: restricted.entries,
    restrictedSources,
    restrictedGaps: restricted.gaps,
    restrictedConfigured: restrictedSources.configured,
    restrictedConfiguredKinds: restrictedSources.configuredKinds,
    boundObjects: Array.isArray(input.boundObjects) ? input.boundObjects : [],
    noteCut(sessionId, cutSeq) {
      if (typeof sessionId === 'string' && sessionId.length > 0 && Number.isSafeInteger(cutSeq) && cutSeq >= -1) cuts.set(sessionId, cutSeq);
    },
    registerEvent,
    describeMaterials,
    hintsForEvent(sessionId, event, options = {}) {
      return registerEvent(sessionId, event, options).hints;
    },
    parts,
    /** 历史工具的材料 part 查询入口；审批不匹配或未签发时按专用错误码失败。 */
    resolve(part) {
      if (typeof part !== 'string' || part.length === 0) {
        throw { partError: true, code: 'PART_NOT_FOUND', message: 'part 是本次审批内签发的短标识' };
      }
      const record = parts.get(part);
      if (record === undefined) {
        throw { partError: true, code: 'PART_NOT_FOUND', message: '该 part 不在本次审批的材料登记中' };
      }
      if (record.approvalId !== approvalId) {
        throw { partError: true, code: 'PART_MISMATCH', message: 'part 不属于本次审批' };
      }
      return record;
    },
    /** 模型/用户读取 part 的入口（与 history_page 的 part 路径共用同一校验）。 */
    async readPart(part, { event, sessionId, eventSeq, offset = 0, maxChars = 4000, signal: readSignal } = {}) {
      const record = this.resolve(part);
      if (record.sessionId !== sessionId || record.eventSeq !== eventSeq) {
        throw { partError: true, code: 'PART_MISMATCH', message: 'part 绑定的来源或原事件与本次读取不一致' };
      }
      if (record.current === false || record.state === 'changed' || record.state === 'expired') {
        throw { partError: true, code: record.state === 'expired' ? 'PART_EXPIRED' : 'PART_CHANGED', message: '该 part 指向的材料已改变或已过期' };
      }
      if (eventVersionOf(event) !== record.eventVersion) {
        throw { partError: true, code: 'PART_CHANGED', message: '原事件版本已变化；该 part 不再对应原事件' };
      }
      return record.read({ event, part: record, offset, maxChars, signal: readSignal });
    },
    /** 供状态说明使用。 */
    get restrictedGapCodes() { return [...restricted.gaps]; },
    get now() { return now(); },
    __test: { commandDirs, spillRoot, T, pathModule: module, withinRoot, canonicalJson },
  };
}

export default createMaterialCatalog;
