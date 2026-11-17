/**
 * 实际解释器识别与提示键选择（design §3.8.1，2026-11-15 批准）。
 *
 * 职责：在送模装配前，由请求工具名与回查所得命令文本／参数得出闭集结论，供 reviewer 选择
 * `agent.interpreterHint.*` 字典键。识别只看工具名与命令文本，与权限预设读取结果互不蕴含
 * （「读不到会话权限预设」≠「解释器未知」，design §3.8.1 识别独立性）。
 *
 * 闭集输出：`'powershell'`｜`'cmd'`｜`'unknown'`｜`null`（null＝无命令体，不装配任何解释器提醒）。
 * 本模块不是安全判定：识别结论只影响可选提醒文本的在场与类别，不制造允许或拒绝理由；
 * unknown 本身不是拒绝理由（design §3.8.1 计量与不变量）。
 */
import { innermostExecutorOf } from './policy.js';

/**
 * 宿主工具名 → 外层解释器族（闭集，按宿主实测登记、随 design §10.6 真机矩阵逐 RC 复核；
 * 未登记的工具不猜解释器）。`pwsh` 与 `async_run` 在已核对宿主版本上均由 PowerShell 执行。
 */
const COMMAND_TOOLS = Object.freeze({
  pwsh: 'powershell',
  async_run: 'powershell',
});

/**
 * 已核对为无命令执行语义的宿主工具（闭集，与映射表同源登记）：直接输出 `none`（结构性判定，
 * design §3.8.1 判定次序），不装配任何解释器提醒、也不触发中性提醒。
 */
const NO_COMMAND_TOOLS = Object.freeze(new Set(['write', 'edit', 'present']));

/**
 * 命令类键（闭集）：判定未登记工具是否「携命令体」。gate／policy 的命令提取还含 `path`／
 * `file_path` 等路径键——路径键不算命令体：`write`／`edit` 携路径键不因此视为携命令体，
 * 不能以「取到命令提取键」当「携命令体」（design §3.8.1 判定次序）。
 */
const COMMAND_BODY_KEYS = Object.freeze(['command', 'cmd', 'script']);

/**
 * 识别实际解释器并给出提示键。
 * @param {string} toolName - 请求工具名。
 * @param {string | undefined} command - 回查所得命令文本（`located.command`／`request.command`，与 classifyAction 同源输入）。
 * @param {object | undefined} args - 回查所得参数对象（判定未登记工具是否携命令类键）。
 * @returns {'powershell' | 'cmd' | 'unknown' | null} 提示键；`null`＝无命令体（不装配）。
 */
export function interpreterHintKeyOf(toolName, command, args) {
  const tool = String(toolName ?? '').toLowerCase();
  if (NO_COMMAND_TOOLS.has(tool)) return null; // 判定次序第 1 步：结构性无命令体。
  const outer = COMMAND_TOOLS[tool];
  const text = typeof command === 'string' ? command.trim() : '';
  if (outer === undefined) {
    // 未登记工具：不猜解释器。携命令类键 → unknown（判定线 1）；结构性无命令类键 → none。
    // 回查参数缺席或取到非对象形态时不能作结构性判定（含命令文本在场的形态），一律按缺证记
    // unknown——与「command 与 args 都取不到」同口径（design §3.8.1 判定线 1 的缺证精神）。
    const argsKnown = args !== undefined && args !== null && typeof args === 'object';
    if (!argsKnown) return 'unknown';
    const hasBody = COMMAND_BODY_KEYS.some((key) => typeof args[key] === 'string' && args[key].trim().length > 0);
    return hasBody ? 'unknown' : null;
  }
  if (text.length === 0) return 'unknown'; // 命令缺失（commandMissing 缺证路径）：命令执行工具取不到命令文本。
  const innermost = innermostExecutorOf(text, 0, outer); // 外层族随文本传入：内外语句并存时参与族合并判定。
  if (innermost === null) return outer; // 无内层切换：语句在外层解释器内执行。
  if (innermost.kind === 'unconfirmable') return 'unknown'; // 实质动作落在无法静态确认的内层（含内外并存族超一）。
  if (innermost.family === 'powershell') return 'powershell';
  if (innermost.family === 'cmd') return 'cmd';
  // bash 等 POSIX 族：已识别但本版不随附提醒正文（design §3.8.1：识别结论不含对应档位，
  // 登记表留扩展位）——按中性提醒（unknown）装配，不猜机制、也不静默跳过。
  return 'unknown';
}
