import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, rmdir, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createReadonlyTools, isDeniedPath } from '../lib/readonly-tools.js';
import { createReviewer } from '../lib/reviewer.js';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';
import * as prompt from '../lib/prompt.js';

/**
 * PowerShell 历史文件拒止的回归测试（design §3.4／§10.2）。
 *
 * 样本纪律：全部自造合成文本（SYNTHETIC_PSREADLINE_HISTORY_*），不读取真实
 * PowerShell 历史、不使用真实口令或账号资料；回喂验证用本地模型与消息替身在
 * 进程内跑生产审查循环，不联网、不调用真实模型。
 * 正例固定误伤边界：`PSReadLine` 段之外的普通 `*_history.txt` 照常可读；段目录
 * 自身可列举（列名可见不算读取正文）；不带宿主名前缀的 `history.txt` 不是
 * PSReadLine 生成形态、不在段级规则内。联结点与 8.3 短名用例沿用名称拒止的双
 * 形态纪律：字面与真实路径任一命中规范形态即拒止，双普通联结点保持可读。
 */

const MARKER = 'SYNTHETIC_PSREADLINE_HISTORY_NOT_A_REAL_SECRET';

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

test('isDeniedPath：PSReadLine 历史文件按上下文段拒止，段外普通同名后缀不受影响', () => {
  const denied = [
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt',
    '/home/u/.local/share/powershell/PSReadLine/ConsoleHost_history.txt',
    '/data/powershell/PSReadLine/ConsoleHost_history.txt',
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/Visual Studio Code Host_history.txt',
    'C:/USERS/U/APPDATA/ROAMING/MICROSOFT/WINDOWS/POWERSHELL/PSREADLINE/CONSOLEHOST_HISTORY.TXT',
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/CONSOLEHOST_history.txt',
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/nested/ConsoleHost_history.txt',
    'D:/mirror/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt',
    'D:/backup/PSReadLine/MyHost_history.txt',
  ];
  for (const path of denied) {
    const verdict = isDeniedPath(path);
    assert.equal(verdict.denied, true, path);
    assert.match(verdict.reason ?? '', /^history psreadline\//u, `reason 须标 history 类别与上下文段：${path}`);
  }
  assert.equal(
    isDeniedPath('C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt').reason,
    'history psreadline/consolehost_history.txt',
    'reason 以小写段名与基名写出',
  );
  const allowed = [
    'D:/docs/notes/chat_history.txt',
    'D:/work/PSReadLine 摘要/ConsoleHost_history.txt',
    'D:/work/psreadline-backup/ConsoleHost_history.txt',
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine',
    'C:/Users/u/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/history.txt',
    'D:/work/ConsoleHost_history.txt',
    'C:/x/src/a.txt',
  ];
  for (const path of allowed) assert.equal(isDeniedPath(path).denied, false, `普通路径不得误拦：${path}`);
  // 无扩展名历史仍由全局名称清单拒止（既有行为回归）。
  assert.equal(isDeniedPath('C:/x/bash_history').denied, true);
});

for (const viaAlias of [false, true]) test(`真实 IO（${viaAlias ? '目录别名' : '普通路径'}）：合成 PSReadLine 历史拒止且不回显正文；段外普通文件、列目录与搜索正例保持`, async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-psrl-hist-');
  const before = auditRows.length;
  const fixtureRoot = join(root, 'fixture');
  const aliasRoot = join(root, 'fixture-alias');
  const fixturePath = viaAlias ? aliasRoot : fixtureRoot;
  const psrl = join(fixturePath, 'AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine');
  const nested = join(psrl, 'nested');
  const unixPsrl = join(fixturePath, '.local/share/powershell/PSReadLine');
  const notes = join(fixturePath, 'plain-notes');
  try {
    await mkdir(fixtureRoot);
    if (viaAlias) await linkTo(fixtureRoot, aliasRoot);
    await mkdir(nested, { recursive: true });
    await mkdir(unixPsrl, { recursive: true });
    await mkdir(notes, { recursive: true });
    await writeFile(join(psrl, 'ConsoleHost_history.txt'), MARKER);
    await writeFile(join(psrl, 'Visual Studio Code Host_history.txt'), MARKER);
    await writeFile(join(nested, 'ConsoleHost_history.txt'), MARKER);
    await writeFile(join(unixPsrl, 'ConsoleHost_history.txt'), MARKER);
    await writeFile(join(notes, 'chat_history.txt'), MARKER);

    for (const sensitive of [
      join(psrl, 'ConsoleHost_history.txt'),
      join(psrl, 'Visual Studio Code Host_history.txt'),
      join(nested, 'ConsoleHost_history.txt'),
      join(unixPsrl, 'ConsoleHost_history.txt'),
    ]) {
      const result = await tools.run('read_file', { path: sensitive });
      assert.equal(result.denied, true, `须拒止：${sensitive}`);
      assert.equal(result.isError, true, sensitive);
      assert.ok(!result.text.includes(MARKER), `拒止结果不得回显正文：${sensitive}`);
    }
    // 短路径或目录别名可能使审计带 literal/real 前缀；类别判据须兼容双形态来源。
    const denyAudits = auditRows.slice(before).map((row) => String(row.reason ?? ''));
    assert.equal(
      denyAudits.filter((reason) => /deny=(?:(?:literal|real) )?history psreadline\//u.test(reason)).length,
      4,
      '四次敏感读取各留一条 history 类别审计（Windows 布局、Unix 布局、宿主变体、段下子目录）',
    );
    assert.ok(
      denyAudits.some((reason) => /deny=(?:(?:literal|real) )?history psreadline\/consolehost_history\.txt/u.test(reason)),
      'reason 标明上下文段与基名',
    );
    assert.ok(
      denyAudits.some((reason) => /deny=(?:(?:literal|real) )?history psreadline\/visual studio code host_history\.txt/u.test(reason)),
      '宿主变体基名同样命中',
    );
    if (viaAlias) {
      assert.ok(
        denyAudits.every((reason) => !reason.includes('deny=') || reason.includes('deny=literal history ')),
        '目录别名用例必须触发双形态来源前缀',
      );
    }
    const ordinary = join(notes, 'chat_history.txt');
    const read = await tools.run('read_file', { path: ordinary });
    assert.equal(read.isError, false, `段外普通同名后缀照常可读：${ordinary}`);
    assert.equal(read.text, `${MARKER}\n[localRef: ${read.localRef}]`, ordinary);
    // 列名可见不算读取正文：段目录自身可列举。
    const listing = await tools.run('list_dir', { path: psrl });
    assert.equal(listing.isError, false, '目录列举不拒止');
    assert.ok(listing.text.includes('ConsoleHost_history.txt'), '目录列表可见敏感名称');
    assert.ok(listing.text.includes('nested'), '子目录可见');
    // glob：敏感命中被过滤、段外普通文件保留。
    const globbed = await tools.run('glob', { pattern: '**/*_history.txt', cwd: fixturePath });
    assert.equal(globbed.isError, false);
    assert.ok(!globbed.text.includes('ConsoleHost_history.txt'), 'glob 不得列出敏感命中');
    assert.ok(globbed.text.includes(join(notes, 'chat_history.txt')), 'glob 保留段外普通文件');
    // grep：敏感文件内容不进结果，普通文件内容照常命中。
    const grepped = await tools.run('grep', { pattern: 'SYNTHETIC_PSREADLINE_HISTORY', path: fixturePath });
    assert.equal(grepped.isError, false);
    assert.ok(!grepped.text.includes('PSReadLine'), 'grep 输出不得含段目录路径');
    assert.ok(grepped.text.includes('plain-notes'), 'grep 保留普通文件命中');
  } finally {
    if (viaAlias) await removeLink(aliasRoot);
    await rm(root, { recursive: true, force: true });
  }
});

test('历史文件拒止的字面与真实双形态：联结点两个方向都拦，双普通联结点可读', async () => {
  const { root, tools, auditRows } = await makeToolkit('dsafm-psrl-dual-');
  const realStore = join(root, 'AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine');
  try {
    await mkdir(realStore, { recursive: true });
    await writeFile(join(realStore, 'ConsoleHost_history.txt'), MARKER);
    // 真实形态：普通字面经联结点指向段目录。
    const aliasIntoStore = join(root, 'plain-alias');
    await linkTo(realStore, aliasIntoStore);
    const viaReal = await tools.run('read_file', { path: join(aliasIntoStore, 'ConsoleHost_history.txt') });
    assert.equal(viaReal.denied, true, '真实形态命中须拒止');
    assert.ok(!viaReal.text.includes(MARKER));
    // 字面形态：段目录字面经联结点指向普通目录（用另一处父级，避免与真实目录撞名）。
    const plainTarget = join(root, 'plain-target');
    await mkdir(plainTarget);
    await writeFile(join(plainTarget, 'ConsoleHost_history.txt'), MARKER);
    const literalPsrl = join(root, 'mirror/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine');
    await mkdir(join(root, 'mirror/AppData/Roaming/Microsoft/Windows/PowerShell'), { recursive: true });
    await linkTo(plainTarget, literalPsrl);
    const viaLiteral = await tools.run('read_file', { path: join(literalPsrl, 'ConsoleHost_history.txt') });
    assert.equal(viaLiteral.denied, true, '字面形态命中须拒止');
    assert.ok(!viaLiteral.text.includes(MARKER));
    // 双形态来源与 history 类别随审计行可辨（real/literal 前缀由统一入口标注）。
    const reasons = auditRows.map((row) => String(row.reason ?? '')).filter((reason) => reason.includes('deny=') && reason.includes('history '));
    assert.ok(reasons.some((reason) => reason.includes('deny=real history psreadline/')), '真实形态命中带 real 前缀');
    assert.ok(
      reasons.some((reason) => reason.includes('deny=literal history psreadline/') || reason.includes('deny=history psreadline/')),
      '字面形态命中可辨',
    );
    // 双普通联结点正例：无任何段命中，照常可读。
    const plainLink = join(root, 'plain-link');
    await linkTo(plainTarget, plainLink);
    const plainRead = await tools.run('read_file', { path: join(plainLink, 'ConsoleHost_history.txt') });
    assert.equal(plainRead.isError, false, '双普通路径不得误拦');
    assert.equal(plainRead.text, `${MARKER}\n[localRef: ${plainRead.localRef}]`);
    await removeLink(plainLink);
    await removeLink(literalPsrl);
    await removeLink(aliasIntoStore);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PSReadLine 段为 8.3 短名拼写时经真实形态解析后仍拒止（不自证别名则明示跳过）', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('8.3 短名是 NTFS 形态，非 Windows 平台无该别名');
    return;
  }
  // 全新父目录＋段名目录：父目录里没有同干兄弟名，NTFS 对首个目录按顺序后缀（~1 起）
  // 生成短名，可确定性取得；ino 自证跨拼写等值，不依赖 realpath 的归一行为。
  const parent = await mkdtemp(join(tmpdir(), 'dsafm-psrl-sn-'));
  try {
    const canonical = join(parent, 'PSReadLine');
    await mkdir(canonical);
    await writeFile(join(canonical, 'ConsoleHost_history.txt'), MARKER);
    const real = await realpath(canonical);
    // 只接受段名本身是短名的候选：祖先路径自带别名拼写（如 TEMP 前缀含 8.3 短名）时，
    // 读路径的字面形态仍含规范段名，测不到本用例的目标形态，不算数。候选按 NTFS 规则
    // 构造：大写、滤非法字符、取前 6 字符＋~n，n 扫描 ~1..~4；ino 自证跨拼写等值，
    // 不依赖 realpath 的归一行为。
    const stem = basename(real).toUpperCase().replace(/[^A-Z0-9_-]/gu, '').slice(0, 6);
    const dirIno = (await stat(real)).ino;
    let alias = null;
    for (let n = 1; n <= 4; n += 1) {
      const candidate = join(parent, `${stem}~${n}`);
      try {
        if ((await stat(candidate)).ino === dirIno) {
          alias = candidate;
          break;
        }
      } catch {}
    }
    if (alias === null) {
      // 跳过原因写实：卷禁用 8.3（候选全部 stat 失败）；本环境下短名分支未被本用例执行。
      t.skip('未取得可自证的段名 8.3 短名：卷未启用 8.3 短名或顺序后缀不可构造');
      return;
    }
    assert.notEqual(basename(alias).toLowerCase(), basename(real).toLowerCase(), '别名拼写的段名须与真实段名不同（防恒真，不受祖先路径拼写差异影响）');
    const auditRows = [];
    const tools = createReadonlyTools({
      rootDir: parent,
      lang: 'en',
      dshHomeOf: () => join(parent, 'fake-home'),
      audit: (fields) => auditRows.push(fields),
    });
    const result = await tools.run('read_file', { path: join(alias, 'ConsoleHost_history.txt') });
    assert.equal(result.denied, true, '8.3 短名拼写的目标须拒止');
    assert.ok(!result.text.includes(MARKER), '拒止结果不得回显正文');
    // 字面形态的段名是短名、不命中；命中来自解析后的真实形态，审计带 real 前缀。
    assert.match(String(auditRows.at(-1)?.reason ?? ''), /deny=real history psreadline\//u);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('生产审查循环回喂：拒止后合成标记不进入下一轮模型请求（本地替身，不联网）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-psrl-flow-'));
  const psrl = join(root, 'AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine');
  const notes = join(root, 'plain-notes');
  await mkdir(psrl, { recursive: true });
  await mkdir(notes, { recursive: true });
  await writeFile(join(psrl, 'ConsoleHost_history.txt'), MARKER);
  await writeFile(join(notes, 'chat_history.txt'), MARKER);
  try {
    /** 本地审查循环替身：首轮固定发起对目标文件的 read_file，次轮给出合成拒绝结论。 */
    const runFlow = async (target) => {
      class LocalAssembler {
        constructor() { this.items = []; }
        push(chunk) { if (chunk.block) this.items.push(chunk.block); }
        blocks() { return this.items; }
      }
      const requests = [];
      let round = 0;
      const llm = { stream(request) {
        requests.push(structuredClone(request.messages));
        const block = round++ === 0
          ? { type: 'tool-call', id: 'synthetic-call', name: 'read_file', arguments: JSON.stringify({ path: target }) }
          : { type: 'text', text: '{"outcome":"deny","rationale":"Synthetic local transport only"}' };
        return (async function* () { yield { block }; })();
      } };
      const messages = {
        createUserMessage: (x) => ({ role: 'user', ...x }),
        createAssistantMessage: (x) => ({ role: 'assistant', ...x }),
        createToolResultMessage: (x) => ({ role: 'tool-result', ...x }),
      };
      const tools = createReadonlyTools({
        rootDir: root,
        lang: 'en',
        dshHomeOf: () => join(root, 'fake-dsh-home'),
        redactPatterns: [...DEFAULT_REDACT_PATTERNS],
      });
      const reviewer = createReviewer({ llm, blocks: { BlockAssembler: LocalAssembler }, messages, tools, prompt, audit: () => {} });
      const cfg = {
        reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 },
        resolution: { provider: 'local-synthetic', model: 'no-network-stub', layer: 'global' },
        context: { maxEntryBytes: 4096, redactPatterns: [...DEFAULT_REDACT_PATTERNS] },
        audit: { includePrompt: false, includeRaw: false },
        language: { agent: 'en' },
        ui: { trace: { capture: 'summary' } },
      };
      const verdict = await reviewer.review(
        { toolName: 'synthetic-tool', reason: 'No real operation' },
        { command: 'synthetic', cwd: root },
        { fields: {}, evidence: 'Synthetic data only.' },
        cfg,
        { id: 'synthetic-review', signal: new AbortController().signal },
      );
      const second = requests[1] ?? [];
      return { decision: verdict.decision, secondRequestHasMarker: JSON.stringify(second).includes(MARKER), streamCalls: requests.length };
    };
    // 敏感目标：工具结果被拒止，标记不进下一轮请求。
    const sensitive = await runFlow(join(psrl, 'ConsoleHost_history.txt'));
    assert.equal(sensitive.decision, 'deny');
    assert.equal(sensitive.streamCalls >= 2, true, '替身至少完成两轮请求');
    assert.equal(sensitive.secondRequestHasMarker, false, '合成标记不得进入下一轮模型请求');
    // 对照：段外普通同名后缀可读，标记随工具结果进入下一轮——传输本身无屏蔽，缺的只是拒止。
    const ordinary = await runFlow(join(notes, 'chat_history.txt'));
    assert.equal(ordinary.secondRequestHasMarker, true, '对照路径须证明回喂通道会携带内容');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
