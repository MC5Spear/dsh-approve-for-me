/**
 * 边界检查器的变异用例：**种下违规必须报红**。
 *
 * 「检查器全绿」与「公开范围干净」是两件事。一个恒绿的检查器会让 CI 形同虚设，
 * 而这类失效是静默的——没有任何读数会提示你。本用例因此不去验「当前树干净」，
 * 而是逐条喂进**已知违规样本**，要求对应判据把它们抓出来；再喂进**已知合法样本**，
 * 要求它们不被误报（误报会逼着后来者放宽判据，那才是真正的失守路径）。
 *
 * 样本一律按片段拼装：本文件自己也在受检范围内，字面写出禁用形态会让它变成违规样本。
 * 规则表与样本成对增减：新增判据（如退役需求编号锚）必须同步补变异样本，
 * 「每条判据都能抓到自己的已知违规样本」会红在缺样本的判据上。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmTree } from './helpers/rm-tree.mjs';

import {
  EXEMPT,
  FINGERPRINTS,
  INTERNAL_REFS,
  auditExempt,
  checkStructure,
  enumerateTracked,
  publicIssueIdsOf,
  runCheck,
  scanText,
} from '../tools/check-public-surface.mjs';

/** 反斜杠——拼装本机路径样本用，避免在源码里写出完整路径字面。 */
const BS = String.fromCharCode(92);
/** 片段拼接——与 BS/LOCAL_LINE 同因：避免本文件字面写出禁用形态。 */
const j = (...parts) => parts.join('');
/** 本机例外那一行（拼装，免得本文件自己被「源码直写本机侧字面」判据判红）。 */
const LOCAL_LINE = j('.', 'local/');

/** 每条判据一个已知违规样本：判据 id → 样本文本（可多行，一行一个形态）。 */
const VIOLATIONS = new Map([
  // 路径类判据的样本必须同时钉「尾分隔符形态」与「裸形态」（段符后直接行尾/标点/引号）——
  // 判据用负向前瞻而非要求尾分隔符，正是为了抓住裸形态；样本不钉住它，日后改回
  // 「要求尾分隔符」的写法不会有任何测试变红。
  ['dev-root', j('工作目录 ', 'D:', BS, 'P', BS, 'proj', '\n', '服务跑在 ', 'D:', BS, 'P', '，会话可能在别处\n', '根目录 "', 'D:', BS, BS, 'P', '" 或 "', 'D:/', 'P', '"')],
  ['user-home', j('profile 在 ', 'C:', BS, 'Users', BS, 'user', BS, '.dsh', '\n', '家目录 ', 'C:', BS, 'Users', BS, 'user')],
  ['host-install-dir', j('锚点树 ', 'dsh', '-service', BS, 'node_modules')],
  ['codex-checkout', j('行为蓝本 ', 'codex', '-build')],
  ['instance-verify', j('服务监听 127.0.0.1:', '381', '14')],
  ['instance-dev', j('开发实例 127.0.0.1:', '382', '00')],
  ['service-name', j('NSSM 服务名 ', 'dsh', '-web')],
  ['deploy-script', j('跑 tools/', 'deploy', '-', '381', '14', '.ps1')],
  ['hostname', j('主机名 DESKTOP', '-', '5MUG', 'FHQ')],
  ['ledger-md', j('事实依据引 ', 'facts', '.md', ' 的条目号')],
  ['codex-facts', j('见 ', 'codex', '-review-facts')],
  ['fact-id', j('该 seat 是 single（', 'F', '18', '）')],
  ['question-id', j('规则层 reason 见 ', 'Q', '4')],
  ['retired-req-id', j('判据见 R', '29', '；变体 R', '30', 'b 与 R', '32', '-3 也算')],
  ['process-doc', j('过程稿 ', 'impl', '-review-r55.md', ' 有记录')],
  ['shots', j('截图 ', 'docs', '/shots/38-x.png')],
  ['evidence', j('证据 ', 'docs', '/evidence/r55-x.txt')],
  ['scratch', j('工作区 ', '.', 'tmp/oss-scan.mjs')],
  ['deploy-log', j('部署记录 ', 'deploy', '-', '381', '14-r27.md')],
  ['alpha8-design-doc', j('依据 ', 'design', '-alpha8-guard', ' §3 与 ', 'design', '-alpha9-guard')],
  ['issue-id-code', j('见 ', 'ISS', '-999999')],
  // 短码只在注释里报（代码里同形的是错误码、编码字与分组名，见下方反例），所以样本写成注释。
  ['case-id-code', j('// 绕过核对（', 'G', '1-C', '1）；对照 ', 'G', '2-新-', '3')],
  ['case-id-annotation', j('// 审查编号 ', 'B', '-1、', 'R', '-7、', 'N', '4、', 'T', '9、', 'C', '123、', 'E', '10；', '盲', '审⑧修复')],
  ['round-id-code', j('依据 §4.2 ', 'r', '11')],
  ['round-id-annotation', j('// ', 'r', '42 修复；§4.2，', 'r', '9 修复')],
  ['jargon-error-code', j('通用', '兜', '底', '句；', '收', '口')],
]);

