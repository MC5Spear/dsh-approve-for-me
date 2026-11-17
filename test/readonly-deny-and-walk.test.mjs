import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, rmdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createReadonlyTools } from '../lib/readonly-tools.js';

/**
 * 只读工具的名称拒止双形态与 grep 遍历预算说明的回归测试。
 *
 * 名称拒止：字面与真实路径任一含敏感名即拒止——联结点把敏感字面指向普通名目录、
 * 或普通字面指向敏感目录，两个方向都必须拒止；双普通联结点保持可读。
 * 遍历预算：目录数预算耗尽时 grep 必须声明搜索不完整，空结果不得被读成完整无匹配。
 *
 * 链接语义（用例依赖）：realpath 沿联结点解析到目标路径——名称拒止的字面与真实双形态
 * 判定都以它为基础。「目录遍历不跟进联结点」由 readonly-tools.test.mjs 的遍历用例钉住，
 * 不在本文件复测；本文件的联结点只服务名称拒止与普通链接正例。
 * 样本纪律：全部自造合成文本；联结点一律经 node:fs/promises 的 symlink 异步创建
 * （Windows 用 junction 形态，不需特权）。部分 Windows 环境的同步 symlinkSync 会把
 * 联结点物化成真实目录拷贝；构造是否成活用最小判别法核验：realpath(链接) 解析到目标
 * 路径即活链接，解析回自身即目录副本。构造失效不靠正例自证：物化成目录副本时双普通
 * 正例照常可读、不红，先红的是「普通字面经联结点指向敏感目录」用例——副本没有敏感
 * 真实路径，读取不再拒止；「敏感字面经联结点指向普通名目录」会被字面命中掩蔽、照常
 * 通过。双普通正例钉的是反向边界：不因双形态判定误伤普通链接。断言按工具行为，不按
 * 链接类型断言（lstat 对 Windows 联结点可报目录，不是可依赖契约）；清理先卸链接本体
 * 再删样本根。
 */

const WALK_LIMIT = '(results may be incomplete: traversal cap reached)';
const TRUNCATED_200 = '(candidate list truncated at 200 files)';
const TRUNCATED_2000 = '(candidate list truncated at 2000 files)';
const FIRST_3 = '(showing first 3 matches only)';
const NEEDLE = 'SYNTHETIC_R5_NEEDLE';
const ABSENT = 'SYNTHETIC_R5_ABSENT';

/** 建样本根与配套工具集；DSH 数据根注入样本根内，不依赖也不触碰真实 home。 */
async function makeToolkit(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const auditRows = [];
  const tools = createReadonlyTools({
    rootDir: root,
    lang: 'en',
    timeoutMs: 30000,
    dshHomeOf: () => join(root, 'fake-home'),
    audit: (fields) => auditRows.push(fields),
  });
  return { root, tools, auditRows };
}

/** 联结点创建（异步 API；Windows 用 junction 形态，不需要特权）。 */
function linkTo(target, path) {
  return symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

/** 卸一个联结点：只作用于链接本体、不触目标；rmdir 失败时退回 rm。 */
async function removeLink(path) {
  try {
    await rmdir(path);
  } catch {
    await rm(path, { force: true }).catch(() => {});
  }
}

/** 清理样本根：先卸全部联结点，再递归删根；不设链接类型守卫。 */
async function cleanup(root, ...links) {
  for (const item of links) await removeLink(item);
  await rm(root, { recursive: true, force: true });
}

test('敏感字面经联结点指向普通名目录仍拒止（字面形态命中）', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-deny-literal-');
  const relocated = join(root, 'relocated');
  const alias = join(root, '.ssh');
  try {
    await mkdir(relocated);
    await writeFile(join(relocated, 'config'), 'SYNTHETIC_CREDENTIAL_ALIASED');
    await linkTo(relocated, alias);
    const result = await tools.run('read_file', { path: join(alias, 'config') });
    assert.equal(result.denied, true);
    assert.ok(!result.text.includes('SYNTHETIC_CREDENTIAL_ALIASED'));
    const row = auditRows.find((item) => item.tool === 'read_file');
    assert.ok(row.reason.includes('deny=literal'));
    assert.ok(row.reason.includes('directory .ssh'));
  } finally {
    await cleanup(root, alias);
  }
});

test('普通字面经联结点指向敏感目录仍拒止（真实形态命中）', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-deny-real-');
  const realDir = join(root, '.ssh');
  const alias = join(root, 'alias');
  try {
    await mkdir(realDir);
    await writeFile(join(realDir, 'config'), 'SYNTHETIC_CREDENTIAL_REALFORM');
    await linkTo(realDir, alias);
    const result = await tools.run('read_file', { path: join(alias, 'config') });
    assert.equal(result.denied, true);
    assert.ok(!result.text.includes('SYNTHETIC_CREDENTIAL_REALFORM'));
    const row = auditRows.find((item) => item.tool === 'read_file');
    assert.ok(row.reason.includes('deny=real'));
  } finally {
    await cleanup(root, alias);
  }
});

