import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, rmdir, opendir, realpath } from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createReadonlyTools } from '../lib/readonly-tools.js';

/**
 * 「检查对象＝读取对象」绑定纪律的专项测试（design §3.4）——**fs 直测回退面**。
 *
 * 本文件的 helper（makeToolkit）不注入 localEvidence，四个工具走 node:fs 直测回退
 * （realpath→open→重判→stat 身份的多次检查，即 openVerified）；该序列非原子，design
 * §3.4 的路径原子反例（判定后切出、复查前切回、stat 前再切出的三次切换）已证明可
 * 欺骗多次检查——生产范围隔离不由本面承担（生产经 NT 父句柄逐段相对打开＋拒绝
 * 重解析，其真机正反例另行验证，本文件不冒充该保证）。下列两种切换反例验证的是
 * 直测面在该序列下能识破的绑定行为，不是生产竞态验收。
 *
 * 核心场景是只读取证的 TOCTOU：模型路径中的联结点（junction）段在「拒止判定之后、
 * 内容读取之前」被并发改指。直测面的绑定序列：打开的是判定一的 realpath 物理解析产物
 * （模型路径中的联结点段已被消除，打开后的翻转不影响句柄）；句柄 fstat 后对原路径重跑
 * 判定（判定二）；判定二真实路径的 stat 身份（dev/ino）与句柄一致才从句柄读取——该
 * 序列对三次切换反例不设防（见上段），用例只钉住它设计覆盖的两种一次翻转形态。
 *
 * 翻转的确定性注入：checkDenied 每次判定恰好调用一次注入的 dshHomeOf（取 DSH 数据根），
 * 在第 N 次调用（即第 N 次判定）时同步执行翻转——翻转落在判定一与判定二之间或读取途中，
 * 不靠定时器竞速。翻转本身用同步改名实现，不依赖同步建联结点（部分 Windows 环境的同步
 * symlinkSync 会把联结点物化成目录副本）：
 * - 「换对象不改字符串」（swap）：联结点指向真实目录 stable，把另一个真实目录改名顶替
 *   stable——判定一与判定二解析出的路径字符串相同、物理对象不同，只有 dev/ino 身份比对
 *   能识破（朴素的前后字符串一致会被骗过，design §3.2 论证的原攻击形态）。
 * - 「改指换字符串」（repoint）：预先异步建好两条联结点，同步改名互换——解析出的真实
 *   路径字符串随之变化（拒止命中与 list_dir 字符串核验的测试形态）。
 *
 * 样本纪律与 readonly-deny-and-walk.test.mjs 相同：全部自造合成文本；联结点一律经
 * node:fs/promises 的 symlink 异步创建（Windows 用 junction 形态，不需特权）；构造是否
 * 成活用最小判别法核验（realpath(链接) 解析到目标即活链接），失败显式红；清理先卸链接
 * 本体再删样本根。名称拒止与遍历预算的常规回归由 readonly-deny-and-walk.test.mjs 与
 * readonly-tools.test.mjs 承担（设计 T5/T6），本文件不复测。
 */

const NEEDLE = 'SYNTHETIC_R7_NEEDLE';

