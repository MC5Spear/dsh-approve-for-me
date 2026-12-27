import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TYPERT, schemas } from '../typert.host.js'
import { normalizeConfig } from '../src/config.js'

const session = { sessionId: 'root' }
const approval = { ...session, approvalId: 'ask-1' }
const config = normalizeConfig()
const samples = {
  getState: [{}, {
    config, active: false, missingMode: false, executionModel: 'p/m', visualWeaveAvailable: false,
    concurrency: { running: 0, queued: 0 },
    selection: { model: 'p/m', effort: '', source: 'execution' },
    catalog: [{ id: 'p', name: 'Provider', models: [{ id: 'm', name: 'Model', efforts: [], supportsImage: true }] }],
  }],
  setSessionModel: [{ ...session, model: '' }, { ok: true }],
  repairAccessMode: [{}, { ok: true, message: '' }],
  getPending: [session, { items: [] }],
  answerPending: [{ ...approval, decision: 'allowed-once' }, { ok: true }],
  listRecords: [session, { items: [], nextCursor: null, counts: { all: 0, rejected: 0, manual: 0 } }],
  getRecord: [approval, null],
  getVisualPreview: [{ ...approval, variant: 'crop' }, {
    mediaType: 'image/png', base64: 'AA==', width: 1, height: 1, label: '局部放大',
  }],
}

test('Typert exposes the direct methods with strict Zod v4 codecs', () => {
  assert.equal(TYPERT.package, 'dsh-approve-for-me')
  assert.equal(TYPERT.face, 'host')
  assert.deepEqual(TYPERT.invocations.map(x => x.method).sort(), Object.keys(samples).sort())
  for (const { id, service, namespace, method, invocation, parameters, result } of TYPERT.invocations) {
    assert.equal(id, `${TYPERT.package}#approveForMe/${method}`)
    assert.equal(service, 'approveForMe')
    assert.equal(namespace, service)
    assert.equal(invocation.kind, 'direct')
    assert.equal(parameters.length, 1)
    const [{ wire, source, codec, strictCodec }] = parameters
    assert.equal(wire, 'args')
    assert.equal(source, 'json')
    assert.equal(strictCodec, codec)
    for (const [index, spec] of [codec, result].entries()) {
      assert.equal(spec.mode, 'strict')
      const parser = spec.create()
      assert.equal(parser._zod.version.major, 4)
      const value = samples[method][index]
      assert.deepEqual(parser.parse(value), value)
      assert.equal(parser.safeParse({ ...value, extra: true }).success, false)
    }
  }
})

test('invalid choices and undeclared nested fields cannot cross the wire', () => {
  const invalid = [
    ['setSessionModel', { ...session, model: 'unqualified' }],
    ['getRecord', { ...approval, sessionId: '' }],
    ['getVisualPreview', { ...approval, variant: 'screenshot' }],
    ['getVisualPreview', { ...approval, variant: 'original', attachmentRef: {} }],
    ['answerPending', { approvalId: 'ask-1', decision: 'allowed-once' }],
    ['answerPending', { ...approval, decision: 'always' }],
    ['listRecords', { ...session, cursor: -1 }],
    ['listRecords', { ...session, filter: 'other' }],
  ]
  for (const [method, input] of invalid) assert.equal(schemas[method].input.safeParse(input).success, false)
  const state = { ...samples.getState[1], config: { ...config, ui: { ...config.ui, extra: true } } }
  assert.equal(schemas.getState.output.safeParse(state).success, false)
})
