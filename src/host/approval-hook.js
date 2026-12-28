import { createGoalReader, rootSession, sessionInfo } from './session-reader.js'

export function shouldReview(ctx, session, config) {
  if (!config?.enabled || !session) return false
  if (session.header.origin === 'subagent') {
    if (!config.trigger.subagents || ctx.permissionPresets.current(session) === 'auto') return false
    session = rootSession(ctx, session)
  }
  return !!session && ctx.permissionPresets.current(session) === 'auto-approve'
}

function isUserMessage(message) {
  return message?.source?.kind === 'user' || message?.source?.kind === 'user-question-reply'
}

function isNewUserInput(session, { seq, type, data, surfaceOp }) {
  if (seq < session.firstLiveSeq) return false
  if (type === 'agent/inbox/spliced') {
    return Array.isArray(data?.inserted) && data.inserted.some(isUserMessage)
  }
  // 压缩历史时写入的替代消息不代表用户又发了一次指令。
  return type === 'user/message' && (!surfaceOp || surfaceOp === 'append') && isUserMessage(data)
}

// 宿主在发送请求前写入审批编号。并行调用可能交错，不能直接取最后一条。
function escalation(events, { callId, toolName, reason }) {
  const asked = events.findLast(e => e.type === 'approval/asked' &&
    e.data.callId === callId && e.data.toolName === toolName)
  const call = events.findLast(e => (e.type === 'tool/call' && e.data.callId === callId) ||
    (e.type === 'tool/ptc-dispatch-start' && e.data.subCallId === callId))
  if (!asked || call?.data.name !== toolName) return
  let args
  try {
    args = call.type === 'tool/call' ? JSON.parse(call.data.arguments) : call.data.arguments
  } catch {
    return
  }
  // plugin_manager 等工具由宿主指定提权目标，工具参数里没有 sandbox_permissions。
  const requestedMode = /^escalate sandbox to (workspace-write|danger-full-access)(?=: | on )/.exec(reason)?.[1]
  if (!requestedMode || !args || (args.sandbox_permissions && args.sandbox_permissions !== requestedMode)) return
  return { approvalId: asked.data.id, tool: toolName, args, requestedMode, justification: args.justification || reason }
}

function notice(result, tool, language, allowScope) {
  const zh = language === 'zh'
  const label = result.source === 'manual'
    ? (zh ? '人工决定' : 'Manual decision')
    : (zh ? '自动审批' : 'Auto approval')
  const prefix = `[${label}] ${tool} · `
  if (result.decision === 'allowed-once') {
    if (allowScope === 'session') return prefix + (zh ? '已允许本会话。' : 'Allowed for this session.')
    if (allowScope === 'batch') return prefix + (zh ? '已允许本批。' : 'Allowed for this batch.')
    return prefix + (zh ? '允许一次。' : 'Allowed once.')
  }
  const rejected = prefix + (zh ? '已拒绝。' : 'Rejected.')
  if (result.source === 'manual') return rejected
  const { handoff } = result
  if (result.source === 'expired' && handoff) {
    const reason = (zh ? '此前未放行原因：' : 'Prior review reason: ') + handoff.rationale
    const advice = handoff.nextStep && (zh ? '建议：' : 'Next step: ') + handoff.nextStep
    return [rejected, result.rationale, reason].join(zh ? '' : ' ') + (advice ? ' ' + advice : '')
  }
  return [rejected, result.rationale, result.nextStep].filter(Boolean).join(' ')
}

export function notifyApproval(ctx, agent, result, tool, language, createUserMessage, allowScope = 'once') {
  const rejected = result.decision === 'rejected'
  if (result.notify !== 'all' && !(rejected && result.notify === 'reject')) return false
  const text = notice(result, tool, language, allowScope)
  const send = target => target?.inject(createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user-approval' },
  }))
  send(agent)
  const { origin, parentSession } = agent.session.header
  if (rejected && origin === 'subagent') send(ctx.agents?.get(parentSession))
  return true
}

