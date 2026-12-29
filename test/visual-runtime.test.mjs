import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { normalizeConfig } from '../src/config.js'
import { createRecords } from '../src/core/records.js'
import { createRuntime } from '../src/core/runtime.js'
import { createVisualWeaveBridge } from '../src/host/visual-weave-bridge.js'

const visual = { mode: 'batch', modelPolicy: 'prefer', model: 'p/vision', effort: 'high' }
const allow = { decision: 'allow', risk: 'low', authorization: 'explicit', rationale: '已授权。' }
const deny = { ...allow, decision: 'deny', rationale: '目标不符。', nextStep: '请核对目标。' }
const images = ['original', 'annotated'].map(variant => ({ attachmentId: variant, mediaType: 'image/png' }))
const noImage = { imageCapturedAt: null, imageId: null, imageSource: 'none', snapshotId: null }
const visualMeta = { imageCapturedAt: 12345, imageId: 'sha256:abc', imageSource: 'capture', snapshotId: 'tree-b', staleReason: 'tree-newer' }
const evidence = {
  images, visualMeta, anchor: '编辑器 (3, 4)', frame: { data: Uint8Array.of(12), mediaType: 'image/png', width: 10, height: 8 },
  visualPreview: images.map(attachment => ({ variant: attachment.attachmentId, width: 10, height: 8, label: '截图', attachment })),
}
const action = {
  sessionId: 'root', rootSessionId: 'root', approvalId: 'a', language: 'zh', executionModel: 'p/main',
  category: 'visual', allowScope: 'batch', tool: 'cua', cwd: '/project', loadEvidence: async () => evidence,
  args: { method: 'click', params: { appHandle: 'app', windowId: 'win', x: 3, y: 4 }, code: 'await cua.click(3, 4)' },
}
const question = { allowScope: 'session', args: { method: 'cua-app-access' }, loadEvidence: undefined }

function fixture({ raw = {}, override, verdict = allow, supportsImage = () => false, prepare, weave, call, records, saveImage } = {}) {
  const rows = [], prepared = [], requests = []
  const runtime = createRuntime({
    getConfig: () => normalizeConfig({ visual, ...raw }),
    getOverride: id => id === 'root' ? override : undefined,
    readSession: async () => ({ events: [], history: [] }),
    records: records ?? { append: async record => rows.push(record) }, weave,
    llm: {
      supportsImage, saveImage: saveImage ?? (async () => images[1]),
      prepare: async (route, signal) => {
        prepared.push(route)
        if (prepare) return prepare(route, signal)
        return { call: (args, onDispatch) => {
          requests.push(args)
          onDispatch?.()
          return call ? call(args) : { text: JSON.stringify(verdict) }
        } }
      },
    },
  })
  const ask = overrides => runtime.request({ ...action, ...overrides })
  const answer = decision => runtime.answerPending({ sessionId: 'root', approvalId: 'a', decision })
  return { runtime, ask, answer, rows, prepared, requests, pending: () => runtime.getPending('root') }
}

test('visual authorizations and actions share the same root model, effort and image capability check', async () => {
  const override = { model: 'p/manual', effort: 'low' }
  for (const enabled of [true, false]) {
    const { ask, rows, prepared, requests } = fixture({
      raw: { records: { capture: 'full' } }, override, supportsImage: async route => enabled && route === override.model,
    })
    assert.equal((await ask({ ...question, sessionId: 'child' })).decision, 'allowed-once')
    assert.equal((await ask({ approvalId: 'b' })).decision, 'allowed-once')
    for (const route of prepared) {
      assert.equal(route.model, enabled ? override.model : visual.model)
      assert.equal(route.effort, enabled ? override.effort : visual.effort)
      assert.equal(route.visual, true)
    }
    assert.equal(prepared.length, 2)
    assert.ok(!requests[0].messages[0].images?.length)
    assert.deepEqual(requests[1].messages[0].images, images)
    assert.match(requests[1].messages[0].content, /编辑器.*\(3, 4\)/)
    assert.match(requests[1].messages[0].content, /await cua.click/)
    assert.doesNotMatch(requests[1].messages[0].content, /attachmentId|sha256:abc|tree-b/)
    assert.deepEqual(rows[0].visual, { usedImages: false, weaveToolsOffered: false, ...noImage })
    assert.equal(rows[0].visualPreview, undefined)
    assert.deepEqual(rows[1].visual, {
      usedImages: true, weaveToolsOffered: false, anchor: evidence.anchor, annotationSkippedReason: undefined, ...visualMeta,
    })
    assert.deepEqual(rows[1].visualPreview, evidence.visualPreview)
    assert.equal(rows[1].modelSource, enabled ? 'session' : 'visual')
  }
})

