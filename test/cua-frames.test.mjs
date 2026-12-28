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
    exec('pressKey', { appHandle: undefined }),
  ]) await assert.rejects(frames.evidence(action, signal), unavailable)
  frames.invalidate(click)
  await assert.rejects(frames.evidence(click, signal), unavailable)
  assert.equal(captures.length, 0)
})

test('a new same-size tree refreshes the image before reviewing the new control', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { frames, exec, captures } = fixture()
  const state = (snapshotId, tree) => frames.result(exec('getState'), { value: {
    ...target, snapshotId, tree, windows: [{ ...target, bounds }],
  } })
  state('A', '[10] Video')
  const old = screenshot('before-popup')
  old.value.data = encodePng({ width, height, data: Buffer.alloc(width * height * 4) }).toString('base64')
  frames.result(exec('screenshot'), old)
  t.mock.timers.tick(100)
  state('B', '[10] Video\n[42] Close login dialog')
  const invoke = exec('invoke', { snapshotId: 'B', elementId: '42' })
  const evidence = await frames.evidence(invoke, signal)
  assert.equal(captures.length, 1)
  assert.deepEqual(evidence.frame.data, data)
  assert.equal(evidence.images[0].attachmentId, 'captured')
  assert.match(evidence.anchor, /Close login dialog/)
  assert.deepEqual(evidence.visualMeta, {
    imageCapturedAt: 1100, imageId: 'captured', imageSource: 'capture', snapshotId: 'B', staleReason: 'tree-newer',
  })
  const reused = await frames.evidence(invoke, signal)
  assert.equal(reused.visualMeta.imageSource, 'cache')
  assert.equal(reused.visualMeta.staleReason, undefined)
  // 即使控件操作未执行，审批内部的补截图也未交给执行助手定位像素。
  frames.result(invoke, { isError: true })
  const click = exec('click', { x: 4, y: 8 })
  await assert.rejects(frames.evidence(click, signal), unavailable)
  frames.result(exec('screenshot'), screenshot('seen-by-agent'))
  assert.equal((await frames.evidence(click, signal)).visualMeta.imageId, 'seen-by-agent')
  assert.equal(captures.length, 1)
})

test('an app-wide snapshot ages every reported window without assigning a shared tree to one window', async () => {
  const { frames, exec, captures } = fixture()
  const windows = [target.windowId, 'second'].map(windowId => ({ windowId, bounds }))
  for (const { windowId } of windows) frames.result(exec('screenshot', { windowId }), screenshot(windowId, windowId))
  frames.result(exec('getState', { windowId: undefined }), { value: {
    windowId: null, windows, snapshotId: 'app-snap', tree: '[42] Another window',
  } })
  for (const { windowId } of windows) {
    await assert.rejects(frames.evidence(exec('click', { windowId, x: 5, y: 4 }), signal), { code: 'VISUAL_FRAME_STALE' })
  }
  assert.equal(captures.length, 0)
  const action = exec('invoke', { elementId: '42', snapshotId: 'app-snap' })
  const evidence = await frames.evidence(action, signal)
  assert.equal(captures.length, 1)
  assert.equal(evidence.visualMeta.snapshotId, 'app-snap')
  assert.equal(evidence.visualMeta.staleReason, 'tree-newer')
  assert.doesNotMatch(evidence.anchor, /Another window/)
})

test('writes invalidate only affected screenshots, while reads and failed actions preserve them', async () => {
  const { frames, exec, captures } = fixture()
  const invoke = exec('invoke', { elementId: '42', snapshotId: 'B' })
  frames.result(exec('screenshot'), screenshot())
  frames.result(exec('click', { windowId: 'elsewhere' }), { value: { dispatched: true } })
  frames.result(exec('click'), { isError: true, value: {} })
  frames.result(exec('invoke'), { value: { dispatched: false } })
  frames.result(exec('listActions'), { value: ['Invoke'] })
  assert.equal((await frames.evidence(exec('click', { x: 3, y: 4 }), signal)).visualMeta.imageId, 'original')
  assert.equal((await frames.evidence(invoke, signal)).visualMeta.imageSource, 'cache')
  frames.result(exec('click'), { value: { dispatched: true } })
  const evidence = await frames.evidence(invoke, signal)
  assert.equal(evidence.visualMeta.staleReason, 'mutated')
  assert.equal(evidence.visualMeta.imageId, 'captured')
  assert.equal(captures.length, 1)
  assert.equal((await frames.evidence(invoke, signal)).visualMeta.imageSource, 'cache')
})

