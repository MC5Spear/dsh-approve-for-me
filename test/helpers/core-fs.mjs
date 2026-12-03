// test/helpers/core-fs.mjs — 宿主 FileSystem 替身：内存版读取子集（memFs）与真实临时目录适配器（realFs）。
import { promises as fsPromises } from 'node:fs';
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
 * @param {{denied?: string[], symlinkDirs?: Record<string, string>, symlinkFiles?: string[]}} [options]
 *   `symlinkDirs` 的值是链接目标（只用于 POSIX `file_info` 报告目标类型）；`dirents` 把这些键报告为符号链接目录项。
 */
export function memFs(files = {}, options = {}) {
  const denied = new Set(options.denied ?? []);
  const symlinkDirs = new Map(Object.entries(options.symlinkDirs ?? {}));
  const symlinkFiles = new Set(options.symlinkFiles ?? []);
  const calls = { resolve: 0, stat: 0, lstat: 0, readText: 0, readByteRange: 0, listDir: 0, dirents: 0 };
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
  const isLink = (normalized) => symlinkDirs.has(keyOf(normalized)) || symlinkFiles.has(keyOf(normalized));
  const children = (normalized) => {
    const prefix = `${keyOf(normalized) === '/' ? '' : keyOf(normalized)}/`;
    const seen = new Map();
    // 同一次列举里同名子项只定一次类型：`exists` 要扫全部键，不缓存会对大目录做平方级扫描。
    const typeCache = new Map();
    const typeOnce = (childKey) => {
      if (!typeCache.has(childKey)) typeCache.set(childKey, typeOf(childKey));
      return typeCache.get(childKey);
    };
    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.length === 0) continue;
      const name = rest.split('/')[0];
      const childKey = keyOf(`${keyOf(normalized) === '/' ? '' : keyOf(normalized)}/${name}`);
      seen.set(name, { name, type: typeOnce(childKey) === 'directory' ? 'directory' : 'file', size: typeof lookup(childKey) === 'string' ? Buffer.byteLength(lookup(childKey), 'utf8') : lookup(childKey) === BINARY ? 3 : undefined });
    }
    // 链接条目按链接报告：即使映射里有同名内容键（POSIX 替身用它表示目标类型），目录项仍是链接本身。
    // 只看直接子项：更深一层的链接属于某个子目录，不改变该子目录自身的类型。
    for (const linkKey of [...symlinkDirs.keys(), ...symlinkFiles]) {
      if (!linkKey.startsWith(prefix)) continue;
      const rest = linkKey.slice(prefix.length);
      if (rest.length === 0 || rest.includes('/')) continue;
      seen.set(rest, { name: rest, type: 'symlink', size: undefined });
    }
    return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  const targetOf = (normalized) => ({ targetKey: `k:${keyOf(normalized)}`, displayPath: keyOf(normalized) });

  /** 目录项替身：与 Node `readdir(withFileTypes)` 同形，链接条目按真实平台报告 `isSymbolicLink()` 为真、其余类型为假。 */
  const dirents = async (dir) => {
    calls.dirents += 1;
    const normalized = normalize(dir);
    if (typeOf(normalized) !== 'directory' && keyOf(normalized) !== '/') throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    return children(keyOf(normalized) === '/' ? '' : normalized).map((child) => {
      const link = child.type === 'symlink';
      return { name: child.name, isSymbolicLink: () => link, isDirectory: () => !link && child.type === 'directory', isFile: () => !link && child.type === 'file' };
    });
  };
  /** Node 侧辅助函数替身（与 POSIX 宿主一致）：`readlink` 给出链接目标；`lstat` 对普通路径取类型，悬空目标报 ENOENT。 */
  const nodeReadlink = async (absolute) => {
    const key = keyOf(normalize(absolute));
    const target = symlinkDirs.get(key) ?? (symlinkFiles.has(key) ? files[key] : undefined);
    if (target === undefined || typeof target !== 'string') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return target;
  };
  const nodeLstat = async (absolute) => {
    const type = typeOf(normalize(absolute));
    if (type === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const entry = lookup(normalize(absolute));
    return { isSymbolicLink: () => false, isDirectory: () => type === 'directory', isFile: () => type === 'file', size: typeof entry === 'string' ? Buffer.byteLength(entry, 'utf8') : undefined };
  };

  const api = {
    calls,
    dirents,
    nodeReadlink,
    nodeLstat,
    resolve: async (p, opts = {}) => {
      calls.resolve += 1;
      if (typeof p !== 'string' || p.length === 0) throw new FsError('invalid path', 'FS_IO_ERROR');
      if (denied.has(p)) throw new FsError('denied by host sandbox', 'FS_SANDBOX_DENIED');
      const base = opts.cwd ? opts.cwd.replace(/\\/gu, '/').replace(/^([a-zA-Z]):/u, (_, drive) => `/${drive.toLowerCase()}`) : '/';
      const joined = path.posix.isAbsolute(p.replace(/\\/gu, '/')) ? p.replace(/\\/gu, '/') : path.posix.join(base, p.replace(/\\/gu, '/'));
      return targetOf(normalize(joined));
    },
    processPath: (target) => target.displayPath,
    /** `stat` 跟随链接（与宿主一致）：链接键按 `symlinkDirs` 指向的目标取类型，文件链接的目标按文件报。 */
    stat: async (target) => {
      calls.stat += 1;
      let normalized = target.targetKey.slice(2);
      const linkTarget = symlinkDirs.get(normalized) ?? symlinkDirs.get(target.displayPath);
      if (linkTarget !== undefined) normalized = normalize(linkTarget);
      else if (symlinkFiles.has(normalized) || symlinkFiles.has(target.displayPath)) return { version: `v:${normalized}`, type: 'file', size: 0 };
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

/**
 * 真实临时目录上的宿主 `ctx.fs` 读取子集适配器：目标句柄保留真实绝对路径，stat/listDir/readText
 * 直接读取磁盘。只实现调查工具用到的读取方法，不提供写入、删除或 shell。
 * 用途是让文件上限、目录深度等工具级回归走真实文件系统，而不是只由内存替身自证。
 * @returns {object} `ctx.fs` 替身。
 */
export function realFs() {
  const absoluteOf = (value, cwd) => path.resolve(cwd ?? process.cwd(), String(value));
  const handleOf = (absolute) => ({ targetKey: absolute, displayPath: absolute });
  const pathOf = (target) => (typeof target === 'string' ? target : target?.targetKey ?? target?.target);
  const typeOf = (info) => (info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other');
  const missingAsUndefined = (error) => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  };
  return {
    resolve: async (value, options = {}) => {
      const absolute = absoluteOf(value, options.cwd);
      // 与宿主一致：resolve 返回不透明目标句柄；读取方法只接受该句柄。
      return handleOf(absolute);
    },
    processPath: (target) => target?.displayPath,
    stat: async (target) => {
      try {
        const info = await fsPromises.stat(pathOf(target));
        return { type: typeOf(info), size: info.size };
      } catch (error) {
        return missingAsUndefined(error);
      }
    },
    lstat: async (value, options = {}) => {
      try {
        const info = await fsPromises.lstat(absoluteOf(value, options.cwd));
        return { type: typeOf(info), size: info.size };
      } catch (error) {
        return missingAsUndefined(error);
      }
    },
    readText: async (target) => fsPromises.readFile(pathOf(target), 'utf8'),
    readByteRange: async (target, range) => {
      const handle = await fsPromises.open(pathOf(target), 'r');
      try {
        const buffer = new Uint8Array(range.length);
        const { bytesRead } = await handle.read(buffer, 0, range.length, range.offset);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    listDir: async (target) => {
      const absolute = pathOf(target);
      const entries = await fsPromises.readdir(absolute, { withFileTypes: true });
      const children = [];
      for (const entry of entries) {
        const child = path.join(absolute, entry.name);
        let info;
        try {
          info = await fsPromises.lstat(child);
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw error;
        }
        children.push({
          name: entry.name,
          type: typeOf(info),
          size: info.isFile() ? info.size : undefined,
          target: handleOf(child),
        });
      }
      return children;
    },
  };
}
