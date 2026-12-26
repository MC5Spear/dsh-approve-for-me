import assert from 'node:assert/strict'
import test from 'node:test'
import { createLLM, normalizeUsage } from '../src/host/llm-adapter.js'

test('cached tokens are included exactly once in billed input and total', () => {
  const usage = normalizeUsage({ inputTokens: 500, cacheReadTokens: 9000, outputTokens: 483 })
  assert.deepEqual(usage, {
    inputTokens: 9500, uncachedInputTokens: 500, cacheReadTokens: 9000,
    cacheWriteTokens: 0, outputTokens: 483, totalTokens: 9983,
  })
  assert.deepEqual([usage.inputTokens, usage.cacheReadTokens, usage.totalTokens]
    .map(n => (n / 1000).toFixed(1) + 'k'), ['9.5k', '9.0k', '10.0k'])
  const written = normalizeUsage({ inputTokens: 8, cacheReadTokens: 9, cacheWriteTokens: 3, totalTokens: 25 })
  assert.equal(written.inputTokens, 20)
  assert.equal(written.totalTokens, 25)
})

class Assembler {
  content = []
  push(chunk) {
    if (chunk.type === 'block-end') this.content.push(chunk.block)
    if (chunk.type === 'usage') this.usage = chunk.usage
    if (chunk.type === 'finish') this.replayState = chunk.replayState
  }
  blocks() { return this.content }
  message(source) { return { role: 'assistant', source: { kind: 'model', ...source }, content: this.content } }
}

const model = { id: 'family/m', name: 'Model Flash' }
const provider = { id: 'p', name: 'Example Cloud' }
const host = {
  listProviders: () => [provider],
  async listModels(id) { assert.equal(id, 'p'); return [model] },
  async resolveModelInfo(id, key) {
    assert.deepEqual([id, key], ['p', 'family/m'])
    return { reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'fast' }], defaultEffort: 'low' } }
  },
}

test('catalog keeps display names, nested model IDs and exact reasoning choices', async () => {
  assert.deepEqual(await createLLM(host).catalog(), [{
    ...provider, models: [{ ...model, efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }],
  }])
})

test('every dispatch prepares once, preserving adapter defaults, tool blocks, signatures and rate limits', async () => {
  const signal = new AbortController().signal
  const replayState = { response: { tag: 'opaque' } }
  const requests = []
  let count = 0
  const llm = createLLM({
    ...host,
    async prepareCall(config, abort, configure) {
      assert.equal(abort, signal)
      assert.deepEqual(config, { provider: 'p', model: 'family/m', temperature: 0 })
      configure?.({ temperature: 0 }, model)
      const n = ++count
      return {
        config: { ...config, reasoningEffort: 'low', maxTokens: 3000 },
        context: { contextWindow: 128000 },
        async *stream(options) {
          requests.push(options)
          assert.equal(requests.length, n)
          if (n === 1) {
            yield { type: 'block-end', block: { type: 'reasoning', text: 'check' } }
            yield { type: 'block-end', block: { type: 'tool-call', name: 'read_file', id: 'a', arguments: '{"path":"a"}' } }
            yield { type: 'usage', usage: { inputTokens: 3, cacheReadTokens: 5, outputTokens: 2 } }
            yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState }
          } else {
            const failure = { code: 'HTTP', status: 429, providerRetryAfterMs: 200, message: 'Busy' }
            yield { type: 'finish', reason: { kind: 'error', failure } }
          }
        },
      }
    },
  }, Assembler)
  const prepared = await llm.prepare({ model: 'p/family/m', effort: '', sessionId: 's' }, signal)
  assert.equal(prepared.contextWindow, 128000)
  assert.equal(prepared.providerName, provider.name)
  assert.equal(prepared.modelName, model.name)
  const messages = [{ role: 'user', content: 'review' }]
  const reply = await prepared.call({ system: 'rules', messages })
  assert.equal(reply.usage.totalTokens, 10)
  assert.equal(reply.reasoning, 'check')
  assert.deepEqual(reply.toolCalls, [{ id: 'a', name: 'read_file', args: { path: 'a' } }])
  messages.push({ role: 'assistant', content: reply.text, toolCalls: reply.toolCalls },
    { role: 'tool', content: 'data', toolCallId: 'a' })
  await assert.rejects(prepared.call({ system: 'rules', messages }), { code: 'RATE_LIMIT', providerRetryAfterMs: 200 })
  const request = requests[1]
  assert.equal(request.signal, signal)
  assert.equal(request.sessionId, 's')
  assert.equal(request.reasoningEffort, 'low')
  assert.equal(request.maxTokens, 3000)
  assert.equal(request.messages[1].source.replayState, replayState)
  assert.equal(request.messages[1].content[1].arguments, '{"path":"a"}')
  assert.deepEqual(request.messages[2].source, { kind: 'tool', callId: 'a' })
})
