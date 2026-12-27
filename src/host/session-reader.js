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
  for (const { seq, type, data, surfaceOp, pending } of withPendingInput(snapshot)) {
    signal?.throwIfAborted()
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
