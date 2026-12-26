import test from 'node:test'
import assert from 'node:assert/strict'
import { checkAutoApproveMode, repairAutoApproveMode } from '../src/host/mode-repair.js'

const entry = { options: { id: 'permission', name: '@deepseek-ai/dsh-permission-presets' } }
const workspace = { sandbox: 'workspace-write', approval: 'ask' }

test('repair inserts once after workspace-write and keeps custom modes and defaults', async () => {
  const custom = { sandbox: 'read-only', approval: 'ask', name: 'Inspect' }
  const current = { presets: { 'workspace-write': workspace, inspect: custom }, defaultPreset: 'inspect' }
  let writes = 0
  const ctx = {
    permissionPresets: { names: ['workspace-write', 'inspect', 'auto'] },
    configEditor: {
      entries: () => [entry],
      async edit(row, change) {
        assert.equal(row, entry)
        const updated = change(current)
        assert.equal(updated.defaultPreset, 'inspect')
        assert.deepEqual(Object.keys(updated.presets), ['workspace-write', 'auto-approve', 'inspect'])
        assert.deepEqual(updated.presets.inspect, custom)
        assert.deepEqual(updated.presets['workspace-write'], workspace)
        assert.equal(updated.presets['auto-approve'].sandbox, 'workspace-write')
        assert.equal(updated.presets['auto-approve'].approval, 'ask')
        ctx.permissionPresets.names = [...Object.keys(updated.presets), 'auto']
        writes++
      },
    },
  }
  assert.equal(checkAutoApproveMode(ctx), false)
  assert.equal((await repairAutoApproveMode(ctx)).ok, true)
  assert.equal(checkAutoApproveMode(ctx), true)
  assert.equal((await repairAutoApproveMode(ctx)).ok, true)
  assert.equal(writes, 1)
})

test('schema defaults survive an absent table, live auto stays out, and unapplied edits report failure', async () => {
  let updated
  const ctx = {
    permissionPresets: { names: ['workspace-write', 'auto'], resolve: () => workspace },
    configEditor: {
      entries: () => [entry],
      async edit(_, change) { updated = change({}) },
    },
  }
  assert.equal((await repairAutoApproveMode(ctx)).ok, false)
  assert.deepEqual(Object.keys(updated.presets), ['workspace-write', 'auto-approve'])
  ctx.configEditor.edit = async () => { throw new Error('internal detail') }
  const response = await repairAutoApproveMode(ctx)
  assert.equal(response.ok, false)
  assert.doesNotMatch(response.message, /internal detail/)
})
