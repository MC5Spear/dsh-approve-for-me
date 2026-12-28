import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { abortable } from '../core/reviewer.js'
import { createVisualPolicy } from '../core/visual-policy.js'
import { notifyApproval, shouldReview } from './approval-hook.js'
import { createCuaFrames } from './cua-frames.js'
import { sessionInfo } from './session-reader.js'

const approve = 'Allow for this session'
const reject = 'Deny'
const isProgram = name => name === 'cua_run_code' || name === 'run_code'
const operations = {
  launchApp: ['启动应用', 'Launch app'], activate: ['激活应用', 'Activate app'], show: ['显示窗口', 'Show window'],
  performAction: ['操作控件', 'Perform action'], invoke: ['触发控件', 'Invoke control'], setValue: ['设置控件值', 'Set value'],
  selectText: ['选择文本', 'Select text'], typeText: ['输入文本', 'Type text'], paste: ['粘贴', 'Paste'],
  mouseMove: ['移动鼠标', 'Move pointer'], click: ['点击', 'Click'], scroll: ['滚动', 'Scroll'], drag: ['拖拽', 'Drag'],
}

function describe({ method, description, subject, params = {} }, zh) {
  if (method === 'cua-app-access') {
    const app = subject || (zh ? '此应用' : 'this app')
    return zh ? `是否允许助手在本会话中启动、读取、截屏和操作「${app}」？`
      : `Allow the assistant to launch, read, capture and control ${app} for this session?`
  }
  if (method === 'cua-system-input') return zh ? '是否允许助手在本会话中控制系统键盘和鼠标？'
    : 'Allow the assistant to control the system keyboard and mouse for this session?'
  let label = operations[method]?.[zh ? 0 : 1] || method
  if (method === 'pressKey') {
    const modifiers = Array.isArray(params.modifiers) ? params.modifiers : []
    label = (zh ? '按键 ' : 'Press ') + [...modifiers, params.key].join(' + ')
  }
  if (method === 'sendKeyEvent' || method === 'toggleMouse') {
    const down = params.direction === 'down'
    const verb = zh ? (down ? '按下' : '松开') : (down ? 'Hold' : 'Release')
    const button = { left: '左键', right: '右键', middle: '中键' }[params.mouseButton]
    label = method === 'sendKeyEvent' ? verb + ' ' + params.key
      : zh ? verb + '鼠标' + button : verb + ' the ' + params.mouseButton + ' mouse button'
  }
  return [label, description].filter(Boolean).join(' · ')
}

function isConsent({ questions }) {
  if (questions.length !== 1) return false
  const [{ id, intent, options }] = questions
  return (id === 'cua-app-access' || id === 'cua-system-input') &&
    intent?.kind === 'approval' && intent.approve === approve && intent.reject === reject &&
    options?.[0]?.label === approve && options[1]?.label === reject
}

