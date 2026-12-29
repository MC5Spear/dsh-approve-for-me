import timers from 'node:timers/promises'
import { estimate } from './context-builder.js'
import { diagnoseVerdict, reviewPrompt } from './prompt.js'

const retries = Symbol('retries')
const retriedTransient = Symbol('retriedTransient')
const transientCodes = new Set([
  'NETWORK', 'TRANSPORT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'SERVER', 'SERVER_ERROR',
  'STREAM_CLOSED', 'EMPTY_RESPONSE', 'INCOMPLETE_RESPONSE',
])
const noRetry = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'ABORTED', 'ABORT_ERR', 'ERR_CANCELED', 'CANCELED', 'CANCELLED',
  'TIMEOUT', 'AbortError', 'TimeoutError',
])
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

function retryKind(error) {
  const failure = error?.failure ?? error
  const status = failure?.status ?? error?.status ?? error?.cause?.status
  const codes = [failure?.code, error?.code, error?.cause?.code, error?.name, error?.cause?.name]
  if (codes.some(code => noRetry.has(code) || /^VISUAL_/.test(code))) return
  if (status >= 400 && status < 500 && status !== 429) return
  if (status === 429 || (failure?.code ?? error?.code) === 'RATE_LIMIT') return 'rate'
  if ((Number.isInteger(status) && status >= 500 && status < 600) || codes.some(code => transientCodes.has(code))) return 'transient'
  if (!failure?.code && !error?.code && !error?.cause?.code && /^fetch failed\b/i.test(failure?.message ?? error?.message)) return 'transient'
}

// 准备模型、压缩、调查和格式修复共用两次重试，其中瞬时故障只重试一次。
export async function retryRateLimit(start, signal, stats, checkDeadline) {
  for (;;) {
    signal?.throwIfAborted()
    checkDeadline?.()
    try {
      return await abortable(signal, start)
    } catch (error) {
      signal?.throwIfAborted()
      checkDeadline?.()
      const count = stats[retries] ?? 0
      const kind = retryKind(error)
      if (!kind || count >= 2 || (kind === 'transient' && stats[retriedTransient])) throw error
      stats[retries] = count + 1
      if (kind === 'transient') stats[retriedTransient] = true
      const wait = kind === 'rate' ? (error.failure ?? error).providerRetryAfterMs ?? 1500 * (count + 1) : 1500
      await timers.setTimeout(wait, undefined, { signal })
    }
  }
}

function requestSize({ system, messages, tools }) {
  return estimate(JSON.stringify({ system, messages, tools }))
}

const inputLimit = prepared => Math.floor((prepared.contextWindow ?? 64_000) * 0.85)

export async function callWithRetry(prepared, request, stats, checkDeadline) {
  request.signal?.throwIfAborted()
  if (requestSize(request) > inputLimit(prepared)) throw new Error('审查请求超出模型上下文窗口的安全上限。')
  // 后续请求还要重新准备模型。只有实际发出带图像工具的请求才计入记录。
  const onDispatch = request.tools?.some(isVisual) ? () => { stats.weaveToolsOffered = true } : undefined
  const reply = await retryRateLimit(() => {
    stats.calls++
    return prepared.call(request, onDispatch)
  }, request.signal, stats, checkDeadline)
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

export async function review({ prepared, context, tools, language, signal, stats, visual, images, checkDeadline }) {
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
    const reply = await callWithRetry(prepared, { system, messages, tools: definitions, signal }, stats, checkDeadline)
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