/** 建样本根与配套工具集；dshHomeOf 注入计数，第 flipAt 次判定（1 起）时执行 flip。 */
function makeToolkit(root, flipAt, flip) {
  const auditRows = [];
  let calls = 0;
  const tools = createReadonlyTools({
    rootDir: root,
    lang: 'en',
    timeoutMs: 30000,
    dshHomeOf: () => {
      calls += 1;
      if (calls === flipAt) flip();
      return join(root, 'fake-home');
    },
    audit: (fields) => auditRows.push(fields),
  });
  return { tools, auditRows };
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

/** 清理样本根：先卸全部联结点本体，再删根（避免穿透链接删到目标）。 */
async function cleanup(root, links) {
  for (const link of links) await removeLink(join(root, link));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

/**
 * 「换对象不改字符串」布局：link → stable（真实目录）；stable/file.txt 为判定对象，
 * spare/decoy.txt 为顶替者。flip() 把两个**文件**换名（目录带打开句柄时改名会 EPERM，
 * 文件改名不受句柄影响）——判定二内部解析出的路径字符串全程不变，物理对象换成另一份。
 * 落点为判定二的 dshHomeOf 调用（该判定的 realpath 之后、身份核验 stat 之前）：打开的
 * 句柄是旧对象，判定二解析的字符串不变、stat 到的是新对象——只有 dev/ino 身份比对能识破。
 */
async function makeSwapCase(flipAt) {
  const root = await mkdtemp(join(tmpdir(), 'afm-swap-'));
  const stable = join(root, 'stable');
  const spare = join(root, 'spare');
  await mkdir(stable);
  await mkdir(spare);
  await writeFile(join(stable, 'file.txt'), `${NEEDLE} alpha\n`);
  await writeFile(join(spare, 'decoy.txt'), 'DECOY_BETA\n');
  const link = join(root, 'link');
  await linkTo(stable, link);
  const flip = () => {
    renameSync(join(stable, 'file.txt'), join(stable, 'moved.txt'));
    renameSync(join(spare, 'decoy.txt'), join(stable, 'file.txt'));
  };
  return { root, link, ...makeToolkit(root, flipAt, flip), links: ['link'] };
}

/**
 * 「改指换字符串」布局：link → dirA（在场）；linkB → dirB（预建、暂不在场）。flip() 同步
 * 改名互换两条联结点——此后 link 解析到 dirB，真实路径字符串变化。dirB 想触发拒止命中时
 * 放在 `.ssh` 命名的目录内（该段下全部拒止）。
 *
 * 落点必须是**判定一的 dshHomeOf 调用**：checkDenied 先做 realpath、后取数据根，翻转落在
 * 判定一的 realpath 之后＝判定一按改指前解析（干净）、判定二（全新 realpath）按改指后
 * 解析——正是「判定通过后、读取前改指」的攻击窗口。落在判定二会太晚（该判定的 realpath
 * 已完成，探针实证过：改指对判定二不生效、读取照常成功）。
 */
async function makeRepointCase(entriesB, flipAt, deniedTarget = false) {
  const root = await mkdtemp(join(tmpdir(), 'afm-repoint-'));
  const dirA = join(root, 'plain-a');
  const dirB = deniedTarget ? join(root, 'hidden', '.ssh') : join(root, 'plain-b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await writeFile(join(dirA, 'file.txt'), `${NEEDLE} alpha\n`);
  for (const [name, content] of Object.entries(entriesB ?? {})) await writeFile(join(dirB, name), content);
  const link = join(root, 'link');
  const linkB = join(root, 'link-b');
  await linkTo(dirA, link);
  await linkTo(dirB, linkB);
  const flip = () => {
    renameSync(link, join(root, 'link-gone'));
    renameSync(linkB, link);
  };
  return { root, link, ...makeToolkit(root, flipAt, flip), links: ['link', 'link-b', 'link-gone'] };
}

/** 最小判别法核验活链接：realpath(链接) 解析到目标（物化副本会解析回链接路径自身）。 */
async function assertLiveLink(link, target) {
  const through = await realpath(link);
  const expected = resolve(target);
  assert.equal(
    through.replaceAll('/', '\\').toLowerCase(),
    expected.replaceAll('/', '\\').toLowerCase(),
    `联结点未成活（解析回 ${through} 而非 ${expected}），本环境物化了目录副本——用例前提不成立，显式红`,
  );
}

test('T1a 基线：无翻转时经联结点读取判定对象，审计无 unverified 标记', async () => {
  const scenario = await makeSwapCase(0);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'stable'));
    const result = await scenario.tools.run('read_file', { path: join(scenario.link, 'file.txt') });
    assert.equal(result.isError, false);
    assert.match(result.text, /SYNTHETIC_R7_NEEDLE alpha/);
    assert.doesNotMatch(result.text, /DECOY_BETA/);
    assert.equal(scenario.auditRows.at(-1).degraded, 'none');
    assert.doesNotMatch(scenario.auditRows.at(-1).reason, /unverified/);
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T1b 判定后换对象（路径字符串不变）：身份核验识破，按无法核实返回且不回显内容', async () => {
  // 打开（旧对象）→ 判定二 realpath（字符串不变）→ 文件换名 → 身份 stat 到新对象：
  // 朴素的前后字符串一致会被骗过；绑定序列按 dev/ino 身份识破，读取中止。
  const scenario = await makeSwapCase(2);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'stable'));
    const result = await scenario.tools.run('read_file', { path: join(scenario.link, 'file.txt') });
    assert.equal(result.isError, true);
    assert.equal(result.denied, false, '无法核实不是拒止命中');
    assert.match(result.text, /Cannot verify/u);
    assert.match(result.text, /neither a deny-list hit nor a safety conclusion/u);
    assert.doesNotMatch(result.text, /SYNTHETIC_R7_NEEDLE/);
    assert.doesNotMatch(result.text, /DECOY_BETA/);
    // 审计单列标记：与拒止命中（denied）和正常读取（none）都可区分。
    assert.equal(scenario.auditRows.at(-1).degraded, 'unverified');
    assert.match(scenario.auditRows.at(-1).reason, /unverified=yes/);
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T1c 判定一后改指到 .ssh 目标：判定二重跑命中拒止，按拒止返回且不读内容', async () => {
  const scenario = await makeRepointCase({ 'file.txt': 'DECOY_BETA\n' }, 1, true);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'plain-a'));
    const result = await scenario.tools.run('read_file', { path: join(scenario.link, 'file.txt') });
    assert.equal(result.isError, true);
    assert.equal(result.denied, true, '判定二重跑命中必须按拒止结算');
    assert.match(result.text, /Denied/u);
    assert.match(result.text, /\.ssh/u);
    assert.doesNotMatch(result.text, /SYNTHETIC_R7_NEEDLE/);
    assert.doesNotMatch(result.text, /DECOY_BETA/);
    assert.match(scenario.auditRows.at(-1).reason, /deny=/);
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T2a grep 单文件目标判定后换对象：按无法核实的错误结果返回，不进会话', async () => {
  // 单文件目标的核验失败不是「跳过候选」而是错误结果（design §5.2）。
  const scenario = await makeSwapCase(2);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'stable'));
    const result = await scenario.tools.run('grep', { pattern: NEEDLE, path: join(scenario.link, 'file.txt') });
    assert.equal(result.isError, true);
    assert.equal(result.denied, false);
    assert.match(result.text, /Cannot verify/u);
    assert.equal(scenario.auditRows.at(-1).degraded, 'unverified');
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T2b grep 目录候选判定后换对象：候选计入 skippedUnverified，尾部说明在场', async () => {
  // 判定计数：第 1 次＝基点，第 2 次＝候选判定一，第 3 次＝候选判定二（翻转落点——
  // 此时候选句柄已打开、判定二解析字符串不变、身份 stat 到新对象）。
  const scenario = await makeSwapCase(3);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'stable'));
    const result = await scenario.tools.run('grep', { pattern: 'SYNTHETIC|DECOY', path: scenario.link });
    assert.equal(result.isError, false, '候选级核验失败按跳过计数，不是错误');
    assert.doesNotMatch(result.text, /SYNTHETIC_R7_NEEDLE/);
    assert.doesNotMatch(result.text, /DECOY_BETA/);
    assert.match(result.text, /skipped: the checked path and the actually read file could not be verified/u);
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T2b-b 超大候选核验失败只计 unverified，不重复计大小上限（计数优先级）', async () => {
  // 大小上限分支位于绑定核验之后：先核验失败 continue 的候选不再进大小分支——
  // 同一候选恰好一次跳过计数，计因是无法核实而非超过 1 MiB。
  const root = await mkdtemp(join(tmpdir(), 'afm-swap-big-'));
  const stable = join(root, 'stable');
  const spare = join(root, 'spare');
  await mkdir(stable);
  await mkdir(spare);
  await writeFile(join(stable, 'big.txt'), `${NEEDLE} ${'x'.repeat(1024 * 1024 + 64)}\n`);
  await writeFile(join(spare, 'decoy.txt'), 'DECOY_BETA\n');
  const link = join(root, 'link');
  await linkTo(stable, link);
  const auditRows = [];
  let calls = 0;
  const tools = createReadonlyTools({
    rootDir: root,
    lang: 'en',
    timeoutMs: 30000,
    audit: (fields) => auditRows.push(fields),
    dshHomeOf: () => {
      calls += 1;
      if (calls === 3) {
        renameSync(join(stable, 'big.txt'), join(stable, 'moved.txt'));
        renameSync(join(spare, 'decoy.txt'), join(stable, 'big.txt'));
      }
      return join(root, 'fake-home');
    },
  });
  try {
    await assertLiveLink(link, stable);
    const result = await tools.run('grep', { pattern: NEEDLE, path: link });
    assert.equal(result.isError, false);
    assert.doesNotMatch(result.text, /SYNTHETIC_R7_NEEDLE/);
    assert.match(result.text, /could not be verified as the same object/u, '核验失败计入 skippedUnverified');
    assert.doesNotMatch(result.text, /larger than 1 MiB/u, '同一候选不得重复计大小上限（不双计）');
  } finally {
    await cleanup(root, ['link']);
  }
});

