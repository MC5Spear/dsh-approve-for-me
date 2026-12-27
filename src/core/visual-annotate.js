import { crc32, deflateSync, inflateSync } from 'node:zlib'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')

function chunk(name, data) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(name, 4)
  bytes.set(data, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

export function encodePng({ width, height, data }) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 6], 8)
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    rows.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 3 })), chunk('IEND', [])])
}

function paeth(a, b, c) {
  const x = Math.abs(b - c), y = Math.abs(a - c), z = Math.abs(a + b - 2 * c)
  return x <= y && x <= z ? a : y <= z ? b : c
}

// 宿主交付的静态截图使用 8 位通道。逐行还原 PNG 的五种滤波，再统一为 RGBA。
export function decodePng(bytes) {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parts = []
  let header, palette, alpha
  if (!png.subarray(0, 8).equals(signature)) throw new Error('Invalid PNG')
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i)
    const name = png.toString('ascii', i + 4, i + 8)
    const data = png.subarray(i + 8, end)
    if (png.readUInt32BE(end) !== crc32(png.subarray(i + 4, end))) throw new Error('Invalid PNG checksum')
    if (name === 'IHDR') header = data
    if (name === 'IDAT') parts.push(data)
    if (name === 'PLTE') palette = data
    if (name === 'tRNS') alpha = data
    if (name === 'IEND') break
    i = end + 4
  }
  const width = header.readUInt32BE(), height = header.readUInt32BE(4)
  const type = header[9], channels = [1, 0, 3, 1, 2, 0, 4][type]
  if (!width || !height || width * height > 32_000_000 || !channels || header[8] !== 8 ||
      header[10] || header[11] || header[12] || (alpha && type !== 3)) throw new Error('Unsupported PNG')
  const stride = width * channels + 1
  const rows = inflateSync(Buffer.concat(parts), { maxOutputLength: height * stride })
  if (rows.length !== height * stride) throw new Error('Incomplete PNG')
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const filter = rows[y * stride]
    if (filter > 4) throw new Error('Invalid PNG filter')
    const start = y * stride + 1
    for (let i = start; filter && i < start + stride - 1; i++) {
      const a = i - start < channels ? 0 : rows[i - channels]
      const b = y ? rows[i - stride] : 0
      const c = y && i - start >= channels ? rows[i - stride - channels] : 0
      rows[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
    }
    if (type === 6) {
      data.set(rows.subarray(start, start + stride - 1), y * width * 4)
      continue
    }
    for (let x = 0; x < width; x++) {
      const i = start + x * channels, j = (y * width + x) * 4
      const rgb = type === 3 ? palette : rows
      const index = type === 3 ? 3 * rows[i] : i
      const gray = type === 0 || type === 4
      if (type === 3 && index + 2 >= rgb.length) throw new Error('Invalid PNG palette')
      data[j] = rgb[index]
      data[j + 1] = rgb[index + (gray ? 0 : 1)]
      data[j + 2] = rgb[index + (gray ? 0 : 2)]
      data[j + 3] = type === 4 ? rows[i + 1] : alpha?.[rows[i]] ?? 255
    }
  }
  return { width, height, data }
}

// CUA 先在原生窗口内限制右、下边界，再映射回截图。绘制时才取整。
export function screenshotPoint(frame, x, y, normalized = false) {
  function axis(value, key) {
    if (!Number.isFinite(value) || value < 0) return
    if (!normalized) return value < frame[key] ? value : undefined
    const size = frame.bounds?.[key]
    if (!Number.isInteger(value) || value > 999 || !(size > 0)) return
    return Math.min(value / 1000 * size, Math.max(0, size - 1)) * frame[key] / size
  }
  const px = axis(x, 'width'), py = axis(y, 'height')
  if (px != null && py != null) return { x: px, y: py }
}

function targetOf(frame, params) {
  if (params.moveBy) return
  const point = (x, y) => screenshotPoint(frame, x, y, params.normalized === true)
  const { fromX, fromY, toX, toY, x, y } = params
  if (fromX != null) return { kind: 'drag', a: point(fromX, fromY), b: point(toX, toY) }
  const rect = params.rect ?? params.region ?? (params.width != null && params)
  if (rect) {
    const { x0 = rect.x, y0 = rect.y, x1 = x0 + rect.width, y1 = y0 + rect.height } = rect
    return { kind: 'rect', a: point(x0, y0), b: x1 > x0 && y1 > y0 && point(x1 - 1, y1 - 1) }
  }
  if (x != null || y != null) return { kind: 'point', a: point(x, y) }
}

