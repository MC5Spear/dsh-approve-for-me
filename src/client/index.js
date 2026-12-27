import { h, Icon } from './components.js'
import { createBridge, remote } from './host-bridge.js'
import { SettingsPage } from './settings-page.js'
import { ComposerBar } from './composer-bar.js'
import { ApprovalDock } from './approval-card.js'
import { RecordsView } from './records-view.js'

export const name = 'dsh-approve-for-me'
export const inject = ['slots', 'locale', 'configForms', 'remote', 'remote:settings']

function register(ctx) {
  const bridge = createBridge(ctx)
  function Settings({ useSessions }) {
    const sessionId = useSessions?.(state => Object.values(state.byId)
      .find(session => session.retainedBy.mainView > 0)?.id)
    const props = bridge.useState(sessionId, undefined, 'settings')
    return props.state ? h(SettingsPage, { bridge, ...props })
      : h('div', { className: 'afm afm-muted', role: 'status' }, props.t(props.failed ? 'loadFailed' : 'loading'))
  }
  function SessionSurface({ component, sessionId, model, ...props }) {
    const result = bridge.useState(sessionId, model, component === ComposerBar ? 'composer' : undefined)
    if (component === ComposerBar && !result.state?.active) return null
    // 待审项自带操作与模型名，不能让读取供应商目录耽误人工决定。
    if (component === ApprovalDock && result.state?.active === false) return null
    return h(component, { bridge, sessionId, ...result, ...props })
  }
  function chatSlot(component) {
    return function Chat(props) {
      const mode = props.useProjection('permissions')?.currentValue
      const model = props.useProjection('modelSelection')
      const running = props.useSession(session => session.running)
      const child = props.useSession(session => session.subagent)
      const Portal = props.useDocumentPortal()
      if (mode !== 'auto-approve' || child) return null
      return h(SessionSurface, { component, key: props.sessionId, sessionId: props.sessionId, model, running, Portal })
    }
  }
  function slot(slotName, options, component) {
    ctx.slots.inject(slotName, () => ctx.slots.register({ name: slotName, ...options }, component))
  }
  slot('settings.section', { id: name, order: 60, label: bridge.label('sTitle') }, Settings)
  slot('settings.section.icon', { id: name }, Icon)
  slot('plugins.bundle.config', { key: name }, props => props.view === 'page' ? h(Settings, props) : null)
  slot('conversation.input.left', { id: name, order: 0 }, chatSlot(ComposerBar))
  slot('conversation.input.dock', { id: name, order: 20 }, chatSlot(ApprovalDock))
  // 宿主把视图汇入会话顶栏，放不下的条目由 views.actions 的原生菜单接管。
  slot('conversation.view', { id: name, order: 30, label: bridge.label('rTitle') },
    ({ sessionId }) => h(SessionSurface, { key: sessionId, sessionId, component: RecordsView }))
}

export async function apply(ctx) {
  const unmount = await ctx.remote.$mount(remote)
  const ui = ctx.inject([...inject, 'remote:approveForMe'], register)
  await ui
  return async () => {
    await ui.dispose()
    await unmount()
  }
}
