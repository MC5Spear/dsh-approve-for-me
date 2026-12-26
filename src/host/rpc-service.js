import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeConfig, resolveModel } from '../config.js'
import { checkAutoApproveMode, repairAutoApproveMode } from './mode-repair.js'
import { shouldReview } from './approval-hook.js'
import { sessionInfo } from './session-reader.js'

export async function sessionModels(dir) {
  const file = join(dir, 'session-models.json')
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return '{}'
  })
  let models = new Map(Object.entries(JSON.parse(raw)))
  let writing = Promise.resolve()
  return {
    get: id => models.get(id),
    set({ sessionId, model, effort = '' }) {
      const done = writing.then(async () => {
        const next = new Map(models)
        if (model) next.set(sessionId, { model, effort })
        else next.delete(sessionId)
        await mkdir(dir, { recursive: true })
        await writeFile(file + '.tmp', JSON.stringify(Object.fromEntries(next)), 'utf8')
        await rename(file + '.tmp', file)
        models = next
      })
      writing = done.catch(() => {})
      return done
    },
  }
}

export function registerRpc(ctx, Base, { host, getConfig, runtime, llm, records, models }) {
  class ApproveForMeService extends Base {
    constructor() { super(ctx, 'approveForMe') }

    async getState({ sessionId, clientLanguage } = {}) {
      const config = getConfig()
      const session = sessionId && host.sessions.get(sessionId)
      if (session && clientLanguage) host.clientLanguages.set(session, clientLanguage)
      const info = session ? sessionInfo(host, session) : null
      const choice = models.get(info?.rootSessionId ?? sessionId)
      return {
        config, active: shouldReview(host, session, config),
        missingMode: !checkAutoApproveMode(host),
        selection: resolveModel(config ?? normalizeConfig(), info?.executionModel ?? '', choice),
        concurrency: runtime.stats(), catalog: await llm.catalog(),
      }
    }

    async setSessionModel(args) {
      if (host.sessions.get(args.sessionId)?.header.origin === 'subagent') return { ok: false }
      try {
        await models.set(args)
        return { ok: true }
      } catch { return { ok: false } }
    }

    repairAccessMode() { return repairAutoApproveMode(host) }
    getPending({ sessionId }) {
      const items = runtime.getPending(sessionId)
      const recent = host.guardNotices.get(host.sessions.get(sessionId)) ?? []
      const notices = recent.filter(entry => entry.until > Date.now()).map(entry => entry.item)
      return notices.length ? { items, notices } : { items }
    }
    answerPending(args) { return { ok: runtime.answerPending(args) } }
    listRecords(args) { return records.list(args) }
    getRecord(args) { return records.get(args) }
  }
  return new ApproveForMeService()
}
