import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import React, { act } from 'react'
import { ApprovalDock } from '../src/client/approval-card.js'
import { RecordsView } from '../src/client/records-view.js'
import { translator } from '../src/client/i18n.js'
import { styles } from '../src/client/styles.js'

const window = new Window({ width: 420, height: 820 })
const { document } = window
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
after(() => window.close())

const action = { tool: 'cua', summary: '点击保存', params: '{"method":"click","params":{"x":12,"y":25}}' }
const item = {
  sessionId: 'root', rootSessionId: 'root', approvalId: 'review', category: 'visual', allowScope: 'batch',
  stage: 'manual', remainingSec: 180, extendSec: 60, answerable: true, action, model: 'p/v', modelName: 'Vision',
  rationale: '尚未确认保存位置。', nextStep: '请先核对路径。', visual: { usedImages: true, anchor: '编辑器 · 保存 (12, 25)' },
  visualPreview: ['original', 'annotated', 'crop'].map(variant => ({ variant, width: 1, height: 1, label: variant })),
}
const image = {
  mediaType: 'image/png', width: 1, height: 1, label: 'Preview',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}
const record = {
  ...item, stage: undefined, sessionId: 'child', modelSource: 'visual', summary: action.summary, tool: action.tool,
  capture: 'full', decision: 'rejected', source: 'model', createdAt: 1, usage: {}, calls: 1,
  durationMs: 2000, reviewMs: 2000, queueMs: 0, manualMs: 0,
}
const click = node => act(async () => node.click())

async function mount(t, Component, row, language = 'zh', read = () => image) {
  const calls = [], answers = []
  const rpc = {
    getPending: async () => ({ items: [row] }),
    answerPending: async args => { answers.push(args); return { ok: true } },
    listRecords: async () => ({ items: [row], counts: { all: 1, rejected: 1, manual: 0 } }),
    getRecord: async () => row,
    getVisualPreview: async args => { calls.push(args); return read(args) },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  t.after(async () => {
    await act(() => root.unmount())
    container.remove()
  })
  await act(async () => root.render(React.createElement(Component, {
    bridge: { rpc }, sessionId: 'root', t: translator(language),
  })))
  const find = selector => container.querySelector(selector)
  const button = label => [...container.querySelectorAll('button')].find(node => node.textContent === label)
  return { container, find, button, calls, answers }
}

test('manual cards can use half the viewport while ongoing reviews retain the host limit', async t => {
  const sheet = document.head.appendChild(document.createElement('style'))
  sheet.textContent = styles
  t.after(() => sheet.remove())
  const visual = await mount(t, ApprovalDock, item)
  const ordinary = await mount(t, ApprovalDock, { ...item, category: 'sandbox', visualPreview: undefined })
  const reviewing = await mount(t, ApprovalDock, { ...item, stage: 'reviewing' })
  const limit = view => window.getComputedStyle(view.find('.afm-dock')).maxHeight
  assert.equal(limit(visual), '50dvh')
  assert.equal(limit(ordinary), limit(visual))
  assert.notEqual(limit(reviewing), limit(visual))
})

test('manual review shows the AI advice first, previews the marked target and enlarges without deciding', async t => {
  const { container, find, button, calls, answers } = await mount(t, ApprovalDock, item)
  const text = container.textContent
  assert.ok(text.indexOf(item.rationale) < text.indexOf(item.visual.anchor))
  assert.ok(text.includes(item.nextStep) && text.includes(item.visual.anchor))
  assert.equal(find('.afm-keys').textContent, 'Esc 拒绝 · Enter 允许本批')
  assert.ok(button('暂停') && button('允许本批'))
  assert.deepEqual(calls, [{ sessionId: 'root', approvalId: 'review', variant: 'annotated' }])
  await click(button('原图'))
  await click(button('局部放大'))
  assert.deepEqual(calls.map(c => c.variant), ['annotated', 'original', 'crop'])
  assert.equal(find('.afm-visual-thumb img').alt, '局部放大')
  await click(find('.afm-visual-thumb'))
  assert.ok(find('dialog').open)
  await click(button('关闭'))
  assert.equal(find('dialog').open, false)
  assert.deepEqual(answers, [])
  await click(button('允许本批'))
  assert.deepEqual(answers, [{ sessionId: 'root', approvalId: 'review', decision: 'allowed-once' }])
})

test('manual session access uses the real scope and needs no screenshot', async t => {
  const { button, calls, find } = await mount(t, ApprovalDock, {
    ...item, allowScope: 'session', visual: { usedImages: false }, visualPreview: undefined,
  })
  assert.ok(button('允许本会话'))
  assert.match(find('.afm-keys').textContent, /允许本会话/)
  assert.equal(find('img'), null)
  assert.equal(calls.length, 0)
})

test('an unmarked image keeps its target description and does not offer missing variants', async t => {
  const { container, find, calls } = await mount(t, ApprovalDock, {
    ...item, visual: { ...item.visual, annotationSkippedReason: '此图无法标注，请对照原图和目标说明。' },
    visualPreview: [item.visualPreview[0]],
  })
  assert.match(container.textContent, /此图无法标注/)
  assert.ok(container.textContent.includes(item.visual.anchor))
  assert.equal(find('.afm-visual-tabs'), null)
  assert.equal(calls[0].variant, 'original')
})

test('the per-action card lets users retry an unavailable image and decide independently', async t => {
  let failed = false
  const { button, find, calls } = await mount(t, ApprovalDock, { ...item, allowScope: 'once' }, 'en', () => {
    if (!failed) { failed = true; throw new Error('unavailable') }
    return image
  })
  assert.ok(button('Allow once'))
  assert.equal(find('.afm-visual-thumb'), null)
  await click(button('Retry'))
  assert.ok(find('.afm-visual-thumb'))
  assert.equal(calls.length, 2)
})

test('a full delegated review loads images only on expand using the root session and cancels stale results', async t => {
  const first = Promise.withResolvers()
  const { container, find, button, calls } = await mount(t, RecordsView, record, 'en',
    ({ variant }) => variant === 'annotated' ? first.promise : image)
  assert.match(container.textContent, /Visual review · Batch/)
  assert.equal(calls.length, 0)
  await click(find('.afm-record-head'))
  assert.deepEqual(calls, [{ sessionId: 'root', approvalId: 'review', variant: 'annotated' }])
  await click(button('Original'))
  await act(async () => first.reject(new Error('stale')))
  assert.equal(find('.afm-visual-thumb img').alt, 'Original')
  await click(find('.afm-record-head'))
  assert.equal(find('img'), null)
})

for (const capture of ['full', 'summary', 'off']) {
  test('records without saved images render only the appropriate text for ' + capture, async t => {
    const { container, find, calls } = await mount(t, RecordsView, {
      ...record, capture, allowScope: 'session', visual: { ...item.visual, usedImages: capture !== 'full' },
      visualPreview: undefined,
    })
    assert.match(container.textContent, /视觉审批 · 本会话/)
    await click(find('.afm-record-head'))
    assert.equal(container.textContent.includes('本次审批未附截图'), capture === 'full')
    assert.ok(container.textContent.includes(item.visual.anchor))
    assert.equal(find('.afm-visual-thumb'), null)
    assert.equal(calls.length, 0)
  })
}
