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

const acceptsImage = info => info?.inputModalities?.includes('image') === true

function modelRoute(model) {
  const slash = model.indexOf('/')
  if (slash < 1 || slash === model.length - 1) throw new Error('Expected a provider/model route')
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) }
}

async function catalog(llm, invalidate) {
  return Promise.all(llm.listProviders().map(async ({ id, name }) => {
    // 单个供应商暂时不可用时，仍可选择其他供应商的模型。
    const listed = await llm.listModels(id).catch(invalidate) ?? []
    const models = await Promise.all(listed.map(async model => {
      const info = await llm.resolveModelInfo(id, model.id).catch(invalidate)
      const { efforts = [], defaultEffort } = info?.reasoning ?? {}
      return {
        id: model.id, name: model.name, supportsImage: acceptsImage(info),
        efforts: efforts.map(({ id, name }) => ({ id, name })),
        ...(defaultEffort && { defaultEffort }),
      }
    }))
    return { id, name, models }
  }))
}

function hostMessage(message, route, replay) {
  const { role, content: text, toolCallId, toolCalls = [], reasoning, images = [] } = message
  const content = [{ type: 'text', text }]
  for (const attachment of images) content.push({ type: 'image', attachment })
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
  if (finish?.kind === 'aborted') {
    throw Object.assign(new Error(finish.failure?.message ?? 'Model request aborted'), { ...finish.failure, name: 'AbortError', code: 'ABORTED' })
  }
  if (finish?.failure) {
    const failure = finish.failure
    const code = failure.status === 429 && (!failure.code || failure.code === 'HTTP') ? 'RATE_LIMIT' : failure.code
    throw Object.assign(new Error(failure.message), { ...failure, code })
  }
  if (!finish) throw Object.assign(new Error('Model stream ended before finish'), { code: 'INCOMPLETE_RESPONSE' })
  if (finish.kind === 'max-tokens') throw Object.assign(new Error('Model output limit reached'), { code: 'MAX_TOKENS' })
  if (!['stop', 'tool-calls'].includes(finish.kind)) throw Object.assign(new Error('Unexpected model finish'), { code: 'INVALID_RESPONSE' })
  const blocks = assembler.blocks()
  const toolCalls = blocks.filter(block => block.type === 'tool-call').map(block => {
    try {
      return { id: block.id, name: block.name, args: JSON.parse(block.arguments) }
    } catch {
      // JSON.parse 的异常可能引用原始参数，不能把它带进故障摘要。
      throw Object.assign(new Error('Invalid tool arguments'), { code: 'INVALID_TOOL_ARGUMENTS' })
    }
  })
  const join = type => blocks.filter(block => block.type === type).map(block => block.text).join('')
  const text = join('text')
  if (!toolCalls.length && (finish.kind === 'tool-calls' || !text.trim())) {
    throw Object.assign(new Error('Missing model output'), { code: 'INCOMPLETE_RESPONSE' })
  }
  // 工具调用和格式修复都可能继续对话，回传时保留原块顺序和供应商签名。
  replay.set(toolCalls, assembler.message({ ...route, replayState: assembler.replayState }))
  return { text, reasoning: join('reasoning'), toolCalls, usage: normalizeUsage(assembler.usage) }
}

export function createLLM(llm, BlockAssembler, host) {
  let directory
  const invalidate = () => { directory = undefined }
  host?.on('llm/adapters-updated', invalidate)
  host?.on('llm/models-updated', invalidate)
  return {
    catalog: () => directory ??= catalog(llm, invalidate).catch(error => {
      invalidate()
      throw error
    }),
    async supportsImage(model, signal) {
      signal?.throwIfAborted()
      if (!model) return false
      const route = modelRoute(model)
      const info = await llm.resolveModelInfo(route.provider, route.model, signal).catch(() => undefined)
      signal?.throwIfAborted()
      return acceptsImage(info)
    },
    async saveImage({ data, mediaType }, signal) {
      signal?.throwIfAborted()
      const ref = await host.attachments.saveImage({ data, mediaType })
      signal?.throwIfAborted()
      return ref
    },
    async prepare({ model, effort, sessionId, visual }, signal) {
      const route = modelRoute(model)
      const config = { ...route, temperature: 0, ...(effort && { reasoningEffort: effort }) }
      const providerName = llm.listProviders().find(p => p.id === route.provider)?.name
      let modelName
      async function prepareCall(callSignal) {
        const prepared = await llm.prepareCall(config, callSignal, (controls, info) => {
          modelName = info.name
          return controls
        })
        // 宿主可能把图片替换为文字占位符。即使本轮只审查授权，也要复核实际模型。
        if (visual && !acceptsImage(prepared)) {
          throw Object.assign(new Error('视觉审查模型未启用图片输入。'), { code: 'VISUAL_MODEL_UNAVAILABLE' })
        }
        return prepared
      }
      let first = await prepareCall(signal)
      const replay = new WeakMap()
      return {
        contextWindow: first.context?.contextWindow ?? 64_000,
        providerName, modelName,
        async call({ system, messages, tools, signal: callSignal = signal }, onDispatch) {
          callSignal?.throwIfAborted()
          // 每个准备好的请求只能发送一次。后续工具调用和重试都要重新准备。
          const prepared = first ?? await prepareCall(callSignal)
          callSignal?.throwIfAborted()
          first = undefined
          const stream = prepared.stream({
            ...prepared.config, sessionId, system, tools, signal: callSignal,
            messages: messages.map(message => hostMessage(message, route, replay)),
          })
          onDispatch?.()
          return readReply(stream, new BlockAssembler(), callSignal, route, replay)
        },
      }
    },
  }
}
