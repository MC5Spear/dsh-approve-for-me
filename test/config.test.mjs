import assert from 'node:assert/strict'
import test from 'node:test'
import Schema from '@deepseek-ai/schemastery'
import { createConfigSchema, normalizeConfig, resolveModel } from '../src/config.js'

const Config = createConfigSchema(Schema)

test('all settings have the documented defaults and update through live references', () => {
  const defaults = {
    enabled: true, fallback: 'reject', allowEscalationTo: 'danger-full-access', notify: 'all',
    manual: { timeoutSec: 300, extendSec: 180 },
    reviewer: { model: '', effort: '', timeoutSec: 180, allowShareReads: false, modelRules: [] },
    visual: { mode: 'session', modelPolicy: 'follow', model: '', effort: 'auto', borrowVisualWeave: false },
    trigger: { subagents: true }, ui: { language: 'auto', cardStyle: 'compact' },
    concurrency: { max: 4, allowParallelTask: false, perTaskMax: 2, models: [] },
    records: { capture: 'summary', keepSessions: null },
  }
  const raw = Config({})
  assert.deepEqual(normalizeConfig(raw), defaults)
  assert.deepEqual(normalizeConfig(), defaults)
  for (const key of Object.keys(defaults)) assert.equal(typeof raw[key].get, 'function', key)
  let current = { max: null, models: [{ model: 'service/a', max: 1 }] }
  const live = { ...raw, concurrency: { get: () => current } }
  assert.equal(normalizeConfig(live).concurrency.max, null)
  current = { max: 7 }
  assert.equal(normalizeConfig(live).concurrency.max, 7)
  assert.equal(normalizeConfig(Config({ concurrency: { max: null } })).concurrency.max, null)
})

test('visual settings accept partial legacy configs and update together through a live reference', () => {
  const visual = { mode: 'batch', modelPolicy: 'prefer', model: 'p/team/vision', effort: 'high', borrowVisualWeave: true }
  assert.deepEqual(normalizeConfig(Config({ visual })).visual, visual)
  const live = { visual: { get: () => visual } }
  assert.deepEqual(normalizeConfig(live).visual, visual)
  Object.assign(visual, { mode: 'per-action', modelPolicy: 'fallback', effort: '' })
  assert.deepEqual(normalizeConfig(live).visual, { ...visual, effort: 'auto' })
  assert.deepEqual(normalizeConfig({ reviewer: { model: 'p/text' } }).visual, normalizeConfig().visual)
})

test('manual limits keep explicit null, saved increments and live changes independently of fallback', () => {
  const manual = { timeoutSec: null, extendSec: 90 }
  const parsed = Config({ manual })
  assert.deepEqual(normalizeConfig(parsed).manual, manual)
  assert.deepEqual(normalizeConfig(Config({ manual: { timeoutSec: null } })).manual,
    { timeoutSec: null, extendSec: 180 })
  let current = { extendSec: 30 }
  const live = { manual: { get: () => current }, fallback: 'ask' }
  assert.deepEqual(normalizeConfig(live).manual, { timeoutSec: 300, extendSec: 30 })
  current = { timeoutSec: 10, extendSec: 15 }
  assert.deepEqual(normalizeConfig(live).manual, current)
})

test('invalid settings reach application validation without disabling the host', () => {
  for (const input of [
    { enabled: 'yes' }, { fallback: 'allow' }, { notify: 'none' }, { reviewer: { model: 'incomplete' } },
    { reviewer: { timeoutSec: 0 } }, { concurrency: { perTaskMax: 1 } }, { concurrency: { max: 0 } },
    { manual: null }, { manual: { timeoutSec: 0 } }, { manual: { timeoutSec: '10' } },
    { manual: { timeoutSec: 0.5 } }, { manual: { extendSec: null } }, { manual: { extendSec: -1 } },
    { manual: { timeoutSec: null, extendSec: 1.5 } },
    { concurrency: { models: [{ model: 'a/b', max: 1.5 }] } }, { records: { keepSessions: -1 } },
    { reviewer: { modelRules: [{ model: 'a/b' }] } }, { ui: { language: 'xx' } },
    { visual: { mode: 'always' } }, { visual: { modelPolicy: 'first' } }, { visual: { model: 'invalid' } },
    { visual: { effort: 1 } }, { visual: { borrowVisualWeave: 'yes' } },
  ]) {
    const parsed = Config(input)
    assert.throws(() => normalizeConfig(parsed), TypeError)
    assert.throws(() => normalizeConfig(input), TypeError)
  }
})

test('session, execution-model rule, global setting and current model have distinct priorities', () => {
  const config = normalizeConfig({
    reviewer: {
      model: 'p/global', effort: 'high',
      modelRules: [{ parent: 'p/main', model: 'q/team/model', effort: 'low' }],
    },
  })
  assert.deepEqual(resolveModel(config, 'p/main', { model: 'p/override' }),
    { model: 'p/override', effort: '', source: 'session' })
  assert.deepEqual(resolveModel(config, 'p/main'), { model: 'q/team/model', effort: 'low', source: 'rule' })
  assert.deepEqual(resolveModel(config, 'p/other'), { model: 'p/global', effort: 'high', source: 'global' })
  assert.deepEqual(resolveModel(normalizeConfig(), 'p/main'), { model: 'p/main', effort: '', source: 'execution' })
})
