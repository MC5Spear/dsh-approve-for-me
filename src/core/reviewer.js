import { setTimeout as delay } from 'node:timers/promises'
import { estimate } from './context-builder.js'
import { diagnoseVerdict, reviewPrompt } from './prompt.js'

const retries = Symbol('rateLimitRetries')
const repaired = Symbol('verdictRepair')
const visualRounds = Symbol('visualRounds')
const isVisual = ({ name }) => name === 'visual_crop' || name === 'visual_measure'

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
      if (failure.code === 'QUOTA' || count >= 2 || (failure.code !== 'RATE_LIMIT' && failure.status !== 429)) throw error
      stats[retries] = count + 1
      await delay(failure.providerRetryAfterMs ?? 1500 * (count + 1), undefined, { signal })
    }
  }
}

function requestSize({ system, messages, tools }) {
  return estimate(JSON.stringify({ system, messages, tools }))
}

const inputLimit = prepared => Math.floor((prepared.contextWindow ?? 64_000) * 0.85)

export async function callWithRetry(prepared, request, stats) {
  request.signal?.throwIfAborted()
  if (requestSize(request) > inputLimit(prepared)) throw new Error('审查请求超出模型上下文窗口的安全上限。')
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

// 只缩短本轮的工具正文。短结果先按原样保留，其余结果平分空间，调用和回复顺序不变。
function trimResults(results, excess) {
  if (excess <= 0) return
  const notice = '\n[已按剩余窗口截断，请结合已有信息尽快给出结论]'
  const sized = results.map(result => ({ result, size: estimate(JSON.stringify(result.content)) }))
  sized.sort((a, b) => a.size - b.size)
  let remaining = sized.reduce((sum, item) => sum + item.size, -excess)
  for (const [index, { result, size }] of sized.entries()) {
    const share = remaining / (sized.length - index)
    if (size <= share) {
      remaining -= size
      continue
    }
    let left = share - estimate(JSON.stringify(notice))
    let end = 0
    for (const char of result.content) {
      // 按码点保留完整字符，并计入换行、反斜杠等字符在 JSON 中的转义。
      left -= estimate(JSON.stringify(char).slice(1, -1))
      if (left < 0) break
      end += char.length
    }
    result.content = result.content.slice(0, end) + notice
    remaining -= estimate(JSON.stringify(result.content))
  }
}

export async function review({ prepared, context, tools, language, signal, stats, visual, images }) {
  const system = reviewPrompt(language, visual)
  if (images?.length) {
    const labels = { original: '原图', annotated: '标点图', crop: '局部放大图' }
    context += '\n附图顺序：' + visual.variants.map(key => labels[key]).join('、')
  }
  const messages = [{ role: 'user', content: context, ...(images?.length && { images }) }]
  const window = prepared.contextWindow ?? 64_000
  // 同轮可并行调用两类工具，各占一轮。用户插话重审时沿用本次审批的看图次数。
  let rounds = 0
  stats[visualRounds] ??= 0
  const available = () => tools.definitions.filter(tool => isVisual(tool) ? stats[visualRounds] < 2 : rounds < 8)
  let definitions = available()
  stats.systemPrompt = system
  stats.input = context
  for (;;) {
    const reply = await callWithRetry(prepared, { system, messages, tools: definitions, signal }, stats)
    signal?.throwIfAborted()
    const { text, reasoning, toolCalls = [] } = reply
    if (reasoning) stats.reasoning = stats.reasoning ? stats.reasoning + '\n' + reasoning : reasoning
    messages.push({ role: 'assistant', content: text, reasoning, toolCalls })
    if (toolCalls.length) {
      if (toolCalls.some(call => !definitions.some(tool => tool.name === call.name))) {
        throw new Error(language === 'en' ? 'The review ended without a decision.' : '审查模型未能给出结论。')
      }
      if (toolCalls.some(isVisual)) stats[visualRounds]++
      if (toolCalls.some(call => !isVisual(call))) rounds++
      stats.toolCalls += toolCalls.length
      stats.toolNames ??= []
      const results = await abortable(signal, () => Promise.all(toolCalls.map(async ({ id, name, args }) => {
        if (!stats.toolNames.includes(name)) stats.toolNames.push(name)
        const result = await tools.execute(name, args)
        return { role: 'tool', toolCallId: id, name, ...(typeof result === 'string' ? { content: result } : result) }
      })))
      messages.push(...results)
      definitions = available()
      if (!definitions.length || requestSize({ system, messages, tools: definitions }) > window * 0.75) {
        definitions = []
        messages.push({ role: 'user', content: '请根据已有材料直接返回最终 JSON 结论。关键风险仍不明确时请拒绝。' })
        trimResults(results, requestSize({ system, messages, tools: definitions }) - inputLimit(prepared))
      }
      continue
    }
    stats.rawOutput = text
    const { verdict, reason } = diagnoseVerdict(text)
    if (verdict) return verdict
    if (stats[repaired]) {
      throw new Error(language === 'en' ? 'The review response was invalid.' : '审查模型返回的结论格式有误。')
    }
    stats[repaired] = true
    definitions = []
    messages.push({ role: 'user', content: `上次结论格式有误（${reason}）。请只返回一个完整合法的 JSON 对象，不要附加说明或提前闭合大括号。拒绝时必须包含 nextStep，允许时省略 nextStep。` })
  }
}
