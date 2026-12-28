import { randomUUID } from 'node:crypto'
import { classifyCua, isAppAction } from '../core/visual-policy.js'
import { annotateImage } from './image-annotate.js'

function unavailable(cause) {
  return Object.assign(new Error('未能取得目标窗口的截图。', { cause }), { code: 'VISUAL_FRAME_UNAVAILABLE' })
}

function stale(visualMeta) {
  return Object.assign(new Error('目标窗口画面可能已变化，旧截图已过时，请先重新截屏确认最新位置后再操作。'),
    { code: 'VISUAL_FRAME_STALE', visualMeta })
}

function staleReason(entry, absolute) {
  if (!entry?.image) return
  if (entry.stateSeq > entry.imageStateSeq) return 'tree-newer'
  if (entry.mutatedSinceCapture) return 'mutated'
  if (Date.now() - entry.imageCapturedAt > (absolute ? 30_000 : 15_000)) return 'expired'
}

function absolutePixels(params) {
  return params && params.normalized !== true && params.moveBy !== true && ('x' in params || 'fromX' in params)
}

function metadata(entry, imageSource, reason) {
  return {
    imageCapturedAt: entry?.imageCapturedAt ?? null, imageId: entry?.imageId ?? null,
    imageSource, snapshotId: entry?.snapshotId ?? null, ...(reason && { staleReason: reason }),
  }
}

// 与 CuaCoordinates.observe 一致，单窗查询不清除其他窗口，已关闭或尺寸改变的窗口不沿用旧图。
function observe(windows, list, selected, state) {
  if (!Array.isArray(list)) return
  const current = new Set(list.map(item => item.windowId))
  for (const id of windows.keys()) {
    if ((!selected || selected === id) && !current.has(id)) windows.delete(id)
  }
  for (const { windowId, title, appName, bounds } of list) {
    const previous = windows.get(windowId)
    const sameSize = previous?.bounds?.width === bounds.width && previous?.bounds?.height === bounds.height
    const entry = { stateSeq: 0, ...(sameSize && previous), bounds, title, appName }
    if (state && (!selected || selected === windowId)) {
      entry.stateSeq++
      // 应用级快照对所有返回的窗口生效，但多窗时不能将整棵树归给其中一个窗口。
      entry.snapshotId = state.snapshotId
      entry.tree = selected || list.length === 1 ? state.tree : undefined
    }
    windows.set(windowId, entry)
  }
}

