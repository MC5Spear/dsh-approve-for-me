import { createRequire } from 'node:module'
import { annotateVisual, annotationPlan, markTarget } from '../core/visual-annotate.js'

let cachedSharp

function hostSharp() {
  if (cachedSharp !== undefined) return cachedSharp
  // 插件和宿主可能分别安装，按宿主附件包自己的依赖关系查找 sharp。
  for (const base of [import.meta.url, process.argv[1]]) {
    try {
      const entry = createRequire(base).resolve('@deepseek-ai/dsh-attachment-local')
      return cachedSharp = createRequire(entry)('sharp')
    } catch { /* 安装布局或原生组件不可用时继续尝试。 */ }
  }
  return cachedSharp = null
}

export async function annotateImage(frame, action) {
  const { result, target, crop, finish } = annotationPlan(frame, action)
  if (!target) return result
  const sharp = hostSharp()
  if (sharp) {
    try {
      const { data, info } = await sharp(frame.data).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      const { width, height, channels } = info
      if (width !== frame.width || height !== frame.height || channels !== 4) throw new Error('Image size mismatch')
      const raw = { width, height, channels }
      const zoom = crop && await sharp(data, { raw }).extract(crop)
        .resize(crop.width * 3, crop.height * 3, { kernel: 'nearest' }).png().toBuffer()
      markTarget({ width, height, data }, target)
      return finish(await sharp(data, { raw }).png().toBuffer(), zoom)
    } catch { /* 保留原图，PNG 仍可用内置解码器标注。 */ }
  }
  return annotateVisual(frame, action)
}
