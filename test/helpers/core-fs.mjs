// test/helpers/core-fs.mjs — 内存版宿主 FileSystem 替身，只实现 ctx.fs 的读取子集与错误码语义。
import path from 'node:path';

class FsError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'FsError';
    this.code = code;
  }
}

export const BINARY = Symbol('binary');

function isText(value) {
  if (value === BINARY) return false;
  return typeof value === 'string';
}

/**
 * 建立内存文件系统。
 * @param {Record<string, string | typeof BINARY | { dir: true }>} files - 以 `/` 分隔的绝对路径为键。
 * @param {{denied?: string[], symlinkDirs?: Record<string, string>}} [options]
 */
export function memFs(files = {}, options = {}) {
  const denied = new Set(options.denied ?? []);
  const symlinkDirs = new Map(Object.entries(options.symlinkDirs ?? {}));
  const calls = { resolve: 0, stat: 0, lstat: 0, readText: 0, readByteRange: 0, listDir: 0 };
  const normalize = (p) => path.posix.normalize(p.replace(/\\/gu, '/')).replace(/\/$/u, '');
  const keyOf = (normalized) => (normalized === '' ? '/' : normalized);
  const lookup = (normalized) => files[keyOf(normalized)];
  const parentOf = (normalized) => keyOf(path.posix.dirname(normalized));
  const exists = (normalized) => lookup(normalized) !== undefined || Object.keys(files).some((key) => key.startsWith(`${keyOf(normalized)}/`));
  const typeOf = (normalized) => {
    const entry = lookup(normalized);
    if (entry !== undefined) return entry?.dir === true ? 'directory' : isText(entry) ? 'file' : 'file';
    return exists(normalized) ? 'directory' : undefined;
  };
  const children = (normalized) => {
    const prefix = `${keyOf(normalized) === '/' ? '' : keyOf(normalized)}/`;
    const seen = new Map();
    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.length === 0) continue;
      const name = rest.split('/')[0];
      const childKey = keyOf(`${keyOf(normalized) === '/' ? '' : keyOf(normalized)}/${name}`);
      seen.set(name, { name, type: typeOf(childKey) === 'directory' ? 'directory' : 'file', size: typeof lookup(childKey) === 'string' ? Buffer.byteLength(lookup(childKey), 'utf8') : lookup(childKey) === BINARY ? 3 : undefined });
    }
    return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  const targetOf = (normalized) => ({ targetKey: `k:${keyOf(normalized)}`, displayPath: keyOf(normalized) });

  const api = {
    calls,
    resolve: async (p, opts = {}) => {
      calls.resolve += 1;
      if (typeof p !== 'string' || p.length === 0) throw new FsError('invalid path', 'FS_IO_ERROR');
      if (denied.has(p)) throw new FsError('denied by host sandbox', 'FS_SANDBOX_DENIED');
      const base = opts.cwd ? opts.cwd.replace(/\\/gu, '/').replace(/^([a-zA-Z]):/u, (_, drive) => `/${drive.toLowerCase()}`) : '/';
      const joined = path.posix.isAbsolute(p.replace(/\\/gu, '/')) ? p.replace(/\\/gu, '/') : path.posix.join(base, p.replace(/\\/gu, '/'));
      return targetOf(normalize(joined));
    },
    processPath: (target) => target.displayPath,
    stat: async (target) => {
      calls.stat += 1;
      const normalized = target.targetKey.slice(2);
      const type = typeOf(normalized);
      if (type === undefined) return undefined;
      const entry = lookup(normalized);
      return { version: `v:${normalized}`, type, size: typeof entry === 'string' ? Buffer.byteLength(entry, 'utf8') : entry === BINARY ? 3 : undefined };
    },
    lstat: async (p, opts = {}) => {
      calls.lstat += 1;
      const target = await api.resolve(p, opts);
      const normalized = target.targetKey.slice(2);
      if (symlinkDirs.has(target.displayPath) || symlinkDirs.has(normalized)) return { version: `v:${normalized}`, type: 'symlink', size: undefined };
      const type = typeOf(normalized);
      if (type === undefined) return undefined;
      const entry = lookup(normalized);
      return { version: `v:${normalized}`, type, size: typeof entry === 'string' ? Buffer.byteLength(entry, 'utf8') : undefined };
    },
    readText: async (target) => {
      calls.readText += 1;
      const normalized = target.targetKey.slice(2);
      const entry = lookup(normalized);
      if (entry === undefined) throw new FsError('not found', 'FS_NOT_FOUND');
      if (entry === BINARY) throw new FsError('not utf-8 text', 'FS_NOT_TEXT');
      if (entry?.dir === true) throw new FsError('is a directory', 'FS_NOT_REGULAR_FILE');
      return entry;
    },
    readByteRange: async (target, range) => {
      calls.readByteRange += 1;
      const entry = lookup(target.targetKey.slice(2));
      if (entry === undefined || typeof entry !== 'string') throw new FsError('not found', 'FS_NOT_FOUND');
      const bytes = Buffer.from(entry, 'utf8').subarray(range.offset, range.offset + range.length);
      return new Uint8Array(bytes);
    },
    listDir: async (target) => {
      calls.listDir += 1;
      const normalized = target.targetKey.slice(2);
      if (typeOf(normalized) !== 'directory') throw new FsError('not a directory', 'FS_NOT_DIRECTORY');
      return children(normalized).map((child) => {
        const childKey = keyOf(`${normalized === '/' ? '' : normalized}/${child.name}`);
        return { ...child, target: targetOf(childKey) };
      });
    },
  };
  api.binary = BINARY;
  return api;
}