function anchorText(frame, params, target) {
  const en = frame.language === 'en'
  const { tree, title, appName, appHandle, windowId, width, height } = frame
  const parts = [appName || appHandle, title, windowId && (en ? 'Window ' : '窗口 ') + windowId, `${width}×${height} px`]
  const format = p => `(${+p.x.toFixed(2)}, ${+p.y.toFixed(2)})`
  if (target) parts.push(format(target.a) + (target.b ? (target.kind === 'drag' ? ' → ' : ' – ') + format(target.b) : ''))
  if (params.moveBy) parts.push((en ? 'Move by ' : '相对移动 ') + format(params))
  if (params.elementId) parts.push((en ? 'Element ' : '控件 ') + params.elementId)
  if (tree && (!params.snapshotId || !frame.snapshotId || frame.snapshotId === params.snapshotId)) {
    const id = params.elementId && new RegExp(`(?<![\\w-])${RegExp.escape(params.elementId)}(?![\\w-])`)
    const line = id ? tree.split('\n').find(row => id.test(row)) : tree.slice(0, 240)
    if (line) parts.push(line.trim().replace(/\s+/g, ' ').slice(0, 240))
  }
  return parts.filter(Boolean).join(' · ')
}

export function annotationPlan(frame, { params = {} }) {
  const { data, mediaType, width, height } = frame
  const en = frame.language === 'en'
  const images = [{ variant: 'original', data, mediaType, width, height, label: en ? 'Original' : '原图' }]
  const target = targetOf(frame, params)
  const valid = target?.a && (target.kind === 'point' || target.b)
  const result = { images, anchor: anchorText(frame, params, valid && target) }
  if (!valid) {
    if (target) result.annotationSkippedReason = en ? 'Cannot locate the target in this image.' : '无法在截图中定位目标。'
    return { result }
  }
  const { a, b = a } = target
  const w = Math.min(160, width), h = Math.min(104, height)
  const crop = Math.abs(b.x - a.x) <= 96 && Math.abs(b.y - a.y) <= 64 ? {
    left: Math.max(0, Math.min(width - w, Math.round((a.x + b.x - w) / 2))),
    top: Math.max(0, Math.min(height - h, Math.round((a.y + b.y - h) / 2))),
    width: w, height: h,
  } : undefined
  function finish(marked, zoom) {
    images.push({ variant: 'annotated', data: marked, mediaType: 'image/png', width, height, label: en ? 'Target' : '标点图' })
    if (zoom) images.push({ variant: 'crop', data: zoom, mediaType: 'image/png', width: w * 3, height: h * 3,
      label: en ? 'Close-up' : '局部放大' })
    return result
  }
  return { result, target, crop, finish }
}

export function markTarget({ width, height, data }, { kind, a, b }) {
  const white = [255, 255, 255, 255], red = [238, 20, 33, 255]
  function pixel(x, y, color) {
    if (x >= 0 && x < width && y >= 0 && y < height) data.set(color, (y * width + x) * 4)
  }
  function line(x, y, u, v, radius, color) {
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(u - x), Math.abs(v - y))))
    for (let i = 0; i <= n; i++) {
      const px = Math.round(x + (u - x) * i / n), py = Math.round(y + (v - y) * i / n)
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) pixel(px + dx, py + dy, color)
      }
    }
  }
  function marker(p) {
    const x = Math.min(width - 1, Math.round(p.x)), y = Math.min(height - 1, Math.round(p.y))
    for (let i = -17; i <= 17; i++) {
      for (let j = -17; j <= 17; j++) {
        const ring = Math.abs(Math.hypot(i, j) - 12)
        const cross = Math.min(Math.abs(i), Math.abs(j))
        if (ring <= 3 || cross <= 2) pixel(x + i, y + j, ring <= 1.5 || cross <= 1 ? red : white)
      }
    }
  }
  if (kind !== 'rect') marker(a)
  if (kind === 'point') return
  const { x, y } = a, { x: u, y: v } = b
  for (const [radius, color] of [[2, white], [1, red]]) {
    if (kind === 'rect') {
      line(x, y, u, y, radius, color)
      line(u, y, u, v, radius, color)
      line(u, v, x, v, radius, color)
      line(x, v, x, y, radius, color)
    } else {
      line(x, y, u, v, radius, color)
      const angle = Math.atan2(v - y, u - x)
      for (const t of [angle - 0.55, angle + 0.55]) line(u, v, u - 15 * Math.cos(t), v - 15 * Math.sin(t), radius, color)
    }
  }
}

function enlarge(image, crop) {
  const width = crop.width * 3, height = crop.height * 3
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const row = (crop.top + Math.floor(y / 3)) * image.width + crop.left
    for (let x = 0; x < width; x++) {
      const i = (row + Math.floor(x / 3)) * 4
      data.set(image.data.subarray(i, i + 4), (y * width + x) * 4)
    }
  }
  return encodePng({ width, height, data })
}

export function annotateVisual(frame, action) {
  const { result, target, crop, finish } = annotationPlan(frame, action)
  if (!target) return result
  try {
    const image = decodePng(frame.data)
    if (image.width !== frame.width || image.height !== frame.height) throw new Error('Image size mismatch')
    // 从原图裁切，避免准星盖住放大后要核对的文字。
    const zoom = crop && enlarge(image, crop)
    markTarget(image, target)
    return finish(encodePng(image), zoom)
  } catch {
    result.annotationSkippedReason = frame.language === 'en'
      ? 'Could not mark this image. Refer to the original and target description.'
      : '此图无法标注，请对照原图和目标说明。'
    return result
  }
}
