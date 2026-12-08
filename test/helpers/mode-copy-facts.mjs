/**
 * 关键事实检查器：mode 帮助「总开关」首段与空全局默认条目 reason（design §7.2.1／§7.2.0）。
 *
 * 只处理这两处普通说明的事实；不做自然语言全等义证明——把句子拆成短概念（子句），
 * 按概念与关系逐项判定。总开关的事实组＝开态两个审查义务＋关态四事实：新请求不
 * 接管、在途请求按开始时的规则走完、已写入的策略与记录保留、新请求按宿主原审批
 * 流程处理。正例与反例共用同一规则。检查器只证明：所列明确事实是否在场、所列
 * 正反例是否按预期通过／报缺失；不声称能判定任意等义改写，也不证明自然语言全等义。
 */

/** 子句切分：句号／分号／换行为子句边界（中英句点同列；冒号不切，保持「条件：结果」同子句）。 */
function clausesOf(text) {
  return String(text ?? '')
    .split(/[。；;.\n]/u)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/** 关闭态标记：「完全不接管」选项标签与中英常用关闭说法。 */
const OFF_MARKER = /关闭|关掉|\boff\b|完全(?:不|无|没有)[^。；;]{0,8}接管|no take[- ]?over|do not take over/iu;
const ON_MARKER = /开启|打开|\b(?:when\s+)?on\b/iu;

/** 否定接管：子句声明不接管（中英否定式与「不再处理」表述）。 */
const NEG_TAKEOVER =
  /(?:不|无|未|没有)[^\n，。；;:,]{0,6}接管|(?:不|无|未|没有)任何接管|does not take over|do not take over|takes? over nothing|takes? over no|not take over|no take[- ]?over|without take[- ]?over|(?:不再|no longer)[^\n，。；;:,]{0,10}接管|(?:不再|no longer)(?:处理|由)/iu;

/** 肯定接管：子句出现接管动作（中英）。 */
const AFF_TAKEOVER = /接管|takes? over|take[- ]?over|handled (?:by|here)/iu;

/** 每次接管提及分别判极性，关态另一处“不接管”不能掩盖肯定接管。 */
function takeoverStates(text) {
  return [...text.matchAll(new RegExp(AFF_TAKEOVER.source, 'giu'))].map((match) => {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const negative = /(?:不|无|未|没有)(?:进行|任何|正常|再|会|由|处理){0,2}\s*$|\b(?:not|never|no|without|no longer)\s*$/iu.test(before)
      || /^\s*(?:nothing|no\b)/iu.test(after);
    const cancelled = /(?:并非|不是|不能说|不再)[^，。；;]{0,10}(?:不|无|未|没有)(?:进行|任何|正常|再|会|由|处理){0,2}\s*$|\b(?:it is not true that|it is not the case that|cannot say that|no longer)[^,.;]{0,48}(?:not|no|without)\s*$/iu.test(before);
    return !negative || cancelled;
  });
}

/** 关态新请求不接管的两种表述：接管被否定，或显式「不再由／不再处理」。 */
const NO_TAKEOVER_NEW = /不再由[^。；，,]{0,12}(?:插件|本插件)?接管|不再(?:处理|接管)|(?:are\s+)?no longer handled|no longer takes?|no longer handles/iu;
/** 新请求对象（中英）。 */
const NEW_REQUEST = /新[^。；，,]{0,6}(?:升权|审批)?请求|new (?:escalation |approval )?requests?/iu;

/** 在途请求对象（中英：已在审查／排队中／in flight）。 */
const INFLIGHT =
  /(?:已在|正在|在途|已进入)[^。；，,]{0,10}(?:审查|排队|处理)|排队中|(?:already|still)\s+(?:reviewing|queued|in flight|started)|requests? already/iu;
/** 在途请求继续的表述：走完／按开始时（原有）规则并带继续动词／finish under rules。 */
const FINISH =
  /走完|(?:按|循)[^。；，,]{0,12}(?:开始时|自身|原有|原来)(?:的)?规则[^。；，,]{0,6}(?:走完|完成|继续|执行|处理|运行|结算)|(?:finish(?:es)?|complete[sd]?|continue[sd]?|run to completion)[^,;.]{0,60}(?:rules in force|starting rules|rules when)|(?:rules in force|starting rules)[^,;.]{0,40}(?:finish|complete|run)/iu;
/** 在途请求被中止／取消的反转表述。 */
const ABORT_INFLIGHT = /(?:中止|取消|终止|作废|丢弃)|(?:abort(?:ed)?|cancel(?:led|s)?|discarded?)/iu;

/** 保留对象与保留动词（中英：审批策略／身份／审查记录／会话模型选择）。 */
const PERSIST_OBJECT = /(?:审批策略|策略|审查记录|记录|会话模型选择|身份)|(?:policies|records?|choices|identit(?:y|ies))/iu;
const PERSIST_VERB = /保留|不撤销|不回(?:撤|翻)|不会被(?:删除|撤销|清除)|都在|均保留|(?:are |is |all )?kept|stay|not revoked|not rolled back|remain/iu;
/** 撤销／删除的反转表述。 */
const REVOKE = /撤销|回(?:撤|翻)|删除|清除|作废|(?:revoke|roll(?:ed)? back|delete|clear|discard)/iu;

/** 宿主流程照常（中英；含「按宿主原审批流程处理」的正面表述）。 */
const HOST_FLOW_KEPT =
  /宿主[^。；]{0,14}?(?:审批|许可)[^。；]{0,14}?(?:不受影响|不会[^。；]{0,6}改变|保持原样|照常|不变|原样|处理)|(?:按|走|遵循)宿主[^。；]{0,4}原(?:审批|许可)流程|(?:不影响|不改变|不触碰)宿主|宿主(自身)?的?(审批|许可)(流程|过程)?(照常|保持原样|不受影响)|(host|host's?)[^,;.]{0,20}?(approval|approvals)[^,;.]{0,40}?(untouched|unaffected|unchanged|stays|left untouched|keep|original flow|follows)|follow[s]?[^,;.]{0,30}host[^,;.]{0,30}(?:approval|original)/iu;
/** 宿主流程被改变的反转表述。 */
const HOST_FLOW_REVERSED =
  /宿主[^。；]{0,24}(?:受到影响|会改变|被改变)|(?:不再|并非|不是)[^。；]{0,8}(?:不受影响|保持原样)|host[^.;]{0,48}(?:is affected|is changed|not untouched|not unaffected|not unchanged)/iu;

/** 只看概念前后的有限动作否定；不把另一义务或另一分支的否定借给当前概念。 */
function conceptPolarity(text, concept) {
  let found = false;
  for (const match of text.matchAll(new RegExp(concept.source, concept.flags.replace('g', '') + 'g'))) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (/(?:不正常|不做|不经|不进行|不执行|不经过|不通过|无需|无须|不用|省略|跳过|没有|不包含|without|excluding|not|no|never|skip|skips|omits?)(?:\s+(?:a|an|the|any|do|perform|run|conduct|include))*\s*$/iu.test(before)) return false;
    if (/^\s*(?:不做|不执行|不进行|不参与|(?:is|are)\s+(?:not\s+(?:performed|run|included)|omitted|skipped)|does not run|doesn['’]t run)/iu.test(after)) return false;
    found = true;
  }
  return found;
}

/** 逗号只在出现下一开关标记时切开，保留当前状态与后续动作的联系。 */
const modeClauses = (text) => clausesOf(text).flatMap((part) => part.split(/(?=(?:关闭|关掉|开启|打开|when\s+(?:on|off)\b|off\s*:|on\s*:))/iu)).filter(Boolean);
const PARTS = { rule: /规则(?:检查|筛查|审查)?|rule(?: check| screen)?/iu, llm: /LLM(?:\s*审查|\s*review)?|模型(?:独立)?审查|model review|review by the (?:LLM|model)/iu };

/**
 * 分析前归一：把选项标签（现行「不接管审批」／"Leave approvals to DSH"，requirements §6.4.2 第 498 行；
 * 旧标签「完全不接管」／"Do not take over" 仍见于旧改写稿）替换为中性关闭标记（「关闭档」／off）——
 * 标签自身含“接管／take over”字样，会为关态子句制造一个否定接管实例，掩盖“新请求仍被接管”一类反转；
 * 新标签不含“关闭”字样，不归一则关态子句根本不会被识别为关态。
 * @param {string} text - 待检文本。
 * @returns {string} 归一后的文本。
 */
const normalizeModeText = (text) => String(text ?? '')
  .replaceAll('完全不接管', '关闭档')
  .replaceAll('不接管审批', '关闭档')
  .replace(/\bdo not take over\b/giu, 'off')
  .replace(/\bleave approvals to dsh\b/giu, 'off');

/**
 * 检查一段 mode 帮助文本是否承载总开关全部关键事实。
 * @param {string} text - 待检文本（现行文案或改写文案，中英均可）。
 * @returns {string[]} 缺失事实／反转清单；空数组＝全部事实在场。
 */
export function checkModeHelpFacts(text) {
  const clauses = modeClauses(normalizeModeText(text));
  const missing = [];
  // 正常接管的隐含开态与显式 on 均可；两个审查义务分别核对，排除任一个都不能靠另一个补足。
  const onClauses = clauses.filter((part) => !OFF_MARKER.test(part) && AFF_TAKEOVER.test(part) && !NEG_TAKEOVER.test(part) && conceptPolarity(part, AFF_TAKEOVER));
  for (const [id, concept] of [['on-rule-check', PARTS.rule], ['on-llm-review', PARTS.llm]]) {
    const relevant = onClauses.filter((part) => concept.test(part));
    const offRunsIt = clauses.some((part) => OFF_MARKER.test(part) && AFF_TAKEOVER.test(part) && !NEG_TAKEOVER.test(part) && concept.test(part) && conceptPolarity(part, concept));
    if (!relevant.length || relevant.some((part) => !conceptPolarity(part, concept)) || offRunsIt) missing.push(id);
  }
  const offClauses = clauses.filter((part) => OFF_MARKER.test(part) && !ON_MARKER.test(part));
  // 关态事实一：新请求不接管（关态子句里新请求对象＋否定接管或显式不再处理）。
  const newNoTakeover = (part) => NEW_REQUEST.test(part) && (NO_TAKEOVER_NEW.test(part) || takeoverStates(part).includes(false));
  if (!offClauses.some(newNoTakeover)) missing.push('off-no-takeover');
  // 关态反转：关态子句出现任何肯定接管（含“不接管但插件仍接管”式混述），除显式
  // “不再由／不再处理”表述外即报反转。
  if (offClauses.some((part) => takeoverStates(part).some(Boolean) && !NO_TAKEOVER_NEW.test(part))) missing.push('off-reversal');
  // 关态事实二：在途／排队请求按开始时的规则走完；关态把在途请求中止／作废是反转。
  if (!clauses.some((part) => INFLIGHT.test(part) && FINISH.test(part))) missing.push('off-inflight-continues');
  if (offClauses.some((part) => INFLIGHT.test(part) && ABORT_INFLIGHT.test(part))) missing.push('off-inflight-reversal');
  // 关态事实三：已写入的策略／身份／记录／选择保留；关态撤销或删除是反转。
  if (!clauses.some((part) => PERSIST_OBJECT.test(part) && PERSIST_VERB.test(part))) missing.push('off-policies-persist');
  if (offClauses.some((part) => PERSIST_OBJECT.test(part) && REVOKE.test(part) && !PERSIST_VERB.test(part))) missing.push('off-persist-reversal');
  // 关态事实四：新请求按宿主原审批流程处理；宿主流程被改变是反转。
  const hostReversal = clauses.some((part) => HOST_FLOW_REVERSED.test(part));
  if (!clauses.some((part) => HOST_FLOW_KEPT.test(part)) || hostReversal) missing.push('host-flow-unaffected');
  return missing;
}

/**
 * 检查空全局默认条目 reason 是否承载其关键事实：全局（作用域）＋审查模型（对象）＋未设置（状态）。
 * @param {string} text - 待检 reason 文案。
 * @returns {string[]} 缺失事实／反转清单；空数组＝全部事实在场。
 */
export function checkEmptyGlobalReasonFacts(text) {
  const value = String(text ?? '');
  const missing = [];
  const global = /全局|\bglobal\b/iu;
  const object = /审查模型|审查用的模型|reviewer model|review model/iu;
  const parts = clausesOf(value).flatMap((part) => part.split(/[，,]|(?=会话|\bsession\b)/iu));
  const relevant = parts.filter((part) => global.test(part) && object.test(part));
  if (!parts.some((part) => global.test(part))) missing.push('scope-global');
  if (!relevant.length) missing.push('object-reviewer-model');
  if (!relevant.some((part) => /未设置|没有设置|尚未设置|\bnot set\b|\bunset\b/iu.test(part))) missing.push('state-unset');
  // 状态只绑定同一全局审查模型，另一会话模型已设置不构成反转。
  if (relevant.some((part) => /已设置|已经设置|\bis set\b|\balready set\b/iu.test(part))) missing.push('state-set-reversal');
  return missing;
}
