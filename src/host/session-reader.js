function lineage(ctx, session) {
  const chain = [session]
  // 侧对话和回退后的会话也有 parentSession，只有委派任务继承审批设置。
  while (session.header.origin === 'subagent') {
    session = ctx.sessions.get(session.header.parentSession)
    if (!session) break
    chain.unshift(session)
  }
  return chain
}

export function rootSession(ctx, session) {
  const [root] = lineage(ctx, session)
  return root.header.origin === 'subagent' ? undefined : root
}

export function sessionInfo(ctx, session) {
  const root = rootSession(ctx, session) ?? session
  const route = ctx.agents?.get(root.id)?.model?.current() ?? root.requestHeader?.()?.config
  const locale = ctx.configEditor?.entries?.().find(row => row.options.id === 'locale')
  const preference = locale?.options.config?.preference || ctx.clientLanguages?.get(root) || Intl.DateTimeFormat().resolvedOptions().locale
  return {
    sessionId: session.id,
    rootSessionId: root.id,
    cwd: ctx.workingDirectory?.get(session) ?? session.header.cwd ?? process.cwd(),
    executionModel: route?.provider && route.model ? `${route.provider}/${route.model}` : '',
    language: /^zh\b/i.test(preference) ? 'zh' : 'en',
  }
}

function textOf(content) {
  return content.flatMap(block => {
    if (block.type === 'text') return [block.text]
    if (block.type === 'file' || block.type === 'image') return [JSON.stringify(block.attachment)]
    return []
  }).join('')
}

function parse(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

const goalLabels = new Map([
  ['create', '创建目标'], ['edit', '修改目标'], ['clear', '清除目标'],
  ['pause', '目标已暂停'], ['resume', '目标已恢复'],
])

// 每次工具调用至多写一次目标。结果可能晚于用户的下一次修改，匹配成功就不再等结果。
function toolChangedGoal(calls, operation, goal, unchanged) {
  if (!goal) return false
  let uncertain = false
  for (const [id, { name, args }] of calls) {
    if ((name === 'create_goal') !== (operation === 'create')) continue
    if (name === 'update_goal') {
      const action = args?.action === 'blocked' ? 'block' : args?.action
      if (!action || !args.goal_id || !Number.isSafeInteger(args.revision)) {
        uncertain = true
        continue
      }
      if (operation !== action || goal.id !== args.goal_id || goal.revision !== args.revision + 1) continue
    }
    if (operation === 'create' || operation === 'edit') {
      const objective = typeof args?.objective === 'string' && args.objective.trim()
      if (!objective && operation === 'create') {
        uncertain = true
        continue
      }
      // 只改轮数的工具不会改写正文。此时新的正文来自并发的用户编辑。
      if (objective ? objective !== goal.objective.trim() : !unchanged) continue
    }
    calls.delete(id)
    return true
  }
  // 参数不全时无法认定快照来自面板，直到工具结束都不把它当成人的原话。
  return uncertain
}

// goal/change 没有操作者字段。实时可查当前调用链，回放时按命令和工具事件还原来源。
export function createGoalReader(fromAgent) {
  const calls = new Map()
  let command, previous
  return ({ type, data, seq }) => {
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      if (data.name === 'create_goal' || data.name === 'update_goal') {
        const id = type === 'tool/call' ? 'call:' + data.callId : 'ptc:' + data.subCallId
        const args = typeof data.arguments === 'string' ? parse(data.arguments) : data.arguments
        calls.set(id, { name: data.name, args })
      }
    } else if (type === 'tool/result') calls.delete('call:' + data.message.toolCallId)
    else if (type === 'tool/ptc-dispatch') calls.delete('ptc:' + data.subCallId)
    else if (type === 'turn/end') calls.clear()
    else if (type === 'command/run' && data.name === 'goal' && data.source?.kind === 'user') {
      command = { seq, id: data.commandId, args: data.args?.trim() }
    } else if (type === 'command/done' && data.commandId === command?.id) command = undefined
    else if (type === 'goal/change') {
      const { operation, goal, cleared } = data
      const unchanged = goal && previous?.id === goal.id && previous.objective === goal.objective
      previous = goal
      const label = goalLabels.get(operation)
      const ref = operation === 'clear' ? cleared : goal
      if (!ref?.id || !Number.isSafeInteger(ref.revision)) return
      // 暂停和恢复也带有完整快照，里面的目标可能由模型拟定，不能当成用户重新输入的原文。
      const writing = operation === 'create' || operation === 'edit'
      if (writing && !goal.objective?.trim()) return
      const args = command?.args
      const fromCommand = writing ? args?.replace(/^edit\s+/i, '') === goal.objective : args?.toLowerCase() === operation
      if (fromAgent?.() ?? (!fromCommand && toolChangedGoal(calls, operation, goal, unchanged))) return
      if (!label) return
      // 仅调整轮数上限也会产生 edit，不能把模型拟定的旧目标归给用户。
      const includeObjective = writing && (!unchanged || fromCommand)
      const source = fromCommand ? `，/goal #${command.seq}` : ''
      return {
        kind: includeObjective || operation === 'clear' ? 'user' : 'goalStatus',
        text: `${label}（${ref.id}，版本 ${ref.revision}${source}）` + (includeObjective ? '\n' + goal.objective : ''),
        goalId: ref.id, revision: ref.revision, operation,
        ...(fromCommand && { commandSeq: command.seq }),
      }
    }
  }
}

