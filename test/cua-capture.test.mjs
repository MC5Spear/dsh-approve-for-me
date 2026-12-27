import assert from 'node:assert/strict'
import test from 'node:test'
import { captureCua } from '../src/host/cua-capture.js'
import { createCuaFrames } from '../src/host/cua-frames.js'

const target = { appHandle: 'editor', windowId: 'document' }
const agent = { id: 'session' }
const exec = {
  agent, name: 'cua', callId: 'action', rootCallId: 'program', parent: { token: Symbol() },
  definition: { name: 'cua' }, schema: {}, toolStep: {},
  arguments: { method: 'pressKey', params: { ...target, key: 'Enter', useSystemInput: true } },
}

test('a private program binding captures only its own window with a fresh ID and the same host policy', async () => {
  const seen = []
  const ctx = {}
  const signal = new AbortController().signal
  const attachment = { attachmentId: 'original', width: 32, height: 12, mediaType: 'image/webp' }
  class Pipeline {
    constructor(context, source) {
      assert.equal(context, ctx)
      assert.equal(source.get('cua', agent), exec.definition)
      assert.equal(source.get('other', agent), undefined)
      assert.equal(source.get('cua', { ...agent }), undefined)
    }
    async prepare(input) {
      seen.push('prepare')
      assert.notEqual(input.callId, exec.callId)
      for (const key of ['agent', 'rootCallId', 'parent', 'toolStep', 'schema']) assert.equal(input[key], exec[key])
      assert.equal(input.signal, signal)
      assert.equal(frames.isCapture(input), true)
      assert.deepEqual(input.arguments, { method: 'screenshot', params: target })
      return { kind: 'dispatch', exec: input }
    }
    async dispatch() {
      seen.push('dispatch')
      return { kind: 'post-result', result: { value: {
        windowId: target.windowId, pixelWidth: 32, pixelHeight: 12, data: 'AQID', mimeType: 'image/webp', attachment,
      } } }
    }
    async complete(input, outcome) {
      seen.push('complete')
      frames.result(input, outcome.result)
      return outcome.result
    }
  }
  const frames = createCuaFrames({ captureCua: (...args) => captureCua(ctx, Pipeline, ...args) })
  assert.deepEqual((await frames.evidence(exec, signal)).images, [attachment])
  assert.deepEqual(seen, ['prepare', 'dispatch', 'complete'])
})

test('policy refusal still goes through completion and cancellation never dispatches a capture', async () => {
  const refusal = { isError: true, error: { message: 'policy denied' } }
  class Pipeline {
    async prepare(input) { return { kind: 'post-result', exec: input, result: refusal } }
    async dispatch() { assert.fail('denied') }
    async complete(input, outcome) {
      assert.equal(input.callId, 'capture')
      return outcome.result
    }
  }
  const controller = new AbortController()
  const capture = action => captureCua({}, Pipeline, action, 'capture', controller.signal)
  assert.equal(await capture(exec), refusal)
  assert.equal(await capture({ ...exec, name: 'different' }), undefined)
  assert.equal(await capture({ ...exec, definition: undefined }), undefined)
  controller.abort()
  await assert.rejects(capture(exec), { name: 'AbortError' })
})
