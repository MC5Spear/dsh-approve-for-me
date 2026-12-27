import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { schemas } from '../../typert.host.js'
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

function publicApproval(item) {
  if (!item?.visualPreview) return item
  const { visualPreview, ...view } = item
  if (item.stage === 'manual' || item.capture === 'full') {
    view.visualPreview = visualPreview.map(({ variant, label, width, height }) => ({ variant, label, width, height }))
  }
  return view
}

export function registerRpc(ctx, Base, { host, getConfig, runtime, llm, records, models, weave }) {
  class ApproveForMeService extends Base {
    constructor() { super(ctx, 'approveForMe') }

    async getState({ sessionId, clientLanguage } = {}) {
      const config = getConfig()
      const session = sessionId && host.sessions.get(sessionId)
      if (session && clientLanguage) host.clientLanguages.set(session, clientLanguage)
      const info = session ? sessionInfo(host, session) : null
      const choice = models.get(info?.rootSessionId ?? sessionId)
      const defaults = !sessionId && host.agentDefaultModel?.currentSelection()
      const executionModel = defaults?.provider && defaults.model
        ? `${defaults.provider}/${defaults.model}` : info?.executionModel ?? ''
      return {
        config, active: shouldReview(host, session, config),
        missingMode: !checkAutoApproveMode(host),
        executionModel, visualWeaveAvailable: weave?.available() ?? false,
        selection: resolveModel(config ?? normalizeConfig(), executionModel, choice),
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
      const items = runtime.getPending(sessionId).map(publicApproval)
      const recent = host.guardNotices.get(host.sessions.get(sessionId)) ?? []
      const notices = recent.filter(entry => entry.until > Date.now()).map(entry => entry.item)
      return notices.length ? { items, notices } : { items }
    }
    answerPending(args) { return { ok: runtime.answerPending(args) } }
    listRecords(args) { return records.list(args) }
    async getRecord(args) { return publicApproval(await records.get(args)) }

    async getVisualPreview(args) {
      const { sessionId, approvalId, variant } = schemas.getVisualPreview.input.parse(args)
      const pending = () => runtime.getPending(sessionId).find(item =>
        item.approvalId === approvalId && item.stage === 'manual')
      const card = pending()
      const item = card ?? await records.get({ sessionId, approvalId })
      const preview = item?.category === 'visual' && item.rootSessionId === sessionId &&
        item.approvalId === approvalId && (card || item.capture === 'full') &&
        item.visualPreview?.find(image => image.variant === variant)
      if (!preview?.attachment) throw new Error('此审批没有可用的预览。')
      const { attachment, width, height, label } = preview
      const { data } = await host.attachments.readImage(attachment)
      // 读取附件时用户可能已完成审批，此时黄卡不再提供临时预览。
      if (card && !pending()) throw new Error('审批已结束。')
      return { mediaType: attachment.mediaType, base64: Buffer.from(data).toString('base64'), width, height, label }
    }
  }
  return new ApproveForMeService()
}