function* withPendingInput(snapshot) {
  const queues = { 'next-step': [], 'next-turn': [] }
  const committed = new Set()
  for (const event of snapshot) {
    yield event
    const { type, data, seq } = event
    if (type === 'user/message' && data.id != null) committed.add(data.id)
    if (type !== 'agent/inbox/spliced') continue
    const { target, start, removedCount, inserted } = data
    const queue = queues[target]
    if (!Array.isArray(queue) || !Array.isArray(inserted)) continue
    // 快照可能缺少队首记录。只在现有范围内增删，保留其他来源的消息以免后续下标错位。
    const offset = Number.isSafeInteger(start) ? Math.max(0, start) : queue.length
    queue.splice(offset, removedCount ?? 0, ...inserted.map(data => ({ type: 'user/message', data, seq, pending: true })))
  }
  for (const queue of [queues['next-step'], queues['next-turn']]) {
    for (const event of queue) {
      const { id, source } = event.data
      if (committed.has(id)) continue
      if (source?.kind === 'user' || source?.kind === 'user-question-reply') yield event
    }
  }
}

function collect(session, snapshot, parents, events, history, signal) {
  const visible = new Set(session.surface.nodes)
  const questions = new Map()
  const approvals = new Map()
  const inbox = []
  const readGoal = createGoalReader()
  for (const event of withPendingInput(snapshot)) {
    signal?.throwIfAborted()
    const { seq, type, data, surfaceOp, pending } = event
    const add = (kind, text, extra, include = true) => {
      if (!text) return
      const row = { sessionId: session.id, seq, kind, text, ...extra }
      if (pending) return inbox.push({ ...row, pending: true })
      history.push(row)
      if (include) events.push(row)
    }
    const answer = (content, callId) => {
      const batch = parse(textOf(content))
      if (!Array.isArray(batch?.answers)) return
      const items = batch.questions ?? questions.get(callId) ?? []
      for (const { id, selected, custom } of batch.answers) {
        const question = items.find(item => item.id === id)
        add('question', question?.question ?? id)
        const reply = [...selected, custom].filter(Boolean).join('\n')
        add(reply ? 'answer' : 'skipped', reply || '用户跳过了此问题。')
      }
    }

    const change = readGoal(event)
    if (change) add(change.kind, change.text, change)
    switch (type) {
      case 'user/message': {
        // 压缩后的替代消息可能遮住原始提问，仍从追加日志读取人的原文。
        const { source, content } = data
        if (source.kind === 'agent-instructions') {
          if (visible.has(seq)) add('instructions', textOf(content))
          else if (surfaceOp === 'append') add('earlierInstructions', textOf(content))
        } else if (!surfaceOp || surfaceOp === 'append') {
          if (source.kind === 'user') add('user', textOf(content))
          if (source.kind === 'user-question-reply') answer(content, source.callId)
          if (source.kind === 'agent-message') {
            if (parents.has(source.senderSessionId) && source.senderSessionId === session.header.parentSession) {
              add('delegation', textOf(content))
            } else {
              add('agent', textOf(content), undefined, false)
            }
          }
        }
        break
      }
      case 'tool/call':
        if (data.name === 'ask_user_question') questions.set(data.callId, parse(data.arguments)?.questions)
        add('call', `${data.name} ${data.arguments}`, undefined, false)
        break
      case 'tool/result': {
        const { message } = data
        if (!message.isError && questions.has(message.toolCallId)) answer(message.content, message.toolCallId)
        add('result', textOf(message.content), undefined, false)
        break
      }
      case 'tool/ptc-dispatch':
        add('call', `${data.name} ${JSON.stringify(data.arguments)}`, undefined, false)
        add('result', textOf(data.content), undefined, false)
        if (data.name === 'ask_user_question' && !data.isError) {
          questions.set(data.subCallId, data.arguments.questions)
          answer(data.content, data.subCallId)
        }
        break
      case 'assistant/message':
        add('assistant', textOf(data.message.content), undefined, false)
        break
      case 'approval/asked':
        approvals.set(data.id, data)
        break
      case 'approval/decided':
        if (data.outcome === 'rejected') {
          const ask = approvals.get(data.id)
          add('denial', [ask?.toolName, ask?.reason].filter(Boolean).join(' · ') || data.id, { approvalId: data.id })
        }
        break
    }
  }
  return inbox
}

export async function readSession(ctx, session, signal) {
  const events = [], history = []
  const inboxes = []
  const parents = new Set()
  for (const current of lineage(ctx, session)) {
    signal?.throwIfAborted()
    // 派生会话的开头可能复制了父会话日志，避免重复发送。
    const from = parents.size ? current.inheritedEventCount ?? 0 : 0
    const snapshot = current.readEvents ? await current.readEvents(from) : current.snapshotEvents(from)
    inboxes.unshift(collect(current, snapshot, parents, events, history, signal))
    parents.add(current.id)
  }
  // 每个收件箱都先读 next-step 再读 next-turn。根会话的插话排在全部委派和子代理消息之后。
  for (const inbox of inboxes) {
    events.push(...inbox)
    history.push(...inbox)
  }
  return { events, history }
}