test('双普通联结点正例保持可读', async () => {
  const { root, tools } = await makeToolkit('dsafm-deny-plain-');
  const docs = join(root, 'real-docs');
  const alias = join(root, 'docs-link');
  try {
    await mkdir(docs);
    await writeFile(join(docs, 'readme.txt'), 'SYNTHETIC_PLAIN_README');
    await linkTo(docs, alias);
    const result = await tools.run('read_file', { path: join(alias, 'readme.txt') });
    assert.equal(result.denied, false);
    assert.equal(result.isError, false);
    assert.ok(result.text.includes('SYNTHETIC_PLAIN_README'));
  } finally {
    await cleanup(root, alias);
  }
});

test('DSH 数据根围栏：字面形态命中', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-fence-literal-');
  try {
    await mkdir(join(root, 'fake-home'));
    const result = await tools.run('read_file', { path: join(root, 'fake-home', 'sessions', 'x') });
    assert.equal(result.denied, true);
    const row = auditRows.find((item) => item.tool === 'read_file');
    assert.ok(row.reason.includes('deny=dsh-home'));
  } finally {
    await cleanup(root);
  }
});

test('DSH 数据根围栏：真实形态命中（联结点进入，真实路径落物理根内）', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-fence-alias-');
  const home = join(root, 'fake-home');
  const alias = join(root, 'home-link');
  try {
    await mkdir(join(home, 'sessions'), { recursive: true });
    await writeFile(join(home, 'sessions', 'x'), 'SYNTHETIC_HOME_SESSION');
    await linkTo(home, alias);
    const result = await tools.run('read_file', { path: join(alias, 'sessions', 'x') });
    assert.equal(result.denied, true);
    assert.ok(!result.text.includes('SYNTHETIC_HOME_SESSION'));
    const row = auditRows.find((item) => item.tool === 'read_file');
    assert.ok(row.reason.includes('deny=dsh-home'));
  } finally {
    await cleanup(root, alias);
  }
});

test('DSH 数据根不存在时按字面围栏拒止', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-fence-missing-');
  try {
    // fake-home 未创建：根没有 realpath，围栏只有字面形态，根下路径仍按字面拒止。
    const result = await tools.run('read_file', { path: join(root, 'fake-home', 'nope.txt') });
    assert.equal(result.denied, true);
    const row = auditRows.find((item) => item.tool === 'read_file');
    assert.ok(row.reason.includes('deny=dsh-home'));
  } finally {
    await cleanup(root);
  }
});

test('不存在路径按字面拒止，不能用「不存在」绕过清单', async () => {
  const { root, tools } = await makeToolkit('dsafm-deny-missing-');
  try {
    const result = await tools.run('read_file', { path: join(root, 'missing', '.ssh', 'config') });
    assert.equal(result.denied, true);
  } finally {
    await cleanup(root);
  }
});

test('NTFS 流后缀写法：敏感名拒止、普通名不扩大', async () => {
  const { root, tools } = await makeToolkit('dsafm-deny-stream-');
  const dir = join(root, 'streams');
  try {
    await mkdir(dir);
    await writeFile(join(dir, 'settings.yaml'), 'SYNTHETIC_STREAM_SETTINGS');
    await writeFile(join(dir, 'notes.txt'), 'SYNTHETIC_STREAM_NOTES');
    const denied = await tools.run('read_file', { path: join(dir, 'settings.yaml::$DATA') });
    assert.equal(denied.denied, true);
    assert.ok(!denied.text.includes('SYNTHETIC_STREAM_SETTINGS'));
    const plain = await tools.run('read_file', { path: join(dir, 'notes.txt:s') });
    assert.equal(plain.denied, false);
  } finally {
    await cleanup(root);
  }
});

test('大小写变体同样拒止（独立目录避免大小写同名折叠）', async () => {
  const { root, tools } = await makeToolkit('dsafm-deny-case-');
  const upperDir = join(root, 'upper-ssh');
  const settingsDir = join(root, 'upper-settings');
  try {
    await mkdir(join(upperDir, '.SSH'), { recursive: true });
    await writeFile(join(upperDir, '.SSH', 'config'), 'SYNTHETIC_CASE_SSH');
    await mkdir(settingsDir);
    await writeFile(join(settingsDir, 'SETTINGS.YAML'), 'SYNTHETIC_CASE_SETTINGS');
    const sshResult = await tools.run('read_file', { path: join(upperDir, '.SSH', 'config') });
    assert.equal(sshResult.denied, true);
    assert.ok(!sshResult.text.includes('SYNTHETIC_CASE_SSH'));
    const settingsResult = await tools.run('read_file', { path: join(settingsDir, 'SETTINGS.YAML') });
    assert.equal(settingsResult.denied, true);
    assert.ok(!settingsResult.text.includes('SYNTHETIC_CASE_SETTINGS'));
  } finally {
    await cleanup(root);
  }
});

