import test from 'node:test'
import assert from 'node:assert/strict'
import { annotateVisual, decodePng, encodePng, screenshotPoint } from '../src/core/visual-annotate.js'
import { annotateImage } from '../src/host/image-annotate.js'

const width = 240, height = 160
const pixels = Buffer.alloc(width * height * 4)
for (let i = 0; i < width * height; i++) pixels.set([i % width, Math.floor(i / width), 76, 255], i * 4)
const frame = {
  data: encodePng({ data: pixels, width, height }), mediaType: 'image/png', width, height,
  bounds: { x: -900, y: 200, width: 120, height: 80 }, appName: 'Editor', windowId: '42', title: 'Notes',
}
const red = [238, 20, 33, 255]
const click = { method: 'click', params: { x: 120, y: 80 } }
const variants = result => result.images.map(image => image.variant)
function pixel(image, x, y) {
  const i = (y * image.width + x) * 4
  return [...image.data.subarray(i, i + 4)]
}

test('RGBA PNG round-trip preserves pixels and an independent filtered RGB PNG decodes correctly', () => {
  assert.deepEqual(decodePng(new Uint8Array(frame.data)), { data: pixels, width, height })
  const rgb = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAJklEQVQImWNkYOXixwZYKioqsEowfvj6C7tERm4RdokHT19hlQAAWBUOfEEkvHwAAAAASUVORK5CYII=', 'base64')
  const image = decodePng(rgb)
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(pixel(image, i % 8, Math.floor(i / 8)), [i * 15 % 256, (i * 15 + 5) % 256, (i * 15 + 10) % 256, 255])
  }
  rgb[60] ^= 1
  assert.throws(() => decodePng(rgb))
})

test('pixel positions are 1:1, thousandths are clamped in native window units before scaling', () => {
  assert.deepEqual(screenshotPoint(frame, 175.5, 120), { x: 175.5, y: 120 })
  assert.deepEqual(screenshotPoint(frame, 500, 250, true), { x: 120, y: 40 })
  assert.deepEqual(screenshotPoint(frame, 999, 999, true), { x: 238, y: 158 })
  const large = { ...frame, bounds: { width: 1920, height: 1280 } }
  const edge = screenshotPoint(large, 999, 999, true)
  assert.ok(Math.abs(edge.x - 239.76) < 1e-10 && Math.abs(edge.y - 159.84) < 1e-10)
  for (const args of [[240, 1], [0, 160], [-1, 0], [0, 1000, true], [0.2, 1, true]]) {
    assert.equal(screenshotPoint(frame, ...args), undefined)
  }
  assert.equal(screenshotPoint({ ...frame, bounds: undefined }, 500, 500, true), undefined)
})

test('core and host make a high-contrast marker and a nearest-neighbour crop from the unmarked original', async () => {
  for (const annotate of [annotateVisual, annotateImage]) {
    const result = await annotate(frame, click)
    assert.deepEqual(variants(result), ['original', 'annotated', 'crop'])
    assert.equal(result.images[0].data, frame.data)
    assert.match(result.anchor, /Editor.*Notes.*42.*240×160.*\(120, 80\)/)
    const marked = decodePng(result.images[1].data)
    assert.deepEqual(pixel(marked, 120, 80), red)
    assert.deepEqual(pixel(marked, 129, 88), red)
    assert.deepEqual(pixel(marked, 130, 90), [255, 255, 255, 255])
    assert.deepEqual(pixel(marked, 150, 99), [150, 99, 76, 255])
    const zoom = decodePng(result.images[2].data)
    assert.deepEqual([zoom.width, zoom.height], [480, 312])
    assert.deepEqual(pixel(zoom, 240, 156), [120, 80, 76, 255])
    assert.deepEqual(pixel(zoom, 242, 158), [120, 80, 76, 255])
    assert.deepEqual(pixel(zoom, 243, 156), [121, 80, 76, 255])
  }
  assert.deepEqual(decodePng(frame.data).data, pixels)
})

test('small rectangles add a close-up, large rectangles only get an outline, and drags show the path and direction', () => {
  const box = annotateVisual(frame, { params: { rect: { x: 10, y: 10, width: 31, height: 31 } } })
  assert.equal(box.images.length, 3)
  const marked = decodePng(box.images[1].data)
  assert.deepEqual(pixel(marked, 40, 25), red)
  assert.deepEqual(pixel(marked, 25, 25), [25, 25, 76, 255])
  const large = annotateVisual(frame, { params: { region: { x0: 0, y0: 0, x1: width, y1: height } } })
  assert.deepEqual(variants(large), ['original', 'annotated'])
  const drag = annotateVisual(frame, { method: 'drag', params: {
    fromX: 250, fromY: 500, toX: 750, toY: 500, normalized: true,
  } })
  assert.match(drag.anchor, /\(60, 80\) → \(180, 80\)/)
  const arrow = decodePng(drag.images[1].data)
  for (const [x, y] of [[60, 80], [120, 80], [180, 80], [167, 72], [167, 88]]) assert.deepEqual(pixel(arrow, x, y), red)
})

test('element references and relative moves are described without guessing screen positions', () => {
  const state = { ...frame, snapshotId: 's', tree: '[123] Delete\n[12] Save' }
  const action = { method: 'invoke', params: { snapshotId: 's', elementId: '12' } }
  const result = annotateVisual(state, action)
  assert.deepEqual(variants(result), ['original'])
  assert.match(result.anchor, /Save/)
  assert.doesNotMatch(result.anchor, /Delete/)
  assert.doesNotMatch(annotateVisual({ ...state, snapshotId: 'older' }, action).anchor, /Save/)
  const relative = annotateVisual(frame, { method: 'mouseMove', params: { x: -10, y: 2, moveBy: true } })
  assert.match(relative.anchor, /相对移动 \(-10, 2\)/)
  assert.deepEqual(variants(relative), ['original'])
})

test('unsupported encodings, wrong dimensions and invalid coordinates preserve only original evidence', () => {
  for (const source of [
    { ...frame, mediaType: 'image/jpeg', data: Uint8Array.of(255, 216, 255, 217) },
    { ...frame, mediaType: 'image/webp', data: Buffer.from('UklGRigAAABXRUJQVlA4TBsAAAAv78AnAAdQkMIUsP8BBWkbMPUvfzei/8n91y8A', 'base64') },
    { ...frame, height: height + 1 }, { ...frame, width: 100 },
  ]) {
    const result = annotateVisual(source, click)
    assert.deepEqual(variants(result), ['original'])
    assert.equal(result.images[0].data, source.data)
    assert.match(result.anchor, /Notes/)
    assert.ok(result.annotationSkippedReason)
  }
})
