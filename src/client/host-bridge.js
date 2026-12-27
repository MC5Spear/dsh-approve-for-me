import { TYPERT } from '../../typert.host.js'
import { React } from './components.js'
import { translator } from './i18n.js'

export const remote = { package: TYPERT.package, descriptors: TYPERT.invocations }

function hook(store) {
  const subscribe = listener => store.subscribe(listener)
  const snapshot = () => store.getSnapshot()
  return () => React.useSyncExternalStore(subscribe, snapshot)
}

export function createBridge(ctx) {
  const service = ctx.remote.approveForMe
  const rpc = Object.fromEntries(remote.descriptors.map(({ method }) => [method, async args => {
    const result = await service[method](args)
    if (!result.ok) throw result.error ?? new Error()
    return result.value
  }]))
  const form = ctx.configForms.get('approve-for-me')
  const useForm = hook(form)
  const useLocale = hook(ctx.locale)
  const language = locale => locale.active === 'zh' ? 'zh' : 'en'
  const label = key => () => translator(language(ctx.locale.getSnapshot()))(key)
  const inflight = new Map()
  const bars = new Set()

  // 输入栏和审批卡同时挂载时，共享同一轮模型目录查询。会话切换后不沿用旧结果。
  function read(sessionId, clientLanguage, revision, model, force) {
    const key = JSON.stringify([sessionId, clientLanguage, revision, model])
    if (!force && inflight.has(key)) return inflight.get(key)
    const request = rpc.getState({ ...(sessionId && { sessionId }), clientLanguage })
      .finally(() => { if (inflight.get(key) === request) inflight.delete(key) })
    inflight.set(key, request)
    return request
  }

  // 同一会话可在多个面板显示。首个底栏发起新查询，其余底栏共用结果。
  function refreshBars(sessionId) {
    const pending = []
    for (const bar of bars) {
      if (bar.sessionId === sessionId) pending.push(bar.load(pending.length === 0))
    }
    return Promise.all(pending)
  }

  function useState(sessionId, model, surface) {
    const composer = surface === 'composer'
    const clientLanguage = language(useLocale())
    const { revision } = useForm()
    const [snapshot, set] = React.useState({})
    const generation = React.useRef(0)
    const load = React.useCallback(async (force = false) => {
      const id = ++generation.current
      const version = form.getSnapshot().revision
      try {
        const state = await read(sessionId, clientLanguage, version, model, force)
        if (id === generation.current) set({ state, revision: version })
      } catch {
        if (id === generation.current) set(previous => ({ ...previous, failed: true }))
      }
    }, [sessionId, clientLanguage, model])
    React.useEffect(() => {
      const bar = { sessionId, load }
      if (composer) bars.add(bar)
      load()
      return () => { bars.delete(bar); generation.current++ }
    }, [load, revision, composer, sessionId])
    // 其他插件和模型可在设置页打开期间启停，配置修订号不一定随之改变。
    React.useEffect(() => {
      if (surface !== 'settings' || snapshot.failed) return
      const resume = () => { if (!document.hidden) void load() }
      const timer = setTimeout(resume, 5_000)
      document.addEventListener('visibilitychange', resume)
      return () => {
        clearTimeout(timer)
        document.removeEventListener('visibilitychange', resume)
      }
    }, [surface, snapshot, load])
    // 写入成功后的重读也可能断线。只重试读取，避免重复提交用户操作。
    React.useEffect(() => {
      if (!snapshot.failed) return
      const timer = setTimeout(load, 5_000)
      return () => clearTimeout(timer)
    }, [snapshot, load])
    const choice = snapshot.state?.config?.ui.language
    const t = translator(!choice || choice === 'auto' ? clientLanguage : choice)
    return { ...snapshot, t, refresh: () => composer ? refreshBars(sessionId) : load(true) }
  }

  async function save(value, base, revision) {
    const ops = Object.keys(value).filter(key => JSON.stringify(value[key]) !== JSON.stringify(base[key]))
      .map(key => ({ op: 'set', path: [key], value: value[key] }))
    if (ctx.remote?.settings?.mutate) {
      const response = await ctx.remote.settings.mutate('approve-for-me', ops, revision)
      if (response.ok) {
        ctx.configForms.describe?.().acceptView?.(response.value)
        return
      }
      await ctx.configForms.describe?.().load?.().catch(() => {})
      throw response.error ?? new Error()
    }
    if (!await form.mutate(ops, revision)) throw new Error()
  }

  return { rpc, label, save, useForm, useState }
}
