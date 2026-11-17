import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createReadonlyTools } from '../lib/readonly-tools.js';
import { createLocalEvidenceSession, LOCAL_EVIDENCE_STATUS } from '../lib/local-evidence.js';
import { applyConfigMigration } from '../lib/config-migration.mjs';
import { RESTRICTED_READ_ERROR_CODES } from '../lib/restricted-read.js';
import { agentT } from '../lib/agent-texts.js';
import { createBudget } from '../lib/budget.mjs';
import {
  IO_REPARSE_TAG_SYMLINK,
  FakeKoffi,
  dirNode,
  fileNode,
  reparseFile,
} from './helpers/fake-koffi.mjs';

/**
 * 本地取证绑定接线测试（design §3.4「范围」＋受限读绑定接线的工具面）。
 *
 * 四个审查取证工具在携带本地取证读取会话（ctx.localEvidence）时的执行面：读取／枚举
 * 经绑定「根内相对打开」；正例覆盖工作区根内读、匹配行额外目录读、根目录重复枚举与
 * 跨页续读；反例覆盖根外 path-escape、root-changed、koffi 缺失 path-binding-unavailable、
 * 无会话 cwd workspace-unavailable、行 workspace 不匹配不生效与一行目录不串工作区。
 * 全部离线可跑（假 koffi＋虚拟文件系统，见 test/helpers/fake-koffi.mjs）；假件每次 NT
 * 调用经 setTimeout 排队，候选规模刻意保持小（grep kept 上限 200 逐文件打开在假件节奏
 * 下是秒级——真实句柄操作无此延迟，属假件节拍而非实现成本）。
 */

const WORKSPACE = 'C:\\work\\root';
const WORKSPACE_NT = '\\??\\C:\\work\\root';
const EXTRA = 'C:\\extra\\evi';
const EXTRA_NT = '\\??\\C:\\extra\\evi';
const OTHER_WS = 'C:\\other';
const OTHER_DIR = 'C:\\other\\w2evi';
const OTHER_NT = '\\??\\C:\\other\\w2evi';
const ISOLATED_HOME = 'C:\\isolated-fake-home';

/** 大文件：0–65535 为 'A'、其后为 'B'（截断与 offset/limit 判定用）。 */
function bigFile() {
  const content = Buffer.alloc(100000, 0x41);
  content.fill(0x42, 65536);
  return content;
}

/** 工作区树（读取／glob／grep 用例）：小文件＋目录＋大文件＋reparse 文件。 */
function workspaceTree() {
  return dirNode('root', [
    fileNode('a.txt', Buffer.from('workspace-a\n')),
    fileNode('note.md', Buffer.from('needle-in-workspace\n')),
    fileNode('big.txt', bigFile()),
    dirNode('docs', [fileNode('a.txt', Buffer.from('docs-alpha\n'))]),
    reparseFile('sym', IO_REPARSE_TAG_SYMLINK),
  ]);
}

/** 枚举用例树：250 条目录（有余量）＋恰好 200 条目录（无余量）。 */
function listTree() {
  return dirNode('root', [
    fileNode('a.txt', Buffer.from('workspace-a\n')),
    dirNode('many', Array.from({ length: 250 }, (_, index) =>
      fileNode(`f${String(index + 1).padStart(3, '0')}.txt`, Buffer.from(`${index + 1}\n`)))),
    dirNode('exact', Array.from({ length: 200 }, (_, index) =>
      fileNode(`e${String(index + 1).padStart(3, '0')}.txt`, Buffer.from(`e${index + 1}\n`)))),
  ]);
}

/** 额外取证目录树（匹配行授予后可读）。 */
function extraTree() {
  return dirNode('evi', [
    fileNode('e.txt', Buffer.from('extra-needle\n')),
    dirNode('sub', [fileNode('s.txt', Buffer.from('sub-file\n'))]),
  ]);
}

/** 另一工作区的额外目录树（一行目录不串工作区反例）。 */
function otherTree() {
  return dirNode('w2evi', [fileNode('o.txt', Buffer.from('other-workspace\n'))]);
}

/** 装配假件：工作区根可换树；额外目录真实登记；`C:\\extra\\gone` 故意不登记（root-changed 反例）。 */
function fakeWith({ workspace = workspaceTree() } = {}) {
  const fake = new FakeKoffi();
  const register = (ntName, tree, devicePath) => {
    tree.devicePath = devicePath;
    fake.rootsByNtName.set(ntName.toLowerCase(), tree);
  };
  register(WORKSPACE_NT, workspace, '\\Device\\FakeVolume\\ws');
  register(EXTRA_NT, extraTree(), '\\Device\\FakeVolume\\extra');
  register(OTHER_NT, otherTree(), '\\Device\\FakeVolume\\other');
  return fake;
}

/** 会话工厂：默认工作区＋可选配置行／平台／信号。 */
function makeSession(fake, { cwd = WORKSPACE, rows = [], platform = 'win32', signal } = {}) {
  return createLocalEvidenceSession({
    session: { header: { cwd } },
    extraDirectories: rows,
    koffi: fake,
    platform,
    signal,
  });
}

/** 工具集工厂：实例注入会话（绑定执行面）＋审计收集＋围栏隔离。
 *  扩展项（根围栏／先脱敏后分页／执行目录缺失用例）：dshHome／resolveActualPath 注入敏感根与实际路径解析
 *  替身，redactPatterns 注入脱敏清单，noRoot 关掉执行目录基准（cwd-unavailable 用例）。 */
function makeTools(fake, options = {}) {
  const audits = [];
  const session = makeSession(fake, options);
  const tools = createReadonlyTools({
    rootDir: options.noRoot === true ? null : options.rootDir ?? WORKSPACE,
    localEvidence: session,
    audit: (fields) => audits.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => options.dshHome ?? ISOLATED_HOME,
    ...(options.resolveActualPath !== undefined ? { resolveActualPath: options.resolveActualPath } : {}),
    ...(options.redactPatterns !== undefined ? { redactPatterns: options.redactPatterns } : {}),
  });
  return { tools, session, audits };
}

