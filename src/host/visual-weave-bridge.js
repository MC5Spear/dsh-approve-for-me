import { abortable } from '../core/reviewer.js'

const serviceName = 'visualWeaveImageInspect'

export function createVisualWeaveBridge(ctx) {
  function lookup() {
    const service = ctx.get(serviceName)
    if (service?.version === 1 && typeof service.inspect === 'function') return service
  }

  // 事件参数可能仍带有正在卸载的服务，以当前作用域内的可用服务为准。
  let available = !!lookup()
  ctx.on('internal/service', name => {
    if (name === serviceName) available = !!lookup()
  })
  return {
    available: () => available,
    inspect({ image, op }, signal) {
      return abortable(signal, () => {
        const service = lookup()
        if (!service) throw new Error('视觉交织的图像分析服务当前不可用。')
        return service.inspect(image, op, signal)
      })
    },
  }
}
