import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createTools } from '../src/core/tools.js'

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(process.cwd(), '.tools-test-'))
  t.after(() => fs.rm(cwd, { force: true, recursive: true }))
  return cwd
}

test('file pages respect the byte budget and preserve multibyte characters at the boundary', async t => {
  const cwd = await fixture(t)
  const data = 'a'.repeat(32767) + '清理'
  await fs.writeFile(path.join(cwd, 'info.txt'), data)
  const { definitions, execute } = createTools({ cwd })
  assert.deepEqual(definitions.map(t => t.name), ['read_file', 'list_dir', 'search_text', 'read_history'])
  const first = await execute('read_file', { path: 'info.txt' })
  assert.equal(first, 'a'.repeat(32767) + '\n[Next byte offset: 32767]')
  assert.equal(await execute('read_file', { path: 'info.txt', offset: 32767 }), '清理')
  assert.equal(await fs.readFile(path.join(cwd, 'info.txt'), 'utf8'), data)
})

test('neither direct reads nor recursive searches follow linked directories', async t => {
  const root = await fixture(t)
  const cwd = path.join(root, 'project'), other = path.join(root, 'other')
  await fs.mkdir(cwd)
  await fs.mkdir(other)
  await fs.writeFile(path.join(other, 'outside'), 'find outside')
  await fs.symlink(other, path.join(cwd, 'link'), 'junction')
  await fs.writeFile(path.join(cwd, 'inside'), 'one\nfind inside')
  const { execute } = createTools({ cwd })
  assert.match(await execute('read_file', { path: 'link/outside' }), /Symbolic links/)
  assert.match(await execute('list_dir', { path: 'link' }), /Symbolic links/)
  assert.equal(await execute('list_dir', { path: '.' }), 'inside')
  assert.equal(await execute('search_text', { path: '.', query: 'find' }), 'inside:2: find inside')
  assert.match(await createTools({ cwd, allowShareReads: true }).execute('read_file', { path: 'link/outside' }), /Symbolic links/)
})

test('search treats the query literally and stops after 100 matches', async t => {
  const cwd = await fixture(t)
  await fs.writeFile(path.join(cwd, 'notes'), 'unrelated\n' + '[a]*\n'.repeat(120))
  const { execute } = createTools({ cwd })
  const matches = (await execute('search_text', { path: '.', query: '[a]*' })).split('\n')
  assert.equal(matches.length, 100)
  assert.equal(matches[0], 'notes:2: [a]*')
  assert.equal(matches.at(-1), 'notes:101: [a]*')
})

test('UNC forms are rejected before filesystem access, and mapped roots are checked once per review', async t => {
  const cwd = process.cwd()
  const realpath = t.mock.method(fs, 'realpath', async () => '\\\\server\\share\\')
  const lstat = t.mock.method(fs, 'lstat', async () => { throw new Error('local test sentinel') })
  const { execute } = createTools({ cwd })
  for (const p of ['\\\\server\\share\\item', '//server/share/item', '\\\\?\\UNC\\server\\share\\item']) {
    assert.match(await execute('read_file', { path: p }), /Shared paths/)
  }
  assert.equal(realpath.mock.callCount(), 0)
  if (process.platform === 'win32') {
    for (const p of ['a', 'b']) assert.match(await execute('list_dir', { path: p }), /Shared drives/)
    assert.equal(realpath.mock.callCount(), 1)
  }
  assert.equal(lstat.mock.callCount(), 0)
  assert.match(await createTools({ cwd, allowShareReads: true }).execute('list_dir', { path: '//server/share/item' }), /sentinel/)
})

test('history windows stay in the selected session and honor direction and limit', async () => {
  const history = [1, 2, 3].map(seq => ({ seq, sessionId: 'a', kind: 'user', text: 'message ' + seq }))
  history.push({ sessionId: 'b', seq: 2, kind: 'user', text: 'other session' })
  const { execute } = createTools({ history })
  const args = { sessionId: 'a', seq: 2, limit: 2 }
  assert.equal(await execute('read_history', args), '[1 user] message 1\n[2 user] message 2')
  assert.equal(await execute('read_history', { ...args, direction: 'after' }), '[2 user] message 2\n[3 user] message 3')
})

test('abort releases a read even while the filesystem is unresponsive', async t => {
  const controller = new AbortController()
  const stalled = Promise.withResolvers()
  t.mock.method(fs, 'lstat', () => { stalled.resolve(); return new Promise(() => {}) })
  const { execute } = createTools({ cwd: process.cwd(), signal: controller.signal })
  const read = execute('read_file', { path: 'unused' })
  await stalled.promise
  controller.abort()
  await assert.rejects(read, { name: 'AbortError' })
  await assert.rejects(execute('read_history', { sessionId: 'a' }), { name: 'AbortError' })
})
