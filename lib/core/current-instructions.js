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
 * - `{ missing: true }`：目录项或文件类型表明当前目录没有 `AGENTS.md`。这是“不存在”，不是跳过或读取故障。
 * - `{ empty: true }`：文件存在但没有内容。
 * - `{ failed: { code, message } }`：宿主解析、取信息或读正文失败。装配方按读取故障记入材料状态，与“不存在”区分。
 * - `undefined`：没有可核对的工作目录、宿主没有 fs，或读取因取消而中止（没有发起或不必发起的读取）。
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
 * @param {Function} [options.lstat] - 测试注入的 `lstat`（父目录不可列时的逐段回退用）；缺省读 Node 文件系统。
 * @param {() => number} [options.deadline] - 本次审查剩余毫秒；与文件工具共用同一总时限，`<=0` 时不再发起后续宿主访问（目录项核对、resolve、stat、readText）。
 * @returns {Promise<{text: string, note: string} | {skipped: object} | {missing: true} | {empty: true} | {failed: {code: string, message: string}} | undefined>}
 */
export async function readCurrentInstructions(fs, cwd, signal, pathBoundary, { platform = process.platform, dirEntries, lstat, deadline } = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0 || fs === null || fs === undefined) return undefined;
  // 各步骤之间检查取消与剩余时限（ISS-644）：已取消/到点就不再发起下一步宿主访问，也不另发盘符查询。
  const stopped = () => signal?.aborted === true || (typeof deadline === 'function' && deadline() <= 0);
  const failure = (step, error) => ({
    failed: { code: `${step}-failed`, message: String(error?.message ?? error ?? step) },
  });
  /**
   * 把宿主 await 与取消／截止竞争（ISS-644）：先到者胜，迟到的宿主结果丢弃。
   * 监听注册后立即复查 `aborted`，覆盖检查与注册之间的竞态；计时器与监听器在 finally 清理。
   */
  const raceStop = async (promise) => {
    if (stopped()) return { stopped: true };
    let onAbort;
    let timer;
    const stopPromise = new Promise((resolve) => {
      onAbort = () => resolve({ stopped: true });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (signal?.aborted === true) resolve({ stopped: true });
      const left = typeof deadline === 'function' ? deadline() : Number.POSITIVE_INFINITY;
      if (left <= 0) {
        // 宿主 promise 可能已同步推进了截止；用 0ms 计时器让已在微任务里的结果先到，
        // 仍不放弃对真正悬挂读取的及时中止。
        timer = setTimeout(() => resolve({ stopped: true }), 0);
        timer.unref?.();
      } else if (Number.isFinite(left)) {
        timer = setTimeout(() => resolve({ stopped: true }), Math.min(left, 2147483647));
        timer.unref?.();
      }
    });
    try {
      return await Promise.race([
        promise.then((value) => ({ value }), (error) => ({ error })),
        stopPromise,
      ]);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      clearTimeout(timer);
    }
  };
  try {
    if (stopped()) return undefined;
    const boundary = pathBoundary ?? createPathBoundary({ platform, cwd: { known: true, path: cwd }, shareReads: false });
    const checkedRace = await raceStop(boundary.check('AGENTS.md'));
    if (checkedRace.stopped === true) return { stopped: true };
    if (checkedRace.error !== undefined) return stopped() ? undefined : failure('boundary', checkedRace.error);
    const checked = checkedRace.value;
    if (stopped()) return undefined;
    if (checked?.ok !== true) return { skipped: { ...checked.error, path: 'AGENTS.md' } };
    const hostPath = checked.absolute ?? 'AGENTS.md';
    // 目录项来源与调查工具一致：显式注入 > 宿主 fs 自带目录项接口 > Node 文件系统。
    const entries = dirEntries ?? (typeof fs.dirents === 'function' ? (dir) => fs.dirents(dir) : undefined);
    const linkRace = await raceStop(pathLinkOf(hostPath, { cwd, signal, platform, ...(deadline === undefined ? {} : { deadline }), ...(entries === undefined ? {} : { dirEntries: entries }), ...(lstat === undefined ? {} : { lstat }) }));
    if (linkRace.stopped === true) return { stopped: true };
    if (linkRace.error !== undefined) return stopped() ? undefined : failure('path-link', linkRace.error);
    const link = linkRace.value;
    if (stopped() || link?.stop !== undefined) return undefined;
    if (link?.error !== undefined) return { skipped: { ...link.error, path: 'AGENTS.md' } };
    if (link?.link !== undefined) return { skipped: { status: 'error', code: 'PATH_SYMLINK_UNSUPPORTED', path: 'AGENTS.md', pathClass: 'symlink', linkPath: link.link.path, checkedBeforeResolve: true } };
    // 目录项里找不到的普通段：文件不存在（与读取故障分开）。
    if (link === undefined || link.notFound !== undefined) return { missing: true };
    const resolvedRace = await raceStop(fs.resolve(link.absolutePath ?? hostPath, { cwd, signal }));
    if (resolvedRace.stopped === true) return { stopped: true };
    if (resolvedRace.error !== undefined) return stopped() ? undefined : failure('resolve', resolvedRace.error);
    const resolved = resolvedRace.value;
    if (stopped()) return undefined;
    const statRace = await raceStop(fs.stat(resolved?.target ?? resolved, signal));
    if (statRace.stopped === true) return { stopped: true };
    if (statRace.error !== undefined) return stopped() ? undefined : failure('stat', statRace.error);
    const info = statRace.value;
    if (stopped()) return undefined;
    if (info === undefined || info === null) return failure('stat', '宿主没有返回文件信息');
    if (info.type !== 'file') return { missing: true };
    const readRace = await raceStop(fs.readText(resolved?.target ?? resolved, signal));
    if (readRace.stopped === true) return { stopped: true };
    if (readRace.error !== undefined) return stopped() ? undefined : failure('read', readRace.error);
    const text = readRace.value;
    if (stopped()) return undefined;
    if (typeof text !== 'string') return failure('read', '宿主没有返回文本');
    if (text.length === 0) return { empty: true };
    return { text, note: '当前文件，可能与会话开始时不同' };
  } catch (error) {
    // 边界检查等未单列步骤的意外失败同样按读取故障交回，不静默化成“不存在”。
    return stopped() ? undefined : failure('inspect', error);
  }
}

export default readCurrentInstructions;
