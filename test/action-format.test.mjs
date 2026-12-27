import assert from 'node:assert/strict'
import test from 'node:test'
import { formatAction } from '../src/core/action-format.js'

test('file actions name the file in the summary and keep the full path and contents', () => {
  const args = { file_path: 'docs/notes.md', content: 'first line\nsecond line' }
  const action = formatAction({ tool: 'write', args, language: 'zh', justification: '更新说明' })
  assert.equal(action.summary, '写入 notes.md')
  assert.equal(action.justification, '更新说明')
  assert.deepEqual(action.targetPaths, [args.file_path])
  assert.deepEqual(JSON.parse(action.params), args)
  const edit = formatAction({ tool: 'edit', language: 'en', args: { path: 'docs\\guide.txt' } })
  assert.equal(edit.summary, 'Edit guide.txt')
  assert.deepEqual(edit.targetPaths, ['docs\\guide.txt'])
})

test('patch summaries keep file names in patch order without quoting the diff', () => {
  const patch = [
    '*** Begin Patch', '*** Update File: docs/first.md', '@@', '-before', '+after',
    '*** Add File: docs/new file.md', '+new', '*** End Patch',
  ].join('\r\n')
  const action = formatAction({ tool: 'apply_patch', args: { patch }, language: 'en' })
  assert.equal(action.summary, 'Apply patch to first.md, new file.md')
  assert.deepEqual(action.targetPaths, ['docs/first.md', 'docs/new file.md'])
  assert.deepEqual(JSON.parse(action.params), { patch })
})

test('other tools fall back to the reason, path, description or tool name without dumping arguments', () => {
  const tools = { tool: 'custom', args: { path: 'docs/guide.md', content: 'large text' } }
  assert.equal(formatAction({ ...tools, justification: 'Check\n  the guide' }).summary, 'Check the guide')
  assert.equal(formatAction(tools).summary, 'docs/guide.md')
  assert.equal(formatAction({ tool: 'create_task', args: { description: 'Check docs' } }).summary, 'Check docs')
  assert.equal(formatAction({ tool: 'custom', args: { data: 'x'.repeat(800) } }).summary, 'custom')
  const shell = formatAction({ tool: 'bash', args: { command: 'cat  file', path: 'other' } })
  assert.equal(shell.summary, 'cat file')
  assert.equal(shell.targetPaths, undefined)
  assert.deepEqual(JSON.parse(shell.params), { path: 'other' })
})
