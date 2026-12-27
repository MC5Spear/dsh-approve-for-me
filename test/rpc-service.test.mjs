import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../src/config.js'
import { createRecords } from '../src/core/records.js'
import { createRuntime } from '../src/core/runtime.js'
import { bindApproval } from '../src/host/approval-hook.js'
import { registerRpc, sessionModels } from '../src/host/rpc-service.js'
import { readSession } from '../src/host/session-reader.js'
import { schemas } from '../typert.host.js'

test('one approval travels from the DSH event pair through review, manual decision and record RPCs', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.rpc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const args = { command: 'cat report', sandbox_permissions: 'danger-full-access', justification: '核对报告' }
  const events = [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '只读核对' }] } },
    { seq: 1, type: 'tool/call', data: { name: 'bash', callId: 'c', arguments: JSON.stringify(args) } },
    { seq: 2, type: 'approval/asked', data: { id: 'a', callId: 'c', toolName: 'bash' } },
  ]
  const session = {
    id: 'root', header: { cwd: dir }, surface: { nodes: [0] }, snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'local', model: 'main' } }),
  }
  const hooks = {}, notices = []
  const host = {
    clientLanguages: new WeakMap(),
    guardNotices: new WeakMap(),
    on: (event, fn) => { hooks[event] = fn }, sessions: new Map([[session.id, session]]),
    permissionPresets: { current: () => 'auto-approve', names: ['auto-approve'] },
  }
  const models = await sessionModels(dir)
  const config = normalizeConfig({ fallback: 'ask', records: { capture: 'full' } })
  const getConfig = () => config
  const called = Promise.withResolvers()
  const llm = {
    catalog: async () => [],
    async prepare({ model }) {
      return {
        modelName: 'Flash', providerName: 'Cloud',
        call({ messages, system }) { called.resolve({ model, messages, system }); return new Promise(() => {}) },
      }
    },
  }
  const records = createRecords(join(dir, 'records'))
  const runtime = createRuntime({ llm, getConfig, getOverride: models.get, records,
    readSession: (session, signal) => readSession(host, session, signal) })
  t.after(() => runtime.stop())
  bindApproval(host, { runtime, getConfig, createUserMessage: value => value })
  const rpc = registerRpc({}, class {}, { host, getConfig, runtime, llm, records, models })
  async function invoke(key, args) {
    const { input, output } = schemas[key]
    return output.parse(await rpc[key](input.parse(args)))
  }
  const root = { sessionId: session.id }
  assert.equal((await invoke('getState', { ...root, clientLanguage: 'en' })).active, true)
  assert.equal((await invoke('repairAccessMode', {})).ok, true)
  assert.equal((await invoke('setSessionModel', { ...root, model: 'cloud/r', effort: 'low' })).ok, true)
  assert.deepEqual((await sessionModels(dir)).get(session.id), { model: 'cloud/r', effort: 'low' })
  assert.equal((await invoke('getState', root)).selection.source, 'session')
  const request = {
    agent: { session, inject: msg => notices.push(msg) }, callId: 'c', toolName: 'bash',
    reason: 'escalate sandbox to danger-full-access: inspect',
  }
  const review = hooks['approval/request'](request, assert.fail)
  const { model, messages, system } = await called.promise
  assert.match(system, /in English/)
  assert.equal(model, 'cloud/r')
  assert.match(messages[0].content, /只读核对[\s\S]*cat report/)
  assert.doesNotMatch(messages[0].content, /sandbox_permissions/)
  const { items: [pending] } = await invoke('getPending', root)
  assert.equal(pending.modelName, 'Flash')
  const approval = { ...root, approvalId: pending.approvalId }
  assert.equal((await invoke('answerPending', { ...approval, decision: 'allowed-once' })).ok, true)
  assert.equal(await review, 'allowed-once')
  assert.equal(notices.length, 1)
  const page = await invoke('listRecords', { ...root, filter: 'manual' })
  assert.deepEqual(page.counts, { all: 1, rejected: 0, manual: 1 })
  assert.equal(page.items[0].source, 'manual')
  assert.equal(page.items[0].input, undefined)
  assert.equal((await invoke('getRecord', approval)).input, messages[0].content)
  await invoke('setSessionModel', { ...root, model: '' })
  assert.equal((await sessionModels(dir)).get(session.id), undefined)
  events[2].data.id = 'switch'
  const switching = hooks['approval/request'](request, () => 'native')
  host.permissionPresets.current = () => 'workspace-write'
  hooks['session/event'](session, { type: 'permission/preset' })
  assert.equal(await switching, 'native')
  assert.equal(runtime.stats().running, 0)
  assert.equal((await invoke('getRecord', { ...root, approvalId: 'switch' })).source, 'cancelled')
})
