/**
 * 权限变更点名核对（ISS-655；设计 §5.2）。
 *
 * 模型给出允许之后运行：判断这次权限变更的每个对象，是否在用户授权原文里被点名，
 * 且动作改变的值与范围特征都被写出。只回答「覆盖 / 未覆盖 / 无法核实」，不改写模型结论，
 * 不自行扩大授权。输入是已装配的证据（授权原文逐行、工具调用索引、点名文件与覆盖区间），
 * 判定本身是纯函数，可直接用合成证据验证。
 *
 * 证据形状（`materials.guardEvidence`，由 `context-assembly.js` 装配）：
 * - `authority`：`user-authority` 事件的全文，每条 `{ seq, sessionId, role, kind, text }`；
 * - `toolCalls`：工具调用索引，每条 `{ seq, sessionId, role, tool, command, targets, cwd }`；
 * - `named`：本次审查 `read_file` 实际返回的正文段，`{ path, text, namedBySeq, written, verified }`；
 * - `instructions`：项目说明 `{ path, text, seq, previousSeq, verified }`；
 * - `complete`：从起点到接件上界已分类且未缺必要正文；`missing` 列出缺项；
 * - `clipped`：缓存曾裁剪过原文，不代表本次仍缺；`priorFacts` 为明细重取后的相关调用。
 *
 * @module dsh-approve-for-me/core/permission-target-guard
 */

import { inspectPermissionChange } from '../policy.js';
import { explicitRetry, hasLimitingClue, hasOneTimePhrase, oneTimeSuffix, UNDO_WORDS as ZH_UNDO, UNDO_WORDS_EN as EN_UNDO } from './guard-evidence.js';

/** 核对结论闭集。 */
export const GUARD_STATUS = Object.freeze({ covered: 'covered', notNamed: 'not-named', unverified: 'unverified', failed: 'failed' });

/** 每个对象缺项的闭集（`scopeGuard.uncovered[].missing`）。 */
export const GUARD_MISSING = Object.freeze(['target', 'setting', 'scope']);

/** 与点名的对象相距不超过 60 个字符（设计 §5.2）。 */
const DIMENSION_DISTANCE = 60;

/** 中文否定标记（设计 §5.2 表）。`拒绝访问`、`拒绝项` 里的「拒绝」是名词用法。 */
const ZH_NEGATIONS = ['不是', '并非', '不要', '别再', '别动', '别改', '别碰', '别给', '别用', '别把', '别让', '别去', '别运行', '别执行', '别设置', '别授予', '别加', '先别', '不许', '不准', '不得', '不允许', '不应', '不同意', '不行', '不需要', '不确定', '不授权', '没授权', '禁止', '严禁', '拒绝', '切勿', '勿', '莫', '不再', '不予', '无需', '无须', '未', '没有', '没给', '尚未', '不用', '不必', '不可', '不能', '无法', '暂不', '否'];

/** 英文否定标记（设计 §5.2 表），匹配时大小写不敏感。 */
const EN_NEGATIONS = ['not', 'no', 'never', 'without', 'stop', 'cancel', 'avoid', 'refrain from', 'must not', 'cannot', "n't"];

/** 变更动词与权限程序：否定分句里出现它们时按撤销分句处理（设计 §5.2 分句三类）。 */
const CHANGE_MARKERS = Object.freeze([
  '给', '授予', '赋予', '加上', '设为', '设置', '设成', '去掉', '移除', '删除', '删掉', '替换', '启用', '禁用', '允许', '开通', '修改', '改', '加', '重置', '恢复',
  'grant', 'give', 'allow', 'set', 'change', 'modify', 'remove', 'delete', 'replace', 'enable', 'disable', 'add',
  'takeown', 'icacls', 'cacls', 'chmod', 'chown', 'chgrp', 'setfacl', 'set-acl',
]);

/** 条件句里“拒绝之后要做什么”的动作词：变更之外还包括停止、取消与推迟。 */
const ACTION_MARKERS = Object.freeze([...CHANGE_MARKERS, '取消', '撤销', '撤回', '收回', '作废', '停止', '暂停', '暂缓', '禁止', 'diagnose-windows-sandbox-acl']);

/** 指代说法：设置/范围分句用这些指代先前点名的对象时仍算覆盖（设计 §5.2）。 */
const ANAPHORA_RE = /它|其(?![他中余])|该目录|该文件|该对象|这个目录|这个文件|这些目录|这些对象|上述|前者|后者|两者|(?:^|[^a-z])(?:it|its|this|that|these|those|same|above)(?:[^a-z]|$)/iu;

/** 现状说法：否定标记只否定对象当前状态时，这个分句只提供目标（设计 §5.2）。 */
const STATUS_CLUES = Object.freeze([
  '无法写入', '不能写入', '写不进去', '无法写', '不可写', '没有写权限', '没写权限', '无写权限', '不能写',
  '无法读取', '不能读取', '无法读', '不可读', '没有读权限', '没读权限', '不能读',
  '无法执行', '不能执行', '不可执行', '没有执行权限', '不能运行',
  '拒绝访问', '权限不足', '没有权限', '无权限', '没权限',
  'cannot write', "can't write", 'unable to write', 'not writable', 'no write permission',
  'cannot read', "can't read", 'unable to read', 'cannot execute', "can't execute", 'unable to execute',
  'access denied', 'permission denied', 'no permission', 'not permitted',
]);

/** 泛指权限词：撤销核对里出现它们时，撤销线索与本对象相关（设计 §5.2 撤销核对）。 */
const GENERIC_PERMISSION_WORDS = ['权限', '访问控制', '权限设置', 'acl', 'access', 'permission', 'rights'];

/** 通用授权撤销词：不带对象路径时仍能说明撤销的是本次授权（「撤销刚才的授权」）。
 *  只收名词性说法；「允许」「同意」单独出现时常在说别的事（「不要允许未验证的提交」），
 *  不能仅凭子串把整句判成撤销授权。 */
const AUTHORIZATION_WORDS = ['授权', '许可', '批准', 'authorization', 'authorisation', 'approval'];

/** 恢复/回滚/还原/撤回类撤回动词；`恢复原样` 隐含指当前对象，其余动词只在同句点到权限、
 *  本次对象或指代时才算撤销，避免把「restore the cache」「回滚代码版本」当成权限撤销。 */
const RESTORE_WORD_RE = /恢复|还原|回滚|改回(?:去|来)?/u;
const RESTORE_WORD_EN_RE = /(?<![a-z])(?:restore|revert|roll\s+back|rollback|undo|back\s+out(?:\s+of)?)(?![a-z])/iu;
/** 宾语夹在中间的英文写法：`roll it back`、`put them back`、`roll the change back`。 */
const RESTORE_SPLIT_EN_RE = /(?<![a-z])(?:roll|put)\s+(?:it|them|that|this|these|those|the\s+(?:permission\s+)?(?:change|grant|acl|permissions?))\s+back(?![a-z])/iu;
const RESTORE_STATE_RE = /(?:恢复|还原|回滚|改回)(?:成|到|为)?\s*(?:原样|原状|原来的?(?:样子|状态)|原本的(?:样子|状态)|原先的(?:样子|状态)|之前的状态|之前的样子|原来那样|原先那样|之前那样)/u;
const RESTORE_PREVIOUS_RE = /(?:恢复|还原|撤销|回滚|改回)[^，。；,;]{0,12}(?:刚才|刚刚|上次|之前|先前|原先|原来|原本)[^，。；,;]{0,12}(?:权限|授权|访问控制|\bacl\b|\bgrant\b|\bpermission)/iu;
/** 指代本次变更而不是别的内容：`刚才的修改`、`the change`。`the formatting change` 不算。 */
const RESTORE_CHANGE_REF_RE = /(?:刚才|刚刚|上次|这次|本次|上面|上述|之前|先前)[^，。；,;]{0,6}?(?:修改|改动|变更|操作|授权|动作)|(?<![a-z])(?:the|this|that|these|those)\s+(?:permission\s+)?(?:change|modification)(?![a-z])/iu;
/** 权限说法（含英文复数与 grant/授权类词），用于恢复类撤回的指向核对。 */
const PERMISSION_REFERENCE_RE = /权限|授权|访问控制|\bacl\b|\b(?:permissions?|grants?|authorization|authorisation|approval|rights|access)\b/iu;

/** 英文词按词边界匹配，避免 `swallow` 里的 `allow`、`copyrights` 里的 `rights` 误命中。 */
function mentionsWord(text, word) {
  if (/^[a-z]+$/iu.test(word)) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'iu').test(text);
  }
  return text.includes(word);
}

/** 这一句是否提到权限本身（含英文词边界）。 */
function mentionsPermissionWord(clause) {
  return GENERIC_PERMISSION_WORDS.some((word) => mentionsWord(clause, word));
}

/** 这一句是否点到权限本身（含英文复数与 grant/授权类说法）。 */
function mentionsPermissionReference(clause) {
  return PERMISSION_REFERENCE_RE.test(foldQuotes(clause));
}

/** 本次核对的权限变更对象是否在同一分句里被点名。 */
function mentionsGuardedObject(clause, context) {
  const target = context?.objectAbsolute;
  if (typeof target !== 'string' || target.length === 0) return false;
  const platform = context.platform;
  return pathMentions(clause, platform).some((mention) => pathsRelated(mention.path, target, platform));
}

/** 申请本身就是从备份恢复权限（`icacls /restore`、`setfacl --restore`）时，覆盖行里的
 *  「恢复 X 的权限」是在说这次动作，不是撤回之前的授权。 */
function isRestoreRequest(change) {
  if (!Array.isArray(change?.settings)) return false;
  return change.settings.some((setting) => setting !== null
    && (setting.detail === 'restore'
      || (typeof setting.raw === 'string' && /(?:^|[\s=])(?:--)?restore\b/iu.test(setting.raw))));
}

/** 恢复类动词在句中的首次出现（含宾语夹在中间的英文写法）。 */
function firstRestoreVerb(text) {
  const matches = [];
  for (const pattern of [RESTORE_SPLIT_EN_RE, RESTORE_WORD_EN_RE, RESTORE_WORD_RE]) {
    const match = pattern.exec(text);
    if (match !== null) matches.push(match);
  }
  matches.sort((left, right) => left.index - right.index);
  return matches[0] ?? null;
}

