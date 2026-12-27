import test from 'node:test'
import assert from 'node:assert/strict'
import { createCuaFrames } from '../src/host/cua-frames.js'
import { encodePng } from '../src/core/visual-annotate.js'

const width = 64, height = 40
const bounds = { x: 100, y: 20, width: 128, height: 80 }
const data = encodePng({ width, height, data: Buffer.alloc(width * height * 4, 255) })
const target = { appHandle: 'app', windowId: 'window' }
const unavailable = { code: 'VISUAL_FRAME_UNAVAILABLE' }
const signal = new AbortController().signal

function screenshot(id = 'original', windowId = target.windowId) {
  return { value: {
    windowId, bounds, pixelWidth: width, pixelHeight: height, data: Buffer.from(data).toString('base64'),
    mimeType: 'image/png', attachment: { attachmentId: id, mediaType: 'image/png', width, height, bytes: data.length },
  } }
}

function fixture() {
  const agent = { id: 's' }
  const exec = (method, params = {}) => ({
    name: 'cua', agent, callId: 'original-call', rootCallId: 'root',
    arguments: { method, params: { ...target, ...params } },
  })
  const saved = [], captures = []
  const host = {
    attachments: {
      async saveImage({ data, mediaType }) {
        assert.equal(mediaType, 'image/png')
        const ref = { attachmentId: 'derived-' + saved.length, mediaType, bytes: data.length,
          width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
        saved.push(ref)
        return ref
      },
    },
    async captureCua(source, callId, received) {
      assert.equal(source.agent, agent)
      assert.equal(received, signal)
      assert.notEqual(callId, source.callId)
      const capture = { agent, callId, name: 'cua', arguments: { method: 'screenshot', params: target } }
      assert.equal(frames.isCapture(capture), true)
      assert.equal(frames.isCapture({ ...capture, agent: { ...agent } }), false)
      captures.push(capture)
      const outcome = screenshot('captured')
      frames.result(capture, outcome)
      return outcome
    },
  }
  const frames = createCuaFrames(host)
  return { exec, host, frames, saved, captures }
}

test('latest delivered image and matching window state drive previews without changing the coordinate mapping', async () => {
  const { frames, exec, captures, saved } = fixture()
  frames.result(exec('screenshot'), screenshot('old'))
  frames.result(exec('getState'), { value: { ...target, snapshotId: 'snap', tree: '[42] Save',
    windows: [{ ...target, title: 'Report.txt', appName: 'Editor', bounds }] } })
  const latest = screenshot('new')
  frames.result(exec('screenshot'), latest)
  frames.result(exec('screenshot'), { ...screenshot('failed'), isError: true })
  frames.result(exec('screenshot'), screenshot('wrong-window', 'elsewhere'))
  const evidence = await frames.evidence(exec('click', { x: 15, y: 10 }), signal)
  assert.deepEqual(evidence.frame, { data: Buffer.from(data), width, height, mediaType: 'image/png' })
  assert.match(evidence.anchor, /Report\.txt/)
  assert.deepEqual(evidence.images, [latest.value.attachment, ...saved])
  assert.deepEqual(evidence.visualPreview.map(item => item.variant), ['original', 'annotated', 'crop'])
  assert.deepEqual(evidence.visualPreview.map(item => item.attachment), evidence.images)
  assert.equal(saved.length, 2)
  assert.equal(captures.length, 0)
  const invoke = snapshotId => frames.evidence(exec('invoke', { elementId: '42', snapshotId }), signal)
  assert.match((await invoke('snap')).anchor, /Save/)
  assert.doesNotMatch((await invoke('unrelated')).anchor, /Save/)
})

test('screenshots are isolated by agent, application and window, and never replace missing pixel mappings', async () => {
  const { frames, exec, captures } = fixture()
  frames.result(exec('screenshot'), screenshot())
  const click = exec('click', { x: 10, y: 5 })
  for (const action of [
    { ...click, agent: { id: click.agent.id } }, exec('click', { appHandle: 'other', x: 0, y: 0 }),
    exec('click', { windowId: 'other', x: 0, y: 0 }), exec('drag', { windowId: 'other', fromX: 0, fromY: 0 }),
    exec('typeText', { windowId: undefined }), exec('pressKey', { appHandle: undefined }),
  ]) await assert.rejects(frames.evidence(action, signal), unavailable)
  frames.invalidate(click)
  await assert.rejects(frames.evidence(click, signal), unavailable)
  assert.equal(captures.length, 0)
})

test('a scoped observation preserves other windows, a resize or closure invalidates pixels', async () => {
  const { frames, exec } = fixture()
  const click = exec('click', { x: 5, y: 5 })
  frames.result(exec('screenshot'), screenshot())
  frames.result(exec('getState', { windowId: 'elsewhere' }), { value: { windows: [] } })
  assert.equal((await frames.evidence(click, signal)).images[0].attachmentId, 'original')
  for (const value of [[], [{ ...target, bounds: { ...bounds, width: 256 } }]]) {
    frames.result(exec('screenshot'), screenshot())
    frames.result(exec('listWindows', { windowId: undefined }), { value })
    await assert.rejects(frames.evidence(click, signal), unavailable)
  }
})

test('a safe capture has its own short-lived marker and is reused for later actions', async () => {
  for (const [method, params] of [['paste', { text: 'message' }], ['click', { normalized: true, x: 500, y: 500 }],
    ['mouseMove', { moveBy: true, x: -1, y: 2 }]]) {
    const { frames, exec, captures } = fixture()
    const evidence = await frames.evidence(exec(method, params), signal)
    assert.equal(evidence.images[0].attachmentId, 'captured')
    assert.equal(frames.isCapture(captures[0]), false)
    await frames.evidence(exec('pressKey', { key: 'Enter' }), signal)
    assert.equal(captures.length, 1)
  }
})

test('capture failures and foreign results never substitute unrelated evidence', async () => {
  const { frames, host, exec } = fixture()
  for (const outcome of [{ isError: true }, screenshot('foreign', 'another'), undefined]) {
    host.captureCua = async () => outcome
    await assert.rejects(frames.evidence(exec('paste'), signal), unavailable)
  }
  host.captureCua = async () => { throw new Error('not available') }
  await assert.rejects(frames.evidence(exec('paste'), signal), unavailable)
})

test('attachment-only frames load lazily and cancellation stops image processing', async () => {
  const { frames, host, exec, saved } = fixture()
  const shot = screenshot()
  delete shot.value.data
  frames.result(exec('screenshot'), shot)
  const controller = new AbortController()
  const click = exec('click', { x: 1, y: 1 })
  host.attachments.readImage = async (ref, received) => {
    assert.equal(ref, shot.value.attachment)
    assert.equal(received, controller.signal)
    controller.abort()
    return { ref, data }
  }
  await assert.rejects(frames.evidence(click, controller.signal), { name: 'AbortError' })
  assert.deepEqual(saved, [])
  host.attachments.readImage = async ref => ({ ref, data })
  assert.equal((await frames.evidence(click, signal)).frame.data, data)
})
