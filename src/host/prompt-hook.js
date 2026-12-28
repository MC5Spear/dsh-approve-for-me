import { shouldReview } from './approval-hook.js'

const reviewName = 'approve-for-me:review'
const delegationName = 'approve-for-me:delegation'
const batchHint = {
  name: 'approve-for-me:cua-batch', interpolate: false,
  // 宿主在组装上下文后才确定工具清单，不同预设提供的程序入口也不同。
  text: 'To reduce approval requests, group consecutive related desktop actions in the same window into a single program when practical. ' +
    'The first action in each new window needs visual review. Allow time for it when setting a script timeout such as timeoutMs to avoid early cancellation.',
}
const reviewText =
  'This session uses independent automatic review, so submit necessary one-time sandbox escalations with `sandbox_permissions` and `justification` and wait for a decision. ' +
  'Sandbox startup or preparation errors are distinct from approval denials, and one-time commands are reviewed separately from persistent system or ACL changes. ' +
  'You may submit other necessary commands after a denial, but never retry or work around an explicitly denied operation.'
const delegationText =
  'You are a delegated subagent. Your sandbox scope cannot be widened on your own, but when approval is enabled in this session, eligible sandbox escalation requests may be submitted with `sandbox_permissions` and `justification` for independent review. ' +
  'Sandbox startup/preparation errors are distinct from approval denials. ' +
  'If an operation is explicitly denied, do not retry or work around it; state the limitation in your reply so the delegating agent can handle it. '

export function bindPrompt(host, getConfig) {
  return host.on('system-prompt/assemble', async (_, context, next) => {
    let presentation = await next()
    const { agent, session, signal } = context
    if (!session || agent?.session !== session || signal?.aborted ||
        host.sessions.get(session.id) !== session) return presentation

    const config = getConfig()
    const delegated = session.header.origin === 'subagent'
    const managed = shouldReview(host, session, config) && (!delegated || host.approval.overrideOf(session) === 'ask')
    const batch = managed && config.visual?.mode === 'batch'
    const hasHint = presentation.contexts.some(item => item.name === batchHint.name)
    if (batch !== hasHint) {
      const contexts = batch ? [...presentation.contexts, { ...batchHint }]
        : presentation.contexts.filter(item => item.name !== batchHint.name)
      presentation = { ...presentation, contexts }
    }
    if (!managed) return presentation
    const { contexts } = presentation
    if (!delegated) {
      if (contexts.some(item => item.name === reviewName)) return presentation
      const review = { name: reviewName, text: reviewText, interpolate: false }
      return { ...presentation, contexts: [...contexts, review] }
    }
    if (contexts.some(item => item.name === delegationName)) return presentation
    const index = contexts.findIndex(item => item.name === 'subagent:delegation')
    if (index < 0) return presentation
    const { text } = contexts[index]
    if (typeof text !== 'string') return presentation
    const offset = text.indexOf('Messages from other agents begin with ')
    if (offset < 0 || !text.slice(0, offset).includes('operations that require approval are rejected automatically.')) {
      return presentation
    }
    // 宿主在请求前按名称刷新上下文。沿用原名会恢复静态的自动拒绝说明。
    const delegation = { name: delegationName, text: delegationText + text.slice(offset), interpolate: false }
    return { ...presentation, contexts: contexts.with(index, delegation) }
  }, { prepend: true })
}