test('an explicitly imageless app action is reviewed and can be rejected, with no image tools or previews', async () => {
  for (const method of ['launchApp', 'activate', 'show', 'sendKeyEvent']) {
    const { ask, requests, rows, prepared } = fixture({
      raw: { records: { capture: 'full' }, visual: { ...visual, borrowVisualWeave: true } },
      verdict: deny, weave: { available: () => true },
    })
    const params = method === 'sendKeyEvent' ? { appHandle: 'app', key: 'Enter', direction: 'down' } : { appHandle: 'app' }
    const result = await ask({
      allowScope: 'once', args: { method, params }, loadEvidence: async () => ({ images: [], visualMeta: { imageSource: 'none' } }),
    })
    assert.equal(result.source, 'model')
    assert.equal(result.decision, 'rejected')
    assert.equal(prepared[0].visual, true)
    assert.equal(requests.length, 1)
    const [{ messages, tools, system }] = requests
    assert.ok(messages[0].content.includes(method))
    assert.match(system, /没有截图.*用户授权.*不覆盖后续窗口操作/)
    assert.equal(messages[0].images, undefined)
    assert.ok(!tools.some(tool => tool.name.startsWith('visual_')))
    assert.deepEqual(rows[0].visual, { usedImages: false, weaveToolsOffered: false, ...noImage })
    assert.equal(rows[0].visualPreview, undefined)
  }
})

test('a unique window screenshot for an app action is identified as a reference only', async () => {
  const { ask, requests } = fixture()
  const result = await ask({ allowScope: 'once', args: { method: 'activate', params: { appHandle: 'app' } } })
  assert.equal(result.decision, 'allowed-once')
  assert.match(requests[0].system, /未指定窗口.*仅供参考/)
  assert.deepEqual(requests[0].messages[0].images, images)
})

test('missing evidence cannot silently turn a window action or a failed capture into a text-only approval', async () => {
  const { ask, prepared } = fixture()
  const app = { method: 'activate', params: { appHandle: 'app' } }
  for (const [args, value] of [[action.args, { images: [], visualMeta: noImage }], [app, { images: [] }], [app, undefined]]) {
    const result = await ask({ args, loadEvidence: async () => value })
    assert.equal(result.source, 'fault')
    assert.match(result.rationale, /截图/)
  }
  assert.equal(prepared.length, 0)
})

test('stale coordinates and missing window IDs give distinct advice before the model runs', async () => {
  for (const language of ['zh', 'en']) {
    const { ask, prepared, rows } = fixture()
    const stale = { ...visualMeta, imageSource: 'cache', staleReason: 'mutated' }
    const failed = (code, visualMeta) => async () => { throw Object.assign(new Error(), { code, visualMeta }) }
    const result = await ask({ language, loadEvidence: failed('VISUAL_FRAME_STALE', stale) })
    assert.equal(result.source, 'fault')
    assert.equal(result.decision, 'rejected')
    assert.match(result.nextStep, language === 'zh' ? /重新截屏.*位置/ : /new screenshot.*position/)
    assert.deepEqual(rows[0].visual, { usedImages: false, weaveToolsOffered: false, ...stale })
    assert.equal(rows[0].fault.stage, 'evidence')
    assert.equal(rows[0].fault.code, 'VISUAL_FRAME_STALE')
    const missing = await ask({ language, loadEvidence: failed('VISUAL_WINDOW_REQUIRED') })
    assert.equal(missing.source, 'fault')
    assert.match(missing.nextStep, /windowId/)
    assert.doesNotMatch(missing.nextStep, /截屏|截图|screenshot/)
    assert.equal(prepared.length, 0)
  }
})

