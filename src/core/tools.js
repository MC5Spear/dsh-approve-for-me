import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { denialLabel } from './context-builder.js'
import { inspectFrame, visualDefinitions } from './visual-tools.js'

const pageSize = 32 * 1024
const text = { type: 'string', minLength: 1 }
const index = { type: 'integer', minimum: 0 }
const unc = /^[\\/]{2}/

function tool(name, description, properties, ...required) {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } }
}

const definitions = [
  tool('read_file', 'Read up to 32 KiB of UTF-8 text. To continue, pass the next byte offset.',
    { path: text, offset: index }, 'path'),
  tool('list_dir', 'List up to 200 immediate entries. A trailing / indicates a directory.',
    { path: text }, 'path'),
  tool('search_text', 'Find literal text in the first 32 KiB of up to 200 files under a directory. Returns up to 100 matches.',
    { path: text, query: text }, 'path', 'query'),
  tool('read_history', 'Read omitted events and other agents’ reports. Omit sessionId to list available sessions. With sessionId, read the latest events or go back or forward from an inclusive sequence number.',
    { sessionId: text, seq: index, direction: { enum: ['before', 'after'], type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 40 } }),
]

// Windows 上 statfs.type 可能始终为 0。检查映射的主目录及系统返回的盘根路径。
async function mapped(root) {
  const { HOMESHARE, HOMEDRIVE } = process.env
  if (HOMESHARE && root.slice(0, 2).toUpperCase() === HOMEDRIVE?.toUpperCase()) return true
  return unc.test(await fs.realpath(root))
}

function pathReader(cwd, allowShareReads) {
  const drives = new Map()
  return async (input, signal) => {
    if (typeof input !== 'string' || !input) throw new Error('Specify a path.')
    const file = path.resolve(cwd, input)
    const { root } = path.parse(file)
    if (!allowShareReads) {
      if (unc.test(input) || unc.test(file)) throw new Error('Shared paths are disabled.')
      if (/^[A-Z]:\\$/i.test(root)) {
        if (!drives.has(root)) drives.set(root, mapped(root))
        if (await drives.get(root)) throw new Error('Shared drives are disabled.')
      }
    }
    // 只检查末级文件会漏掉父目录中的符号链接和 Windows 目录联接。
    let current = root
    for (const segment of file.slice(root.length).split(path.sep)) {
      signal.throwIfAborted()
      current = path.join(current, segment)
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic links are skipped.')
    }
    return file
  }
}

async function readPage(file, offset, signal) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid byte offset.')
  const stats = await fs.lstat(file)
  if (!stats.isFile()) throw new Error('Specify a regular file.')
  signal.throwIfAborted()
  const handle = await fs.open(file, 'r')
  try {
    signal.throwIfAborted()
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(pageSize), 0, pageSize, offset)
    const data = buffer.subarray(0, bytesRead)
    if (data.includes(0)) throw new Error('Binary files are skipped.')
    const more = bytesRead > 0 && offset + bytesRead < stats.size
    const decoder = new StringDecoder('utf8')
    const content = more ? decoder.write(data) : decoder.end(data)
    return { content, next: more ? offset + Buffer.byteLength(content) : null }
  } finally {
    await handle.close()
  }
}

async function list(dir, signal) {
  const entries = []
  for await (const item of await fs.opendir(dir)) {
    signal.throwIfAborted()
    if (!item.isSymbolicLink()) entries.push(item.name + (item.isDirectory() ? '/' : ''))
    if (entries.length === 200) break
  }
  return entries.join('\n')
}

async function search(dir, query, signal) {
  if (typeof query !== 'string' || !query) throw new Error('Specify a literal search string.')
  const dirs = [dir], matches = []
  let files = 0, entries = 0
  while (dirs.length) {
    signal.throwIfAborted()
    const current = dirs.shift()
    for await (const item of await fs.opendir(current)) {
      signal.throwIfAborted()
      if (++entries > 1000 || files >= 200) return [...matches, '[Search limit reached]'].join('\n')
      const file = path.join(current, item.name)
      if (item.isDirectory()) dirs.push(file)
      if (!item.isFile()) continue
      files++
      const page = await readPage(file, 0, signal).catch(() => null)
      signal.throwIfAborted()
      if (!page) continue
      for (const [n, line] of page.content.split(/\r?\n/).entries()) {
        const pos = line.indexOf(query)
        if (pos < 0) continue
        matches.push(path.relative(dir, file) + ':' + (n + 1) + ': ' + line.slice(Math.max(0, pos - 80), pos + 160))
        if (matches.length === 100) return matches.join('\n')
      }
    }
  }
  return matches.join('\n')
}

function readHistory(history, sources, { sessionId, seq, direction = 'before', limit = 20 }) {
  // 某层会话的记录可能已全部省略，模型仍需知道可查询的会话编号。
  if (sessionId == null) return [...new Set(history.map(row => row.sessionId))].join('\n')
  const before = direction === 'before'
  const rows = history.filter(e => e.sessionId === sessionId &&
    (seq == null || (before ? e.seq <= seq : e.seq >= seq)))
  const count = Math.min(40, Math.max(1, Number.isInteger(limit) ? limit : 20))
  const window = before ? rows.slice(-count) : rows.slice(0, count)
  const size = Math.floor(pageSize / window.length)
  return window.map(row => {
    const { seq, kind, text } = row
    const label = kind === 'denial' ? `[${denialLabel(row, sources)}] ` : ''
    const body = text.length > size ? text.slice(0, size / 2) + ' … ' + text.slice(-size / 2) : text
    return '[' + seq + ' ' + kind + '] ' + label + body
  }).join('\n')
}

export function createTools({ cwd, allowShareReads = false, history = [], sources = new Map(), signal = new AbortController().signal, visual }) {
  const checkPath = pathReader(cwd, allowShareReads)
  const canInspect = visual?.frame?.data instanceof Uint8Array && visual.frame.data.length && visual.inspect && visual.saveImage
  async function run(name, args, active) {
    active.throwIfAborted()
    if (canInspect && visualDefinitions.some(tool => tool.name === name)) return inspectFrame(visual, name, args, active)
    if (name === 'read_history') return readHistory(history, sources, args)
    if (!definitions.some(tool => tool.name === name)) throw new Error('Unknown tool.')
    const file = await checkPath(args.path, active)
    active.throwIfAborted()
    if (name === 'list_dir') return list(file, active)
    if (name === 'search_text') return search(file, args.query, active)
    const { content, next } = await readPage(file, args.offset ?? 0, active)
    return next == null ? content : content + '\n[Next byte offset: ' + next + ']'
  }
  async function execute(name, args) {
    const active = name === 'search_text' ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal
    const stopped = Promise.withResolvers()
    const cancel = () => stopped.reject(active.reason)
    active.addEventListener('abort', cancel, { once: true })
    try {
      return await Promise.race([run(name, args, active), stopped.promise])
    } catch (error) {
      signal.throwIfAborted()
      return 'Skipped: ' + (active.aborted ? 'Search timed out.' : error.code || error.message)
    } finally {
      active.removeEventListener('abort', cancel)
    }
  }
  return { definitions: canInspect ? [...definitions, ...visualDefinitions] : definitions, execute }
}
