import { randomUUID } from 'node:crypto'
import { annotateImage } from './image-annotate.js'

function unavailable(cause) {
  return Object.assign(new Error('未能取得目标窗口的截图。', { cause }), { code: 'VISUAL_FRAME_UNAVAILABLE' })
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
    const entry = { ...(sameSize && previous), bounds, title, appName }
    if (state && (selected === windowId || (!selected && list.length === 1))) {
      Object.assign(entry, { tree: state.tree, snapshotId: state.snapshotId })
    }
    windows.set(windowId, entry)
  }
}

export function createCuaFrames(host) {
  const agents = new WeakMap()
  const captures = new Map()
  const isCapture = exec => !!exec.agent && exec.name === 'cua' && exec.arguments?.method === 'screenshot' &&
    captures.get(exec.callId) === exec.agent

  function result(exec, outcome) {
    if (exec.name !== 'cua' || outcome?.isError || !outcome?.value) return
    const { method, params: { appHandle, windowId } = {} } = exec.arguments
    if (!appHandle || !['screenshot', 'getState', 'listWindows'].includes(method)) return
    const value = outcome.value
    if (value.appHandle && value.appHandle !== appHandle) return
    let apps = agents.get(exec.agent)
    if (!apps) agents.set(exec.agent, apps = new Map())
    let windows = apps.get(appHandle)
    if (!windows) apps.set(appHandle, windows = new Map())
    if (method === 'listWindows') return observe(windows, value)
    if (method === 'getState') {
      if (value.windowId && value.windowId !== windowId) return
      return observe(windows, value.windows, windowId, value)
    }
    if (!windowId || value.windowId !== windowId) return
    windows.set(windowId, { ...windows.get(windowId), bounds: value.bounds, image: value })
  }

  async function capture(exec, signal) {
    const callId = randomUUID()
    captures.set(callId, exec.agent)
    try {
      const outcome = await host.captureCua(exec, callId, signal)
      signal.throwIfAborted()
      if (outcome?.isError || !outcome?.value) throw unavailable()
    } finally {
      captures.delete(callId)
    }
  }

  async function evidence(exec, signal, language) {
    signal.throwIfAborted()
    const { params } = exec.arguments
    const { appHandle, windowId } = params
    if (!appHandle || !windowId) throw unavailable()
    const current = () => agents.get(exec.agent)?.get(appHandle)?.get(windowId)
    try {
      // 补截会更新宿主的像素映射。绝对坐标必须沿用执行模型看到的那张图。
      if (!current()?.image) {
        if (params.normalized !== true && params.moveBy !== true && ('x' in params || 'fromX' in params)) throw unavailable()
        await capture(exec, signal)
      }
      const { image, ...window } = current() ?? {}
      if (!image) throw unavailable()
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
      return { images: visualPreview.map(item => item.attachment), frame, visualPreview, anchor, annotationSkippedReason }
    } catch (error) {
      signal.throwIfAborted()
      throw error?.code === 'VISUAL_FRAME_UNAVAILABLE' ? error : unavailable(error)
    }
  }

  return { result, evidence, isCapture, invalidate: exec => agents.delete(exec.agent) }
}
