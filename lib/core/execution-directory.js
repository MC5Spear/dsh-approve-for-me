/**
 * 执行目录（ISS-652）：rc.5 的 `pwsh`、`bash` 与本机服务插件的 `async_run` 都是命令类工具，
 * 用 `workdir` 指定执行目录；宿主在审批之后才解析它。插件只按参数做字符串解析，不访问文件系统，
 * 不从宿主 `ensure` 之外的来源猜测目录。命令类工具还带了未登记的目录参数（`cwd`、`directory`、
 * `workingDirectory` 等）时执行目录未知，相对对象不可解析（设计 §2.6）。
 *
 * @module dsh-approve-for-me/core/execution-directory
 */
import path from 'node:path';

/** 已核对的带 `workdir` 参数的宿主工具；新增工具时逐版核对后再加入。 */
export const WORKDIR_TOOLS = Object.freeze(['pwsh', 'bash']);

/** 命令类工具的实参键：带这些键的调用按命令类工具处理，不依赖工具名白名单。 */
export const COMMAND_KEYS = Object.freeze(['command', 'cmd']);

/** 未登记的目录参数（大小写不敏感）：出现时执行目录不可核实。 */
export const UNREGISTERED_DIRECTORY_KEYS = Object.freeze(['cwd', 'directory', 'workingdirectory', 'working_directory', 'dir']);

/** 这个调用是不是命令类工具（已知命令工具或参数里有命令文本）。 */
export function isCommandClassTool(toolName, args) {
  if (typeof toolName === 'string' && WORKDIR_TOOLS.includes(toolName)) return true;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  return COMMAND_KEYS.some((key) => typeof args[key] === 'string');
}

/** 调用里是否带了未登记的目录参数；返回参数名或 undefined。 */
export function unregisteredDirectoryKeyOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  for (const key of Object.keys(args)) {
    const folded = key.toLowerCase();
    if (UNREGISTERED_DIRECTORY_KEYS.includes(folded) && args[key] !== undefined && args[key] !== null) return key;
  }
  return undefined;
}

/**
 * 解析动作里的 `workdir` 请求。
 * @param {unknown} toolName
 * @param {unknown} args - 已解析的动作参数。
 * @returns {{applies: false}
 *   | {applies: true, kind: 'session'}
 *   | {applies: true, kind: 'absolute', path: string}
 *   | {applies: true, kind: 'relative', raw: string}
 *   | {applies: true, kind: 'unregistered', key: string}
 *   | {applies: true, kind: 'invalid', reason: 'not-a-string' | 'blank'}}
 */
export function workdirRequestOf(toolName, args) {
  if (!isCommandClassTool(toolName, args)) return { applies: false };
  // 参数缺失或不是对象（绑定不完整）时没有 workdir 可解析；已知命令工具按会话目录处理。
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return { applies: true, kind: 'session' };
  const unregistered = unregisteredDirectoryKeyOf(args);
  if (unregistered !== undefined) return { applies: true, kind: 'unregistered', key: unregistered };
  const raw = args.workdir;
  if (raw === undefined) return { applies: true, kind: 'session' };
  if (typeof raw !== 'string') return { applies: true, kind: 'invalid', reason: 'not-a-string' };
  if (raw.trim().length === 0) return { applies: true, kind: 'invalid', reason: 'blank' };
  if (path.isAbsolute(raw)) return { applies: true, kind: 'absolute', path: raw };
  return { applies: true, kind: 'relative', raw };
}

export default workdirRequestOf;
