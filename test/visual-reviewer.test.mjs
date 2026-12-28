import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewPrompt } from '../src/core/prompt.js'
import { review } from '../src/core/reviewer.js'
import { createTools } from '../src/core/tools.js'

const frame = { data: Uint8Array.of(11, 22), width: 150, height: 70, mediaType: 'image/webp' }
const crop = { x0: -12, y0: 1, x1: 200, y1: 8 }
const region = { x0: 0, y0: 1, x1: 150, y1: 8 }
const png = { data: Uint8Array.of(137, 80, 78, 71), mediaType: 'image/png' }
const attachment = { attachmentId: 'cropped', mediaType: 'image/png' }
const verdict = { decision: 'allow', risk: 'low', authorization: 'explicit', rationale: '目标窗口与请求一致。' }
const final = { text: JSON.stringify(verdict) }

function fixture(overrides = {}) {
  const controller = new AbortController()
  const { signal } = controller
  const calls = [], saved = []
  const visual = {
    frame,
    async inspect({ image, op }, current) {
      assert.equal(image, frame.data)
      assert.equal(current, signal)
      calls.push(op)
      return op.kind === 'crop' ? { kind: 'crop', ...png } : { kind: 'measure', result: { value: 42 } }
    },
    async saveImage(image, current) {
      assert.equal(current, signal)
      saved.push(image)
      return attachment
    },
    ...overrides,
  }
  const tools = createTools({ visual, signal })
  const stats = { calls: 0, toolCalls: 0, usage: {} }
  const variants = ['original', 'annotated', 'crop']
  const images = variants.map(attachmentId => ({ attachmentId }))
  const run = call => review({
    prepared: { call }, visual: { kind: 'batch', variants }, context: '目标窗口及操作', images, tools, stats, language: 'zh', signal,
  })
  return { tools, calls, saved, controller, stats, images, run }
}

test('视觉提示分别说明四种授权范围，不引入沙箱解释器规则', () => {
  for (const [kind, label] of Object.entries({
    'cua-app-access': '应用访问授权', 'cua-system-input': '系统键鼠授权', batch: '批次操作', once: '单次操作',
  })) {
    const prompt = reviewPrompt('en', { kind })
    assert.ok(prompt.includes(label))
    assert.match(prompt, /in English/)
    assert.doesNotMatch(prompt, /PowerShell|\$HOME|重定向/)
    assert.match(prompt, kind.startsWith('cua-') ? /本会话.*[\s\S]*无需截图/ : /窗口和控件.*原图.*标点图.*局部放大图/)
    if (kind.startsWith('cua-')) {
      assert.match(prompt, /问题、摘要和申请理由.*不能当作用户的回答/)
      assert.match(prompt, /只要求文字回复、禁止操作.*必须拒绝/)
    }
  }
})

test('固定帧裁切使用左闭右开矩形，限制在原图范围内，支持原尺寸和默认四倍放大', async () => {
  const { tools, calls, saved } = fixture()
  assert.deepEqual(tools.definitions.map(x => x.name),
    ['read_file', 'list_dir', 'search_text', 'read_history', 'visual_crop', 'visual_measure'])
  for (const scale of [undefined, 1, 8]) {
    const result = await tools.execute('visual_crop', scale ? { ...crop, scale } : crop)
    const op = { kind: 'crop', rect: region, scale: scale ?? 4 }
    assert.deepEqual(calls.at(-1), op)
    assert.deepEqual(JSON.parse(result.content), op)
    assert.deepEqual(result.images, [attachment])
    assert.deepEqual(saved.at(-1), png)
  }
})

test('四种测量只返回 JSON，原图数据和附件不进入文字结果', async () => {
  const { tools, calls, saved } = fixture()
  for (const measure of [{ kind: 'sample', point: [2, 3] }, { kind: 'luma' }, { kind: 'contrast', region },
    { kind: 'dominant_colors', region, maxColors: 4 }]) {
    const result = await tools.execute('visual_measure', measure)
    assert.deepEqual(JSON.parse(result), { value: 42 })
    assert.deepEqual(calls.at(-1), { kind: 'measure', measure })
  }
  assert.equal(saved.length, 0)
})