export function createCuaFrames(host) {
  const agents = new WeakMap()
  const capabilities = new WeakMap()
  const captures = new Map()
  const isCapture = exec => !!exec.agent && exec.name === 'cua' && exec.arguments?.method === 'screenshot' &&
    captures.get(exec.callId)?.agent === exec.agent

  function result(exec, outcome) {
    if (exec.name !== 'cua' || !outcome || outcome.isError) return
    const { method, params: { appHandle, windowId } = {} } = exec.arguments
    const value = outcome.value
    if (method === 'getCapabilities') {
      capabilities.set(exec.agent, value)
      return
    }
    if (!appHandle || (value?.appHandle && value.appHandle !== appHandle)) return
    const write = classifyCua(method) === 'write' && value?.dispatched !== false
    const affected = windowId ?? value?.windowId
    // 补截结果返回前窗口可能再次变化，不能把此前采到的像素登记在新的快照下。
    if (write || method === 'getState') {
      for (const shot of captures.values()) {
        if (shot.agent === exec.agent && shot.appHandle === appHandle && (!affected || shot.windowId === affected)) {
          shot.changed = true
        }
      }
    }
    if (write) {
      const windows = agents.get(exec.agent)?.get(appHandle)
      if (!windows) return
      for (const [id, entry] of windows) {
        if (entry.image && (!affected || id === affected)) entry.mutatedSinceCapture = true
      }
      return
    }
    if (!value || !['screenshot', 'getState', 'listWindows'].includes(method)) return
    let apps = agents.get(exec.agent)
    if (!apps) agents.set(exec.agent, apps = new Map())
    let windows = apps.get(appHandle)
    if (!windows) apps.set(appHandle, windows = new Map())
    if (method === 'listWindows') return observe(windows, value)
    if (method === 'getState') {
      if (value.windowId && value.windowId !== windowId) return
      return observe(windows, value.windows, windowId, value)
    }
    if (!windowId || value.windowId !== windowId || captures.get(exec.callId)?.changed) return
    const previous = windows.get(windowId)
    const stateSeq = previous?.stateSeq ?? 0
    windows.set(windowId, {
      ...previous, bounds: value.bounds, image: value, stateSeq, imageStateSeq: stateSeq,
      imageCapturedAt: Date.now(), imageId: value.attachment?.attachmentId ?? null,
      imageSource: isCapture(exec) ? 'capture' : 'cache', mutatedSinceCapture: false,
    })
  }

  async function capture(exec, signal) {
    const callId = randomUUID()
    const { appHandle, windowId } = exec.arguments.params
    captures.set(callId, { agent: exec.agent, appHandle, windowId })
    try {
      const outcome = await host.captureCua(exec, callId, signal)
      signal.throwIfAborted()
      if (outcome?.isError || !outcome?.value) throw unavailable()
      return outcome.value
    } finally {
      captures.delete(callId)
    }
  }

  // 批次授权仍然有效，但绝对坐标要有执行助手看过的、仍可用的像素映射。
  function needsScreenshot({ agent, arguments: { method, params } }) {
    if (classifyCua(method) !== 'write' || !absolutePixels(params)) return false
    const entry = agents.get(agent)?.get(params.appHandle)?.get(params.windowId)
    return !entry?.image || entry.imageSource === 'capture' || !!staleReason(entry, true)
  }

  async function evidence(exec, signal, language, retry = true) {
    signal.throwIfAborted()
    const { method, params } = exec.arguments
    const { appHandle } = params
    if (!appHandle) throw unavailable()
    const app = isAppAction(exec.arguments, capabilities.get(exec.agent))
    const windows = agents.get(exec.agent)?.get(appHandle)
    const noImage = reason => ({ images: [], visualMeta: metadata(null, 'none', reason) })
    if (app && (method === 'launchApp' || windows?.size !== 1)) return noImage()
    const windowId = app ? windows.keys().next().value : params.windowId
    if (!windowId) {
      throw Object.assign(new Error('缺少 windowId，无法定位目标窗口。'), { code: 'VISUAL_WINDOW_REQUIRED' })
    }
    const current = () => agents.get(exec.agent)?.get(appHandle)?.get(windowId)
    const absolute = absolutePixels(params)
    let entry = current()
    const reason = staleReason(entry, absolute)
    let visualMeta = metadata(entry, entry?.image ? 'cache' : 'none', reason)
    // 应用级审批只附上明确、有效的参考图。不能由参考窗口推断动作的实际目标。
    if (app && (!entry?.image || reason)) return noImage(reason)
    if (absolute && reason) throw stale(visualMeta)
    try {
      // 补截会更新宿主的像素映射。绝对坐标必须沿用执行模型看到的那张图。
      if (absolute && entry?.imageSource === 'capture') throw unavailable()
      if (!entry?.image || reason) {
        if (absolute) throw unavailable()
        const captured = await capture(exec, signal)
        entry = current()
        // 只有宿主经 tools/result 交付给同一窗口的本次截图才能替换旧图。
        if (entry?.image !== captured || staleReason(entry, false)) throw unavailable()
        visualMeta = metadata(entry, entry.imageSource, reason)
      }
      const { image, ...window } = entry
      const { pixelWidth: width, pixelHeight: height, attachment } = image
      const data = image.data ? Buffer.from(image.data, 'base64') : (await host.attachments.readImage(attachment, signal)).data
      signal.throwIfAborted()
      if (!data?.length || !width || !height) throw unavailable()
      const frame = { data, width, height, mediaType: image.data ? image.mimeType : attachment.mediaType }
      const { images, anchor, annotationSkippedReason } = await annotateImage(
        { ...window, ...frame, appHandle, windowId, language }, exec.arguments)
      const visualPreview = []
      for (const image of images) {
        signal.throwIfAborted()
        const { variant, label, data, mediaType } = image
        const ref = variant === 'original' && attachment
          ? attachment : await host.attachments.saveImage({ data, mediaType })
        signal.throwIfAborted()
        visualPreview.push({ variant, label, width: ref.width, height: ref.height, attachment: ref })
      }
      // 读附件、画标记期间可能收到并行调用的结果。送审前只复核一次，不追踪审查中的画面。
      const latest = current()
      const changed = staleReason(latest, absolute)
      if (app && windows.size !== 1) return noImage()
      if (latest?.image !== image || changed) {
        if (app) return noImage(changed)
        if (absolute) throw stale(metadata(entry, 'cache', changed))
        if (retry && visualMeta.imageSource === 'cache') return evidence(exec, signal, language, false)
        throw unavailable()
      }
      return { images: visualPreview.map(item => item.attachment), frame, visualPreview, anchor, annotationSkippedReason, visualMeta }
    } catch (error) {
      signal.throwIfAborted()
      if (app) return noImage(reason)
      if (error?.code === 'VISUAL_FRAME_STALE') throw error
      throw Object.assign(error?.code === 'VISUAL_FRAME_UNAVAILABLE' ? error : unavailable(error), { visualMeta })
    }
  }

  function invalidate({ agent }) {
    agents.delete(agent)
    capabilities.delete(agent)
  }
  return { result, evidence, isCapture, needsScreenshot, invalidate }
}
