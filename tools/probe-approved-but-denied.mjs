/**
 * 一次性取证脚本：区分「审批请求获 `allowed-once` 决定后，该调用仍以拒绝文本收场」与
 * 「申请过且被拒」两类情形，不把正常拒绝混称审批过。
 *
 * 判据：按审批实例（`callId`＋`approvalId`/`id` 组合键）关联——公开设计允许同一 `callId`
 * 再投递独立审批，不同审批不合并、不互相覆盖。同一实例取最终决定（多次 `approval/decided`
 * 取最后一个）。`tool/result` 只带 `callId`：结果按时间戳配给「基准事件（决定，无决定时退
 * 回申请）不晚于结果时间」的最新实例——结果早于该实例基准的，不作决定后证据；事件缺时间
 * 戳、无法比序的，明确标注不可关联（unlinked），不猜顺序。仅当最终决定为 `allowed-once`
 * 且配到「基准之后」的结果、其样本含拒绝文本时，才计入「批准后仍被拒」。asked 但最终决定
 * 不是 `allowed-once`（`rejected` 或无决定记录可关联）而配到基准之后拒绝结果的，归入「申请
 * 过且被拒」——那是正常或未关联的拒绝，不混称审批过。isError 只随条目暂存，不参与判定，
 * 也不进最终打印。
 *
 * 用法：node tools/probe-approved-but-denied.mjs
 * @module tools/probe-approved-but-denied
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { currentSessionLog, readSessionLog } from './session-log.mjs';

/** 拒绝文本样本的判定样式（与前版一致，只用于挑样本，不参与审批关联）。 */
const DENY_TEXT = /Access is denied|is denied|EPERM|denied under|sandboxDenial/u;

/**
 * 事件时间戳（数值 epoch 毫秒或可比字符串）；缺失返回 null。
 * @param {object} value - 一行日志的 JSON 值（平铺或信封包裹）。
 * @returns {number | string | null} 可比时间戳；无则 null。
 */
function timeOf(value) {
  const raw = value?.time ?? value?.event?.time;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return null;
}

/**
 * 两时间戳可比性：同为数值或同为字符串（ISO 字典序）才可比。
 * @returns {number | null} -1/0/1；任一缺失或类型不同为 null（不可比）。
 */