test('a cancelled visual investigation keeps the tools already called and the original frame metadata', async () => {
  const started = Promise.withResolvers()
  const controller = new AbortController()
  const { ask, rows } = fixture({
    raw: { visual: { ...visual, borrowVisualWeave: true } },
    weave: { available: () => true, inspect: () => { started.resolve(); return new Promise(() => {}) } },
    call: () => ({ text: '', toolCalls: [
      { id: 'a', name: 'read_history', args: {} },
      { id: 'b', name: 'visual_measure', args: { kind: 'luma' } },
    ] }),
  })
  const pending = ask({ signal: controller.signal })
  await started.promise
  controller.abort()
  assert.equal((await pending).source, 'cancelled')
  assert.deepEqual(rows[0].toolNames, ['read_history', 'visual_measure'])
  assert.equal(rows[0].visual.weaveToolsOffered, true)
  assert.equal(rows[0].visual.imageId, visualMeta.imageId)
  assert.equal(rows[0].visualPreview, undefined)
})

test('visual approval bypasses sandbox limits and H1–H3 without changing sandbox approvals', async () => {
  const { ask, prepared, rows } = fixture({ raw: { allowEscalationTo: 'workspace-write' } })
  const input = { requestedMode: 'danger-full-access', args: { ...action.args, command: 'rm -rf /' } }
  assert.equal((await ask(input)).decision, 'allowed-once')
  assert.equal((await ask({ ...input, approvalId: 'b', category: 'sandbox', tool: 'bash', allowScope: 'once' })).source, 'guard')
  assert.equal(prepared.length, 1)
  assert.equal(rows[1].category, 'sandbox')
  assert.equal(rows[1].allowScope, 'once')
})

test('pending visual previews last only until the manual decision, independently of capture level', async () => {
  for (const capture of ['off', 'summary', 'full']) {
    const { ask, pending, answer, rows } = fixture({ raw: { fallback: 'ask', records: { capture } }, verdict: deny })
    const result = ask()
    await turn()
    const [item] = pending()
    assert.equal(item.stage, 'manual')
    assert.equal(item.rationale, deny.rationale)
    assert.equal(item.nextStep, deny.nextStep)
    assert.equal(item.allowScope, 'batch')
    assert.deepEqual(item.visualPreview, evidence.visualPreview)
    assert.equal(answer('pause'), true)
    assert.equal(answer('allowed-once'), true)
    assert.deepEqual(pending(), [])
    assert.equal((await result).decision, 'allowed-once')
    assert.equal(rows[0].visual.usedImages, true)
    assert.deepEqual(rows[0].visualPreview, capture === 'full' ? evidence.visualPreview : undefined)
  }
})

test('missing frames and lost model capabilities use fallback, with no text-only decision or child handoff', async () => {
  for (const missingFrame of [true, false]) {
    const prepare = () => { throw Object.assign(new Error('provider detail'), { code: 'VISUAL_MODEL_UNAVAILABLE' }) }
    const { ask, requests, pending, answer, prepared, rows } = fixture({ raw: { fallback: 'ask' }, prepare })
    const change = missingFrame ? { loadEvidence: async () => ({ images: [] }) } : question
    const result = ask(change)
    await turn()
    const [item] = pending()
    assert.equal(item.stage, 'manual')
    assert.match(item.rationale, missingFrame ? /截图/ : /图片输入/)
    assert.equal(item.allowScope, missingFrame ? 'batch' : 'session')
    assert.equal(answer('rejected'), true)
    assert.equal((await result).source, 'manual')
    const child = await ask({ ...change, sessionId: 'child', approvalId: 'other' })
    assert.equal(child.source, 'fault')
    assert.equal(child.decision, 'rejected')
    assert.equal(rows[0].fault, undefined)
    assert.equal(rows[1].fault.stage, missingFrame ? 'evidence' : 'prepare')
    assert.equal(requests.length, 0)
    assert.equal(prepared.length, missingFrame ? 0 : 2)
  }
})

