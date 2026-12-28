import test from 'node:test'
import assert from 'node:assert/strict'
import { bindPrompt } from '../src/host/prompt-hook.js'

const denial = 'operations that require approval are rejected automatically.'
const collaboration = 'Messages from other agents begin with [agent].\nKeep the sender and task in your reply.'
const delegation = { name: 'subagent:delegation', text: `You are a delegated subagent. By default, ${denial} ${collaboration}` }
const policy = { name: 'approval:policy', text: 'Approval is enabled.' }
const main = { sections: ['system'], variables: { key: 'value' }, tools: ['shell'], contexts: [policy] }
const childPrompt = { ...main, contexts: [policy, delegation, { name: 'extra', text: 'Keep this.' }] }

function fixture() {
  const root = { id: 'root', header: {}, mode: 'auto-approve' }
  const child = { id: 'child', header: { origin: 'subagent', parentSession: root.id }, mode: 'workspace-write', policy: 'ask' }
  const sessions = new Map([[root.id, root], [child.id, child]])
  const config = { enabled: true, trigger: { subagents: true } }
  let listener
  bindPrompt({
    sessions,
    permissionPresets: { current: session => session.mode },
    approval: { overrideOf: session => session.policy },
    on(name, fn, options) {
      assert.equal(name, 'system-prompt/assemble')
      assert.deepEqual(options, { prepend: true })
      listener = fn
    },
  }, () => config)
  async function assemble(session, presentation, overrides, duringAssembly) {
    const context = { session, agent: { session }, ...overrides }
    let calls = 0
    const result = await listener({ contexts: [] }, context, async () => {
      calls++
      await duringAssembly?.()
      return presentation
    })
    assert.equal(calls, 1)
    return result
  }
  return { root, child, sessions, config, assemble }
}

test('a managed session adds one review context and keeps the system prefix and tools intact', async () => {
  const { root, assemble } = fixture()
  const result = await assemble(root, main)
  for (const key of ['sections', 'variables', 'tools']) assert.equal(result[key], main[key])
  assert.deepEqual(main.contexts, [policy])
  assert.equal(result.contexts.length, 2)
  assert.equal(result.contexts[0], policy)
  const review = result.contexts[1]
  assert.equal(review.name, 'approve-for-me:review')
  assert.equal(review.interpolate, false)
  assert.match(review.text, /independent automatic review.*sandbox_permissions.*justification/)
  assert.match(review.text, /startup or preparation errors.*approval denials/)
  assert.match(review.text, /separately from persistent system or ACL changes.*other necessary commands.*never retry or work around/)
  assert.equal(await assemble(root, result), result)
})

test('delegation advice survives provider refresh in place, including the original collaboration instructions', async () => {
  const { child, assemble } = fixture()
  const result = await assemble(child, childPrompt)
  const providers = new Map([[delegation.name, () => delegation], [policy.name, () => ({ ...policy, text: 'Refreshed.' })]])
  const refreshContext = contexts => contexts.map(item => providers.get(item.name)?.() ?? item)
  assert.equal(refreshContext([{ ...delegation, text: 'Rewritten.' }])[0], delegation)
  const refreshed = refreshContext(result.contexts)
  assert.equal(refreshed[0].text, 'Refreshed.')
  assert.equal(refreshed[2], childPrompt.contexts[2])
  assert.equal(refreshed.length, 3)
  const updated = refreshed[1]
  assert.equal(updated.name, 'approve-for-me:delegation')
  assert.equal(updated.interpolate, false)
  assert.match(updated.text, /sandbox_permissions.*justification.*independent review/)
  assert.match(updated.text, /startup\/preparation errors.*do not retry or work around it.*delegating agent/)
  assert.ok(updated.text.endsWith(collaboration))
  assert.ok(!updated.text.includes(denial))
  assert.equal(childPrompt.contexts[1], delegation)
  assert.equal(await assemble(child, result), result)
})