test('绑定面 read_file：根内相对打开读取、offset/limit 生效、截断按句柄尺寸判定', async () => {
  const fake = fakeWith();
  const { tools, session } = makeTools(fake);
  try {
    const docs = await tools.run('read_file', { path: 'C:\\work\\root\\docs\\a.txt' });
    assert.equal(docs.isError, false);
    assert.equal(docs.text, `docs-alpha\n[localRef: ${docs.localRef}]`, '绑定面成功页随附 localRef');
    assert.match(docs.localRef, /^lref:[0-9a-f]{32}$/u, 'token 请求内不可猜测形态');
    assert.equal(tools.localRefInfoOf(undefined, docs.localRef).face, 'nt', '记录表条目记绑定面（直测回退状态键）');

    // 打开协议：根一次完整 NT 名，其后逐段父句柄相对＋单段名（路径不再出现）。
    const opens = fake.opens().filter((call) => call.parentHandle === null);
    assert.equal(opens.length, 1, '只有根按完整 NT 名打开');
    assert.equal(opens[0].name.toLowerCase(), WORKSPACE_NT.toLowerCase());
    assert.ok(
      fake.opens().filter((call) => call.parentHandle !== null)
        .every((call) => !call.name.includes('\\') && !call.name.includes('/')),
      '段名不含分隔符：不可跟随性的可测形态',
    );

    // offset/limit 分页：切到 B 段；恰好读到文件末字节＝未截断（与 fs 面同语义）。
    const page = await tools.run('read_file', { path: 'C:\\work\\root\\big.txt', offset: 65536, limit: 100 });
    assert.equal(page.isError, false);
    assert.equal(page.text, `${'B'.repeat(100)}\n[localRef: ${page.localRef}]`);
    const tail = await tools.run('read_file', { path: 'C:\\work\\root\\big.txt', offset: 65536 });
    assert.equal(tail.text, `${'B'.repeat(34464)}\n[localRef: ${tail.localRef}]`);
    assert.equal(page.localRef, tail.localRef, '同请求同对象同代次共享同一 localRef');

    // 触到 64 KiB 上限且文件未止：留截断标记（余量 34464 字节→8616 token）。
    const whole = await tools.run('read_file', { path: 'C:\\work\\root\\big.txt' });
    assert.match(whole.text, /<truncated omitted_approx_tokens="8616" \/>/u);

    // 目录终段与中间段为文件同走中性类型错误：绑定面打开失败拿到的
    // not-a-directory 无法区分两种形态——不指称目标类型、不建议 list_dir（fstat 已
    // 确证终段的 fs 面才建议）；reparse 终段不可核验，同 fs 面口径。
    const isDir = await tools.run('read_file', { path: 'C:\\work\\root\\docs' });
    assert.equal(isDir.text, agentT('zh', 'tool.notFileNeutral').replaceAll('{path}', 'C:\\work\\root\\docs'));
    const midFile = await tools.run('read_file', { path: 'C:\\work\\root\\big.txt\\nope.txt' });
    assert.equal(midFile.isError, true);
    assert.equal(
      midFile.text,
      agentT('zh', 'tool.notFileNeutral').replaceAll('{path}', 'C:\\work\\root\\big.txt\\nope.txt'),
      '中间段为文件同码同文案——不误称目标是目录',
    );
    const link = await tools.run('read_file', { path: 'C:\\work\\root\\sym' });
    assert.ok(link.text.startsWith('无法核实'), 'reparse 终段按不可核验回喂');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('绑定面 list_dir：非递归枚举、余量与恰好 200 如实区分、根目录可重复枚举', async () => {
  const fake = fakeWith({ workspace: listTree() });
  const { tools, session } = makeTools(fake);
  try {
    const many = await tools.run('list_dir', { path: 'C:\\work\\root\\many' });
    const manyLines = many.text.split('\n');
    assert.equal(manyLines.filter((line) => line.startsWith('file\t')).length, 200, '首 200 条');
    assert.ok(manyLines.some((line) => line.includes('目录未枚举完')), '余量标记在场');
    assert.ok(!many.text.includes('f201.txt'), '第 201 条不出现');

    // 恰好 200 条目录：无余量不虚标截断。
    const exact = await tools.run('list_dir', { path: 'C:\\work\\root\\exact' });
    assert.ok(!exact.text.includes('<truncated'), '恰好 200 不虚标截断');
    assert.ok(exact.text.includes('e200.txt'), '末条在场');

    // 根目录（枚举条目走根句柄）连续两次枚举结果一致——第二次不得复用首次的耗尽游标。
    const first = await tools.run('list_dir', { path: 'C:\\work\\root' });
    const firstLines = first.text.split('\n');
    assert.ok(firstLines.includes('dir \tmany'), '目录条目形态');
    assert.ok(firstLines.includes('file\ta.txt'), '文件条目形态');
    assert.ok(!first.text.includes('f001.txt'), '非递归：子目录内容不出现');
    const second = await tools.run('list_dir', { path: 'C:\\work\\root' });
    assert.equal(second.text, first.text, '根目录重复枚举不因共享句柄游标变空');

    // 会话层跨页枚举：同一句柄分两页读尽 250 条（枚举游标续读，不凭路径重开）。
    const dir = await session.openDir(`${WORKSPACE}\\many`);
    try {
      const page1 = await session.listMore(dir.id, 200);
      assert.equal(page1.entries.length, 200);
      assert.equal(page1.done, false, '第一页后仍有余量');
      const page2 = await session.listMore(dir.id, 200);
      assert.equal(page2.entries.length, 50);
      assert.equal(page2.done, true, '第二页读尽');
      assert.equal(page2.entries.at(-1).name, 'f250.txt', '末条在第 2 页');
    } finally {
      await session.close(dir.id);
    }
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('绑定面 glob/grep：根内与额外目录的遍历与内容读取经绑定句柄', async () => {
  const fake = fakeWith();
  const rows = [{ workspace: WORKSPACE, directories: [EXTRA] }];
  const { tools, session } = makeTools(fake, { rows });
  try {
    const globbed = await tools.run('glob', { pattern: 'docs/**/*.txt' });
    assert.equal(globbed.isError, false);
    assert.deepEqual(globbed.text.split('\n'), [`${WORKSPACE}\\docs\\a.txt`]);

    const extraGlob = await tools.run('glob', { pattern: 'sub/*.txt', cwd: EXTRA });
    assert.deepEqual(extraGlob.text.split('\n'), [`${EXTRA}\\sub\\s.txt`], '额外目录可作为 glob 基准');

    const grepped = await tools.run('grep', { pattern: 'docs-alpha', path: WORKSPACE });
    assert.equal(grepped.isError, false);
    assert.match(grepped.text, /docs.a\.txt/u, '根内目录命中');

    const single = await tools.run('grep', { pattern: 'needle-in-workspace', path: `${WORKSPACE}\\note.md` });
    assert.match(single.text, /note\.md:1: needle-in-workspace/u, '单文件目标经绑定句柄读取');

    const extraHit = await tools.run('grep', { pattern: 'extra-needle', path: EXTRA });
    assert.match(extraHit.text, /e\.txt/u, '匹配行额外目录内容可读（经绑定句柄）');

    // 读取句柄纪律：grep 的 NtReadFile 全部发生在 NtCreateFile 授予的句柄上。
    const liveAtRead = new Set(fake.callsOf('NtReadFile').map((call) => call.handle));
    const granted = new Set(fake.handleToName.keys());
    assert.ok([...liveAtRead].every((handle) => granted.has(handle)), '读取只发生在已授予句柄上');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('根外 path-escape：跨根目标稳定回喂、不产生任何 NtCreateFile', async () => {
  const fake = fakeWith();
  const rows = [{ workspace: WORKSPACE, directories: [EXTRA] }];
  const { tools, session, audits } = makeTools(fake, { rows });
  let opensBefore = 0;
  try {
    // 先完成一次成功读取：让惰性根注册完成，此后统计跨根目标的打开数。
    const settle = await tools.run('read_file', { path: `${EXTRA}\\e.txt` });
    assert.equal(settle.isError, false);
    opensBefore = fake.opens().length;

    const expected = agentT('zh', 'tool.pathEscape').replaceAll('{path}', 'C:\\elsewhere\\x.txt');
    const read = await tools.run('read_file', { path: 'C:\\elsewhere\\x.txt' });
    assert.equal(read.isError, true);
    assert.equal(read.denied, false, 'path-escape 不是拒止命中');
    assert.equal(read.text, expected);

    const listed = await tools.run('list_dir', { path: 'C:\\elsewhere' });
    assert.equal(listed.text, agentT('zh', 'tool.pathEscape').replaceAll('{path}', 'C:\\elsewhere'));

    const globbed = await tools.run('glob', { pattern: '**/*.txt', cwd: 'C:\\elsewhere' });
    assert.ok(globbed.text.startsWith('目标路径'), 'glob 基准跨根同样回喂 path-escape');

    const grepped = await tools.run('grep', { pattern: 'x', path: 'C:\\elsewhere' });
    assert.ok(grepped.text.startsWith('目标路径'), 'grep 目标跨根同样回喂 path-escape');
  } finally {
    await session.dispose();
  }
  assert.equal(fake.opens().length, opensBefore, '跨根目标零新增 NtCreateFile');
  assert.ok(
    audits.some((entry) => entry.reason?.includes('binding=path-escape')),
    '审计行记录 binding=path-escape',
  );
  fake.assertNoLeaks();
});

test('额外目录行：仅工作区匹配行生效，一行目录不串另一个工作区', async () => {
  const fake = fakeWith();
  const rows = [
    { workspace: WORKSPACE, directories: [EXTRA] },
    { workspace: OTHER_WS, directories: [OTHER_DIR] },
  ];
  const { tools, session } = makeTools(fake, { rows });
  try {
    const read = await tools.run('read_file', { path: `${EXTRA}\\e.txt` });
    assert.equal(read.isError, false, '匹配行的额外目录可读');
    assert.equal(read.text, `extra-needle\n[localRef: ${read.localRef}]`);

    // 另一工作区行（workspace 不匹配本次会话）的目录未注册：按 path-escape 结算。
    const cross = await tools.run('read_file', { path: `${OTHER_DIR}\\o.txt` });
    assert.equal(cross.isError, true);
    assert.ok(cross.text.startsWith('目标路径'), '一行目录不串工作区：另一行的目录跨根拒绝');

    const snapshot = session.rootsSnapshot();
    assert.deepEqual(snapshot.map((root) => root.rootPath.toLowerCase()).sort(),
      [EXTRA.toLowerCase(), WORKSPACE.toLowerCase()], '根集合＝工作区＋匹配行的目录');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
});

test('迁移层输出行集合按键唯一：异拼写重复行不进运行装配，匹配行目录按该行注册', async () => {
  // 读取归一层（§6.1）按规范身份键判重后，进入运行装配的有效行集合按键唯一——
  // 同一工作区的异拼写重复行不静默择一保留在集合里，被拒行的目录不进入生效范围。
  const cfg = applyConfigMigration(
    {
      evidence: {
        local: {
          extraDirectoriesByWorkspace: [
            { workspace: 'C:\\work\\root', directories: ['C:\\extra\\evi'] },
            { workspace: 'c:/work/root/', directories: ['C:\\other\\w2evi'] },
          ],
        },
      },
    },
    undefined,
  );
  assert.deepEqual(
    cfg.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'C:\\work\\root', directories: ['C:\\extra\\evi'] }],
    '异拼写重复行被拒后有效行唯一',
  );
  assert.deepEqual(
    cfg.migration.extraDirectoryIssues,
    [{ index: 1, reason: 'workspace-duplicate' }],
    '重复行按行留痕',
  );
  const fake = fakeWith();
  const { tools, session } = makeTools(fake, { rows: cfg.evidence.local.extraDirectoriesByWorkspace });
  try {
    const read = await tools.run('read_file', { path: `${EXTRA}\\e.txt` });
    assert.equal(read.isError, false, '唯一匹配行的目录按该行注册可读');
    const rejected = await tools.run('read_file', { path: `${OTHER_DIR}\\o.txt` });
    assert.equal(rejected.isError, true, '被拒行的目录不进入生效范围');
    assert.ok(rejected.text.startsWith('目标路径'), '被拒行目录按跨根拒绝');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('行匹配按规范路径整段比较：分隔符/大小写变体可匹配，其他工作区不生效', async () => {
  const fake = fakeWith();
  const variant = { workspace: 'C:/WORK/ROOT/', directories: ['C:\\Extra\\EVI'] };
  const { tools: variantTools, session: variantSession } = makeTools(fake, { rows: [variant] });
  try {
    const read = await variantTools.run('read_file', { path: `${EXTRA}\\e.txt` });
    assert.equal(read.isError, false, '行 workspace 的分隔符/大小写变体按规范路径匹配生效');
    assert.equal(read.text, `extra-needle\n[localRef: ${read.localRef}]`);
  } finally {
    await variantSession.dispose();
  }
  fake.assertNoLeaks();

  // 不匹配行（其他工作区）的目录不生效：即便目录真实存在。
  const { tools: otherTools, session: otherSession } = makeTools(fake, {
    rows: [{ workspace: 'C:\\other', directories: [OTHER_DIR] }],
  });
  try {
    const denied = await otherTools.run('read_file', { path: `${OTHER_DIR}\\o.txt` });
    assert.equal(denied.isError, true);
    assert.ok(denied.text.startsWith('目标路径'), 'workspace 不匹配的行不授予目录');
  } finally {
    await otherSession.dispose();
  }
  fake.assertNoLeaks();
});

test('root-changed：注册失败的额外目录与无法核验的工作区根按 root-changed 结算', async () => {
  const fake = fakeWith(); // C:\extra\gone 故意未登记。
  const { tools, session, audits } = makeTools(fake, { rows: [{ workspace: WORKSPACE, directories: ['C:\\extra\\gone'] }] });
  try {
    const read = await tools.run('read_file', { path: 'C:\\extra\\gone\\f.txt' });
    assert.equal(read.isError, true);
    assert.equal(read.text, agentT('zh', 'tool.rootChanged'), '配置目录身份不可核验：root-changed 而非 path-escape');
    const workspaceRead = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(workspaceRead.isError, false, '工作区根不受额外目录失败影响');
    assert.ok(audits.some((entry) => entry.reason?.includes('binding=root-changed')), '审计行记录 binding=root-changed');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();

  // 工作区根本身无法核验（目录不存在）：会话终态 root-changed，四个工具统一回喂。
  const goneFake = fakeWith();
  const { tools: goneTools, session: goneSession, audits: goneAudits } = makeTools(goneFake, { cwd: 'C:\\missing\\root' });
  try {
    const expected = agentT('zh', 'tool.rootChanged');
    for (const [name, args] of [
      ['read_file', { path: 'C:\\missing\\root\\a.txt' }],
      ['list_dir', { path: 'C:\\missing\\root' }],
      ['glob', { pattern: '*.txt', cwd: 'C:\\missing\\root' }],
      ['grep', { pattern: 'x', path: 'C:\\missing\\root' }],
    ]) {
      const result = await goneTools.run(name, args);
      assert.equal(result.text, expected, `${name} 工作区根失效统一回喂 root-changed`);
    }
    assert.equal(goneAudits.filter((entry) => entry.reason?.includes('binding=root-changed')).length, 4,
      '四次调用各记一次 root-changed');
  } finally {
    await goneSession.dispose();
  }
  goneFake.assertNoLeaks();
});

test('path-binding-unavailable：koffi 不可解析与非 Windows 按未交付回喂，不退回文件读取', async () => {
  const expected = agentT('zh', 'tool.pathBindingUnavailable');

  // koffi 不可解析（宿主注入与插件自带都缺）：假件在场但从未被触碰。
  const untouched = fakeWith();
  const noKoffiSession = createLocalEvidenceSession({
    session: { header: { cwd: WORKSPACE } },
    resolveKoffi: async () => null,
    platform: 'win32',
  });
  const noKoffiAudits = [];
  const tools = createReadonlyTools({
    rootDir: WORKSPACE,
    localEvidence: noKoffiSession,
    audit: (fields) => noKoffiAudits.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => ISOLATED_HOME,
  });
  try {
    const read = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(read.isError, true);
    assert.equal(read.text, expected);
    const listed = await tools.run('list_dir', { path: WORKSPACE });
    assert.equal(listed.text, expected, '不返回枚举结果');
    assert.ok(noKoffiAudits.every((entry) => entry.reason?.includes('binding=path-binding-unavailable')),
      '审计行记录 binding=path-binding-unavailable');
  } finally {
    await noKoffiSession.dispose();
  }
  assert.equal(untouched.opens().length, 0, 'koffi 缺失时零 NtCreateFile——降级不产生任何文件访问');

  // 非 Windows：koffi 在场也无经证明的等价适配器。
  const fake = fakeWith();
  const { tools: linuxTools, session } = makeTools(fake, { platform: 'linux' });
  try {
    const read = await linuxTools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(read.text, expected);
  } finally {
    await session.dispose();
  }
  assert.equal(fake.opens().length, 0, '平台门先于 koffi 装载：非 win32 零文件访问');
});

test('workspace-unavailable：无会话 cwd 不把进程级 fallback 冒充已确认工作区', async () => {
  const expected = agentT('zh', 'tool.workspaceUnavailable');
  const fake = fakeWith();

  // 会话头无 cwd：四工具统一回喂。
  const noCwd = createLocalEvidenceSession({ session: { header: {} }, koffi: fake, platform: 'win32' });
  const noCwdAudits = [];
  const tools = createReadonlyTools({
    rootDir: WORKSPACE,
    localEvidence: noCwd,
    audit: (fields) => noCwdAudits.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => ISOLATED_HOME,
  });
  try {
    for (const [name, args] of [
      ['read_file', { path: `${WORKSPACE}\\a.txt` }],
      ['list_dir', { path: WORKSPACE }],
      ['glob', { pattern: '*.txt', cwd: WORKSPACE }],
      ['grep', { pattern: 'x', path: WORKSPACE }],
    ]) {
      const result = await tools.run(name, args);
      assert.equal(result.text, expected, `${name} 无会话 cwd 统一回喂 workspace-unavailable`);
    }
    assert.equal(noCwdAudits.filter((entry) => entry.reason?.includes('binding=workspace-unavailable')).length, 4,
      '四次调用各记一次 workspace-unavailable');
  } finally {
    await noCwd.dispose();
  }
  assert.equal(fake.opens().length, 0, '无会话 cwd 零文件访问');

  // sandboxPolicy 服务在场但返回的是进程级 fallback（无会话 cwd 分支）：同样不采信。
  const serviceFallback = createLocalEvidenceSession({
    session: { header: {} },
    sandboxPolicyOf: () => ({ resolve: () => ({ workspaceRoot: 'C:\\process-fallback' }) }),
    koffi: fake,
    platform: 'win32',
  });
  try {
    const read = await serviceFallback.openFile(`${WORKSPACE}\\a.txt`).then(
      () => assert.fail('预期 workspace-unavailable'),
      (error) => error,
    );
    assert.equal(read.code, 'workspace-unavailable');
  } finally {
    await serviceFallback.dispose();
  }
  assert.equal(fake.opens().length, 0, '服务 fallback 不冒充已确认工作区：仍零文件访问');
});

test('宿主确认来源：sandboxPolicy 服务在场时取 resolve({session}).workspaceRoot，缺服务回落会话头', async () => {
  const fake = fakeWith();
  const sessionObject = { header: { cwd: WORKSPACE } };
  let seenSession = null;
  const service = {
    resolve: (request) => {
      seenSession = request?.session;
      return { mode: 'workspace-write', workspaceRoot: 'C:\\WORK\\ROOT' };
    },
  };
  const session = createLocalEvidenceSession({
    session: sessionObject,
    sandboxPolicyOf: () => service,
    koffi: fake,
    platform: 'win32',
  });
  try {
    assert.equal(session.workspaceRoot, 'C:\\WORK\\ROOT', '服务值优先');
    assert.equal(seenSession, sessionObject, 'resolve 收到发起会话');
    const read = await session.openFile(`${WORKSPACE}\\a.txt`);
    assert.equal(read.status, 'bound', '服务确认的工作区根可读（大小写变体等价）');
    await session.close(read.id);
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();

  // 服务解析抛错／返回非法值：回落会话头（宿主事实），不扩大也不缩小。
  const broken = createLocalEvidenceSession({
    session: { header: { cwd: WORKSPACE } },
    sandboxPolicyOf: () => ({ resolve: () => { throw new Error('service down'); } }),
    koffi: fake,
    platform: 'win32',
  });
  try {
    assert.equal(broken.workspaceRoot, WORKSPACE);
    const read = await broken.openFile(`${WORKSPACE}\\a.txt`);
    assert.equal(read.status, 'bound');
    await broken.close(read.id);
  } finally {
    await broken.dispose();
  }
  fake.assertNoLeaks();
});

test('取消与收尾：abort 后按 cancelled 结算，dispose 关闭全部句柄、幂等可重入', async () => {
  const fake = fakeWith();
  const controller = new AbortController();
  fake.attachSignal(controller.signal);
  const { tools, session } = makeTools(fake, { signal: controller.signal });
  try {
    const read = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(read.isError, false);
    controller.abort();
    const cancelled = await tools.run('read_file', { path: `${WORKSPACE}\\note.md` });
    assert.equal(cancelled.text, agentT('zh', 'tool.cancelled'), '中止后新调用按取消结算');
  } finally {
    await session.dispose();
    await session.dispose(); // 幂等重入。
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('静态纪律：会话层零 koffi 顶层直载与零 node:fs、闭集含三新码、文案两语言在场', async () => {
  const localEvidence = await readFile(new URL('../lib/local-evidence.js', import.meta.url), 'utf8');
  assert.doesNotMatch(localEvidence, /^import\s.*koffi/mu, 'local-evidence 顶层零 koffi 直载');
  assert.doesNotMatch(localEvidence, /from\s+['"]node:fs|require\(['"]node:fs/u,
    '会话层不导入 node:fs（对象操作全走绑定句柄；注释中的指称不在此列）');
  assert.match(localEvidence, /await import\('koffi'\)/u, 'koffi 只在解析函数内惰性装载（插件自带依赖）');

  const readonlyTools = await readFile(new URL('../lib/readonly-tools.js', import.meta.url), 'utf8');
  for (const banned of [/require\(['"]koffi/u, /from\s+['"]koffi/u, /import\(['"]koffi/u]) {
    assert.doesNotMatch(readonlyTools, banned, '工具层零 koffi 直载（FFI 只经会话注入）');
  }

  for (const code of ['workspace-unavailable', 'path-binding-unavailable', 'root-changed']) {
    assert.equal(RESTRICTED_READ_ERROR_CODES.has(code), true, `闭集含 ${code}`);
  }
  assert.deepEqual([...LOCAL_EVIDENCE_STATUS], ['ready', 'workspace-unavailable', 'path-binding-unavailable', 'root-changed', 'cancelled']);

  for (const lang of ['zh', 'en']) {
    for (const key of ['tool.workspaceUnavailable', 'tool.pathBindingUnavailable', 'tool.rootChanged', 'tool.pathEscape', 'tool.truncatedDirMore']) {
      assert.equal(typeof agentT(lang, key), 'string', `${lang} 档 ${key} 在场`);
    }
    assert.match(agentT(lang, 'tool.truncatedDirMore'), /\{n\}/u, 'truncatedDirMore 占位符一致');
    assert.match(agentT(lang, 'tool.pathEscape'), /\{path\}/u, 'pathEscape 占位符一致');
  }
});

// ── 根围栏／先脱敏后分页／执行目录缺失（design §3.4「路径」与「read_file 的先脱敏后分页」）──

/** 合成 DSH 敏感根与联结点额外目录的攻击形态拼写（与 native-alias-results.json 同构：
 *  额外目录经联结点实际指向敏感根下的 sessions——字面路径干净，物理位置敏感）。 */
const FAKE_DSH_HOME = 'C:\\fake-dsh';
const JUNCTION_EXTRA = 'C:\\parent\\jlink\\sessions';

/** 实际路径解析替身：离线驱动「授权根实际位置落在敏感根内」的判定（真实 NTFS 联结点
 *  形态由发布验收真机证据覆盖，本仓单测不构造真实联结点根）。 */
function actualTable(table) {
  const lookup = new Map(Object.entries(table).map(([key, value]) => [key.toLowerCase(), value]));
  return async (pathText) => {
    const hit = lookup.get(String(pathText).toLowerCase());
    if (hit === undefined) throw new Error(`ENOTDIR-injected: ${pathText}`);
    return hit;
  };
}

test('root-rejected（根围栏）：联结点拼写的额外目录根实际指向敏感根，四工具强制拒绝且额外目录不豁免', async () => {
  const fake = fakeWith();
  const junctionTree = dirNode('sessions', [
    fileNode('session.v4.jsonl', Buffer.from('SYNTHETIC_DSH_SESSION_MUST_NOT_RETURN\n')),
  ]);
  junctionTree.devicePath = '\\Device\\FakeVolume\\jlink-sessions';
  fake.rootsByNtName.set('\\??\\c:\\parent\\jlink\\sessions', junctionTree);
  const { tools, session, audits } = makeTools(fake, {
    rows: [{ workspace: WORKSPACE, directories: [JUNCTION_EXTRA] }],
    dshHome: FAKE_DSH_HOME,
    resolveActualPath: actualTable({
      'C:\\parent\\jlink\\sessions': `${FAKE_DSH_HOME}\\sessions`,
      [FAKE_DSH_HOME]: FAKE_DSH_HOME,
      [WORKSPACE]: WORKSPACE,
    }),
  });
  try {
    const secret = `${JUNCTION_EXTRA}\\session.v4.jsonl`;
    const read = await tools.run('read_file', { path: secret });
    assert.equal(read.isError, true);
    assert.equal(read.denied, true);
    assert.match(read.text, /root-rejected/u, '稳定码 root-rejected 随行');
    assert.match(read.text, /位于 DSH 数据目录内/u, '复用 deniedDsh 文案形态');
    assert.ok(!read.text.includes('SYNTHETIC_DSH_SESSION_MUST_NOT_RETURN'), '敏感正文不回显');

    const list = await tools.run('list_dir', { path: JUNCTION_EXTRA });
    assert.equal(list.isError, true);
    assert.match(list.text, /root-rejected/u);
    const globbed = await tools.run('glob', { pattern: '*.jsonl', cwd: JUNCTION_EXTRA });
    assert.equal(globbed.isError, true);
    assert.match(globbed.text, /root-rejected/u);
    const grepped = await tools.run('grep', { pattern: 'SYNTHETIC', path: JUNCTION_EXTRA });
    assert.equal(grepped.isError, true);
    assert.match(grepped.text, /root-rejected/u);

    // 对照：同一会话里干净的工作区根照常读取（逐根拒绝，不整会话失效）。
    const clean = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(clean.isError, false);
    assert.equal(clean.text, `workspace-a\n[localRef: ${clean.localRef}]`);

    assert.ok(
      audits.some((row) => row.reason?.includes('deny=root-rejected')),
      '审计行记 deny=root-rejected',
    );
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('root-rejected（根围栏）：敏感根内的直接工作区根同样强制拒绝（根级稳定码先于字面围栏）', async () => {
  const fake = new FakeKoffi();
  const tree = dirNode('fake-dsh', [fileNode('a.txt', Buffer.from('SYNTHETIC_DIRECT_ROOT\n'))]);
  tree.devicePath = '\\Device\\FakeVolume\\dsh';
  fake.rootsByNtName.set('\\??\\c:\\fake-dsh', tree);
  const { tools, session } = makeTools(fake, {
    cwd: FAKE_DSH_HOME,
    rootDir: FAKE_DSH_HOME,
    dshHome: FAKE_DSH_HOME,
    resolveActualPath: actualTable({ [FAKE_DSH_HOME]: FAKE_DSH_HOME }),
  });
  try {
    const read = await tools.run('read_file', { path: `${FAKE_DSH_HOME}\\a.txt` });
    assert.equal(read.isError, true);
    assert.equal(read.denied, true);
    assert.match(read.text, /root-rejected/u, '直接根按 root-rejected（不是逐目标的 dsh-home）');
    assert.ok(!read.text.includes('SYNTHETIC_DIRECT_ROOT'), '敏感正文不回显');
    const list = await tools.run('list_dir', { path: FAKE_DSH_HOME });
    assert.match(list.text, /root-rejected/u);
    const globbed = await tools.run('glob', { pattern: '*.txt' });
    assert.match(globbed.text, /root-rejected/u, '缺省基准（工作区根）同样拒绝');
    const grepped = await tools.run('grep', { pattern: 'SYNTHETIC', path: FAKE_DSH_HOME });
    assert.match(grepped.text, /root-rejected/u);
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
});

test('root-rejected（根围栏）：根实际 Win32 路径解析失败时按句柄设备路径命中围栏（NT 形态）', async () => {
  // 场景：工作区根的实际路径解析失败（表格缺项＝解析不可得，例如解析通道被拒），其
  // Win32 形态判定无从进行；但同盘另一授权根（额外目录）的实际路径可解析且设备路径
  // 尾段对齐 → 卷映射可得 → 敏感根换算成 NT 围栏；工作区根句柄的设备路径落在围栏内
  // → 按设备路径形态强制拒绝。这正是根句柄取得后的第二重比对形态。
  const fake = new FakeKoffi();
  const secretTree = dirNode('sub-ws', [fileNode('a.txt', Buffer.from('SYNTHETIC_NT_FORM_SECRET\n'))]);
  secretTree.devicePath = '\\Device\\FakeVolume\\fake-dsh\\sub-ws';
  const extraTree = dirNode('evi', [fileNode('e.txt', Buffer.from('extra-clean\n'))]);
  extraTree.devicePath = '\\Device\\FakeVolume\\extra\\evi';
  fake.rootsByNtName.set('\\??\\c:\\work\\sub-ws', secretTree);
  fake.rootsByNtName.set('\\??\\c:\\extra\\evi', extraTree);
  const { tools, session } = makeTools(fake, {
    cwd: 'C:\\work\\sub-ws',
    rootDir: 'C:\\work\\sub-ws',
    rows: [{ workspace: 'C:\\work\\sub-ws', directories: ['C:\\extra\\evi'] }],
    dshHome: FAKE_DSH_HOME,
    resolveActualPath: actualTable({
      [FAKE_DSH_HOME]: FAKE_DSH_HOME, // 敏感根可解析 → NT 围栏换算输入。
      'C:\\extra\\evi': 'C:\\extra\\evi', // 同盘干净额外根 → 卷映射来源。
      // 'C:\\work\\sub-ws' 缺项 → 该根 Win32 形态不可判（由设备路径形态拦截）。
    }),
  });
  try {
    const read = await tools.run('read_file', { path: 'C:\\work\\sub-ws\\a.txt' });
    assert.equal(read.isError, true);
    assert.equal(read.denied, true);
    assert.match(read.text, /root-rejected/u, '设备路径形态命中同样按 root-rejected');
    assert.ok(!read.text.includes('SYNTHETIC_NT_FORM_SECRET'), '敏感正文不回显');

    // 对照：同盘干净额外目录照常读取（NT 围栏不外溢）。
    const clean = await tools.run('read_file', { path: 'C:\\extra\\evi\\e.txt' });
    assert.equal(clean.isError, false);
    assert.equal(clean.text, `extra-clean\n[localRef: ${clean.localRef}]`);
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
});

test('cwd-unavailable（执行目录缺失，绑定面）：相对目标与缺省 glob 基准按稳定码回喂，绝对目标不受影响', async () => {
  const fake = fakeWith();
  const { tools, session, audits } = makeTools(fake, { noRoot: true });
  try {
    const read = await tools.run('read_file', { path: 'docs\\a.txt' });
    assert.equal(read.isError, true);
    assert.equal(read.denied, false);
    assert.match(read.text, /cwd-unavailable/u, '稳定码随行');
    assert.match(read.text, /没有已核实的执行目录/u, '可辨认的文案前缀');
    const list = await tools.run('list_dir', { path: 'docs' });
    assert.match(list.text, /cwd-unavailable/u);
    const globbed = await tools.run('glob', { pattern: '*.txt' });
    assert.match(globbed.text, /cwd-unavailable/u, '缺省基准（cwd 缺省＝执行目录）同样回喂');
    const grepped = await tools.run('grep', { pattern: 'workspace-a', path: 'a.txt' });
    assert.match(grepped.text, /cwd-unavailable/u);

    // 对照：绝对目标照常（范围与拒止检查不受执行目录缺失影响）。
    const absolute = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` });
    assert.equal(absolute.isError, false);
    assert.equal(absolute.text, `workspace-a\n[localRef: ${absolute.localRef}]`);

    assert.ok(
      audits.some((row) => row.reason?.includes('binding=cwd-unavailable')),
      '审计行记 binding=cwd-unavailable',
    );
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
});

/** 合成 PEM 分页样本（与 native-redaction-result.json 同构：普通文本文件内整块 PEM，
 *  整读可被清单遮蔽，旧次序两页截取可拼回完整秘密）。 */
const PEM_TEXT = 'header line\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC-ACCEPTANCE-NOT-A-REAL-KEY\n-----END PRIVATE KEY-----\nfooter line\n';
const PEM_PATTERN = '-----BEGIN PRIVATE KEY-----[\\s\\S]*?-----END PRIVATE KEY-----';

test('先脱敏后分页（绑定面）：两页从整文件脱敏结果切出拼不回 PEM，请求内缓存复用、对象变化失效', async () => {
  const fake = fakeWith();
  const pemNode = fileNode('pem.txt', Buffer.from(PEM_TEXT));
  const bigNode = fileNode('huge.bin', Buffer.alloc(1024 * 1024 + 100, 0x58));
  const tree = dirNode('root', [
    fileNode('a.txt', Buffer.from('workspace-a\n')),
    pemNode,
    bigNode,
  ]);
  fake.rootsByNtName.set(WORKSPACE_NT.toLowerCase(), tree);
  const { tools, session } = makeTools(fake, { redactPatterns: [PEM_PATTERN] });
  // 请求绑定上下文（生产形态：同一请求的 toolContext 对象复用于全部工具调用）。
  const context = {
    rootDir: WORKSPACE,
    lang: 'zh',
    toolTimeoutMs: 30000,
    redactPatterns: [PEM_PATTERN],
    localEvidence: session,
  };
  try {
    const page1 = await tools.run('read_file', { path: `${WORKSPACE}\\pem.txt`, offset: 0, limit: 12 }, undefined, context);
    assert.equal(page1.isError, false);
    assert.equal(page1.text, `header line\n[localRef: ${page1.localRef}]`, '第一页切自脱敏结果（页内无 PEM 碎片）');
    const page2 = await tools.run('read_file', { path: `${WORKSPACE}\\pem.txt`, offset: 12, limit: 1000 }, undefined, context);
    assert.equal(page2.isError, false);
    assert.equal(page2.text, `[redacted]\nfooter line\n[localRef: ${page2.localRef}]`, '第二页越过被遮蔽区');
    const whole = await tools.run('read_file', { path: `${WORKSPACE}\\pem.txt` }, undefined, context);
    assert.equal(whole.text, `header line\n[redacted]\nfooter line\n[localRef: ${whole.localRef}]`);
    for (const page of [page1, page2, whole]) {
      assert.ok(!/PRIVATE KEY|SYNTHETIC-ACCEPTANCE/u.test(page.text), '任何一页不携带 PEM 秘密碎片');
    }
    assert.equal(page1.localRef, page2.localRef, '同请求多页共享同一 localRef');
    assert.equal(page2.localRef, whole.localRef, '整读与分页共享同一记录表条目');
    // 绑定面记录表要素：获准根＝授权根（mapPath 同源），对象身份与代次随绑定层。
    const info = tools.localRefInfoOf(context, whole.localRef);
    assert.equal(info.face, 'nt');
    assert.equal(info.rootPath, WORKSPACE, '获准根＝本请求授权根（mapPath 同源）');
    assert.equal(info.superseded, false);

    // 请求内缓存复用（design §3.4「对象绑定」）：整读每次执行（同尺寸改写由哈希捕获，
    // 正确性不依赖时间戳），缓存命中节省的是整体脱敏作业——同代次再读命中缓存且
    // 复用同一记录表条目，不重复派发隔离作业（命中态经工具审计行观测）。
    const { tools: auditTools, audits, session: auditSession } = makeTools(fake, { redactPatterns: [PEM_PATTERN] });
    const auditContext = { rootDir: WORKSPACE, lang: 'zh', toolTimeoutMs: 30000, redactPatterns: [PEM_PATTERN], localEvidence: auditSession };
    try {
      await auditTools.run('read_file', { path: `${WORKSPACE}\\pem.txt`, offset: 0, limit: 12 }, undefined, auditContext);
      await auditTools.run('read_file', { path: `${WORKSPACE}\\pem.txt`, offset: 12, limit: 1000 }, undefined, auditContext);
      const readAudits = audits.filter((entry) => entry.tool === 'read_file');
      assert.equal(readAudits[0].reason.includes('cache=miss'), true, '首次整读脱敏未命中');
      assert.equal(readAudits[1].reason.includes('cache=hit'), true, '缓存命中：同代次不重复整体脱敏');
    } finally {
      await auditSession.dispose();
    }

    // 对象变化失效：内容代次变化（整读哈希变化）后重建整文件脱敏结果，localRef 换新。
    const readsBefore = fake.callsOf('NtReadFile').length;
    const oldToken = whole.localRef;
    pemNode.content = Buffer.concat([pemNode.content, Buffer.from('tail-mark\n')]);
    const rebuilt = await tools.run('read_file', { path: `${WORKSPACE}\\pem.txt` }, undefined, context);
    assert.ok(fake.callsOf('NtReadFile').length > readsBefore, '内容变化触发整文件重读与重脱敏');
    assert.match(rebuilt.text, /tail-mark/u, '重建后反映新内容');
    assert.ok(!/PRIVATE KEY|SYNTHETIC-ACCEPTANCE/u.test(rebuilt.text), '重建后仍先整文件脱敏');
    assert.notEqual(rebuilt.localRef, oldToken, '新代次签发新 localRef');
    assert.equal(tools.localRefInfoOf(context, oldToken).superseded, true, '旧 token 随代次失效（哈希不再一致）');

    // 整文件超过单文件扫描界：稳定失败码＋实际覆盖说明，任何分段不返回（先脱敏后分页判据）；
    // 失败形态不签发 localRef。
    const huge = await tools.run('read_file', { path: `${WORKSPACE}\\huge.bin`, offset: 0, limit: 100 }, undefined, context);
    assert.equal(huge.isError, true);
    assert.match(huge.text, /whole-file-scan-limit/u, '稳定码随行');
    assert.match(huge.text, /1048676/u, '实际覆盖说明（整文件字节数）');
    assert.match(huge.text, /grep/u, '指引改用 grep（单文件输入有界）');
    assert.ok(!huge.text.includes('X'), '不外送原文');
    assert.equal(huge.localRef, undefined, '失败形态不签发 localRef');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('对象绑定（绑定面，design §3.4）：同尺寸改写＝代次变化、同名替换＝身份变化、引用时再核失效', async () => {
  const fake = fakeWith();
  const target = fileNode('bind.txt', Buffer.from('ALLOW decision A'));
  const tree = dirNode('root', [target]);
  fake.rootsByNtName.set(WORKSPACE_NT.toLowerCase(), tree);
  const { tools, session } = makeTools(fake);
  const context = { rootDir: WORKSPACE, lang: 'zh', toolTimeoutMs: 30000, localEvidence: session };
  try {
    const first = await tools.run('read_file', { path: `${WORKSPACE}\\bind.txt` }, undefined, context);
    assert.equal(first.isError, false);
    const firstInfo = tools.localRefInfoOf(context, first.localRef);
    assert.ok(firstInfo !== undefined);
    assert.match(firstInfo.identityKey, /^fid:[0-9a-f]+:[0-9a-f]{32}$/u, '对象身份＝文件 id（卷号＋128 位）');
    assert.match(firstInfo.generation, /^[0-9a-f]{64}$/u, '内容代次＝整读原文 SHA-256');

    // 同尺寸改写：假件节点同长改内容——哈希代次变化，新 token、旧 token superseded。
    target.content = Buffer.from('DENY! decision A');
    const second = await tools.run('read_file', { path: `${WORKSPACE}\\bind.txt` }, undefined, context);
    assert.match(second.text, /DENY! decision A/u, '新代次页呈现改写后正文');
    assert.notEqual(second.localRef, first.localRef, '同尺寸改写签发新 token');
    assert.equal(tools.localRefInfoOf(context, first.localRef).superseded, true, '旧 token 随代次作废');

    // 同名替换（新节点＝新文件 id）：新身份签新 token；旧 token 不标 superseded（不同
    // 身份），失效由引用时再核（重开比对身份＋重读哈希）承接。
    const replacement = fileNode('bind.txt', Buffer.from('replacement object\n'));
    tree.children.set('bind.txt', replacement);
    const third = await tools.run('read_file', { path: `${WORKSPACE}\\bind.txt` }, undefined, context);
    const thirdInfo = tools.localRefInfoOf(context, third.localRef);
    assert.notEqual(thirdInfo.identityKey, tools.localRefInfoOf(context, second.localRef).identityKey, '新文件对象身份');
    assert.equal(tools.localRefInfoOf(context, second.localRef).superseded, false, '不同身份不触发同身份 superseded');

    // 引用时再核（designated 四查之 b）：替换前代次的 token 已被同身份新代次作废
    // （superseded），同名替换后受害的是「替换时仍有效」的 token——重开比对身份直接失效。
    const staleVerify = await tools.reverifyLocalRef(context, second.localRef);
    assert.ok(staleVerify !== undefined && staleVerify.ok === false);
    assert.equal(staleVerify.reason, 'identity-changed', '同名替换按身份变化失效');
    const freshVerify = await tools.reverifyLocalRef(context, third.localRef);
    assert.ok(freshVerify !== undefined && freshVerify.ok === true, '当前 token 再核通过（身份＋重读哈希一致）');

    // 改写后的再核：内容变化按代次失效。
    replacement.content = Buffer.from('rewritten object\n');
    const genVerify = await tools.reverifyLocalRef(context, third.localRef);
    assert.ok(genVerify !== undefined && genVerify.ok === false);
    assert.equal(genVerify.reason, 'generation-changed', '重读哈希与登记代次不一致');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('文件 id 查询不可得（绑定面，design §3.4 登记降级）：成功页不签发 localRef，缓存键退化为路径身份＋内容哈希', async () => {
  const fake = fakeWith();
  fake.fileIdInfoUnsupported = true;
  fake.internalInfoUnsupported = true;
  const { tools, session, audits } = makeTools(fake);
  const context = { rootDir: WORKSPACE, lang: 'zh', toolTimeoutMs: 30000, localEvidence: session };
  try {
    const page = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` }, undefined, context);
    assert.equal(page.isError, false, '读取本身不受文件 id 查询不可得影响');
    assert.equal(page.localRef, undefined, '无对象身份可绑，不签发 localRef');
    assert.doesNotMatch(page.text, /\[localRef:/u, '成功页不附标记行');
    // 正文正确性由哈希承接：退化键（路径身份＋内容哈希）仍命中缓存（经审计行观测）。
    const again = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt`, offset: 0, limit: 4 }, undefined, context);
    assert.equal(again.isError, false);
    const readAudits = audits.filter((entry) => entry.tool === 'read_file');
    assert.equal(readAudits[0].reason.includes('cache=miss'), true, '首次整读脱敏未命中');
    assert.equal(readAudits[1].reason.includes('cache=hit'), true, '退化键的请求内缓存照常复用');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('共享账本接线（绑定面，design §3.6 本地计量）：遍历／候选／读取落同一账本，到界停止并按稳定码回喂', async () => {
  const fake = fakeWith();
  const { tools, session, audits } = makeTools(fake);
  try {
    // 落账：绑定面 glob 遍历 root＋docs 两目录、收集四个常规文件候选（reparse 条目不收集），
    // 枚举名字节进扫描字节；read_file 整文件读取按读入字节进同一账本。
    const budget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 1 << 20 } });
    const globbed = await tools.run('glob', { pattern: '**/*' }, undefined, { budget });
    assert.equal(globbed.isError, false);
    const afterWalk = budget.snapshot().used;
    assert.equal(afterWalk.directories, 2, '目录数落账（root＋docs）');
    assert.equal(afterWalk.fileCandidates, 4, '候选数落账（四个常规文件，reparse 条目不收集）');
    assert.ok((afterWalk.scannedBytes ?? 0) > 0, '目录遍历的条目名字节进扫描字节');
    const read = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` }, undefined, { budget });
    assert.equal(read.isError, false);
    assert.equal(
      budget.snapshot().used.scannedBytes,
      afterWalk.scannedBytes + Buffer.byteLength('workspace-a\n', 'utf8'),
      '整文件读取按读入字节落扫描字节',
    );

    // 目录到界（0 值界＝无余量）：不开始遍历，不完整说明＋稳定码随审计行可观测。
    const dirCapped = createBudget({ limits: { directories: 0, fileCandidates: 100, scannedBytes: 1 << 20 } });
    const stopped = await tools.run('glob', { pattern: '**/*' }, undefined, { budget: dirCapped });
    assert.equal(stopped.isError, false);
    assert.ok(stopped.text.includes('遍历达到上限'), '不完整说明照常回喂（部分结果风格）');
    assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-directories')), '目录到界稳定码随审计行可观测');
    assert.equal(dirCapped.snapshot().used.directories ?? 0, 0, '到界不再枚举任何目录');

    // 扫描字节到界：整文件读取拒读（绑定面先于任何 NtReadFile 分页读取），稳定文案回喂。
    const byteCapped = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 0 } });
    const readsBefore = fake.callsOf('NtReadFile').length;
    const refused = await tools.run('read_file', { path: `${WORKSPACE}\\a.txt` }, undefined, { budget: byteCapped });
    assert.equal(refused.isError, true);
    assert.equal(refused.denied, false, '到界不是拒止命中');
    assert.ok(refused.text.includes('共享取证预算已到界'), '按稳定文案回喂到界原因');
    assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')), '扫描字节到界稳定码随审计行可观测');
    assert.equal(fake.callsOf('NtReadFile').length, readsBefore, '到界拒读：不再发任何文件读取');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

// ── grep 送匹配前整文件脱敏（design §3.4「脱敏完成后交隔离匹配器」，绑定执行面）──

/** 绑定面 PEM 样本（与 fs 面 readonly-tools.test.mjs 同构：整块可遮蔽的多行敏感块）。 */
const BOUND_PEM_TEXT = 'header line\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC-BOUND-NOT-A-REAL-KEY\n-----END PRIVATE KEY-----\nfooter line\n';
const BOUND_PEM_PATTERN = '-----BEGIN PRIVATE KEY-----[\\s\\S]*?-----END PRIVATE KEY-----';

test('grep 先脱敏后匹配（绑定面·单文件）：多行敏感块整体遮蔽，体内片段不再可命中', async () => {
  const fake = fakeWith({ workspace: dirNode('root', [fileNode('pem.txt', Buffer.from(BOUND_PEM_TEXT))]) });
  const { tools, session } = makeTools(fake, { redactPatterns: [BOUND_PEM_PATTERN] });
  try {
    const body = await tools.run('grep', { pattern: 'SYNTHETIC-BOUND', path: `${WORKSPACE}\\pem.txt` });
    assert.equal(body.isError, false);
    assert.equal(body.text, '', '秘密体内片段零命中（送匹配器前已整块遮蔽）');
    const blockEnd = await tools.run('grep', { pattern: 'PRIVATE KEY', path: `${WORKSPACE}\\pem.txt` });
    assert.equal(blockEnd.isError, false);
    assert.equal(blockEnd.text, '', '块首尾行同样并入整块遮蔽');

    const normal = await tools.run('grep', { pattern: 'footer|header', path: `${WORKSPACE}\\pem.txt` });
    assert.equal(normal.isError, false);
    assert.match(normal.text, /pem\.txt:1: header line/u, 'header 命中');
    assert.match(normal.text, /pem\.txt:3: footer line/u, 'footer 行号取自整文件脱敏正文（原第 5 行→脱敏第 3 行）');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('grep 先脱敏后匹配（绑定面·目录）：正常候选照常命中，脱敏失败候选跳过计数、原文不外送', async () => {
  const fake = fakeWith({
    workspace: dirNode('root', [
      fileNode('pem.txt', Buffer.from(BOUND_PEM_TEXT)),
      fileNode('plain.txt', Buffer.from('plain n33dl3 tag ok\n')),
      fileNode('inflate.txt', Buffer.from(`${'X'.repeat(64)}\n`)),
    ]),
  });
  // 'X' 先膨胀为替换占位、'e' 在占位内二次命中即超预留（确定性容量失败）；plain 无命中
  // 零改写、pem 由 PEM 模式整块遮蔽后残余 e 替换在预留内——仅 inflate 稳定失败。
  // 路径前缀同过清单：通用字符模式同样遮蔽命中前缀中的普通字母（保守方向的
  // 过度遮蔽，不是泄漏）——命中断言只针对正文，路径形态不做精确断言。
  const { tools, session } = makeTools(fake, { redactPatterns: ['-----BEGIN PRIVATE KEY-----[\\s\\S]*?-----END PRIVATE KEY-----', 'X', 'e'] });
  try {
    const result = await tools.run('grep', { pattern: 'n33dl3|SYNTHETIC-BOUND', path: WORKSPACE });
    assert.equal(result.isError, false);
    assert.match(result.text, /plain n33dl3 tag ok/u, '正常候选照常命中');
    assert.doesNotMatch(result.text, /SYNTHETIC-BOUND|PRIVATE KEY/u, '敏感文件无可命中行');
    assert.match(result.text, /跳过 1 个正文或路径整文件脱敏失败的文件/u, '脱敏失败候选按跳过计数说明（目录尾注口径随键更新）');
    assert.ok(!result.text.includes('XXXX'), '脱敏失败候选的原文不外送');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

// ── grep 命中行路径前缀脱敏（design §3.4「grep」行路径出口，绑定执行面）──

test('grep 路径前缀脱敏（绑定面·单文件）：目标名中的秘密遮蔽，正文命中与行号不受影响', async () => {
  const fake = fakeWith({
    workspace: dirNode('root', [fileNode('deploy-key-7f3a9b2c.txt', Buffer.from('needle one\nneedle two\n'))]),
  });
  const { tools, session } = makeTools(fake, { redactPatterns: ['7f3a9b2c'] });
  try {
    const result = await tools.run('grep', { pattern: 'needle', path: `${WORKSPACE}\\deploy-key-7f3a9b2c.txt` });
    assert.equal(result.isError, false);
    assert.match(result.text, /deploy-key-\[redacted\]\.txt:1: needle one/u, '命中前缀的秘密段遮蔽、行号保留');
    assert.match(result.text, /deploy-key-\[redacted\]\.txt:2: needle two/u, '多行命中同口径');
    assert.doesNotMatch(result.text, /7f3a9b2c/u, '自定义规则秘密不随命中前缀外送');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('grep 路径前缀脱敏（绑定面·目录）：秘密名遮蔽、正常名与正文原样呈现', async () => {
  const fake = fakeWith({
    workspace: dirNode('root', [
      fileNode('corp-k3y-zz91qq.txt', Buffer.from('tag in k3y nam3\n')),
      fileNode('plain.txt', Buffer.from('tag plain\n')),
    ]),
  });
  // 自定义规则只在秘密名命中（清单无通用字符模式）：遮蔽形态干净、正常候选零改写。
  // 路径脱敏失败（跳过计数）与取消／预算反例由 fs 面同 helper 用例与既有共享账本／
  // 取消用例覆盖——redactGrepPath 是两执行面共用的同一实现路径。
  const { tools, session } = makeTools(fake, { redactPatterns: ['zz91qq'] });
  try {
    const result = await tools.run('grep', { pattern: 'tag', path: WORKSPACE });
    assert.equal(result.isError, false);
    assert.match(result.text, /plain\.txt:1: tag plain/u, '正常路径与正文照常命中（正常路径反例）');
    assert.match(result.text, /corp-k3y-\[redacted\]\.txt:1: tag in k3y nam3/u, '秘密名文件照常命中且前缀遮蔽');
    assert.doesNotMatch(result.text, /zz91qq/u, '路径中的自定义秘密不外送');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('grep 整文件脱敏失败（绑定面·单文件）：整次调用失败回占位与稳定码', async () => {
  const fake = fakeWith({ workspace: dirNode('root', [fileNode('grow.txt', Buffer.from('a'.repeat(100)))]) });
  const { tools, session } = makeTools(fake, { redactPatterns: ['.', 'e'] });
  try {
    const result = await tools.run('grep', { pattern: 'a', path: `${WORKSPACE}\\grow.txt` });
    assert.equal(result.isError, true);
    assert.match(result.text, /整文件脱敏失败，本文件不参与匹配/u, 'zh 档占位说明在场');
    assert.match(result.text, /\[redaction-unavailable:E_ISOLATION_CAPACITY\]/u, '稳定码随占位说明');
    assert.equal(result.bindingCode, 'redaction-failed', '脱敏失败码随结果透传');
    assert.ok(!result.text.includes('aaaa'), '原文不外送');
  } finally {
    await session.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});