test('semantic, normalized and relative actions refresh after 15 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const [method, params] of [['invoke', { elementId: '42', snapshotId: 'B' }],
    ['click', { x: 50, y: 20, normalized: true }], ['mouseMove', { x: 3, y: -1, moveBy: true }]]) {
    const { frames, exec, captures } = fixture()
    frames.result(exec('screenshot'), screenshot())
    t.mock.timers.tick(15_000)
    const action = exec(method, params)
    assert.equal((await frames.evidence(action, signal)).visualMeta.imageSource, 'cache')
    t.mock.timers.tick(1)
    const evidence = await frames.evidence(action, signal)
    assert.equal(evidence.visualMeta.staleReason, 'expired')
    assert.equal(evidence.visualMeta.imageSource, 'capture')
    assert.equal(captures.length, 1)
  }
})

test('pixels use the last screenshot for up to 30 seconds and never recapture after a write, new tree or expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const reason of ['tree-newer', 'mutated', 'expired']) {
    const { frames, exec, captures } = fixture()
    frames.result(exec('screenshot'), screenshot())
    t.mock.timers.tick(30_000)
    const click = exec('click', { x: 0, y: 0 })
    assert.equal((await frames.evidence(click, signal)).visualMeta.imageId, 'original')
    if (reason === 'tree-newer') {
      frames.result(exec('getState'), { value: { windows: [{ ...target, bounds }], tree: 'changed', snapshotId: 'B' } })
    } else if (reason === 'mutated') frames.result(exec('typeText'), { value: { dispatched: true } })
    else t.mock.timers.tick(1)
    for (const action of [click, exec('drag', { fromX: 0, fromY: 0, toX: 5, toY: 6 })]) {
      await assert.rejects(frames.evidence(action, signal), error => {
        assert.equal(error.code, 'VISUAL_FRAME_STALE')
        assert.match(error.message, /重新截屏/)
        assert.equal(error.visualMeta.staleReason, reason)
        assert.equal(error.visualMeta.imageId, 'original')
        return true
      })
    }
    frames.result(exec('screenshot'), screenshot('fresh'))
    assert.equal((await frames.evidence(click, signal)).visualMeta.imageId, 'fresh')
    assert.equal(captures.length, 0)
  }
})

test('a failed refresh cannot fall back to the stale image', async () => {
  const { frames, exec, host } = fixture()
  frames.result(exec('screenshot'), screenshot('stale'))
  frames.result(exec('click'), { value: { dispatched: true } })
  for (const failure of [{ isError: true }, screenshot('other', 'foreign'), screenshot('unobserved')]) {
    host.captureCua = async () => failure
    await assert.rejects(frames.evidence(exec('invoke'), signal), unavailable)
  }
})

test('a new tree or write during capture prevents the delayed screenshot from entering the cache', async () => {
  for (const method of ['getState', 'click']) {
    const { frames, exec, host, captures } = fixture()
    const capture = host.captureCua
    host.captureCua = (...args) => {
      frames.result(exec(method), { value: method === 'click' ? { dispatched: true } : {
        windows: [{ ...target, bounds }], tree: '[42] New dialog', snapshotId: 'B',
      } })
      return capture(...args)
    }
    await assert.rejects(frames.evidence(exec('invoke'), signal), unavailable)
    assert.equal(captures.length, 1)
    host.captureCua = capture
    const fresh = await frames.evidence(exec('invoke'), signal)
    assert.equal(captures.length, 2)
    assert.equal(fresh.visualMeta.imageSource, 'capture')
    if (method === 'getState') assert.equal(fresh.visualMeta.snapshotId, 'B')
  }
})