test('未提供固定帧时只开放标准工具，额外字段及非法操作不传给图像服务', async () => {
  const { tools, calls } = fixture()
  for (const frame of [undefined, { data: new Uint8Array() }]) {
    const { tools } = fixture({ frame })
    assert.equal(tools.definitions.length, 4)
    assert.match(await tools.execute('visual_crop', crop), /Unknown tool/)
  }
  for (const name of ['vw_inspect', 'vw_render', 'visual_click']) assert.match(await tools.execute(name, {}), /Unknown tool/)
  for (const key of ['path', 'sessionId', 'hwnd', 'image', 'op']) {
    const extra = { [key]: 'other' }
    assert.match(await tools.execute('visual_crop', { ...crop, ...extra }), /Skipped/)
    assert.match(await tools.execute('visual_measure', { kind: 'luma', ...extra }), /Skipped/)
    assert.match(await tools.execute('visual_measure', { kind: 'luma', region: { ...region, ...extra } }), /Skipped/)
  }
  for (const bad of [{ scale: 0 }, { scale: 9 }, { scale: 1.5 }, { x1: -1 }, { y0: 90 }, { y0: '1' }]) {
    assert.match(await tools.execute('visual_crop', { ...crop, ...bad }), /Skipped/)
  }
  for (const args of [{ kind: 'sample' }, { kind: 'other' }, { kind: 'contrast', point: [1, 1] },
    { kind: 'sample', point: [1, 1], region }, { kind: 'luma', maxColors: 4 }]) {
    assert.match(await tools.execute('visual_measure', args), /Skipped/)
  }
  assert.deepEqual(calls, [])
})

const read = { id: 'history', name: 'read_history', args: {} }
const zoom = { id: 'crop', name: 'visual_crop', args: crop }
const measure = { id: 'measure', name: 'visual_measure', args: { kind: 'luma' } }
const ask = (...toolCalls) => ({ text: '', toolCalls })

test('两轮补充看图和八轮常规调查分别计数，同轮多次调用只占一轮', async () => {
  for (const visualFirst of [true, false]) {
    const { run, calls, stats, images } = fixture()
    const extra = [ask(zoom, measure), ask(measure)]
    const standard = Array.from({ length: 8 }, () => ask(read))
    const rounds = visualFirst ? [...extra, ...standard] : [...standard, ...extra]
    const result = await run(({ messages, tools }) => {
      const n = stats.calls - 1
      assert.deepEqual(messages[0].images, images)
      assert.match(messages[0].content, /原图、标点图、局部放大图/)
      if (n === (visualFirst ? 1 : 9)) {
        assert.deepEqual(messages.at(-2).images, [attachment])
        assert.equal(messages.at(-2).toolCallId, 'crop')
        assert.deepEqual(JSON.parse(messages.at(-1).content), { value: 42 })
      }
      if (visualFirst && n === 2) assert.equal(tools.filter(t => !t.name.startsWith('visual_')).length, 4)
      if (!visualFirst && n === 8) assert.deepEqual(tools.map(t => t.name), ['visual_crop', 'visual_measure'])
      if (n === 10) assert.deepEqual(tools, [])
      return rounds[n] ?? final
    })
    assert.deepEqual(result, verdict)
    assert.equal(stats.toolCalls, 11)
    assert.deepEqual(stats.toolNames, visualFirst
      ? ['visual_crop', 'visual_measure', 'read_history'] : ['read_history', 'visual_crop', 'visual_measure'])
    assert.equal(calls.length, 3)
    assert.doesNotMatch(stats.input, /attachmentId/)
  }
})

test('混合调查和插话重审共用两轮看图预算，模型自行发起第三轮也无法执行', async () => {
  const { run, calls, stats } = fixture()
  await run(() => stats.calls === 1 ? ask(read, measure) : final)
  await assert.rejects(run(({ tools }) => {
    if (stats.calls === 4) assert.deepEqual(tools.map(t => t.name), ['read_file', 'list_dir', 'search_text', 'read_history'])
    return ask(zoom)
  }), /结论/)
  assert.equal(calls.length, 2)
})

test('取消不等待图像服务或附件保存，迟到的裁切结果不会触发保存', { timeout: 1500 }, async () => {
  for (const stage of ['inspect', 'saveImage']) {
    const started = Promise.withResolvers(), blocked = Promise.withResolvers()
    const { tools, controller, saved } = fixture({ [stage]: () => { started.resolve(); return blocked.promise } })
    const pending = tools.execute('visual_crop', crop)
    await started.promise
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    blocked.resolve({ kind: 'crop', ...png })
    await assert.rejects(tools.execute('visual_crop', crop), { name: 'AbortError' })
    assert.deepEqual(saved, [])
  }
})
