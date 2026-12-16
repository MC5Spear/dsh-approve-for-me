// 同一来源按接件上界重放控制事件。只保存配对需要的记录，不保留其他工具的大段结果。
const approval = 'Plan approved — plan mode exited; carry out the plan starting with your next step.';
const feedbackPrefix = 'Error: The user chose to keep planning; their feedback: ';
const review = '前台工具结果（经宿主应答链，应答者未区分）';
const positive = n => Number.isSafeInteger(n) && n > 0;
const nonempty = s => typeof s === 'string' && s.trim().length > 0;
const message = e => e.data?.message ?? e.data;
function planOf(data) {
  try {
    const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
    return typeof args?.plan === 'string' && /^#\s+\S/u.test(args.plan.trim()) ? args.plan : undefined;
  } catch { return undefined; }
}

function planResult(event, call, inner) {
  const d = event.data, m = message(event), c = call.data;
  const plan = planOf(c);
  if (!plan || !nonempty(inner ? c.subCallId : c.callId)) return;
  if (inner) {
    if (d.name !== c.name || !nonempty(c.rootCallId) || !nonempty(c.parentCallId)
      || d.rootCallId !== c.rootCallId || d.parentCallId !== c.parentCallId || planOf(d) !== plan) return;
  } else {
    const refs = event.sourceEventSeqs;
    if (refs !== undefined && (!Array.isArray(refs) || refs.length !== 1 || refs[0] !== call.seq)) return;
    if (!Number.isSafeInteger(c.turn) || c.turn !== d.turn || c.step !== d.step
      || (m.source?.callId !== undefined && m.source.callId !== c.callId)
      || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) return;
  }
  const body = m.content;
  if (!Array.isArray(body) || body.length !== 1 || body[0]?.type !== 'text') return;
  const text = body[0].text;
  const approved = m.isError === false && d.error === undefined && text === approval;
  const revision = m.isError === true && d.error?.code === 'PLAN_REVISION_REQUESTED';
  const feedback = revision && typeof text === 'string' && text.startsWith(feedbackPrefix) ? text.slice(feedbackPrefix.length) : '';
  const decision = approved ? '正式批准，仅限本版计划；模式以 plan/mode 为准' : revision ? '未批准，继续规划；反馈只可限缩或撤销' : '未确认批准，不扩大权限';
  return { category: approved || feedback ? 'user-authority' : 'task-context', sourceKind: 'plan-review',
    note: `${review}；${decision}；原计划 seq=${call.seq}`,
    text: JSON.stringify({ decision, callId: c.subCallId ?? c.callId, planSeq: call.seq, ...(feedback ? { feedback } : {}), ...(approved ? { plan } : {}), ...(!approved && !feedback ? { result: text } : {}) }) };
}

function commandMatches(run, change, previous) {
  const args = run.args.trim(), verb = args.toLowerCase();
  if (!args || verb === 'edit' || run.source?.kind !== 'user') return false;
  if (['pause', 'resume', 'clear'].includes(verb)) return change.operation === verb;
  const edit = /^edit\s/iu.test(args);
  if (edit && !previous) return false;
  const op = edit && previous.phase !== 'complete' ? 'edit' : 'create';
  return change.operation === op && change.goal?.objective === (edit ? args.slice(4).trim() : args);
}

function transition(d, prev, rounds, ids) {
  const g = d.goal, ref = d.operation === 'clear' ? d.cleared : g;
  if (!nonempty(ref?.id) || !positive(ref.revision)) return false;
  if (d.operation === 'clear') return ref.id === prev?.id && ref.revision === prev.revision + 1;
  if (!nonempty(g.objective) || !positive(g.maxGoalRounds) || !Number.isSafeInteger(d.roundsStarted)
    || d.roundsStarted < 0 || d.roundsStarted > g.maxGoalRounds) return false;
  if (d.operation === 'create') return (!prev || prev.phase === 'complete') && !ids.has(g.id)
    && g.revision === 1 && g.phase === 'active' && d.roundsStarted === 0;
  if (prev?.id !== g.id || g.revision !== prev.revision + 1 || d.roundsStarted !== rounds) return false;
  if (d.operation === 'edit') return prev.phase === g.phase && prev.phase !== 'complete';
  if (g.objective !== prev.objective || g.maxGoalRounds !== prev.maxGoalRounds) return false;
  switch (d.operation) {
    case 'pause': return prev.phase === 'active' && g.phase === 'paused';
    case 'resume': return prev.phase !== 'complete' && g.phase === 'active' && rounds < g.maxGoalRounds;
    case 'block': return prev.phase === 'active' && g.phase === 'blocked';
    case 'complete': return prev.phase !== 'complete' && g.phase === 'complete';
    default: return false;
  }
}

export function controlCandidate(e) {
  const d = e.data;
  switch (e.type) {
    case 'goal/change': case 'plan/mode': case 'command/done': return true;
    case 'command/run': return d?.name === 'goal';
    case 'user/message': return ['goal', 'plan-mode'].includes(message(e)?.source?.kind) && (e.surfaceOp === undefined || e.surfaceOp === 'append');
    case 'tool/call': case 'tool/ptc-dispatch-start': case 'tool/ptc-dispatch': return d?.name === 'exit_plan_mode';
    case 'tool/result': return d?.error?.code === 'PLAN_REVISION_REQUESTED' || message(e)?.content?.[0]?.text === approval
      || message(e)?.content?.[0]?.text === 'The user dismissed the plan review to reply in their own words; plan mode remains active.';
    default: return false;
  }
}