test('application actions use only a unique and fresh reference, and never guess the target window', async () => {
  const { frames, exec, captures } = fixture()
  const app = method => exec(method, { windowId: undefined })
  for (const method of ['launchApp', 'activate', 'show', 'sendKeyEvent']) {
    const evidence = await frames.evidence(app(method), signal)
    assert.deepEqual(evidence.images, [])
    assert.deepEqual(evidence.visualMeta, { imageSource: 'none', imageCapturedAt: null, imageId: null, snapshotId: null })
  }
  frames.result(exec('screenshot'), screenshot())
  const activate = app('activate')
  assert.equal((await frames.evidence(activate, signal)).visualMeta.imageId, 'original')
  assert.equal(activate.arguments.params.windowId, undefined)
  frames.result(activate, { value: { dispatched: true } })
  assert.equal((await frames.evidence(app('show'), signal)).visualMeta.imageSource, 'none')
  frames.result(exec('screenshot'), screenshot())
  frames.result(exec('screenshot', { windowId: 'second' }), screenshot('second-image', 'second'))
  assert.deepEqual((await frames.evidence(activate, signal)).images, [])
  for (const method of ['click', 'invoke', 'typeText', 'drag', 'toggleMouse']) {
    await assert.rejects(frames.evidence(app(method), signal), { code: 'VISUAL_WINDOW_REQUIRED', message: /windowId/ })
  }
  assert.equal(captures.length, 0)
})

test('application keyboard and accessibility capabilities are isolated by agent', async () => {
  const { frames, exec } = fixture()
  const action = exec('invoke', { windowId: undefined, snapshotId: 'B', elementId: '42' })
  frames.result(exec('getCapabilities'), { value: { appLevelAccessibility: true, keyboard: ['app'] } })
  assert.deepEqual((await frames.evidence(action, signal)).images, [])
  assert.deepEqual((await frames.evidence(exec('typeText', { windowId: undefined }), signal)).images, [])
  await assert.rejects(frames.evidence({ ...action, agent: {} }, signal), { code: 'VISUAL_WINDOW_REQUIRED' })
  frames.invalidate(action)
  await assert.rejects(frames.evidence(action, signal), { code: 'VISUAL_WINDOW_REQUIRED' })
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

test('an in-flight attachment read cannot deliver a frame invalidated before review', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const change of ['tree-newer', 'mutated', 'expired', 'replaced', 'semantic']) {
    const { frames, exec, host, captures } = fixture()
    const shot = screenshot('loading')
    delete shot.value.data
    frames.result(exec('screenshot'), shot)
    const read = Promise.withResolvers()
    host.attachments = { readImage: () => read.promise, saveImage: async () => shot.value.attachment }
    const action = change === 'semantic' ? exec('invoke', { elementId: '42', snapshotId: 'B' }) : exec('click', { x: 5, y: 8 })
    const pending = frames.evidence(action, signal)
    if (change === 'mutated') frames.result(exec('click'), { value: { dispatched: true } })
    else if (change === 'expired') t.mock.timers.tick(30_001)
    else if (change === 'replaced') frames.result(exec('screenshot'), screenshot('newer'))
    else frames.result(exec('getState'), { value: { windows: [{ ...target, bounds }], tree: '[42] Close', snapshotId: 'B' } })
    read.resolve({ data })
    if (change === 'semantic') {
      const evidence = await pending
      assert.equal(evidence.visualMeta.imageId, 'captured')
      assert.equal(evidence.visualMeta.staleReason, 'tree-newer')
      assert.match(evidence.anchor, /Close/)
      assert.equal(captures.length, 1)
    } else {
      await assert.rejects(pending, { code: 'VISUAL_FRAME_STALE' })
      assert.equal(captures.length, 0)
    }
  }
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