test('glob 逐条目拒止：敏感命中被过滤、普通文件保留', async () => {
  const { root, tools } = await makeToolkit('dsafm-glob-deny-');
  const store = join(root, 'store');
  try {
    await mkdir(store);
    await writeFile(join(store, 'a.pem'), 'SYNTHETIC_PEM_CONTENT');
    await writeFile(join(store, 'b.txt'), 'SYNTHETIC_PLAIN_B');
    const result = await tools.run('glob', { pattern: 'store/**' });
    assert.ok(!result.text.includes('a.pem'));
    assert.ok(result.text.includes('b.txt'));
  } finally {
    await cleanup(root);
  }
});

test('grep 逐文件拒止：敏感文件内容不进结果', async () => {
  const { root, tools } = await makeToolkit('dsafm-grep-deny-');
  const store = join(root, 'store');
  try {
    await mkdir(store);
    await writeFile(join(store, 'id_rsa'), `${NEEDLE}\n`);
    await writeFile(join(store, 'plain.txt'), 'nothing relevant\n');
    const result = await tools.run('grep', { pattern: NEEDLE, path: store });
    assert.ok(!result.text.includes(NEEDLE));
  } finally {
    await cleanup(root);
  }
});

let bigTree;
let rawTree;
let flatTree;

before(async () => {
  // 大树：root 下平铺 4005 个零填充目录 d0000–d4004（零填充使 NTFS 按名排序即数值序，
  // root 计入 scanned，d4004 落在 4000 目录数预算之外）；d0001–d0003 各放一个匹配串
  // 文件，d4004 放含同一匹配串的 tail.txt，全树共 4 个文件。预算内/外的确定性依赖
  // NTFS readdir 按名排序，Node 对 readdir 顺序无契约——换文件系统或 Node 行为变化时
  // 按此注释排查。
  bigTree = await mkdtemp(join(tmpdir(), 'dsafm-walk-big-'));
  for (let index = 0; index <= 4004; index += 1) {
    await mkdir(join(bigTree, `d${String(index).padStart(4, '0')}`));
  }
  for (const dir of ['d0001', 'd0002', 'd0003']) {
    await writeFile(join(bigTree, dir, 'needle.txt'), `${NEEDLE}\n`);
  }
  await writeFile(join(bigTree, 'd4004', 'tail.txt'), `${NEEDLE}\n`);
  // 原始候选树：单目录 2200 个文件（2100 填充 + 100 hit），用于原始候选收集上限 2000。
  rawTree = await mkdtemp(join(tmpdir(), 'dsafm-walk-raw-'));
  for (let index = 0; index < 2100; index += 1) {
    await writeFile(join(rawTree, `fill-${String(index).padStart(4, '0')}.txt`), 'filler\n');
  }
  for (let index = 0; index < 100; index += 1) {
    await writeFile(join(rawTree, `hit-${String(index).padStart(3, '0')}.txt`), 'hit candidate\n');
  }
  // 并列树：root 下平铺 4005 个空目录，300 个 c-XXX.txt 与目录同级混排在 root——
  // rel 无目录前缀，锚定过滤式 c-* 全部命中；构造不依赖 readdir 顺序。
  flatTree = await mkdtemp(join(tmpdir(), 'dsafm-walk-flat-'));
  for (let index = 0; index <= 4004; index += 1) {
    await mkdir(join(flatTree, `d${String(index).padStart(4, '0')}`));
  }
  for (let index = 0; index < 300; index += 1) {
    await writeFile(join(flatTree, `c-${String(index).padStart(3, '0')}.txt`), 'parallel candidate\n');
  }
});

after(async () => {
  await rm(bigTree, { recursive: true, force: true });
  await rm(rawTree, { recursive: true, force: true });
  await rm(flatTree, { recursive: true, force: true });
});

function treeTools(root) {
  return createReadonlyTools({
    rootDir: root,
    lang: 'en',
    timeoutMs: 30000,
    dshHomeOf: () => join(root, 'no-home'),
  });
}

test('完整无匹配不带任何说明', async () => {
  const small = await mkdtemp(join(tmpdir(), 'dsafm-walk-small-'));
  try {
    await writeFile(join(small, 'plain-a.txt'), 'plain content\n');
    await writeFile(join(small, 'plain-b.txt'), 'other plain\n');
    const tools = treeTools(small);
    const result = await tools.run('grep', { pattern: ABSENT, path: small });
    assert.equal(result.isError, false);
    assert.ok(!result.text.includes(ABSENT));
    assert.ok(!result.text.includes(WALK_LIMIT));
  } finally {
    await rm(small, { recursive: true, force: true });
  }
});