function compareTime(a, b) {
  if (a === null || b === null) return null;
  if (typeof a === 'number' && typeof b === 'number') return Math.sign(a - b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : (a > b ? 1 : 0);
  return null;
}

/**
 * 一份会话日志里按审批实例（callId＋approvalId/id 组合键）关联出的审批条目。
 * @param {string} text - `readSessionLog` 的明文。
 * @returns {Array<{asked: number, decided: string, decidedAt: number|string|null, allowedOnce: boolean,
 *   result: {isError: boolean, sample: string} | null, resultAt: number|string|null,
 *   resultLink: 'none'|'after'|'before'|'superseded'|'unlinked', tool: string, keys: string[]}>}
 *   有 `approval/asked` 在场的条目（每个审批实例一条；同键重复 asked 记入 asked 计数；
 *   keys 记录该实例的 callId/approvalId 标识）。resultLink 说明结果关联状态：
 *   none＝无同 callId 结果；after＝结果不早于该实例基准事件且按归属规则归它（计入
 *   决定后判定）；before＝可比但结果早于基准（不作决定后证据）；superseded＝基准之后
 *   有结果但逐个归属后都归了更晚的同 callId 实例；unlinked＝缺时间戳无法比序（不可关联）。
 */
export function analyzeApprovals(text) {
  /** 组合键 → 实例（实例顺序＝首次 asked 出现序；同键重复 asked 复用同实例）。 */
  const byKey = new Map();
  const identifiersOf = (data) => {
    const callId = typeof data?.callId === 'string' && data.callId.length > 0 ? data.callId : null;
    const approvalId = typeof data?.approvalId === 'string' && data.approvalId.length > 0
      ? data.approvalId
      : (typeof data?.id === 'string' && data.id.length > 0 ? data.id : null);
    if (callId === null && approvalId === null) return null;
    return { callId, approvalId, key: `${callId ?? ''}|${approvalId ?? ''}` };
  };
  const instanceOf = (data) => {
    const id = identifiersOf(data);
    if (id === null) return undefined;
    let entry = byKey.get(id.key);
    if (entry === undefined) {
      entry = { callId: id.callId, approvalId: id.approvalId, asked: 0, tool: '', askedAt: null, decided: '', decidedAt: null, result: null, resultAt: null, resultLink: 'none', keys: [] };
      byKey.set(id.key, entry);
    }
    for (const key of [id.callId, id.approvalId]) {
      if (key !== null && !entry.keys.includes(key)) entry.keys.push(key);
    }
    return entry;
  };
  /** 同 callId 的工具结果（配对阶段统一按时间序分配）。 */
  const results = [];

  for (const line of String(text).split('\n')) {
    if (line.trim().length === 0) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const type = value.type ?? value.event?.type;
    const data = value.data ?? value.event?.data;
    const time = timeOf(value);
    if (type === 'approval/asked') {
      const entry = instanceOf(data);
      if (entry === undefined) continue;
      if (entry.asked === 0) {
        entry.askedAt = time;
        entry.tool = String(data?.toolName ?? '');
      }
      entry.asked += 1;
    } else if (type === 'approval/decided') {
      const entry = instanceOf(data);
      // 只落有 asked 在场的实例（决定无对应申请的不成条目）；同键多次决定取最后一个。
      if (entry !== undefined && entry.asked > 0) {
        entry.decided = String(data?.outcome ?? '');
        entry.decidedAt = time;
      }
    } else if (type === 'tool/result') {
      const content = data?.message?.content?.[0];
      const callId = typeof content?.toolCallId === 'string' && content.toolCallId.length > 0
        ? content.toolCallId
        : (typeof data?.callId === 'string' && data.callId.length > 0 ? data.callId : null);
      if (callId === null) continue;
      const out = (content?.content ?? []).map((block) => block.text ?? '').join(' ');
      results.push({ callId, at: time, isError: content?.isError === true || /\[stderr\]/u.test(out), sample: out.replace(/\s+/gu, ' ').slice(0, 120) });
    }
  }

  const entries = [...byKey.values()].filter((entry) => entry.asked > 0);
  // 结果归属（逐个结果判定，再汇总）：每个候选结果归「基准事件（decidedAt ?? askedAt）
  // 可比且不晚于结果时间」的实例中基准最新的一个（同基准并列取更晚出现的实例）——同
  // callId 多次审批共用结果流时，早期实例不被更晚实例的存在整体作废：它自己基准之后、
  // 且按上述规则仍归它的结果照常计入。本实例一个结果也分不到而「基准之后」的结果确实
  // 存在时才标 superseded（如实区分「结果都归了更晚审批」与「无结果」）。无 callId 的
  // 实例（只有 approvalId）无法与结果关联，保持 none。
  for (const entry of entries) {
    if (entry.callId === null) continue;
    const basis = entry.decidedAt ?? entry.askedAt;
    const candidates = results.filter((result) => result.callId === entry.callId);
    if (candidates.length === 0) continue;
    const comparable = candidates.filter((result) => compareTime(basis, result.at) !== null);
    if (comparable.length === 0) {
      entry.resultLink = 'unlinked';
      continue;
    }
    const after = comparable.filter((result) => compareTime(basis, result.at) <= 0);
    if (after.length === 0) {
      entry.resultLink = 'before';
      continue;
    }
    const owned = after.filter((result) => {
      let owner = null;
      for (const peer of entries) {
        if (peer.callId !== entry.callId) continue;
        const peerBasis = peer.decidedAt ?? peer.askedAt;
        const comparablePeer = compareTime(peerBasis, result.at);
        if (comparablePeer === null || comparablePeer > 0) continue;
        if (owner === null) {
          owner = peer;
          continue;
        }
        const ownerBasis = owner.decidedAt ?? owner.askedAt;
        const newer = compareTime(peerBasis, ownerBasis);
        if (newer === null || newer >= 0) owner = peer;
      }
      return owner === entry;
    });
    if (owned.length === 0) {
      entry.resultLink = 'superseded';
      continue;
    }
    const first = owned.reduce((earliest, result) => (compareTime(earliest.at, result.at) === 1 ? result : earliest));
    entry.result = { isError: first.isError, sample: first.sample };
    entry.resultAt = first.at;
    entry.resultLink = 'after';
  }
  for (const entry of entries) entry.allowedOnce = entry.decided === 'allowed-once';
  return entries;
}

/**
 * 把审批条目分成两类：批准后仍被拒（最终决定 allowed-once 且基准之后的结果含拒绝文本）与
 * 申请过且被拒（最终决定不是 allowed-once——含 rejected 与无决定记录——而基准之后的
 * 结果含拒绝文本）。时序不可比（unlinked）或结果早于基准（before/superseded）的条目不进
 * 两类，单独计数可见。
 * @param {ReturnType<typeof analyzeApprovals>} entries - 审批条目。
 * @returns {{asked: number, withResult: number, approved: number, approvedDenied: object[],
 *   askedDenied: object[], unlinked: object[]}} 计数与清单。
 */
export function classifyApprovals(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const deniedText = (entry) => entry.result !== null && DENY_TEXT.test(entry.result.sample);
  return {
    asked: list.length,
    withResult: list.filter((entry) => entry.resultLink !== 'none').length,
    approved: list.filter((entry) => entry.allowedOnce).length,
    approvedDenied: list.filter((entry) => entry.allowedOnce && entry.resultLink === 'after' && deniedText(entry)),
    askedDenied: list.filter((entry) => !entry.allowedOnce && entry.resultLink === 'after' && deniedText(entry)),
    unlinked: list.filter((entry) => entry.resultLink === 'unlinked'),
  };
}

/** 主流程：扫本机 DSH_HOME 的全部会话，按两类打印取证结论。 */
function main() {
  const root = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions');
  const rows = [];
  for (const ws of readdirSync(root)) {
    const wsDir = join(root, ws);
    if (!statSync(wsDir).isDirectory()) continue;
    for (const session of readdirSync(wsDir)) {
      const dir = join(wsDir, session);
      if (!statSync(dir).isDirectory()) continue;
      const current = currentSessionLog(dir);
      if (current === undefined) continue;
      let text;
      try {
        text = readSessionLog(current.file);
      } catch {
        continue;
      }
      for (const entry of analyzeApprovals(text)) {
        rows.push({ session: session.replace(/^session-/u, ''), ...entry });
      }
    }
  }

  const summary = classifyApprovals(rows);
  console.log(`带审批请求的审批总数: ${summary.asked}`);
  console.log(`其中能找到同 callId 工具结果的: ${summary.withResult}`);
  console.log(`最终决定为 allowed-once 的: ${summary.approved}`);
  console.log(`批准（allowed-once）后仍被拒的: ${summary.approvedDenied.length}`);
  console.log(`申请过且被拒（最终决定≠allowed-once 或无决定记录）的: ${summary.askedDenied.length}`);
  console.log(`结果时序不明、不可关联的: ${summary.unlinked.length}\n`);
  for (const item of summary.approvedDenied.slice(0, 20)) {
    console.log(`- [批准后仍被拒] ${item.session}  tool=${item.tool}  decided=${item.decided}  ids=${item.keys.join('|')}`);
    console.log(`    ${item.result?.sample ?? ''}`);
  }
  for (const item of summary.askedDenied.slice(0, 20)) {
    console.log(`- [申请过且被拒] ${item.session}  tool=${item.tool}  decided=${item.decided || '无决定记录'}`);
    console.log(`    ${item.result?.sample ?? ''}`);
  }
  for (const item of summary.unlinked.slice(0, 20)) {
    console.log(`- [结果不可关联] ${item.session}  tool=${item.tool}  decided=${item.decided || '无决定记录'}  ids=${item.keys.join('|')}（结果缺时间戳或与基准不可比，不判顺序）`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