test('model lookup and evidence share the review deadline, and cancellation releases the task', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const lookup = Promise.withResolvers()
  const { ask, runtime, rows } = fixture({
    raw: { reviewer: { timeoutSec: 1 } }, override: { model: 'p/manual' }, supportsImage: () => lookup.promise,
  })
  let observed
  const result = ask({ loadEvidence: signal => { observed = signal; return new Promise(() => {}) } })
  t.mock.timers.tick(400)
  lookup.resolve(true)
  await turn()
  t.mock.timers.tick(600)
  assert.equal((await result).source, 'timeout')
  assert.equal(observed.aborted, true)
  assert.equal(rows[0].fault.stage, 'evidence')
  assert.equal(rows[0].reviewMs, 1000)
  assert.equal(rows[0].queueMs, 0)
  assert.deepEqual(runtime.stats(), { running: 0, queued: 0 })
})

test('a visual model lookup timeout is recorded before evidence or preparation starts', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { ask, rows, prepared } = fixture({
    raw: { reviewer: { timeoutSec: 1 } }, override: { model: 'p/manual' }, supportsImage: () => new Promise(() => {}),
  })
  const result = ask()
  t.mock.timers.tick(1000)
  assert.equal((await result).source, 'timeout')
  assert.equal(rows[0].fault.stage, 'select-model')
  assert.equal(rows[0].visual.weaveToolsOffered, false)
  assert.equal(prepared.length, 0)
})

test('the selected visual model limits concurrency across roots, and queued time costs no review budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const first = Promise.withResolvers()
  let calls = 0
  const { ask, runtime, rows } = fixture({
    raw: { reviewer: { timeoutSec: 2 }, concurrency: { models: [{ model: visual.model, max: 1 }] } },
    call: () => ++calls === 1 ? first.promise : { text: JSON.stringify(allow) },
  })
  const original = ask()
  const second = ask({ rootSessionId: 'other', sessionId: 'other', approvalId: 'b', executionModel: 'p/other' })
  await turn()
  assert.deepEqual(runtime.stats(), { running: 1, queued: 1 })
  t.mock.timers.tick(1500)
  first.resolve({ text: JSON.stringify(allow) })
  assert.equal((await original).decision, 'allowed-once')
  assert.equal((await second).decision, 'allowed-once')
  const record = rows.find(row => row.approvalId === 'b')
  assert.equal(record.queueMs, 1500)
  assert.equal(record.reviewMs, 0)
})

test('an inbox correction restarts the judgment without replacing or recapturing the fixed frame', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let captures = 0, calls = 0
  const { ask, runtime, requests } = fixture({
    call: () => ++calls === 1 ? new Promise(() => {}) : { text: JSON.stringify(deny) },
  })
  const result = ask({ loadEvidence: async () => { captures++; return evidence } })
  await turn()
  runtime.notifyUserInput('root')
  await turn()
  t.mock.timers.tick(200)
  assert.equal((await result).decision, 'rejected')
  assert.equal(captures, 1)
  assert.equal(requests.length, 2)
  for (const request of requests) assert.deepEqual(request.messages[0].images, evidence.images)
})

test('cancelling the host call or leaving visual mode closes a paused manual card', async () => {
  for (const exit of ['cancel', 'mode']) {
    const raw = { fallback: 'ask', visual: { ...visual } }
    const { ask, runtime, pending, answer } = fixture({ raw, verdict: deny })
    const controller = new AbortController()
    const result = ask({ signal: controller.signal })
    await turn()
    assert.equal(answer('pause'), true)
    if (exit === 'cancel') controller.abort()
    else { raw.visual.mode = 'session'; runtime.refresh() }
    assert.deepEqual(pending(), [])
    assert.equal((await result).source, 'cancelled')
  }
})