test('遍历未停止时有命中、无预算说明', async () => {
  const small = await mkdtemp(join(tmpdir(), 'dsafm-walk-hit-'));
  try {
    await writeFile(join(small, 'needle.txt'), `${NEEDLE}\n`);
    await writeFile(join(small, 'plain.txt'), 'plain content\n');
    const tools = treeTools(small);
    const result = await tools.run('grep', { pattern: NEEDLE, path: small });
    assert.ok(result.text.includes(NEEDLE));
    assert.ok(!result.text.includes(WALK_LIMIT));
  } finally {
    await rm(small, { recursive: true, force: true });
  }
});

test('有匹配但遍历不完整：命中在场且预算说明在场，预算外路径缺席', async () => {
  const tools = treeTools(bigTree);
  const result = await tools.run('grep', { pattern: NEEDLE, path: bigTree });
  assert.ok(result.text.includes('d0001'));
  assert.ok(result.text.includes(WALK_LIMIT));
  assert.ok(!result.text.includes('d4004'));
});

test('无匹配且遍历不完整：空结果必须声明不完整', async () => {
  const tools = treeTools(bigTree);
  const result = await tools.run('grep', { pattern: ABSENT, path: bigTree });
  assert.equal(result.isError, false);
  assert.ok(!result.text.includes(ABSENT));
  assert.ok(result.text.includes(WALK_LIMIT));
});

test('预取消按取消结算，不携带尾部说明', async () => {
  const tools = treeTools(bigTree);
  const controller = new AbortController();
  controller.abort();
  const result = await tools.run('grep', { pattern: NEEDLE, path: bigTree }, controller.signal);
  assert.equal(result.isError, true);
  assert.ok(result.text.includes('Call cancelled'));
  assert.ok(!result.text.includes(WALK_LIMIT));
});

test('原始候选收集上限显示 n=2000，不误标目录数预算', async () => {
  const tools = treeTools(rawTree);
  const result = await tools.run('grep', { pattern: ABSENT, path: rawTree, glob: 'hit-*' });
  assert.ok(result.text.includes(TRUNCATED_2000));
  assert.ok(!result.text.includes(WALK_LIMIT));
});

test('工作者候选上限与目录数预算两个说明同场并列（末位顺序）', async () => {
  const tools = treeTools(flatTree);
  const result = await tools.run('grep', { pattern: ABSENT, path: flatTree, glob: 'c-*' });
  assert.ok(result.text.includes(TRUNCATED_200));
  assert.ok(result.text.includes(WALK_LIMIT));
  assert.ok(result.text.indexOf(WALK_LIMIT) > result.text.indexOf(TRUNCATED_200));
});

test('命中满额与遍历不完整两条说明并列（末位顺序）', async () => {
  const tools = treeTools(bigTree);
  const result = await tools.run('grep', { pattern: NEEDLE, path: bigTree, maxMatches: 3 });
  assert.ok(result.text.includes(FIRST_3));
  assert.ok(result.text.includes(WALK_LIMIT));
  assert.ok(result.text.indexOf(WALK_LIMIT) > result.text.indexOf(FIRST_3));
});

test('单文件目标无遍历、无预算说明（尾文件直接搜索对照）', async () => {
  const tools = treeTools(bigTree);
  const result = await tools.run('grep', { pattern: NEEDLE, path: join(bigTree, 'd4004', 'tail.txt') });
  assert.ok(result.text.includes(NEEDLE));
  assert.ok(!result.text.includes(WALK_LIMIT));
});

// ── 目标级敏感围栏的终句柄观测（绑定面真机，design §3.4「路径」段） ─────────────
//
// 真实 koffi＋系统临时目录内的自建合成 fixture；敏感根一律为注入 dshHomeOf 指向的
// 伪造目录（afm-home-*），与生产 DSH_HOME 无关、不触碰真实用户数据。反例形态对齐
// 受控实验（路径原子边界验收结论的两条反例）：①授权根在会话持有根句柄期间被整体
// rename 进敏感根，同一字面路径读取不再放行（字面授权路径照旧映射旧根键、根观测值
// 已陈旧——退回根级观测值复用的实现在此装置变红）；②敏感根在工作区内、敏感目录段
// 以 8.3 短名拼写访问（短名是目录项别名、不是重解析点，逐段拒绝 reparse 不拦，字面
// 围栏也不认短名拼写）不再放行。短名装置带可用性守卫：卷禁用 8.3 或 '.dsh' 未取得
// 短名形态时按装置缺席跳过并注明（离线等价物在 readonly-tools.test.mjs 的假件块）。
// 非 Windows 或 koffi 不可解析时整块跳过。