export function controlIndex(throughSeq) {
  const seen = new Set(), records = new Map();
  function add(events) {
    for (const e of events) {
      if (!Number.isSafeInteger(e.seq) || e.seq < 0 || e.seq > throughSeq) continue;
      seen.add(e.seq);
      if (controlCandidate(e)) records.set(e.seq, e);
      else if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
        const { callId, subCallId, name } = e.data ?? {};
        records.set(e.seq, { seq: e.seq, type: e.type, data: { callId, subCallId, name } });
      }
    }
  }
  function resolve() {
    const facts = new Map(), calls = new Map(), pending = new Map(), ids = new Set();
    const put = (event, sourceKind, note, category = 'task-context', text = JSON.stringify(event.data)) =>
      facts.set(event.seq, { event, sourceKind, note, category, text });
    let current, rounds = 0, valid = true, covered = -1;
    while (seen.has(covered + 1)) covered++;
    for (const e of [...records.values()].sort((a,b) => a.seq - b.seq)) {
      const d = e.data ?? {};
      switch (e.type) {
        case 'tool/call': case 'tool/ptc-dispatch-start': {
          const key = e.type === 'tool/call' ? `call:${d.callId}` : `inner:${d.subCallId}`;
          calls.set(key, e);
          if (d.name === 'exit_plan_mode') put(e, 'plan-proposal', planOf(d) ? '未核实答复，计划本身不是批准' : '缺少有效计划原文');
          break;
        }
        case 'tool/result': case 'tool/ptc-dispatch': {
          const inner = e.type === 'tool/ptc-dispatch';
          const key = inner ? `inner:${d.subCallId}` : `call:${message(e)?.toolCallId}`;
          const call = calls.get(key);
          if (call?.data?.name !== 'exit_plan_mode') {
            if (!call || inner) put(e, 'plan-unverified', '缺少对应计划，不能据此认定批准');
            break;
          }
          calls.delete(key);
          const result = planResult(e, call, inner);
          if (!result) put(e, 'plan-unverified', '计划与答复未能配对，不认定批准');
          else {
            facts.get(call.seq).note = `计划提案，答复见 seq=${e.seq}`;
            facts.set(e.seq, { event: e, ...result });
          }
          break;
        }
        case 'plan/mode': put(e, 'plan-mode', '实际模式变化，不是计划答复', 'mechanism-statement'); break;
        case 'command/run': {
          put(e, 'goal-command', '命令记录本身不证明生效');
          if (!nonempty(d.commandId) || typeof d.args !== 'string') break;
          if (pending.size) for (const p of pending.values()) p.ambiguous = true;
          pending.set(d.commandId, { run: e, ambiguous: pending.size > 0 });
          break;
        }
        case 'goal/change': {
          const previous = current;
          valid = valid && e.seq <= covered && transition(d, previous, rounds, ids);
          current = d.operation === 'clear' ? undefined : d.goal;
          if (current) ids.add(current.id);
          rounds = d.roundsStarted ?? 0;
          put(e, 'goal-change', `${valid ? '目标变更已生效，作者未核实' : '版本或历史不完整'}；保留限制，不增加权限`);
          for (const p of pending.values()) {
            if (p.change) p.ambiguous = true;
            p.change = e;
            p.matches = valid && commandMatches(p.run.data, d, previous);
          }
          break;
        }
        case 'command/done': {
          const p = pending.get(d.commandId);
          if (!p) break;
          pending.delete(d.commandId);
          put(e, 'goal-response', '命令回应不是新授权', 'mechanism-statement');
          if (!p.matches || p.ambiguous || d.kind !== 'success' || e.seq > covered
            || (d.sourceEventSeq !== undefined && d.sourceEventSeq !== p.change.seq)) break;
          const { run, change } = p;
          const note = `用户 /goal 已生效（run=${run.seq}, change=${change.seq}, done=${e.seq}）；仅限对应版本，暂停、恢复或清除不增加权限`;
          const { id, revision } = change.data.cleared ?? change.data.goal;
          put(run, 'goal-command', note, 'user-authority', JSON.stringify({ args: run.data.args, operation: change.data.operation, id, revision }));
          facts.get(change.seq).note = note;
          break;
        }
        case 'user/message': {
          const s = message(e).source;
          if (s.kind === 'plan-mode') { put(e, 'plan-mode', '模式说明，不是计划答复', 'mechanism-statement'); break; }
          const admitted = valid && e.seq <= covered && current?.phase === 'active' && current.id === s.goalId
            && current.revision === s.revision && positive(s.round) && s.round === rounds + 1 && s.round <= current.maxGoalRounds;
          if (admitted) rounds++;
          put(e, 'goal', `${admitted ? '自动轮已进入' : '自动轮与当前目标版本或轮次不符，或历史不完整'}；不是新授权`, 'mechanism-statement');
          break;
        }
      }
    }
    return facts;
  }
  return { add, resolve, seen, hasControl: () => [...records.values()].some(controlCandidate) };
}
