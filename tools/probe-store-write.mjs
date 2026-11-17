/**
 * 一次性取证脚本：用**已部署的**存储实现，向真实 reviews 目录写一条记录，判断「存储能不能写进去」。
 *
 * 入口守卫（verification §8）：只对**显式隔离副本**运行——`DSH_HOME` 未设置，或指向的
 * 环境存在非显式隔离副本迹象（默认 home 或其子树、home／存储目录／已部署模块本体是
 * 链接（回链原目录的迹象）、目录内存在锁文件等其他写者迹象、预期 reviews 目录或已
 * 部署存储缺失、reviews 或 home 层存在近期被修改的文件（在用实例迹象））时，不写入
 * 任何内容、以非 0 退出码说明原因；不存在「警告后继续写」。迹象检查只拒可检出的风险
 * 形态，不证明无其他写者——按 §8 取得授权、备份原数据、停止其他写者仍由运行者负责，
 * 并经 `--confirm-isolated` 显式声明（在用实例保护：缺省不运行，输出完整风险清单）。
 * 刚复制的隔离副本其文件 mtime 是复制时刻，会被近期写入迹象拒绝——等待窗口期后重试。
 *
 * 写入边界（与 verification §8 同口径）：
 * - 写入一条 `probe-` 前缀的临时记录（固定键 `probe-store-write`）；仅脚本正常跑完时
 *   删除整个同名探针文件 `probe-store-write.jsonl`。
 * - 新建会话文件可能触发最旧会话文件的容量淘汰，同名文件已存在时追加与轮转可能改变
 *   它——删除探针文件不能恢复已被淘汰的其他记录，也不能证明原数据未受影响。
 * - 中途异常退出尽力清理探针文件并如实报告；清理失败或无法删除的残留按
 *   `probe-store-write.jsonl` 名义确认后手工删除。
 *
 * 用法：DSH_HOME=<隔离实例 home> node tools/probe-store-write.mjs --confirm-isolated
 * @module tools/probe-store-write
 */
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 路径按平台语义折叠大小写（win32／darwin 不敏感，其余保真）——与 lib/coordinator.mjs 同口径。 */
const FOLD_PATH = process.platform === 'win32' || process.platform === 'darwin';
const fold = (path) => (FOLD_PATH ? path.toLowerCase() : path);

/** 已部署存储实现路径（探测写入所用模块）。 */
const deployedStorePath = (home) =>
  join(home, 'profiles', 'web', 'node_modules', 'dsh-approve-for-me', 'lib', 'trace-store.js');

/**
 * 路径是否为符号链接／junction（回链迹象：隔离副本内的写路径不应经过链接）。
 * 双口径：`lstat` 认真符号链接；win32 的 junction 在部分 Node 版本的 `lstat` 下按普通
 * 目录报告、但其父目录枚举的 Dirent 仍标记为符号链接——父目录 Dirent 补检。
 */