export function bindApproval(ctx, { getConfig, runtime, setApprovalPolicy, createUserMessage }) {
  // never 会在审批事件发出前直接拒绝。退出接管时只还原本次启用过的子会话。
  const changed = new Set()
  function restore(child) {
    if (changed.delete(child) && ctx.approval.overrideOf(child) === 'ask') setApprovalPolicy(child, 'never')
  }
  function enableChild(session) {
    const sandbox = ctx.sandboxPolicy?.resolve?.({ session })?.mode
    if (sandbox === 'workspace-write' && typeof ctx.permissionPresets.set === 'function') {
      try {
        ctx.permissionPresets.set(session, 'auto-approve')
        return
      } catch {
        // 同步模式名失败时退回仅改审批策略，避免影响子代理继续运行。
      }
    }
    setApprovalPolicy(session, 'ask')
  }
  function syncChild(session) {
    if (session?.header.origin !== 'subagent') return
    if (!shouldReview(ctx, session, getConfig())) return restore(session)
    if (ctx.approval.overrideOf(session) === 'never') {
      enableChild(session)
      changed.add(session)
    }
  }
  function refreshChildren() {
    for (const session of ctx.sessions.list?.() ?? []) syncChild(session)
  }
  function refresh() {
    refreshChildren()
    const config = getConfig()
    runtime.releaseInactive(session => shouldReview(ctx, session, config))
  }

  // 本地子代理先完成 agent/created，再发出 subagent/start。两处都检查当前策略。
  ctx.on('agent/created', ({ agent }) => syncChild(agent.session))
  ctx.on('subagent/start', ({ id, local }) => {
    if (local) syncChild(ctx.sessions.get(id))
  })
  ctx.on('session/disposed', session => { changed.delete(session) })
  ctx.on('loader/volatile-update', refresh)
  const goalReaders = new WeakMap()
  ctx.on('session/event', (session, event) => {
    if (!goalReaders.has(session)) goalReaders.set(session, createGoalReader(() => {
      // 模型工具和取消续跑后的自动暂停都发生在执行代理的调用链中。
      const agents = ctx.agents
      return agents?.currentInitiator && agents.currentInitiator()?.session === session
    }))
    const change = goalReaders.get(session)(event)
    if ((change && !(event.seq < session.firstLiveSeq)) || isNewUserInput(session, event)) {
      const root = rootSession(ctx, session)
      if (root) runtime.notifyUserInput?.(root.id)
    }
    if (session.header.origin === 'subagent') {
      // 宿主在事件发布期间禁止追加同一会话的日志。轮次结束时还原策略，便于日后恢复。
      if (event.type === 'turn/end') return Promise.resolve().then(() => restore(session))
      if (event.type === 'turn/start') return Promise.resolve().then(() => syncChild(session))
    } else if (['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) refresh()
  })
  refreshChildren()
  ctx.on('approval/request', async (req, next) => {
    const { agent, displayReason, signal } = req
    const { session } = agent
    if (!req.callId || !shouldReview(ctx, session, getConfig())) return next()
    const events = session.readEvents ? await session.readEvents() : session.snapshotEvents()
    if (signal?.aborted) return 'cancelled'
    const config = getConfig()
    if (!shouldReview(ctx, session, config)) return next()
    const action = escalation(events, req)
    if (!action) return next()
    const info = sessionInfo(ctx, session)
    const language = config.ui.language === 'auto' ? info.language : config.ui.language
    const result = await runtime.request({ ...info, ...action, language, session, signal, displayReason })
    if (signal?.aborted) return 'cancelled'
    if (result.source === 'cancelled' || !shouldReview(ctx, session, getConfig())) {
      return info.sessionId === info.rootSessionId ? next() : 'rejected'
    }
    const notified = notifyApproval(ctx, agent, result, action.tool, language, createUserMessage)
    // 安全底线直接拒绝，申请不会进入待审列表。给根会话保留短时提示。
    if (result.source === 'guard') {
      const root = ctx.sessions.get(info.rootSessionId)
      if (root) {
        const { ruleId, rationale, nextStep } = result
        const item = { approvalId: action.approvalId, ruleId, rationale, nextStep, notified }
        const recent = ctx.guardNotices.get(root) ?? []
        ctx.guardNotices.set(root, [...recent.slice(-2), { until: Date.now() + 30_000, item }])
      }
    }
    return result.decision
  }, { prepend: true })
  return () => { for (const child of changed) restore(child) }
}
