import { z } from 'zod/v4'

const rect = z.strictObject({ x0: z.int(), y0: z.int(), x1: z.int(), y1: z.int() })
const schemas = {
  visual_crop: rect.extend({ scale: z.int().min(1).max(8).optional() }),
  visual_measure: z.strictObject({
    kind: z.enum(['sample', 'luma', 'contrast', 'dominant_colors']),
    point: z.array(z.int()).length(2).optional(),
    region: rect.optional(),
    maxColors: z.int().positive().optional(),
  }),
}
const descriptions = {
  visual_crop: 'Crop the original screenshot in pixels, excluding x1 and y1. Scale defaults to 4, use 1 for original size.',
  visual_measure: 'Measure the original screenshot. Use point [x,y] for sample. Other kinds accept an optional region (exclusive x1,y1). Only dominant_colors accepts maxColors.',
}

export const visualDefinitions = Object.entries(schemas).map(([name, schema]) => {
  const { $schema, ...parameters } = z.toJSONSchema(schema)
  return { name, description: descriptions[name], parameters }
})

function operation(name, args, frame) {
  const parsed = schemas[name].safeParse(args)
  if (!parsed.success) throw new Error('Invalid image tool arguments.')
  if (name === 'visual_crop') {
    const { x0, x1, y0, y1, scale = 4 } = parsed.data
    const rect = { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(frame.width, x1), y1: Math.min(frame.height, y1) }
    if (rect.x0 >= rect.x1 || rect.y0 >= rect.y1) throw new Error('Crop does not intersect the screenshot.')
    return { kind: 'crop', rect, scale }
  }
  const { kind, point, region, maxColors } = parsed.data
  if ((kind === 'sample') !== !!point || (point && region) || (maxColors && kind !== 'dominant_colors')) {
    throw new Error('Invalid measurement arguments.')
  }
  return { kind: 'measure', measure: parsed.data }
}

export async function inspectFrame({ frame, inspect, saveImage }, name, args, signal) {
  const op = operation(name, args, frame)
  const reply = await inspect({ image: frame.data, op }, signal)
  signal.throwIfAborted()
  if (op.kind === 'crop') {
    const { data, mediaType } = reply
    if (reply.kind !== 'crop' || mediaType !== 'image/png' || !(data instanceof Uint8Array) || !data.length) {
      throw new Error('Invalid crop result.')
    }
    const attachment = await saveImage({ data, mediaType }, signal)
    signal.throwIfAborted()
    return { content: JSON.stringify(op), images: [attachment] }
  }
  const { result } = reply
  if (reply.kind !== 'measure' || !result || Object.getPrototypeOf(result) !== Object.prototype) {
    throw new Error('Invalid measurement result.')
  }
  const text = JSON.stringify(result)
  if (text.length > 32 * 1024) throw new Error('Measurement result is too large.')
  return text
}
