import assert from 'node:assert/strict'
import test from 'node:test'
import { createVisualWeaveBridge } from '../src/host/visual-weave-bridge.js'

const name = 'visualWeaveImageInspect'
const image = new Uint8Array([11, 22, 33])
const op = { kind: 'measure', measure: { kind: 'sample', point: [0, 0] } }

function fixture(service) {
  let listener
  const bridge = createVisualWeaveBridge({
    get(key) { assert.equal(key, name); return service },
    on(event, callback) { assert.equal(event, 'internal/service'); listener = callback },
  })
  return {
    ...bridge,
    set(value, event = name) {
      const previous = service
      service = value
      if (event) listener(event, previous)
    },
  }
}

test('only an active v1 service with inspect enables the optional tools', async () => {
  const bridge = fixture()
  assert.equal(bridge.available(), false)
  for (const service of [{ version: 1 }, { version: 2, inspect() {} }, { version: 1, inspect: true }]) {
    bridge.set(service)
    assert.equal(bridge.available(), false)
    await assert.rejects(bridge.inspect({ image, op }), /不可用/)
  }
  const service = { version: 1, inspect: () => ({ kind: 'measure', result: { hex: '#112233' } }) }
  bridge.set(service, 'anotherService')
  assert.equal(bridge.available(), false)
  bridge.set(service)
  assert.equal(bridge.available(), true)
  assert.deepEqual(await bridge.inspect({ image, op }), service.inspect())
  bridge.set(undefined)
  assert.equal(bridge.available(), false)
  await assert.rejects(bridge.inspect({ image, op }), /视觉交织的图像分析服务当前不可用/)
})

test('the unbound bridge method rechecks the service and passes fixed bytes, operation and signal', async () => {
  const bridge = fixture({ version: 1, inspect: () => assert.fail('stale service') })
  const { inspect } = bridge
  const signal = new AbortController().signal
  const crop = { kind: 'crop', rect: { x0: 0, y0: 0, x1: 1, y1: 1 }, scale: 1 }
  const reply = { kind: 'crop', data: image, mediaType: 'image/png', width: 1, height: 1, sourceRect: crop.rect, scale: 1 }
  const service = {
    version: 1,
    async inspect(bytes, operation, abort) {
      assert.equal(this, service)
      assert.equal(bytes, image)
      assert.equal(operation, crop)
      assert.equal(abort, signal)
      return reply
    },
  }
  bridge.set(service, null)
  assert.equal(await inspect({ image, op: crop }, signal), reply)
  bridge.set(undefined, null)
  await assert.rejects(inspect({ image, op }), /不可用/)
})

test('cancellation prevents a call and stops waiting for an unresponsive service', async () => {
  let calls = 0
  const bridge = fixture({ version: 1, inspect() { calls++; return new Promise(() => {}) } })
  const controller = new AbortController()
  const pending = bridge.inspect({ image, op }, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(bridge.inspect({ image, op }, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
})
