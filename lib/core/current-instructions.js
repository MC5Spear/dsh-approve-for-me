/**
 * 读当前工作目录下的 `AGENTS.md`（design §4.3、§4.4）：自动补读与文件工具共用同一份共享盘读取设置、同一张盘符表
 * 和同一边界，对象是相对工作目录的 `AGENTS.md`。顺序与文件工具相同：第 1—5 步（规范化、分类、归一、根复核与形态
 * 判定、边界）→ 逐段目录项核对（第 6 步）→ 才调用 `ctx.fs`。读目录项本身就是文件系统访问，所以关闭共享盘读取时
 * 在边界检查通过之前不读任何目录项。
 *
 * 返回值：
 * - `{ text, note }`：读取成功。
 * - `{ skipped: { code, pathClass } }`：因设置或路径无法核实而跳过——工作目录在共享盘上或其盘符类型无法确认而
 *   共享盘读取关闭（四个关闭态专用码），或路径经过链接、可被改写的段、父目录不可列。装配方把原因写进材料状态块。
 * - `undefined`：文件不存在、宿主没有 fs、读取失败或取消。文件不存在不属于跳过。
 *
 * @module dsh-approve-for-me/core/current-instructions
 */
import { pathLinkOf } from './fs-tools.js';
import { createPathBoundary } from './path-boundary.js';

/**
 * @param {object | undefined} fs - 宿主 `ctx.fs`。
 * @param {string} cwd - 已记录的工作目录。
 * @param {AbortSignal | undefined} signal
 * @param {{check: Function}} [pathBoundary] - 本次审查共用的路径边界；缺失时按关闭共享盘读取新建一个。
 * @param {object} [options]
 * @param {string} [options.platform] - 测试注入平台；默认 `process.platform`。
 * @param {Function} [options.dirEntries] - 测试注入的目录项提供者；缺省时宿主 fs 自带 `dirents` 优先，否则读 Node 文件系统。
 * @returns {Promise<{text: string, note: string} | {skipped: object} | undefined>}
 */
export async function readCurrentInstructions(fs, cwd, signal, pathBoundary, { platform = process.platform, dirEntries } = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0 || fs === null || fs === undefined) return undefined;
  try {
    const boundary = pathBoundary ?? createPathBoundary({ platform, cwd: { known: true, path: cwd }, shareReads: false });
    const checked = await boundary.check('AGENTS.md');
    if (checked?.ok !== true) return { skipped: { ...checked.error, path: 'AGENTS.md' } };
    const hostPath = checked.absolute ?? 'AGENTS.md';
    // 目录项来源与调查工具一致：显式注入 > 宿主 fs 自带目录项接口 > Node 文件系统。
    const entries = dirEntries ?? (typeof fs.dirents === 'function' ? (dir) => fs.dirents(dir) : undefined);
    const link = await pathLinkOf(hostPath, { cwd, signal, platform, ...(entries === undefined ? {} : { dirEntries: entries }) });
    if (link?.error !== undefined) return { skipped: { ...link.error, path: 'AGENTS.md' } };
    if (link?.link !== undefined) return { skipped: { status: 'error', code: 'PATH_SYMLINK_UNSUPPORTED', path: 'AGENTS.md', pathClass: 'symlink', linkPath: link.link.path, checkedBeforeResolve: true } };
    // 目录项里找不到的普通段：文件不存在，不属于跳过。
    if (link === undefined || link.notFound !== undefined) return undefined;
    const resolved = await fs.resolve(link.absolutePath ?? hostPath, { cwd, signal });
    if (signal?.aborted === true) return undefined;
    const info = await fs.stat(resolved?.target ?? resolved, signal);
    if (info === undefined || info.type !== 'file') return undefined;
    const text = await fs.readText(resolved?.target ?? resolved, signal);
    if (typeof text !== 'string' || text.length === 0) return undefined;
    return { text, note: '当前文件，可能与会话开始时不同' };
  } catch {
    return undefined;
  }
}

export default readCurrentInstructions;
