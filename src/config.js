const choices = {
  fallback: ['reject', 'ask'],
  allowEscalationTo: ['danger-full-access', 'workspace-write'],
  notify: ['all', 'reject', 'off'],
  language: ['auto', 'zh', 'en'],
  cardStyle: ['compact', 'expanded'],
  capture: ['summary', 'off', 'full'],
  mode: ['session', 'batch', 'per-action'],
  modelPolicy: ['follow', 'prefer', 'fallback'],
}

export function createConfigSchema(Schema) {
  const option = key => Schema.union(choices[key]).default(choices[key][0])
  const integer = (min = 1) => Schema.number().step(1).min(min)
  const model = Schema.string().required()
  const fields = {
    enabled: Schema.boolean().default(true),
    fallback: option('fallback'),
    // Schemastery 会用默认值替换 null。由 normalizeConfig 区分不限时和无效的加时值。
    manual: Schema.object({ timeoutSec: integer(), extendSec: integer() }).default({}),
    allowEscalationTo: option('allowEscalationTo'),
    notify: option('notify'),
    reviewer: Schema.object({
      model: Schema.string().default(''),
      effort: Schema.string().default(''),
      timeoutSec: integer().default(180),
      allowShareReads: Schema.boolean().default(false),
      modelRules: Schema.array(Schema.object({ parent: model, model, effort: Schema.string() })).default([]),
    }).default({}),
    visual: Schema.object({
      mode: option('mode'), modelPolicy: option('modelPolicy'),
      model: Schema.string().default(''), effort: Schema.string().default('auto'),
      borrowVisualWeave: Schema.boolean().default(false),
    }).default({}),
    trigger: Schema.object({ subagents: Schema.boolean().default(true) }).default({}),
    ui: Schema.object({ cardStyle: option('cardStyle'), language: option('language') }).default({}),
    concurrency: Schema.object({
      // Schemastery 会用默认值替换 null。这里保留 null，表示不限并发数。
      max: integer(),
      allowParallelTask: Schema.boolean().default(false),
      perTaskMax: integer(2).default(2),
      models: Schema.array(Schema.object({ model, max: integer().required() })).default([]),
    }).default({}),
    records: Schema.object({ capture: option('capture'), keepSessions: integer() }).default({}),
  }
  // 保留无效输入，交由插件暂停接管。每个分组都可独立热更新。
  return Schema.object(Object.fromEntries(Object.entries(fields).map(([key, field]) =>
    [key, Schema.union([field, Schema.any()]).volatile()])))
}

function invalid(key) {
  throw new TypeError(`请检查自动审批设置中的 ${key}。`)
}

function group(value = {}, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(key)
  return value
}

function option(key, value = choices[key][0]) {
  return choices[key].includes(value) ? value : invalid(key)
}

function flag(key, value, fallback) {
  if (value === undefined) return fallback
  return typeof value === 'boolean' ? value : invalid(key)
}

function integer(key, value, min = 1) {
  return Number.isSafeInteger(value) && value >= min ? value : invalid(key)
}

function text(key, value = '') {
  return typeof value === 'string' ? value.trim() : invalid(key)
}

function modelId(value) {
  const id = text('model', value)
  return /^[^/\s]+\/\S+$/.test(id) ? id : invalid('model')
}

function rules(key, values = []) {
  if (!Array.isArray(values)) invalid(key)
  return values.map(value => {
    const { model, parent, max, effort } = group(value, key)
    if (key === 'models') return { model: modelId(model), max: integer(key, max) }
    return { parent: modelId(parent), model: modelId(model), effort: text('effort', effort) }
  })
}

export function normalizeConfig(raw = {}) {
  const read = key => typeof raw[key]?.get === 'function' ? raw[key].get() : raw[key]
  group(raw, 'config')
  const { timeoutSec: manualTimeout = 300, extendSec = 180 } = group(read('manual'), 'manual')
  const reviewer = group(read('reviewer'), 'reviewer')
  const visual = group(read('visual'), 'visual')
  const trigger = group(read('trigger'), 'trigger')
  const ui = group(read('ui'), 'ui')
  const concurrency = group(read('concurrency'), 'concurrency')
  const records = group(read('records'), 'records')
  const { max = 4, perTaskMax = 2 } = concurrency
  const { keepSessions = null } = records
  const { timeoutSec = 180 } = reviewer
  const model = text('model', reviewer.model)
  const visualModel = text('visual.model', visual.model)
  return {
    enabled: flag('enabled', read('enabled'), true),
    fallback: option('fallback', read('fallback')),
    manual: {
      timeoutSec: manualTimeout === null ? null : integer('manual.timeoutSec', manualTimeout),
      extendSec: integer('manual.extendSec', extendSec),
    },
    allowEscalationTo: option('allowEscalationTo', read('allowEscalationTo')),
    notify: option('notify', read('notify')),
    reviewer: {
      model: model && modelId(model),
      effort: text('effort', reviewer.effort),
      timeoutSec: integer('timeoutSec', timeoutSec),
      allowShareReads: flag('allowShareReads', reviewer.allowShareReads, false),
      modelRules: rules('modelRules', reviewer.modelRules),
    },
    visual: {
      mode: option('mode', visual.mode),
      modelPolicy: option('modelPolicy', visual.modelPolicy),
      model: visualModel && modelId(visualModel),
      effort: text('visual.effort', visual.effort) || 'auto',
      borrowVisualWeave: flag('visual.borrowVisualWeave', visual.borrowVisualWeave, false),
    },
    trigger: { subagents: flag('subagents', trigger.subagents, true) },
    ui: { cardStyle: option('cardStyle', ui.cardStyle), language: option('language', ui.language) },
    concurrency: {
      max: max === null ? null : integer('max', max),
      allowParallelTask: flag('allowParallelTask', concurrency.allowParallelTask, false),
      perTaskMax: integer('perTaskMax', perTaskMax, 2),
      models: rules('models', concurrency.models),
    },
    records: {
      capture: option('capture', records.capture),
      keepSessions: keepSessions === null ? null : integer('keepSessions', keepSessions),
    },
  }
}

export function resolveModel({ reviewer }, executionModel, override) {
  if (override?.model) return { model: override.model, effort: override.effort ?? '', source: 'session' }
  const rule = reviewer.modelRules.find(item => item.parent === executionModel)
  if (rule) return { model: rule.model, effort: rule.effort ?? '', source: 'rule' }
  return {
    model: reviewer.model || executionModel,
    effort: reviewer.effort,
    source: reviewer.model ? 'global' : 'execution',
  }
}
