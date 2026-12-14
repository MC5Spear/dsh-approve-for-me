/**
 * 授权原文索引（ISS-655；design §3.4、§5.2）。
 *
 * 装配时随既有分类过程记下点名核对的材料：授权原文全文（单条与总量都有上限）、
 * 工具调用索引（命令语句、写类目标、目录切换实参）与每个来源已分类的连续序号区间。
 * 它不发给模型、不占材料预算，也不受材料块截取与预算裁剪影响；识别到权限变更的请求才有这份开销。
 *
 * @module dsh-approve-for-me/core/guard-evidence
 */

import { isHumanMessage, messageOf, selectedOptionsOf, textOf } from './sources.js';
import { inspectPermissionChange, permissionStatementTokens } from '../policy.js';

/** 单条授权原文的保留上限（字符）。 */
export const GUARD_AUTHORITY_MAX_CHARS = 16000;
/** 授权原文合计上限（字符；design 写 256 KiB 字符，按字符数计）。 */
export const GUARD_AUTHORITY_TOTAL_CHARS = 256 * 1024;
/** 本次索引中保留的工具调用条目上限。 */
export const GUARD_TOOL_CALL_MAX = 20000;
/** 裁剪登记的路径样 token 上限。 */
export const GUARD_CLIPPED_PATHS_MAX = 32;

/** 肯定答复词表。卡片与界面上的「允许一次」「仅本次允许」都是可作答的肯定答复（需求 §6.3.5）。 */
export const AFFIRMATIVE_REPLIES = Object.freeze([
  '是', '可以', '对', '好', '好的', '行', '没错', '确定', '确认', '同意', '允许', '继续', '执行', '照做',
  '允许一次', '仅本次允许', '本次允许',
  'yes', 'ok', 'okay', 'sure', 'go ahead', 'proceed', 'approve', 'approved', 'allow', 'allow once', 'confirmed', 'confirm', 'do it', 'go on',
]);

/** 只读工具闭集。 */
export const READ_ONLY_TOOLS = Object.freeze([
  'read', 'read_image', 'glob', 'grep', 'read_file', 'list_dir', 'search_files', 'find_files', 'history_search', 'history_page',
]);

/** 写类工具的目标路径参数（按宿主工具的参数表登记）。 */
export const WRITE_TARGET_KEYS = Object.freeze(['file_path', 'path', 'target', 'targets', 'paths', 'file']);

/** 命令类工具的实参键。 */
const COMMAND_KEYS = Object.freeze(['command', 'cmd']);