test('T2c grep 候选判定二命中拒止（候选判定一后改指到 .ssh 目标）：静默剔除，不计数不报错', async () => {
  // 翻转落在第 2 次（候选判定一的 realpath 之后）：候选带着干净判定一进入会话，
  // 判定二（第 3 次，全新 realpath）解析到 .ssh 目标 → 拒止 → 静默剔除。
  const scenario = await makeRepointCase({ 'file.txt': 'DECOY_BETA\n' }, 2, true);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'plain-a'));
    const result = await scenario.tools.run('grep', { pattern: NEEDLE, path: scenario.link });
    assert.equal(result.isError, false);
    assert.equal(result.text, '', '候选被拒止命中后无命中、无尾部说明（现状静默剔除口径）');
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T4 list_dir 判定一后改指：两次解析的真实路径不一致，按无法核实返回', async () => {
  // list_dir 无句柄身份可比（Dir 无 fstat），fs 直测面的核验是「opendir 后重判＋两次解析
  // 字符串一致」；改指翻转使判定二解析出不同真实路径——字符串一致是该直测面可达的最强
  // 核验（design §6）。本用例是直测面验证，不外推为生产 NT 绑定的原子保证。
  const scenario = await makeRepointCase({ 'b-inside.txt': 'y\n' }, 1);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'plain-a'));
    const result = await scenario.tools.run('list_dir', { path: scenario.link });
    assert.equal(result.isError, true);
    assert.equal(result.denied, false);
    assert.match(result.text, /Cannot verify/u);
    assert.equal(scenario.auditRows.at(-1).degraded, 'unverified');
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T7 流后缀：openPath 把流后缀拼回真实路径，默认流与具名 ADS 都读得到', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-stream-'));
  const tools = createReadonlyTools({ rootDir: root, lang: 'en', timeoutMs: 30000, dshHomeOf: () => join(root, 'fake-home') });
  try {
    const file = join(root, 'normal.txt');
    writeFileSync(file, `${NEEDLE} main\n`);
    writeFileSync(`${file}:ads`, 'ads side stream\n');
    const main = await tools.run('read_file', { path: `${file}::$DATA` });
    assert.equal(main.isError, false);
    assert.match(main.text, /SYNTHETIC_R7_NEEDLE main/);
    const ads = await tools.run('read_file', { path: `${file}:ads` });
    assert.equal(ads.isError, false);
    assert.match(ads.text, /ads side stream/);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('T8 判定二真实路径 stat 失败（判定一后改指到无同名文件的目标）：同样按无法核实返回', async () => {
  const scenario = await makeRepointCase({ 'other.txt': 'y\n' }, 1);
  try {
    await assertLiveLink(scenario.link, join(scenario.root, 'plain-a'));
    const result = await scenario.tools.run('read_file', { path: join(scenario.link, 'file.txt') });
    assert.equal(result.isError, true);
    assert.equal(result.denied, false);
    assert.match(result.text, /Cannot verify/u);
    assert.doesNotMatch(result.text, /SYNTHETIC_R7_NEEDLE/);
  } finally {
    await cleanup(scenario.root, scenario.links);
  }
});

test('T10 静态纪律：regex-worker 不再依赖 node:fs（全部文件 I/O 在主线程）', async () => {
  const source = await readFile(new URL('../lib/regex-worker.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]node:fs/u, '工作者不得导入 node:fs（绑定纪律：文件 I/O 全在主线程）');
  assert.doesNotMatch(source, /require\(['"]node:fs/u);
});

test('T12 opendir 流绑定：打开后改指不影响已打开流的枚举，新开路径跟随改指', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-dirbind-'));
  const dirA = join(root, 'plain-a');
  const dirB = join(root, 'plain-b');
  await mkdir(dirA);
  await mkdir(dirB);
  await writeFile(join(dirA, 'a-inside.txt'), 'x\n');
  await writeFile(join(dirB, 'b-inside.txt'), 'y\n');
  const link = join(root, 'link');
  const linkB = join(root, 'link-b');
  await linkTo(dirA, link);
  await linkTo(dirB, linkB);
  try {
    await assertLiveLink(link, dirA);
    const opened = await opendir(link);
    // 打开后改指：已打开的目录流绑定打开时的目录对象。
    renameSync(link, join(root, 'link-gone'));
    renameSync(linkB, link);
    const held = [];
    for await (const entry of opened) held.push(entry.name);
    assert.deepEqual([...held].sort(), ['a-inside.txt'], '已打开流仍枚举原目标');
    // 新开路径跟随改指——证明翻转确实生效（不靠正例自证）。
    const reopened = await opendir(link);
    const fresh = [];
    for await (const entry of reopened) fresh.push(entry.name);
    assert.deepEqual([...fresh].sort(), ['b-inside.txt'], '翻转后新开路径跟随改指');
  } finally {
    await cleanup(root, ['link', 'link-b', 'link-gone']);
  }
});

test('T13 目录目标行为保持：read_file 返回目录指引，grep 目录目标照常遍历命中', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-dirtarget-'));
  const tools = createReadonlyTools({ rootDir: root, lang: 'en', timeoutMs: 30000, dshHomeOf: () => join(root, 'fake-home') });
  try {
    await writeFile(join(root, 'note.txt'), `${NEEDLE} here\n`);
    const isDir = await tools.run('read_file', { path: root });
    assert.equal(isDir.isError, true);
    assert.equal(isDir.denied, false);
    assert.match(isDir.text, /is a directory; use list_dir/u);
    assert.doesNotMatch(isDir.text, /Cannot verify/u, '目录形态走既有指引，不误报无法核实');
    const grep = await tools.run('grep', { pattern: NEEDLE, path: root });
    assert.equal(grep.isError, false);
    assert.match(grep.text, /note\.txt:1: /u);
    assert.doesNotMatch(grep.text, /Cannot access/u, '目录目标不误报不可访问');
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('T3 基线：判定一命中（凭据基名）仍直接拒止，绑定序列不改变拒止语义', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-deny1-'));
  const tools = createReadonlyTools({ rootDir: root, lang: 'en', timeoutMs: 30000, dshHomeOf: () => join(root, 'fake-home') });
  try {
    await writeFile(join(root, 'id_rsa'), 'PRIVATE MATERIAL\n');
    const result = await tools.run('read_file', { path: 'id_rsa' });
    assert.equal(result.isError, true);
    assert.equal(result.denied, true);
    assert.match(result.text, /Denied/u);
    assert.doesNotMatch(result.text, /PRIVATE MATERIAL/);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
