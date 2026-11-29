#!/usr/bin/env node
/**
 * 候选安装包构建器：`npm pack --ignore-scripts` + 包外清单校验。
 *
 * 只在本机执行打包和只读核对：不安装依赖、不发布、不上传。npm 缓存固定在本仓库
 * 的本机目录（由 tools/local-config.mjs 定位，不写用户默认缓存），产物默认也落在
 * 同一本机目录，不会进入包内。
 *
 * 用法：
 *   node tools/pack-candidate.mjs [--out <输出目录>]
 *
 * 产物：
 *   <输出目录>/<包名>-<版本>.tgz
 *   <输出目录>/<包名>-<版本>.tgz.manifest.json
 *
 * 清单给出文件名、字节数、归档 SHA-256、包内文件数、按路径排序的逐文件 SHA-256，
 * 以及该排序清单自身的 SHA-256。相对 `--out` 按仓库根解析。
 *
 * 退出码：0＝通过；1＝打包或校验失败；2＝参数错误。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH } from './local-config.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** 本机目录：配置加载器已把它固定在仓库根下，打包工具不另写机器路径。 */
const LOCAL_ROOT = dirname(CONFIG_PATH);
const NPM_CACHE = join(LOCAL_ROOT, 'npm-cache');

/** 包内不得出现的目录段；同时用于 files 白名单与实际归档路径。 */
const FORBIDDEN_DIRS = new Set(['.local', '.github', '.worktrees', 'node_modules', 'scratch', 'test', 'tools']);
/** 安装件必须随包在场的声明与入口。 */
const REQUIRED_FILES = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'client.js', 'typert.host.js'];

/** 参数错误与构建/校验失败分开报，便于调用方区分。 */
class UsageError extends Error {}

function fail(message) {
  throw new Error(message);
}

function usage(message) {
  throw new UsageError(message);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function displayPath(full) {
  const rel = relative(ROOT, full);
  return rel === '' || rel.startsWith('..') ? full : toPosix(rel);
}

/**
 * 解析命令行。`--out` 相对仓库根，不相对调用者当前目录。
 * @param {string[]} argv - 不含 node 与脚本路径的参数。
 * @returns {string} 输出目录绝对路径。
 */
function parseArgs(argv) {
  let out;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) usage('--out 需要一个目录参数');
      out = value;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node tools/pack-candidate.mjs [--out <输出目录>]');
      process.exit(0);
    } else {
      usage(`未知参数：${arg}`);
    }
  }
  return resolve(ROOT, out ?? join(LOCAL_ROOT, 'tmp', 'pack-candidate'));
}

/**
 * 确认输出目录不落在随包源码树内，再创建它。
 * @param {string} outDir - 输出目录绝对路径。
 */
function ensureOutputDir(outDir) {
  if (isInside(ROOT, outDir) && !isInside(LOCAL_ROOT, outDir)) {
    usage('输出目录不得位于会随包发布的源码树内；请放到仓库本机目录或仓库外');
  }
  mkdirSync(outDir, { recursive: true });
}

/**
 * 检查 files 白名单中的目录段；返回命中的禁用段，未命中返回 undefined。
 * @param {string} entry - files 条目或归档内相对路径。
 * @returns {string|undefined} 命中的禁用目录段。
 */
function forbiddenSegment(entry) {
  const normalized = String(entry).replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  return normalized.split('/').find((segment) => FORBIDDEN_DIRS.has(segment));
}

/**
 * 读仓库声明并核对锁文件根版本、files 白名单。
 * @returns {object} 仓库 package.json 对象。
 */
function readRepoPackage() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (typeof pkg.name !== 'string' || pkg.name.length === 0) fail('package.json 缺少 name');
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) fail('package.json 缺少 version');
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail('package.json files 白名单缺失');
  for (const entry of pkg.files) {
    const bad = forbiddenSegment(entry);
    if (bad !== undefined) fail(`files 白名单包含不应随包的目录段 ${bad}：${entry}`);
  }
  const lockPath = join(ROOT, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const lockRoot = lock.packages?.[''] ?? {};
    for (const [label, value] of [['顶层', lock.version], ['packages[""]', lockRoot.version]]) {
      if (value !== pkg.version) fail(`package-lock.json ${label} 版本 ${value} 与 package.json ${pkg.version} 不一致`);
    }
  }
  return pkg;
}

/**
 * 选择 npm 入口：优先用当前 Node 自带的 npm-cli.js，避免 shell 包装层。
 * @returns {{command: string, baseArgs: string[], shell: boolean}} spawn 参数。
 */
function npmCommand() {
  const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(npmCli)) return { command: process.execPath, baseArgs: [npmCli], shell: false };
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    baseArgs: [],
    shell: process.platform === 'win32',
  };
}

/**
 * 在仓库根运行 `npm pack --ignore-scripts`，缓存指向本机目录。
 *
 * 子进程输出直接继承，不用管道采集：受限沙箱会在创建带管道的子进程时返回
 * EPERM，而打包结果由随后的归档文件本身核对，不依赖 npm 的 stdout。
 * @param {string} outDir - 归档输出目录。
 * @param {string} expectedFilename - 期望生成的归档名。
 * @returns {string} 归档绝对路径。
 */