export function bindCua(host, { getConfig, runtime, createUserMessage }) {
  const policy = createVisualPolicy()
  const frames = createCuaFrames(host)
  const active = new AsyncLocalStorage()
  const waiting = new WeakMap()

  function managed(agent) {
    const config = getConfig()
    if (config?.visual && config.visual.mode !== 'session' && shouldReview(host, agent?.session, config)) return config
  }

  async function decide(config, agent, signal, exec, question) {
    const { session } = agent
    const info = sessionInfo(host, session)
    const language = config.ui.language === 'auto' ? info.language : config.ui.language
    const program = exec && policy.program(exec)
    // 应用级动作没有明确的目标窗口，本次同意不适用于后续输入。
    const batch = program && config.visual.mode === 'batch' && exec.arguments.params?.windowId
    const scope = question ? 'session' : batch ? 'batch' : 'once'
    const args = question
      ? { method: question.id, question: question.question, subject: question.intent.subject?.name, params: exec?.arguments }
      : exec.arguments
    const action = { ...program, ...args }
    const gate = program && Promise.withResolvers()
    if (gate) waiting.set(program, gate.promise)
    try {
      const result = await runtime.request({
        ...info, session, signal, language, approvalId: randomUUID(), tool: 'cua', category: 'visual',
        allowScope: scope, args: action, justification: describe(action, language === 'zh'),
        ...(!question && { loadEvidence: current => frames.evidence(exec, current, language) }),
      })
      const allowed = result.decision === 'allowed-once' && !signal?.aborted
      if (exec && (!question || !allowed)) policy.decide(exec, allowed, scope === 'batch' ? 'batch' : 'per-action')
      if (!signal?.aborted) notifyApproval(host, agent, result, args.method, language, createUserMessage, scope)
      return { allowed, result, language }
    } finally {
      if (gate) {
        waiting.delete(program)
        gate.resolve()
      }
    }
  }

  host.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'cua' && !isProgram(exec.name)) return next()
    let config = managed(exec.agent)
    if (!config) return next()
    if (isProgram(exec.name)) {
      if (exec.arguments) policy.begin(exec)
      return next()
    }
    if (!exec.arguments?.method || frames.isCapture(exec)) return next()
    const program = policy.program(exec)
    while (waiting.has(program)) {
      try { await abortable(exec.signal, () => waiting.get(program)) }
      catch { return { kind: 'cancel' } }
      config = managed(exec.agent)
      if (!config) return next()
    }
    if (exec.signal.aborted) return { kind: 'cancel' }
    const check = policy.check(exec, config.visual.mode)
    if (check === 'pass' && !frames.needsScreenshot(exec)) return next()
    if (check === 'deny') {
      const language = config.ui.language === 'auto' ? sessionInfo(host, exec.agent.session).language : config.ui.language
      return { kind: 'deny', reason: language === 'zh' ? '此前的操作未获批准，已中止本批后续桌面操作。'
        : 'An earlier request was denied. The remaining desktop actions in this batch have been stopped.' }
    }
    const { allowed, result, language } = await decide(config, exec.agent, exec.signal, exec)
    if (exec.signal.aborted || result.source === 'cancelled') return { kind: 'cancel' }
    if (allowed) return next()
    const reason = language === 'zh' ? '桌面操作未获批准。' : 'Desktop action denied.'
    return { kind: 'deny', reason: result.notify === 'off' ? reason : [reason, result.rationale, result.nextStep].filter(Boolean).join(' ') }
  })

  // 授权问题没有调用编号。只沿当前异步调用链关联，避免同一会话中的并行程序互相影响。
  host.on('tools/execute', (exec, next) => exec.name === 'cua' && managed(exec.agent) ? active.run(exec, next) : next())
  host.on('user-questions/request', async (request, next) => {
    if (!isConsent(request)) return next()
    const { agent, signal, questions: [question], timeout } = request
    const config = managed(agent)
    if (!config) return next()
    const exec = active.getStore()
    const answer = label => ({ answers: [{ id: question.id, selected: [label] }] })
    if (exec && frames.isCapture(exec)) return answer(reject)
    if (exec && (exec.agent !== agent || (question.id === 'cua-app-access'
      ? exec.arguments.method !== 'getApp' : exec.arguments.params?.useSystemInput !== true))) return next()
    if (agent.session.header.origin === 'subagent' || signal?.aborted || (exec && policy.denied(exec))) return answer(reject)
    if (timeout?.id) {
      try { host.userQuestions?.holdTimeout?.(agent, timeout.id) }
      catch { /* 宿主仍可通过原问题的信号取消审批。 */ }
    }
    const { allowed } = await decide(config, agent, signal, exec, question)
    return answer(allowed ? approve : reject)
  }, { prepend: true })

  host.on('tools/result', (exec, result) => {
    if (!exec.agent || (exec.name !== 'cua' && !isProgram(exec.name))) return
    if (managed(exec.agent)) {
      policy.result(exec, result)
      frames.result(exec, result)
    } else if (exec.name === 'cua') {
      frames.invalidate(exec)
      policy.invalidate(exec)
    }
    policy.end(exec)
  })
  // CUA 在轮次异常结束时主动释放键鼠，此时不会另发逐键的工具结果。
  host.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' || !['aborted', 'error'].includes(event.data?.reason?.kind)) return
    const agent = host.agents?.get(session.id)
    if (agent?.session === session) policy.invalidate({ agent })
  })
}