test('only an opted-in visual review with a fixed frame and active service exposes image tools', async () => {
  for (const enabled of [false, true]) {
    let available = true
    const { ask, requests, rows } = fixture({
      raw: { visual: { ...visual, borrowVisualWeave: enabled } }, weave: { available: () => available, inspect: async () => ({}) },
    })
    await ask()
    await ask({ ...question, approvalId: 'b' })
    available = false
    await ask({ approvalId: 'c' })
    assert.deepEqual(requests.map(request => request.tools.length), [enabled ? 6 : 4, 4, 4])
    assert.deepEqual(rows.map(row => row.visual.weaveToolsOffered), [enabled, false, false])
  }
})

test('tools built for a request that exceeds the model window are not recorded as offered', async () => {
  const { ask, rows } = fixture({
    raw: { visual: { ...visual, borrowVisualWeave: true } },
    weave: { available: () => true, inspect: async () => ({}) },
    prepare: async () => ({ contextWindow: 1024, call: () => ({ text: JSON.stringify(allow) }) }),
  })
  assert.equal((await ask()).source, 'fault')
  assert.equal(rows[0].fault.stage, 'review')
  assert.equal(rows[0].calls, 0)
  assert.equal(rows[0].visual.weaveToolsOffered, false)
})

test('Visual Weave hot starts and stops distinguish offered tools from calls in stored reviews', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.records-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const records = createRecords(dir)
  const ctx = new EventEmitter()
  let service
  ctx.get = key => key === 'visualWeaveImageInspect' ? service : undefined
  const weave = createVisualWeaveBridge(ctx)
  const ops = []
  const crop = { x0: 2, y0: 3, x1: 5, y1: 6 }
  const measure = { kind: 'sample', point: [3, 4] }
  const attachment = { attachmentId: 'cropped', mediaType: 'image/png' }
  const toolCalls = [
    { id: 'crop', name: 'visual_crop', args: crop },
    { id: 'pixel', name: 'visual_measure', args: measure },
  ]
  const names = toolCalls.map(tool => tool.name)
  const raw = { visual: { ...visual, borrowVisualWeave: true }, records: { capture: 'summary' } }
  let invoke = false
  const { ask, requests } = fixture({
    raw, records, weave, saveImage: async () => attachment,
    call: ({ messages }) => invoke && messages.length === 1 ? { text: '', toolCalls } : { text: JSON.stringify(allow) },
  })
  async function check(approvalId, offered) {
    const first = requests.length
    assert.equal((await ask({ approvalId })).decision, 'allowed-once')
    const tools = requests[first].tools.map(tool => tool.name).filter(name => name.startsWith('visual_'))
    assert.deepEqual(tools, offered ? names : [])
    const row = await records.get({ sessionId: 'root', approvalId })
    assert.equal(row.capture, raw.records.capture)
    assert.equal(row.visual.weaveToolsOffered, row.capture === 'off' ? undefined : offered)
    assert.deepEqual(row.toolNames, invoke && row.capture !== 'off' ? names : undefined)
  }

  await check('missing', false)
  service = {
    version: 1,
    inspect(bytes, op) {
      assert.equal(bytes, evidence.frame.data)
      ops.push(op)
      return op.kind === 'crop'
        ? { kind: 'crop', data: Uint8Array.of(1, 2), mediaType: 'image/png' }
        : { kind: 'measure', result: { hex: '#112233' } }
    },
  }
  ctx.emit('internal/service', 'visualWeaveImageInspect')
  await check('offered-only', true)
  assert.deepEqual(ops, [])
  invoke = true
  await check('used', true)
  assert.deepEqual(ops, [{ kind: 'crop', rect: crop, scale: 4 }, { kind: 'measure', measure }])
  const results = requests.at(-1).messages.filter(message => message.role === 'tool')
  assert.deepEqual(results.map(result => result.toolCallId), ['crop', 'pixel'])
  assert.deepEqual(results[0].images, [attachment])
  assert.deepEqual(JSON.parse(results[1].content), { hex: '#112233' })
  raw.records.capture = 'full'
  await check('full', true)
  raw.records.capture = 'off'
  await check('off', true)
  invoke = false
  service = undefined
  ctx.emit('internal/service', 'visualWeaveImageInspect')
  raw.records.capture = 'summary'
  await check('stopped', false)
})