test('变异：每条判据都能抓到自己的已知违规样本', () => {
  for (const rule of [...FINGERPRINTS, ...INTERNAL_REFS]) {
    const sample = VIOLATIONS.get(rule.id);
    assert.notEqual(sample, undefined, `判据 ${rule.id} 没有配变异样本——新判据必须带样本，否则它能否报警无人知晓`);
    // 新增判据按源码文件类型生效；指纹与文档类判据不受影响。
    const hits = scanText(sample, { file: 'lib/sample.js' });
    const matched = hits.filter((h) => h.rule === rule.id);
    assert.ok(matched.length > 0, `判据 ${rule.id} 没抓到样本「${sample}」——检查器对该类违规失效`);
  }
});

test('变异：样本的判据覆盖完整（没有多余样本，也没有漏配样本）', () => {
  const known = new Set([...FINGERPRINTS, ...INTERNAL_REFS].map((r) => r.id));
  for (const id of VIOLATIONS.keys()) {
    assert.ok(known.has(id), `变异样本 ${id} 对应的判据已不存在——样本成了摆设，删掉它`);
  }
  assert.equal(VIOLATIONS.size, known.size, `判据数 ${known.size} 与样本数 ${VIOLATIONS.size} 不等`);
});

test('变异：路径类判据按形态计数——裸形态必须逐一命中', () => {
  // 只断「≥1 命中」钉不住裸形态：样本里常规形态（尾分隔符）总在那儿，判据若回退成
  // 「要求尾分隔符」的写法，裸形态全部漏检而套件照样绿。这里按形态精确计数把每一行
  // 形态都钉死——判据少抓一种形态（漏检）或样本多一行（计数过期）都必须红。
  const EXPECTED_FORMS = new Map([
    ['dev-root', 4], // 常规尾分隔符＋全角标点裸＋转义双反斜杠引号裸＋正斜杠引号裸
    ['user-home', 2], // 常规尾分隔符＋行尾裸
  ]);
  for (const [id, forms] of EXPECTED_FORMS) {
    const sample = VIOLATIONS.get(id);
    const hits = scanText(sample, { file: 'sample.md' }).filter((h) => h.rule === id);
    assert.equal(hits.length, forms, `判据 ${id} 应命中 ${forms} 种形态，实际 ${hits.length}——裸形态漏检或样本与计数漂移`);
  }
});

test('反例：合法形态不得误报（本机路径的邻居、小节引用、公开文档指针）', () => {
  const LEGAL = [
    j('安装到 ', 'D:', BS, 'Program Files', BS, 'node'), // 盘符相邻但目录名不是本机开发根
    j('主机 DESKTOP', '-', 'workstation'), // 有短横线但无数字，不是本机主机名形态
    j('编码 ', 'UTF', '-8', ' 与 ', 'ISO', '-8859-1'),
    j('见 §', '4.2', ' 判定口径'), // 小节引用合法；R 编号锚已退役，由变异样本钉住
    j('见 ', 'docs', '/requirements.md', ' 与 ', 'docs', '/design.md'), // 随仓公开的文档，合法
    'npm run check:public-surface',
    j('实例 URL 由配置给出，源码不写端口'),
  ];
  for (const sample of LEGAL) {
    const hits = scanText(sample, { file: 'legal.md' });
    assert.deepEqual(hits, [], `合法样本被误报：${sample} → ${JSON.stringify(hits)}（误报会逼着后来者放宽判据）`);
  }
});