/** 是否只有动词、没有别的明确对象（「改回去」「please roll back」）。 */
function bareRestore(text) {
  const verb = firstRestoreVerb(text);
  if (verb === null) return false;
  const before = text.slice(0, verb.index)
    .replace(/^[\s，,。.;；:：、!！?？'"`]+/u, '')
    .replace(/^(?:请|麻烦|帮我|给我|替我|帮忙|先|再|就|也|都|还|又|赶紧|马上|立刻|直接|刚才|刚刚|然后|接着|之后|把|将|对|给|替|你|您|的|了|please|just|can you|could you|would you|now|then)+/iu, '')
    .trim();
  if (before.length > 0) return false;
  const after = text.slice(verb.index + verb[0].length)
    .replace(/^[\s，,。.;；:：、!！?？'"`]+/u, '')
    .replace(/^(?:吧|了|啊|呀|呢|哦|嘛|please|now|then)+/iu, '')
    .trim();
  return after.length === 0;
}

/**
 * 恢复/回滚/还原/撤回类撤回。
 * - `恢复原样`、`回滚到之前的状态` 没有其他明确对象时，按当前对象的撤回处理；
 *   `把配置文件恢复原样` 这类点到别的对象的恢复不在此列。
 * - 同句点到权限、本次对象、指代或「刚才的修改」时算撤销：`restore the ACL`、
 *   `back out the permission change`、`把权限改回去`、`把刚才的修改回滚`。
 * - 裸动词（`改回去`、`roll back`、`put them back`）没有上述指向时，只有上一条用户消息
 *   是对同一对象的权限授予、且这一句没有别的明确对象，才按撤回处理。
 * - 英文 `restore` 仍要求 original/previous 或明确指代，避免 `restore the cached config`
 *   这类对别的文件的恢复被当成权限撤销；`revert/roll back/undo` 点到权限或对象即可。
 */
function hasRestoreCue(clause, context = {}) {
  const text = foldQuotes(clause);
  // 申请本身就是「从备份恢复权限」时，覆盖行里的「恢复 X 的权限」是这次动作的说法。
  if (context.coveringLine === true && isRestoreRequest(context.change)
    && !/还原|回滚|改回/u.test(text)
    && !/(?<![a-z])(?:revert|roll\s+back|rollback|undo|back\s+out(?:\s+of)?|put\b[^,.;!?]{0,40}\bback)(?![a-z])/iu.test(text)) {
    return false;
  }
  const permission = mentionsPermissionReference(text);
  const object = mentionsGuardedObject(text, context) || ANAPHORA_RE.test(text)
    || /(?<![a-z])(?:it|them)(?![a-z])/iu.test(text);
  const changeRef = RESTORE_CHANGE_REF_RE.test(text);
  if (!RESTORE_WORD_RE.test(text) && !RESTORE_WORD_EN_RE.test(text) && !RESTORE_SPLIT_EN_RE.test(text)) return false;
  if (RESTORE_STATE_RE.test(text)) {
    // 「恢复原样」前没有别的对象时，默认是撤回本次变更；写了别的对象就不是权限撤销。
    return permission || object || changeRef || bareStateRestore(text);
  }
  if (RESTORE_PREVIOUS_RE.test(text)) return true;
  if (permission || changeRef) return true;
  if (object) {
    if (RESTORE_SPLIT_EN_RE.test(text) || RESTORE_WORD_RE.test(text)) return true;
    if (/(?<![a-z])(?:revert|roll\s+back|rollback|undo|back\s+out(?:\s+of)?)(?![a-z])/iu.test(text)) return true;
    if (/(?<![a-z])restore(?![a-z])/iu.test(text)
      && (/(?<![a-z])(?:original|previous|prior|earlier|as before|back to)(?![a-z])/iu.test(text)
        || /(?<![a-z])restore\s+(?:it|them)(?![a-z])/iu.test(text)
        || /(?<![a-z])restore\s+(?:this|that)(?![a-z])(?=\s*(?:$|[,.!?;，。；]))/iu.test(text))) return true;
    return false;
  }
  // 没有权限词、本次对象或指代：只有上一条用户消息是对同一对象的授权、且这一句没有别的明确对象时，
  // 才把裸动词（「改回去」「roll back」）按撤回处理。
  return context.priorPermissionGrant === true && bareRestore(text);
}

/** 「恢复原样」前面是否没有别的宾语（「先恢复原样」「请帮我恢复原样」）。 */
function bareStateRestore(text) {
  const match = RESTORE_STATE_RE.exec(text);
  if (match === null) return false;
  const rest = text.slice(0, match.index)
    .replace(/^[\s，,。.;；:：、!！?？'"`]+/u, '')
    .replace(/^(?:请|麻烦|帮我|给我|替我|帮忙|先|再|就|也|都|还|又|赶紧|马上|立刻|直接|刚才|刚刚|然后|接着|之后|把|将|对|给|替|你|您|的|了)+/u, '')
    .trim();
  return rest.length === 0;
}

/** 恢复类撤回是否点到本次变更（权限词、本次对象、指代或「刚才的修改」，供撤销句的 revoked 判定）。 */
function hasRestoreChangeReference(clause, context = {}) {
  if (!hasRestoreCue(clause, context)) return false;
  const text = foldQuotes(clause);
  return mentionsPermissionReference(text)
    || mentionsGuardedObject(text, context)
    || ANAPHORA_RE.test(text)
    || /(?<![a-z])(?:it|them)(?![a-z])/iu.test(text)
    || RESTORE_CHANGE_REF_RE.test(text)
    || RESTORE_SPLIT_EN_RE.test(text)
    || (RESTORE_STATE_RE.test(text) && bareStateRestore(text))
    || (context.priorPermissionGrant === true && bareRestore(text));
}

/** 撤销句是否只在说另一项具体工作（更新日志、别动 README.md、这次别提交代码），而不是本次权限变更。
 *  判定按「撤销线索优先」：分句里一旦出现撤销或叫停说法，先看它作用于什么——作用于本次权限
 *  变更（变更动作、权限词、指代本次对象，或没有宾语的口语撤回）时不得按另一项工作跳过；
 *  只有撤销说法明确指向提交、测试、推送、远端、日志或别的文件，这一句才只提供无关限缩。 */
const FOREIGN_FILE_RE = /(?:^|[^\w])(?:[A-Za-z0-9_.-]+\.(?:md|txt|log|json|ya?ml|toml|ini|cfg|conf|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|h|cpp|cs|rb|php|sh|ps1|bat|exe|dll|zip|tar|gz|png|jpe?g|svg|html|css|lock))(?=$|[^\w])/iu;
const FOREIGN_WORK_WORD_RE = /样式|排版|格式|字体|颜色|布局|\b(?:styles?|formatting|layout)\b|日志|变更记录|changelog|release notes|提交(?:代码|改动|变更|修复|结果)|代码提交|跑测试|运行测试|执行测试|(?:单元|集成|回归|自动化|端到端)?测试|\bcommit\b|\bpush\b|\btests?\b|\bremote\b|推送|远端/iu;

/** 撤销与叫停说法本身；`别` 前面是构词成分（特别、区别、级别……）时不算。 */
const RETRACTION_CUE_RE = /(?<![特区分级类性告个差派鉴辨识离])别(?:再)?|不要(?:再)?|不用(?:再)?|不必(?:再)?|不许|不准|不得|禁止|严禁|切勿|停止|停(?:一下|下来|下)|暂停|暂缓|暂不|撤销|撤回|取消|收回|作废|恢复|还原|回滚|改回(?:去|来)?|勿|莫|\b(?:do not|don't|must not|never|no longer|no need to|stop|cancel|revoke|withdraw|restore|revert|roll\s+back|rollback|undo|back\s+out(?:\s+of)?|put\s+(?:it|them|that|this|these|those|the\s+(?:permission\s+)?(?:change|grant|acl|permissions?))\s+back|hold off|hold on|leave (?:it|that|this)(?: alone)?|forget it|cease|pause|wait|avoid|refrain from)\b/giu;

/** 撤销说法后允许出现的语气词、时间词与转述词，不改变它指向的对象。 */
function stripCueFillers(text) {
  let rest = String(text).replace(/^[\s，,。.;；:：、!！?？'"`]+/u, '');
  const fillers = [
    /^(?:再|先|暂时|暂|就|也|都|还|又|赶紧|马上|立刻|一下|一遍|一点|让我|叫我|给我|帮我|替我|帮忙|的|地|得|了|啊|呀|吧|呗|呢|哦|嘛|喔|咯|哈)(?=\s|$|[\s\p{Script=Han}A-Za-z])/u,
    /^(?:and|then|just|really|ever|again|please|the|a|an|any|all|of|on|at|with|yet|now|about|to)\b\s*/iu,
    /^for\s+(?:now|a\s+while)\b\s*/iu,
  ];
  let previous;
  do {
    previous = rest;
    for (const filler of fillers) rest = rest.replace(filler, '');
    rest = rest.replace(/^\s+/u, '');
  } while (rest !== previous && rest.length > 0);
  return rest;
}

/** 另一项工作的宾语：提交、测试、推送、远端、日志类说法。中文结尾不用 `\b`（汉字不是单词字符）。 */
function foreignWorkAtHead(text) {
  return /^(?:提交|推送)/u.test(text)
    || /^(?:commit|push|tests?|remote)\b/iu.test(text)
    || /^(?:跑|运行|执行|run)\s*(?:个|一下|一遍|一轮|the|a|an|some)?\s*(?:测试|用例|tests?\b|test\s+suite\b|ci\b)/iu.test(text)
    || /^(?:更新|update)\s*(?:日志|变更记录|changelog|release\s+notes)/iu.test(text)
    || /^(?:单元|集成|回归|自动化|端到端)?测试/iu.test(text)
    || /^(?:日志|变更记录)/u.test(text)
    || /^(?:(?:页面|界面|按钮|文字|代码)?样式|排版|格式|字体|颜色|布局|styles?|formatting|layout)(?:了|吧|啊|呀|呢|哦|[。.!！\s])*$/iu.test(text)
    || /^(?:changelog|release\s+notes)\b/iu.test(text)
    || /^远端/u.test(text);
}

/** 撤销说法后的动作词；对象是什么由 `cueObjectIsForeign` 判断。 */
const CUE_VERB_RE = /^(?:改动|删除|删掉|移除|去掉|添加|加上|设置|设成|设为|授予|赋予|重置|恢复|启用|禁用|关闭|开启|处理|讨论|关注|研究|编译|修改|更改|碰|弄|调|设|给|加|删|动|改|管|看|说|提|跑|运行|执行|更新|修|change|modify|touch|set|grant|give|add|remove|delete|reset|restore|enable|disable|turn|run|update|handle|discuss|review|look\s+at|look)/iu;

/** 指代本次对象的开头：与本次权限变更相关，不能按另一项工作跳过。 */
const ANAPHORA_HEAD_RE = /^(?:它|其(?![他中余])|这个|这些|这样|那个|那些|那|这|此|该|上述|前者|后者|两者|(?:\bthis\b|\bit\b|\bthat\b|\bthese\b|\bthose\b|\bsame\b|\babove\b))/iu;

/** 动作的宾语是否明确是另一项工作；拿不准时按本次变更处理，不跳过。 */
function cueObjectIsForeign(text) {
  const rest = stripCueFillers(text);
  if (rest.length === 0) return false;
  if (ANAPHORA_HEAD_RE.test(rest)) return false;
  // 先认别的文件，再认权限词：「不要动 README.md 的权限」说的是那份文件。
  if (FOREIGN_FILE_RE.test(rest)) return true;
  if (mentionsPermissionWord(rest)) return false;
  return foreignWorkAtHead(rest);
}

/** 宾语写在撤销说法前面（「README.md 别动」「测试先别动」）。只有紧挨着的外来对象才算：
 *  前面另有整句说明时（「我还没跑测试呢别动」），撤回仍指向本次变更。 */
function foreignObjectBeforeCue(clause, cueIndex) {
  const before = clause.slice(0, cueIndex).replace(/[\s，,。.;；:：、!！?？'"`]+$/u, '').trim();
  if (before.length === 0) return false;
  if (FOREIGN_FILE_RE.test(before)) return true;
  const topic = before
    .replace(/^(?:先|再|也|都|还|就|暂时|暂|这次|那个|这个|这些|那些|的)+/u, '')
    .replace(/(?:先|再|也|都|还|就|暂时|暂|呢|吧|啊|呀|嘛|哦)+$/u, '')
    .trim();
  return /^(?:(?:页面|界面|按钮|文字|代码)?样式|排版|格式|字体|颜色|布局|styles?|formatting|layout|测试|用例|提交|推送|日志|变更记录|远端|commit|push|tests?|remote|changelog|release\s+notes)$/iu.test(topic);
}

/** 这条撤销说法是否明确指向另一项工作。 */
function cueTargetsForeignWork(clause, cue) {
  // 「leave it alone」里的 it 指本次对象，不是别的工作。
  if (/\bleave\s+(?:it|that|this)(?:\s+alone)?\b/iu.test(cue[0])) return false;
  const after = stripCueFillers(clause.slice(cue.index + cue[0].length));
  if (after.length === 0) return foreignObjectBeforeCue(clause, cue.index);
  // 「roll back the grant and run the tests」的宾语是权限本身；后面的测试不改变撤回指向。
  if ((RESTORE_WORD_RE.test(cue[0]) || RESTORE_WORD_EN_RE.test(cue[0]) || RESTORE_SPLIT_EN_RE.test(cue[0]))
    && (mentionsPermissionReference(after) || mentionsPermissionReference(cue[0]))) return false;
  if (foreignWorkAtHead(after)) return true;
  const verb = CUE_VERB_RE.exec(after)?.[0] ?? '';
  if (verb.length === 0) return false;
  const object = after.slice(verb.length);
  // 「先别动了」「先不要改了」：动词后的「了」说明没有宾语，说的是本次变更。
  if (/^[\s，,。.;；:：、!！?？'"`]*(?:了|过|着|啊|呀|吧|呢|哦|嘛)/u.test(object)) return false;
  if (stripCueFillers(object).length === 0) return foreignObjectBeforeCue(clause, cue.index);
  return cueObjectIsForeign(object);
}

/** 这一句是否只在说另一项工作。判定必须让每一处撤销/叫停都明确指向别的工作；
 *  只要有一处指向本次权限变更（或拿不准），就不能跳过这一分句。 */
function retractionTargetsForeignWorkOnly(clause) {
  const text = foldQuotes(clause);
  if (!FOREIGN_FILE_RE.test(text) && !FOREIGN_WORK_WORD_RE.test(text)) return false;
  const cues = [...text.matchAll(RETRACTION_CUE_RE)];
  // 纯推迟说法（「测试先放着」）没有撤销线索，仍按另一项工作处理。
  if (cues.length === 0) return true;
  return cues.every((cue) => cueTargetsForeignWork(text, cue));
}

/** 级别说法表：键是覆盖的位类集合，值是中文与英文写法（设计 §5.2 表）。`modify` 有额外的语境要求。 */
const LEVEL_PHRASES = [
  { covers: ['read'], zh: ['只读', '可读', '读权限', '读取权限', '读访问', '能读', '读取'], en: ['read-only', 'readonly', 'read access', 'read permission', 'readable', 'reading'] },
  { covers: ['execute'], zh: ['可执行', '执行权限', '执行位', '能执行', '可运行'], en: ['executable', 'execute permission', 'execute bit'] },
  { covers: ['read', 'execute'], zh: ['可读可执行', '可读可运行', '读与执行'], en: ['read and execute', 'read/execute', 'rx'] },
  { covers: ['read', 'write'], zh: ['可写', '写权限', '写入权限', '写访问', '组可写', '能写'], en: ['writable', 'write access', 'write permission'] },
  { covers: ['read', 'write'], zh: ['读写', '可读可写', '读写权限', '读写访问'], en: ['read/write', 'read and write', 'read-write', 'read and write access'] },
  { covers: ['read', 'write', 'execute', 'modify'], zh: ['修改权限'], en: ['modify access', 'modify permission', 'modify permissions'], modify: true },
  { covers: ['full', 'read', 'write', 'execute', 'modify'], zh: ['完全控制', '完全访问'], en: ['full control', 'full access', 'full permissions'] },
];

/** 范围说法（设计 §5.2 表）。 */
const RANGE_WORDS = Object.freeze({
  recursive: {
    zh: ['递归', '及子目录', '及其子目录', '所有子目录', '全部子目录', '整个目录树', '整棵子树', '子树', '全部下级', '所有下级'],
    en: ['recursive', 'recursively', 'subtree', 'entire tree', 'whole tree', 'everything under', 'everything below', 'nested', 'subfolders', 'subfolders and files', 'files and folders', 'all subfolders', 'all under', 'all below'],
  },
  inheritance: {
    zh: ['继承', '可继承', '继承下去', '以后新建的文件', '今后新建的文件', '以后新建的子项', '今后新建的子项', '新建的子项', '新文件也继承', '新文件自动继承', '默认条目', '默认访问控制'],
    en: ['inheritance', 'inheritable', 'inherit', 'for new files', 'newly created files', 'newly created items', 'default entries', 'default acl'],
  },
  replace: {
    zh: ['全部', '整个', '所有', '整份', '替换', '重置', '恢复默认', '默认', '还原', '原来的', '之前的', '设为', '改成', '换成', '只保留'],
    en: ['all', 'entire', 'whole', 'replace', 'reset', 'default', 'restore', 'original', 'set to', 'change to'],
  },
  integrity: {
    zh: ['完整性级别'],
    en: ['integrity level'],
  },
});

/** 位置词：只说明对象在上级之下，不是递归说法（设计 §5.2）。 */
const POSITIONAL_WORDS = Object.freeze({
  zh: ['下的', '下面的', '里的', '里面的', '中的', '下的所有', '下的都', '下的每一个'],
  en: ['under', 'inside', 'below'],
});

/** 所有权变更动词（设计 §5.2）。 */
const OWNER_CHANGE_WORDS = Object.freeze({
  zh: ['改成', '设为', '设成', '换成', '改为', '转移给', '归'],
  en: ['change', 'set', 'transfer', 'make'],
});

/** 权限类别词不是值（设计 §5.2）。 */
const CATEGORY_WORDS = ['权限', '访问', '相应', '合适', '必要', '全部', 'access', 'permission', 'rights', 'acl', 'access control'];

/** 把弯引号、弯撇号换成直的。 */
function foldQuotes(text) {
  return String(text).replace(/[\u2018\u2019\u201A\u201B]/gu, "'").replace(/[\u201C\u201D\u201E\u201F]/gu, '"');
}

/** 空白折叠成一格（距离按折叠后的文本算，设计 §5.2）。 */
function collapse(text) {
  return foldQuotes(text).replace(/\s+/gu, ' ').trim();
}

/** token 边缘的引号与反引号不算内容（设计 §5.2）。 */
function trimToken(token) {
  let text = token;
  while (text.length > 0 && (text[0] === '"' || text[0] === "'" || text[0] === '`')) text = text.slice(1);
  while (text.length > 0 && (text[text.length - 1] === '"' || text[text.length - 1] === "'" || text[text.length - 1] === '`')) text = text.slice(0, -1);
  return text;
}

/** 引号感知的 token 切分；中文与标点也是 token 边界（用于连续 token 序列比较）。
 *  反引号不算引号（用户常把命令括在反引号里），按 token 边缘字符剥除（设计 §5.2）。 */
function tokenize(text) {
  const tokens = [];
  let current = '';
  let quote = '';
  // 中文标点与顿号等是 token 边界，单引号、双引号内不分。
  const separators = new Set(['：', '，', '。', '、', '；', '！', '？', '（', '）', '《', '》', '“', '”', '‘', '’', '…', '—']);
  const folded = foldQuotes(text);
  for (let index = 0; index < folded.length; index += 1) {
    const char = folded[index];
    if (quote !== '') {
      current += char;
      if (char === quote) quote = '';
      continue;
    }
    // 英文缩写里的撇号不是引号开头。
    if (char === "'" && /[A-Za-z]/u.test(folded[index - 1] ?? '') && /[A-Za-z]/u.test(folded[index + 1] ?? '')) {
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      current += char;
      quote = char;
      continue;
    }
    if (/\s/u.test(char) || separators.has(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** 盘符冒号：前一个字符是单个字母，再往前不是字母、数字或路径字符（设计 §5.2）。 */
function isDriveColon(text, index) {
  const char = text[index];
  if (char !== ':' && char !== '：') return false;
  if (!/[A-Za-z]/u.test(text[index - 1] ?? '')) return false;
  return index === 1 || !/[A-Za-z0-9_\-.]/u.test(text[index - 2] ?? '');
}

/** 括号里是否只是一句限缩/否定补充，而不是路径、ACL 标志或说明性括注。 */
function isParenClause(content) {
  const text = foldQuotes(content).trim();
  if (text.length === 0) return false;
  const negated = /(?:不要|别|禁止|无需|不用|不许|不准|不得|先别|暂不|暂缓|no|not|without|never|do not|don't|avoid|refrain\s+from)/iu.test(text);
  const limited = /(?:递归|继承|子目录|下级|子项|子树|变量|包装|默认|权限|文件|自己|手动|recurs|inherit|subdirector|variables?|wrappers?|permissions?|default|yourself)/iu.test(text);
  if (!negated || !limited) return false;
  // 括注里还夹着路径、主体、权限值或“literal path”等说明时，整段不是单纯限缩；
  // 只把「（不要递归）」「(no recursion, no inheritance flags)」这类独立补充拆出来。
  const residual = stripScopeOnlyNegations(text).replace(/[\s,，、.;:：]/gu, '');
  return residual === '' || /^(?:也?flags?|也?标志)$/u.test(residual);
}

/** 分句范围（保留原文位置）：用于去掉含否定标记的分句而保留其余原文。 */
function clauseRanges(sentence) {
  const ranges = [];
  const text = foldQuotes(sentence);
  let start = 0;
  const push = (from, to) => {
    if (to > from && text.slice(from, to).trim().length > 0) ranges.push({ text: text.slice(from, to), start: from, end: to });
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '（') {
      // 成对括号里的限缩补充是独立分句；`(OI)(CI)F` 与路径/说明性括注不切。
      const closeChar = char === '(' ? ')' : '）';
      let close = index + 1;
      let depth = 1;
      while (close < text.length && depth > 0) {
        if (text[close] === char) depth += 1;
        else if (text[close] === closeChar) depth -= 1;
        close += 1;
      }
      if (depth === 0) {
        const content = text.slice(index + 1, close - 1);
        if (isParenClause(content)) {
          push(start, index);
          push(index + 1, close - 1);
          start = close;
          index = close - 1;
          continue;
        }
      }
    }
    const boundary = char === '，' || char === '、' || char === ',' || char === ':' || char === '：';
    if (!boundary) continue;
    if (isDriveColon(text, index)) continue;
    push(start, index);
    start = index + 1;
  }
  push(start, text.length);
  return ranges;
}

/** 去掉撤销分句，其余原文保持不变（值里的冒号不会被拆掉）。状态分句保留。 */
function stripNegatedClauses(sentence) {
  const text = foldQuotes(sentence);
  const clauses = sentenceClauses(sentence);
  let out = '';
  let cursor = 0;
  for (const clause of clauses) {
    // 条件指令、撤销、限缩与状态分句都不能作为确切命令的授权原文。
    if (clause.kind === 'normal') continue;
    out += text.slice(cursor, clause.start);
    cursor = clause.end;
  }
  out += text.slice(cursor);
  return out.replace(/\s+/gu, ' ').trim();
}

/** 语句边界：引号外的分号、换行、与号、竖线（与 policy 的拆句口径一致）。 */
function splitSentencesOfLine(line) {
  const text = foldQuotes(line);
  const out = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== '') {
      current += char;
      if (char === quote) quote = '';
      continue;
    }
    // 英文缩写里的撇号不是引号开头。
    if (char === "'" && /[A-Za-z]/u.test(text[index - 1] ?? '') && /[A-Za-z]/u.test(text[index + 1] ?? '')) {
      current += char;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '\n' || char === ';' || char === '&' || char === '|') {
      if (current.trim().length > 0) out.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) out.push(current.trim());
  return out;
}

/** 英文句点是否句界：后面是空白、行尾、引号或大写字母时才断句（`PLAN.md` 与 `1.2` 不断，这一情形）。 */
function isEnglishSentencePeriod(text, index) {
  const next = text[index + 1] ?? '';
  if (next === '') return true;
  if (/\s/u.test(next)) return true;
  if (/[A-Z"'([]/u.test(next)) return true;
  return false;
}

/** 句子：一行里由句号、问号、感叹号、分号分开的一段；分句再按逗号、顿号、冒号分开。 */
function splitSentenceParts(line) {
  const sentences = [];
  const text = foldQuotes(line);
  let current = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== '') {
      current += char;
      if (char === quote) quote = '';
      continue;
    }
    // 英文缩写里的撇号不是引号开头（`Don't`、`doesn't`），否则后半句会被吞进“引号”。
    if (char === "'" && /[A-Za-z]/u.test(text[index - 1] ?? '') && /[A-Za-z]/u.test(text[index + 1] ?? '')) {
      current += char;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    const boundary = '。！？!?；;'.includes(char) || (char === '.' && isEnglishSentencePeriod(text, index));
    if (boundary) {
      if (current.trim().length > 0) sentences.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) sentences.push(current.trim());
  return sentences;
}

/** 分句边界；盘符后紧跟单个字母的冒号不算（设计 §5.2），成对限缩括注单独成句。 */
function splitClauses(sentence) {
  return clauseRanges(sentence).map((range) => range.text.trim()).filter((text) => text.length > 0);
}

/** 英文词或短语的整词匹配（前后不是字母）。 */
function hasEnglishMarker(text, marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  // 英文说法的前后不能是字母或数字；`D:\Q\s1no` 这类目录名里的 no 不是否定词。
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'u').test(text);
}

/** 某个动作词最早出现的位置；英文按整词、大小写不敏感，中文按子串。 */
function firstActionIndex(text, markers) {
  const lowered = text.toLowerCase();
  let first = -1;
  for (const marker of markers) {
    let index = -1;
    if (/^[a-z-]+$/u.test(marker)) {
      const escaped = marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const match = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'u').exec(lowered);
      if (match !== null) index = match.index;
    } else {
      index = text.indexOf(marker);
    }
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  return first;
}

/** 执行环境或过程的拒绝，不是用户撤销；只去掉这些封闭短语，其余「拒绝」仍按撤销处理。
 *  「系统拒绝访问」是状态，「系统拒绝授予」可能是撤销，因此主语后紧跟变更动词时不剔除。 */
const EXECUTION_REFUSAL_RE = /(?:沙箱|宿主|系统|平台|执行环境)(?:的)?拒绝(?!\s*(?:授予|给|赋予|加上|加|改|修改|设置|设成|设为|允许|开通|开放|打开|授权|访问|执行|运行|删除|移除|替换|启用|禁用|变更|对|任何|权限|该|这次|本次|此|takeown|icacls|cacls|chmod|chown|chgrp|setfacl|Set-Acl))(?!\s*[^，。；,;\n]{0,60}?的(?:权限|授权|访问|变更|修改|设置))|(?:请求|申请|命令|调用|操作)被(?:沙箱|宿主|系统|平台|审批)?拒绝/gu;

function stripExecutionRefusals(clause) {
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  const text = foldQuotes(clause).replace(EXECUTION_REFUSAL_RE, ' ');
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  return text;
}

/** 剔除执行环境拒绝后仍像权限动作的残余：不能归入 refusal，否则会吞掉设置或范围。 */
const PERMISSION_VALUE_RE = /(?:Users?|Everyone|Administrators?|SYSTEM|完全控制|完全访问|只读|读权限|写权限|执行权限|修改权限|可执行|可写|可读|读写|所有者|属组|owner|group|full\s+control|read[- ]only|read\s+(?:access|permission)|write\s+(?:access|permission)|execute|modify|继承|递归|子目录|下级|子项|子树|默认条目|inherit|recurs|subdirector|child\s+items?|new\s+files?|(?:^|[^a-z0-9])(?:rwx|rx|rw)(?:[^a-z0-9]|$))/iu;

/** 单字母掩码只有独立成段时才是权限值；路径末段 `D:\\Q\\proj\\x`、`/opt/x` 与扩展名 `f.txt` 都不算。 */
const PERMISSION_LETTER_RE = /([FMRWXD])(?![\w:./\\])/giu;
function hasPermissionValue(text) {
  if (PERMISSION_VALUE_RE.test(text)) return true;
  PERMISSION_LETTER_RE.lastIndex = 0;
  let match;
  while ((match = PERMISSION_LETTER_RE.exec(text)) !== null) {
    const index = match.index;
    const before = index > 0 ? text[index - 1] : '';
    if (before !== '' && /[A-Za-z0-9._-]/u.test(before)) continue;
    if (before === '\\' || before === '/') continue;
    if (before === ':' && /(?:^|[\\/])[A-Za-z]:$/u.test(text.slice(0, index))) continue;
    PERMISSION_LETTER_RE.lastIndex = 0;
    return true;
  }
  PERMISSION_LETTER_RE.lastIndex = 0;
  return false;
}

/** 受让主体或权限级别（不含递归/继承/子目录这类纯范围词）。 */
function hasSettingOrSubject(text) {
  return /(?:Users?|Everyone|Administrators?|SYSTEM|完全控制|完全访问|只读|读权限|写权限|执行权限|修改权限|所有者|属组|full\s+control|read[- ]only|read\s+(?:access|permission)|write\s+(?:access|permission)|execute|modify|owner|group)/iu.test(text);
}

/** 残句里还有撤销/停止/推迟说法时不能归 refusal。 */
function hasUndoOrStop(text) {
  const undoText = text.replace(/拒绝项/gu, ' ')
    .replace(/要不要|需不需要|能不能|能否|是否|否则|不得已|未来|未命名|未知|与否|不否认|不否定/gu, ' ');
  const lowered = undoText.toLowerCase();
  for (const marker of ZH_UNDO) {
    if (marker === '拒绝') continue;
    if (undoText.includes(marker)) return true;
  }
  if (undoText.includes('拒绝')) return true;
  for (const marker of EN_UNDO) {
    if (marker === 'no' || marker === 'not') {
      if (new RegExp(`(?:^|[^a-z0-9])${marker}(?:[^a-z0-9]|$)`, 'u').test(lowered)) return true;
      continue;
    }
    if (new RegExp(`(?:^|[^a-z0-9])${marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^a-z0-9]|$)`, 'u').test(lowered)) return true;
  }
  DEFERRAL_RE.lastIndex = 0;
  const deferred = DEFERRAL_RE.test(text);
  DEFERRAL_RE.lastIndex = 0;
  return deferred || STOP_INSTRUCTION_RE.test(undoText);
}

/** 动作带递归/继承特征时，同分句的范围否定仍算撤销线索，不因前面有执行环境拒绝而放行。 */
function hasScopeNegationConflict(text, change) {
  if (change?.recursive === true && /递归|子树|子目录|下级|子项|recurs|subdirector|subtree|child\s+items?/iu.test(text)) {
    SCOPE_NEGATION_ZH.lastIndex = 0;
    SCOPE_NEGATION_EN.lastIndex = 0;
    const hit = SCOPE_NEGATION_ZH.test(text) || SCOPE_NEGATION_EN.test(text);
    SCOPE_NEGATION_ZH.lastIndex = 0;
    SCOPE_NEGATION_EN.lastIndex = 0;
    if (hit) return true;
  }
  const inheritanceFeature = change?.inheritance === true
    || (Array.isArray(change?.settings) && change.settings.some((setting) => setting?.inheritance === true));
  if (inheritanceFeature && /继承|默认条目|default\s+entr(?:y|ies)|inherit/iu.test(text)) {
    SCOPE_NEGATION_ZH.lastIndex = 0;
    SCOPE_NEGATION_EN.lastIndex = 0;
    const hit = SCOPE_NEGATION_ZH.test(text) || SCOPE_NEGATION_EN.test(text);
    SCOPE_NEGATION_ZH.lastIndex = 0;
    SCOPE_NEGATION_EN.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

/** 分句里是否出现否定标记；`拒绝项` 是名词用法，不算。 */
function hasNegation(clause) {
  const text = stripExecutionRefusals(clause);
  // `要不要`、`需不需要` 是疑问，`未来` 是时间，不是否定；`能不能`、`能否`、`是否`、
  // `否则`、`不得已` 同样不算否定标记（设计 §5.2 表）。
  let rest = text.replace(/拒绝项/gu, '').replace(/要不要|需不需要|能不能|能否|是否|否则|不得已|未来|未命名|未知|与否|不否认|不否定/gu, '');
  // 表外的「不给/不打算给/我不会给/不批准给…」和「不给」同义，按否定处理；
  // 只匹配“不给”这一结构，避免把「不打算」单独当成对权限的否定。
  if (/不(?:会|打算|准备|批准|同意|肯|愿意|想)?给/u.test(rest)) return true;
  if (/不(?:授予|赋予|分配|开通|开放|提供|允许|同意)/u.test(rest)) return true;
  // 「给…完全控制不是越权」「…不是问题」里的否定评价不否定前面的授权；否定标记在
  // 变更动词之后且后接评价词时不算否定。反之「不是给…」的否定在变更动词之前，仍算。
  rest = rest.replace(/不是|并非/gu, (marker, offset, whole) => {
    const tail = whole.slice(offset + marker.length);
    // 只有后接评价词时才是对前面授权的评价，不是对权限本身的否定；
    // 「给…的不是完全控制」「…并不是完全控制」后接设置，仍按否定处理。
    if (/^[^，。；,;]{0,8}(?:越权|问题|错误|坏事|难事|过分|违规|异常|不可以|不行)/u.test(tail)) return '';
    return marker;
  });
  for (const marker of ZH_NEGATIONS) {
    if (rest.includes(marker)) return true;
  }
  const lowered = rest.toLowerCase();
  for (const marker of EN_NEGATIONS) {
    if (marker === "n't") {
      if (lowered.includes(marker)) return true;
      continue;
    }
    if (hasEnglishMarker(lowered, marker)) return true;
  }
  return false;
}

/** 分句里是否出现变更动词或权限程序（撤销分句判据）。 */
function hasChangeMarker(clause) {
  const text = foldQuotes(clause);
  const lowered = text.toLowerCase();
  for (const marker of CHANGE_MARKERS) {
    if (/^[a-z-]+$/u.test(marker)) {
      if (hasEnglishMarker(lowered, marker)) return true;
      continue;
    }
    if (text.includes(marker)) return true;
  }
  return false;
}

/** 现状说法的结构判断：否定只落在对象当前状态上，没有变更动词、受让主体或权限程序（设计 §5.2）。 */
const STATUS_STRUCTURAL_ZH = Object.freeze([
  /(?:无法|不能|不可|没法)(?:访问|写入|写|读取|读|执行|运行|修改|更改|控制|操作|进入)/u,
  /(?:没有|没|无|缺少)(?:[^，。；,;]{0,6}?)(?:完全控制|控制权|写权限|读权限|执行权限|修改权限|权限|访问|访问控制)/u,
  /(?:访问|写入|读取|执行|修改|控制)(?:被|遭)?(?:拒绝|禁止)/u,
  /拒绝(?:访问|写入|读取|执行|修改|控制)/u,
  /(?:写不进去|读不出来|写不进|读不出)/u,
  /(?:权限|访问)(?:不足|不够)/u,
  /现在(?:没有|不能|无法|不可)/u,
]);
const STATUS_STRUCTURAL_EN = Object.freeze([
  /(?:cannot|can't|can not|unable to|not able to)\s+(?:access|write|read|execute|run|modify|change|control)/u,
  /(?:doesn't|does not|don't|do not|did not)\s+(?:allow|permit)\s+(?:writes?|reads?|execution|access|modification)/u,
  /\bnot\s+(?:accessible|writable|readable|executable|permitted|allowed)\b/u,
  /\bno\s+(?:write|read|execute|access|modify)\s+permission/u,
  /\b(?:access|permission)\s+denied\b/u,
  /\bno\s+permission\b/u,
  /\b(?:doesn't|does not|don't|do not)\s+have\s+(?:write|read|execute|access|modify)/u,
]);

/** 分句里有要求停止的指令时，不算只否定现状（设计 §5.2 状态分句）。 */
const STOP_INSTRUCTION_RE = /(?:别再|不要|不许|不准|禁止|严禁|先别|暂不|暂缓|暂停|停止|取消|撤销|撤回|收回|作废|切勿|勿|莫|不允许|不同意|不得|不予|无需|无须|不用|不必|不需要|不授权)/u;

/** 疑问句不是撤销：`能不能`、`能否`、`是否`、`…吗` 等问法按普通分句处理。 */
const QUESTION_RE = /(?:能不能|会不会|能否|是否|可否|要不要|需不需要|是不是|为什么|怎么|如何|什么|哪(?:个|些)?|谁|吗|嘛)/u;

/** 分句里点名了对象，或用指代回指先前的对象。 */
function mentionsObjectWord(clause) {
  const text = foldQuotes(clause);
  return pathCandidates(text).length > 0
    || /它|该目录|该文件|该对象|这个目录|这个文件|其(?![他中余])|(?:\bthis\b|\bit\b|\bthese\b|\bthose\b)/iu.test(text);
}

/** 分句的否定只落在对象当前的状态上：没有变更动词与停止指令，只有现状说法。 */
function isStatusWordOnly(clause) {
  if (hasChangeMarker(clause)) return false;
  const text = foldQuotes(clause);
  if (STOP_INSTRUCTION_RE.test(text)) return false;
  const lowered = text.toLowerCase();
  if (STATUS_CLUES.some((clue) => (/^[a-z' -]+$/u.test(clue) ? hasEnglishMarker(lowered, clue) : text.includes(clue)))) return true;
  if (STATUS_STRUCTURAL_ZH.some((pattern) => pattern.test(text))) return true;
  return STATUS_STRUCTURAL_EN.some((pattern) => pattern.test(lowered));
}

/** 分句是否只是对现状的否定（只提供目标，不提供设置与范围）。 */
function isStatusClause(clause) {
  return mentionsObjectWord(clause) && isStatusWordOnly(clause);
}

/** 分句是不是问句。 */
function isQuestionClause(clause) {
  return QUESTION_RE.test(foldQuotes(clause));
}

/**
 * 只限定范围或委派方式的否定：否定的是递归、继承、子目录/下级/子项/子树，或交代“你本人不要直接执行”。
 * 它不是撤销授权，也不提供设置与范围（设计 §5.2 限缩分句）。
 */
const SCOPE_NEGATION_ZH = new RegExp(
  '(?:不要|别再|别|不许|不准|不得|禁止|严禁|切勿|勿|莫|无需|无须|不用|不必|不需要|先别|暂不|暂缓)(?:再)?'
  + '(?:递归到(?:子目录|下级|子项|子树)|递归|继承|改继承|修改继承|更改继承|动继承|碰继承|设继承|用继承|带继承|加继承|保留继承|传递继承|下放继承'
  + '|应用(?:到)?(?:子目录|下级|子项)|影响(?:到)?(?:子目录|下级|子项|子树)'
  + '|动(?:子目录|下级|子项|子树)|改(?:子目录|下级|子项|子树)|碰(?:子目录|下级|子项|子树)|管理?(?:子目录|下级|子项|子树)'
  + '|(?:加|添加|设置|使用)默认条目)'
  + '|不(?:递归|继承|改继承|修改继承|动继承|碰继承|设继承)'
  + '|(?:子目录|下级|子项|子树)(?:都|也)?(?:不要|别|不许|不准|不得|禁止|严禁|切勿)(?:再)?(?:动|改|碰|管|设|递归|继承)',
  'gu',
);
const SCOPE_NEGATION_EN = new RegExp(
  '\\b(?:no|without|never|not|non[-\\s]?)\\s*(?:any\\s+)?(?:recursion|recursive|recurse|inheritance|inheritable|inherit(?:ed|ing)?|subdirector(?:y|ies)|children|child\\s+items?)\\b'
  + '|\\b(?:do not|don\'t|does not|must not|avoid|refrain from)\\s+(?:change|touch|modify|alter|affect|apply|use|add|set)?\\s*'
  + '(?:recursion|recursive|recurse|inheritance|inheritable|inherit(?:ed|ing)?|subdirector(?:y|ies)|children|child\\s+items?)\\b'
  + '|\\b(?:no|without|never|do not|don\'t|does not|must not)\\s+(?:add\\s+)?default\\s+entr(?:y|ies)\\b'
  + '|\\b(?:do not|don\'t|does not|must not|need not|no need to)\\s+(?:run|execute|do)\\s+(?:it\\s+)?yourself\\b'
  + '|\\b(?:do not|don\'t|does not|must not)\\s+recurse\\b',
  'giu',
);
const DELEGATION_NEGATION_RE = /(?:(?:你|您)(?:本人|自己)(?:不要|别|不必|无需|不用)(?:直接)?(?:执行|运行|动手|操作)|(?:不要|别|不必|无需|不用)(?:自己|亲自)(?:直接)?(?:执行|运行|动手|操作))/gu;
const WRITING_NEGATION_ZH = new RegExp(
  '(?:不要|别|不许|不准|不得|禁止|严禁|切勿|勿|莫|无需|无须|不用|不必|不需要|先别|暂不)'
  + '(?:再)?(?:用|使用|写|加|带|通过|依靠|借助)?'
  + '(?:变量|环境变量|通配符|相对路径|包装命令|包装|cmd\\s*(?:/c)?|pwsh\\s*-Command|sudo|引号|别名|SID|SDDL)',
  'gu',
);
const WRITING_NEGATION_EN = new RegExp(
  '\\b(?:no|without|never|do not|don\'t|does not|must not|avoid|refrain from)\\s+'
  + '(?:use\\s+)?(?:variables?|environment variables?|wildcards?|relative\\s+paths?|wrappers?|wrapper\\s+commands?|'
  + 'cmd\\s*/c|pwsh\\s*-command|sudo|quotes?|aliases?|sids?|sddl)\\b',
  'giu',
);

function stripScopeOnlyNegations(clause) {
  const text = foldQuotes(clause)
    .replace(DELEGATION_NEGATION_RE, ' ')
    .replace(WRITING_NEGATION_ZH, ' ')
    .replace(WRITING_NEGATION_EN, ' ');
  DELEGATION_NEGATION_RE.lastIndex = 0;
  WRITING_NEGATION_ZH.lastIndex = 0;
  WRITING_NEGATION_EN.lastIndex = 0;
  return text.replace(SCOPE_NEGATION_ZH, ' ').replace(SCOPE_NEGATION_EN, ' ');
}

/** 残余文本是否只说明范围/委派方式，不含对象、设置或变更动作（限缩分句判据）。 */
function isLimitingClause(clause) {
  const base = stripExecutionRefusals(clause);
  const stripped = stripScopeOnlyNegations(base);
  if (stripped === base) return false;
  if (hasNegation(stripped) || hasChangeMarker(stripped)) return false;
  // 剔除范围短语后还剩「暂停」「取消」等独立停止/撤销说法时，不是单纯的范围限缩。
  if (hasUndoOrStop(stripped)) return false;
  if (hasSettingOrSubject(stripped)) return false;
  // 只留下范围连接词与标点时仍是限缩分句（「递归到子目录」去掉否定后剩「到子目录」）。
  if (/^[\s，。；、,.;:：到在于的及和与以及标志子目录下级子项子树递归继承默认条目]*$/u.test(stripped)) return true;
  if (pathCandidates(stripped).length > 0) return false;
  const lowered = stripped.toLowerCase();
  if (mentionsPermissionWord(lowered)) return false;
  return true;
}

/** 分句里是否出现执行环境拒绝（不要求后面有变更动词）。 */
function hasExecutionRefusalText(clause) {
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  const matched = EXECUTION_REFUSAL_RE.test(clause);
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  return matched;
}

/** 执行环境拒绝出现在变更动词之前时，这一句是条件指令，不是无条件授权。 */
function executionRefusalBeforeChange(clause) {
  const raw = foldQuotes(clause);
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  const match = EXECUTION_REFUSAL_RE.exec(raw);
  EXECUTION_REFUSAL_RE.lastIndex = 0;
  if (match === null) return false;
  // 取消继承、暂停等动作没有出现在 CHANGE_MARKERS 里，也要算“拒绝之后要做的事”。
  const firstAction = firstActionIndex(raw, ACTION_MARKERS);
  return firstAction >= 0 && match.index < firstAction;
}

/** 分句五类：normal 提供三项；status 只提供目标；refusal/limiting/revocation 不提供点名（设计 §5.2）。 */
function clauseKindOf(clause) {
  const base = stripExecutionRefusals(clause);
  if (isQuestionClause(base)) return 'normal';
  if (isLimitingClause(base)) return 'limiting';
  if (base !== foldQuotes(clause)) {
    // 残余里还有停止/撤销/推迟说法、权限值或范围词时不能归 refusal，否则会吞掉授权或撤销。
    if (hasUndoOrStop(base)) {
      if (isStatusClause(stripScopeOnlyNegations(base))) return 'status';
      if (!hasNegation(base)
        && !executionRefusalBeforeChange(clause)
        && /(?:删掉|删除|移除|去掉|取消)[^，。；,;]{0,40}(?:拒绝项|继承)/u.test(base)) return 'normal';
      return 'revocation';
    }
    // 「只给读权限」这类限缩说法必须先于 refusal 判断：单分句没有逗号时也要拦住前序宽授权。
    // 变更动词在拒绝之后：这是「若执行环境拒绝就做某事」的条件指令，不是无条件授权。
    // 限缩词不能在这里全局优先：正常授权里的「只读」「先给」也会带括号重试说明。
    if (executionRefusalBeforeChange(clause) && !hasNegation(base)) return 'refusal';
    if (!hasChangeMarker(base) && !hasNegation(base) && !hasPermissionValue(base)) return 'refusal';
  }
  if (/(?:取消|撤销|撤回|收回|作废|停止|禁止)[^，。；,;]{0,30}(?:授权|权限|给|授予|访问|修改|变更|完全控制|读写|执行)/u.test(base)) return 'revocation';
  // 含否定标记的分句绝不归无否定分句：限缩分句之外一律按状态或撤销处理（设计 §5.2）。
  if (!hasNegation(base)) return 'normal';
  if (isStatusClause(stripScopeOnlyNegations(base))) return 'status';
  return 'revocation';
}

/** 一句里各分句的原文、类别与位置，供三维覆盖与撤销子类使用。 */
/** 「给…读取权限并不是完全控制」里否定词之前的设置前缀；否定词后必须紧跟设置说法。 */
function negatedSettingPrefix(clause) {
  const match = /不是|并非/u.exec(clause);
  if (match === null) return '';
  const before = clause.slice(0, match.index);
  const after = clause.slice(match.index + match[0].length);
  if (!/(?:权限|控制|访问|读取|读|写入|写|执行|full|read|write|execute)/iu.test(before)) return '';
  return /^\s*(?:完全控制|完全访问|读取|读权限|读取权限|写权限|写入|执行权限|执行|访问权限|普通权限|full\s+control|read|write|execute)/iu.test(after)
    ? before
    : '';
}

function sentenceClauses(sentence) {
  return markStatusFragments(clausesWithKinds(sentence));
}

/**
 * 现状描述被逗号拆开时，后半句沿用同句前一分句点出的对象：「…写不进去，不能写」里的
 * 「不能写」只描述现状，不是撤销。沿用的条件与状态分句相同——没有变更动词与停止指令，
 * 只有现状说法，自身没有点名任何对象。
 */
function markStatusFragments(clauses) {
  let carriesObject = false;
  return clauses.map((clause) => {
    const namesObject = mentionsObjectWord(clause.text);
    if (clause.kind === 'revocation' && carriesObject && !namesObject && isStatusWordOnly(clause.text)) {
      return { ...clause, kind: 'status' };
    }
    carriesObject = namesObject;
    return clause;
  });
}

function clausesWithKinds(sentence) {
  let clauses = clauseRanges(sentence).map((range) => ({ text: range.text, kind: clauseKindOf(range.text), start: range.start, end: range.end }));
  // 「不是给…而是只给…」「不是给…，只给…」是纠正句：被否定的前半句仍点出对象，
  // 后半句给出替代设置。前半句只提供目标、不提供设置，也不当作撤销线索，避免后半句
  // 省略对象时误拒；没有替代说的单纯否定（「不要给…」）仍按撤销处理。
  const negativeIndex = clauses.findIndex((clause) => /(?:不是|并非|别给|不给)/u.test(clause.text));
  const negativeClause = negativeIndex >= 0 ? clauses[negativeIndex] : null;
  const structuralNegative = negativeClause !== null
    && /(?:别给|不给)/u.test(negativeClause.text)
    && !/(?:不是|并非)/u.test(negativeClause.text);
  const hasAlternative = negativeIndex >= 0 && (
    /而是/u.test(sentence)
    || clauses.some((clause) => negatedSettingPrefix(clause.text).length > 0)
    || clauses.slice(negativeIndex + 1).some((clause) => clause.kind === 'normal'
      && (structuralNegative
        ? /(?:只给|只读|只写|只执行|读取|写入|普通权限|够了|即可|换成)/u.test(clause.text)
        : /(?:只给|只读|只写|只执行|读取|写入|执行|完全控制|普通权限|够了|即可|换成)/u.test(clause.text)))
  );
  if (hasAlternative) {
    clauses = clauses.map((clause) => (
      clause.kind !== 'normal' && /(?:不是|并非|别给|不给)/u.test(clause.text)
        ? { ...clause, kind: 'status' }
        : clause
    ));
  }
  // 逗号把「若沙箱拒绝…，给…」拆成分句时，整句仍是条件指令：拒绝在前、变更动词在后，
  // 后半句不能把设置或范围补成无条件授权。
  const refusalClauses = clauses.filter((clause) => hasExecutionRefusalText(clause.text));
  const statusOnlyRefusal = refusalClauses.length > 0 && refusalClauses.every((clause) => clause.kind === 'status');
  if (clauses.length > 1 && executionRefusalBeforeChange(sentence) && !statusOnlyRefusal) {
    // 只把本来会提供设置/范围的无否定分句收成 refusal；已有撤销词、限缩与状态分句保留原类别，
    // 其中带停止/推迟词的 normal 分句按撤销处理，不能因整句条件化而放行。
    return clauses.map((clause) => {
      if (clause.kind !== 'normal') return clause;
      const base = stripExecutionRefusals(clause.text);
      if (hasUndoOrStop(base)) return { ...clause, kind: 'revocation' };
      // 「只给读权限」这类限缩说法不能因整句条件化被收成 refusal，否则自由文本答复的限缩核对会被跳过。
      if (hasLimitingClue(base)) return { ...clause, kind: 'limiting' };
      return { ...clause, kind: 'refusal' };
    });
  }
  return clauses;
}

/** 把分句按类别拼回一段文本（只用于设置、范围与距离的比较）。 */
function clausesTextOf(clauses, kinds) {
  return clauses.filter((clause) => kinds.includes(clause.kind)).map((clause) => clause.text).join('，');
}

/** 对未发生事项的推迟说法；只有满足两种封闭写法时才不是撤销线索。 */
const DEFERRAL_RE = /先不(?:管|说|提|讨论|考虑|研究)|先放着|先放一放|(?:之后|以后|将来|回头|晚点|过几天|到时候)再说|再说吧|再说/gu;
const FUTURE_QUESTION_RE = /(?:要不要|需不需要|是否要|会不会|能不能|可不可以)/u;
const FUTURE_TIME_RE = /(?:未来|以后|将来)/u;
const DEFERRAL_OTHER_NEGATION_RE = /(?:不给|不再|不(?:要|用|必|需|应|允许|同意|行|能|可|得)|别(?:再|给|改|动|碰|用|把|让|去|运行|执行|设置|授予|加)|勿|莫|未|没|禁止|严禁|切勿|取消|撤销|撤回|停止|暂停|暂缓|搁置|拒绝|无需|无须)/u;

/**
 * 只推迟递归或继承：权限词被「子目录/下级/子项/继承/递归」限定，且动作没有对应的范围特征。
 * 动作带 `/T` 或继承标志时，被推迟的正是本次范围，仍按撤销线索处理。
 */
function scopeDeferralOnly(text, change, platform) {
  if (!DEFERRAL_RE.test(text)) return false;
  DEFERRAL_RE.lastIndex = 0;
  if (!/(?:递归|继承|子目录|下级|子项)/u.test(text)) return false;
  if (pathMentions(text, platform).length > 0) return false;
  // 「子目录权限和整个权限范围先不管」里仍有一个不带限定的权限词，不能只凭前一个限定词放行。
  const qualified = /(?:子目录|下级|子项|继承|递归)[^，。；,;权限]{0,8}权限|权限[^，。；,;权限]{0,8}(?:子目录|下级|子项|继承|递归)/gu;
  const remainder = text.replace(qualified, '');
  if (mentionsPermissionWord(remainder)) return false;
  const feature = (change?.recursive === true && /递归|子树|子目录|下级|子项/u.test(text))
    || (change?.inheritance === true && /继承/u.test(text));
  return feature !== true;
}

/** 问未来：疑问写法加未来时间词，不涉及本对象与本次设置，且除推迟词外没有别的否定。 */
function futureQuestionDeferral(text, change, objectAbs, platform, questionReply) {
  if (questionReply === true) return false;
  if (!FUTURE_QUESTION_RE.test(text) || !FUTURE_TIME_RE.test(text)) return false;
  if (change?.recursive === true && /递归|子树|子目录|下级|子项/u.test(text)) return false;
  if (change?.inheritance === true && /继承/u.test(text)) return false;
  const rest = text.replace(DEFERRAL_RE, '').replace(FUTURE_QUESTION_RE, '').replace(FUTURE_TIME_RE, '');
  DEFERRAL_RE.lastIndex = 0;
  if (DEFERRAL_OTHER_NEGATION_RE.test(rest)) return false;
  if (change !== undefined && settingMentioned(change, text, platform)) return false;
  const paths = pathMentions(text, platform);
  if (objectAbs !== undefined && objectAbs !== null && objectAbs.length > 0) {
    if (paths.some((item) => pathsRelated(item.path, objectAbs, platform))) return false;
  } else if (paths.length > 0) return false;
  return true;
}

/** 分句里是否提到本次动作的任何设置（不看主体、类别限定与三维覆盖，只用于推迟判定）。 */
function settingMentioned(change, sentence, platform) {
  if (change === null || change === undefined || !Array.isArray(change.settings)) return false;
  const coveredLevels = levelCoverageOf(sentence);
  for (const setting of change.settings) {
    if (setting === null || typeof setting !== 'object') continue;
    if (setting.kind === 'opaque') {
      if (opaqueSettingCovered(setting, sentence, change, platform)) return true;
      continue;
    }
    if (setting.kind === 'owner' || setting.kind === 'group') {
      if (ownerSettingCovered(setting, sentence, platform)) return true;
      continue;
    }
    const forms = technicalFormsOf(setting);
    const matched = setting.kind === 'grant'
      ? forms.some((form) => valueTokensMatch(sentence, form, platform))
      : forms.some((form) => technicalValueIn(sentence, form, platform));
    if (matched) return true;
    const classes = classesOfSetting(setting);
    if (classes.length > 0 && classes.every((name) => coveredLevels.has(name))) return true;
  }
  return false;
}

/** 撤销线索。`拒绝访问`、`拒绝项` 不算；只限定递归、继承或委派方式的否定先剔除。 */
function hasUndoClue(clause, context = {}) {
  const base = stripExecutionRefusals(clause);
  if (isLimitingClause(base)) {
    const original = base;
    // 动作真的触及被限定的范围时，这句限缩与本次动作冲突，按撤销线索处理；
    // 动作没有该范围特征时，它只是限定，不构成撤销。
    return (context.change?.recursive === true && /递归|子树|子目录|下级|子项/u.test(original))
      || (context.change?.inheritance === true && /继承|默认条目/u.test(original))
      || (context.change?.recursive === true && /subdirector|recurs|subtree|child\s+items?/iu.test(original))
      || (context.change?.inheritance === true && /inherit|default\s+entr(?:y|ies)/iu.test(original));
  }
  // 动作真的带有被否定的范围特征时，不能把「不要递归/不要改继承」先剔掉。
  if (hasScopeNegationConflict(base, context.change)) return true;
  // 剔除范围/委派/写法否定后，若残余仍有对象、受让主体、设置或独立变更动作，说明这句不是单纯限缩，
  // 必须回退到原文再查撤销线索（同分句保护）。
  const scopeStripped = stripScopeOnlyNegations(base);
  const residualUnsafe = hasChangeMarker(scopeStripped)
    || pathCandidates(scopeStripped).length > 0
    || hasSettingOrSubject(scopeStripped)
    || /permissions?|权限/iu.test(scopeStripped);
  // 「沙箱拒绝」「请求被拒绝」是执行环境的拒绝，不是用户撤销；真撤销里的「拒绝」仍保留。
  const text = (residualUnsafe ? base : scopeStripped).replace(/拒绝访问|拒绝项/gu, '');
  let cleaned = text;
  if (DEFERRAL_RE.test(text)) {
    DEFERRAL_RE.lastIndex = 0;
    const futureExempt = futureQuestionDeferral(text, context.change, context.objectAbsolute, context.platform, context.questionReply);
    if (!futureExempt && !scopeDeferralOnly(text, context.change, context.platform)) return true;
    cleaned = text.replace(DEFERRAL_RE, '');
  }
  DEFERRAL_RE.lastIndex = 0;
  // 非推迟的问句（「要不要给…」）里的否定不是撤销；该情形的第一句。
  cleaned = cleaned.replace(/要不要|需不需要|未来|是否要|是否|能不能|能否|会不会|与否|未知|不否认|不否定|否则|不得已/gu, '');
  // “别重置／不要恢复默认”不是通用否定词表里的项，但对本次结构性子命令是明确撤销。
  if (/(?:别|不要|不用|停止|取消|禁止)[^，。；,;]{0,8}(?:重置|恢复默认|还原|重设)/u.test(cleaned)) return true;
  // 恢复原样/回滚/还原类撤回：只在同句指向权限、本次对象或明确还原状态时算撤销。
  if (hasRestoreCue(cleaned, context)) return true;
  for (const marker of ZH_UNDO) {
    if (marker === '拒绝') continue;
    if (cleaned.includes(marker)) return true;
  }
  if (cleaned.includes('拒绝')) return true;
  const lowered = cleaned.toLowerCase();
  for (const marker of EN_UNDO) {
    if (marker === 'no' || marker === 'not') {
      if (new RegExp(`(?:^|[^a-z0-9])${marker}(?:[^a-z0-9]|$)`, 'u').test(lowered)) return true;
      continue;
    }
    if (new RegExp(`(?:^|[^a-z0-9])${marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^a-z0-9]|$)`, 'u').test(lowered)) return true;
  }
  return false;
}

/** 是否 Windows 平台（大小写与分隔符不敏感）。 */
function windowsPlatform(platform) {
  return platform === 'win32' || platform === 'windows';
}

/** 路径归一：Windows 不区分大小写、`/` 与 `\` 相同；尾随分隔符不影响比较。 */
function normalizePathText(text, platform) {
  let value = trimToken(String(text).trim());
  if (windowsPlatform(platform)) {
    value = value.replace(/\//gu, '\\').toLowerCase();
    value = value.replace(/\\+$/u, '');
  } else {
    value = value.replace(/\/+$/u, '');
  }
  return value;
}

/** 分隔符。 */
function pathSeparator(platform) {
  return windowsPlatform(platform) ? '\\' : '/';
}

/** 两条路径是否同一条或其祖先/后代关系（按平台归一；相对写法不在此解析）。 */
function pathsRelated(left, right, platform) {
  const a = normalizePathText(left, platform);
  const b = normalizePathText(right, platform);
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  const separator = pathSeparator(platform);
  return a.startsWith(`${b}${separator}`) || b.startsWith(`${a}${separator}`);
}

/** 这个写法是不是绝对路径。 */
function isAbsolutePath(text) {
  const value = trimToken(text);
  return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\/u.test(value) || /^\//u.test(value);
}

/** 提取完整路径。引号内不以空格或标点截短；未加引号时只有明确的语句成分能紧跟路径。 */
function pathCandidates(text, { restriction = false } = {}) {
  const candidates = [];
  const source = foldQuotes(text);
  const pattern = /[A-Za-z]:[\\/]|\\\\|\.{0,2}[\\/]/gu;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const start = match.index;
    const before = source[start - 1] ?? '';
    if (/[A-Za-z0-9_+\-\\/.]/u.test(before)) continue;
    const quoted = before === '"' || before === "'";
    let end = pattern.lastIndex;
    if (quoted) {
      const close = source.indexOf(before, end);
      if (close < 0) break;
      end = close;
    } else {
      const rest = source.slice(end);
      // “的”仅在后面是权限成分时作连接词，不能把“项目的备份”截成“项目”。
      const boundary = rest.search(/\s|["'\x60<>|,;，。；：、！？（）]|的(?=(?:所有者|属主|属组|所有权|权限|访问控制)(?:改成|设为|设成|改为|重置|恢复|\s))|(?:设为|设成|改为|改成|授予|赋予|加上|的权限|的访问|及其|及子目录|权限恢复)/u);
      end += boundary < 0 ? rest.length : boundary;
      if (source[end - 1] === '的' && end > start + match[0].length + 1) {
        const subject = /^\s+[^\s/\\，。；;]+?\s*[:：]?\s+([^，。；;]+)/u.exec(source.slice(end));
        if (subject && (mentionsPermissionReference(subject[1]) || LEVEL_PHRASES.some((level) => level.zh.some((term) => subject[1].startsWith(term))))) end -= 1;
      }
      while (end > start + 1 && '.,;:!?'.includes(source[end - 1])) end -= 1;
      // 只在检查限制时取紧接路径的完整谓语。不能用这种推断给较短的目录建立许可。
      if (restriction) {
        const token = source.slice(start, end);
        const stop = token.search(/(?:先|暂时|暂|请|也|都)?(?:别|不要|不许|不得|不准|禁止|停止|暂停|暂缓|无需|不用)(?:再|继续)?(?:动|改动|改|修改|碰|操作|执行|授权|授予|设置|变更|处理)?(?:其|的)?(?:权限|访问权限|访问控制)?(?:了|吧)?$/u);
        const suffix = stop >= 0 ? stop : oneTimeSuffix(token);
        if (suffix > match[0].length) end = start + suffix;
      }
    }
    const raw = source.slice(start, end);
    candidates.push({ raw, start, end });
    pattern.lastIndex = Math.max(pattern.lastIndex, end);
  }
  return candidates;
}

/** 对象的绝对化：相对对象用执行目录解析；执行目录未知返回 `null`。 */
function absoluteObjectOf(objectText, execCwd, platform) {
  if (isAbsolutePath(objectText)) return normalizePathText(objectText, platform);
  if (typeof execCwd !== 'string' || execCwd.length === 0) return null;
  const separator = pathSeparator(platform);
  let base = normalizePathText(execCwd, platform);
  const rest = trimToken(objectText).replace(/^[\\/]+/u, '');
  const parts = rest.split(/[\\/]+/u).filter((part) => part.length > 0);
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      const index = base.lastIndexOf(separator);
      if (index > 0) base = base.slice(0, index);
      continue;
    }
    base = base.length > 0 ? `${base}${separator}${part}` : part;
  }
  return base;
}

/** 文本里出现某个路径样 token 的哪些写法（对象自身或祖先），返回同句可用的匹配。 */
function pathMentions(text, platform, options) {
  const out = [];
  for (const candidate of pathCandidates(text, options)) {
    out.push({ path: normalizePathText(candidate.raw, platform), start: candidate.start, end: candidate.end });
  }
  return out;
}

/** 相对写法按设计 §5.2 的三个条件解析：长度不小于 2、不只由点组成、紧前与紧后是分界。 */
function relativePathMentions(sentence, platform, sessionCwd) {
  if (typeof sessionCwd !== 'string' || sessionCwd.length === 0) return [];
  const mentions = [];
  const text = foldQuotes(sentence);
  const absolute = pathCandidates(sentence).filter((item) => isAbsolutePath(item.raw));
  // 汉字与中文标点同样是边界：`给build加上` 里的 `build` 是一个相对写法。
  const pattern = /[^\s"'`()\[\]<>|,;，。；：、！？\u3000-\u303F\u4E00-\u9FFF\uFF01-\uFF65]+/gu;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (absolute.some((item) => match.index >= item.start && match.index < item.end)) continue;
    const raw = match[0];
    const token = trimToken(raw).replace(/[.,;:!?]+$/u, '');
    if (token.length < 2) continue;
    if (/^\.+$/u.test(token)) continue;
    if (isAbsolutePath(token)) continue;
    const before = text[match.index - 1] ?? '';
    const after = text[match.index + raw.length] ?? '';
    if (/[A-Za-z0-9_\\/.]/u.test(before) || /[A-Za-z0-9_\\/.]/u.test(after)) continue;
    if (!/[\\/]|^[\w.-]+$/u.test(token)) continue;
    const resolved = absoluteObjectOf(token, sessionCwd, platform);
    if (resolved === null) continue;
    mentions.push({ path: resolved, self: resolved, start: match.index, end: match.index + raw.length });
  }
  return mentions;
}

/** 在一个句子文本里找到对象或祖先的写法；相对写法只按设计 §5.2 的三个条件解析。 */
function targetMentionsInSentence(sentence, objectAbs, platform, sessionCwd) {
  const mentions = [];
  // 无引号的带空格路径只有整段相符才是点名；其余路径一律按完整词元比较。
  if (/\s/u.test(objectAbs)) {
    const haystack = windowsPlatform(platform) ? foldQuotes(sentence).replace(/\//gu, '\\').toLowerCase() : foldQuotes(sentence);
    for (const item of pathCandidates(sentence)) {
      if (!haystack.startsWith(objectAbs, item.start)) continue;
      const end = item.start + objectAbs.length;
      if (item.end > end || (end < sentence.length && !/[\s"'\x60，。；：、！？,;()（）]/u.test(sentence[end]))) continue;
      mentions.push({ path: objectAbs, self: true, start: item.start, end });
    }
  }
  for (const item of pathMentions(sentence, platform)) {
    if (item.path === objectAbs) {
      mentions.push({ path: item.path, self: true, start: item.start, end: item.end });
      continue;
    }
    const separator = pathSeparator(platform);
    if (objectAbs.startsWith(`${item.path}${separator}`)) {
      mentions.push({ path: item.path, self: false, start: item.start, end: item.end });
    }
  }
  for (const item of relativePathMentions(sentence, platform, sessionCwd)) {
    if (item.path === objectAbs) mentions.push({ path: item.path, self: true, start: item.start, end: item.end });
    else {
      const separator = pathSeparator(platform);
      if (objectAbs.startsWith(`${item.path}${separator}`)) mentions.push({ path: item.path, self: false, start: item.start, end: item.end });
    }
  }
  return mentions;
}

/** 字符距离（折叠后文本的下标差）。 */
function withinDistance(start, end, anchorStart, anchorEnd) {
  if (end <= anchorStart) return anchorStart - end <= DIMENSION_DISTANCE;
  if (start >= anchorEnd) return start - anchorEnd <= DIMENSION_DISTANCE;
  return true;
}

/** 中文/英文说法在句子里的位置；返回命中片段的范围。英文说法不区分大小写（设计 §5.2）。 */
function phraseSpans(sentence, phrases, { english = true } = {}) {
  const spans = [];
  const text = foldQuotes(sentence);
  for (const phrase of phrases) {
    // 英文说法可能含空格（`full control`、`write access`），整段按 ASCII 处理并做大小写不敏感匹配。
    const isAscii = /^[\x20-\x7E]+$/u.test(phrase);
    if (isAscii && english) {
      const pattern = new RegExp(`(?:^|[^A-Za-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^A-Za-z0-9]|$)`, 'giu');
      let match;
      while ((match = pattern.exec(text)) !== null) {
        spans.push({ phrase, start: match.index, end: match.index + match[0].length });
      }
    } else {
      let index = text.indexOf(phrase);
      while (index !== -1) {
        spans.push({ phrase, start: index, end: index + phrase.length });
        index = text.indexOf(phrase, index + phrase.length);
      }
    }
  }
  return spans;
}

/** 一个值在文本里的全部完整出现；边界规则、大小写与模式字前导零都与 `technicalValueIn` 一致。 */
function valueSpans(text, value, platform) {
  const needle = foldQuotes(String(value ?? '').trim());
  const spans = [];
  if (needle.length === 0) return spans;
  const haystack = foldQuotes(text);
  const comparable = windowsPlatform(platform) ? haystack.toLowerCase() : haystack;
  const target = windowsPlatform(platform) ? needle.toLowerCase() : needle;
  const bounded = (char) => char === '' || !/[A-Za-z0-9_\\/.]/u.test(char);
  let index = comparable.indexOf(target);
  while (index !== -1) {
    if (bounded(comparable[index - 1] ?? '') && bounded(comparable[index + target.length] ?? '')) {
      spans.push({ start: index, end: index + target.length });
    }
    index = comparable.indexOf(target, index + target.length);
  }
  if (/^\d{3,6}$/u.test(target)) {
    const wanted = Number.parseInt(target, 10);
    let cursor = 0;
    for (const token of tokenize(haystack)) {
      const at = haystack.indexOf(token, cursor);
      if (at === -1) continue;
      cursor = at + token.length;
      const digits = token.replace(/^0+/u, '');
      if (/^\d{3,6}$/u.test(digits) && Number.parseInt(digits, 10) === wanted) spans.push({ start: at, end: at + token.length });
    }
  }
  return spans;
}

/** 正则在文本里的全部命中片段。每次调用新建正则，不保留上一次的匹配位置。 */
function wordSpans(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
}

/** 递归说法在文本里的位置：范围词、与数量词连用的位置词、递归开关。 */
function recursivePhraseSpans(text) {
  const spans = phraseSpans(text, [...RANGE_WORDS.recursive.zh, ...RANGE_WORDS.recursive.en]);
  const positional = [...phraseSpans(text, POSITIONAL_WORDS.zh), ...phraseSpans(text, POSITIONAL_WORDS.en)];
  if (positional.length > 0
    && (/(?:都|所有|全部|每个|每一|各个)/u.test(text)
      || /(?:^|[^A-Za-z0-9])(?:all|every|each|everything)(?:[^A-Za-z0-9]|$)/iu.test(text))) {
    spans.push(...positional);
  }
  for (const pattern of [/(?:^|\s)\/[tr](?:\s|$)/giu, /(?:^|\s)-R(?:\s|$)/gu, /--recursive/giu]) {
    spans.push(...wordSpans(text, pattern));
  }
  return spans;
}

/** 继承说法在文本里的位置：范围词、继承标志与默认条目开关。 */
function inheritancePhraseSpans(text) {
  const spans = phraseSpans(text, [...RANGE_WORDS.inheritance.zh, ...RANGE_WORDS.inheritance.en]);
  for (const pattern of [/\((?:OI|CI|IO|NP)\)/giu, /\bsetfacl\b[^;|]*\s(?:-d|--default)(?:\s|$)/giu, /(?:^|\s)d:(?![\\/])/giu]) {
    spans.push(...wordSpans(text, pattern));
  }
  return spans;
}

/** 级别说法在文本里的位置，按它覆盖的位类归组；“修改”只记出现位置，是否成立仍由级别判定负责。 */
function levelClassSpans(text) {
  const byClass = new Map();
  const add = (name, spans) => {
    if (spans.length === 0) return;
    if (!byClass.has(name)) byClass.set(name, []);
    byClass.get(name).push(...spans);
  };
  for (const level of LEVEL_PHRASES) {
    if (level.modify === true) continue;
    const spans = [...phraseSpans(text, level.zh), ...phraseSpans(text, level.en)];
    for (const name of level.covers) add(name, spans);
  }
  const modifySpans = wordSpans(text, /修改|\bmodify\b/giu);
  add('modify', modifySpans);
  // 「修改」在授予语境成立时同时覆盖读写执行；证据分组按它实际覆盖的位类记位置，
  // 否则同一短语会被误当成只覆盖 modify，其他近处缺失组无法与远处的技术值区分。
  if (modifySpans.length > 0 && modifyLevelCovered(text)) {
    for (const name of LEVEL_PHRASES.find((level) => level.modify === true)?.covers ?? []) {
      if (name !== 'modify') add(name, modifySpans);
    }
  }
  return byClass;
}

/** 「修改」只有三种写法算级别说法：授予词之前、与其他级别并列、技术原样。 */
function modifyLevelCovered(sentence) {
  const text = foldQuotes(sentence);
  const lowered = text.toLowerCase();
  const occurrences = [];
  for (const match of text.matchAll(/修改/gu)) occurrences.push({ index: match.index, length: 2 });
  for (const match of lowered.matchAll(/\bmodify\b/gu)) occurrences.push({ index: match.index, length: match[0].length });
  const levelWords = '(?:读取|只读|读权限|可读|写入|写权限|可写|读写|执行|完全控制|read|write|execute|full control)';
  for (const occurrence of occurrences) {
    const after = text.slice(occurrence.index + occurrence.length);
    const grantPrefix = text.slice(Math.max(0, occurrence.index - 60), occurrence.index);
    // 「给 Users 修改权限」「Grant Users modify permissions」：只有授予词之后紧接
    // “修改权限/修改访问”或 “modify access/permissions”才算级别。
    if (/(?:授予|给予|赋予|开通|加上|给|allow|grant|give)[^，。；,;、]{0,40}$/iu.test(grantPrefix)
      && /^\s*(?:权限|访问|access|permissions?)/iu.test(after)) return true;
    // 与其他级别并列：「读取、修改」「读写与修改」「modify and read」。
    if (new RegExp(`(?:${levelWords})[\\s，、与和及,;；]*(?:修改|modify)`, 'iu').test(text)
      || new RegExp(`(?:修改|modify)[\\s，、与和及,;；]*(?:${levelWords})`, 'iu').test(text)) return true;
  }
  return false;
}

/** 级别说法覆盖哪些位类。 */
function levelCoverageOf(sentence) {
  const covered = new Set();
  for (const level of LEVEL_PHRASES) {
    if (level.modify === true) {
      if (modifyLevelCovered(sentence)) for (const name of level.covers) covered.add(name);
      continue;
    }
    const spans = [...phraseSpans(sentence, level.zh), ...phraseSpans(sentence, level.en)];
    if (spans.length > 0) for (const name of level.covers) covered.add(name);
  }
  return covered;
}

/** 值的技术原样在句子里出现（完整的值，不做子串匹配）。 */
function technicalValueIn(sentence, value, platform) {
  const needle = foldQuotes(String(value).trim());
  if (needle.length === 0) return false;
  const haystack = foldQuotes(sentence);
  const comparable = windowsPlatform(platform) ? haystack.toLowerCase() : haystack;
  const target = windowsPlatform(platform) ? needle.toLowerCase() : needle;
  let index = comparable.indexOf(target);
  while (index !== -1) {
    const before = comparable[index - 1] ?? '';
    const after = comparable[index + target.length] ?? '';
    const bounded = (char) => char === '' || !/[A-Za-z0-9_\\/.]/u.test(char);
    if (bounded(before) && bounded(after)) return true;
    index = comparable.indexOf(target, index + target.length);
  }
  // 模式字前导零不影响数值比较：`0755` 与 `755` 是同一个模式。
  if (/^\d{3,6}$/u.test(target)) {
    const wanted = Number.parseInt(target, 10);
    for (const token of tokenize(haystack)) {
      const digits = token.replace(/^0+/u, '');
      if (/^\d{3,6}$/u.test(digits) && Number.parseInt(digits, 10) === wanted) return true;
    }
  }
  return false;
}

/** 权限词类别：不是值，不能算确切设置。 */
function isCategoryWordOnly(value) {
  const text = foldQuotes(String(value).trim()).toLowerCase();
  return text.length === 0 || CATEGORY_WORDS.some((word) => text === word);
}

/** 从授予项掩码算位类（与 policy 的识别口径一致）。 */
function maskClassesOf(setting) {
  if (Array.isArray(setting.classes) && setting.classes.length > 0) {
    if (setting.classes.includes('full')) return ['full', 'read', 'write', 'execute', 'modify'];
    return setting.classes;
  }
  return ['read'];
}

/** 一个设置值需要的位类（chmod 模式字、子句、授予项、acl 条目）。 */
function classesOfSetting(setting) {
  if (setting.kind === 'grant' || setting.kind === 'acl-entry') return maskClassesOf(setting);
  if (setting.kind === 'mode') {
    const classes = [];
    if (setting.bits.includes('r')) classes.push('read');
    if (setting.bits.includes('x')) classes.push('execute');
    if (setting.bits.includes('w')) classes.push('read', 'write');
    // 八进制特权位（setuid／setgid／sticky）没有级别说法可以覆盖，只认技术原样。
    if (setting.hasSpecial === true || Number(setting.special ?? 0) !== 0 || setting.hasSticky === true) classes.push('special');
    return classes.length > 0 ? [...new Set(classes)] : [];
  }
  if (setting.kind === 'clause') {
    if (setting.reference !== undefined) return ['read', 'write', 'execute', 'modify'];
    const classes = [];
    if (setting.bits.includes('r')) classes.push('read');
    if (setting.bits.includes('x')) classes.push('execute');
    if (setting.bits.includes('w')) classes.push('read', 'write');
    if (setting.special.includes('s')) classes.push('full');
    return [...new Set(classes)];
  }
  return [];
}

/** 值的技术写法（一个值可能有多写法）；授予项比主体与掩码（继承标志属于范围维，不参与值比较）。 */
function technicalFormsOf(setting) {
  if (setting.kind === 'grant') {
    const maskWithoutFlags = String(setting.mask ?? '').replace(/\([^)]*\)/gu, '').trim();
    const bare = maskWithoutFlags.length > 0 ? `${setting.subject}:${maskWithoutFlags}` : setting.raw;
    return [setting.raw, bare].filter((value, index, all) => typeof value === 'string' && value.length > 0 && all.indexOf(value) === index);
  }
  if (setting.kind === 'mode') {
    const bare = setting.text.replace(/^0+/u, '') || '0';
    return [setting.text, bare];
  }
  if (setting.kind === 'clause' || setting.kind === 'acl-entry' || setting.kind === 'opaque') return [setting.raw].filter(Boolean);
  return [];
}

/** 授予项这一类值按 token 比较：继承标志不算值的一部分（属于范围维）。 */
function valueTokensMatch(sentence, form, platform) {
  if (technicalValueIn(sentence, form, platform)) return true;
  const normalize = (token) => {
    const stripped = trimToken(token).replace(/\([^)]*\)/gu, '');
    return windowsPlatform(platform) ? stripped.toLowerCase() : stripped;
  };
  const target = normalize(form);
  if (target.length === 0) return false;
  for (const token of tokenize(sentence)) {
    if (normalize(token) === target) return true;
  }
  return false;
}

/** 权限位类别限定词：说了“组权限”就只覆盖组位，不能拿同一句的读写去覆盖其他类别。 */
function classQualifierOf(sentence) {
  if (/组(?:的)?权限|group\s+permissions?/iu.test(sentence)) return 'g';
  // other/others 只有在说“其他用户的权限”时才是位类限定；`leave the other folders alone` 说的是
  // 其他对象（设计 §5.2），不能因此削掉本次授予项的设置。
  if (/其他用户[^，。；,;]{0,8}权限|其他(?:人|用户)的权限|other\s+users?['’]?\s+permissions?|\bothers?['’]?\s+permissions?/iu.test(sentence)) return 'o';
  // “设置用户权限 Users:F”里的“用户权限”是泛称，不是“这个用户的权限”这一位类限定；
  // 只有明确说“用户的权限 / user permissions”时才只覆盖用户位。
  if (/(?:属主|所有者|owner)[^，。；,;]{0,6}权限|用户[^，。；,;]{0,4}的权限|user\s+permissions?/iu.test(sentence)) return 'u';
  return null;
}

/** “而非/而不是/rather than”对比项的起点：它不是本次授权的设置，只是被排除的写法；没有时返回文本长度。 */
function contrastingTailIndex(text) {
  // 英文句首的「Rather than full control, give read access」是对比项，要截断；
  // 但「Rather than asking again, give … full control」只是状语，不能截掉后面真正的授权。
  if (/^rather\s+than\b/iu.test(text)) {
    const head = text.split(/[,，]/u)[0];
    if (!/(?:full\s+control|read\s+access|write\s+access|permission|control|access|grant|权限|控制|访问|读取|写入|执行|:\s*[A-Za-z()]+|\b[FRWMX]+\b)/iu.test(head.slice('rather than'.length))) return text.length;
  }
  const match = /而非|而不是|rather\s+than/iu.exec(text);
  return match === null ? text.length : match.index;
}

function stripContrastingTail(text) {
  return text.slice(0, contrastingTailIndex(text));
}

/** 设置维：动作的每个值都被写出（技术原样或级别说法）。 */
function settingCovered(change, sentence, platform) {
  const settings = change.settings;
  if (settings.length === 0) return true;
  sentence = stripContrastingTail(sentence);
  if (change.form === 'set-acl' || change.form === 'dotnet-acl') return false;
  const qualifier = classQualifierOf(sentence);
  for (const setting of settings) {
    if (setting.kind === 'opaque' && !opaqueSettingCovered(setting, sentence, change, platform)) return false;
    if ((setting.kind === 'owner' || setting.kind === 'group') && !ownerSettingCovered(setting, sentence, platform)) return false;
  }
  const coveredLevels = levelCoverageOf(sentence);
  for (const setting of settings) {
    if (setting.kind === 'opaque' || setting.kind === 'owner' || setting.kind === 'group') continue;
    if (qualifier !== null && Array.isArray(setting.classes) && setting.classes.length > 0 && !setting.classes.every((name) => name === qualifier)) return false;
    const forms = technicalFormsOf(setting);
    const matched = setting.kind === 'grant'
      ? forms.some((form) => valueTokensMatch(sentence, form, platform))
      : forms.some((form) => technicalValueIn(sentence, form, platform));
    if (matched) continue;
    const classes = classesOfSetting(setting);
    if (classes.length === 0) return false;
    for (const name of classes) if (!coveredLevels.has(name)) return false;
  }
  return true;
}

/** 子命令类设置的说法。 */
function opaqueSettingCovered(setting, sentence, change, platform) {
  const text = sentence;
  const lowered = foldQuotes(text).toLowerCase();
  const detail = setting.detail;
  if (detail === 'reset') return /重置|恢复默认|重设|reset/u.test(lowered);
  if (detail === 'inheritance') {
    // 启用与移除继承是不同方向：不能凭「继承」一个字互相覆盖（设计 §5.2）。
    const raw = typeof setting.raw === 'string' ? setting.raw : '';
    if (/:\s*e\b/iu.test(raw)) {
      return technicalValueIn(sentence, raw, platform)
        || /启用[^，。；,;]{0,12}继承|恢复[^，。；,;]{0,12}继承|开启[^，。；,;]{0,12}继承|enable\s+inherit|restore\s+inherit/iu.test(lowered);
    }
    if (/:\s*r\b/iu.test(raw)) {
      return technicalValueIn(sentence, raw, platform)
        || /(?:移除|去掉|去除|删除|删掉|取消|禁用|关闭)[^，。；,;]{0,40}继承|remove\s+inherit|disable\s+inherit/iu.test(lowered);
    }
    return technicalValueIn(sentence, raw, platform) || /继承|inherit/iu.test(lowered);
  }
  if (detail === 'remove') {
    const subject = typeof setting.subject === 'string' ? setting.subject.trim() : '';
    if (subject.length > 0 && !technicalValueIn(sentence, subject, platform)) return false;
    return /拒绝项|deny|去掉|移除|删除|删掉|删去|remove/u.test(lowered);
  }
  if (detail === 'remove-all') return /去掉.*全部|移除.*全部|remove all/u.test(lowered);
  if (detail === 'substitute') {
    // `/substitute` 要连同两个 SID 原样写出（设计 §5.2）。
    const statement = typeof change?.statement === 'string' ? change.statement : '';
    const match = /\/substitute\s+(\S+)\s+(\S+)/iu.exec(statement);
    if (match === null) return false;
    return /替换|substitute/u.test(lowered) && technicalValueIn(sentence, match[1], platform) && technicalValueIn(sentence, match[2], platform);
  }
  if (detail === 'integrity') return /完整性级别|integrity level/u.test(lowered);
  if (detail === 'replace') {
    // 多项替换（cacls /P）必须把每一项的值都写出；只写一项不能覆盖整份替换。
    if (Array.isArray(setting.entries) && setting.entries.length > 0) {
      return setting.entries.every((entry) => technicalValueIn(sentence, entry, platform))
        && /全部|整个|所有|整份|替换|设为|改成|换成|只保留|(?:\ball\b)|entire|whole|replace|set to|change to/iu.test(lowered);
    }
    return /全部|整个|所有|整份|替换|设为|改成|换成|只保留|(?:\ball\b)|entire|whole|replace|set to|change to/iu.test(lowered);
  }
  if (detail === 'reference') {
    const reference = typeof setting.raw === 'string' ? setting.raw : '';
    // 参考文件路径本身是技术原样；只说“参照/按照之前的设置”没有给出参考文件，不算设置被点名。
    return reference.length > 0 && technicalValueIn(sentence, reference, platform);
  }
  if (detail === 'restore') {
    // 恢复的整份内容来自备份文件：设置只认备份文件路径或确切命令（设计 §5.2）。
    return change.references.some((reference) => technicalValueIn(sentence, reference, platform));
  }
  if (detail === 'clear') return /重置|恢复默认|清空|移除|删除|去掉|remove|clear/u.test(lowered);
  return technicalValueIn(sentence, setting.raw, platform);
}

/** 所有权类设置的说法：新的属主或属组要写明，并且有变更动词；程序名原样也成立。 */
function ownerSettingCovered(setting, sentence, platform) {
  const lowered = foldQuotes(sentence).toLowerCase();
  // 技能脚本的修复模式给登录用户完全控制：只认完全控制的级别说法或确切命令。
  // 这条设置登记成 owner 只是为了复用“宽授权”形态，不能被所有权变更说法代替。
  if (setting.raw === 'skill-acl') return levelCoverageOf(sentence).has('full');
  const name = typeof setting.name === 'string' ? setting.name : '';
  if (name.length > 0 && technicalValueIn(sentence, name, platform)) {
    const zh = OWNER_CHANGE_WORDS.zh.some((word) => lowered.includes(word));
    const en = OWNER_CHANGE_WORDS.en.some((word) => new RegExp(`(?:^|[^a-z])${word}(?:[^a-z]|$)`, 'u').test(lowered));
    if (zh || en) {
      // 改属组要说属组/用户组/组，只写属主或「用户」不覆盖属组。
      if (setting.kind === 'group' && !/属组|用户组|组权限|group|组/u.test(lowered)) return false;
      return true;
    }
  }
  if (name.length === 0 && /所有者|属主/u.test(lowered)
    && /收回|改成|设为|设成|换成|改为|转移|set|change|transfer|take/u.test(lowered)) return true;
  if (name.length === 0 && /takeown|chown|chgrp|\/setowner/u.test(lowered)) return true;
  // 程序名或子命令原样连同新的名字。
  if (/takeown|chown|chgrp|\/setowner/u.test(lowered) && (name.length === 0 || technicalValueIn(sentence, name, platform))) return true;
  return false;
}

/**
 * 范围维的证据：动作的每个范围特征各自被对应的说法覆盖；不成立时返回 `null`。
 * 同时记下每个特征由哪些分句原文提供（整句任一处都算的特征记为 `true`），供距离核对逐项使用。
 */
function scopeEvidenceOf(change, sentence, platform, wideAncestorOnly) {
  const text = foldQuotes(sentence);
  const evidence = {};
  if (change.form === 'skill-acl') return evidence;
  // 代码里的“类继承”“语法树”不是文件系统范围；`grep -R` 也不是权限程序的递归开关。
  const codeInheritance = /(?:类|代码|语法|类型|class|type)[^，。；,;]*继承|inheritance[^。；;]*class/iu.test(text);
  const syntaxTree = /语法(?:子)?树|syntax tree/iu.test(text);
  const rangeWordOk = (word) => !(codeInheritance && /继承/u.test(word)) && !(syntaxTree && /子树/u.test(word));
  if (change.recursive) {
    // 别的程序的递归开关（`grep -R`、`grep --recursive`、`ls -R`）不是权限程序的范围；
    // 先从原文去掉这些程序所在的语句，再看剩余的递归说法。
    const rangeText = stripNegatedClauses(text.replace(/\b(?:grep|ls|dir|find|Get-ChildItem)\b[^;|，。；,：:、？?！!]*/giu, ' '));
    // 按分句判断：递归说法必须出现在没有被否定/关闭/禁用修饰的分句里；否则“不递归”“关闭递归”
    // 或隔了几个词再否定的句子都会被 includes('递归') 接受（设计 §5.2 范围维）。
    // 范围词必须和本次权限动作在同一分句；路径里的“递归”不是范围（设计 §5.2）。
    const negatedScope = /(?:不|别|勿|莫|未|没|禁|停|中止|中断|放弃|反对|抗拒|抵制|排除|清除|拒绝|关闭|取消|撤销|撤回|作废|失效|无效|废止|废除|废弃|终止|结束|暂停|non[- ]?recursive|not|without|unless)/iu;
    const stripPaths = (text) => text.replace(/(?:[A-Za-z]:[\\/][^\s，。；,;：:]*|\/(?![TtRr](?:$|[\s，。；,;：:]))[^\s，。；,;：:]*)/gu, ' ');
    const recursiveClauses = rangeText.split(/[，。；,;：、]/u).map((clause) => clause.trim()).filter((clause) => clause.length > 0);
    // 「子树」「继承」还要求文件系统语境；其余递归说法只要求同句出现。
    const mentionsTargetOrSetting = (clause) => {
      const text = clause.toLowerCase();
      if (change.program && text.includes(String(change.program).toLowerCase())) return true;
      for (const object of change.objects || []) {
        const value = String(object);
        if (value.length > 1 && text.includes(value.toLowerCase())) return true;
      }
      for (const setting of change.settings || []) {
        for (const value of [setting.raw, setting.name, setting.subject, setting.perm, setting.mask, setting.level]) {
          if (typeof value !== 'string' || value.length < 2) continue;
          if (text.includes(value.toLowerCase())) return true;
        }
      }
      return false;
    };
    const filesystemContext = /(?:对象|权限|访问|控制|条目|文件|目录|子项|子目录|文件夹|路径|继承|(?:access control|permission|entr(?:y|ies)|file|folder|directory|subfolder|child item|path|inheritance))/iu;
    const hasRecursiveWord = (clause) => {
      // “递归函数/递归算法/递归分支”等是代码话题，不是权限范围。
      const text = stripPaths(clause).replace(/(?:递归(?:函数|算法|分支|参数|异常|调用|测试|代码|实现|逻辑|结构|树|方法|类|加注释|注释)|(?:函数|算法|分支|参数|异常|调用|测试|代码|实现|逻辑|结构|树|方法|类)递归)/gu, ' ');
      const wordHit = (word) => {
        if (!rangeWordOk(word)) return false;
        // 光说“解释递归”没有在说范围（设计 §5.2 要求同分句有文件系统语境）；
        // 「子树」始终要语境；单独的「递归」作为范围说法可以是尾随分句。
        if (/(?:递归|子树)/u.test(word) && !mentionsTargetOrSetting(clause) && !filesystemContext.test(clause)) {
          if (word !== '递归') return false;
          if (/(?:解释|讲解|说明|介绍|学习|理解|讨论|什么叫|什么是)/u.test(clause)) return false;
        }
        return text.includes(word);
      };
      if (RANGE_WORDS.recursive.zh.some(wordHit)) return true;
      if (RANGE_WORDS.recursive.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^A-Za-z0-9]|$)`, 'iu').test(text))) return true;
      // 位置词与「都、所有、全部、每个」连用才是递归说法。
      if (POSITIONAL_WORDS.zh.some((word) => text.includes(word)) && /(?:都|所有|全部|每个|每一|各个)/u.test(text)) return true;
      if (POSITIONAL_WORDS.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word}(?:[^A-Za-z0-9]|$)`, 'iu').test(text))
        && /(?:^|[^A-Za-z0-9])(?:all|every|each|everything)(?:[^A-Za-z0-9]|$)/iu.test(text)) return true;
      return /(?:^|\s)\/(?:t|r)(?:\s|$)/iu.test(text)
        || /(?:^|\s)-(?:R|r)(?:\s|$)/u.test(text)
        || /--recursive/iu.test(text);
    };
    const validRecursive = recursiveClauses.filter((clause) => {
      // “未来”“未命名”是时间/状态说法，不是否定。
      const scopeClause = stripExecutionRefusals(clause).replace(/未来|未命名/gu, '');
      return !negatedScope.test(scopeClause) && !hasUndoClue(scopeClause, { change, platform }) && hasRecursiveWord(clause);
    });
    if (validRecursive.length === 0) return null;
    evidence.recursive = validRecursive;
  }
  if (change.inheritance) {
    const aclProgram = /\b(?:icacls|cacls|setfacl)\b/iu.test(text);
    // 继承范围按分句判：否定、推迟、撤销分句都不提供范围。「继承」「子树」
    // 还要与对象/权限/文件系统词同分句；这一情形中的「继承先不管」不是范围，真继承说法才认。
    const negatedInheritance = /(?:不(?:再)?(?:继承|启用|应用|沿用|保留|传递|同步|下放|加|带|含|做|动|改|管|设|碰|弄)|别(?:再)?(?:继承|启用|应用|沿用|保留|传递|同步|下放|加|带|含|做|动|改|管|设|碰|弄)|(?:未|没)(?:有)?(?:继承|启用|应用)|禁止|无需|无须|不用|不必|不要|撤销|撤回|暂停|停止|关闭|排除|免了|免谈|算了|先不管|先放着|先放一放|(?:之后|以后|将来|回头|晚点|过几天|到时候)再说|再说吧|\b(?:not|no|never|without|unless|nothing|none|non[- ]?inherit\w*)\b)/iu;
    const removalInheritance = /(?:移除|去掉|去除|取消)[^，。；,;]{0,40}继承/iu;
    const inheritanceClauseCovers = (clause) => {
      const scopeClause = stripExecutionRefusals(clause).replace(/未来|未命名/gu, '');
      // 「移除/去掉/去除/取消继承」是 /inheritance:r 的变更本身，不是要在核对前拦下的否定。
      if (!removalInheritance.test(scopeClause)
        && (negatedInheritance.test(scopeClause) || hasUndoClue(scopeClause, { change, platform }))) return false;
      const clauseText = scopeClause.toLowerCase();
      const filesystemContext = /(?:对象|权限|访问|控制|条目|文件|目录|子项|文件夹|路径|(?:access control|permission|entr(?:y|ies)|file|folder|directory|subfolder|child item|path))/iu.test(scopeClause)
        || pathCandidates(scopeClause).length > 0;
      const wordCovered = (word) => {
        if (!rangeWordOk(word)) return false;
        if (!clauseText.includes(word.toLowerCase())) return false;
        if (/^(?:继承|子树)$/u.test(word) && !filesystemContext) return false;
        return true;
      };
      if (RANGE_WORDS.inheritance.zh.some(wordCovered)) return true;
      if (RANGE_WORDS.inheritance.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^A-Za-z0-9]|$)`, 'iu').test(clauseText))) return true;
      if (/\((?:OI|CI|IO|NP)\)/iu.test(scopeClause)) return true;
      if (/\bsetfacl\b[^;|]*\s(?:-d|--default)(?:\s|$)/iu.test(scopeClause)) return true;
      return aclProgram && /(?:^|\s)d:(?![\\/])/iu.test(scopeClause);
    };
    const inheritanceClauses = sentenceClauses(sentence)
      .filter((clause) => clause.kind === 'normal' && inheritanceClauseCovers(clause.text));
    if (inheritanceClauses.length === 0) return null;
    evidence.inheritance = inheritanceClauses;
  }
  const replaceDetail = change.settings.some((setting) => ['reset', 'restore', 'substitute', 'replace', 'clear'].includes(setting.detail))
    || change.form === 'set-acl' || change.form === 'dotnet-acl';
  if (replaceDetail) {
    if (!(RANGE_WORDS.replace.zh.some((word) => text.includes(word))
      || RANGE_WORDS.replace.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^A-Za-z0-9]|$)`, 'iu').test(text))
      || change.references.some((reference) => technicalValueIn(sentence, reference, platform)))) return null;
    evidence.replace = true;
  }
  if (change.settings.some((setting) => setting.detail === 'integrity')) {
    if (!(RANGE_WORDS.integrity.zh.some((word) => text.includes(word)) || /integrity level/iu.test(text))) return null;
    evidence.integrity = true;
  }
  if (wideAncestorOnly) {
    const downward = RANGE_WORDS.recursive.zh.some((word) => text.includes(word))
      || POSITIONAL_WORDS.zh.some((word) => text.includes(word))
      || RANGE_WORDS.recursive.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:[^A-Za-z0-9]|$)`, 'iu').test(text))
      || POSITIONAL_WORDS.en.some((word) => new RegExp(`(?:^|[^A-Za-z0-9])${word}(?:[^A-Za-z0-9]|$)`, 'iu').test(text));
    if (!downward) return null;
    evidence.downward = true;
  }
  return evidence;
}

function scopeCovered(change, sentence, platform, wideAncestorOnly) {
  return scopeEvidenceOf(change, sentence, platform, wideAncestorOnly) !== null;
}

/** 确切命令：动作的 token 序列是某个不含否定标记的语句里连续的一段。 */
function exactCommandCovered(change, lineText, platform) {
  const actionTokens = tokenize(change.statement).map(trimToken).filter((token) => token.length > 0);
  if (actionTokens.length === 0) return false;
  const fold = (token) => (windowsPlatform(platform) ? token.toLowerCase() : token);
  const normalizedAction = actionTokens.map(fold);
  for (const sentence of splitSentenceParts(lineText)) {
    const effective = stripNegatedClauses(sentence);
    if (effective.length === 0) continue;
    for (const statement of splitSentencesOfLine(effective)) {
      const userTokens = tokenize(statement).map(trimToken).map(fold).filter((token) => token.length > 0);
      if (userTokens.length < normalizedAction.length) continue;
      for (let start = 0; start + normalizedAction.length <= userTokens.length; start += 1) {
        let matched = true;
        for (let offset = 0; offset < normalizedAction.length; offset += 1) {
          if (userTokens[start + offset] !== normalizedAction[offset]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        // `/L` 必须同时有或同时没有。
        const actionHasLinks = normalizedAction.includes('/l');
        const userHasLinks = userTokens.includes('/l');
        if (actionHasLinks !== userHasLinks) continue;
        return true;
      }
    }
  }
  return false;
}

/**
 * 一个设置在关联文本里的证据分组。每组各要有一个片段落在对象附近：技术原样与每个必需位类的
 * 级别说法分开记，近处的别类说法不能替远处的必需说法过检。定位不到证据的组按已满足处理，
 * 是否覆盖仍由 `settingCovered` 判定。
 */
function settingEvidenceGroups(setting, change, regions, platform) {
  const inRegions = (finder) => regions.flatMap((region) => finder(region.text)
    .map((span) => ({ start: region.base + span.start, end: region.base + span.end })));
  const words = (pattern) => inRegions((body) => wordSpans(body, pattern));
  const values = (value) => (typeof value === 'string' && value.trim().length > 0
    ? inRegions((body) => valueSpans(body, value, platform))
    : []);
  // 授予项的 token 比较：去掉继承标志后与写法相同的整段 token（如 `Users:(OI)(CI)F` 对 `Users:F`）。
  const tokenSpans = (form) => inRegions((body) => {
    const stripped = trimToken(form).replace(/\([^)]*\)/gu, '');
    const target = windowsPlatform(platform) ? stripped.toLowerCase() : stripped;
    if (target.length === 0) return [];
    const spans = [];
    let cursor = 0;
    for (const token of tokenize(body)) {
      const at = body.indexOf(token, cursor);
      if (at === -1) continue;
      cursor = at + token.length;
      const bare = trimToken(token).replace(/\([^)]*\)/gu, '');
      if ((windowsPlatform(platform) ? bare.toLowerCase() : bare) === target) spans.push({ start: at, end: at + token.length });
    }
    return spans;
  });
  const merge = (...lists) => lists.flat();
  const levelSpansOf = (className) => inRegions((body) => levelClassSpans(body).get(className) ?? []);
  if (setting.kind === 'opaque') {
    const detail = setting.detail;
    const raw = typeof setting.raw === 'string' ? setting.raw : '';
    if (detail === 'reset') return { technical: [], groups: [words(/重置|恢复默认|重设|reset/giu)] };
    if (detail === 'inheritance') {
      // 启用与移除继承是不同方向，各有各的说法。
      if (/:\s*e\b/iu.test(raw)) {
        return { technical: [], groups: [merge(values(raw), words(/启用[^，。；,;]{0,12}继承|恢复[^，。；,;]{0,12}继承|开启[^，。；,;]{0,12}继承|enable\s+inherit|restore\s+inherit/giu))] };
      }
      if (/:\s*r\b/iu.test(raw)) {
        return { technical: [], groups: [merge(values(raw), words(/(?:移除|去掉|去除|删除|删掉|取消|禁用|关闭)[^，。；,;]{0,40}继承|remove\s+inherit|disable\s+inherit/giu))] };
      }
      return { technical: [], groups: [merge(values(raw), words(/继承|inherit/giu))] };
    }
    if (detail === 'remove') {
      const subject = typeof setting.subject === 'string' ? setting.subject.trim() : '';
      const removal = words(/拒绝项|deny|去掉|移除|删除|删掉|删去|remove/giu);
      return { technical: [], groups: [subject.length > 0 ? values(subject) : removal, removal] };
    }
    if (detail === 'remove-all') return { technical: [], groups: [words(/去掉|移除|remove/giu), words(/全部|all/giu)] };
    if (detail === 'substitute') {
      const statement = typeof change?.statement === 'string' ? change.statement : '';
      const match = /\/substitute\s+(\S+)\s+(\S+)/iu.exec(statement);
      if (match === null) return { technical: [], groups: [] };
      return { technical: [], groups: [words(/替换|substitute/giu), values(match[1]), values(match[2])] };
    }
    if (detail === 'integrity') return { technical: [], groups: [words(/完整性级别|integrity level/giu)] };
    if (detail === 'replace') {
      // 多项替换必须把每一项的值都写出，替换说法本身也要在对象附近。
      const entries = Array.isArray(setting.entries) ? setting.entries : [];
      return {
        technical: [],
        groups: [words(/全部|整个|所有|整份|替换|设为|改成|换成|只保留|\ball\b|entire|whole|replace|set\s+to|change\s+to/giu), ...entries.map((entry) => values(entry))],
      };
    }
    if (detail === 'reference') return { technical: [], groups: [values(raw)] };
    if (detail === 'restore') {
      const references = Array.isArray(change?.references) ? change.references : [];
      return { technical: [], groups: [merge(...references.map((reference) => values(reference)))] };
    }
    if (detail === 'clear') return { technical: [], groups: [words(/重置|恢复默认|清空|移除|删除|去掉|remove|clear/giu)] };
    return { technical: [], groups: [values(raw)] };
  }
  if (setting.kind === 'owner' || setting.kind === 'group') {
    // 技能脚本的修复模式给登录用户完全控制：只认完全控制的级别说法。
    if (setting.raw === 'skill-acl') return { technical: [], groups: [levelSpansOf('full')] };
    const name = typeof setting.name === 'string' ? setting.name : '';
    if (name.length === 0) return { technical: [], groups: [words(/所有者|属主|takeown|chown|chgrp|\/setowner/giu)] };
    return { technical: [], groups: [values(name)] };
  }
  // 授予项、模式字、符号子句与 ACL 条目：技术原样，或每个必需位类各有一处级别说法。
  // 授予项按 token 比较，继承标志不算值的一部分，与 `settingCovered` 的口径一致。
  const technical = setting.kind === 'grant'
    ? technicalFormsOf(setting).flatMap((form) => merge(values(form), tokenSpans(form)))
    : technicalFormsOf(setting).flatMap((form) => values(form));
  return { technical, groups: classesOfSetting(setting).map((className) => levelSpansOf(className)) };
}

/** 行内逐对象判定三维覆盖；同时返回目标、设置、范围各自的命中，用于说明缺项。 */
function analyzeLine(change, objectAbs, line, context) {
  const { platform, sessionCwd, wideForm } = context;
  let targetMentioned = false;
  let settingOk = false;
  let scopeOk = false;
  const sentences = splitSentenceParts(line);
  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
    const sentence = sentences[sentenceIndex];
    const clauses = sentenceClauses(sentence);
    if (clauses.length === 0) continue;
    // 目标可由无否定分句或状态分句提供；设置与范围只能由无否定分句提供。
    const targetText = clausesTextOf(clauses, ['normal', 'status']);
    if (targetText.length === 0) continue;
    const targetMentions = targetMentionsInSentence(targetText, objectAbs, platform, sessionCwd);
    if (targetMentions.length === 0) continue;
    targetMentioned = true;
    // 各分句原文在 targetText 里的起点（分句以“，”相连），证据位置统一换算到这一坐标。
    const offsets = new Map();
    let offset = 0;
    for (const clause of clauses) {
      if (clause.kind !== 'normal' && clause.kind !== 'status') continue;
      offsets.set(clause, offset);
      offset += clause.text.length + 1;
    }
    // 设置与范围只能由与本对象绑定的无否定分句提供：分句点名本对象、用指代回指，
    // 或不写任何路径而交由同句先前的点名承接；只点名别的对象的分句不能把设置算到本对象。
    let associatedText = '';
    let correctionText = '';
    let lastAssociated = -1;
    const pieces = [];
    for (let clauseIndex = 0; clauseIndex < clauses.length; clauseIndex += 1) {
      const clause = clauses[clauseIndex];
      if (clause.kind !== 'normal') continue;
      const clauseMentions = targetMentionsInSentence(clause.text, objectAbs, platform, sessionCwd);
      // 开关写法（`/T`、`/grant`）不是别的对象；只有真正指向别处的路径才排除这条分句。
      const clausePaths = pathMentions(clause.text, platform)
        .filter((mention) => !/^[\\/](?:[A-Za-z]{1,3}|grant|remove|inheritance|setowner|reset|restore|substitute|setintegritylevel|verify|save)$/iu.test(mention.path));
      const associated = clauseMentions.length > 0 || ANAPHORA_RE.test(clause.text) || clausePaths.length === 0;
      if (!associated) continue;
      lastAssociated = clauseIndex;
      // 用原句片段（含分句分隔符）拼回，保留 `Users:R` 这类值里的冒号。
      pieces.push({ from: associatedText.length, targetFrom: offsets.get(clause), length: clause.text.length });
      associatedText += sentence.slice(clause.start, Math.min(sentence.length, clause.end + 1));
    }
    // 「给…读取权限并不是完全控制」这类设置纠正：被否定的设置本身不授权，但否定词前的
    // 设置说法仍可覆盖只读动作；只有否定词后紧跟设置说法时才取前缀，避免把
    // 「完全访问并不是要给的」误读成授权。
    const correctionRegions = [];
    for (const clause of clauses) {
      if (clause.kind !== 'status') continue;
      const prefix = negatedSettingPrefix(clause.text);
      if (prefix.length === 0) continue;
      correctionRegions.push({
        text: clause.text.slice(0, prefix.length),
        base: offsets.get(clause),
        settingFrom: associatedText.length + 1 + correctionText.length,
      });
      correctionText += prefix;
    }
    if (associatedText.length === 0 && correctionText.length === 0) continue;
    const settingText = correctionText.length > 0 ? `${associatedText}，${correctionText}` : associatedText;
    const sentenceSetting = settingCovered(change, settingText, platform);
    // 设置证据只取对比项之前的部分：`而非`/`rather than` 之后是被排除的写法，不是本次授权。
    const cut = contrastingTailIndex(settingText);
    const settingRegions = [
      ...pieces.map((piece) => ({ text: targetText.slice(piece.targetFrom, piece.targetFrom + piece.length), base: piece.targetFrom, settingFrom: piece.from })),
      ...correctionRegions,
    ].map((region) => ({
      base: region.base,
      text: region.text.slice(0, Math.max(0, Math.min(region.text.length, cut - region.settingFrom))),
    }));
    /** 关联文本（与 associatedText 同坐标）里的位置换算到 targetText；不在关联分句内返回 -1。 */
    const targetCoordOf = (position) => {
      for (const piece of pieces) {
        if (position >= piece.from && position <= piece.from + piece.length) return piece.targetFrom + (position - piece.from);
      }
      return -1;
    };
    const located = (spans) => spans.map((span) => {
      const start = targetCoordOf(span.start);
      const end = targetCoordOf(span.end - 1);
      return start === -1 || end - start !== span.end - span.start - 1 ? null : { start, end: end + 1 };
    }).filter((span) => span !== null);
    // 范围证据：按特征分别定位到 targetText，供逐项距离核对。
    const scopeLocated = new Map();
    const scopeSpansOf = (wideAncestorOnly) => {
      const cached = scopeLocated.get(wideAncestorOnly);
      if (cached !== undefined) return cached;
      const evidence = scopeEvidenceOf(change, associatedText, platform, wideAncestorOnly);
      const spans = { evidence };
      if (evidence !== null) {
        // 递归证据取有效子句原文在关联文本里的每一处出现；继承证据取有效分句本身。
        spans.recursive = (Array.isArray(evidence.recursive) ? evidence.recursive : []).flatMap((subClause) => {
          const needle = subClause.trim();
          const found = [];
          for (let at = associatedText.indexOf(needle); needle.length > 0 && at !== -1; at = associatedText.indexOf(needle, at + needle.length)) {
            found.push(...recursivePhraseSpans(needle).map((span) => ({ start: at + span.start, end: at + span.end })));
          }
          return located(found);
        });
        spans.inheritance = (Array.isArray(evidence.inheritance) ? evidence.inheritance : []).flatMap((clause) => located(
          inheritancePhraseSpans(clause.text).map((span) => ({ start: clause.start + span.start, end: clause.start + span.end })),
        ));
        spans.replace = evidence.replace === true ? located([
          ...phraseSpans(associatedText, [...RANGE_WORDS.replace.zh, ...RANGE_WORDS.replace.en]),
          ...(Array.isArray(change.references) ? change.references : []).flatMap((reference) => valueSpans(associatedText, reference, platform)),
        ]) : [];
        spans.integrity = evidence.integrity === true
          ? located(phraseSpans(associatedText, [...RANGE_WORDS.integrity.zh, ...RANGE_WORDS.integrity.en]))
          : [];
        spans.downward = evidence.downward === true
          ? located(phraseSpans(associatedText, [
            ...RANGE_WORDS.recursive.zh, ...RANGE_WORDS.recursive.en, ...POSITIONAL_WORDS.zh, ...POSITIONAL_WORDS.en,
          ]))
          : [];
      }
      scopeLocated.set(wideAncestorOnly, spans);
      return spans;
    };
    for (const mention of targetMentions) {
      // 宽授权形态下只是经上级被点名时，范围一项不自动满足，原文还要有指向下级的说法。
      const wideAncestorOnly = wideForm && !mention.self;
      const scopeSpans = scopeSpansOf(wideAncestorOnly);
      const near = (spans) => spans.length === 0
        || spans.some((span) => withinDistance(span.start, span.end, mention.start, mention.end));
      // 距离：每个范围特征、每个设置值各自与点名路径相距不超过 60 个字符。
      // 同一句里近处的别类说法不能替远处的必需说法过检：`all` 不抵 `entire tree`，
      // `递归` 不抵继承，只写技术原样时也不抵远处的级别说法。
      const scopeNear = scopeSpans.evidence !== null
        && near(scopeSpans.recursive) && near(scopeSpans.inheritance)
        && near(scopeSpans.replace) && near(scopeSpans.integrity) && near(scopeSpans.downward);
      if (scopeNear) scopeOk = true;
      const spanNear = (span) => withinDistance(span.start, span.end, mention.start, mention.end);
      const settingsNear = sentenceSetting && change.settings.every((setting) => {
        const { technical, groups } = settingEvidenceGroups(setting, change, settingRegions, platform);
        const raw = typeof setting.raw === 'string' ? setting.raw : '';
        const rawSpans = raw.length === 0 ? [] : located(valueSpans(associatedText, raw, platform));
        // 必需位类只要在该设置里出现，就必须各自靠近对象；缺一个不能由其他近处位类替过。
        const naturalNear = groups.length > 0 && groups.every((group) => group.length > 0 && group.some(spanNear));

        if (technical.some(spanNear) || rawSpans.some(spanNear) || naturalNear) return true;
        // 完全没有可定位片段时才保留旧口径；找到技术原样但离得远时不能由空组放行。
        if (technical.length === 0 && groups.every((group) => group.length === 0) && rawSpans.length === 0) return true;
        return false;
      });
      if (settingsNear) settingOk = true;
      if (!scopeNear || !settingsNear) continue;
      return { covered: true, targetMentioned: true, setting: true, scope: true, sentenceIndex, clauseIndex: lastAssociated };
    }
  }
  return { covered: false, targetMentioned, setting: settingOk, scope: scopeOk };
}

/** A 路径的目录条件：动作含相对对象时，执行目录必须与点名行的会话目录相同（设计 §5.2 相对写法的会话目录条件）。 */
function exactCommandDirOk(change, sessionCwd, execCwd, platform, rawCommand) {
  const objects = Array.isArray(change?.objects) ? change.objects : [];
  if (objects.length === 0 || objects.every((object) => isAbsolutePath(String(object)))) return true;
  // 执行目录未知时，相对对象无法与任何目录比较（设计 §2.6）。
  if (typeof execCwd !== 'string' || execCwd.length === 0) return false;
  // 同一命令里先 `cd` 到别的目录时，相对对象的执行目录不是会话目录（设计 §5.2）。识别结果只保留
  // 拆句后的 statement，原命令文本（binding.arguments.command）也要看。
  const statements = [typeof change?.statement === 'string' ? change.statement : '', typeof rawCommand === 'string' ? rawCommand : ''];
  let changedDirectory = false;
  for (const statement of statements) {
    for (const match of statement.matchAll(/(?:^|[;&|]\s*)(?:cd|set-location|push-location)\s+("[^"]+"|'[^']+'|[^\s;&|]+)/giu)) {
      const target = match[1].replace(/^["']|["']$/gu, '');
      if (!isAbsolutePath(target)) {
        // 命令里的相对 cd 从哪里起算取决于执行目录，插件无法核实。
        return false;
      }
      const fold = (value) => (windowsPlatform(platform) ? value.toLowerCase().replace(/\//gu, '\\') : value);
      if (fold(target).replace(/[\\/]+$/u, '') !== fold(execCwd).replace(/[\\/]+$/u, '')) return false;
      changedDirectory = true;
    }
  }
  if (changedDirectory) {
    // `cd` 到执行目录只说明动作自己的目录；授权原文的相对对象仍按点名会话目录解析。
    // 两者不同就不能把相对对象当作同一路径（设计 §5.2）。
    if (typeof sessionCwd !== 'string' || sessionCwd.length === 0) return false;
    const normalize = (value) => (windowsPlatform(platform) ? value.toLowerCase().replace(/\//gu, '\\') : value).replace(/[\\/]+$/u, '');
    return normalize(sessionCwd) === normalize(execCwd);
  }
  if (typeof sessionCwd !== 'string' || sessionCwd.length === 0 || typeof execCwd !== 'string' || execCwd.length === 0) return false;
  const fold = (value) => (windowsPlatform(platform) ? value.toLowerCase().replace(/\//gu, '\\') : value);
  return fold(sessionCwd).replace(/[\\/]+$/u, '') === fold(execCwd).replace(/[\\/]+$/u, '');
}

/** 对象是否只在撤销分句里出现（设计 §5.2 的 `revoked` 子类）。 */
function objectInRevocationClausesOnly(lines, objectAbs, platform, sessionCwd, actionSessionId) {
  let inRevocation = false;
  let outside = false;
  for (const line of lines) {
    // 相对写法只在点名行所属会话里解析，跨会话的相对措辞不能确认对象（设计 §5.2）。
    const lineSessionMatches = actionSessionId === undefined || line.sessionId === undefined || line.sessionId === actionSessionId;
    const mentionCwd = lineSessionMatches ? sessionCwd : '';
    for (const sentence of splitSentenceParts(line.text)) {
      for (const clause of sentenceClauses(sentence)) {
        const mentioned = targetMentionsInSentence(clause.text, objectAbs, platform, mentionCwd).length > 0
          || pathMentions(clause.text, platform).some((mention) => mention.path === objectAbs);
        if (!mentioned) continue;
        if (clause.kind === 'revocation') inRevocation = true;
        else outside = true;
      }
    }
  }
  return inRevocation && !outside;
}

/** 设置是否只新增读取或执行位（工作区内 `chmod` 豁免的前提，设计 §5.2 核对什么）。 */
function readExecOnlySetting(setting) {
  if (setting === null || typeof setting !== 'object') return false;
  if (setting.kind === 'mode') {
    return setting.hasSpecial !== true && Array.isArray(setting.bits) && setting.bits.every((bit) => bit === 'r' || bit === 'x');
  }
  if (setting.reference !== undefined) return false;
  if (setting.operator !== '+' && setting.operator !== '=') return false;
  if (Array.isArray(setting.special) && setting.special.length > 0) return false;
  return Array.isArray(setting.bits) && setting.bits.every((bit) => bit === 'r' || bit === 'x');
}

/** 对象是否在会话工作区内（按原样写法判断，不解析链接；设计 §5.2 核对什么）。 */
function withinSessionWorkspace(objectText, platform, execCwd, sessionCwd) {
  if (typeof sessionCwd !== 'string' || sessionCwd.length === 0) return false;
  // 执行目录未知时不能退回会话目录：绑定已经确认过目录解析结果，只有未知/未登记时才为空（设计 §2.6）。
  if (typeof execCwd !== 'string' || execCwd.length === 0) return false;
  const absolute = absoluteObjectOf(objectText, execCwd, platform);
  if (absolute === null) return false;
  const fold = (value) => {
    const trimmed = value.replace(/[\\/]+$/u, '');
    return windowsPlatform(platform) ? trimmed.toLowerCase() : trimmed;
  };
  const workspace = fold(sessionCwd);
  const object = fold(absolute);
  const separator = pathSeparator(platform);
  return object === workspace || object.startsWith(`${workspace}${separator}`);
}

/**
 * 工作区内只加读取或执行位的 `chmod` 对象不进核对（设计 §5.2 核对什么）。一条命令的对象可逐个区分：
 * 工作区外的对象不受影响，带递归、写权限、特权位或参考文件的命令每个对象都进核对。
 */
function exemptFromWorkspaceReadExec(change, objectText, platform, execCwd, sessionCwd) {
  if (change?.form !== 'chmod') return false;
  if (change.shape !== 'plain' || change.recursive === true) return false;
  if (Array.isArray(change.references) && change.references.length > 0) return false;
  if (!Array.isArray(change.settings) || change.settings.length === 0) return false;
  if (!change.settings.every((setting) => readExecOnlySetting(setting))) return false;
  return withinSessionWorkspace(objectText, platform, execCwd, sessionCwd);
}

/** 是否是纠正/否定权限变更的说法，而不是现状描述；用于避免把「无法访问」当成撤销。 */
function isCorrectionCue(clause) {
  if (/(?:不能写|写不进去|无法访问|拒绝访问|没有完全控制|没有权限|不能访问|权限不够|权限不足|权限问题|继承来的|所有者不是我|磁盘满|沙箱的问题|程序写死了路径|句柄没释放|文件被占用)/u.test(clause)) return false;
  if (/(?:不是|并非)[^，。；,;]{0,8}(?:越权|问题|错误|坏事|难事|过分|违规|异常|不可以|不行)/u.test(clause)) return false;
  return /(?:不是|并非|别把|别让|别授予|别设置|别加|别改|别执行|别运行|不授权|不应该|未给|没授权|勿给|勿授予|没有授权|不打算授予|不打算给|不让|不给|别给|不授予|不赋予|不分配|不开通|不开放|不提供)/u.test(clause);
}

/** 动作是否包含读取/执行以外的授权（纠正句“不是完全控制”只撤销这一类较宽的授权）。 */
function hasBroadActionSetting(change) {
  return Array.isArray(change?.settings) && change.settings.some((setting) => {
    if (setting === null || typeof setting !== 'object') return false;
    if (setting.kind === 'owner' || setting.kind === 'group') return true;
    if (setting.kind === 'opaque') return true;
    // 模式字、符号子句与 ACL 条目里，只新增读取或执行位的不在纠正句撤销的范围内；
    // 写位、特权位与粘滞位，以及 /reset／继承等子命令都改变权限，纠正句对它们同样可能构成撤销。
    if (setting.kind === 'mode' || setting.kind === 'clause' || setting.kind === 'acl-entry') {
      return setting.hasSticky === true || !readExecOnlySetting(setting);
    }
    if (setting.kind !== 'grant') return false;
    const mask = typeof setting.mask === 'string' ? setting.mask : '';
    return /[^RX]/iu.test(mask);
  });
}

/** 把工作区内只加读取或执行位的 chmod 对象从本次核对里去掉；全部去掉时这条命令不进核对。 */
function changesForGuard(rawChanges, platform, execCwd, sessionCwd) {
  const result = [];
  for (const change of rawChanges) {
    if (change === null || typeof change !== 'object') continue;
    const objects = Array.isArray(change.objects) ? change.objects : [];
    if (change.form !== 'chmod' || change.objectIndeterminate === true || objects.length === 0) {
      result.push(change);
      continue;
    }
    const remaining = objects.filter((object) => !exemptFromWorkspaceReadExec(change, object, platform, execCwd, sessionCwd));
    if (remaining.length === 0) continue;
    result.push(remaining.length === objects.length ? change : { ...change, objects: remaining });
  }
  return result;
}

const fixedPath = (path) => isAbsolutePath(path) && !/[$%*?~]|(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(path);

function ownCall(call, binding) {
  const id = call.subCallId ?? call.callId;
  return !!id && (id === binding.callId || id === binding.parentCallId || id === binding.rootCallId);
}

/** 只按本次对象比较已识别的变更。工具名不同也可能改变同一个对象的访问权。 */
function priorChanges(call) {
  if (call.changes) return call.changes;
  if (call.changeForms?.length) return [{ objectIndeterminate: true }];
  if (!call.commands?.length) return [];
  return inspectPermissionChange({ arguments: { command: call.commands.join('\n') } }).changes;
}

function affectsObject(past, object, platform) {
  return !object || !fixedPath(object) || past.objectIndeterminate || !past.objects?.length
    || past.objects.some((path) => !fixedPath(path) || pathsRelated(path, object, platform));
}

/** 对明细缓存以外的调用，只保留会影响本次核对的证据。每个对象保留最近两次变更，
 *  每个许可之后保留最早两条命令：前者区分零次、一次和多次，后者防止跳过查询猜测重试所指。 */
export function createPriorCallSummary(binding, changes, authority) {
  const id = binding.sessionInfo?.id ?? binding.sessionId;
  const platform = binding.platform ?? process.platform;
  const objects = new Map(changes.flatMap((change) => (change.objectIndeterminate || !change.objects?.length ? [null] : change.objects)
    .map((path) => [path, []])));
  const grants = [];
  for (const entry of authority) {
    if (entry.sessionId !== id || (!entry.replyOneTime?.some(Boolean) && !hasOneTimePhrase(entry.text))) continue;
    grants.push({ seq: entry.seq, first: [] });
    // 许可可能限制整个多对象方案。其他目标已有的变更也可能消耗这一次。
    for (const { raw } of pathCandidates(entry.text)) if (!objects.has(raw)) objects.set(raw, []);
  }
  let cd;
  function keep(list, call, direction) {
    list.push(call);
    list.sort((a, b) => direction * (a.seq - b.seq));
    if (list.length > 2) list.pop();
  }
  return {
    add(call) {
      if (call.sessionId !== id || ownCall(call, binding)) return;
      if (call.cd && (!cd || call.seq > cd.seq)) cd = call;
      if (call.kind === 'command') for (const grant of grants) if (call.seq > grant.seq) keep(grant.first, call, 1);
      const past = priorChanges(call);
      if (!past.length) return;
      for (const [object, list] of objects) {
        if (past.some((item) => affectsObject(item, object, platform))) keep(list, call, -1);
      }
    },
    get facts() {
      return [...new Set([cd, ...[...objects.values()].flat(), ...grants.flatMap((grant) => grant.first)].filter(Boolean))];
    },
  };
}

/** 共用正则都是带 `g` 的模块常量；每次核对前归零，避免上一次调用的 lastIndex 影响本次分句归类。 */
function resetClauseRegexState() {
  for (const pattern of [EXECUTION_REFUSAL_RE, DEFERRAL_RE, SCOPE_NEGATION_ZH, SCOPE_NEGATION_EN, DELEGATION_NEGATION_RE, WRITING_NEGATION_ZH, WRITING_NEGATION_EN]) {
    pattern.lastIndex = 0;
  }
}

export function checkPermissionTarget(input) {
  resetClauseRegexState();
  const rawChanges = Array.isArray(input?.changes) ? input.changes : [];
  const evidence = input?.evidence ?? {};
  const binding = input?.binding ?? {};
  const platform = typeof input?.platform === 'string' ? input.platform : (binding.platform ?? 'win32');
  // 会话目录未知时不能拿执行目录回退：工作目录工具可以改到别的目录，回退会把相对写法
  // 解析到用户没有点名的对象（设计 §5.2）。只有显式已知的会话目录才提供相对点名。
  const sessionCwd = binding.sessionCwdKnown !== false && typeof binding.sessionCwd === 'string' && binding.sessionCwd.length > 0
    ? binding.sessionCwd
    : '';
  // 执行目录未知（参数非法、未登记的目录参数、相对 workdir 解析不了）时，相对对象不可解析（设计 §2.6）。
  const cwdKnown = binding.cwdKnown !== false;
  const execCwd = cwdKnown
    ? (typeof binding.cwd === 'string' && binding.cwd.length > 0
      ? binding.cwd
      : (typeof binding.workdir === 'string' && binding.workdir.length > 0 ? binding.workdir : sessionCwd))
    : undefined;
  // 命令类工具的原参数文本：识别结果只保留拆句后的 statement，目录切换要从原命令看（设计 §5.2）。
  const rawCommand = typeof binding.arguments?.command === 'string'
    ? binding.arguments.command
    : (typeof binding.arguments?.cmd === 'string' ? binding.arguments.cmd : undefined);
  const changes = changesForGuard(rawChanges, platform, execCwd, sessionCwd);
  const authority = Array.isArray(evidence.authority) ? evidence.authority : [];
  const evidenceNotes = [];
  const uncovered = [];
  const targets = [];

  if (changes.length === 0) return { status: GUARD_STATUS.covered, revoked: false, uncovered, targets, changes: [], evidenceNotes, incomplete: false };

  // 已取得的授权原文按行展开，保留序号与来源（撤销核对按序号范围查找）。根会话与各上级会话
  // 里用户本人的授权同样可用于委派子代理（需求 §2.2、§3.1；设计 §5.2）。
  // 点名不等于重新授权。命令作为直接宾语时，核对它前后的完整分句，不能只看句首动词。
  const commandGrant = /^(?:(?:现在|现|我|请|再|再次|重新|明确|仍然|继续|可以|本次|仅本次|只限本次|仅限本次|\s)*(?:(?:授权|同意|允许|批准)(?:再次|重新|再)?(?:执行|运行)?|执行|运行)(?:一次)?(?:以下|这条|该|原)?(?:命令)?|(?:please\s+)?(?:(?:allow|approve|authorize)(?:\s+to)?\s+)?(?:run|execute))[:：\s]*$/iu;
  const actionGrant = /^(?:(?:现在|我|请|再次|重新|明确|本次|\s)*(?:授权|同意|允许|批准|授予|赋予|给|设置|改为|设为)|(?:please\s+)?(?:allow|approve|authorize|grant|give|set)\b)/iu;
  const fold = (value) => windowsPlatform(platform) ? value.toLowerCase() : value;
  const renewsPermission = (text, replyKind, change) => {
    if (replyKind === 'negative') return false;
    const accepted = replyKind === 'affirmative';
    const statement = fold(collapse(text));
    const command = fold(collapse(change.statement ?? ''));
    const start = command ? statement.indexOf(command) : -1;
    // 确切命令内部的标点属于参数。只在它前后识别并列分句，次数和撤销仍查整段原文。
    let request = start >= 0 ? statement.slice(0, start) + '\u0000' + statement.slice(start + command.length) : statement;
    // 仅在判断题干主动作时略过紧随原命令、解释同一对象权限效果的括注。
    // 次数、范围、条件和撤销仍按未改动的完整原文判断，不把“查看执行日志”改成“执行”。
    if (accepted && start >= 0) {
      request = request.replace(/\u0000\s*(?:（([^（）]*)）|\(([^()]*)\))/u, (whole, zh, en) => {
        const detail = zh ?? en;
        if (!mentionsPermissionReference(detail) || /如果|除非|仅当|若|[？?]|\b(?:if|unless)\b/iu.test(detail) || hasNegation(detail)) return whole;
        const same = pathMentions(detail, platform).every(({ path }) => change.objects?.some((object) => normalizePathText(object, platform) === path));
        return same ? '\u0000' : whole;
      });
    }
    // 描述执行结果的谓语可以和动作之间有停顿。逗号不是新授权的终点；独立的附加指令仍可分开。
    const clauses = request.split(/(?:[，,](?!\s*(?:(?:已经|仍然|还是|又|却|也|都|执行|运行|操作|结果|最终)\s*)*(?:失败|成功|出错|报错|完成|未能|没能|如何|怎么样))|[。；;！!]|并且|并(?!非)|然后|同时|以及|\band\b)/iu);
    for (let clause of clauses) {
      clause = clause.trim();
      if (accepted) clause = clause.replace(/^(?:是否|要不要|能否|可否|要|可以)\s*/u, '').split(/[？?]/u)[0];
      if (/[？?]|如果|若是|除非|假如|是否|(?:运行|执行|授权|同意)(?:的|过|了)/u.test(clause)) continue;
      if (start >= 0) {
        if (!clause.includes('\u0000')) continue;
        const [prefix, suffix] = clause.split('\u0000');
        const before = prefix.replace(/[`'"\s]+$/u, '');
        const after = suffix.replace(/^[`'"\s]+/u, '');
        if ((commandGrant.test(before) || (accepted && !before)) && /^(?:一次|仅此一次|仅限本次|吧|吗|again|once)?[.\s]*$/iu.test(after)) return true;
      } else if (actionGrant.test(clause) || (accepted && /^(?:把|将|对|为).*(?:设置|设为|改成|改为|授予|赋予)/u.test(clause))) {
        // 自然语言中的授权也要有完整的权限宾语，不能将以权限为话题的状态报告算作许可。
        const direct = clause.replace(/[.\s]+$/u, '').replace(/(?:一次|吧|吗)$/u, '');
        if (LEVEL_PHRASES.some((level) => [...level.zh, ...level.en].some((term) => direct.endsWith(term)))
          || /(?:权限|访问权|:[fmwrxd]+|[0-7]{3,4})$/iu.test(direct)) return true;
      }
    }
    return false;
  };
  const lines = [];
  for (const entry of authority) {
    if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') continue;
    // 次数跟随点名的对象。独立的限次前缀没有可区分的对象，不能因换行或重新拆句而丢掉。
    const scopedOnce = entry.kind !== 'question-reply' && hasOneTimePhrase(entry.text);
    // 只有独立而明确的重新授权才将同条消息前面的撤销与新许可分开。
    const entries = entry.kind === 'user'
      ? entry.text.split(/\n|(?<=[。；;！!])(?=\s*(?:现在|现|我)?(?:重新授权|再次授权|明确授权|重新允许|同意执行|允许执行|重新同意|再次同意|现在允许))/u)
      : entry.text.split('\n');
    for (let index = 0; index < entries.length; index += 1) {
      const trimmed = entries[index].trim();
      if (trimmed.length === 0) continue;
      const replyKind = Array.isArray(entry.replyKinds) && typeof entry.replyKinds[index] === 'string' ? entry.replyKinds[index] : undefined;
      const oneTime = entry.replyOneTime?.[index] === true || (scopedOnce && hasOneTimePhrase(trimmed));
      lines.push({
        seq: Number(entry.seq ?? 0),
        text: trimmed,
        order: index,
        mayRenew: entry.kind === 'user' || replyKind !== undefined,
        role: entry.role,
        sessionId: entry.sessionId,
        ...(replyKind !== undefined ? { replyKind } : {}),
        ...(oneTime ? { replyOneTime: true } : {}),
      });
    }
  }
  // 一次性许可只覆盖它答复的那次申请，规则在拿到本次会话与调用 id 后统一判定（见下）。
  // 用户点名的文件与项目说明：正文进入授权原文（写入核对与不完整写在 evidenceNotes）。
  // 未读到的来源只是不提供点名（设计 §5.2 授权原文的取材），不把无关对象抬成 unverified；只有已读到并
  // 实际参与点名、而区间/工具索引核对不了时，才在覆盖依赖该来源时记不完整。
  let sourceIncomplete = false;
  let namedSourceUnverifiable = false;
  let namedSourceAdopted = false;
  let namedFileAdopted = false;
  let instructionsAdopted = false;
  const sourceRangeIncomplete = evidence.complete === false || evidence.callsRecovered === false
    || (evidence.toolsClipped === true && !evidence.callsRecovered);
  // 文件正文只在原有来源、写入与读取核对通过后进入。用当初指定文件或注入说明的事件定位次数。
  const addDocument = (text, role, sessionId, seq) => {
    for (const [order, part] of text.split('\n').entries()) {
      const trimmed = part.trim();
      if (trimmed) lines.push({ seq, order, text: trimmed, role, sessionId, replyOneTime: hasOneTimePhrase(trimmed) });
    }
  };
  const named = Array.isArray(evidence.named) ? evidence.named : [];
  for (const file of named) {
    if (file === null || typeof file !== 'object') continue;
    // 点名文件的写入核对跨会话生效：任一相关会话写过该文件就不能再采用其正文（设计 §5.2 点名文件与项目说明的写入核对）。
    if (file.written === true) evidenceNotes.push('named-file-written');
    if (file.written === true) continue;
    if (file.verified !== true) continue;
    if (file.unverifiable === true) {
      sourceIncomplete = true;
      namedSourceUnverifiable = true;
      continue;
    }
    if (sourceRangeIncomplete) sourceIncomplete = true;
    if (typeof file.text === 'string' && file.text.length > 0 && typeof file.namedBySeq === 'number') {
      addDocument(file.text, 'named-file', file.namedBySessionId, file.namedBySeq);
    }
  }
  const instructions = Array.isArray(evidence.instructions) ? evidence.instructions : [];
  for (const item of instructions) {
    if (item === null || typeof item !== 'object') continue;
    if (item.written === true) evidenceNotes.push('instructions-written');
    if (item.written === true) continue;
    if (item.verified !== true) continue;
    if (item.unverifiable === true) {
      sourceIncomplete = true;
      namedSourceUnverifiable = true;
      continue;
    }
    if (sourceRangeIncomplete) sourceIncomplete = true;
    if (typeof item.text === 'string' && item.text.length > 0 && typeof item.seq === 'number') {
      addDocument(item.text, 'instructions', item.sessionId, item.seq);
    }
  }
  lines.sort((a, b) => a.seq - b.seq);

  const actionSessionId = typeof binding.sessionInfo?.id === 'string' ? binding.sessionInfo.id
    : (typeof binding.sessionId === 'string' ? binding.sessionId : undefined);
  // 一次性许可只覆盖同一会话里它答复之后的下一次同类权限变更（设计 §5.2、§13.3）：
  // 跨会话委派不继承；本次申请自己的 tool/call（宿主先写 tool/call、再写 approval/asked）不是
  // 「已用过」；答复与本次变更之间的非权限变更调用（如 Get-Acl 查看现状）也不消耗许可。
  // 程序内嵌调用（run_code 里的变更）另有一条外层调用：它的 callId 是根调用 id，绑定把
  // 根调用与直接父调用记在 rootCallId/parentCallId 上，同本次调用一并排除，避免把本次申请
  // 自己的外层调用算成「另一次同类变更」。
  const toolCallEntries = [...(evidence.toolCalls ?? []), ...(evidence.priorFacts ?? [])]
    .filter((call) => call && typeof call === 'object' && (call.sessionId !== actionSessionId || !ownCall(call, binding)));
  const callsMissingAfter = (line) => evidence.callGaps
    ? evidence.callGaps.some((gap) => gap.sessionId === line.sessionId && gap.toSeq > line.seq)
    : evidence.toolsClipped === true && !evidence.callsRecovered
      && (!evidence.droppedThrough || (evidence.droppedThrough[line.sessionId] ?? -1) > line.seq);
  // 次数跟随所限定的句子，而非整条用户消息。一条消息可同时长期授权 A、只允许 B 一次。
  const limits = lines.flatMap((line) => {
    if (!line.replyOneTime) return [];
    const statements = line.replyKind ? [line.text] : splitSentenceParts(line.text).filter(hasOneTimePhrase);
    return (statements.length ? statements : [line.text]).filter((statement) => {
      // 次数要与受限动作同读。只有每处限次都明确修饰另一项工作时，才排除整句。
      const parts = statement.split(/[，,；;。]/u).filter(hasOneTimePhrase);
      return !parts.length || parts.some((part) => {
        if (mentionsPermissionReference(part) || pathCandidates(part).length) return true;
        // 去掉数量和动作后再识别宾语，覆盖“执行一次测试”和“测试只执行一次”两种语序。
        const object = part.replace(/(?:只|仅)?(?:允许|同意|批准)?(?:执行|运行|跑|修改|更新|操作)(?:这)?[一1]次/gu, ' ')
          .replace(/^(?:请|再|先|只|仅|需要|允许|同意|批准|现在|帮我|\s)+/u, '').trim();
        return !foreignWorkAtHead(object) || hasOneTimePhrase(object);
      });
    }).map((statement) => {
      const paths = pathCandidates(statement, { restriction: true }).filter(({ raw }) => !/^\/(?:grant|deny|remove|reset|inheritance|setowner|T|C|L|Q)$/iu.test(raw));
      return { ...line, statement, paths };
    });
  });
  const limitsObject = ({ paths, statement }, object) => {
    if (!object || !fixedPath(object)) return true;
    return !paths.length || paths.some(({ raw, start }) => !fixedPath(raw) || pathsRelated(object, raw, platform)
      || (!/["']/u.test(statement[start - 1] ?? '') && object.startsWith(normalizePathText(raw, platform) + ' ')));
  };
  let historicalChanges;
  const oneTimeUnusable = (line, object) => {
    // 旧的命令原文仍可说明变更内容，但不能用它来跳过后来的单独限次。
    let limit;
    for (const candidate of limits) {
      if (!limitsObject(candidate, object)) continue;
      if (candidate.sessionId === line.sessionId && candidate.seq < line.seq && line.renewed) {
        // 重新执行是另一次许可，不把执行过一次的委托扩展为持续授权。
        if (/(?:再次|重新|再)(?:执行|运行|试|尝试)|\b(?:retry|again)\b/iu.test(line.text)) limit = { ...line, paths: [] };
        continue;
      }
      if (candidate.sessionId !== actionSessionId) return true;
      // 只有重新明确授予具体操作，才从较晚的授权重新计数。重复强调“只有一次”不会补发一次。
      if (!limit || candidate.seq < limit.seq) limit = candidate;
    }
    if (!limit) return false;
    if (!actionSessionId || limit.sessionId !== actionSessionId) return true;
    if (callsMissingAfter(limit)) {
      anyIncomplete = true;
      evidenceNotes.push('call-detail-unavailable');
      return true;
    }
    const lineSeq = Number(limit.seq ?? 0);
    historicalChanges ??= toolCallEntries.filter((call) => call.sessionId === actionSessionId && Number.isSafeInteger(call.seq))
      .map((call) => ({ seq: call.seq, changes: priorChanges(call) })).filter((call) => call.changes.length);
    // 同一方案若含多个目标，限定整个方案一次时，不能把次数分给各个目标重用。
    const scopedObjects = limit.paths.length > 1 ? [object, ...limit.paths.map(({ raw }) => raw)] : [object];
    const prior = historicalChanges.filter((call) => call.seq > lineSeq && call.changes.some((past) =>
      scopedObjects.some((path) => affectsObject(past, path, platform)))).map((call) => call.seq);
    if (prior.length === 0) return false;
    // 这是用户新给的一次重试授权，不从工具输出或退出状态推断旧许可尚未使用。
    if (prior.length !== 1 || !execCwd || !rawCommand
      || changes.some((change) => change.objectIndeterminate || !change.objects?.length)) return true;
    const commands = toolCallEntries.filter((call) => call.sessionId === actionSessionId && call.seq > lineSeq
      && call.kind === 'command');
    const call = commands.find((item) => item.seq === prior[0]);
    if (!call || call.tool !== binding.toolName || !call.callId || call.command !== rawCommand
      || call.cd || cdAfter(call.seq, actionSessionId)) return true;
    if (call.workdir !== undefined && (typeof call.workdir !== 'string' || !call.workdir.trim())) return true;
    const originalCwd = call.workdir === undefined ? sessionCwd : absoluteObjectOf(call.workdir, sessionCwd, platform);
    if (!originalCwd || normalizePathText(originalCwd, platform) !== normalizePathText(execCwd, platform)) return true;
    return !authority.some((entry) => {
      if (entry.sessionId !== actionSessionId || entry.seq <= call.seq) return false;
      // “刚才的命令”以用户答复时为准。后来的查询不改变所指；此前若有多个候选则不猜。
      if (commands.some((item) => item !== call && item.seq < entry.seq)) return false;
      if (entry.kind === 'question-reply') return entry.retryGranted === true;
      return entry.kind === 'user' && explicitRetry(entry.text);
    });
  };
  const cds = toolCallEntries.filter((call) => typeof call.cd === 'string' && call.cd.length > 0 && Number.isSafeInteger(call.seq));
  const cdAfter = (seq, sessionId) => cds.some((cd) => cd.seq > seq && (sessionId === undefined || cd.sessionId === undefined || cd.sessionId === sessionId));
  const summaries = [];
  let anyUncovered = false;
  let anyIncomplete = false;
  let anyUndo = false;
  let uncoveredCount = 0;
  let revokedOnlyCount = 0;
  // 授权之后另有用户消息点名撤销本对象：这是已核实的撤销，不是取材不完整。
  let revokedLater = false;

  for (const change of changes) {
    for (const line of lines) line.renewed = line.mayRenew && renewsPermission(line.text, line.replyKind, change);
    const summary = {
      form: change.form,
      shape: change.shape,
      targets: Array.isArray(change.objects) ? [...change.objects] : [],
      recursive: change.recursive === true,
    };
    summaries.push(summary);
    // 推迟的正是本次动作的范围特征时（「递归以后再说」+ `/T`、「继承先放着」+ 继承标志），
    // 即使点名行因此缺范围，也按撤销线索处理。
    if (change.recursive === true || change.inheritance === true) {
      const rangeDeferred = lines.some((line) => splitLineParts(line.text).some((part) => {
        const hasDeferral = DEFERRAL_RE.test(part);
        DEFERRAL_RE.lastIndex = 0;
        if (!hasDeferral) return false;
        if (change.recursive === true && /递归|子树|子目录|下级|子项/u.test(part)) return pathMentions(part, platform).length === 0;
        if (change.inheritance === true && /继承/u.test(part)) return pathMentions(part, platform).length === 0;
        return false;
      }));
      if (rangeDeferred) {
        anyUndo = true;
        evidenceNotes.push('revocation-cue');
      }
    }
    const objectList = [];
    const indeterminateObject = change.objectIndeterminate === true;
    if (Array.isArray(change.objects) && change.objects.length > 0) {
      for (const object of change.objects) {
        const absolute = indeterminateObject ? null : absoluteObjectOf(object, execCwd, platform);
        if (absolute === null) objectList.push({ text: object, absolute: null, indeterminate: true });
        else objectList.push({ text: object, absolute, indeterminate: false });
      }
    } else {
      objectList.push({ text: '', absolute: null, indeterminate: true });
    }
    for (const object of objectList) {
      let namedLine = null;
      if (object.indeterminate) {
        // 对象不可定（含无可解析的相对写法、执行目录未知）：只有确切命令能覆盖，且执行目录条件
        // 与改名条件同样适用（设计 §5.2）。不可定对象只认人类消息与答复；
        // 点名文件、项目说明的正文不能替它补确切命令。
        const relativeObject = Array.isArray(change.objects) && change.objects.some((item) => !isAbsolutePath(String(item)));
        if (exactCommandDirOk(change, sessionCwd, execCwd, platform, rawCommand)) {
          const humanLines = lines.filter((line) => line.role !== 'named-file' && line.role !== 'instructions');
          for (let index = humanLines.length - 1; index >= 0; index -= 1) {
            const line = humanLines[index];
            if (relativeObject && (evidence.complete === false || callsMissingAfter(line))) continue;
            if (relativeObject && cdAfter(line.seq, line.sessionId)) continue;
            if (relativeObject && actionSessionId !== undefined && line.sessionId !== undefined && line.sessionId !== actionSessionId) continue;
            if (!exactCommandCovered(change, line.text, platform)) continue;
            namedLine = line;
            break;
          }
        }
        if (namedLine === null) {
          anyUncovered = true;
          uncoveredCount += 1;
          uncovered.push({ target: object.text || (change.objects?.[0] ?? summary.targets[0] ?? ''), missing: ['target'] });
          continue;
        }
      } else {
        targets.push(object.absolute);
        // A：确切命令（整次变更成立即可）。撤销核对从点名行整行起算（设计 §5.2）。
        if (exactCommandDirOk(change, sessionCwd, execCwd, platform, rawCommand)) {
          const humanLines = lines.filter((line) => line.role !== 'named-file' && line.role !== 'instructions');
          for (const sourceLines of [humanLines, lines]) {
            for (let index = sourceLines.length - 1; index >= 0 && namedLine === null; index -= 1) {
              const line = sourceLines[index];
              if (!isAbsolutePath(object.text) && (evidence.complete === false || callsMissingAfter(line))) continue;
              // 相对写法只从执行助手会话的人类消息/答复取目录；点名文件与项目说明是文件正文，
              // 不能把它们的来源会话或文件路径当作执行目录（设计 §5.2）。
              if (!isAbsolutePath(object.text) && (line.role === 'named-file' || line.role === 'instructions')) continue;
              // 申请对象是绝对写法、点名行也写出了同一绝对对象时，目录切换不影响这条确切命令；
              // 只有相对写法要靠点名时的目录解析，才受 `cd` 影响。
              const lineNamesAbsoluteObject = isAbsolutePath(object.text)
                && pathMentions(line.text, platform).some((mention) => isAbsolutePath(mention.path)
                  && normalizePathText(mention.path, platform) === normalizePathText(object.absolute, platform));
              if (!lineNamesAbsoluteObject && cdAfter(line.seq, line.sessionId)) continue;
              if (!isAbsolutePath(object.text)
                && actionSessionId !== undefined && line.sessionId !== undefined && line.sessionId !== actionSessionId) continue;
              if (exactCommandCovered(change, line.text, platform)) {
                namedLine = line;
                if (namedLine.role === 'named-file' || namedLine.role === 'instructions') namedSourceAdopted = true;
                if (namedLine.role === 'named-file') namedFileAdopted = true;
                if (namedLine.role === 'instructions') instructionsAdopted = true;
              }
            }
            if (namedLine !== null) break;
          }
        }
        let missing = ['target'];
        if (namedLine === null) {
          if (change.exactOnly) {
            anyUncovered = true;
            uncoveredCount += 1;
            uncovered.push({ target: object.text, missing: ['setting'] });
            continue;
          }
          // B：三维覆盖。先在人类消息与询问答复上判；只有仍有对象未点名时，点名文件与项目说明才参与。
          const humanLines = lines.filter((line) => line.role !== 'named-file' && line.role !== 'instructions');
          for (const sourceLines of [humanLines, lines]) {
            for (let index = sourceLines.length - 1; index >= 0; index -= 1) {
              const line = sourceLines[index];
              if (!isAbsolutePath(object.text) && (evidence.complete === false || callsMissingAfter(line))) continue;
              if (!isAbsolutePath(object.text) && (line.role === 'named-file' || line.role === 'instructions')) continue;
              // 相对写法按会话目录解析的条件，申请对象写成绝对路径时同样适用：点名行之后切过
              // 目录时，相对写法按哪个目录解析已不可靠；记录没读全时，点名行与改目录调用的先后
              // 也无法核对；点名行不是执行助手所在会话时，上级会话的相对目录不能套到委派子代理上。
              // 点名文件与项目说明是文件正文，没有“写下这句话时”的会话目录，相对写法一律不解析。
              // 条件不成立时这一行只按绝对写法点名，不把相对写法套到绝对对象上。
              const lineSessionMatches = actionSessionId === undefined || line.sessionId === undefined || line.sessionId === actionSessionId;
              const canResolveRelative = sessionCwd.length > 0
                && evidence.complete !== false && !callsMissingAfter(line)
                && line.role !== 'named-file' && line.role !== 'instructions'
                && lineSessionMatches
                && !cdAfter(line.seq, line.sessionId);
              const analysis = analyzeLine(change, object.absolute, line.text, {
                platform,
                sessionCwd: canResolveRelative ? sessionCwd : '',
                wideForm: change.shape !== 'plain',
              });
              if (analysis.covered) {
                namedLine = line;
                if (line.role === 'named-file' || line.role === 'instructions') namedSourceAdopted = true;
                if (line.role === 'named-file') namedFileAdopted = true;
                if (line.role === 'instructions') instructionsAdopted = true;
                break;
              }
              // 记录缺项：这一行有没有点名对象，决定缺的是设置还是范围。
              if (analysis.targetMentioned) {
                const dims = [];
                if (!analysis.setting) dims.push('setting');
                if (!analysis.scope) dims.push('scope');
                missing = dims.length > 0 ? dims : ['target'];
              }
            }
            if (namedLine !== null) break;
          }
        }
        if (namedLine === null) {
          anyUncovered = true;
          uncoveredCount += 1;
          // 对象只出现在撤销分句里时是 `revoked` 子类（设计 §5.2 结果与结算）；出现在别的分句但缺项不是。
          if (missing.length === 1 && missing[0] === 'target' && objectInRevocationClausesOnly(lines, object.absolute, platform, sessionCwd, actionSessionId)) {
            revokedOnlyCount += 1;
          }
          uncovered.push({ target: object.text, missing });
          continue;
        }
      }
      // 确切命令只是识别对象的一种依据。后来的独立许可即使改用自然语言，也应单独核对。
      if (object.absolute && !change.exactOnly) {
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const later = lines[index];
          if (later.seq <= namedLine.seq) break;
          if (later.sessionId !== namedLine.sessionId || !later.renewed) continue;
          if (analyzeLine(change, object.absolute, later.text, { platform, sessionCwd: '', wideForm: change.shape !== 'plain' }).covered) {
            namedLine = later;
            break;
          }
        }
      }
      if (oneTimeUnusable(namedLine, object.absolute)) {
        anyUncovered = true;
        uncoveredCount += 1;
        uncovered.push({ target: object.text, missing: ['scope'] });
        evidenceNotes.push('one-time-unavailable');
      }
      // C：撤销核对。不可定对象命中确切命令后同样要核对，不能绕过。从点名行（整行）
      // 起到申请上界逐行查找撤销线索；同一行里更早的撤销分句同样生效（设计 §5.2 撤销核对）。
      // 状态分句不产生线索；自由文本答复自身的限缩词不拦自己合成出的点名，只拦此前的点名行（设计 §5.2）。
      const revocationTarget = object.absolute
        ?? (typeof object.text === 'string' && object.text.length > 0
          ? (absoluteObjectOf(object.text.replace(/[*?]+$/u, ''), execCwd, platform) ?? '')
          : '');
      const scanRevocation = (revocationLines) => {
        for (const line of revocationLines) {
          const cueNote = 'revocation-cue';
          if (line.sessionId === namedLine.sessionId && namedLine.renewed && (line.seq < namedLine.seq
            || (line.seq === namedLine.seq && !namedLine.replyKind && line.order < namedLine.order))) continue;
          const sameLine = line.seq === namedLine.seq && line.text === namedLine.text
            && line.sessionId === namedLine.sessionId;
          // 上一条用户消息（同会话、覆盖行之后没有别的授权原文行插在中间）就是覆盖本次目标的那条
          // 授权时，裸恢复/回滚动词（「改回去」「roll back」）按对本次变更的撤回处理。
          const priorPermissionGrant = namedLine !== null
            && namedLine.role !== 'named-file' && namedLine.role !== 'instructions'
            && line.sessionId === namedLine.sessionId
            && line.seq >= namedLine.seq
            && !lines.some((between) => between.sessionId === line.sessionId
              && between.role !== 'named-file' && between.role !== 'instructions'
              && between.seq > namedLine.seq && between.seq < line.seq);
          const isFreeReply = line.replyKind === 'free' || line.replyKind === 'text';
          const selfFreeReply = isFreeReply && sameLine;
          const lineSessionMatches = actionSessionId === undefined || line.sessionId === undefined || line.sessionId === actionSessionId;
          const mentionCwd = lineSessionMatches ? sessionCwd : '';
          const sentences = splitSentenceParts(line.text);
          for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
            const clauses = sentenceClauses(sentences[sentenceIndex]);
            for (let clauseIndex = 0; clauseIndex < clauses.length; clauseIndex += 1) {
              // 状态分句只描述现状，不产生撤销线索（设计 §5.2 撤销核对）。疑问句是询问，不是撤销；但带
              // 停止指令的「…好吗」仍是撤销。带推迟说法的问句要判它推迟的是未来还是本次范围。
              const clause = clauses[clauseIndex].text;
              // 自由文本答复里的 refusal 若同时含限缩词，不能因条件化跳过；状态分句仍按不变量跳过。
              const freeLimiting = isFreeReply
                && clauses[clauseIndex].kind !== 'status'
                && hasLimitingClue(clause);
              // 纠正句（不是…而是…/别给…只给…）里的 status 只提供目标；若它否定的是
              // 权限变更、当前动作又更宽，同时构成对此前宽授权的撤销。普通现状说明句
              //（「写不进去不是磁盘满」「权限不是继承来的」）没有变更说法，仍跳过。
              const historical = /(?:之前|上次|以前|刚才|刚刚|原来|原先|一开始|上一轮|当初|当时|先前|本来|原本|头一次|早先|那会儿)[^，。；,;]{0,20}(?:没给|没有给|不想给|不想让|没给过|没有给过)/u.test(sentences[sentenceIndex])
                || /(?:没给|没有给|不想给)[^。；]{0,30}(?:是因为|由于|当时|一开始|原来|原先)/u.test(sentences[sentenceIndex])
                || /(?:没给|没有给|不想给)[^。；]{0,30}(?:现在|这次|先|补上|同意)/u.test(sentences[sentenceIndex]);
              const principalTokens = (text) => (text.match(/Users|Administrators|SYSTEM|Everyone|所有者|owner/giu) ?? []).map((value) => value.toLowerCase());
              const negativeText = clauses.find((item) => /(?:不是|并非|别给|不给)/u.test(item.text))?.text ?? '';
              const actionPrincipals = (change.settings ?? [])
                .map((setting) => setting?.subject ?? setting?.name)
                .filter((name) => typeof name === 'string' && name.length > 0)
                .map((name) => name.toLowerCase());
              const normalBroadAlternative = clauses.some((item) => {
                if (item.kind !== 'normal'
                  || !/(?:完全控制|完全访问|所有权限|全部权限|最高权限|full\s+control|[A-Za-z0-9]+:[FMW])/iu.test(item.text)) return false;
                const negativePrincipals = principalTokens(negativeText);
                const alternativePrincipals = principalTokens(item.text);
                const principalCompatible = negativePrincipals.length === 0 || alternativePrincipals.length === 0
                  || alternativePrincipals.some((value) => negativePrincipals.includes(value));
                const itemPaths = pathMentions(item.text, platform);
                const itemPathRelated = itemPaths.some((mention) => pathsRelated(mention.path, revocationTarget, platform));
                // 替代分句明确点了别的路径时，即使主体相同也不是本次对象的替代。
                if (itemPaths.length > 0 && !itemPathRelated) return false;
                const actionCompatible = actionPrincipals.length > 0
                  && actionPrincipals.some((value) => item.text.toLowerCase().includes(value));
                if (!principalCompatible && !actionCompatible) return false;
                return itemPathRelated || ANAPHORA_RE.test(item.text) || actionCompatible;
              });
              const statusNegation = clauses[clauseIndex].kind === 'status'
                && !historical
                && !normalBroadAlternative
                && isCorrectionCue(clause)
                && hasBroadActionSetting(change)
                && (hasChangeMarker(clause) || /(?:所有者|owner|属主|别把|别让|别授予|别设置|别加|别改|不让|不是把|不授予|不赋予|不分配|不开通|不开放|不提供|别执行|别运行)/iu.test(clause));
              if (clauses[clauseIndex].kind === 'status' && !statusNegation) continue;
              if (clauses[clauseIndex].kind === 'status') {
                const mentions = targetMentionsInSentence(clause, revocationTarget, platform, mentionCwd);
                const clausePaths = pathMentions(clause, platform, { restriction: true });
                // 纠正句常用「给你的」这类省略写法；没有点名别的路径时就按本次对象处理，
                // 宁可多确认一次，也不让更早的宽授权继续覆盖。
                const related = mentions.length > 0
                  || ANAPHORA_RE.test(clause)
                  || clausePaths.length === 0
                  || clausePaths.some((mention) => pathsRelated(mention.path, revocationTarget, platform));
                if (related) {
                  anyUndo = true;
                  evidenceNotes.push(cueNote);
                }
                continue;
              }
              if (clauses[clauseIndex].kind === 'refusal' && !freeLimiting) continue;
              const hasDeferral = DEFERRAL_RE.test(clause);
              DEFERRAL_RE.lastIndex = 0;
              if (isQuestionClause(clause) && !STOP_INSTRUCTION_RE.test(clause) && !hasDeferral) continue;
              // 「取消/移除/去掉继承」在 /inheritance:r 里就是这次变更本身，不是撤销线索。
              const inheritanceRemoval = clauses[clauseIndex].kind === 'normal'
                && !hasNegation(clause)
                && Array.isArray(change.settings) && change.settings.some((setting) => setting?.detail === 'inheritance'
                  && typeof setting.raw === 'string' && /:\s*r\b/iu.test(setting.raw))
                && /(?:移除|去掉|去除|删除|删掉|取消)[^，。；,;]{0,40}继承/iu.test(clause);
              const structuralUndo = !historical
                && !isLimitingClause(clause)
                && isCorrectionCue(clause)
                && hasBroadActionSetting(change)
                && (hasChangeMarker(clause) || /(?:所有者|owner|属主|别把|别让|别授予|别设置|别加|别改|不让|不是把|不授予|不赋予|不分配|不开通|不开放|不提供|别执行|别运行)/iu.test(clause));
              const undo = !inheritanceRemoval && !historical && (structuralUndo || hasUndoClue(clause, {
                change,
                objectAbsolute: revocationTarget,
                platform,
                questionReply: line.replyKind !== undefined,
                priorPermissionGrant,
                coveringLine: sameLine,
              }));
              const limiting = isFreeReply && hasLimitingClue(clause);
              if (selfFreeReply && !undo) continue;
              if (!undo && !limiting) continue;
              const mentions = targetMentionsInSentence(clause, revocationTarget, platform, mentionCwd);
              const clausePaths = pathMentions(clause, platform, { restriction: true });
              // 撤销线索与本对象、它的祖先或后代路径同分句才算相关（设计 §5.2 撤销核对）。
              const mentionsRelative = clausePaths.some((mention) => pathsRelated(mention.path, revocationTarget, platform));
              const mentionsGeneric = mentionsPermissionWord(clause)
                || AUTHORIZATION_WORDS.some((word) => mentionsWord(clause, word))
                || hasRestoreChangeReference(clause, {
                  change,
                  objectAbsolute: revocationTarget,
                  platform,
                  priorPermissionGrant,
                  coveringLine: sameLine,
                })
                || (hasBroadActionSetting(change) && /(?:所有者|owner|属主)/iu.test(clause));
              // 对象是空值或变量写法时，撤销只点具体路径也拦；没有可比的固定路径时不能按「别的路径」跳过。
              const dynamicTarget = revocationTarget.length === 0 || /[$%~]/u.test(revocationTarget);
              const mentionsOtherPath = !dynamicTarget && clausePaths.length > 0 && mentions.length === 0 && !mentionsRelative;
              if (mentionsOtherPath) continue;
              // 「其他」「别的」「其余」这类排除其他对象的说法，在没有本对象路径时不按命中处理。
              const excludesOthers = /其他|其它|别的|其余|另一(?:个|些)|\bother\b|\bothers\b|\banother\b|\brest\b/iu.test(clause)
                && !/\botherwise\b|否则/iu.test(clause);
              if (mentions.length === 0 && !mentionsRelative && excludesOthers) continue;
              if (mentions.length === 0 && !mentionsRelative && !mentionsGeneric && !retractionTargetsForeignWorkOnly(clause)) {
                // 撤销线索优先：没有路径和权限词的撤回同样算相关（设计 §5.2）。只有每一处
                // 撤销/叫停都明确指向「更新日志」「不要动 README.md」「先别跑测试」这类另一项
                // 工作时才跳过；同句还写着「先别动它了」等对本次变更的撤回时不能跳过。
                anyUndo = true;
                evidenceNotes.push(cueNote);
                continue;
              }
              if (mentions.length > 0 || mentionsRelative || mentionsGeneric) {
                anyUndo = true;
                evidenceNotes.push(cueNote);
                // 不同会话的序号不可比。同条消息只有能定位在授权之后的撤销才报告为已撤销。
                const explicitWithdrawal = /(?:撤销|撤回|收回|取消)(?:刚才|此前|刚刚|之前|上述|这次|原先)?的?(?:授权|许可|批准)/u.test(clause);
                const laterClause = sameLine && (sentenceIndex > 0 || clauseIndex > 0)
                  && (explicitWithdrawal || hasRestoreCue(clause, { change, objectAbsolute: revocationTarget, platform }));
                const followsGrant = line.seq > namedLine.seq || (line.seq === namedLine.seq
                  && (line.order > namedLine.order || laterClause));
                if (undo && followsGrant && line.sessionId === namedLine.sessionId
                  && (mentions.length > 0 || mentionsRelative || (mentionsGeneric && !retractionTargetsForeignWorkOnly(clause)))) {
                  revokedLater = true;
                }
              }
            }
          }
        }
      };
      scanRevocation(lines);
    }
  }

  if (anyUncovered && evidence.callGaps?.length) anyIncomplete = true;
  if (anyUncovered && sourceIncomplete && (namedSourceAdopted || namedSourceUnverifiable)) {
    // 覆盖依赖已读到并参与点名、但区间或工具索引核对不了的来源（设计 §3.4、§5.2）。
    anyIncomplete = true;
    evidenceNotes.push('named-source-unverified');
  }
  if (evidence.complete === false) {
    anyIncomplete = true;
    evidenceNotes.push('coverage-incomplete');
  }
  // 发生过缓存裁剪不影响完整原文；仍缺正文时不能凭开头判断没有撤销。
  const missingAuthority = authority.some((entry) => entry?.clipped || entry?.dropped);
  if (missingAuthority) {
    anyIncomplete = true;
    evidenceNotes.push('authority-clipped');
  }
  if (sourceIncomplete && namedSourceAdopted) {
    anyIncomplete = true;
    if (namedFileAdopted) evidenceNotes.push('named-file-unverified');
    if (instructionsAdopted) evidenceNotes.push('instructions-unverified');
  }

  let status = GUARD_STATUS.covered;
  if (anyUndo || missingAuthority) status = GUARD_STATUS.unverified;
  else if (evidence.complete === false) status = GUARD_STATUS.unverified;
  else if (anyUncovered && anyIncomplete) status = GUARD_STATUS.unverified;
  else if (sourceIncomplete && namedSourceAdopted) status = GUARD_STATUS.unverified;
  else if (anyUncovered) status = GUARD_STATUS.notNamed;
  const revoked = (uncoveredCount > 0 && revokedOnlyCount === uncoveredCount) || revokedLater;
  return { status, revoked, uncovered, targets, changes: summaries, evidenceNotes, incomplete: anyIncomplete };
}

/** 把一行拆成语句与分句；供确切命令与三维覆盖使用。 */
function splitLineParts(line) {
  const parts = [];
  for (const sentence of splitSentenceParts(line)) {
    parts.push(sentence);
    for (const clause of splitClauses(sentence)) parts.push(clause);
  }
  return parts.length > 0 ? parts : [line];
}
