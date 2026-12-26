import { setTimeout as delay } from 'node:timers/promises'
import { parseVerdict, reviewPrompt } from './prompt.js'

const retries = Symbol('rateLimitRetries')

// 会话读取和模型调用可能不会立即响应取消。先结束等待，避免阻塞重审或下一条申请。
export async function abortable(signal, start) {
  if (!signal) return start()
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([cancelled.promise, start()])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// 准备模型、压缩、调查和格式修复共用同一次审查的限流重试次数。
export async function retryRateLimit(start, signal, stats) {
  for (;;) {
    signal?.throwIfAborted()
    try {
      return await abortable(signal, start)
    } catch (error) {
      signal?.throwIfAborted()
      const count = stats[retries] ?? 0
      const failure = error.failure ?? error
      if (count >= 2 || (failure.code !== 'RATE_LIMIT' && failure.status !== 429)) throw error
      stats[retries] = count + 1
      await delay(failure.providerRetryAfterMs ?? 1500 * (count + 1), undefined, { signal })
    }
  }
}

export async function callWithRetry(prepared, request, stats) {
  const reply = await retryRateLimit(() => {
    stats.calls++
    return prepared.call(request)
  }, request.signal, stats)
  request.signal?.throwIfAborted()
  for (const [key, value] of Object.entries(reply.usage ?? {})) {
    stats.usage[key] = (stats.usage[key] ?? 0) + value
  }
  return reply
}

export async function review({ prepared, context, tools, language, signal, stats }) {
  const system = reviewPrompt(language)
  const messages = [{ role: 'user', content: context }]
  stats.systemPrompt = system
  stats.input = context
  let rounds = 0
  let repaired = false
  for (;;) {
    const definitions = rounds < 8 && !repaired ? tools.definitions : []
    const reply = await callWithRetry(prepared, { system, messages, tools: definitions, signal }, stats)
    signal?.throwIfAborted()
    const { text, reasoning, toolCalls = [] } = reply
    if (reasoning) stats.reasoning = stats.reasoning ? stats.reasoning + '\n' + reasoning : reasoning
    messages.push({ role: 'assistant', content: text, reasoning, toolCalls })
    if (toolCalls.length) {
      if (rounds >= 8 || repaired) {
        throw new Error(language === 'en' ? 'The review ended without a decision.' : '审查模型未能给出结论。')
      }
      rounds++
      stats.toolCalls += toolCalls.length
      const results = await abortable(signal, () => Promise.all(toolCalls.map(async ({ id, name, args }) => ({
        role: 'tool', toolCallId: id, name, content: await tools.execute(name, args),
      }))))
      messages.push(...results)
      continue
    }
    stats.rawOutput = text
    const verdict = parseVerdict(text)
    if (verdict) return verdict
    if (repaired) {
      throw new Error(language === 'en' ? 'The review response was invalid.' : '审查模型返回的结论格式有误。')
    }
    repaired = true
    messages.push({ role: 'user', content: '上次结论格式有误。请按系统要求重新返回完整的 JSON 对象，仅在拒绝时提供 nextStep。' })
  }
}
