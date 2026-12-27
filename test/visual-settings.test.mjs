import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import React, { act } from 'react'
import { normalizeConfig } from '../src/config.js'
import { SettingsPage } from '../src/client/settings-page.js'
import { translator } from '../src/client/i18n.js'

const window = new Window({ width: 420, height: 820 })
const { document } = window
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
after(() => window.close())

const click = node => act(async () => node.click())
const select = (node, value) => act(async () => {
  node.value = value
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
})

async function settings(test, config = {}, lang = 'zh') {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  test.after(async () => {
    await act(() => root.unmount())
    container.remove()
  })
  const state = {
    config: normalizeConfig(config), executionModel: 'p/text', visualWeaveAvailable: false,
    selection: { model: 'p/text', effort: '', source: 'execution' },
    catalog: [{ id: 'p', name: 'Provider', models: [
      { id: 'text', name: 'Text', supportsImage: false, efforts: [] },
      { id: 'eye', name: 'Eye', supportsImage: true, efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    ] }],
  }
  const bridge = {
    useForm: () => ({ status: 'ready', revision: 2, writable: true }),
    save: async value => { state.config = normalizeConfig(value) },
  }
  const render = () => act(async () => root.render(React.createElement(SettingsPage, {
    bridge, state, revision: 2, t: translator(lang),
  })))
  await render()
  const groups = container.querySelectorAll('.afm-head')
  assert.equal(groups.length, 5)
  const visual = groups[2]
  assert.match(visual.textContent, /CUA/)
  assert.equal(visual.getAttribute('aria-expanded'), 'false')
  await click(visual)
  const panel = container.querySelector('.afm-vision-settings')
  const [mode, policy] = panel.querySelectorAll('[role=group]')
  return {
    state, container, panel, render,
    modes: [...mode.querySelectorAll('button')], policies: [...policy.querySelectorAll('button')],
  }
}

test('visual settings resolve draft models, retain the visual choice and save the selected scope and effort', async t => {
  const { state, container, panel, modes, policies } = await settings(t)
  const enabled = () => modes.map(button => !button.disabled)
  assert.deepEqual(enabled(), [true, false, false])
  assert.ok(policies.every(button => !button.disabled))
  assert.match(panel.textContent, /「按批」和「按次」需要模型支持图片。.*DSH 模型设置/)
  assert.match(panel.textContent, /不会给图片打码/)
  assert.equal(panel.querySelector('select'), null)
  assert.equal(panel.querySelector('[role=switch]'), null)
  const reviewer = container.querySelector('select')
  await select(reviewer, 'p/eye')
  assert.deepEqual(enabled(), [true, true, true])
  await select(reviewer, 'p/text')
  await click(policies[1])
  const [visual, effort] = panel.querySelectorAll('select')
  assert.match(visual.textContent, /支持图片 · Eye/)
  assert.match(visual.textContent, /未启用图片输入 · Text/)
  assert.ok(effort.disabled)
  await select(visual, 'p/eye')
  await select(effort, 'high')
  assert.deepEqual(enabled(), [true, true, true])
  await click(modes[1])
  await click(policies[0])
  assert.equal(panel.querySelector('select'), null)
  assert.deepEqual(enabled(), [true, false, false])
  assert.match(panel.textContent, /视觉审批会直接拒绝/)
  await click(policies[2])
  assert.equal(panel.querySelector('select').value, 'p/eye')
  await click(container.querySelector('.afm-save .afm-primary'))
  assert.deepEqual(state.config.visual, {
    mode: 'batch', modelPolicy: 'fallback', model: 'p/eye', effort: 'high', borrowVisualWeave: false,
  })
})

test('resolved ability follows session overrides and catalog changes without resetting edits or showing unavailable tools', async t => {
  const { state, panel, render, modes, policies } = await settings(t, {
    fallback: 'ask', visual: { modelPolicy: 'prefer', model: 'p/text' },
    reviewer: { modelRules: [{ parent: 'p/text', model: 'p/eye' }] },
  }, 'en')
  assert.ok(modes[2].disabled)
  await click(policies[2])
  assert.ok(!modes[2].disabled)
  await click(policies[1])
  state.selection = { model: 'p/eye', effort: 'high', source: 'session' }
  state.visualWeaveAvailable = true
  await render()
  assert.ok(!modes[2].disabled)
  await click(modes[2])
  const toggle = panel.querySelector('[role=switch]')
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  await click(toggle)
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  state.visualWeaveAvailable = false
  state.catalog[0].models[1].supportsImage = false
  await render()
  assert.equal(panel.querySelector('[role=switch]'), null)
  assert.equal(modes[2].getAttribute('aria-pressed'), 'true')
  assert.ok(modes[2].disabled)
  assert.match(panel.textContent, /Scripts can time out/)
  assert.match(panel.textContent, /you’ll decide visual requests/)
  await click(modes[0])
  assert.equal(modes[0].getAttribute('aria-pressed'), 'true')
  assert.doesNotMatch(panel.textContent, /you’ll decide visual requests/)
})
