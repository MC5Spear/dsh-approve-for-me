import { join } from 'node:path'
import { homedir } from 'node:os'
import { normalizeConfig } from './config.js'
import { createRuntime } from './core/runtime.js'
import { createRecords } from './core/records.js'
import { missingCapabilities } from './host/capability.js'
import { bindApproval } from './host/approval-hook.js'
import { bindCua } from './host/cua-hook.js'
import { createVisualWeaveBridge } from './host/visual-weave-bridge.js'
import { bindPrompt } from './host/prompt-hook.js'
import { readSession } from './host/session-reader.js'
import { createLLM } from './host/llm-adapter.js'
import { registerRpc, sessionModels } from './host/rpc-service.js'
import { BlockAssembler, createUserMessage, hostServices, setApprovalPolicy, TypertRemoteService } from './host/bindings.js'

export { Config } from './host/bindings.js'
export const name = 'dsh-approve-for-me'
export const inject = ['approval', 'llm', 'sessions', 'permissionPresets']

export async function apply(ctx, raw) {
  const host = hostServices(ctx)
  const warn = message => ctx.logger.warn(message)
  const missing = missingCapabilities(host)
  if (missing.length) {
    warn('自动审批已暂停，DSH 缺少必要的服务方法。' + missing.join(', '))
    return
  }
  const dir = join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'plugins', name)
  const models = await sessionModels(dir).catch(() => null)
  if (!models) {
    warn('无法读取会话的审查模型设置，自动审批已暂停。请检查 session-models.json。')
    return
  }
  const getConfig = () => {
    try { return normalizeConfig(raw) }
    catch { return null }
  }
  const llm = createLLM(host.llm, BlockAssembler, host)
  const weave = createVisualWeaveBridge(ctx)
  const records = createRecords(join(dir, 'records'), id => !!host.sessions.get(id))
  const runtime = createRuntime({
    getConfig, getOverride: models.get, llm, weave, records, warn,
    readSession: (session, signal) => readSession(host, session, signal),
  })
  registerRpc(ctx, TypertRemoteService, { host, runtime, getConfig, models, llm, weave, records })
  const restoreChildren = bindApproval(host, { runtime, getConfig, setApprovalPolicy, createUserMessage })
  bindCua(host, { getConfig, runtime, createUserMessage })
  bindPrompt(host, getConfig)
  ctx.on('loader/volatile-update', runtime.refresh)
  ctx.effect(() => () => {
    runtime.stop()
    restoreChildren()
  })
}