/** 去掉首尾空白与标点（应答肯定判定用）。 */
const EDGE_PUNCTUATION = /^[\s，。、；：！？,.!?;:'"“”‘’（）()\[\]{}<>《》…—~`]+|[\s，。、；：！？,.!?;:'"“”‘’（）()\[\]{}<>《》…—~`]+$/gu;

/** 一句话否定答复词表（去掉首尾空白与标点后整句比较）。 */
export const NEGATIVE_REPLIES = Object.freeze([
  '否', '不可以', '不需要', '不行', '不同意', '不允许', '不确定', '拒绝', '不能', '不可', '不要', '不用', '无需', '无须', '不必',
  'no', 'nope', 'cannot', "can't", "don't", 'do not', 'not allowed', 'not necessary', 'not sure', 'reject', 'refuse',
]);

/** 自由文本答复里的限缩词：只作用于此前的点名行，答复自身的点名不受其影响。 */
export const LIMITING_WORDS = Object.freeze(['只', '仅', '先', '至少', '但', '不能', '不要', 'only', 'just', 'first', 'at least', 'but']);

/** 一次性许可的答复：只覆盖它答复的那次申请，不能把后续同类权限变更长期放行（设计 §5.2、§13.3）。 */
export const ONE_TIME_REPLIES = Object.freeze([
  '允许一次', '仅本次允许', '本次允许',
  'allow once', 'just this once', 'only this time', 'this time only',
]);

/** 一次性许可的说法，可以出现在句中任意位置：「仅本次」「只限本次」「Allow once: …」（设计 §5.2）。 */
const ONE_TIME_PHRASE_RE = /(?:[只仅]?(?:限|允许|同意|批准)?(?:执行|运行|操作|修改|变更)(?:这)?[一1]次|[只仅](?:限|允许|同意|批准)?(?:这|此)?[一1]次|(?:同意|批准|允许)[一1]次|[只仅]限?本次|本次允许|就这一次|\b(?:(?:allow|run|execute|approve|just) once|just this once|only this time|this time only|once only)\b)/iu;

/** 文本里有没有一次性许可的说法。 */
export function hasOneTimePhrase(text) {
  return typeof text === 'string' && text.length > 0 && ONE_TIME_PHRASE_RE.test(text);
}

/** 路径紧接限次谓语时只在完整分句末尾分开，不能把中文目录名一律截成英文前缀。 */
export function oneTimeSuffix(text) {
  const match = ONE_TIME_PHRASE_RE.exec(text);
  if (!match || !/^(?:允许|执行|操作|修改|变更)?(?:了|吧)?$/u.test(text.slice(match.index + match[0].length))) return undefined;
  return match.index;
}

/** 只比较同一道题的完整答复。题目换行不改变指代，其他题的肯定不能替本题作答。 */
function retryAnswer(question, reply, kind) {
  if (kind === 'free' && explicitRetry(reply)) return 'granted';
  const compact = question.replace(/\s+/gu, '');
  if (/^(?:是否|可以)?(?:允许|同意|批准)?(?:将|对)?(?:这个|该|原|刚才的|之前的)命令(?:升权|提权)(?:后)?重试(?:一下|一次)?(?:吗)?[？?]?$/u.test(compact)) {
    return kind === 'affirmative' ? 'granted' : 'restricted';
  }
  return undefined;
}

export function explicitRetry(text) {
  return /^(?:(?:可以|同意|允许|批准|请)(?:对|把)?(?:(?:这个|该|原|刚才的|之前的)?命令(?:升权|提权)(?:后)?重试(?:一下|一次)?|(?:升权|提权)(?:后)?重试(?:一下|一次)?(?:这个命令|该命令|原命令|刚才的命令))|(?:please |you may |you can )?retry (?:this|the same|the original) command with (?:elevated permissions|escalation))[。.!！]?$/iu.test(text.trim());
}

/** 一条答复是不是“只这一次”：整句一次性答复，或句中带一次性说法（不要求位于句尾）。 */
export function oneTimeReplyOf(answer) {
  const parts = [];
  if (Array.isArray(answer?.selected)) parts.push(...answer.selected.map((label) => String(label)));
  if (typeof answer?.custom === 'string' && answer.custom.trim().length > 0) parts.push(answer.custom);
  const text = normalizeReplyText(parts.join(' '));
  return ONE_TIME_REPLIES.includes(text) || hasOneTimePhrase(text);
}

/** 一条答复属于哪一类：肯定、纯否定或其他自由文本。 */
export function replyClassOf(answer) {
  const parts = [];
  if (Array.isArray(answer?.selected)) parts.push(...answer.selected.map((label) => String(label)));
  if (typeof answer?.custom === 'string' && answer.custom.trim().length > 0) parts.push(answer.custom);
  const text = normalizeReplyText(parts.join(' ').replace(/\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*$/iu, ''));
  if (text.length === 0 || answer?.selected?.length > 1) return 'free';
  // 只接受完整肯定句，保留括注内容。对象、条件、例外或局部同意不能继承整个方案。
  const zh = text.replace(/[\s，,。()（）]/gu, '');
  if (AFFIRMATIVE_REPLIES.includes(text) || ONE_TIME_REPLIES.includes(text)
    || /^(?:同意|批准|允许|确认|可以)(?:(?:按|按照|依照)?(?:上述|以上|该|此|本次|这次|这个|这项|前述)?(?:方案|计划|变更|修改|操作|命令|权限变更))?(?:执行|运行|操作|修改|变更)?(?:只这一次|就这一次|仅此一次|仅本次|只限本次|一次)?$/u.test(zh)
    || /^(?:yes|approve|allow|approved)(?: (?:this|the above) (?:change|command))?(?:,? (?:just this once|once|this time only))?$/u.test(text)) return 'affirmative';
  if (NEGATIVE_REPLIES.includes(text)) return 'negative';
  return 'free';
}

/** 是否只含限缩词（自由文本答复自身的点名不受其影响）。 */
export function hasLimitingClue(text) {
  const folded = String(text).toLowerCase();
  return LIMITING_WORDS.some((word) => new RegExp(`(?:^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^a-z]|$)`, 'u').test(folded));
}
/** 一种写法去掉首尾空白与标点、折叠内部空白、英文转小写后的比较值。 */
export function normalizeReplyText(text) {
  return String(text ?? '').replace(EDGE_PUNCTUATION, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

/** 一条答复（选中项文字与自由文本）是否肯定答复。 */
export function isAffirmativeReply(answer) {
  return replyClassOf(answer) === 'affirmative';
}

/** 答复自身文字（选中的选项文字与自由文本）。 */
export function replyTextOf(answer) {
  const parts = [];
  if (Array.isArray(answer?.selected)) parts.push(...answer.selected.map((label) => String(label)));
  if (typeof answer?.custom === 'string' && answer.custom.trim().length > 0) parts.push(answer.custom);
  return parts.join(' ').trim();
}

/** 问题、所选说明和自填文字均按完整分句辨认动作。只问日志时，命令只是日志的来源；
 *  同时问执行和日志则有两项选择，不能把仅同意其中一项当作全部同意。 */
function workClauses(text) {
  return text.replace(/\s+/gu, ' ').trim().split(/(?:[，,；;。！？?!]|并且|并(?!非)|同时|以及|然后|再(?=保留|保存|更新|查看))+/u)
    .map((part) => part.trim()).filter(Boolean);
}

function otherWork(clause) {
  const body = clause.replace(/^(?:是否|要不要|能否|可以|请|需要|应该|只|仅|允许|同意|不要|不用|别|不必|拒绝|\s)+/u, '');
  return /^(?:保留|保存|查看|读取|检查|整理|更新|分析|说明|记录|导出|清理).*(?:日志|结果|进度|报告|记录|错误|输出)(?:吗|呢)?$/u.test(body)
    || /^(?:执行|运行|跑)?(?:单元|集成|回归|自动化)?测试(?:吗|呢)?$/u.test(body);
}

/** 单独识别次数，不能把“只允许执行一次”连同它所修饰的动作一起删除。
 *  限制的是整题执行次数时可继承原题；具体指定其他操作或权限时按部分同意处理。 */
function restrictsQuestion(description, includesOtherWork) {
  for (const part of description.split(/[，,；;。]/u)) {
    if (!part.trim()) continue;
    const action = part.replace(/[一1]次|\bonce\b/giu, '').replace(/\s+/gu, '');
    if (/^(?:按(?:照)?(?:上述|该|原|本)(?:方案|命令|计划)(?:执行|运行)?)?(?:仅|只)(?:限|同意|批准|允许|授权)?(?:执行|运行|操作|修改|变更)?(?:这|此|本次)?(?:允许)?$/u.test(action.replace(/[()（）]/gu, ''))
      || /^(?:just this once|only this time|this time only|once only|only once|just once)$/iu.test(normalizeReplyText(part))) continue;
    if (/(?:如果|除非|仅当|改为|改成|\b(?:if|unless|except|instead|read.only)\b)/iu.test(part)) return true;
    if (!hasLimitingClue(part)) continue;
    const subject = action.replace(/^[仅只](?:限|同意|批准|允许|授权)?/u, '');
    if (otherWork(subject)) {
      if (includesOtherWork) return true;
      continue;
    }
    if (questionObjectTokensOf(part).length || /授予|赋予|给|改|读|查|看|浏览|访问|写|执行|运行|删除|调整|设置|权限|控制|检查|\b(?:read|grant|allow|view|check|write|run|execute)\b/iu.test(part)) return true;
  }
  return false;
}

/** 把答复按每道题合成行（设计 §5.2 的询问答复三类）。返回行、类别与问题原文。 */
export function questionReplyLines(questionAnswer) {
  const questions = Array.isArray(questionAnswer?.questions) ? questionAnswer.questions : [];
  const answers = Array.isArray(questionAnswer?.answers) ? questionAnswer.answers : [];
  const byId = new Map();
  for (const question of questions) if (typeof question?.id === 'string') byId.set(question.id, question);
  const lines = [];
  const kinds = [];
  const oneTime = [];
  const retryAnswers = [];
  for (const answer of answers) {
    const question = byId.get(answer?.id);
    if (question === undefined || questions.filter((item) => item?.id === answer.id).length !== 1 || answers.filter((item) => item?.id === answer.id).length !== 1) continue;
    const selected = selectedOptionsOf(question, answer);
    const answerText = replyTextOf(answer);
    if (!answerText || !selected || (answer.selected?.length > 1 && !question.multiSelect)) continue;
    const description = selected.map((item) => typeof item.description === 'string' ? item.description.trim() : '').filter(Boolean).join('；');
    const reply = description ? `${answerText}，${description}` : answerText;
    // 换行是排版，不是另一道题。先分清原题包含的动作，再判断所选说明是否只接受其中一项。
    const questionText = typeof question?.question === 'string' ? question.question.replace(/\s*\r?\n\s*/gu, ' ') : '';
    const clauses = workClauses(questionText);
    const includesOtherWork = clauses.some(otherWork);
    let kind = replyClassOf(answer);
    if (kind === 'affirmative' && restrictsQuestion(description, includesOtherWork)) kind = 'free';
    if (kind !== 'free' && includesOtherWork && clauses.every(otherWork)) {
      // 只问辅助工作时，不让孤立的“拒绝”成为权限撤销；说明另外叫停权限时仍保留其原文。
      const extra = workClauses(description).filter((part) => !otherWork(part) && hasUndoClue(part));
      if (!extra.length) continue;
      lines.push(extra.join('，'));
      kinds.push('negative');
      oneTime.push(false);
      continue;
    }
    const retry = retryAnswer(questionText, reply, kind);
    if (retry) retryAnswers.push(retry);
    // 次数属于本题承诺。即使答复只同意其中一个对象、合成行不保留题干，也不能扩大次数。
    const isOneTime = hasOneTimePhrase(questionText) || oneTimeReplyOf(answer) || hasOneTimePhrase(description)
      || (kind === 'affirmative' && /一次|\bonce\b/iu.test(reply));
    if (kind === 'affirmative') {
      // 肯定答复：原问题提供对象、设置与范围。
      lines.push(`${questionText} ${reply}`.trim());
    } else if (kind === 'negative') {
      // 纯否定：不合成原问题，保留问题里的路径作为撤销线索的关联对象。
      lines.push(`${questionObjectTokensOf(questionText).join(' ')} ${answerText}`.trim());
    } else {
      // 自填文字指定对象时不再拼入题中其他对象；未指明时只借用唯一对象。
      const objects = questionObjectTokensOf(questionText);
      const named = questionObjectTokensOf(reply);
      lines.push(named.length === 0 && objects.length === 1 ? `${objects[0]} ${reply}` : reply);
    }
    // 问题和自填文字可以换行；每一行都属于同一次答复。
    for (const _ of lines.at(-1).split('\n')) {
      kinds.push(kind);
      oneTime.push(isOneTime);
    }
  }
  const retryGranted = retryAnswers.includes('granted') && !retryAnswers.includes('restricted');
  return { lines, kinds, oneTime, retryGranted, affirmative: lines.length > 0 && lines.length === questions.length && lines.length === answers.length && kinds.every((kind) => kind === 'affirmative'), questions };
}

/** 原文里的路径样 token（裁剪登记用）。 */
export function pathTokensOf(text) {
  const tokens = [];
  const pattern = /"((?:[A-Za-z]:[\\/]|\\\\|\/)[^"]*)"|'((?:[A-Za-z]:[\\/]|\\\\|\/)[^']*)'|(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'`()\[\]<>|,;，。；：、！？]*/gu;
  let match;
  while ((match = pattern.exec(String(text))) !== null) {
    let raw = match[1] ?? match[2] ?? match[0];
    while (raw.length > 1 && '.,;:!?'.includes(raw[raw.length - 1])) raw = raw.slice(0, -1);
    if (raw.length > 0 && !tokens.includes(raw)) tokens.push(raw);
  }
  return tokens;
}

/** 相对写法样 token：含分隔符或带扩展名，或在授予/操作词之后单独出现的对象写法（设计 §5.2）。 */
function relativePathTokensOf(text) {
  const tokens = [];
  const source = String(text);
  const pattern = /[^\s"'`()\[\]<>|,;，。；：、！？]+/gu;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    let raw = match[0];
    // `..\proj\PLAN.md`、`./PLAN.md` 开头的点属于路径，不是句读（设计 §5.2）。
    if (!/^\.{1,2}[\\/]/u.test(raw)) raw = raw.replace(/^[.,;:!?]+/u, '');
    raw = raw.replace(/[.,;:!?]+$/u, '');
    if (raw.length < 2 || /^[A-Za-z]:[\\/]/u.test(raw) || /^[\\/]{1,2}/u.test(raw)) continue;
    const looksLikePath = /[\\/]/u.test(raw) || /\.[A-Za-z0-9]{1,8}$/u.test(raw);
    const before = source.slice(Math.max(0, match.index - 6), match.index);
    const afterObjectWord = /(?:给|对|把|将|在|处理|修改|设置|授予|赋予|开通|检查|修复|改成|设为)\s*$/u.test(before);
    if (!looksLikePath && !afterObjectWord) continue;
    if (!tokens.includes(raw)) tokens.push(raw);
  }
  return tokens;
}

/** 绝对路径写法（盘符、UNC、POSIX 根）。 */
function isAbsolutePathToken(token) {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(String(token ?? '').trim());
}

/** 权限程序的选项/子命令，不是询问里的对象路径（`/grant`、`/inheritance:e`、`-R`）。 */
const QUESTION_OPTION_RE = /^(?:\/(?:grant|deny|remove|reset|restore|substitute|inheritance|inheritancelevel|setowner|findsid|verify|save|setintegritylevel|aclinherit|T|C|Q|L|M|S|G|P|E|F|R|A|D)(?::[A-Za-z]+)?|-[A-Za-z]+)$/iu;

/** 询问答复合成行里原问题提供的对象写法：绝对路径照旧，相对写法也要保留（设计 §5.2）。 */
function questionObjectTokensOf(questionText) {
  const tokens = [];
  for (const token of pathTokensOf(questionText)) {
    // `/grant` 一类子命令不是对象；POSIX 绝对路径（`/srv/data`）照旧保留。
    if (QUESTION_OPTION_RE.test(token)) continue;
    if (!tokens.includes(token)) tokens.push(token);
  }
  const outsideQuotes = String(questionText).replace(/"(?:[A-Za-z]:[\\/]|\\\\|\/)[^"]*"|'(?:[A-Za-z]:[\\/]|\\\\|\/)[^']*'/gu, ' ');
  for (const token of relativePathTokensOf(outsideQuotes)) if (!tokens.includes(token)) tokens.push(token);
  // 程序名后的第一个写法就是对象：`执行 icacls build /grant ...` 里的 build 没有扩展名，
  // 也不是「给/对」之后的对象词，单靠上面的规则认不出（设计 §5.2）。
  const programPattern = /\b(?:icacls|cacls|chmod|chown|chgrp|setfacl|getfacl|takeown)(?:\.exe)?\s+(?![-/])([^\s"'`()[\]<>|,;，。；：、！？]+)/giu;
  let match;
  while ((match = programPattern.exec(String(questionText))) !== null) {
    const raw = match[1].replace(/^[.,;:!?]+|[.,;:!?]+$/gu, '');
    if (raw.length > 0 && !tokens.includes(raw)) tokens.push(raw);
  }
  return tokens.map((token) => /\s/u.test(token) ? `"${token}"` : token);
}

/** 值或 token 是否提到点名文件（整 token/整个值比较；相对写法按可能指向处理）。 */
function mentionMatchesNamedPath(token, target) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const normalize = (value) => String(value).trim().replace(/^["'`]|["'`]$/gu, '').replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
  const value = normalize(token);
  const path = normalize(target);
  if (value.length === 0) return false;
  if (isAbsolutePathToken(token)) return value === path;
  if (value === path) return true;
  const basename = path.slice(path.lastIndexOf('/') + 1);
  return value === basename || path.endsWith(`/${value}`);
}

/** 相对写法可能指向点名路径但没有执行目录可解析（设计 §3.4、§5.2）。 */
function relativeMayMentionNamedPath(token, target) {
  if (typeof token !== 'string' || token.length === 0 || isAbsolutePathToken(token)) return false;
  const normalize = (value) => String(value).trim().replace(/^["'`]|["'`]$/gu, '').replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
  const value = normalize(token);
  const path = normalize(target);
  if (value.length === 0) return false;
  const basename = path.slice(path.lastIndexOf('/') + 1);
  // 先消去 `.` 与内部 `x/..` 段，前导 `..` 没有执行目录可消，直接剥掉，只留下能判断的尾部。
  const parts = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const tail = parts.join('/');
  if (tail.length === 0) return false;
  // 单段只按文件名比；多段按点名的完整尾部比，`docs\PLAN.md` 对 `D:\Q\proj\docs\PLAN.md`
  // 为 true，`src\PLAN.md` 对 `D:\Q\proj\PLAN.md` 为 false（设计 §3.4、§5.2）。
  if (!tail.includes('/')) return tail === basename;
  return path.endsWith(`/${tail}`);
}

/** 非命令类工具实参里的路径样写法（其余工具提到就算，写入类工具只看目标参数）。 */
function argumentPathTokensOf(value) {
  const tokens = [];
  const visit = (item, depth) => {
    if (tokens.length >= 200 || depth > 4) return;
    if (typeof item === 'string') {
      for (const token of [...pathTokensOf(item), ...relativePathTokensOf(item)]) {
        if (token.length <= 512 && !tokens.includes(token)) tokens.push(token);
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const element of item) visit(element, depth + 1);
      return;
    }
    if (item !== null && typeof item === 'object') {
      for (const element of Object.values(item)) visit(element, depth + 1);
    }
  };
  visit(value, 0);
  return tokens;
}

/** 中文撤销线索（守卫模块共用同一份词表）。 */
export const UNDO_WORDS = Object.freeze(['别给', '不给', '不会给', '不打算给', '不准备给', '不批准给', '不肯给', '不愿意给', '不想给', '没给', '没有给', '不是给', '并非给', '别再', '不要', '不许', '不准', '别动', '不用', '不必', '停止', '取消', '撤销', '撤回', '收回', '作废', '先别', '暂不', '暂缓', '禁止', '放一放', '搁置', '暂停', '先不', '等等', '我自己来', '别碰', '否', '不可以', '不需要', '不行', '不同意', '不允许', '不确定', '不能', '不可', '不得', '严禁', '切勿', '莫', '不再', '不予', '无需', '无须', '拒绝']);
/** 英文撤销线索（与中文同一份词表口径；弯撇号先换成直的再匹配）。 */
export const UNDO_WORDS_EN = Object.freeze(['stop', "don't", 'do not', 'never', 'no longer', 'not anymore', 'cancel', 'revoke', 'withdraw', 'hold off', 'hold on', 'cease', 'pause', 'wait', 'leave it', 'forget it', 'no', 'nope', 'not', 'not sure', 'no thanks', 'avoid', 'refrain from', 'must not', 'cannot', 'reject', 'refuse']);

/** 原文是否含撤销线索（裁剪登记用）。 */
export function hasUndoClue(text) {
  const folded = String(text).replace(/[‘’‚‛]/gu, "'");
  // 执行环境或过程的拒绝不是用户撤销；真撤销里的「拒绝」仍保留。
  const withoutNouns = folded
    .replace(/(?:沙箱|宿主|系统|平台|执行环境)(?:的)?拒绝(?!\s*(?:授予|给|赋予|加上|加|改|修改|设置|设成|设为|允许|开通|开放|打开|授权|访问|执行|运行|删除|移除|替换|启用|禁用|变更|对|任何|权限|该|这次|本次|此|takeown|icacls|cacls|chmod|chown|chgrp|setfacl|Set-Acl))(?!\s*[^，。；,;\n]{0,60}?的(?:权限|授权|访问|变更|修改|设置))|(?:请求|申请|命令|调用|操作)被(?:沙箱|宿主|系统|平台|审批)?拒绝/gu, ' ')
    .replace(/拒绝访问|拒绝项/gu, '');
  for (const word of UNDO_WORDS) if (word !== '拒绝' && withoutNouns.includes(word)) return true;
  if (withoutNouns.includes('拒绝')) return true;
  const lowered = withoutNouns.toLowerCase();
  for (const word of UNDO_WORDS_EN) {
    if (word === 'no' || word === 'not') {
      if (new RegExp(`(?:^|[^a-z])${word}(?:[^a-z]|$)`, 'u').test(lowered)) return true;
      continue;
    }
    if (new RegExp(`(?:^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^a-z]|$)`, 'u').test(lowered)) return true;
  }
  return false;
}

/** 新建一个装配期索引桶。 */
export function createGuardIndex() {
  return {
    authority: [],
    // 本次读取已取得的原文引用，不能随索引进入跨请求缓存。
    originals: new Map(),
    instructions: [],
    tools: [],
    toolKeys: new Set(),
    sortedTools: false,
    droppedThrough: new Map(),
    sources: new Map(),
    totalChars: 0,
    clipped: false,
    toolsClipped: false,
    notes: [],
  };
}

/** 来源区间记账：同一来源的序号连续就延长区间，不连续另起一段。 */
function noteSourceSeq(index, sessionId, role, seq) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  if (!Number.isSafeInteger(seq) || seq < 0) return;
  const key = `${sessionId}\u0000${role}`;
  let entry = index.sources.get(key);
  if (entry === undefined) {
    entry = { sessionId, role, ranges: [[seq, seq]], events: 0, contiguous: true };
    index.sources.set(key, entry);
  }
  entry.events += 1;
  const ranges = entry.ranges;
  // 乱序到达（续扫、锚点扫描交错）时按序号插入并合并相邻区间；不能因为比最后一段小而丢弃。
  const indexAt = ranges.findIndex(([start, end]) => seq >= start && seq <= end);
  if (indexAt !== -1) return;
  let insertAt = ranges.findIndex(([start]) => seq < start);
  if (insertAt === -1) insertAt = ranges.length;
  ranges.splice(insertAt, 0, [seq, seq]);
  for (let i = ranges.length - 1; i > 0; i -= 1) {
    if (ranges[i][0] <= ranges[i - 1][1] + 1) {
      ranges[i - 1][1] = Math.max(ranges[i - 1][1], ranges[i][1]);
      ranges.splice(i, 1);
    }
  }
  entry.contiguous = ranges.length <= 1;
}

/** 解析工具调用实参。 */
function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object') return { value: raw };
  if (typeof raw !== 'string') return { value: undefined };
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? { value: parsed } : { value: undefined };
  } catch {
    return { value: undefined, unparsed: true };
  }
}

/** 从实参里取命令语句文本（命令键的字符串值）。 */
function commandStatementsOf(argumentsValue) {
  const statements = [];
  for (const key of COMMAND_KEYS) {
    const value = argumentsValue?.[key];
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    for (const statement of permissionStatementTokens(value)) if (!statements.includes(statement.text)) statements.push(statement.text);
  }
  return statements;
}

/** 从实参里取写类目标路径（登记过的目标参数）。 */
function targetsOf(argumentsValue) {
  const targets = [];
  for (const key of WRITE_TARGET_KEYS) {
    const value = argumentsValue?.[key];
    if (typeof value === 'string' && value.trim().length > 0 && !targets.includes(value.trim())) targets.push(value.trim());
    if (Array.isArray(value)) for (const item of value) if (typeof item === 'string' && item.trim().length > 0 && !targets.includes(item.trim())) targets.push(item.trim());
  }
  return targets;
}

/** 晚到询问答复：正文是 `{kind, callId, questions, answers}` 的 JSON。 */
function lateReplyOf(event) {
  const content = textOf(messageOf(event)?.content).trim();
  if (content.length === 0) return undefined;
  try {
    const parsed = JSON.parse(content);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    if (parsed.kind !== 'answer_to_pending_question') return undefined;
    return { questions: Array.isArray(parsed.questions) ? parsed.questions : undefined, answers: Array.isArray(parsed.answers) ? parsed.answers : [] };
  } catch {
    return undefined;
  }
}

/** 把一条已分类事件记进索引。 */
export function noteGuardEvent(index, event, { sessionId, role }) {
  if (index === null || typeof index !== 'object') return;
  const seq = event?.seq;
  const kind = event?.sourceKind;
  if (event?.category === 'user-authority') {
    // 来源覆盖按「读过」登记：即使正文为空、不是人类消息或没有可合成答复，也不要在来源区间留缺口。
    noteSourceSeq(index, sessionId, role, seq);
    if (kind === 'developer') return;
    // 询问答复：按每道题合成行；非肯定答复只取答复自身。晚到答复的载荷在正文 JSON 里。
    const late = kind === 'user-question-reply' || kind === 'ask-user-question' || kind === 'ask-user-question-projection' ? lateReplyOf(event) : undefined;
    const answer = event.questionAnswer ?? (late === undefined ? undefined : { questions: event.questionContext?.questions ?? late.questions, answers: late.answers });
    if (answer !== undefined) {
      const merged = questionReplyLines(answer);
      if (merged.lines.length === 0) return;
      const text = merged.lines.join('\n');
      noteAuthority(index, {
        seq,
        sessionId,
        role,
        kind: 'question-reply',
        text,
        affirmative: merged.affirmative,
        replyKinds: merged.kinds,
        replyOneTime: merged.oneTime,
        retryGranted: merged.retryGranted,
        clipped: false,
      });
      return;
    }
    if (kind === 'agent-instructions') {
      const message = messageOf(event);
      const text = textOf(message?.content);
      if (text.trim().length === 0) return;
      const files = Array.isArray(message?.source?.changes) ? message.source.changes.map((change) => String(change?.path ?? '')).filter((path) => path.length > 0) : [];
      const clipped = text.length > GUARD_AUTHORITY_MAX_CHARS;
      index.instructions.push({ seq, sessionId, role, text: clipped ? text.slice(0, GUARD_AUTHORITY_MAX_CHARS) : text, length: text.length, clipped, files });
      if (clipped) {
        index.originals.set(`${sessionId}\0${seq}`, text);
        index.clipped = true;
      }
      return;
    }
    if (event.type !== 'user/message') return;
    // 只有登记为人类来源且带 rpcId 的消息能建立授权；developer、agent-message 与无法辨认来源都不算（设计 §3.2、§5.2）。
    if (!isHumanMessage(event)) return;
    const text = textOf(messageOf(event)?.content);
    if (text.trim().length === 0) return;
    noteAuthority(index, { seq, sessionId, role, kind: 'user', text, clipped: false });
    return;
  }
  if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch-start') {
    noteSourceSeq(index, sessionId, role, seq);
    const tool = typeof event?.data?.name === 'string' ? event.data.name : '';
    if (READ_ONLY_TOOLS.includes(tool)) return;
    const parsed = parseArguments(event?.data?.arguments);
    if (parsed.unparsed === true) {
      index.notes.push(`arguments-unparsed:${tool}`);
      (index.unparsedCalls ??= []).push({ sessionId, role, seq, tool });
      return;
    }
    const commands = commandStatementsOf(parsed.value);
    const targets = targetsOf(parsed.value);
    const cd = typeof parsed.value?.cd === 'string' && parsed.value.cd.trim().length > 0 ? parsed.value.cd.trim() : undefined;
    // 工具类按调用本身判断，不依赖固定工具名清单（设计 §5.2）：命令类带 command/cmd 语句；
    // 写类带登记过的目标参数；其余工具的所有实参都按「可能写入」登记路径样写法。
    const toolKind = commands.length > 0 ? 'command' : (targets.length > 0 ? 'write' : 'other');
    const pathTokens = toolKind === 'other' ? argumentPathTokensOf(parsed.value) : [];
    // 程序类调用（run_code）的权限变更不在命令语句里：装配时记下变更形态，核对一次性许可时
    // 用它判断「另一次同类权限变更」，不保存程序正文（设计 §5.2）。
    let changeForms;
    let changes;
    if (commands.length === 0) {
      try {
        const inspection = inspectPermissionChange({ arguments: parsed.value }, { includeCode: true });
        if (inspection.checked === true && inspection.changes.length > 0) {
          changes = inspection.changes.map(({ objects, objectIndeterminate }) => ({ objects, objectIndeterminate }));
          changeForms = [...new Set(inspection.changes.map((change) => change.form).filter((form) => typeof form === 'string' && form.length > 0))];
        }
      } catch {
        (index.unparsedCalls ??= []).push({ sessionId, role, seq, tool });
      }
    }
    if (commands.length === 0 && targets.length === 0 && cd === undefined && pathTokens.length === 0 && changeForms === undefined) return;
    const toolKey = `${sessionId}\0${seq}\0${tool}`;
    if (index.toolKeys.has(toolKey)) return;
    index.toolKeys.add(toolKey);
    // 本次调用自己的 tool/call 也会出现在证据里（宿主先写 tool/call、再写 approval/asked），
    // 记下调用 id，核对时排除它，不能把「正在申请的那次调用」当成许可已用过（设计 §5.2）。
    const callId = typeof event?.data?.callId === 'string' && event.data.callId.length > 0 ? event.data.callId : undefined;
    const subCallId = typeof event?.data?.subCallId === 'string' && event.data.subCallId.length > 0 ? event.data.subCallId : undefined;
    const entry = {
      seq, sessionId, role, tool, kind: toolKind, commands, targets, pathTokens, cd,
      ...(typeof parsed.value?.command === 'string' ? { command: parsed.value.command, workdir: parsed.value.workdir } : {}),
      ...(callId === undefined ? {} : { callId }),
      ...(subCallId === undefined ? {} : { subCallId }),
      ...(changeForms === undefined ? {} : { changeForms, changes }),
    };
    // 首次超量后保留有序明细。倒序读取的旧批次不再为每条记录重新排序整份索引。
    if (index.sortedTools && index.tools.length === GUARD_TOOL_CALL_MAX) {
      if (seq <= index.tools[0].seq) noteDroppedTool(index, entry);
      else {
        noteDroppedTool(index, index.tools.shift());
        let lo = 0;
        let hi = index.tools.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (index.tools[mid].seq <= seq) lo = mid + 1;
          else hi = mid;
        }
        index.tools.splice(lo, 0, entry);
      }
    } else {
      index.tools.push(entry);
      if (index.tools.length > GUARD_TOOL_CALL_MAX) trimToolCalls(index);
    }
    return;
  }
  // 工具结果与其余事件：只记来源区间，供完整性判断。
  if (typeof seq === 'number') noteSourceSeq(index, sessionId, role, seq);
}

/** 先读到的窗口可能比后续页新。按序号保留近期调用，分会话记录已丢弃的最晚位置。 */
function trimToolCalls(index) {
  index.toolsClipped = true;
  index.tools.sort((a, b) => a.seq - b.seq);
  index.sortedTools = true;
  for (const call of index.tools.splice(0, index.tools.length - GUARD_TOOL_CALL_MAX)) noteDroppedTool(index, call);
}

function noteDroppedTool(index, call) {
  index.droppedThrough.set(call.sessionId, Math.max(index.droppedThrough.get(call.sessionId) ?? -1, call.seq));
  index.toolKeys.delete(`${call.sessionId}\0${call.seq}\0${call.tool}`);
}

/** 把一条授权原文压成总量超限时的摘要条目（保留路径 token 与撤销线索）。 */
function toDroppedAuthorityEntry(entry, fullText) {
  const sourceText = fullText ?? entry.text ?? '';
  const paths = pathTokensOf(sourceText);
  return {
    seq: entry.seq,
    sessionId: entry.sessionId,
    role: entry.role,
    kind: entry.kind,
    affirmative: entry.affirmative,
    length: Number(entry.length ?? sourceText.length),
    text: '',
    dropped: true,
    paths: paths.length > GUARD_CLIPPED_PATHS_MAX ? [] : paths,
    pathsUnknown: paths.length > GUARD_CLIPPED_PATHS_MAX,
    undo: entry.undo === true || hasUndoClue(sourceText),
    ...(Array.isArray(entry.replyKinds) ? { replyKinds: entry.replyKinds } : {}),
    ...(Array.isArray(entry.replyOneTime) ? { replyOneTime: entry.replyOneTime } : {}),
    ...(entry.retryGranted ? { retryGranted: true } : {}),
  };
}

/** 授权原文入桶：单条与总量上限，超限时登记路径 token 与撤销线索。 */
function noteAuthority(index, entry) {
  // 锚点扫描与续扫可能重叠读到同一事件；同一来源、序号与正文只入桶一次。
  if (index.authority.some((existing) => existing?.seq === entry.seq
    && existing?.sessionId === entry.sessionId
    && existing?.role === entry.role
    && existing?.text === entry.text)) return;
  const fullText = entry.text;
  const length = fullText.length;
  if (length > GUARD_AUTHORITY_MAX_CHARS || index.totalChars + length > GUARD_AUTHORITY_TOTAL_CHARS) {
    index.originals.set(`${entry.sessionId}\0${entry.seq}`, fullText);
  }
  if (length > GUARD_AUTHORITY_MAX_CHARS) {
    entry.text = fullText.slice(0, GUARD_AUTHORITY_MAX_CHARS);
    entry.length = length;
    entry.clipped = true;
    index.clipped = true;
  }
  if (index.totalChars + entry.text.length > GUARD_AUTHORITY_TOTAL_CHARS) {
    // 总量超限：按未截取的完整原文计算路径 token 与撤销线索，不丢尾部撤销。
    index.authority.push(toDroppedAuthorityEntry(entry, fullText));
    index.clipped = true;
    return;
  }
  index.totalChars += entry.text.length;
  index.authority.push(entry);
}

/** 合并缓存里的旧索引与本次索引（复用与增量）；合并后仍执行 256 KiB 总量上限与工具调用上限。 */
export function mergeGuardIndex(previous, incoming) {
  if (previous === null || typeof previous !== 'object') return incoming;
  const clonedSources = new Map();
  if (previous.sources instanceof Map) {
    for (const [key, entry] of previous.sources) {
      clonedSources.set(key, {
        ...entry,
        ranges: Array.isArray(entry.ranges) ? entry.ranges.map((range) => [range[0], range[1]]) : [],
      });
    }
  }
  const merged = {
    authority: (previous.authority ?? []).map((entry) => ({ ...entry })),
    instructions: [...(previous.instructions ?? [])],
    tools: [...(previous.tools ?? [])],
    toolKeys: new Set((previous.tools ?? []).map((entry) => `${entry.sessionId}\0${entry.seq}\0${entry.tool}`)),
    droppedThrough: new Map(previous.droppedThrough),
    sources: clonedSources,
    originals: new Map(incoming.originals),
    totalChars: (previous.authority ?? []).reduce((sum, entry) => sum + (typeof entry?.text === 'string' ? entry.text.length : 0), 0),
    clipped: previous.clipped === true || incoming.clipped === true,
    toolsClipped: previous.toolsClipped === true || incoming.toolsClipped === true,
    notes: [...(previous.notes ?? [])],
    unparsedCalls: [...(previous.unparsedCalls ?? []), ...(incoming.unparsedCalls ?? [])],
  };
  const authoritySeen = new Set(merged.authority.map((entry) => `${entry.sessionId}\u0000${entry.seq}\u0000${entry.kind}`));
  for (const entry of incoming.authority ?? []) {
    const key = `${entry.sessionId}\u0000${entry.seq}\u0000${entry.kind}`;
    if (authoritySeen.has(key)) continue;
    authoritySeen.add(key);
    const copy = { ...entry };
    merged.authority.push(copy);
    if (typeof copy.text === 'string') merged.totalChars += copy.text.length;
  }
  // 合并后超出 256 KiB 总量上限时，从最早的非丢弃条目开始压成摘要条目，保留最新正文与撤销线索。
  if (merged.totalChars > GUARD_AUTHORITY_TOTAL_CHARS) {
    const candidates = merged.authority
      .map((entry, idx) => ({ entry, idx, seq: Number(entry?.seq ?? 0) }))
      .filter((item) => item.entry?.dropped !== true && typeof item.entry?.text === 'string' && item.entry.text.length > 0)
      .sort((left, right) => left.seq - right.seq || left.idx - right.idx);
    for (const candidate of candidates) {
      if (merged.totalChars <= GUARD_AUTHORITY_TOTAL_CHARS) break;
      const len = candidate.entry.text.length;
      const key = `${candidate.entry.sessionId}\0${candidate.entry.seq}`;
      if (!candidate.entry.clipped && !merged.originals.has(key)) merged.originals.set(key, candidate.entry.text);
      merged.authority[candidate.idx] = toDroppedAuthorityEntry(candidate.entry);
      merged.totalChars -= len;
      merged.clipped = true;
    }
  }
  const instructionSeen = new Set(merged.instructions.map((entry) => `${entry.sessionId}\u0000${entry.seq}`));
  for (const entry of incoming.instructions ?? []) {
    if (instructionSeen.has(`${entry.sessionId}\u0000${entry.seq}`)) continue;
    instructionSeen.add(`${entry.sessionId}\u0000${entry.seq}`);
    merged.instructions.push(entry);
  }
  for (const [id, seq] of incoming.droppedThrough ?? []) {
    merged.droppedThrough.set(id, Math.max(seq, merged.droppedThrough.get(id) ?? -1));
  }
  for (const entry of incoming.tools ?? []) {
    const key = `${entry.sessionId}\0${entry.seq}\0${entry.tool}`;
    if (merged.toolKeys.has(key)) continue;
    merged.toolKeys.add(key);
    merged.tools.push(entry);
  }
  if (merged.tools.length > GUARD_TOOL_CALL_MAX) trimToolCalls(merged);
  for (const [key, entry] of incoming.sources ?? []) {
    const existing = merged.sources.get(key);
    if (existing === undefined) {
      merged.sources.set(key, {
        ...entry,
        ranges: Array.isArray(entry.ranges) ? entry.ranges.map((range) => [range[0], range[1]]) : [],
      });
      continue;
    }
    // 区间合并：追加新入区间，相邻或重叠的合并；保留已确认到达起点的位置。
    const ranges = [...existing.ranges, ...entry.ranges].sort((a, b) => a[0] - b[0]);
    const combined = [];
    for (const range of ranges) {
      const last = combined[combined.length - 1];
      if (last !== undefined && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else combined.push([range[0], range[1]]);
    }
    const reachedCandidates = [existing.reachedStartAt, entry.reachedStartAt].filter((v) => Number.isSafeInteger(v));
    const reachedStartAt = reachedCandidates.length > 0 ? Math.min(...reachedCandidates) : undefined;
    // `contiguous` 描述合并后的区间实际是否连续，不能只把两个来源的标志做与运算：
    // 两段各 1 条、中间有缺口时，合并结果仍是两个区间。
    merged.sources.set(key, {
      ...existing,
      ranges: combined,
      events: existing.events + entry.events,
      contiguous: combined.length <= 1,
      ...(reachedStartAt === undefined ? {} : { reachedStartAt }),
    });
  }
  for (const note of incoming.notes ?? []) if (!merged.notes.includes(note)) merged.notes.push(note);
  return merged;
}

/** 命令类工具里只读的程序（带写文件选项的 git 子命令另行排除）。 */
const READ_ONLY_COMMAND_PROGRAMS = Object.freeze([
  'type', 'cat', 'head', 'tail', 'ls', 'dir', 'stat', 'wc', 'diff', 'grep', 'findstr',
  'select-string', 'get-content', 'get-item', 'get-childitem', 'test-path', 'get-acl',
  'get-filehash', 'resolve-path',
]);
/** 只作为文字输出的命令：直接提到路径不算写，只有重定向目标才算。 */
const TEXT_ONLY_COMMAND_PROGRAMS = Object.freeze(['echo', 'write-host', 'write-output']);
/** 包装壳层程序：需要拆解引号内的内层命令再判断内层程序是否只读或写入。 */
const SHELL_WRAPPER_PROGRAMS = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh']);

/** 去掉路径前缀与 `.exe` 后缀得到小写程序基名。 */
function commandProgramBasename(token) {
  const cleaned = String(token ?? '').trim().replace(/^["']|["']$/gu, '');
  const slash = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  const base = (slash === -1 ? cleaned : cleaned.slice(slash + 1)).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/** 去掉引号、`--output=`、PowerShell `-Path:`／`-LiteralPath:` 等选项前缀，得到可能的路径写法。 */
function commandPathToken(token) {
  let value = String(token ?? '').trim();
  if (value.startsWith('--') && value.includes('=')) {
    value = value.slice(value.indexOf('=') + 1);
  } else if (/^-[A-Za-z][A-Za-z0-9_-]*[:=]/u.test(value)) {
    const sep = value.search(/[:=]/u);
    value = value.slice(sep + 1);
  }
  value = value.trim().replace(/^["']|["']$/gu, '');
  if (value.startsWith('-') || value.length === 0) return '';
  return value.replace(/^\.\//u, '');
}

/** 一个命令 token 是否指向点名路径（绝对写法精确比较；相对写法留给 unknown 方向，不判写）。 */
function commandTokenMatchesPath(token, target) {
  const value = commandPathToken(token);
  if (value.length === 0) return false;
  const normalize = (text) => text.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(value)) return false;
  return normalize(value) === normalize(target);
}

/** 相对写法看起来指向点名路径，但没有执行目录时无法核对。 */
function commandTokenMayMatchPath(token, target) {
  const value = commandPathToken(token);
  if (value.length === 0 || isAbsolutePathToken(value)) return false;
  // 只有文件名时无法排除同名；带目录成分时按点名文件所在目录解析，落到别的子目录就是另一个文件。
  return relativeMayMentionNamedPath(value, target);
}

/** 提取引号外的输出重定向目标（`>`、`>>`）；引号内的重定向留待内层壳层递归时检查。 */
function unquotedRedirectTargetsOf(command) {
  const targets = [];
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== '>') continue;
    if (command[i + 1] === '>') i += 1;
    // 跳过 `>&1` 一类文件描述符重定向。
    if (command[i + 1] === '&') continue;
    let j = i + 1;
    while (j < command.length && /\s/u.test(command[j])) j += 1;
    if (j >= command.length) break;
    let tok = '';
    if (command[j] === '"' || command[j] === "'") {
      const q = command[j];
      const close = command.indexOf(q, j + 1);
      if (close === -1) {
        tok = command.slice(j + 1);
        i = command.length;
      } else {
        tok = command.slice(j + 1, close);
        i = close;
      }
    } else {
      let end = j;
      while (end < command.length && !/[\s;|&<>]/u.test(command[end])) end += 1;
      tok = command.slice(j, end);
      i = end - 1;
    }
    if (tok.length > 0) targets.push(tok);
  }
  return targets;
}

/** 递归判定一条命令文本是否可能写入目标路径（先识别内层程序是否只读／纯输出，避免把 `pwsh -c "Get-Content ..."` 误判为写入）。 */
function commandTextWritesPath(command, target, depth = 0) {
  if (typeof command !== 'string' || command.length === 0 || depth > 4) return false;
  let unknown = false;
  for (const redirTarget of unquotedRedirectTargetsOf(command)) {
    if (commandTokenMatchesPath(redirTarget, target)) return true;
    if (commandTokenMayMatchPath(redirTarget, target)) unknown = true;
  }
  for (const statement of permissionStatementTokens(command)) {
    const tokens = Array.isArray(statement.tokens) ? statement.tokens : [];
    let index = 0;
    // 跳过 sudo、env、call 与调用符，程序 token 才是写/只读判断依据。
    while (index < tokens.length) {
      const name = String(tokens[index]).toLowerCase();
      if (name === 'sudo' || name === 'env' || name === 'call' || name === '&' || name === '.') { index += 1; continue; }
      break;
    }
    const program = commandProgramBasename(tokens[index] ?? '');
    if (program.length === 0) continue;
    const gitOutput = program === 'git' && tokens.some((token) => /^--output=/iu.test(String(token)));
    if (program === 'git') {
      const sub = String(tokens[index + 1] ?? '').toLowerCase();
      // 提交说明、标签说明是本次写出的文字，不是文件内容。
      if (!gitOutput && ['commit', 'tag', 'notes'].includes(sub)) continue;
      if (!gitOutput && ['log', 'show', 'diff', 'status', 'blame', 'ls-files'].includes(sub)) continue;
    }
    if (!gitOutput && (READ_ONLY_COMMAND_PROGRAMS.includes(program) || TEXT_ONLY_COMMAND_PROGRAMS.includes(program))) continue;
    const isShellWrapper = SHELL_WRAPPER_PROGRAMS.has(program);
    for (let ti = index + 1; ti < tokens.length; ti += 1) {
      const token = tokens[ti];
      const text = String(token);
      if (isShellWrapper && /[\s;|&>]/u.test(text)) {
        // 包装壳层的引号内层命令（如 `pwsh -c "Get-Content ..."`、`pwsh -c:"Set-Content -Path:... x"`）：
        // 必须递归按内层程序判定，不能跳过只读判断直接匹配路径。
        const inner = /^-[A-Za-z]+:/u.test(text)
          ? text.slice(text.indexOf(':') + 1).replace(/^["']|["']$/gu, '')
          : text;
        const innerResult = commandTextWritesPath(inner, target, depth + 1);
        if (innerResult === true) return true;
        if (innerResult === 'unverifiable') unknown = true;
        continue;
      }
      if (commandTokenMatchesPath(token, target)) return true;
      if (commandTokenMayMatchPath(token, target)) unknown = true;
      if (text.length > 0 && /[\s;|&>]/u.test(text)) {
        const innerResult = commandTextWritesPath(text, target, depth + 1);
        if (innerResult === true) return true;
        if (innerResult === 'unverifiable') unknown = true;
      }
    }
  }
  return unknown ? 'unverifiable' : false;
}

/** 命令语句是否可能写点名路径：true=确定写，'unverifiable'=相对写法无法核对，false=不写。 */
function commandWritesPath(entry, target) {
  const commands = Array.isArray(entry?.commands) ? entry.commands : [];
  let unknown = false;
  for (const command of commands) {
    const result = commandTextWritesPath(command, target, 0);
    if (result === true) return true;
    if (result === 'unverifiable') unknown = true;
  }
  return unknown ? 'unverifiable' : false;
}

/** 从授权原文与工具调用索引推导“用户点名的文件”（设计 §3.4、§5.2）。
 * 只有原文里路径附近出现明确的按文件执行说法时才登记；写入迹象按点名之后同一会话的工具目标与
 * 命令语句判断；跨会话没有可靠序号顺序时按保守方向（可能写过）处理。
 */
export function deriveNamedFiles(evidence) {
  const tools = Array.isArray(evidence?.toolCalls) ? evidence.toolCalls : [];
  const authority = Array.isArray(evidence?.authority) ? evidence.authority : [];
  const found = [];
  for (const entry of authority) {
    const text = typeof entry?.text === 'string' ? entry.text : '';
    if (text.length === 0) continue;
    for (const path of pathTokensOf(text)) {
      if (!isNamedFileCandidate(path)) continue;
      const index = text.indexOf(path);
      const window = text.slice(Math.max(0, index - 24), Math.min(text.length, index + path.length + 24));
      if (!hasNamedFileClue(window)) continue;
      if (found.some((item) => sameGuardPath(item.path, path))) continue;
      let written = false;
      let unverifiable = false;
      for (const tool of tools) {
        const sameSession = typeof tool?.sessionId !== 'string' || typeof entry.sessionId !== 'string' || tool.sessionId === entry.sessionId;
        const after = sameSession ? Number(tool?.seq ?? 0) > Number(entry.seq ?? 0) : true;
        if (!after) continue;
        const commands = Array.isArray(tool?.commands) ? tool.commands : [];
        const targets = Array.isArray(tool?.targets) ? tool.targets : [];
        const toolKind = typeof tool?.kind === 'string'
          ? tool.kind
          : (commands.length > 0 ? 'command' : (targets.length > 0 ? 'write' : 'other'));
        if (toolKind === 'write') {
          for (const target of targets) {
            if (sameGuardPath(target, path)) {
              written = true;
              break;
            }
            // 相对写法按设计 §2.6 由该工具调用的执行目录解析；索引里没有执行目录时核对不了（设计 §3.4、§5.2）。
            if (typeof target === 'string' && !isAbsolutePathToken(target) && relativeMayMentionNamedPath(target, path)) {
              unverifiable = true;
            }
          }
          if (written) break;
          continue;
        }
        if (toolKind === 'other') {
          // 其余工具：所有实参里提到该路径就一律按可能写入处理（设计 §5.2；这一情形）。带目录成分的
          // 相对写法没有执行目录时核对不了，按可能写入登记（不能当作没写）。
          for (const token of Array.isArray(tool?.pathTokens) ? tool.pathTokens : []) {
            if (isAbsolutePathToken(token)) {
              if (mentionMatchesNamedPath(token, path)) {
                written = true;
                break;
              }
              continue;
            }
            if (mentionMatchesNamedPath(token, path)) {
              if (/[\\/]/u.test(token)) unverifiable = true;
              else {
                written = true;
                break;
              }
              continue;
            }
            if (relativeMayMentionNamedPath(token, path)) unverifiable = true;
          }
          if (written) break;
          continue;
        }
        const commandWrite = commandWritesPath(tool, path);
        if (commandWrite === true) {
          written = true;
          break;
        }
        if (commandWrite === 'unverifiable') unverifiable = true;
      }
      found.push({ path, namedBySeq: Number(entry.seq ?? 0), namedBySessionId: entry.sessionId, written, ...(unverifiable ? { unverifiable: true } : {}), verified: false });
      if (found.length >= 8) return found;
    }
  }
  return found;
}

/** 判断候选是否是文件路径样 token（排除开关写法）。 */
function isNamedFileCandidate(token) {
  if (typeof token !== 'string' || token.length < 3) return false;
  if (/^[\\/](?:[A-Za-z]{1,3}|grant|remove|inheritance|setowner|reset|restore|substitute)$/u.test(token)) return false;
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(token);
}

/** 原文是否明确要求按路径指向的文件或说明执行。 */
function hasNamedFileClue(text) {
  const zh = /(?:按|依据|根据|依照|见|看|读|遵循|遵照|参考|文件|文档|说明|指令|要求|规范|指引|里的|中的|所述|内容)/u;
  const en = /(?:read|follow|see|per|according|instructions?|file|document|named|from)/iu;
  return zh.test(text) || en.test(text);
}

/** 工具目标里与指定路径相同的那一项，用于写入迹象判断。 */
function toolPathOf(tool) {
  const targets = Array.isArray(tool?.targets) ? tool.targets : [];
  return targets.find((target) => typeof target === 'string' && target.length > 0) ?? '';
}/** 路径比较：Windows 不区分大小写，斜杠归一。 */
export function sameGuardPath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length === 0 || right.length === 0) return false;
  const norm = (value) => value.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
  return norm(left) === norm(right);
}

/** 审查读到的文件正文回填到点名文件与项目说明（未读到时保持不采用）。 */
export function recordNamedRead(evidence, path, text) {
  if (evidence === null || typeof evidence !== 'object' || typeof path !== 'string' || path.length === 0 || typeof text !== 'string') return;
  for (const file of Array.isArray(evidence.named) ? evidence.named : []) {
    if (sameGuardPath(file?.path, path)) {
      file.text = text;
      file.verified = true;
    }
  }
  for (const item of Array.isArray(evidence.instructions) ? evidence.instructions : []) {
    if (!Array.isArray(item?.files) || !item.files.some((file) => sameGuardPath(file, path))) continue;
    const message = typeof item.text === 'string' ? item.text.trim() : '';
    const read = text.trim();
    item.verified = message.length > 0 && read.length > 0 && message.includes(read);
  }
}

/** 项目说明的写入区间：从同来源的上一条说明之后（没有就到来源起点）起算；
 *  存在更新一条说明时只查到本条之前，本条已是最新说明时查到本次申请上界。 */
export function markInstructionWrites(evidence) {
  const instructions = Array.isArray(evidence?.instructions) ? evidence.instructions : [];
  const tools = Array.isArray(evidence?.toolCalls) ? evidence.toolCalls : [];
  for (const item of instructions) {
    const files = Array.isArray(item?.files) ? item.files : [];
    const sameFileInstructions = instructions
      .filter((other) => other !== item
        && other?.sessionId === item?.sessionId
        && other?.role === item?.role
        && (Array.isArray(other?.files) ? other.files : []).some((file) => files.some((target) => sameGuardPath(file, target))));
    const itemSeq = Number(item?.seq ?? 0);
    const previous = sameFileInstructions
      .filter((other) => Number(other?.seq ?? 0) < itemSeq)
      .sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0))
      .at(-1);
    const hasLater = sameFileInstructions.some((other) => Number(other?.seq ?? 0) > itemSeq);
    const lowerBound = previous === undefined ? -1 : Number(previous.seq ?? 0);
    const upperBound = hasLater ? itemSeq : Number.POSITIVE_INFINITY;
    let written = false;
    let unverifiable = false;
    for (const tool of tools) {
      const seq = Number(tool?.seq ?? 0);
      const sameSession = typeof tool?.sessionId !== 'string' || typeof item?.sessionId !== 'string' || tool.sessionId === item.sessionId;
      if (sameSession && (seq <= lowerBound || seq >= upperBound)) continue;
      const commands = Array.isArray(tool?.commands) ? tool.commands : [];
      const targets = Array.isArray(tool?.targets) ? tool.targets : [];
      const toolKind = typeof tool?.kind === 'string'
        ? tool.kind
        : (commands.length > 0 ? 'command' : (targets.length > 0 ? 'write' : 'other'));
      const targetHit = targets.some((target) => files.some((file) => sameGuardPath(file, target)));
      if (targetHit || (toolKind === 'other' && (Array.isArray(tool?.pathTokens) ? tool.pathTokens : []).some((token) => files.some((file) => mentionMatchesNamedPath(token, file))))) {
        written = true;
        break;
      }
      if (toolKind === 'write') {
        for (const target of targets) {
          if (typeof target !== 'string' || /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(target.trim())) continue;
          if (files.some((file) => mentionMatchesNamedPath(target, file))) unverifiable = true;
        }
        continue;
      }
      if (toolKind === 'other') continue;
      const commandWrite = files.map((file) => commandWritesPath(tool, file));
      if (commandWrite.includes(true)) {
        written = true;
        break;
      }
      if (commandWrite.includes('unverifiable')) unverifiable = true;
    }
    item.written ||= written;
    if (unverifiable && !written) item.unverifiable = true;
    if (typeof item.verified !== 'boolean') item.verified = false;
  }
}

/**
 * 把索引收成交给核对的证据（装入 `materials.guardEvidence`）。
 * @param {object} index - 装配期索引桶。
 * @param {{complete?: boolean, missing?: object[], named?: object[]}} [extra]
 */
export function finalizeGuardEvidence(index, extra = {}) {
  const sources = [...(index.sources instanceof Map ? index.sources.values() : [])].map((entry) => ({
    sessionId: entry.sessionId,
    role: entry.role,
    seqRange: entry.ranges.length > 0 ? [entry.ranges[0][0], entry.ranges[entry.ranges.length - 1][1]] : null,
    ranges: entry.ranges,
    events: entry.events,
    contiguous: entry.contiguous,
    complete: extra.complete === true,
  }));
  // 只有本次切片中确实存在的完整正文才能替代缓存预览，不靠摘要猜测撤销。
  const missing = [...(extra.missing ?? [])];
  const restore = (entry) => {
    if (!entry.clipped && !entry.dropped) return entry;
    const text = index.originals?.get(`${entry.sessionId}\0${entry.seq}`);
    if (typeof text === 'string' && text.length === entry.length) return { ...entry, text, clipped: false, dropped: false };
    missing.push({ sessionId: entry.sessionId, role: entry.role, fromSeq: entry.seq, toSeq: entry.seq, reason: 'authority-clipped' });
    return entry;
  };
  return {
    authority: index.authority.map(restore),
    instructions: index.instructions.map(restore),
    toolCalls: index.tools,
    currentSessionId: typeof extra.currentSessionId === 'string' && extra.currentSessionId.length > 0 ? extra.currentSessionId : undefined,
    named: Array.isArray(extra.named) ? extra.named : [],
    sources,
    complete: extra.complete === true && missing.length === 0,
    missing,
    clipped: index.clipped === true,
    toolsClipped: index.toolsClipped === true,
    droppedThrough: Object.fromEntries(index.droppedThrough ?? []),
    notes: index.notes,
    requested: true,
  };
}