test('nested delegates follow the live root and stop receiving advice when it leaves automatic review', async () => {
  const { root, child, sessions, assemble } = fixture()
  const nested = { ...child, id: 'nested', header: { ...child.header, parentSession: child.id } }
  sessions.set(nested.id, nested)
  assert.equal((await assemble(nested, childPrompt)).contexts[1].name, 'approve-for-me:delegation')
  root.mode = 'workspace-write'
  assert.equal(await assemble(nested, childPrompt), childPrompt)
  assert.equal(await assemble(root, main), main)
  sessions.delete(root.id)
  assert.equal(await assemble(nested, childPrompt), childPrompt)
})

test('official auto, disabled review and delegates without an active ask policy stay unchanged', async () => {
  const { root, child, config, assemble } = fixture()
  config.visual = { mode: 'batch' }
  root.mode = 'auto'
  assert.equal(await assemble(root, main), main)
  assert.equal(await assemble(child, childPrompt), childPrompt)
  root.mode = 'auto-approve'
  child.mode = 'auto'
  assert.equal(await assemble(child, childPrompt), childPrompt)
  child.mode = 'workspace-write'
  config.trigger.subagents = false
  assert.equal(await assemble(child, childPrompt), childPrompt)
  config.trigger.subagents = true
  for (child.policy of ['never', undefined]) assert.equal(await assemble(child, childPrompt), childPrompt)
  config.enabled = false
  assert.equal(await assemble(root, main), main)
})

test('only batch mode hints at combining related same-window actions, including for managed delegates', async () => {
  const { root, child, config, assemble } = fixture()
  const hints = prompt => prompt.contexts.filter(item => item.name === 'approve-for-me:cua-batch')
  for (const [session, prompt] of [[root, main], [child, childPrompt]]) {
    config.visual = { mode: 'session' }
    const initial = await assemble(session, prompt)
    assert.deepEqual(hints(initial), [])
    const batched = await assemble(session, initial, {}, () => { config.visual.mode = 'batch' })
    assert.equal(batched.sections, prompt.sections)
    assert.equal(batched.tools, prompt.tools)
    assert.equal(hints(batched).length, 1)
    assert.match(hints(batched)[0].text, /reduce approval requests.*consecutive related desktop actions.*same window.*single program/)
    assert.match(hints(batched)[0].text, /first action in each new window.*visual review.*timeoutMs.*early cancellation/)
    assert.equal(hints(batched)[0].interpolate, false)
    assert.equal(await assemble(session, batched), batched)
    root.mode = 'auto'
    assert.deepEqual(hints(await assemble(session, batched)), [])
    root.mode = 'auto-approve'
    config.visual.mode = 'per-action'
    assert.deepEqual(await assemble(session, batched), initial)
    assert.deepEqual(hints(await assemble(session, prompt)), [])
  }
})

test('batch advice works before standard and PTC presets expose their different program tools', async () => {
  const { root, config, assemble } = fixture()
  config.visual = { mode: 'batch' }
  for (const [agentPreset, available] of [['standard', 'cua_run_code'], ['ptc', 'run_code']]) {
    root.header.agentPreset = agentPreset
    const result = await assemble(root, { contexts: [], sections: [], variables: {} })
    const hint = result.contexts.find(item => item.name === 'approve-for-me:cua-batch')
    assert.match(hint.text, /same window.*single program/)
    const tools = hint.text.match(/\b(?:cua_)?run_code\b/g) ?? []
    assert.ok(tools.every(tool => tool === available))
  }
})

test('the hook checks identity, cancellation and current settings after downstream assembly', async () => {
  const { root, child, config, sessions, assemble } = fixture()
  assert.equal(await assemble(undefined, main), main)
  assert.equal(await assemble(root, main, { agent: { session: child } }), main)
  const controller = new AbortController()
  assert.equal(await assemble(root, main, { signal: controller.signal }, () => controller.abort()), main)
  assert.equal(await assemble(root, main, {}, () => { config.enabled = false }), main)
  config.enabled = true
  assert.equal(await assemble(root, main, {}, () => sessions.set(root.id, { ...root })), main)
})

test('unknown delegation wording or a missing provider leaves the presentation untouched', async () => {
  const { child, assemble } = fixture()
  for (const text of [undefined, denial, collaboration, 'New instructions.', collaboration + denial]) {
    const prompt = { ...main, contexts: [{ ...delegation, text }] }
    assert.equal(await assemble(child, prompt), prompt)
  }
  assert.equal(await assemble(child, main), main)
})