test('变异：违规记录带得出文件、行号与列号（供人定位，而不是只报一个总数）', () => {
  const text = ['第一行正常', j('第二行有 ', 'F', '33', ' 标记'), '第三行正常'].join('\n');
  const hits = scanText(text, { file: 'locate.md' }).filter((h) => h.rule === 'fact-id');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2, '行号错位——报告指向的行不是真正违规的那一行');
  assert.equal(hits[0].file, 'locate.md');
  assert.ok(hits[0].column > 0, '列号缺失');
});

test('结构变异：`.gitignore` 少了本机例外那一条，结构判据必须报红', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `node_modules/\n`, 'utf8');
    const bad = checkStructure(root, []);
    assert.ok(
      bad.some((v) => v.label.includes(LOCAL_LINE)),
      '`.gitignore` 缺本机例外行时结构判据没红——本机例外失守不会被发现',
    );

    // 正向对照：补上那一条之后必须转绿，否则上面的红是恒红的假警报。
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\nnode_modules/\n`, 'utf8');
    const good = checkStructure(root, []);
    assert.equal(good.length, 0, `补上例外行后仍有结构违规：${JSON.stringify(good)}`);
  } finally {
    rmTree(root);
  }
});

test('结构变异：源码直接写本机侧字面必须报红，配置加载器与判据自身豁免', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    mkdirSync(join(root, 'tools'), { recursive: true });
    const literal = j('const p = "', '.', 'local/config.mjs', '";');
    writeFileSync(join(root, 'tools', 'rogue.mjs'), literal, 'utf8');
    const hits = checkStructure(root, ['tools/rogue.mjs']);
    assert.ok(hits.some((v) => v.file === 'tools/rogue.mjs'), '源码直写本机侧字面没被报出来');

    // 豁免件：配置加载器允许承载该字面（它是公开范围通向本机侧的唯一入口）。
    writeFileSync(join(root, 'tools', 'local-config.mjs'), literal, 'utf8');
    const exempt = checkStructure(root, ['tools/local-config.mjs']);
    assert.equal(exempt.length, 0, `配置加载器被误报：${JSON.stringify(exempt)}`);
  } finally {
    rmTree(root);
  }
});

test('结构判据区分项目内仓引用与 Unix 用户数据路径：~/.local 等合法路径不误报', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    mkdirSync(join(root, 'lib'), { recursive: true });
    // PSReadLine 历史的标准用户路径（tilde 形、绝对 home 形、环境变量形）都是合法用户数据
    // 路径说明——不是本仓内仓引用，不得误报（CI 首步即此检查，误报挡住整个矩阵）。
    writeFileSync(
      join(root, 'lib', 'user-paths.mjs'),
      [
        j('// PSReadLine 历史位于 ~/.', '', '', 'local/share/powershell/', ''),
        j('// 或 /home/u/.', '', '', 'local/share/powershell/PSReadLine/ConsoleHost_history.txt', ''),
        j('// 或 $HOME/.', '', '', 'local/share ——均按用户主目录解析。', ''),
      ].join('\n'),
      'utf8',
    );
    const clean = checkStructure(root, ['lib/user-paths.mjs']);
    assert.equal(clean.length, 0, `合法用户数据路径被误报为内仓引用：${JSON.stringify(clean)}`);

    // 对照：相对路径起点（行首／空白／引号后）的本机侧字面仍是项目内仓引用，照常报红。
    writeFileSync(
      join(root, 'lib', 'rogue.mjs'),
      j('const doc = read(".', '', '', 'local/docs/notes.md"); // ', '', '', 'local 侧文档', ''),
      'utf8',
    );
    const hits = checkStructure(root, ['lib/rogue.mjs']);
    assert.ok(hits.some((v) => v.file === 'lib/rogue.mjs'), '相对路径形态的内仓引用必须仍被报出');
  } finally {
    rmTree(root);
  }
});

test('变异：跟踪文件落进本机侧的路径必须报红', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    const hits = checkStructure(root, [j('.', 'local/docs/facts', '.md')]);
    assert.ok(hits.some((v) => v.label.includes('本机侧')), '跟踪到本机侧的文件没被报出来');
  } finally {
    rmTree(root);
  }
});

test('变异：豁免件带着本机指纹还在公开层里时，「发布前待办」必须报出来', () => {
  // 防线的现行语义：被豁免文件若仍被 git 跟踪会随仓发布，命中不出现在主判据读数
  // ——豁免不能盖住泄漏。
  // 因此这里**临时注入**一条豁免来测机制本身：
  // 否则机制会因为没有活条目而永远返回空，测试也就随之恒真。
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  const probe = 'probe-exempt.md';
  try {
    writeFileSync(join(root, probe), j('部署在 ', 'D:', BS, 'P', BS, 'x'), 'utf8');
    EXEMPT.set(probe, { reason: '测试临时注入', audit: true });
    const pending = auditExempt(root);
    assert.equal(pending.length, 1, `应报出 1 件待办，实际 ${JSON.stringify(pending)}`);
    assert.equal(pending[0].file, probe);
    assert.ok(pending[0].hits > 0, '命中了本机指纹却没计入待办');

    // 正向对照：文件移出公开层后待办必须消失——否则这一段是恒红的假警报，很快会被无视。
    rmSync(join(root, probe));
    assert.deepEqual(auditExempt(root), [], '文件不在树里时待办仍在报');
  } finally {
    EXEMPT.delete(probe);
    rmTree(root);
  }
});

test('变异：嵌套 Git 环境下待检根仍用自己的文件清单——外仓清单不得使判据静默', (t) => {
  // 待检根嵌在另一个 Git 仓库里时（仓内导出副本、临时根落在受跟踪目录内），
  // `git ls-files` 会成功但列出**外仓**的清单；若不核对 toplevel 直接采信，指纹与
  // 豁免审计会按外仓清单扫不到待检根的样本——合成反例静默漏检。判据必须在这种
  // 形态下退回文件系统遍历并报出回退来源，样本照常检出。
  const outer = mkdtempSync(join(tmpdir(), 'dsafm-nested-'));
  try {
    try {
      execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet', outer]);
    } catch {
      t.skip('git 不可用（或被沙箱拦截），无法合成嵌套仓库环境');
      return;
    }
    const root = join(outer, 'nested', 'check-root');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    writeFileSync(join(root, 'sample.md'), j('工作目录 ', 'D:', BS, 'P', BS, 'proj', '\n', '判据见 R', '29', '\n'), 'utf8');
    // 回退来源如实报出：toplevel 不等于待检根 → 文件系统遍历。
    const enumerated = enumerateTracked(root);
    assert.match(enumerated.source, /文件系统遍历/u, 'toplevel 不匹配时必须报出遍历回退来源');
    assert.ok(enumerated.files.includes('sample.md'), '遍历清单包含待检根自身文件');
    // 样本照常检出：指纹与退役需求锚都不被外仓清单静默。
    const violations = runCheck(root).violations;
    assert.ok(violations.some((v) => v.rule === 'dev-root'), '本机指纹样本未检出——判据被外仓清单静默');
    assert.ok(violations.some((v) => v.rule === 'retired-req-id'), '退役需求锚样本未检出——判据被外仓清单静默');
  } finally {
    rmTree(outer);
  }
});

test('反例：判据自身的豁免不进待办（它的规则表就是那些正则源码，不是泄漏）', () => {
  const pending = auditExempt();
  const files = pending.map((p) => p.file);
  assert.equal(
    files.includes('tools/check-public-surface.mjs'),
    false,
    '判据自身被当成泄漏报了出来——定义性噪声会淹掉真待办',
  );
});

test('反例：临时工单归档后不得再被豁免（重新放回公开层必须整用例变红，而不是一段提示）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    writeFileSync(join(root, 'OPENSOURCE-PREP.md'), j('部署在 ', 'D:', BS, 'P', BS, 'x'), 'utf8');
    const violations = runCheck(root).violations;
    const hits = violations.filter((v) => v.file === 'OPENSOURCE-PREP.md');
    assert.ok(hits.length > 0, '归档的临时工单被放回公开层却没报红——豁免撤销失效了');
    assert.equal(auditExempt(root).length, 0, '它已不在豁免清单里，不该出现在「发布前待办」中');
  } finally {
    rmTree(root);
  }
});

test('反例：锁文件 integrity 哈希值里的判据形态不报（生成数据，不是人写引用）', () => {
  // 哈希值按片段拼装：R 锚形态（含连字母，靠 base64 后的加号制造词边界）与五位数端口
  // 形态都藏在 integrity 值里。不归一化的话这两条都会命中——公开范围检查将随依赖重锁
  // 撞上不可预知的哈希形态而变红，且无法处置（哈希由包内容决定，改不了）。
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    const lock = [
      '{',
      '  "name": "x",',
      j('  "integrity": "sha512-R', '75r+GkYP+x', '381', '14ab=="'),
      '}',
    ].join('\n');
    writeFileSync(join(root, 'package-lock.json'), lock, 'utf8');
    const violations = runCheck(root).violations;
    assert.deepEqual(violations, [], `integrity 值内的生成形态被误报：${JSON.stringify(violations)}`);
  } finally {
    rmTree(root);
  }
});

test('变异：超过单文件上限的文本不被静默跳过——skipped-oversize 计入结果且退出码非零', async () => {
  // 反例：把本机开发根标记放在略超 4 MiB 的公开候选文本后，旧实现只静默跳过该文件，
  // 违规零命中且读数只显示扫描数——检查器覆盖缺口不可见。超限文件必须显式登记原因与字节数，
  // 其余文件照常扫描，覆盖缺口不得以退出码 0 静默。
  const { MAX_SCAN_BYTES, exitCodeOf } = await import('../tools/check-public-surface.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-oversize-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    const limit = 4 * 1024 * 1024;
    assert.equal(MAX_SCAN_BYTES, limit, '单文件上限保持 4 MiB（测试样本与判据同界）');
    const marker = j('工作目录 ', 'D:', BS, 'P', BS, 'proj');
    const large = `${'a'.repeat(limit + 1)}\n${marker}`;
    writeFileSync(join(root, 'fiction.md'), large, 'utf8');
    writeFileSync(join(root, 'small.md'), `${marker}\n`, 'utf8');
    const report = runCheck(root);
    // 大文件不阻断其余文件的扫描：小样本照常检出。
    assert.ok(report.violations.some((v) => v.rule === 'dev-root' && v.file === 'small.md'), '其余文件照常扫描');
    // 大文件显式登记为未扫：不冒充已扫、不冒充无违规。
    const skipped = report.skipped.find((entry) => entry.file === 'fiction.md');
    assert.equal(skipped?.reason, 'skipped-oversize', '超限文件必须显式报告 skipped-oversize');
    assert.equal(skipped.bytes, Buffer.byteLength(large, 'utf8'), '记录实际字节数');
    assert.equal(report.violations.some((v) => v.file === 'fiction.md'), false, '超限内容未扫不得报成命中');
    // 内容未检＝没有全绿：覆盖缺口不得以退出码 0 静默。
    assert.notEqual(exitCodeOf(report), 0, '有 skipped-oversize 时退出码非零');
    // 正向对照：移除超限文件与小样本后同根恢复全绿（skipped 为空、退出 0），不制造恒红。
    rmSync(join(root, 'fiction.md'));
    rmSync(join(root, 'small.md'));
    const clean = runCheck(root);
    assert.deepEqual(clean.skipped, [], '无超限文件时不产生跳过记录');
    assert.equal(exitCodeOf(clean), 0, '覆盖完整时退出码仍为 0');
  } finally {
    rmTree(root);
  }
});

test('变异：同一文件里 integrity 行之外的 R 锚照报（归一化不缩小判据范围）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    const lock = [
      '{',
      j('  "//note": "判据见 R', '29，人写的引用必须照报"'),
      j('  "integrity": "sha512-R', '75r+GkYP=="'),
      '}',
    ].join('\n');
    writeFileSync(join(root, 'package-lock.json'), lock, 'utf8');
    const hits = runCheck(root).violations.filter((v) => v.rule === 'retired-req-id');
    assert.equal(hits.length, 1, `integrity 归一化后人写的 R 锚也不报了：${JSON.stringify(hits)}`);
    assert.equal(hits[0].line, 2, '行号应指向 integrity 行之外的那一行');
  } finally {
    rmTree(root);
  }
});

test('反例：合法的错误码、编码字与分组名不误报——短码只在注释里报', () => {
  // 这些字母数字组合在代码里各有本义：错误码、容量编码、分组名、rpcId。按短码全量匹配的
  // 写法会把它们一并报红，后来者只能放宽判据，真泄漏随之漏过。
  const code = [
    'const code = "E10";',
    'const limit = "C100";',
    'const group = "G1-0";',
    'const rpcId = `r${seq}`;',
    'const value = a / b / c; // 连续的除号不是注释起点，这一句是',
  ].join('\n');
  assert.deepEqual(scanText(code, { file: 'lib/legal.js' }), [], '合法代码被短码判据误报');
  // 同一行的注释里出现才算内部编号：列号指向注释里的那个编号。
  const text = ['const a = 1;', j('const b = "E10"; // 边界 ', 'C', '123'), 'const c = "C100";'].join('\n');
  const hits = scanText(text, { file: 'lib/legal.js' });
  assert.equal(hits.length, 1, `只应报出注释里的一处，实际 ${JSON.stringify(hits)}`);
  assert.equal(hits[0].rule, 'case-id-annotation');
  assert.equal(hits[0].line, 2);
  assert.equal(hits[0].match, j('C', '123'));
  assert.equal(text.split('\n')[1].slice(hits[0].column - 1), j('C', '123'), '列号没有指向注释里的编号');
});

test('随包的提示稿与说明稿同样受源码判据约束：.md 不是代码，但随包发布', () => {
  const text = [
    j('参考 ', 'design', '-alpha8-guard'),
    j('问题 ', 'ISS', '-999999'),
    j('找不到时用', '兜', '底', '句'),
  ].join('\n');
  for (const file of ['policy/zh.md', 'assets/skills/demo/SKILL.md']) {
    const rules = scanText(text, { file }).map((h) => h.rule);
    for (const rule of ['alpha8-design-doc', 'issue-id-code', 'jargon-error-code']) {
      assert.ok(rules.includes(rule), `${file} 漏报判据 ${rule}：${JSON.stringify(rules)}`);
    }
  }
  // 仓库文档不是随包文件：问题编号是公开清单的正常引用，这几条判据不施加在文档上。
  assert.deepEqual(scanText(text, { file: 'docs/notes.md' }), [], '仓库文档被源码判据误报');
});

test('按判据豁免：词表样本文件只跳过黑话判据，本机指纹与其余引用照常检查', () => {
  // 整文件豁免会把样本文件的本机指纹也一并放过；样本文件只因为一条判据必须承载禁用形态，
  // 没有理由连指纹都不查。
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-scoped-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'test', 'text-hygiene.test.mjs'),
      [
        j('const marker = ', 'D:', BS, 'P', BS, 'x', ';'),
        j('// 通用', '兜', '底', '句'),
        j('// 见 ', 'facts', '.md'),
      ].join('\n'),
      'utf8',
    );
    const rules = runCheck(root).violations.map((v) => v.rule);
    assert.ok(rules.includes('dev-root'), `豁免文件里的本机指纹没被报出来：${JSON.stringify(rules)}`);
    assert.ok(rules.includes('ledger-md'), `豁免文件里的内部引用没被报出来：${JSON.stringify(rules)}`);
    assert.equal(rules.includes('jargon-error-code'), false, '词表样本里的黑话被误报');
  } finally {
    rmTree(root);
  }
});

test('可引用的公开问题编号按待检根的文档现算，不沿用本仓清单', () => {
  // 编号白名单若在模块加载时固定，检查别的目录时会拿本仓文档去豁免那边的悬空引用。
  const root = mkdtempSync(join(tmpdir(), 'dsafm-surface-issues-'));
  try {
    writeFileSync(join(root, '.gitignore'), `${LOCAL_LINE}\n`, 'utf8');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'docs', 'issues.md'), `| ${j('ISS', '-424242')} | 示例条目 |\n`, 'utf8');
    writeFileSync(
      join(root, 'lib', 'x.js'),
      [j('// 见 ', 'ISS', '-424242'), j('// 见 ', 'ISS', '-999998'), j('// 见 ', 'ISS', '-655')].join('\n'),
      'utf8',
    );
    const hits = runCheck(root).violations.filter((v) => v.rule === 'issue-id-code').map((v) => v.line);
    assert.deepEqual(hits, [2, 3], `只放行待检根文档里列出的编号，实际报在行 ${JSON.stringify(hits)}`);
    // 带字母的变体不在公开清单的编号形态内，文档里列没列过都算未公开引用。
    assert.ok(scanText(j('// 见 ', 'ISS', '-D9'), { file: 'lib/x.js' }).some((h) => h.rule === 'issue-id-code'), '带字母的内部编号变体漏报');
    assert.equal(publicIssueIdsOf(root).has(j('ISS', '-424242')), true);
    assert.equal(publicIssueIdsOf(root).has(j('ISS', '-999998')), false);
  } finally {
    rmTree(root);
  }
});
