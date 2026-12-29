import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../src/config.js'
import { schemas } from '../typert.host.js'

const approval = { sessionId: 'main', approvalId: 'request' }

test('getState requires both manual settings and only permits null for the wait limit', () => {
  const state = {
    active: true, missingMode: false, catalog: [], executionModel: '', visualWeaveAvailable: false,
    concurrency: { running: 0, queued: 0 },
    selection: { model: '', effort: '', source: 'execution' },
  }
  const accepts = manual => schemas.getState.output.safeParse({
    ...state, config: { ...normalizeConfig(), manual },
  }).success
  const defaults = { timeoutSec: 300, extendSec: 180 }
  assert.ok(accepts(defaults))
  assert.ok(accepts({ timeoutSec: null, extendSec: 90 }))
  for (const fields of [
    { timeoutSec: 0 }, { timeoutSec: 1.2 }, { extendSec: null }, { extendSec: 0 },
    { timeoutSec: undefined }, { extendSec: undefined }, { paused: true },
  ]) assert.equal(accepts({ ...defaults, ...fields }), false)
})

test('getPending exposes running, paused and unlimited timers without internal timestamps', () => {
  const item = {
    ...approval, rootSessionId: 'main', model: 'p/m', modelName: '', providerName: '', effort: '',
    action: { tool: 'shell', summary: 'pwd', cwd: '/workspace' },
    stage: 'manual', answerable: true, queueAhead: 0, remainingSec: 12, paused: false, unlimited: false, extendSec: 90,
  }
  const output = schemas.getPending.output
  const items = [item, { ...item, paused: true }, { ...item, unlimited: true, remainingSec: null }]
  assert.deepEqual(output.parse({ items }), { items })
  const write = { ...item, action: { tool: 'write', summary: 'Write report', cwd: '.', targetPaths: ['report'] } }
  assert.deepEqual(output.parse({ items: [write] }), { items: [write] })
  for (const fields of [
    { paused: undefined }, { unlimited: undefined }, { extendSec: undefined }, { remainingSec: undefined },
    { paused: 1 }, { unlimited: 'false' }, { extendSec: 0 }, { remainingSec: -1 }, { frozenMs: 12000 },
  ]) assert.equal(output.safeParse({ items: [{ ...item, ...fields }] }).success, false)
})

test('listRecords requires a strict set of nonnegative integer counts', () => {
  const output = schemas.listRecords.output
  const page = { items: [], nextCursor: null }
  const counts = { all: 5, rejected: 2, manual: 1 }
  assert.deepEqual(output.parse({ ...page, counts }), { ...page, counts })
  assert.equal(output.safeParse(page).success, false)
  for (const fields of [{ all: undefined }, { rejected: -1 }, { manual: 0.5 }, { extra: 0 }]) {
    assert.equal(output.safeParse({ ...page, counts: { ...counts, ...fields } }).success, false)
  }
})

test('record RPCs accept old and new visual diagnostics without exposing attachment objects', () => {
  const row = {
    ...approval, rootSessionId: 'main', category: 'visual', capture: 'summary', modelSource: 'visual',
    model: 'p/m', modelName: '', providerName: '', effort: '', decision: 'rejected', source: 'model',
    createdAt: 1, summary: 'Activate', tool: 'cua', durationMs: 5, queueMs: 1, reviewMs: 4, manualMs: 0,
    calls: 2, usage: {},
  }
  const visual = { usedImages: true, imageCapturedAt: 123, imageId: 'sha256:abc', imageSource: 'capture',
    snapshotId: 'tree', staleReason: 'tree-newer' }
  const items = [
    { ...row, visual: { usedImages: false } },
    { ...row, visual: { ...visual, weaveToolsOffered: true }, toolNames: ['visual_crop', 'visual_measure'] },
    { ...row, visual: { usedImages: false, weaveToolsOffered: false, imageSource: 'none', imageCapturedAt: null, imageId: null, snapshotId: null } },
  ]
  const page = { items, counts: { all: 3, rejected: 3, manual: 0 }, nextCursor: null }
  assert.deepEqual(schemas.listRecords.output.parse(page), page)
  for (const item of items) assert.deepEqual(schemas.getRecord.output.parse(item), item)
  for (const fields of [{ imageSource: 'unknown' }, { imageId: { data: 'abc' } }, { attachment: {} }, { weaveToolsOffered: 'false' }]) {
    assert.equal(schemas.getRecord.output.safeParse({ ...row, visual: { ...visual, ...fields } }).success, false)
  }
})

test('record RPCs accept concise fault diagnostics and reject unknown stages, HTTP statuses and payloads', () => {
  const row = {
    ...approval, rootSessionId: 'main', capture: 'summary', modelSource: 'execution',
    model: 'p/m', modelName: '', providerName: '', effort: '', decision: 'rejected', source: 'fault',
    createdAt: 1, summary: 'Check', tool: 'shell', durationMs: 5, queueMs: 1, reviewMs: 4, manualMs: 0,
    calls: 2, usage: {},
  }
  const fault = { stage: 'review', code: 'SERVER_ERROR', status: 502, message: 'Bad gateway' }
  const items = [
    row, { ...row, fault },
    { ...row, capture: 'full', source: 'timeout', fault: { stage: 'context', code: 'TimeoutError', message: 'Timed out' } },
  ]
  const page = { items, counts: { all: 3, rejected: 3, manual: 0 }, nextCursor: null }
  assert.deepEqual(schemas.listRecords.output.parse(page), page)
  for (const item of items) assert.deepEqual(schemas.getRecord.output.parse(item), item)
  for (const fields of [
    { stage: 'queued' }, { code: '' }, { message: undefined }, { status: '502' },
    { status: 99 }, { status: 600 }, { status: 500.5 }, { prompt: 'private' },
  ]) {
    const bad = { ...row, fault: { ...fault, ...fields } }
    assert.equal(schemas.getRecord.output.safeParse(bad).success, false)
    assert.equal(schemas.listRecords.output.safeParse({ ...page, items: [bad] }).success, false)
  }
})

test('answerPending accepts explicit timer actions without a client-supplied duration', () => {
  const input = schemas.answerPending.input
  for (const decision of ['allowed-once', 'rejected', 'pause', 'resume', 'extend']) {
    const command = { ...approval, decision }
    assert.deepEqual(input.parse(command), command)
  }
  assert.equal(input.safeParse({ ...approval, decision: 'hold' }).success, false)
  assert.equal(input.safeParse({ ...approval, decision: 'extend', extendSec: 300 }).success, false)
})
