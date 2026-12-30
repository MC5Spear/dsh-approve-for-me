import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { normalizeConfig } from '../src/config.js'
import { createRecords } from '../src/core/records.js'
import { createRuntime } from '../src/core/runtime.js'
import { schemas } from '../typert.host.js'

const request = {
  sessionId: 'main', rootSessionId: 'main', approvalId: 'a', language: 'zh',
  tool: 'bash', args: { command: 'pwd' }, cwd: '/project', requestedMode: 'workspace-write', executionModel: 'p/m',
}

async function setup(t, call, { readSession, capture = 'summary', fallback = 'reject', timeoutSec = 10 } = {}) {
  const dir = await mkdtemp(join(process.cwd(), '.records-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const records = createRecords(dir)
  const runtime = createRuntime({
    getConfig: () => normalizeConfig({ fallback, records: { capture }, reviewer: { timeoutSec } }),
    getOverride: () => undefined, llm: { prepare: () => ({ call }) },
    readSession: readSession ?? (() => ({ events: [], history: [] })), records,
  })
  async function stored() {
    const { sessionId, approvalId } = request
    const page = schemas.listRecords.output.parse(await records.list({ sessionId }))
    const row = schemas.getRecord.output.parse(await records.get({ sessionId, approvalId }))
    assert.deepEqual(page.items[0].fault, row.fault)
    const [file] = await readdir(dir)
    assert.doesNotMatch(await readFile(join(dir, file), 'utf8'), /fixtureSecret|privatePayload/)
    return row
  }
  return { runtime, stored }
}

test('a persistent 502 fails closed after two retries and stores only the final sanitized diagnosis', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const capture of ['summary', 'full', 'off']) {
    let calls = 0
    const { runtime, stored } = await setup(t, () => {
      calls++
      const message = calls < 3 ? 'earlier attempt' : 'Bad Gateway Bearer fixtureSecret token=fixtureSecret prompt: privatePayload'
      throw Object.assign(new Error('outer'), { code: 'HTTP', failure: { code: 'SERVER_ERROR', status: 502, message } })
    }, { capture })
    const pending = runtime.request(request)
    await turn()
    assert.equal(calls, 1)
    t.mock.timers.tick(1500)
    await turn()
    assert.equal(calls, 2)
    t.mock.timers.tick(3000)
    const result = await pending
    assert.equal(result.source, 'fault')
    assert.equal(result.decision, 'rejected')
    assert.equal(result.fault, undefined)
    assert.equal(calls, 3)
    assert.deepEqual(runtime.stats(), { running: 0, queued: 0 })
    assert.deepEqual(runtime.getPending('main'), [])
    const row = await stored()
    assert.equal(row.calls, 3)
    assert.deepEqual(row.fault, capture === 'off' ? undefined : {
      stage: 'review', code: 'SERVER_ERROR', status: 502, message: 'Bad Gateway Bearer [redacted] token=[redacted]',
    })
  }
})

test('context faults keep a bounded first line and do not include the request or stack', async t => {
  const { runtime, stored } = await setup(t, () => assert.fail(), {
    readSession() {
      throw new TypeError('Cannot read history token=fixtureSecret ' + '📚'.repeat(140) + '\nprivatePayload')
    },
  })
  assert.equal((await runtime.request(request)).source, 'fault')
  const { fault, calls } = await stored()
  assert.equal(calls, 0)
  assert.equal(fault.stage, 'context')
  assert.equal(fault.code, 'TypeError')
  assert.match(fault.message, /^Cannot read history token=\[redacted\].*…$/u)
  assert.ok(fault.message.length <= 220 && fault.message.isWellFormed())
})

test('deadline and host cancellation stop backoff without another call or leaking abort details', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const source of ['timeout', 'cancelled']) {
    let calls = 0
    const { runtime, stored } = await setup(t, () => {
      calls++
      throw Object.assign(new Error('fetch failed token=fixtureSecret'), { cause: { code: 'ECONNRESET' } })
    }, { timeoutSec: 1 })
    const controller = new AbortController()
    const pending = runtime.request({ ...request, signal: controller.signal })
    await turn()
    if (source === 'cancelled') controller.abort(new Error('privatePayload'))
    t.mock.timers.tick(1000)
    assert.equal((await pending).source, source)
    const row = await stored()
    assert.equal(row.source, source)
    assert.deepEqual(row.fault, source === 'cancelled' ? undefined : {
      stage: 'review', code: 'TimeoutError', message: 'Review timed out',
    })
    t.mock.timers.tick(2000)
    assert.equal(calls, 1)
  }
})

test('a delayed deadline timer cannot let backoff dispatch a late model call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let calls = 0
  const { runtime, stored } = await setup(t, () => {
    calls++
    throw Object.assign(new Error('Bad gateway'), { status: 502 })
  }, { timeoutSec: 2 })
  const pending = runtime.request(request)
  await turn()
  t.mock.timers.tick(1500)
  t.mock.timers.setTime(2200)
  assert.equal((await pending).source, 'timeout')
  assert.equal(calls, 1)
  assert.equal((await stored()).fault.stage, 'review')
})

test('a provider abort has a diagnosis, while manual takeover after a fault has none', async t => {
  for (const fallback of ['reject', 'ask']) {
    const { runtime, stored } = await setup(t, () => {
      throw new DOMException('Request cancelled\nprivatePayload', 'AbortError')
    }, { fallback })
    const pending = runtime.request(request)
    await turn()
    if (fallback === 'ask') assert.ok(runtime.answerPending({ ...request, decision: 'rejected' }))
    assert.equal((await pending).source, fallback === 'ask' ? 'manual' : 'fault')
    const row = await stored()
    assert.equal(row.calls, 1)
    assert.deepEqual(row.fault, fallback === 'ask' ? undefined : {
      stage: 'review', code: 'AbortError', message: 'Request cancelled',
    })
  }
})
