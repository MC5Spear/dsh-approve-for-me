import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createRecords } from '../src/core/records.js'

async function fixture(t, active) {
  const dir = await mkdtemp(join(process.cwd(), '.records-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store: createRecords(dir, active) }
}

const sample = {
  sessionId: 'root', rootSessionId: 'root', approvalId: 'a', source: 'model',
  decision: 'rejected', summary: 'Check build', calls: 1, usage: { totalTokens: 123 },
  action: { command: 'npm test' }, rationale: 'Needs approval', toolCalls: 2, toolNames: ['list_dir', 'read_file'],
  systemPrompt: 'policy', input: 'facts', reasoning: 'analysis', rawOutput: '{}',
  unrelated: 'never stored',
}

test('Capture levels keep only the requested fields, with lightweight list entries', async t => {
  const { store } = await fixture(t)
  for (const capture of ['off', 'summary', 'full']) {
    await store.append({ ...sample, approvalId: capture }, { capture })
    const row = await store.get({ sessionId: 'root', approvalId: capture })
    assert.equal(row.capture, capture)
    assert.equal(row.summary, sample.summary)
    assert.deepEqual(row.usage, sample.usage)
    assert.equal('unrelated' in row, false)
    for (const key of ['rationale', 'action', 'toolCalls', 'toolNames']) {
      assert.deepEqual(row[key], capture === 'off' ? undefined : sample[key])
    }
    for (const key of ['input', 'reasoning', 'rawOutput', 'systemPrompt']) {
      assert.equal(row[key], capture === 'full' ? sample[key] : undefined)
    }
  }
  const { items } = await store.list({ sessionId: 'root' })
  assert.deepEqual(items.map(r => r.capture), ['full', 'summary', 'off'])
  assert.ok(items.every(r => !r.action && !r.reasoning && !r.input))
})

test('Visual records retain text at every level and keep preview references only in full details with images', async t => {
  const { store, dir } = await fixture(t)
  const attachment = { attachmentId: 'private-image', mediaType: 'image/png', width: 20, height: 15, bytes: 91 }
  const visualPreview = [{ variant: 'original', width: 20, height: 15, label: '原图', attachment }]
  const visual = { usedImages: true, anchor: '编辑器 (4, 2)', annotationSkippedReason: '未标注' }
  const meta = { imageCapturedAt: 12345, imageId: 'sha256:abc', imageSource: 'capture', snapshotId: 'tree-b', staleReason: 'tree-newer' }
  const row = {
    ...sample, category: 'visual', allowScope: 'batch', toolNames: ['visual_crop', 'visual_measure'],
    visual: { ...visual, ...meta, attachment, data: 'private-bytes' }, visualPreview,
  }
  for (const capture of ['off', 'summary', 'full']) {
    await store.append({ ...row, approvalId: capture }, { capture })
    const detail = await store.get({ sessionId: 'root', approvalId: capture })
    assert.deepEqual(detail.visual, capture === 'off' ? visual : { ...visual, ...meta })
    assert.deepEqual(detail.toolNames, capture === 'off' ? undefined : row.toolNames)
    assert.equal(detail.category, 'visual')
    assert.equal(detail.allowScope, 'batch')
    assert.deepEqual(detail.visualPreview, capture === 'full' ? visualPreview : undefined)
  }
  await store.append({ ...row, approvalId: 'ask', allowScope: 'session', visual: { usedImages: false } }, { capture: 'full' })
  const inquiry = await store.get({ sessionId: 'root', approvalId: 'ask' })
  assert.deepEqual(inquiry.visual, { usedImages: false })
  assert.equal(inquiry.visualPreview, undefined)
  const { items } = await store.list({ sessionId: 'root' })
  assert.ok(items.every(item => item.category === 'visual' && !item.visualPreview))
  assert.deepEqual(items.find(item => item.capture === 'summary').toolNames, row.toolNames)
  const [file] = await readdir(dir)
  const disk = await readFile(join(dir, file), 'utf8')
  assert.equal(disk.split('private-image').length - 1, 1)
  assert.doesNotMatch(disk, /private-bytes/)
  const summary = disk.split('\n').find(line => line.includes('"capture":"summary"'))
  assert.doesNotMatch(summary, /attachmentId|visualPreview|systemPrompt|reasoning|rawOutput|"input"/)
})

test('Credentials are removed before writing, including nested parameters and multiline keys', async t => {
  const { dir, store } = await fixture(t)
  const secret = 'sensitiveFixtureValue'
  const key = 'A' + 'KIA' + 'B'.repeat(16)
  const record = {
    ...sample, summary: 'Bearer ' + secret, rationale: 'sk-' + secret,
    action: { command: 'export APP_API_KEY="' + secret + ' with spaces"', params: { password: secret } },
    input: '-----BEGIN RSA PRIVATE KEY-----\n' + secret + '\n-----END RSA PRIVATE KEY-----',
    systemPrompt: 'ghp_' + secret + ' ' + key + ' eyJabc.' + secret + '.abc',
    reasoning: '安全'.repeat(15_000),
    rawOutput: JSON.stringify({ apiKey: secret, url: '?token=' + secret, args: JSON.stringify({ token: secret }) }),
  }
  await store.append(record, { capture: 'full' })
  const [file] = await readdir(dir)
  const disk = await readFile(join(dir, file), 'utf8')
  assert.ok(!disk.includes(secret) && !disk.includes(key))
  const row = JSON.parse(disk)
  assert.equal(JSON.parse(row.rawOutput).apiKey, '[redacted]')
  assert.ok(Buffer.byteLength(row.reasoning) <= 65536)
  assert.match(row.reasoning, /\[truncated\]$/)
  assert.ok(!row.reasoning.includes('\uFFFD'))
  assert.equal(record.action.params.password, secret)
})

test('fault summaries drop echoed payloads, service URLs and authentication headers', async t => {
  const { store } = await fixture(t)
  const tails = [
    'Authorization: Basic fixtureSecret', 'Cookie: id=fixtureSecret', 'https://example.invalid/?key=fixtureSecret',
    '"prompt": "fixtureSecret"', 'system_prompt=fixtureSecret', 'request body: fixtureSecret', '{"messages":["fixtureSecret"]}',
    'Invalid API key: fixtureSecret', 'Incorrect API key provided: fixtureSecret', 'Request body was "fixtureSecret"',
    'POST /v1?key=fixtureSecret failed', 'Basic fixtureSecret',
    'requestBody: fixtureSecret', 'request_body=fixtureSecret', 'Invalid x-api-key header: fixtureSecret',
    'Incorrect api-key provided: fixtureSecret',
  ]
  for (const [i, tail] of tails.entries()) {
    const fault = { stage: 'prepare', code: 'HTTP', message: 'Bad request ' + tail, body: 'fixtureSecret' }
    await store.append({ ...sample, approvalId: String(i), source: 'fault', fault })
  }
  const { items } = await store.list({ sessionId: 'root' })
  assert.equal(items.length, tails.length)
  for (const { fault } of items) {
    assert.match(fault.message, /^Bad request/)
    assert.doesNotMatch(JSON.stringify(fault), /fixtureSecret/)
  }
})

test('Root sessions include child decisions, with paging, filters and source lookup', async t => {
  const { store } = await fixture(t)
  const sessionId = 'root'
  assert.deepEqual((await store.list({ sessionId })).counts, { all: 0, rejected: 0, manual: 0 })
  await Promise.all([
    store.append(sample), store.append({ ...sample, sessionId: 'child', approvalId: 'b', source: 'fault' }),
    store.append({ ...sample, approvalId: 'c', decision: 'allowed-once', source: 'manual' }),
  ])
  const first = await store.list({ sessionId, limit: 2 })
  assert.deepEqual(first.counts, { all: 3, rejected: 2, manual: 1 })
  assert.deepEqual(first.items.map(r => r.approvalId), ['c', 'b'])
  const last = await store.list({ sessionId, cursor: first.nextCursor })
  assert.deepEqual(last.counts, first.counts)
  assert.equal(last.items[0].approvalId, 'a')
  assert.equal(last.nextCursor, null)
  assert.equal((await store.list({ sessionId, filter: 'manual' })).items.length, 1)
  assert.equal((await store.list({ sessionId, filter: 'rejected' })).items.length, 2)
  assert.equal((await store.get({ sessionId, approvalId: 'b' })).sessionId, 'child')
  assert.equal((await store.sources(sessionId)).get('b'), 'fault')
  assert.equal(await store.get({ sessionId: 'another', approvalId: 'a' }), null)
  await store.append({ ...sample, approvalId: 'd', decision: 'allowed-once', source: 'manual', reviewSource: 'fault' })
  const rejected = await store.list({ sessionId, filter: 'rejected', limit: 1 })
  assert.deepEqual(rejected.counts, { all: 4, rejected: 3, manual: 2 })
  assert.deepEqual(rejected.items.map(r => r.approvalId), ['d'])
  const manual = await store.list({ sessionId, filter: 'manual' })
  assert.deepEqual(manual.counts, rejected.counts)
  assert.deepEqual(manual.items.map(r => r.approvalId), ['d', 'c'])
})

test('Retention removes the oldest ended sessions and leaves active sessions intact', async t => {
  const { store, dir } = await fixture(t, id => id === 'active')
  for (const id of ['active', '../older']) {
    await store.append({ ...sample, sessionId: id, rootSessionId: id })
  }
  const past = new Date(1000)
  for (const file of await readdir(dir)) await utimes(join(dir, file), past, past)
  await store.append(sample, { keepSessions: 1 })
  assert.deepEqual((await store.list({ sessionId: '../older' })).items, [])
  assert.equal((await store.list({ sessionId: 'active' })).items.length, 1)
  assert.equal((await store.list({ sessionId: 'root' })).items.length, 1)
})
