import path from 'node:path';
import { originalPosition } from './sources.js';

// 仅在本次权限申请的装配中保留。结果只记位置和状态，不复制普通工具正文。
export function createPriorCalls(binding, changes) {
  const sources = new Map();
  const targets = changes.flatMap(change => change.objects ?? []).filter(Boolean);
  const canonical = value => String(value).replaceAll('\\', '/').toLowerCase();
  const resolve = (value, cwd) => {
    if (!value) return undefined;
    const api = /^[A-Za-z]:|^\\\\/u.test(value) || /^[A-Za-z]:|^\\\\/u.test(cwd ?? '') ? path.win32 : path.posix;
    if (!api.isAbsolute(value) && (!cwd || !api.isAbsolute(cwd))) return undefined;
    return api.normalize(api.isAbsolute(value) ? value : api.join(cwd, value));
  };
  const objects = targets.map(target => canonical(resolve(target, binding.cwd) ?? target));
  function collect(id, event) {
    const { data, type, seq, sourceEventSeqs } = event;
    if (!['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'workspace-root/change'].includes(type)) return;
    if (!sources.has(id)) sources.set(id, new Map());
    const records = sources.get(id);
    if (records.has(seq)) return;
    if (type === 'workspace-root/change') { records.set(seq, { seq, cwd: data?.cwd }); return; }
    const ptc = type.startsWith('tool/ptc');
    const callId = ptc ? data?.subCallId : data?.callId ?? data?.message?.toolCallId;
    const key = JSON.stringify([ptc, callId, data?.turn, data?.step, data?.parentCallId]);
    if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      records.set(seq, { key, seq, sourceEventSeqs, outcome: data?.error || data?.message?.isError || data?.isError ? 'error' : 'success' });
      return;
    }
    if (data?.name === 'ask_user_question') return;
    let args = data?.arguments;
    try { if (typeof args === 'string') args = JSON.parse(args); } catch { args = undefined; }
    const command = args?.command ?? args?.cmd ?? args?.code;
    const file = args?.file_path ?? args?.path ?? args?.target;
    const workdir = args?.workdir;
    records.set(seq, { seq, key, callId, name: data?.name, command, file, workdir });
  }
  const reported = new Set();
  function summarize(id, role, cwd, blocks, status, lineage) {
    const ordered = [...(sources.get(id)?.values() ?? [])].sort((a, b) => a.seq - b.seq);
    const pending = new Map(), missing = [], calls = [];
    const own = id === binding.sessionId && binding.callId ? ordered.findLast(item => item.callId === binding.callId) : undefined;
    const unresolvedCurrent = own && !ordered.some(next => next.seq > own.seq && next.key === own.key && next.outcome) ? own.seq : undefined;
    for (const item of ordered) {
      if (!item.key) { cwd = item.cwd; status.notes.push(`${id} seq=${item.seq} workspace-root/change: ${cwd}`); continue; }
      if (item.outcome) {
        const call = pending.get(item.key);
        if (call && (!item.sourceEventSeqs?.length || item.sourceEventSeqs.includes(call.seq))) {
          call.outcome = item.outcome;
          call.resultSeq = item.seq;
          pending.delete(item.key);
        }
        continue;
      }
      if (id === binding.sessionId && item.seq === (binding.toolCallSeq ?? unresolvedCurrent)) continue;
      pending.delete(item.key);
      const directory = typeof item.workdir === 'string' ? resolve(item.workdir, cwd) : cwd;
      const command = typeof item.command === 'string' ? item.command : '';
      const file = typeof item.file === 'string' ? item.file : '';
      const paths = [file, ...Array.from(command.matchAll(/"([^"]+)"|'([^']+)'|([^\s"'`;|()]+)/gu), token => token[1] ?? token[2] ?? token[3])].filter(Boolean);
      if (!paths.length) { missing.push(item.seq); continue; }
      const same = paths.some(token => {
        const resolved = resolve(token, directory);
        if (resolved) return objects.includes(canonical(resolved));
        // 历史执行目录不明时保留同名相对对象，但不宣称已经核实绝对位置。
        return targets.some(target => canonical(target) === canonical(token));
      });
      const instructionFile = paths.some(token => /(?:^|[\\/])AGENTS\.md$/iu.test(token));
      if (!same && !instructionFile) continue;
      const originalSession = originalPosition(lineage, id, item.seq);
      const position = JSON.stringify([originalSession, item.seq]);
      if (reported.has(position)) continue;
      reported.add(position);
      const call = { seq: item.seq, originalSession, name: item.name, command, file, cwd: directory ?? 'unknown', workdir: item.workdir, outcome: 'unknown' };
      calls.push(call);
      pending.set(item.key, call);
    }
    for (const call of calls) if (call.outcome === 'unknown') missing.push(call.seq);
    if (missing.length) {
      status.readFailures.push({ sessionId: id, role, kind: 'prior-call', reason: `调用影响或结果未核实，seq: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ` … (${missing.length})` : ''}` });
    }
    if (!calls.length) return;
    // 相同命令按目录和结果分组；首尾与次数始终可见，其余位置可按历史工具续查。
    const groups = new Map();
    for (const { seq, resultSeq, ...call } of calls) {
      const key = JSON.stringify(call);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([seq, resultSeq]);
    }
    const rows = [];
    for (const [key, positions] of groups) {
      const shown = positions.length > 64 ? [...positions.slice(0, 32), ...positions.slice(-32)] : positions;
      rows.push(`${key} count=${positions.length} [callSeq,resultSeq]=${JSON.stringify(shown)}`);
      if (shown.length < positions.length) status.omissions.push({ category: 'prior-call', sessionId: id, count: positions.length - shown.length, seqRange: [positions[32][0], positions.at(-33)[0]], reason: '重复调用的中间位置可用 history_page 续查' });
    }
    const range = [calls[0].seq, calls.at(-1).seq];
    const intro = `既往调用 ${calls.length} 次，seq ${range.join('–')}；按 history_page scope=${role} 续查调用与结果。`;
    blocks.push({ sessionId: id, role, category: 'tool-evidence', type: 'prior-calls', sourceKind: 'tool',
      obtainedBy: 'guard-scan', text: `${intro}\n${rows.join('\n')}`, intro, range });
  }
  return { collect, summarize };
}
