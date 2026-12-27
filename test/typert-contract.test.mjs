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

test('answerPending accepts explicit timer actions without a client-supplied duration', () => {
  const input = schemas.answerPending.input
  for (const decision of ['allowed-once', 'rejected', 'pause', 'resume', 'extend']) {
    const command = { ...approval, decision }
    assert.deepEqual(input.parse(command), command)
  }
  assert.equal(input.safeParse({ ...approval, decision: 'hold' }).success, false)
  assert.equal(input.safeParse({ ...approval, decision: 'extend', extendSec: 300 }).success, false)
})