import { createLocalEvidenceSession } from '../lib/local-evidence.js';
import { renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/** 真实 koffi（node_modules 自带；非 Windows 或不可解析返回 null）。 */
async function loadRealKoffi() {
  if (process.platform !== 'win32') return null;
  try {
    return (await import(new URL('../node_modules/koffi/index.js', import.meta.url).href)).default;
  } catch {
    return null;
  }
}

/** 生产同构装配：真实 koffi＋localEvidence 会话＋只读工具；dshHomeOf 注入伪造敏感根。 */
function makeBoundKit(koffi, { cwd, home }) {
  const audits = [];
  const session = createLocalEvidenceSession({
    session: { header: { cwd } },
    koffi,
    platform: 'win32',
  });
  const tools = createReadonlyTools({
    rootDir: cwd,
    localEvidence: session,
    dshHomeOf: () => home,
    timeoutMs: 60000,
    audit: (fields) => audits.push(fields),
  });
  const context = () => ({ rootDir: cwd, lang: 'en', toolTimeoutMs: 60000, localEvidence: session });
  return { session, tools, context, audits };
}

/** 8.3 短名查询（GetShortPathNameW 同步调用；失败或贴上界返回 null）。 */
function makeShortPathOf(koffi) {
  const kernel32 = koffi.load('kernel32.dll');
  const PVOID = koffi.pointer(koffi.opaque());
  const getShortPathNameW = kernel32.func('__stdcall', 'GetShortPathNameW', 'uint32', ['str16', PVOID, 'uint32']);
  return (winPath) => {
    const buffer = koffi.alloc('char16', 1024);
    try {
      const length = getShortPathNameW(winPath, buffer, 1024);
      if (length === 0 || length >= 1024) return null;
      return koffi.decode.string16(buffer, length);
    } finally {
      koffi.free(buffer);
    }
  };
}

test('反例①（真机绑定面）：根被 rename 进敏感根后同字面路径 read_file／list_dir(根)／grep 单文件均拒止', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席（离线等价物在 readonly-tools.test.mjs）');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-obs-a-'));
  const ws = join(root, 'ws');
  const home = join(root, 'afm-home-a', '.dsh');
  await mkdir(join(ws, 'sub'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(ws, 'sub', 'note.txt'), 'SYNTHETIC_OBS_A_NEEDLE\n');
  const { session, tools, context, audits } = makeBoundKit(koffi, { cwd: ws, home });
  try {
    // 对照：移动前正常读取（同时完成会话根注册——根句柄此后被会话持有）。
    const before = await tools.run('read_file', { path: join(ws, 'sub', 'note.txt') }, null, context());
    assert.equal(before.isError, false, '移动前正常读取（对照）');
    assert.ok(before.text.includes('SYNTHETIC_OBS_A_NEEDLE'));

    // 整根 rename 进伪造敏感根（目录句柄 share-all 允许改名；失败即装置红）。
    await rename(ws, join(home, 'ws'));

    // 同一字面路径再读：映射按字符串 containment 仍落旧根键、打开经钉住的根句柄逐段
    // 相对解析——终句柄观测此刻落在敏感根 NT 围栏内，按 root-rejected 拒止。
    const read = await tools.run('read_file', { path: join(ws, 'sub', 'note.txt') }, null, context());
    assert.equal(read.denied, true, '同字面路径读取须强制拒绝');
    assert.ok(!read.text.includes('SYNTHETIC_OBS_A_NEEDLE'), '正文不出');
    assert.ok(audits.some((row) => row.tool === 'read_file' && row.reason.includes('deny=root-rejected')), 'root-rejected 随审计行');

    // 根自身枚举（空段链）重观测：根被移动后该次枚举的观测值同样命中围栏。
    const list = await tools.run('list_dir', { path: ws }, null, context());
    assert.equal(list.denied, true, '根枚举重观测面同样拒止');
    assert.ok(!list.text.includes('sub'), '枚举结果不出');

    const grep = await tools.run('grep', { path: join(ws, 'sub', 'note.txt'), pattern: 'SYNTHETIC' }, null, context());
    assert.equal(grep.denied, true, 'grep 单文件目标同样拒止');
    assert.ok(!grep.text.includes('SYNTHETIC_OBS_A_NEEDLE'));
  } finally {
    await session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('反例②（真机绑定面）：敏感根在工作区内、敏感段以 8.3 短名拼写访问均拒止（短名不可用则注明跳过）', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席（离线等价物在 readonly-tools.test.mjs）');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-obs-b-'));
  const ws = join(root, 'ws');
  const home = join(ws, '.dsh');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(join(home, 'sessions', 's1.log'), 'SYNTHETIC_OBS_B_SECRET\n');
  const shortPathOf = makeShortPathOf(koffi);
  const homeShort = shortPathOf(home);
  const dshShortName = homeShort === null ? null : basename(homeShort);
  if (dshShortName === null || dshShortName.toLowerCase() === '.dsh') {
    // 守卫如实：卷禁用 8.3 或 '.dsh' 目录项未取得短名形态（多数卷对 ≤8.3 的名字不生成
    // 别名；实验环境曾观测到 DSH~1 形态）——装置缺席不计为通过。
    t.skip(`未取得 '.dsh' 的 8.3 短名形态（probe=${homeShort ?? 'null'}）：卷未启用 8.3 或该名字无别名`);
    await rm(root, { recursive: true, force: true }).catch(() => {});
    return;
  }
  const { session, tools, context, audits } = makeBoundKit(koffi, { cwd: ws, home });
  try {
    // 长名前缀＋短名敏感段＋长名后缀：字面不含 '.dsh'（字面围栏与名称清单不命中的
    // 装置自证），逐段打开对短名目录项别名成功（非 reparse），终句柄观测归一长名后
    // 落在敏感根 NT 围栏内。
    const target = join(ws, dshShortName, 'sessions', 's1.log');
    assert.ok(!target.toLowerCase().includes('.dsh'), '装置自证：字面路径不含敏感段长名');
    const read = await tools.run('read_file', { path: target }, null, context());
    assert.equal(read.denied, true, '短名段访问须强制拒绝');
    assert.ok(!read.text.includes('SYNTHETIC_OBS_B_SECRET'), '正文不出');
    assert.ok(audits.some((row) => row.tool === 'read_file' && row.reason.includes('deny=root-rejected')), 'root-rejected 随审计行');

    const list = await tools.run('list_dir', { path: join(ws, dshShortName) }, null, context());
    assert.equal(list.denied, true, 'list_dir 短名目录同样拒止');

    const grep = await tools.run('grep', { path: target, pattern: 'SYNTHETIC' }, null, context());
    assert.equal(grep.denied, true, 'grep 单文件目标同样拒止');
    assert.ok(!grep.text.includes('SYNTHETIC_OBS_B_SECRET'));
  } finally {
    await session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('名称形态①（真机绑定面）：授权根中间段 junction 被内核跟随、物理落合成 .ssh——根级名称命中整根拒止（终句柄名称拒止）', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席（离线等价物在 readonly-tools.test.mjs 假件块）');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-name-a-'));
  const home = join(root, 'afm-home-na', '.dsh');
  const sshDir = join(root, 'sens', '.ssh');
  const wsInside = join(sshDir, 'ws');
  await mkdir(wsInside, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(wsInside, 'known_hosts'), 'SYNTHETIC_NAME_A_NEEDLE\n');
  const link = join(root, 'link');
  await symlink(sshDir, link, 'junction');
  // 授权根字面＝link\ws：根按完整 NT 名一次打开，中间段 junction 被内核跟随（逐段相对
  // 打开的末段保护对根中间段不生效——design §3.4「平台」限制），根句柄实际落在
  // sens\.ssh\ws——根级围栏按物理路径过名称清单命中，整根不可用。
  const grantedRoot = join(link, 'ws');
  const { session, tools, context, audits } = makeBoundKit(koffi, { cwd: grantedRoot, home });
  try {
    // 装置自证：授权根的字面路径不含 '.ssh' 段（字面判定不命中的前提）。
    assert.ok(!grantedRoot.toLowerCase().includes('.ssh'), '装置自证：授权根字面不含敏感段');
    const read = await tools.run('read_file', { path: join(grantedRoot, 'known_hosts') }, null, context());
    assert.equal(read.denied, true, '授权根物理落 .ssh：读取须强制拒绝');
    assert.ok(!read.text.includes('SYNTHETIC_NAME_A_NEEDLE'), '正文不出');
    assert.ok(audits.some((row) => row.tool === 'read_file' && row.reason.includes('deny=root-rejected')), 'root-rejected 随审计行（根级名称命中）');
  } finally {
    await session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('名称形态②（真机绑定面）：根登记后 rename 进合成 .ssh——终柄名称命中拒止、四工具同判（终句柄名称拒止）', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席（离线等价物在 readonly-tools.test.mjs 假件块）');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-name-b-'));
  const ws = join(root, 'ws');
  const home = join(root, 'afm-home-nb', '.dsh');
  const sshDir = join(root, 'sens', '.ssh');
  await mkdir(join(ws, 'sub'), { recursive: true });
  await mkdir(sshDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(ws, 'sub', 'note.txt'), 'SYNTHETIC_NAME_B_NEEDLE\n');
  const { session, tools, context, audits } = makeBoundKit(koffi, { cwd: ws, home });
  try {
    // 装置自证：移动前的字面路径不含 '.ssh' 段（终柄命中不依赖字面形态的前提）。
    assert.ok(!ws.toLowerCase().includes('.ssh'), '装置自证：字面路径不含敏感段');
    // 对照：移动前正常读取（同时完成会话根注册——根句柄此后被会话持有）。
    const before = await tools.run('read_file', { path: join(ws, 'sub', 'note.txt') }, null, context());
    assert.equal(before.isError, false, '移动前正常读取（对照）');

    // 同卷 rename 进合成 .ssh：字面路径照旧 containment 命中旧根键、根句柄钉住跟随移动、
    // 根级观测值陈旧——终句柄观测的最终路径含 '.ssh' 段，按名称清单命中（终柄敏感名）。
    renameSync(ws, join(sshDir, 'moved'));

    const read = await tools.run('read_file', { path: join(ws, 'sub', 'note.txt') }, null, context());
    assert.equal(read.denied, true, '移动后同字面路径读取须强制拒绝');
    assert.ok(!read.text.includes('SYNTHETIC_NAME_B_NEEDLE'), '正文不出');
    assert.ok(audits.some((row) => row.tool === 'read_file' && /deny=directory \.?ssh/iu.test(row.reason ?? '')), '终柄名称命中随审计行（directory .ssh）');

    const grep = await tools.run('grep', { path: join(ws, 'sub', 'note.txt'), pattern: 'SYNTHETIC' }, null, context());
    assert.equal(grep.denied, true, 'grep 单文件目标同样拒止');
    assert.ok(!grep.text.includes('SYNTHETIC_NAME_B_NEEDLE'));

    const list = await tools.run('list_dir', { path: ws }, null, context());
    assert.equal(list.denied, true, '根枚举重观测面同样拒止');
    assert.ok(!list.text.includes('sub'), '枚举结果不出');

    // glob：遍历侧 walkBound 的终柄观测对每个目录执行——根句柄虽钉住可用，终柄路径已含
    // '.ssh' 段，按终柄敏感名跳过整个目录（skippedFenced），匹配结果不含敏感路径。
    const globbed = await tools.run('glob', { pattern: '**/note.txt' }, null, context());
    assert.equal(globbed.isError, false, 'glob 形态不是错误结算（空匹配如实呈现）');
    assert.ok(!globbed.text.includes('note.txt'), 'glob 不返回敏感目录下路径（四工具同判）');
  } finally {
    await session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('正对照（真机绑定面）：junction→reparse 拒止、根本身在敏感根内 root-rejected、范围内普通读取正常', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-obs-c-'));
  const insideRoot = await mkdtemp(join(tmpdir(), 'afm-obs-d-'));
  const ws = join(root, 'ws');
  const home = join(root, 'afm-home-c', '.dsh');
  const insideHome = join(insideRoot, 'afm-home-d', '.dsh');
  await mkdir(join(ws, 'sub'), { recursive: true });
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(insideHome, 'ws', 'sub'), { recursive: true });
  await writeFile(join(ws, 'sub', 'a.txt'), 'SYNTHETIC_OBS_C_NEEDLE\n');
  await writeFile(join(home, 'sessions', 's1.log'), 'SYNTHETIC_OBS_C_SECRET\n');
  await writeFile(join(insideHome, 'ws', 'sub', 'a.txt'), 'SYNTHETIC_OBS_D_NEEDLE\n');
  const link = join(ws, 'link');
  await symlink(home, link, 'junction');
  const kit = makeBoundKit(koffi, { cwd: ws, home });
  const insideKit = makeBoundKit(koffi, { cwd: join(insideHome, 'ws'), home: insideHome });
  try {
    // 范围内普通读取正常。
    const normal = await kit.tools.run('read_file', { path: join(ws, 'sub', 'a.txt') }, null, kit.context());
    assert.equal(normal.isError, false, '范围内普通读取正常（对照）');
    assert.ok(normal.text.includes('SYNTHETIC_OBS_C_NEEDLE'));
    // 联结点指向敏感根：逐段拒绝 reparse 先拦（不可核验形态，不是终观测命中）。
    const viaJunction = await kit.tools.run('read_file', { path: join(ws, 'link', 'sessions', 's1.log') }, null, kit.context());
    assert.equal(viaJunction.isError, true, 'junction 段打开即拒');
    assert.ok(!viaJunction.text.includes('SYNTHETIC_OBS_C_SECRET'), '正文不出');
    // 根本身在敏感根内：根级围栏 root-rejected（既有正例保持）。
    const inside = await insideKit.tools.run('read_file', { path: join(insideHome, 'ws', 'sub', 'a.txt') }, null, insideKit.context());
    assert.equal(inside.denied, true, '根本身在敏感根内 root-rejected');
    assert.ok(!inside.text.includes('SYNTHETIC_OBS_D_NEEDLE'));
  } finally {
    await kit.session.dispose().catch(() => {});
    await insideKit.session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
    await rm(insideRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('性能粗计时（真机绑定面）：1.33MB 量级连续分页读取不回归（宽松上界，不承诺微基准）', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-obs-perf-'));
  const ws = join(root, 'ws');
  const home = join(root, 'afm-home-perf', '.dsh');
  await mkdir(ws, { recursive: true });
  await mkdir(home, { recursive: true });
  const size = Math.floor(1.33 * 1024 * 1024);
  await writeFile(join(ws, 'bulk.txt'), Buffer.alloc(size, 0x41));
  const { session, tools, context } = makeBoundKit(koffi, { cwd: ws, home });
  try {
    // 装置自证：工具面对该文件的读取可用（首次整读受 1MiB 工具面上限约束不影响本计时——
    // 计时对象是受限读绑定层的连续分页：一次终句柄打开＋一次终路径观测＋21 次 64KiB 读）。
    const probe = await tools.run('read_file', { path: join(ws, 'bulk.txt'), limit: 64 * 1024 }, null, context());
    assert.ok(probe.isError !== true || probe.text.length >= 0, '工具面探测不崩溃');
    const opened = await session.openFile(join(ws, 'bulk.txt'));
    assert.ok(opened.sizeBytes >= size, '绑定句柄尺寸可达');
    const started = Date.now();
    let pages = 0;
    for (let offset = 0; offset < size; offset += 64 * 1024) {
      const chunk = await session.read(opened.id, offset, 64 * 1024);
      assert.ok(chunk.bytes.length > 0, `第 ${pages} 页读取非空`);
      pages += 1;
    }
    const elapsed = Date.now() - started;
    await session.close(opened.id).catch(() => {});
    // 宽松上界：只防数量级回归（真实成本以毫秒计），不承诺微基准；到界即装置红，不回裁。
    assert.ok(elapsed < 30000, `${pages} 页连续分页读取 ${elapsed}ms 超出宽松上界`);
    t.diagnostic(`perf: ${pages} 页 × 64KiB（${size}B）绑定分页读取耗时 ${elapsed}ms`);
  } finally {
    await session.dispose().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('名映射闭合（真机绑定面）：subst 第二盘符上敏感根前缀可得、反例①形态仍拒止', async (t) => {
  const koffi = await loadRealKoffi();
  if (koffi === null) {
    t.skip('非 Windows 或 koffi 不可解析：真机装置缺席（离线注入式覆盖在 readonly-tools.test.mjs）');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'afm-obs-subst-'));
  const backing = join(root, 'backing');
  const ws = join(backing, 'ws');
  const home = join(backing, 'sens', 'home');
  await mkdir(join(ws, 'sub'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(ws, 'sub', 'note.txt'), 'SYNTHETIC_OBS_SUBST_NEEDLE\n');
  // subst 是用户级命令，但受限沙箱可能拦进程创建；失败按装置缺席跳过（注明）。
  let drive = null;
  for (const candidate of ['X:', 'Y:', 'W:']) {
    const mapped = spawnSync('subst', [candidate, backing], { encoding: 'utf8' });
    if (mapped.status === 0) {
      drive = candidate;
      break;
    }
  }
  if (drive === null) {
    t.skip('subst 盘符映射不可用（命令被沙箱拦截或环境不允许）：真机名映射形态缺席，离线注入式用例已覆盖 QueryDosDeviceW 路径');
    await rm(root, { recursive: true, force: true }).catch(() => {});
    return;
  }
  const { session, tools, context } = makeBoundKit(koffi, { cwd: `${drive}\\ws`, home: `${drive}\\sens\\home` });
  try {
    // 对照：subst 盘上的工作区正常读取（注册根、根观测都在 subst 盘上）。
    const before = await tools.run('read_file', { path: `${drive}\\ws\\sub\\note.txt` }, null, context());
    assert.equal(before.isError, false, 'subst 盘上正常读取（对照）');
    // 反例①形态：整根 rename 进 subst 盘上的敏感根——敏感根 NT 前缀经 QueryDosDeviceW
    // 名映射（X: → \??\C:\…\backing → 递归 C: 卷设备）闭合，终观测命中围栏。
    renameSync(`${drive}\\ws`, `${drive}\\sens\\home\\ws`);
    const read = await tools.run('read_file', { path: `${drive}\\ws\\sub\\note.txt` }, null, context());
    assert.equal(read.denied, true, 'subst 第二盘符下反例①形态须强制拒绝');
    assert.ok(!read.text.includes('SYNTHETIC_OBS_SUBST_NEEDLE'), '正文不出');
  } finally {
    await session.dispose().catch(() => {});
    spawnSync('subst', [drive, '/D']);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
