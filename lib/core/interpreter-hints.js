/**
 * 解释器提醒的分类（design §5.6）。
 *
 * 由本次动作实际执行的解释器决定是否追加提醒：PowerShell、CMD、POSIX shell 各一段；嵌套调用取最内层
 * 实际执行者；无法静态确认内层时使用中性提醒；既不是 shell 工具、也没有可辨认命令体时不追加提醒。
 *
 * 本模块只做分类，不产生允许/拒绝理由，也不改变 H1—H3。提醒文本在 `prompt.js` 中按语言给出。
 *
 * @module dsh-approve-for-me/core/interpreter-hints
 */
import { basenameOf } from './hard-deny.js';
import { innermostExecutorOf } from '../policy.js';

/** 已登记命令工具 → 外层解释器族。`async_run` 在已核对的宿主版本上由 PowerShell 执行。 */
const COMMAND_TOOLS = Object.freeze({
  pwsh: 'powershell',
  powershell: 'powershell',
  pwsh_persistent: 'powershell',
  powershell_persistent: 'powershell',
  async_run: 'powershell',
  bash: 'posix',
  sh: 'posix',
  zsh: 'posix',
  dash: 'posix',
  bash_persistent: 'posix',
  sh_persistent: 'posix',
  zsh_persistent: 'posix',
  dash_persistent: 'posix',
  cmd: 'cmd',
  shell: 'unknown',
  persistent_shell: 'unknown',
});

/** 已核对为不执行命令的宿主工具：即使带路径键也不追加提醒。 */
const NO_COMMAND_TOOLS = Object.freeze(new Set(['write', 'edit', 'present', 'read', 'read_file', 'list_dir', 'search_files', 'find_files', 'file_info']));

/** 命令体键：与 H1—H3 的命令装配口径一致（不含独立说明字段）。 */
const COMMAND_BODY_KEYS = Object.freeze(['command', 'cmd', 'script']);

/** 从参数中取命令文本（与 gate/H1—H3 的顶层键范围一致）。 */
function commandTextOf(args) {
  if (typeof args === 'string') return args;
  if (Array.isArray(args)) {
    const parts = args.filter((item) => typeof item === 'string');
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  if (args === null || typeof args !== 'object') return undefined;
  for (const key of COMMAND_BODY_KEYS) {
    if (typeof args[key] === 'string' && args[key].trim().length > 0) return args[key];
  }
  return undefined;
}

/** 把 `innermostExecutorOf` 的族归一为提醒键。 */
function hintOfFamily(family) {
  if (family === 'powershell') return 'powershell';
  if (family === 'cmd') return 'cmd';
  if (family === 'posix' || family === 'shell-posix') return 'posix';
  return 'neutral';
}

/**
 * 分类本次动作的解释器提醒。
 * @param {object} binding - W1 动作绑定。
 * @returns {'powershell' | 'cmd' | 'posix' | 'neutral' | undefined} `undefined` 表示不追加提醒。
 */
export function interpreterHintOf(binding) {
  const tool = basenameOf(binding?.toolName);
  const args = binding?.arguments;
  const raw = binding?.argumentsUnparsed === true && args !== null && typeof args === 'object' && typeof args.raw === 'string' ? args.raw : undefined;
  const command = raw ?? commandTextOf(args);
  const registered = Object.hasOwn(COMMAND_TOOLS, tool);
  if (NO_COMMAND_TOOLS.has(tool)) return undefined;
  if (command === undefined || command.trim().length === 0) {
    // 命令执行工具取不到命令文本时不能断言外层实际执行了什么；未知工具的参数也无法判断。
    if (registered) return 'neutral';
    if (args === null || args === undefined || typeof args !== 'object') return 'neutral';
    return undefined;
  }
  const family = COMMAND_TOOLS[tool];
  if (family === undefined) return 'neutral';
  if (family === 'unknown') return 'neutral';
  // policy.js 的族名是 `shell-posix`；本模块对提醒键使用 `posix`，传入时换回族名。
  const outerFamily = family === 'posix' ? 'shell-posix' : family;
  const innermost = innermostExecutorOf(command, 0, outerFamily);
  if (innermost === null) return hintOfFamily(family);
  if (innermost.kind === 'unconfirmable') return 'neutral';
  return hintOfFamily(innermost.family);
}
