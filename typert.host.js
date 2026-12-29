import { z } from 'zod/v4'

const object = z.strictObject
const text = z.string()
const id = text.min(1)
const count = z.int().nonnegative()
const positive = z.int().positive()
const flag = z.boolean()
const route = text.regex(/^[^/\s]+\/\S+$/)
const modelChoice = z.union([z.literal(''), route])
const access = z.enum(['workspace-write', 'danger-full-access'])
const capture = z.enum(['off', 'summary', 'full'])
const source = z.enum(['session', 'rule', 'global', 'execution'])
const config = object({
  enabled: flag, fallback: z.enum(['reject', 'ask']), notify: z.enum(['all', 'reject', 'off']),
  manual: object({ timeoutSec: positive.nullable(), extendSec: positive }),
  allowEscalationTo: access,
  reviewer: object({
    model: modelChoice, effort: text, timeoutSec: positive, allowShareReads: flag,
    modelRules: z.array(object({ parent: route, model: route, effort: text.optional() })),
  }),
  visual: object({
    mode: z.enum(['session', 'batch', 'per-action']), modelPolicy: z.enum(['follow', 'prefer', 'fallback']),
    model: modelChoice, effort: text, borrowVisualWeave: flag,
  }),
  concurrency: object({
    max: positive.nullable(), allowParallelTask: flag, perTaskMax: z.int().min(2),
    models: z.array(object({ model: route, max: positive })),
  }),
  trigger: object({ subagents: flag }),
  ui: object({ cardStyle: z.enum(['compact', 'expanded']), language: z.enum(['auto', 'zh', 'en']) }),
  records: object({ capture, keepSessions: positive.nullable() }),
})

const named = { id, name: text }
const catalog = z.array(object({
  ...named,
  models: z.array(object({ ...named, supportsImage: flag, efforts: z.array(object(named)), defaultEffort: text.optional() })),
}))
const action = object({
  tool: text, summary: text, cwd: text, command: text.optional(), params: text.optional(),
  targetPaths: z.array(text).optional(),
  workdir: text.optional(), justification: text.optional(), requestedMode: access.optional(),
})
const approval = { sessionId: id, approvalId: id }
const variant = z.enum(['original', 'annotated', 'crop'])
const image = { width: positive, height: positive, label: text }
const visualPreview = z.array(object({ variant, ...image })).optional()
const common = {
  ...approval, rootSessionId: id, model: text, effort: text, modelName: text, providerName: text,
  rationale: text.optional(), nextStep: text.optional(),
  category: z.enum(['sandbox', 'visual']).optional(), allowScope: z.enum(['once', 'batch', 'session']).optional(),
  visual: object({
    usedImages: flag, anchor: text.optional(), annotationSkippedReason: text.optional(),
    weaveToolsOffered: flag.optional(),
    imageCapturedAt: count.nullish(), imageId: id.nullish(), imageSource: z.enum(['cache', 'capture', 'none']).optional(),
    snapshotId: id.nullish(), staleReason: z.enum(['tree-newer', 'mutated', 'expired']).optional(),
  }).optional(),
}
const pending = object({
  ...common, action, visualPreview, stage: z.enum(['queued', 'reviewing', 'manual']),
  remainingSec: count.nullable(), paused: flag, unlimited: flag, extendSec: positive,
  queueAhead: count, answerable: flag,
})
const ruleId = z.enum(['H1', 'H2', 'H3'])
const guardNotice = object({ approvalId: id, ruleId, rationale: text, nextStep: text, notified: flag })
const usage = object({
  inputTokens: count, uncachedInputTokens: count, cacheReadTokens: count,
  cacheWriteTokens: count, outputTokens: count, totalTokens: count,
}).partial()
const row = object({
  ...common, capture, createdAt: count, summary: text, tool: text, modelSource: source.or(z.literal('visual')),
  decision: z.enum(['allowed-once', 'rejected']),
  source: z.enum(['model', 'manual', 'fault', 'guard', 'limit', 'timeout', 'cancelled', 'expired']),
  reviewSource: z.enum(['model', 'fault', 'timeout']).optional(),
  fault: object({
    stage: z.enum(['select-model', 'evidence', 'prepare', 'context', 'review']),
    code: id, status: z.int().min(100).max(599).optional(), message: text,
  }).optional(),
  ruleId: ruleId.optional(),
  durationMs: count, queueMs: count, reviewMs: count, manualMs: count,
  calls: count, toolCalls: count.optional(), toolNames: z.array(id).optional(), usage,
  risk: z.enum(['low', 'medium', 'high']).optional(),
  authorization: z.enum(['explicit', 'implied', 'missing', 'conflicting']).optional(),
})
const detail = row.extend({
  action: action.optional(), visualPreview, systemPrompt: text.optional(), input: text.optional(),
  reasoning: text.optional(), rawOutput: text.optional(),
})

const ok = object({ ok: flag })
export const schemas = {
  getState: {
    input: object({ sessionId: id.optional(), clientLanguage: z.enum(['zh', 'en']).optional() }),
    output: object({
      config: config.nullable(), active: flag, missingMode: flag, catalog,
      executionModel: text, visualWeaveAvailable: flag,
      selection: object({ model: text, effort: text, source }),
      concurrency: object({ running: count, queued: count }),
    }),
  },
  setSessionModel: {
    input: object({ sessionId: id, model: modelChoice, effort: text.optional() }), output: ok,
  },
  repairAccessMode: { input: object({}), output: ok.extend({ message: text }) },
  getPending: {
    input: object({ sessionId: id }),
    output: object({ items: z.array(pending), notices: z.array(guardNotice).optional() }),
  },
  answerPending: {
    input: object({ ...approval, decision: z.enum(['allowed-once', 'rejected', 'pause', 'resume', 'extend']) }), output: ok,
  },
  listRecords: {
    input: object({
      sessionId: id, filter: z.enum(['all', 'rejected', 'manual']).optional(),
      cursor: count.optional(), limit: positive.optional(),
    }),
    output: object({
      items: z.array(row), nextCursor: count.nullable(),
      counts: object({ all: count, rejected: count, manual: count }),
    }),
  },
  getRecord: { input: object(approval), output: detail.nullable() },
  getVisualPreview: {
    input: object({ ...approval, variant }),
    output: object({ ...image, mediaType: id, base64: id }),
  },
}

const packageName = 'dsh-approve-for-me'
const service = 'approveForMe'
function codec(symbol, schema) {
  return { mode: 'strict', typeSymbol: `${packageName}#${symbol}`, create: () => schema }
}

// 每个方法只接收一个对象，宿主据此读取 sessionId 并检查会话访问权。
const invocations = Object.entries(schemas).map(([method, { input, output }]) => {
  const args = codec(method + 'Args', input)
  return {
    id: `${packageName}#${service}/${method}`, service, namespace: service, method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'args', wire: 'args', source: 'json', codec: args, strictCodec: args }],
    result: codec(method + 'Result', output),
  }
})

export const TYPERT = {
  package: packageName, face: 'host', schemas: [], invocations,
  model: {
    services: [{
      key: service, exportName: 'ApproveForMeService', tags: [], types: [],
      members: invocations.map(({ method: name }) => ({
        kind: 'method', name, signature: `${name}(args: object): unknown`,
      })),
    }],
    events: [], objects: [],
  },
}

export default TYPERT
