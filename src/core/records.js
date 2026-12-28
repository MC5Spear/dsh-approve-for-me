import { appendFile, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const basic = [
  'sessionId', 'rootSessionId', 'approvalId', 'createdAt', 'decision', 'source', 'ruleId',
  'model', 'modelName', 'providerName', 'modelSource', 'effort', 'summary', 'tool',
  'durationMs', 'queueMs', 'reviewMs', 'manualMs', 'calls', 'usage',
  'category', 'allowScope', 'visual',
]
const summary = ['risk', 'authorization', 'rationale', 'nextStep', 'toolCalls', 'toolNames', 'reviewSource']
const visualBasic = ['usedImages', 'anchor', 'annotationSkippedReason']
const visualSummary = [...visualBasic, 'imageCapturedAt', 'imageId', 'imageSource', 'snapshotId', 'staleReason']
const detail = ['systemPrompt', 'input', 'reasoning', 'rawOutput']
const mask = '[redacted]'
const secretKey = /(?:^|[_-])(?:api[_-]?key|(?:access|refresh|auth)?[_-]?token|password|passwd|secret|secret[_-]?access[_-]?key|private[_-]?key)$/i

function redact(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, mask)
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer ' + mask)
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, mask)
    .replace(/(\b(?:\w+[_-])?(?:api[_-]?key|(?:access|refresh|auth)?[_-]?token|passw(?:or)?d|secret|secret[_-]?access[_-]?key|private[_-]?key)\\*["']?\s*[:=]\s*)(?:(\\*["']).*?\2|[^\s&;,}"']+)/gi, '$1$2' + mask + '$2')
}

function clip(text) {
  const suffix = '… [truncated]'
  const max = 64 * 1024
  if (Buffer.byteLength(text) <= max) return text
  return Buffer.from(text).subarray(0, max - Buffer.byteLength(suffix))
    .toString('utf8').replace(/\uFFFD$/, '') + suffix
}

function pick(record, keys) {
  return Object.fromEntries(keys.filter(k => record[k] !== undefined).map(k => [k, record[k]]))
}

function encode(record, capture) {
  const row = { capture, ...pick(record, basic) }
  if (capture !== 'off') Object.assign(row, pick(record, [...summary, 'action']))
  if (row.visual) row.visual = pick(row.visual, capture === 'off' ? visualBasic : visualSummary)
  if (capture === 'full') {
    Object.assign(row, pick(record, detail))
    if (row.visual?.usedImages && record.visualPreview?.length) row.visualPreview = record.visualPreview
  }
  return JSON.stringify(row, function (key, value) {
    if (secretKey.test(key)) return mask
    if (typeof value !== 'string') return value
    const clean = redact(value)
    return this === row && detail.includes(key) ? clip(clean) : clean
  }) + '\n'
}

export function createRecords(dir, isActive = () => false) {
  // 用十六进制编码会话 ID，避免路径分隔符和大小写碰撞。
  const filename = id => join(dir, Buffer.from(id).toString('hex') + '.jsonl')
  let writing = Promise.resolve()

  async function prune(keep, current) {
    const ended = []
    for (const name of await readdir(dir)) {
      if (!/^(?:[a-f0-9]{2})+\.jsonl$/.test(name)) continue
      const id = Buffer.from(name.slice(0, -6), 'hex').toString()
      if (isActive(id)) continue
      const path = join(dir, name)
      ended.push({ path, time: (await stat(path)).mtimeMs })
    }
    ended.sort((a, b) => b.time - a.time || Number(b.path === current) - Number(a.path === current))
    for (const file of ended.slice(keep)) await unlink(file.path)
  }

  async function* rows(sessionId) {
    await writing
    const file = await open(filename(sessionId)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!file) return
    try {
      for await (const line of file.readLines()) {
        try { yield JSON.parse(line); }
        catch { /* 跳过未写完的行，保留其余记录。 */ }
      }
    } finally {
      await file.close()
    }
  }

  return {
    append(record, { capture = 'summary', keepSessions } = {}) {
      const path = filename(record.rootSessionId || record.sessionId)
      const line = encode(record, capture)
      const done = writing.then(async () => {
        await mkdir(dir, { recursive: true })
        await appendFile(path, line, { mode: 0o600 })
        if (keepSessions > 0) await prune(keepSessions, path)
      })
      writing = done.catch(() => {})
      return done
    },
    async list({ sessionId, filter = 'all', cursor = 0, limit = 30 }) {
      const entries = []
      const counts = { all: 0, rejected: 0, manual: 0 }
      for await (const row of rows(sessionId)) {
        const manual = row.source === 'manual'
        const rejected = row.decision === 'rejected' || ['fault', 'timeout'].includes(row.reviewSource)
        counts.all++
        if (manual) counts.manual++
        if (rejected) counts.rejected++
        if (filter === 'manual' && !manual) continue
        if (filter === 'rejected' && !rejected) continue
        entries.push(pick(row, ['capture', ...basic, ...summary]))
      }
      const end = cursor + limit
      return {
        items: entries.reverse().slice(cursor, end),
        nextCursor: end < entries.length ? end : null,
        counts,
      }
    },
    async get({ sessionId, approvalId }) {
      for await (const row of rows(sessionId)) if (row.approvalId === approvalId) return row
      return null
    },
    async sources(sessionId, signal) {
      const sources = new Map()
      for await (const row of rows(sessionId)) {
        signal?.throwIfAborted()
        sources.set(row.approvalId, row.source)
      }
      return sources
    },
  }
}
