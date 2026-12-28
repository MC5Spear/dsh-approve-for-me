import { resolveModel } from '../config.js'

export function checkReviewerImages({ modelPolicy, model }, selection) {
  return !!model && (modelPolicy === 'fallback' || (modelPolicy === 'prefer' && selection.source === 'session'))
}

export function resolveVisualModel(config, executionModel, override, supportsImage) {
  const normal = resolveModel(config, executionModel, override)
  const { modelPolicy, model, effort } = config.visual
  if (!model || modelPolicy === 'follow') return normal
  if (checkReviewerImages(config.visual, normal) && supportsImage(normal.model) === true) return normal
  return { model, effort: effort === 'auto' ? '' : effort, source: 'visual' }
}

const reads = new Set([
  'getCapabilities', 'listApps', 'findApps', 'listWindows', 'getState', 'listActions', 'getActionSchema', 'screenshot',
])
const writes = new Set([
  'launchApp', 'activate', 'show', 'performAction', 'invoke', 'setValue', 'selectText', 'typeText', 'paste',
  'pressKey', 'sendKeyEvent', 'mouseMove', 'toggleMouse', 'click', 'scroll', 'drag',
])

export function classifyCua(method) {
  if (reads.has(method)) return 'read'
  if (method === 'getApp') return 'app'
  if (writes.has(method)) return 'write'
}

// 共用协议允许部分平台在应用上直接操作控件或输入文字。具体范围以宿主报告的能力为准。
export function isAppAction({ method, params }, capabilities) {
  if (!params?.appHandle || params.windowId !== undefined) return false
  if (['launchApp', 'activate', 'show', 'sendKeyEvent'].includes(method)) return true
  if (['typeText', 'paste', 'pressKey'].includes(method)) return capabilities?.keyboard?.includes('app') === true
  return capabilities?.appLevelAccessibility === true && !!params.snapshotId && !!params.elementId &&
    !('x' in params || 'fromX' in params) &&
    ['performAction', 'invoke', 'setValue', 'selectText', 'click', 'mouseMove'].includes(method)
}

const batchKey = exec => JSON.stringify([exec.agent.session?.id ?? exec.agent.id, exec.rootCallId ?? exec.callId])

function windowKey({ appHandle, windowId } = {}) {
  if (appHandle && windowId) return JSON.stringify([appHandle, windowId])
}

function inputKey({ method, params }) {
  const name = method === 'sendKeyEvent' ? params.key : method === 'toggleMouse' ? params.mouseButton : null
  if (!name || !params.appHandle) return
  return JSON.stringify([params.appHandle, params.windowId, method, name, params.useSystemInput === true])
}

export function createVisualPolicy() {
  const batches = new Map()
  // 键鼠可能跨程序保持按下。只有同一个 Agent 才能释放自己按下的键或按钮。
  const heldInputs = new WeakMap()
  function batch(exec) {
    const key = batchKey(exec)
    if (!batches.has(key)) batches.set(key, { allowed: new Set(), denied: false })
    return batches.get(key)
  }
  return {
    begin(exec) {
      const { code, description } = exec.arguments
      batch(exec).program ??= { code, description }
    },
    program: exec => batches.get(batchKey(exec))?.program,
    denied: exec => batches.get(batchKey(exec))?.denied === true,
    check(exec, mode) {
      if (exec.name !== 'cua' || mode === 'session') return 'pass'
      const { method, params } = exec.arguments ?? {}
      const kind = classifyCua(method)
      if (!kind) return 'pass'
      const state = batches.get(batchKey(exec))
      if (state?.denied) {
        const release = params?.direction === 'up' && heldInputs.get(exec.agent)?.has(inputKey(exec.arguments))
        return release ? 'pass' : 'deny'
      }
      if (kind !== 'write' || (mode === 'batch' && state?.allowed.has(windowKey(params)))) return 'pass'
      return 'review'
    },
    // 人工等待期间不改变状态。没有明确窗口时，单次放行不能覆盖其他窗口。
    decide(exec, allowed, mode = 'batch') {
      const state = batch(exec)
      if (!allowed) state.denied = true
      else if (mode === 'batch') {
        const key = windowKey(exec.arguments.params)
        if (key) state.allowed.add(key)
      }
    },
    invalidate: exec => heldInputs.delete(exec.agent),
    result(exec, result) {
      if (exec.name === 'run_code' || exec.name === 'cua_run_code') {
        // 宿主在程序失败或取消时清理该 Agent 按住的键鼠。
        if (result.isError || exec.signal?.aborted) heldInputs.delete(exec.agent)
        return
      }
      if (exec.name !== 'cua' || result.isError || result.value?.dispatched !== true) return
      const key = inputKey(exec.arguments)
      if (!key) return
      const direction = exec.arguments.params.direction
      if (direction === 'down') {
        if (!heldInputs.has(exec.agent)) heldInputs.set(exec.agent, new Set())
        heldInputs.get(exec.agent).add(key)
      } else if (direction === 'up') heldInputs.get(exec.agent)?.delete(key)
    },
    end(exec) {
      if (!exec.rootCallId || exec.callId === exec.rootCallId) batches.delete(batchKey(exec))
    },
  }
}
