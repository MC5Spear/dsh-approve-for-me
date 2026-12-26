import { randomUUID } from 'node:crypto'

// 宿主的 inputTokens 只算未命中缓存的输入。记录和界面直接使用这里算出的总输入。
export function normalizeUsage(usage = {}) {
  const { inputTokens: uncachedInputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0 } = usage
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
    totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
  }
}

async function catalog(llm) {
  return Promise.all(llm.listProviders().map(async ({ id, name }) => {
    // 单个供应商暂时不可用时，仍可选择其他供应商的模型。
    const listed = await llm.listModels(id).catch(() => [])
    const models = await Promise.all(listed.map(async model => {
      const info = await llm.resolveModelInfo(id, model.id).catch(() => undefined)
      const { efforts = [], defaultEffort } = info?.reasoning ?? {}
      return {
        id: model.id, name: model.name,
        efforts: efforts.map(({ id, name }) => ({ id, name })),
        ...(defaultEffort && { defaultEffort }),
      }
    }))
    return { id, name, models }
  }))
}

function hostMessage(message, route, replay) {
  const { role, content: text, toolCallId, toolCalls = [], reasoning } = message
  const content = [{ type: 'text', text }]
  if (role === 'user') return { role, content }
  if (role === 'tool') {
    return { id: randomUUID(), role, content, toolCallId, source: { kind: 'tool', callId: toolCallId } }
  }
  if (replay.has(toolCalls)) return replay.get(toolCalls)
  if (reasoning) content.unshift({ type: 'reasoning', text: reasoning })
  for (const { id, name, args } of toolCalls) {
    content.push({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
  }
  return { id: randomUUID(), role, content, source: { kind: 'model', ...route } }
}

async function readReply(stream, assembler, signal, route, replay) {
  let finish
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    if (finish) throw new Error('Unexpected data after model response')
    assembler.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  signal?.throwIfAborted()
  if (finish?.failure) {
    const failure = finish.failure
    const code = failure.status === 429 ? 'RATE_LIMIT' : failure.code
    throw Object.assign(new Error(failure.message), { ...failure, code })
  }
  if (!['stop', 'tool-calls'].includes(finish?.kind)) throw new Error('Incomplete model response')
  const blocks = assembler.blocks()
  const toolCalls = blocks.filter(block => block.type === 'tool-call').map(block => ({
    id: block.id, name: block.name, args: JSON.parse(block.arguments),
  }))
  if (finish.kind === 'tool-calls' && !toolCalls.length) throw new Error('Missing tool call')
  // 工具调用和格式修复都可能继续对话，回传时保留原块顺序和供应商签名。
  replay.set(toolCalls, assembler.message({ ...route, replayState: assembler.replayState }))
  const join = type => blocks.filter(block => block.type === type).map(block => block.text).join('')
  return { text: join('text'), reasoning: join('reasoning'), toolCalls, usage: normalizeUsage(assembler.usage) }
}

export function createLLM(llm, BlockAssembler) {
  return {
    catalog: () => catalog(llm),
    async prepare({ model, effort, sessionId }, signal) {
      const slash = model.indexOf('/')
      if (slash < 1 || slash === model.length - 1) throw new Error('Expected a provider/model route')
      const route = { provider: model.slice(0, slash), model: model.slice(slash + 1) }
      const config = { ...route, temperature: 0, ...(effort && { reasoningEffort: effort }) }
      const providerName = llm.listProviders().find(p => p.id === route.provider)?.name
      let modelName
      let first = await llm.prepareCall(config, signal, (controls, info) => {
        modelName = info.name
        return controls
      })
      const replay = new WeakMap()
      return {
        contextWindow: first.context?.contextWindow ?? 64_000,
        providerName, modelName,
        async call({ system, messages, tools, signal: callSignal = signal }) {
          callSignal?.throwIfAborted()
          // 每个准备好的请求只能发送一次。后续工具调用和重试都要重新准备。
          const prepared = first ?? await llm.prepareCall(config, callSignal)
          first = undefined
          const stream = prepared.stream({
            ...prepared.config, sessionId, system, tools, signal: callSignal,
            messages: messages.map(message => hostMessage(message, route, replay)),
          })
          return readReply(stream, new BlockAssembler(), callSignal, route, replay)
        },
      }
    },
  }
}