function runPack(outDir, expectedFilename) {
  mkdirSync(NPM_CACHE, { recursive: true });
  const archivePath = join(outDir, expectedFilename);
  const manifestPath = `${archivePath}.manifest.json`;
  rmSync(archivePath, { force: true });
  rmSync(manifestPath, { force: true });
  const { command, baseArgs, shell } = npmCommand();
  const args = [...baseArgs, 'pack', '--ignore-scripts', '--pack-destination', outDir, '--cache', NPM_CACHE];
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell,
    env: {
      ...process.env,
      npm_config_cache: NPM_CACHE,
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    },
  });
  if (result.error) fail(`npm 无法启动：${result.error.message}`);
  if (result.status !== 0) fail(`npm pack --ignore-scripts 失败（exit ${result.status}）`);
  if (!existsSync(archivePath)) fail(`npm pack 未产出期望的归档：${displayPath(archivePath)}`);
  return archivePath;
}

/**
 * 递归列出目录内普通文件（相对路径，正斜杠）。
 * @param {string} dir - 起始目录。
 * @param {string} [prefix] - 相对前缀。
 * @returns {string[]} 排序后的相对路径。
 */
function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), next));
    else if (entry.isFile()) out.push(next);
  }
  return out.sort();
}

/**
 * 解包并核对版本、必在场文件与禁用目录。
 * @param {string} archivePath - tgz 路径。
 * @param {object} pkg - 仓库 package.json。
 * @param {string} outDir - 解包临时目录的父目录。
 * @returns {Array<{path: string, bytes: number, sha256: string}>} 逐文件清单。
 */
function inspectArchive(archivePath, pkg, outDir) {
  const extractRoot = mkdtempSync(join(outDir, 'extract-'));
  try {
    const tarRun = spawnSync('tar', ['-xzf', archivePath, '-C', extractRoot], { stdio: 'inherit' });
    if (tarRun.error) fail(`tar 无法启动：${tarRun.error.message}`);
    if (tarRun.status !== 0) fail(`tar 解包失败（exit ${tarRun.status}）`);
    const packageDir = join(extractRoot, 'package');
    if (!existsSync(join(packageDir, 'package.json'))) fail('tgz 内缺少 package/package.json');
    const archivePkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    if (archivePkg.name !== pkg.name) fail(`tgz 内包名 ${archivePkg.name} 与 package.json ${pkg.name} 不一致`);
    if (archivePkg.version !== pkg.version) {
      fail(`tgz 内版本 ${archivePkg.version} 与 package.json ${pkg.version} 不一致`);
    }
    for (const rel of REQUIRED_FILES) {
      if (!existsSync(join(packageDir, rel))) fail(`tgz 内缺少安装件必需文件：${rel}`);
    }
    const entries = listFiles(packageDir).map((rel) => {
      const bad = forbiddenSegment(rel);
      if (bad !== undefined) fail(`tgz 含不应随包的文件：${rel}`);
      const buffer = readFileSync(join(packageDir, rel));
      return { path: rel, bytes: buffer.length, sha256: sha256(buffer) };
    });
    if (entries.length === 0) fail('tgz 内没有文件');
    return entries;
  } finally {
    rmSync(extractRoot, { recursive: true, force: true });
  }
}

/** 构建候选包、写包外清单并打印摘要。 */
function main() {
  const outDir = parseArgs(process.argv.slice(2));
  ensureOutputDir(outDir);
  const pkg = readRepoPackage();
  const expectedFilename = `${pkg.name}-${pkg.version}.tgz`;
  const archivePath = runPack(outDir, expectedFilename);
  const entries = inspectArchive(archivePath, pkg, outDir);
  const archiveBytes = statSync(archivePath).size;
  const archiveSha256 = sha256(readFileSync(archivePath));
  const manifestLines = entries.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('');
  const manifestSha256 = sha256(Buffer.from(manifestLines, 'utf8'));
  const manifest = {
    schemaVersion: 1,
    name: pkg.name,
    version: pkg.version,
    filename: expectedFilename,
    bytes: archiveBytes,
    sha256: archiveSha256,
    fileCount: entries.length,
    manifest: {
      algorithm: 'sha256',
      format: '按路径排序，每行 `<sha256>  <path>`（UTF-8，LF）',
      sha256: manifestSha256,
    },
    files: entries,
  };
  const manifestPath = `${archivePath}.manifest.json`;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[pack] npm 缓存：${displayPath(NPM_CACHE)}`);
  console.log(`[pack] 包：${pkg.name}@${pkg.version}`);
  console.log(`[pack] 归档：${expectedFilename}（${archiveBytes} 字节，${entries.length} 个文件）`);
  console.log(`[pack] 归档 SHA-256：${archiveSha256}`);
  console.log(`[pack] 清单摘要 SHA-256：${manifestSha256}`);
  console.log(`[pack] 清单：${displayPath(manifestPath)}`);
}

try {
  main();
} catch (error) {
  console.error(`[pack] ${error instanceof UsageError ? '参数错误' : '失败'}：${error.message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