function isLink(path) {
  try {
    if (lstatSync(path).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  try {
    const name = basename(path);
    return readdirSync(dirname(path), { withFileTypes: true }).some((entry) => entry.name === name && entry.isSymbolicLink());
  } catch {
    return false;
  }
}

/** 目录一层内是否存在锁文件迹象（其他写者的可检出形态）。 */
function lockSigns(path) {
  try {
    return readdirSync(path).filter((name) => /\.(lock|pid)$/iu.test(name));
  } catch {
    return [];
  }
}

/** 近期写入判定窗口：reviews 或 home 层文件在该窗口内被修改视为在用迹象（毫秒）。 */
const RECENT_WRITE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 目录一层内近期被修改的文件名（在用实例的可检出迹象）。
 * 只查文件不查目录：目录 mtime 随列举等操作漂移，不构成可靠迹象；复制产生的文件
 * mtime 是复制时刻——刚复制的隔离副本会被本迹象拒绝，等待窗口期后重试。
 * @param {string} path - 目录。
 * @param {number} [now] - 判定基准时刻（默认当前；测试注入）。
 * @returns {string[]} 近期被修改的文件名。
 */
function recentWriteSigns(path, now = Date.now()) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .filter((entry) => {
        try {
          return now - statSync(join(path, entry.name)).mtimeMs < RECENT_WRITE_WINDOW_MS;
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * 入口守卫：`DSH_HOME` 是否指向显式隔离副本（verification §8）。
 * @param {object} [env] - 环境变量（默认 `process.env`；测试注入）。
 * @returns {{ok: boolean, home?: string, problems: string[]}} 判定结果；`ok=false` 时
 *   `problems` 逐条说明拒绝原因，调用方不得执行任何写入。
 */
export function checkIsolatedHome(env = process.env) {
  const problems = [];
  const raw = env.DSH_HOME;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, problems: ['未设置 DSH_HOME：目标 home 必须显式指定（不再回退默认 home）'] };
  }
  const home = resolve(raw.trim());
  const defaultHome = resolve(join(homedir(), '.dsh'));
  if (fold(home) === fold(defaultHome) || fold(home).startsWith(`${fold(defaultHome)}${sep}`)) {
    problems.push(`DSH_HOME 指向默认 home（${defaultHome}）或其子树：不是显式隔离副本`);
  }
  let stats;
  try {
    stats = statSync(home, { throwIfNoEntry: false });
  } catch (error) {
    problems.push(`home 不可读取（${error instanceof Error ? error.message : String(error)}）`);
  }
  if (stats === undefined) {
    problems.push(`home 目录不存在（${home}）：隔离副本应先建好再运行`);
  } else if (!stats.isDirectory()) {
    problems.push(`home 不是目录（${home}）`);
  }
  if (stats !== undefined && stats.isDirectory()) {
    if (isLink(home)) problems.push(`home 本体是符号链接／junction（${home}）：疑似回链原目录`);
    for (const name of lockSigns(home)) problems.push(`home 内存在锁文件迹象 ${name}：疑似仍有其他写者`);
    for (const name of recentWriteSigns(home)) {
      problems.push(
        `home 内文件 ${name} 近 ${Math.round(RECENT_WRITE_WINDOW_MS / 60000)} 分钟内被修改：疑似在用实例` +
          `（刚复制的隔离副本等待窗口期后重试）`,
      );
    }
    const approveDir = join(home, 'approve-for-me');
    if (isLink(approveDir)) problems.push('approve-for-me 目录是符号链接／junction：疑似回链原目录');
    for (const name of lockSigns(approveDir)) {
      problems.push(`approve-for-me 内存在锁文件迹象 ${name}：疑似仍有其他写者`);
    }
  }
  const reviews = join(home, 'approve-for-me', 'reviews');
  if (!existsSync(reviews)) {
    problems.push(`预期 reviews 目录不存在（${reviews}）：隔离副本应含预期目录布局`);
  } else if (isLink(reviews)) {
    problems.push('reviews 目录是符号链接／junction：疑似回链原目录');
  } else {
    for (const name of recentWriteSigns(reviews)) {
      problems.push(
        `reviews 内文件 ${name} 近 ${Math.round(RECENT_WRITE_WINDOW_MS / 60000)} 分钟内被修改：疑似在用实例` +
          `（刚复制的隔离副本等待窗口期后重试）`,
      );
    }
  }
  const deployed = deployedStorePath(home);
  if (!existsSync(deployed)) {
    problems.push(`已部署存储模块不存在（${deployed}）：隔离副本应含匹配版本的测试安装`);
  } else if (isLink(deployed)) {
    problems.push('已部署存储模块是符号链接：疑似回链原目录安装');
  }
  return problems.length === 0 ? { ok: true, home, problems } : { ok: false, problems };
}

/**
 * 执行写入探测（入口守卫通过后调用）：固定 probe 键与清扫触发不变，输出读数供人工判断
 * （无自动 PASS 判据，verification §8）。
 * @param {string} home - 隔离副本 home 绝对路径。
 * @returns {Promise<{code: number, out: string[]}>} 退出码（正常跑完为 0）与输出行。
 */
export async function runProbe(home) {
  const out = [`home=${home}`];
  const deployed = deployedStorePath(home);
  out.push(`store module: ${deployed} ${existsSync(deployed)}`);
  const { createTraceStore } = await import(pathToFileURL(deployed).href);

  const dir = join(home, 'approve-for-me', 'reviews');
  const key = 'probe-store-write';
  const file = join(dir, `${key}.jsonl`);
  const before = readdirSync(dir);
  out.push(`files before: ${before.length}`);
  // 无条件输出淘汰／轮转风险（新建文件同样可能触发清扫，不挂在同名文件已存在的分支内）。
  out.push(
    `写入边界：新建 ${key}.jsonl 可能触发最旧会话文件的容量淘汰（不可恢复）；` +
      `同名文件已存在时追加与轮转会改写它；脚本正常结束时删除整个 ${key}.jsonl，已被淘汰的其他记录不因此恢复`,
  );
  if (existsSync(file)) {
    out.push(`同名探针文件已存在：本次写入会追加／轮转该文件`);
  }

  try {
    const store = createTraceStore({ dir, capture: 'full', maxRecords: 200, maxBytes: 8192 });
    const ok = await store.record({
      sessionId: key,
      callId: 'call_probe:ptc:1',
      toolName: 'pwsh',
      startedAt: Date.now() - 1200,
      endedAt: Date.now(),
      reviewMs: 1200,
      decision: 'allow',
      model: 'probe/model',
      effort: 'max',
      tokens: 7,
      prompt: 'p',
      input: 'i',
      reasoning: 'r',
      output: 'o',
    });
    await store.flush();
    out.push(`record() returned: ${ok}`);

    out.push(`file exists: ${existsSync(file)}`);
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8');
      out.push(`file bytes: ${text.length} lines: ${text.split('\n').filter((l) => l.trim().length > 0).length}`);
      out.push(`first line keys: ${Object.keys(JSON.parse(text.split('\n')[0])).join(',')}`);
    }
    out.push(`list() rows: ${store.list(key).length}`);
    rmSync(file, { force: true });
  } catch (error) {
    out.push(`探针异常退出：${error instanceof Error ? error.message : String(error)}`);
    // 尽力清理：删不掉时如实报告残留路径，不静默。
    try {
      rmSync(file, { force: true });
      if (existsSync(file)) {
        out.push(`异常路径清理失败：残留 ${file} 需手工确认后删除`);
      } else {
        out.push(`异常路径已尽力清理探针文件（${key}.jsonl）`);
      }
    } catch {
      out.push(`异常路径清理失败：残留 ${file} 需手工确认后删除`);
    }
    const afterErr = readdirSync(dir);
    out.push(`files after (aborted): ${afterErr.length}`);
    const addedErr = afterErr.filter((name) => !before.includes(name));
    const removedErr = before.filter((name) => !afterErr.includes(name));
    out.push(`name diff: added=[${addedErr.join(',')}] removed=[${removedErr.join(',')}]`);
    out.push('清理边界：仅删除本次同名探针文件；轮转已淘汰的其他记录不恢复，异常残留需按 probe-store-write.jsonl 名义确认后手工删除');
    return { code: 1, out };
  }
  const after = readdirSync(dir);
  out.push(`cleaned up; files after: ${after.length}`);
  const added = after.filter((name) => !before.includes(name));
  const removed = before.filter((name) => !after.includes(name));
  out.push(`name diff: added=[${added.join(',')}] removed=[${removed.join(',')}]`);
  out.push('清理边界：仅删除本次同名探针文件；轮转已淘汰的其他记录不恢复，异常残留需按 probe-store-write.jsonl 名义确认后手工删除');
  return { code: 0, out };
}

/**
 * 命令行入口（可直接调用便于测试）：先过入口守卫与显式确认标志——未通过时不写入任何
 * 内容、退出码 1（守卫通过但缺确认标志同样不运行，输出完整风险清单）。
 * @param {object} [env] - 环境变量（默认 `process.env`）。
 * @param {string[]} [argv] - 命令行参数（默认 `process.argv.slice(2)`；`--confirm-isolated`
 *   与环境变量 `PROBE_CONFIRM_ISOLATED=1` 等价）。
 * @returns {Promise<{code: number, out: string[]}>} 退出码与输出行。
 */
export async function cli(env = process.env, argv = process.argv.slice(2)) {
  const guard = checkIsolatedHome(env);
  if (guard.ok !== true) {
    const out = ['拒绝运行：目标不是显式隔离副本，本次不写入任何内容。'];
    for (const problem of guard.problems) out.push(`- ${problem}`);
    out.push(
      '按 docs/verification.md §8 准备隔离副本后重试：新建独立 home、只放获准复制数据与匹配版本的测试安装、路径无回链、停止其他写者，并显式设置 DSH_HOME。',
    );
    return { code: 1, out };
  }
  const confirmed = argv.includes('--confirm-isolated') || env.PROBE_CONFIRM_ISOLATED === '1';
  if (confirmed !== true) {
    const out = [
      '拒绝运行：缺少显式确认标志（--confirm-isolated 或环境变量 PROBE_CONFIRM_ISOLATED=1），本次不写入任何内容。',
      `目标 home：${guard.home}`,
      `将写入：${join(guard.home, 'approve-for-me', 'reviews', 'probe-store-write.jsonl')}`,
      '不可逆风险：脚本正常结束时删除整个同名探针文件；新建会话文件可能触发最旧会话文件的容量淘汰——已被淘汰的其他记录不可恢复；同名文件已存在时追加与轮转会改写它。',
      '失败残留：中途异常退出尽力清理探针文件并如实报告；清理失败的残留需按 probe-store-write.jsonl 名义确认后手工删除。',
      '--confirm-isolated 声明：目标是显式隔离副本、原数据已备份、其他写者已停止。',
    ];
    return { code: 1, out };
  }
  return runProbe(guard.home);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = await cli();
  for (const line of out) console.log(line);
  process.exitCode = code;
}
