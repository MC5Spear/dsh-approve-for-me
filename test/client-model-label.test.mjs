import assert from 'node:assert/strict'
import test from 'node:test'
import { models } from '../src/client/components.js'

test('model labels preserve the catalog spelling without repeating a provider suffix', () => {
  const list = models([
    { id: 'commandcode', name: 'commandcode', models: [
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (CommandCode)', supportsImage: true },
    ] },
    { id: 'opencode-go', name: 'opencode-go', models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (OpenCode Go)' },
    ] },
  ])
  assert.deepEqual(list.map(item => item.label), [
    'DeepSeek V4.1 Flash (CommandCode)', 'DeepSeek V4.1 Flash (OpenCode Go)',
  ])
  assert.equal(list[0].id, 'commandcode/deepseek/deepseek-v4.1-flash')
  assert.equal(list[0].providerName, 'commandcode')
  assert.equal(list[0].supportsImage, true)
})

test('model labels still distinguish providers and keep unrelated qualifiers', () => {
  const list = models([
    { id: 'one', name: 'North', models: [
      { id: 'flash', name: 'Flash' }, { id: 'test', name: 'Flash (Preview)' },
    ] },
    { id: 'two', name: 'South', models: [{ id: 'flash', name: 'Flash' }] },
    { id: 'three', models: [{ id: 'flash', name: 'Flash' }] },
  ])
  assert.deepEqual(list.map(item => item.label), ['Flash (North)', 'Flash (Preview) (North)', 'Flash (South)', 'Flash'])
})
