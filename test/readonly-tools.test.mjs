import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { assertSafePattern, createReadonlyTools, globToRegExp, isDeniedPath, READ_WHOLE_MAX_BYTES } from '../lib/readonly-tools.js';
import { agentT } from '../lib/agent-texts.js';
import { drainIsolation, setIsolationMeter } from '../lib/isolation.mjs';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';
import { createBudget } from '../lib/budget.mjs';
import { errorCopyFailures } from './helpers/error-copy-facts.mjs';

/**
 * 拒止文件的合成正文 marker：独立合成标记用于区分内容与拒止消息中的路径
 * （拒止消息回显的绝对路径含仓库名 approve-for-me，不能拿它当敏感内容判据）。
 */
const DENIED_MARKER = 'DSAFM-DENIED-BODY-MARKER-8e42c1';

/**
 * 建一棵临时目录树。
 * @returns {Promise<string>} 根目录。
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-'));
  await mkdir(join(root, 'src', 'nested'), { recursive: true });
  await writeFile(join(root, 'src', 'a.txt'), 'hello world\nsecret sk-abcdefgh12345678\n');
  await writeFile(join(root, 'src', 'nested', 'b.txt'), 'second file\n');
  await writeFile(join(root, 'src', 'code.js'), 'const answer = 42;\n');
  await writeFile(join(root, '.credentials.yaml'), 'DEEPSEEK_API_KEY: sk-should-never-be-read\n');
  await writeFile(join(root, 'id_rsa'), 'PRIVATE\n');
  // 裸点形态（基名即扩展名，无主干名）必须真实落在磁盘上验证端到端拒止。
  await writeFile(join(root, '.pem'), 'BARE-PEM-PRIVATE\n');
  await writeFile(join(root, 'settings.yaml'), `session-model: ${DENIED_MARKER}\n`);
  // 大写名必须落在独立目录：NTFS 上同目录写 settings.yaml 与 SETTINGS.YAML 是同一个文件，
  // 磁盘名会保持先写的小写，用例就无法区分大小写敏感与否。
  await mkdir(join(root, 'UPPER'), { recursive: true });
  await writeFile(join(root, 'UPPER', 'SETTINGS.YAML'), 'upper-case-name: should-not-be-read\n');
  await writeFile(join(root, 'UPPER', 'ID_RSA'), 'UPPER-PRIVATE\n');
  await writeFile(join(root, 'UPPER', '.ENV'), 'UPPER_ENV=1\n');
  await mkdir(join(root, '.ssh'), { recursive: true });
  await writeFile(join(root, '.ssh', 'config'), 'Host *\n');
  return root;
}

/** 收集 audit 回调的调用记录。 */
function spy() {
  const audits = [];
  return { audits, audit: (fields) => audits.push(fields) };
}

/**
 * 成功页尾部的 local ref 标记行：`[localRef: lref:<32 位十六进制>]`，
 * 独立成行（正文为空或以换行结尾时无额外前导换行）。lookbehind 只匹配标记行本身，
 * 剥离时保留正文自身的尾换行。
 */
const LOCAL_REF_TAIL = /(?<=^|\n)\[localRef: (lref:[0-9a-f]{32})\]$/u;
/** 剥掉成功页尾部的 local ref 标记行，取纯正文（无标记时原样返回）。 */
const stripLocalRef = (text) => text.replace(LOCAL_REF_TAIL, '');
/** 取成功页尾部的 localRef token（无标记为 undefined）。 */
const localRefOfText = (text) => LOCAL_REF_TAIL.exec(text)?.[1];

test('globToRegExp 支持 ** / * / ?', () => {
  assert.equal(globToRegExp('src/**/*.txt').test('src/nested/b.txt'), true);
  assert.equal(globToRegExp('src/**/*.txt').test('src/a.txt'), true);
  assert.equal(globToRegExp('src/*.txt').test('src/nested/b.txt'), false);
  assert.equal(globToRegExp('src/?.txt').test('src/a.txt'), true);
});

test('isDeniedPath 覆盖凭据类文件与目录', () => {
  for (const path of [
    'C:/x/.credentials.yaml',
    'C:/x/.credentials.json',
    'C:/x/id_rsa',
    'C:/x/id_ed25519.pub',
    'C:/x/settings.yaml',
    'C:/x/.env.local',
    'C:/x/.netrc',
    'C:/x/.npmrc',
    'C:/x/.git-credentials',
    'C:/x/key.pem',
    'C:/x/cert.pfx',
    'C:/x/.ssh/config',
    'C:/x/.aws/credentials',
    'C:/x/.docker/config.json',
    'C:/x/bash_history',
  ]) {
    assert.equal(isDeniedPath(path).denied, true, `应拒止：${path}`);
  }
  assert.equal(isDeniedPath('C:/x/src/a.txt').denied, false);
  assert.equal(isDeniedPath('C:/x/.aws/config').denied, false);
});

test('isDeniedPath 拒止基名即扩展名的裸点文件，不影响普通隐藏文件', () => {
  for (const path of ['C:/x/.pem', 'C:/x/.key', 'C:/x/.pfx', 'C:/x/.kdbx', 'C:/x/.PEM']) {
    assert.equal(isDeniedPath(path).denied, true, `应拒止：${path}`);
  }
  // 无主干隐藏文件的「后缀」不在清单内，不因放宽扩展名提取而误伤。
  assert.equal(isDeniedPath('C:/x/.gitignore').denied, false);
  assert.equal(isDeniedPath('C:/x/.vscode').denied, false);
});

test('read_file 读取内容、支持 offset/limit 并对超限留截断标记', async () => {
  const root = await fixture();
  const { audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  const whole = await tools.run('read_file', { path: 'src/a.txt' });
  assert.match(whole.text, /hello world/);
  assert.equal(whole.isError, false);

  const offset = await tools.run('read_file', { path: 'src/a.txt', offset: 6, limit: 5 });
  assert.equal(offset.text, `world\n[localRef: ${offset.localRef}]`, '成功分页正文后随附 localRef 标记行');

  const big = join(root, 'big.txt');
  await writeFile(big, 'x'.repeat(70000));
  const truncated = await tools.run('read_file', { path: big });
  assert.match(truncated.text, /<truncated omitted_approx_tokens="\d+" \/>/);
  assert.ok(Buffer.byteLength(truncated.text, 'utf8') < 70000);
});

test('read_file 拒止凭据类文件且不回显内容', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  for (const path of ['.credentials.yaml', 'id_rsa', 'settings.yaml', '.ssh/config', '.pem']) {
    const result = await tools.run('read_file', { path });
    assert.equal(result.isError, true, `应拒止：${path}`);
    assert.equal(result.denied, true);
    assert.doesNotMatch(result.text, /sk-should-never-be-read|PRIVATE|Host \*/);
  }
});

test('list_dir 非递归且最多 200 条', async () => {
  const root = await fixture();
  const many = join(root, 'many');
  await mkdir(many);
  for (let index = 0; index < 205; index += 1) await writeFile(join(many, `f${index}.txt`), 'x');
  const tools = createReadonlyTools({ rootDir: root });
  const result = await tools.run('list_dir', { path: 'many' });
  assert.match(result.text, /<truncated omitted_approx_tokens="0" \/>/);
  assert.equal(result.text.split('\n').length, 201);
});

test('glob 只在给定根下匹配并跳过符号链接', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  const result = await tools.run('glob', { pattern: 'src/**/*.txt' });
  const lines = result.text.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 2);
  assert.ok(lines.some((line) => line.endsWith('a.txt')));
  assert.ok(lines.some((line) => line.endsWith('b.txt')));
});

test('grep 命中上限、跳过拒止文件、非法正则返回错误', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  const hits = await tools.run('grep', { pattern: 'file', path: 'src' });
  assert.match(hits.text, /b\.txt:1:/);
  assert.doesNotMatch(hits.text, /sk-/);

  const capped = await tools.run('grep', { pattern: '.', path: 'src', maxMatches: 1 });
  assert.match(capped.text, /仅显示前 1 条/);

  const invalid = await tools.run('grep', { pattern: '([' });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /正则编译失败/);
});

test('grep 模式编译检查在工作者内执行：非法正则按稳定码回喂，零候选同样不冒充无匹配', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  await mkdir(join(root, 'empty'));
  const invalid = await tools.run('grep', { pattern: '(', path: 'empty' });
  assert.equal(invalid.isError, true, '非法模式是模型参数错误，不静默按无匹配处理');
  assert.match(invalid.text, /正则编译失败/u);
  assert.match(invalid.text, /E_GREP_PATTERN_COMPILE/u, '工作者侧编译失败以稳定码呈现（主线程不 new RegExp）');
});

test('工具结果统一脱敏后才回喂', async () => {
  const root = await fixture();
  // 脱敏注入缝已退役（§3.5 统一隔离）：配置清单在隔离工作者内执行，回喂文本即真脱敏结果。
  const tools = createReadonlyTools({
    rootDir: root,
    redactPatterns: ['sk-[A-Za-z0-9]+'],
  });
  const result = await tools.run('read_file', { path: 'src/a.txt' });
  assert.doesNotMatch(result.text, /sk-abcdefgh12345678/);
  assert.match(result.text, /\[redacted]/);
});

test('每次调用写 phase=tool 审计，且不写文件内容', async () => {
  const root = await fixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  await tools.run('read_file', { path: 'src/a.txt' });
  await tools.run('read_file', { path: '.credentials.yaml' });
  assert.equal(audits.length, 2);
  assert.equal(audits[0].phase, 'tool');
  assert.equal(audits[0].tool, 'read_file');
  assert.equal(audits[0].path, 'src/a.txt');
  assert.equal(audits[0].degraded, 'none');
  assert.equal(audits[1].degraded, 'denied');
  assert.match(audits[0].reason, /bytes=\d+ denied=no/);
  assert.match(audits[1].reason, /denied=yes/);
  assert.doesNotMatch(audits[0].reason, /hello world|sk-/);
});

test('未知工具、取消信号与超时都转成错误结果，不外抛', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root, timeoutMs: 5000 });
  const unknown = await tools.run('write_file', { path: 'x' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /未知工具/);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await tools.run('read_file', { path: 'src/a.txt' }, aborted.signal);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.text, /取消/);
});

test('只读工具不修改目标文件', async () => {
  const root = await fixture();
  const target = join(root, 'src', 'a.txt');
  const before = await readFile(target, 'utf8');
  const tools = createReadonlyTools({ rootDir: root });
  await tools.run('read_file', { path: 'src/a.txt' });
  await tools.run('grep', { pattern: 'hello', path: 'src' });
  assert.equal(await readFile(target, 'utf8'), before);
});

test('grep 的拒止判定经过 realpath 归一化：大小写变体不可绕过', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  // 大小写变体在 Windows 上指向同一文件；两个形态都必须拒止且不泄漏正文 marker。
  for (const target of [join(root, 'SETTINGS.YAML'), join(root, 'settings.yaml')]) {
    const hit = await tools.run('grep', { pattern: DENIED_MARKER, path: target });
    assert.equal(hit.denied, true, `应拒止：${target}`);
    assert.ok(!String(hit.text).includes(DENIED_MARKER), `拒止消息不得泄漏正文 marker：${hit.text}`);
  }
  // 正常对照：同一 grep 方法在非拒止文件上确实返回正文——「不泄 marker」由此才是有效判据。
  const control = await tools.run('grep', { pattern: 'hello', path: join(root, 'src') });
  assert.ok(String(control.text).includes('hello world'), '对照组应返回正文命中');
});

test('grep 与 glob 不因 NTFS 备用数据流后缀而绕过拒止', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  const stream = await tools.run('grep', { pattern: DENIED_MARKER, path: join(root, 'settings.yaml::$DATA') });
  assert.equal(stream.denied, true, 'ADS 后缀形态应拒止');
  assert.ok(!String(stream.text).includes(DENIED_MARKER), `拒止消息不得泄漏正文 marker：${stream.text}`);
  const listed = await tools.run('glob', { pattern: 'settings.yaml*', cwd: root });
  assert.ok(!String(listed.text).includes(DENIED_MARKER), 'glob 不得泄正文 marker');
  // 正常对照：同一 grep 方法在非拒止文件上确实返回正文——「不泄 marker」由此才是有效判据。
  const control = await tools.run('grep', { pattern: 'hello', path: join(root, 'src', 'a.txt') });
  assert.ok(String(control.text).includes('hello world'), '对照组应返回正文命中');
});

test('glob 过滤拒止清单且拒止目录不可作为枚举起点', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  const all = await tools.run('glob', { pattern: '**/*' });
  assert.doesNotMatch(all.text, /settings\.yaml/);
  assert.doesNotMatch(all.text, /id_rsa/);
  assert.doesNotMatch(all.text, /\.credentials\.yaml/);
  assert.match(all.text, /a\.txt/);

  const deniedBase = await tools.run('glob', { pattern: '*', cwd: join(root, '.ssh') });
  assert.equal(deniedBase.denied, true);
});

test('UNC 与设备命名空间一律拒止', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  for (const path of ['\\\\server\\share\\x.txt', '//?/C:/Windows/win.ini']) {
    const read = await tools.run('read_file', { path });
    assert.equal(read.denied, true, `应拒止：${path}`);
  }
});

test('磁盘上大写形式的凭据文件名同样拒止', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  for (const name of ['SETTINGS.YAML', 'ID_RSA', '.ENV']) {
    const read = await tools.run('read_file', { path: join(root, 'UPPER', name) });
    assert.equal(read.denied, true, `read_file 应拒止 ${name}`);
  }
  const grepped = await tools.run('grep', { pattern: 'upper', path: join(root, 'UPPER') });
  assert.doesNotMatch(grepped.text, /upper-case-name|UPPER-PRIVATE|UPPER_ENV/);
  const listed = await tools.run('glob', { pattern: '**/*' });
  assert.doesNotMatch(listed.text, /SETTINGS\.YAML|ID_RSA|\.ENV/);
});

test('自定义 NTFS 流名不能绕过拒止', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  const read = await tools.run('read_file', { path: join(root, 'settings.yaml:secret') });
  assert.equal(read.denied, true);
  const grepped = await tools.run('grep', { pattern: 'approve', path: join(root, 'settings.yaml:secret') });
  assert.equal(grepped.denied, true);
});

test('setLang 两档驱动结果模板语言（requirements §5.4：工具失败回喂整句随语言切换）', async () => {
  const root = await fixture();
  const tools = createReadonlyTools({ rootDir: root });
  // 用文件路径列目录 → readdir 抛 ENOTDIR → run 的 catch 回喂 tool.failed（唯一产生该模板的路径）。
  tools.setLang('en');
  const en = await tools.run('list_dir', { path: 'src/a.txt' });
  tools.setLang('zh');
  const zh = await tools.run('list_dir', { path: 'src/a.txt' });
  assert.equal(en.isError, true);
  assert.equal(zh.isError, true);
  for (const lang of ['zh', 'en']) assert.deepEqual(errorCopyFailures('tool', lang, agentT(lang, 'tool.failed')), []);
  const enHead = agentT('en', 'tool.failed').replace('{name}', 'list_dir').split('{error}')[0];
  const zhHead = agentT('zh', 'tool.failed').replace('{name}', 'list_dir').split('{error}')[0];
  assert.ok(en.text.startsWith(enHead), `en 档回喂须以英文模板开头：${en.text}`);
  assert.ok(zh.text.startsWith(zhHead), `zh 档回喂须以中文模板开头：${zh.text}`);
  // 同一错误的主体两档逐字节一致：语言只切换模板句身，错误文本与语言无关。
  assert.equal(en.text.slice(enHead.length), zh.text.slice(zhHead.length));
  assert.ok(!en.text.includes('工具'), 'en 档不得残留 zh 模板');
  assert.ok(!zh.text.includes('Tool list_dir failed'), 'zh 档不得残留 en 模板');
  // 变红判据：结果模板退回硬编码 zh → enHead 断言红；硬编码 en → zhHead 红；
  // setLang 失效（两档同文）→ 两条首部断言之一必红（同一文本不可能同时以两种模板开头）。
});

// ── grep 模式静态预检与资源上界（design §3.4） ──────────────────────────────

test('assertSafePattern：普通形态放行、病态形态给出拒止理由', () => {
  // 放行：无「量词作用于复杂组」、无反向引用、不超长。
  for (const source of ['[a-z]+\\d+', '(foo)+', 'foo|bar', 'a+?', '(?:ab)+', 'a{2,4}', '^\\d+$', String.raw`\bmkfs\b`]) {
    assert.equal(assertSafePattern(source), undefined, `应放行：${source}`);
  }
  // 拒止：反向引用、组上再量词（组体含量词或选择，含嵌套与前后视形态）、超长。
  for (const source of ['(a)\\1', '(a+)+', '(a|a)*', '(foo|bar)+', '([a-z]*)*', '(a(b|c))+', '(?:a+)+', 'x'.repeat(257)]) {
    assert.notEqual(assertSafePattern(source), undefined, `应拒止：${source}`);
  }
});

test('病态 pattern 在编译前被静态拒止：同步返回、不触超时、审计照写', async () => {
  const root = await fixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, timeoutMs: 5000, audit });
  const result = await tools.run('grep', { pattern: '(a+)+$', path: join(root, 'src') });
  assert.equal(result.isError, true);
  assert.match(result.text, /安全预检/);
  assert.doesNotMatch(result.text, /超时/, '静态拒止不是超时，两者的模板必须可区分');
  // 中文模型路径不再内嵌自产英文原因——拒止码查两语字典（工具名/协议码保真）。
  assert.match(result.text, /量词作用于复合组/);
  assert.doesNotMatch(result.text, /quantified complex group/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].phase, 'tool');
});

test('超过 1 MiB 的文件跳过并说明；同目录小文件仍命中', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-big-'));
  // ≈1.15 MiB 且末尾带 needle：若不做大小跳过，big.log 会是命中项。
  await writeFile(join(root, 'big.log'), `${'x'.repeat(96)}\n`.repeat(12000) + 'needle\n');
  await writeFile(join(root, 'small.txt'), 'needle here\n');
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  const result = await tools.run('grep', { pattern: 'needle', path: root });
  assert.match(result.text, /small\.txt/);
  assert.doesNotMatch(result.text, /big\.log/, '超限文件不得成为命中项');
  assert.match(result.text, /跳过 1 个超过 1 MiB 的文件/);
  // 非脱敏跳过分族的结构化计数与审计行（docs/issues.md 部分查询记录项）：large 族随结果
  // 透传（无 redactionSkipped 总数——脱敏零跳过）、审计行记 skips=large:1。
  assert.deepEqual(result.skips, { large: 1 }, 'large 分族计数随结果透传');
  assert.equal(result.redactionSkipped, undefined, '脱敏零跳过不带总数字段');
  assert.ok(
    audits.some((row) => row.reason?.includes('skips=large:1')),
    '审计行记 skips=large:1（非脱敏分族也进审计计数）',
  );
});

test('候选文件数截断：超过 200 个候选时说明截断为前 200', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-many-'));
  for (let index = 0; index < 250; index += 1) {
    await writeFile(join(root, `f${String(index).padStart(3, '0')}.txt`), 'needle\n');
  }
  const tools = createReadonlyTools({ rootDir: root });
  const result = await tools.run('grep', { pattern: 'needle', path: root });
  assert.match(result.text, /候选文件截断为前 200 个/);
  assert.match(result.text, /f001\.txt/);
  // NTFS 的 readdir 按名序：前 200 个候选是 f000–f199，f2xx 不在扫描范围内。
  assert.doesNotMatch(result.text, /f2\d\d\.txt/);
});

// ── DSH 敏感范围（design §3.4／§8.3） ────────────────────────────────────

test('sessions/reviews/current-url.txt 全部拒止，拒止类别随行写出', async () => {
  const root = await fixture();
  const home = await mkdtemp(join(tmpdir(), 'dsafm-home-'));
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(join(home, 'sessions', 'session-1.jsonl'), 'transcript\n');
  await mkdir(join(home, 'approve-for-me', 'reviews'), { recursive: true });
  await writeFile(join(home, 'approve-for-me', 'reviews', 's1.jsonl'), 'review\n');
  await mkdir(join(home, 'approve-for-me', 'session-models-backups'), { recursive: true });
  await writeFile(join(home, 'approve-for-me', 'session-models-backups', 'session-models.corrupt-20250101T000000000-00.json'), '{"old":"choices"}\n');
  await writeFile(join(home, 'current-url.txt'), 'http://127.0.0.1:3000\n');
  const tools = createReadonlyTools({ rootDir: root, dshHomeOf: () => home });
  for (const rel of [
    'sessions/session-1.jsonl',
    'approve-for-me/reviews/s1.jsonl',
    // 损坏备份目录与载体同源（design §6.3）：整根拒止，恢复过程不把备份交给模型。
    'approve-for-me/session-models-backups/session-models.corrupt-20250101T000000000-00.json',
    'current-url.txt',
  ]) {
    const read = await tools.run('read_file', { path: join(home, rel) });
    assert.equal(read.denied, true, `read_file 应拒止：${rel}`);
    assert.equal(read.isError, true);
    assert.match(read.text, /DSH 数据目录/);
  }
  const grepped = await tools.run('grep', { pattern: 'transcript', path: join(home, 'sessions') });
  assert.equal(grepped.denied, true, 'grep 基点在敏感范围内应拒止');
  const globbed = await tools.run('glob', { pattern: '**/*', cwd: home });
  assert.equal(globbed.denied, true, 'glob 基点在敏感范围内应拒止');
});

test('对照：注入根独立生效、工作区同名目录不误伤', async () => {
  const root = await fixture();
  await mkdir(join(root, 'sessions'), { recursive: true });
  await writeFile(join(root, 'sessions', 'note.txt'), 'workspace-session\n');
  const home = await mkdtemp(join(tmpdir(), 'dsafm-home2-'));
  const tools = createReadonlyTools({ rootDir: root, dshHomeOf: () => home });
  // 工作区里叫 sessions 的目录是普通目录。
  const read = await tools.run('read_file', { path: 'sessions/note.txt' });
  assert.equal(read.denied, false);
  assert.match(read.text, /workspace-session/);
  // 注入根里的路径即使文件不存在也拒止（敏感范围按路径判定，不要求文件在场）。
  const inEnv = await tools.run('read_file', { path: join(home, 'current-url.txt') });
  assert.equal(inEnv.denied, true);
});

test('home 根为别名拼写时围栏仍拒止（8.3 短名；不自证别名则明示跳过）', async (t) => {
  // 全新父目录＋长名子目录：父目录里没有同干兄弟名，NTFS 对首个目录按顺序后缀（~1 起）
  // 生成短名，可确定性取得。会话临时目录里既有 dsafm-* 夹具会占尽 ~1..~4，迫使 NTFS 改用
  // 哈希形态短名（非「前缀＋~n」），按规则构造不出——不在拥挤目录里做该构造。
  const parent = await mkdtemp(join(tmpdir(), 'dsafm-sn-'));
  const home = join(parent, 'dsafm-sn-tail');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(join(home, 'sessions', 'session-1.jsonl'), 'transcript\n');
  const canonical = await realpath(home);
  let alias = null;
  if (home.toLowerCase() !== canonical.toLowerCase()) {
    // home 拼写本身就是别名（TEMP 含 8.3 短名前缀；macOS 的 /var→/private/var 等
    // realpath 会归一的平台侧别名），同样接受。
    alias = home;
  } else if (process.platform === 'win32') {
    // 8.3 短名自证用 stat().ino 跨拼写等值：同一目录长短拼写的卷内文件号相同、不同目录
    // 不同。不依赖 realpath 的归一行为——个别目录经 realpath 可能仍返回短名拼写，
    // realpath 字符串等值判据在那种目录上会漏（ino 判据不受影响）。候选按 NTFS 规则
    // 构造：大写、滤非法字符、取前 6 字符＋~n，n 回退扫描 ~1..~4。
    const stem = basename(canonical).toUpperCase().replace(/[^A-Z0-9_-]/gu, '').slice(0, 6);
    const homeIno = (await stat(canonical)).ino;
    for (let n = 1; n <= 4; n += 1) {
      const candidate = join(parent, `${stem}~${n}`);
      try {
        if ((await stat(candidate)).ino === homeIno) {
          alias = candidate;
          break;
        }
      } catch {}
    }
  }
  if (alias === null) {
    // 跳过原因写实：卷禁用 8.3（候选全部 stat 失败）或平台无该别名形态；本环境下别名分支
    // 未被本用例执行，不计为通过。
    t.skip('未取得可自证的 8.3 别名：卷未启用 8.3 短名、顺序后缀不可构造或平台无该别名形态');
    return;
  }
  assert.notEqual(alias.toLowerCase(), canonical.toLowerCase(), '别名拼写须与真实路径不同（防恒真）');
  const tools = createReadonlyTools({ rootDir: tmpdir(), dshHomeOf: () => alias });
  // 不变式：只归一目标、不归一根的实现对别名根拼写失配——根与目标两侧都按字面与真实形态
  // 并集判定，两种别名拼写的目标都必须拒止。
  const p1 = await tools.run('read_file', { path: join(canonical, 'sessions', 'session-1.jsonl') });
  assert.equal(p1.denied, true, '长名拼写的目标应拒止');
  assert.equal(p1.isError, true);
  assert.match(p1.text, /DSH 数据目录/);
  const p2 = await tools.run('read_file', { path: join(alias, 'sessions', 'session-1.jsonl') });
  assert.equal(p2.denied, true, '别名拼写的目标应拒止');
  // 并集哨兵：别名根下不存在的路径按字面命中——「两侧只比较 realpath」的朴素实现在此失效打开。
  const p3 = await tools.run('read_file', { path: join(alias, 'current-url.txt') });
  assert.equal(p3.denied, true, '别名根下不存在的路径同样拒止（并集哨兵）');
});

test('home 根为联结点拼写时围栏仍拒止，别名根下不存在路径同样拒止', async () => {
  const homeReal = await mkdtemp(join(tmpdir(), 'dsafm-jh-'));
  await mkdir(join(homeReal, 'sessions'), { recursive: true });
  await writeFile(join(homeReal, 'sessions', 'session-1.jsonl'), 'transcript\n');
  const canonical = await realpath(homeReal);
  // Windows 联结点无需特权；POSIX 忽略 type 实参建为普通符号链接，用例同样有效。建链失败即抛错变红。
  const junctionPath = join(tmpdir(), `dsafm-jl-${process.pid}-${Date.now()}`);
  await symlink(canonical, junctionPath, 'junction');
  const tools = createReadonlyTools({ rootDir: tmpdir(), dshHomeOf: () => junctionPath });
  // 不变式同上：根按字面与真实形态并集判定，联结点拼写的根同样拒止两种目标拼写。
  const p1 = await tools.run('read_file', { path: join(canonical, 'sessions', 'session-1.jsonl') });
  assert.equal(p1.denied, true, '真实路径目标应拒止');
  const p2 = await tools.run('read_file', { path: join(junctionPath, 'sessions', 'session-1.jsonl') });
  assert.equal(p2.denied, true, '联结点拼写目标应拒止');
  // 并集哨兵：别名根下不存在的路径按字面命中——「两侧只比较 realpath」的朴素实现在此失效打开。
  const p3 = await tools.run('read_file', { path: join(junctionPath, 'current-url.txt') });
  assert.equal(p3.denied, true, '联结点根下不存在的路径同样拒止（并集哨兵）');
  // 对照组方向相反：home 为真实根、目标经联结点拼写——检验目标侧归一化（缺失路径须先归一
  // 再判围栏），该组目标必须拒止，与根侧拼写组互补。
  const control = createReadonlyTools({ rootDir: tmpdir(), dshHomeOf: () => canonical });
  const p4 = await control.run('read_file', { path: join(junctionPath, 'sessions', 'session-1.jsonl') });
  assert.equal(p4.denied, true, '对照：真实根下经联结点拼写的目标仍拒止');
});

// ── 热改接线与真实超时（requirements §5.3／design §3.4） ────────────────────

test('setter 现读生效、非法值不改变现值', async () => {
  let delayMs = 0;
  const tools = createReadonlyTools({
    rootDir: '.',
    timeoutMs: 5000,
    invoke: () => new Promise((resolvePromise) => {
      setTimeout(() => resolvePromise({ text: 'token=aa-secret', isError: false, denied: false }), delayMs);
    }),
  });
  // 脱敏注入缝已退役（§3.5 统一隔离）：清单在隔离工作者内执行，用回喂文本的真脱敏断言现读语义。
  tools.setRedactPatterns(['aa-.+']);
  const first = await tools.run('read_file', { path: 'x' });
  assert.equal(first.text, 'token=[redacted]', '清单现读并真脱敏');
  tools.setRedactPatterns(['secret']);
  const second = await tools.run('read_file', { path: 'x' });
  assert.equal(second.text, 'token=aa-[redacted]', '热改的脱敏清单必须现读');
  tools.setRedactPatterns('not-an-array');
  tools.setRedactPatterns(42);
  const third = await tools.run('read_file', { path: 'x' });
  assert.equal(third.text, 'token=aa-[redacted]', '非法清单不得改写现值');

  delayMs = 150;
  tools.setToolTimeoutMs(15);
  const timed = await tools.run('read_file', { path: 'x' });
  assert.equal(timed.isError, true);
  assert.match(timed.text, /超时/);
  tools.setToolTimeoutMs(-1);
  tools.setToolTimeoutMs(Number.NaN);
  const still = await tools.run('read_file', { path: 'x' });
  assert.equal(still.isError, true, '非法超时不得改写现值：仍按 15ms 生效');

  // 单工具超时零值＝立即超时（不是不限时）——挂起任务与同步快任务
  // 都不得赢得竞速：不发起调用、直接按超时返回失败说明。
  delayMs = 0;
  tools.setToolTimeoutMs(0);
  const immediate = await tools.run('read_file', { path: 'x' });
  assert.equal(immediate.isError, true, '0 立即超时');
  assert.match(immediate.text, /超时/u, '超时失败说明在场');
  assert.ok(!immediate.text.includes('done'), '同步快返回的任务结果不得胜出（requirements §4.2 字面立即）');
});

test('超时真实触发：慢任务＋小超时 → 超时形态且结算落在超时值邻域', async () => {
  const tools = createReadonlyTools({
    rootDir: '.',
    timeoutMs: 15,
    invoke: () => new Promise((resolvePromise) => {
      setTimeout(() => resolvePromise({ text: 'done', isError: false, denied: false }), 150);
    }),
  });
  const startedAt = Date.now();
  const result = await tools.run('read_file', { path: 'x' });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.isError, true);
  assert.match(result.text, /超时/);
  assert.ok(elapsed >= 14, `计时器必须真实触发：${elapsed}ms`);
  assert.ok(elapsed < 140, `必须在超时值附近结算而不是等满任务：${elapsed}ms`);
});

test('junction 真建：遍历不进入符号链接目录（建链失败显式红）', async () => {
  const root = await fixture();
  await mkdir(join(root, 'real'), { recursive: true });
  await writeFile(join(root, 'real', 'inside.txt'), 'junction-target\n');
  const link = join(root, 'linkdir');
  await symlink(join(root, 'real'), link, 'junction');
  // 语义钉子：Windows junction 在 readdir({withFileTypes}) 的 Dirent 里报 symlink=true
  // ——walk 防护依赖的正是这一点，这里显式钉住。
  const dirents = await readdir(join(root), { withFileTypes: true });
  const linkEntry = dirents.find((entry) => entry.name === 'linkdir');
  assert.ok(linkEntry, 'junction 建链失败即显式失败，不静默跳过');
  assert.equal(linkEntry.isSymbolicLink(), true, 'Dirent 必须把 junction 报成符号链接（walk 防护的前提）');
  const tools = createReadonlyTools({ rootDir: root });
  const listed = await tools.run('glob', { pattern: '**/*' });
  // 遍历不进入链接目录：链接名本身可作为目录条目出现（与普通子目录同名同权），但目标内容不可达。
  assert.doesNotMatch(listed.text, /linkdir.*inside\.txt/, 'glob 不得进入链接目录');
  assert.match(listed.text, /real.*inside\.txt/, '对照：真实目录内容在列');
  const grepped = await tools.run('grep', { pattern: 'junction-target', path: root });
  // 内容经真实路径本来就可搜到；判据是「命中路径不得经链接」。
  assert.match(grepped.text, /real.*inside\.txt/u, '对照：真实路径可搜到内容');
  assert.doesNotMatch(grepped.text, /linkdir/u, 'grep 命中不得以链接目录为路径');
  // 对照：真实目录内的文件照常可查。
  assert.match((await tools.run('grep', { pattern: 'junction-target', path: join(root, 'real') })).text, /junction-target/);
});

// ── 正则安全判据与工作者线程执行（design §3.4） ──────────────────────────────

test('assertSafePattern 判据④：相邻量词原子连跑 4 拦 3 过，组边界与选择透明、字面量中断', () => {
  // 拦：可变跨度紧邻堆叠（`a*a*a*a*b` 一类病态回溯形态）。
  assert.equal(assertSafePattern('a*a*a*a*b'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a*b*c*d*e'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('.*.*.*.*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('[abc]*[def]*[ghi]*[jkl]*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a{2,3}b{2,3}c{2,3}d{2,3}'), 'adjacent-quantified-atoms');
  // 组边界透明：`a*(?:b*c*d*)e*` 与 `a*b*c*d*e` 同形归一。
  assert.equal(assertSafePattern('a*(?:b*c*d*)e*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('(?:a*b*c*)d*'), 'adjacent-quantified-atoms');
  // 量化组的量化性＝组内末原子带量词：`(a)*(b)*(c)*(d)*` 与裸写 `a*a*a*a*` 同级回溯，同拦。
  assert.equal(assertSafePattern('(a)*(b)*(c)*(d)*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('(?:ab)+(?:cd)+(?:ef)+(?:gh)+'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a*(?:b)*(?:c)*d*'), 'adjacent-quantified-atoms', '组量化跨组传导恢复连跑');
  assert.equal(assertSafePattern('(a)*(?:x*)(?:y*)(?:z*)'), 'adjacent-quantified-atoms', '混合形态与全组形态机械一致');
  assert.equal(assertSafePattern('x*((a))*(b)*(c)*'), 'adjacent-quantified-atoms', '嵌套量化组的恢复由外层组闭承接');
  // 嵌套组续算按深度入栈：内组首原子不得覆写外层已捕获的组前连跑——同语言异判定消除。
  assert.equal(assertSafePattern('a*b*c*(?:(?:d)e)*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a*b*c*(?:d(?:e))*'), 'adjacent-quantified-atoms', '内组在后的同语言形态同拦');
  assert.equal(assertSafePattern('a*b*c*((d)y(e))*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a*a*a*((a)(a))*'), 'adjacent-quantified-atoms', '可利用形：与 a*a*a*(?:aa)* 同级回溯');
  // 多字符转义按整原子消费：`\x41*`×4 与 `A*`×4 同级，不得拆成幻影原子逐次清零连跑。
  assert.equal(assertSafePattern('\\x41*\\x42*\\x43*\\x44*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('\\u0041*\\u0042*\\u0043*\\u0044*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('\\p{L}*\\p{L}*\\p{L}*\\p{L}*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('\\d*\\x41*\\s*\\x42*'), 'adjacent-quantified-atoms', '转义混排同拦');
  assert.equal(assertSafePattern('[\\x41]*[\\x42]*[\\x43]*[\\x44]*'), 'adjacent-quantified-atoms', '类内转义对照');
  assert.equal(assertSafePattern('\\x41*\\x42*'), undefined, '两连不过限');
  // `\B` 是宽容零宽（全部内部位置成立、歧义保留），不中断连跑；`\b` 约束切分点仍中断。
  assert.equal(assertSafePattern('a*a*a*\\Ba*'), 'adjacent-quantified-atoms');
  assert.equal(assertSafePattern('a*a*a*\\ba*'), undefined);
  // 过：三连跑以内，或字面量中断。
  assert.equal(assertSafePattern('a*a*a*b'), undefined);
  assert.equal(assertSafePattern('a*b*c*d'), undefined);
  assert.equal(assertSafePattern('a*(?:b*c*)'), undefined);
  assert.equal(assertSafePattern('(ab)*c*'), undefined);
  assert.equal(assertSafePattern('(a)*(b)*'), undefined, '两个单原子量化组＝两连跑，不过限');
  assert.equal(assertSafePattern('(a)*(b)*(c)*'), undefined, '三个单原子量化组＝三连跑，不过限哨兵');
  assert.equal(assertSafePattern('(?:ab)c*'), undefined, '无量化组＝透明，末原子中断维持');
  assert.equal(assertSafePattern('a*b*c(x)*(y)*'), undefined, '组外无量化原子是真隔断：左右两段各自计数');
  assert.equal(assertSafePattern('a|b|c'), undefined);
  // 既有判据保持：嵌套量词、量词复杂组、反向引用（数字与命名形式整类拒止）。
  assert.equal(assertSafePattern('(a+)+b'), 'quantified-complex-group');
  assert.equal(assertSafePattern('(?:x|y)*z'), 'quantified-complex-group');
  assert.equal(assertSafePattern('(a)\\1'), 'backreference');
  assert.equal(assertSafePattern('(?<n>a)\\k<n>'), 'backreference', '命名反向引用同属判据③');
});

test('病态 glob 匹配式在工作者线程回溯，时限到点强制终止且主事件循环保持响应', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-patho-'));
  // 文件名里 `a` 饱和：glob 匹配式 `^a[^/]*a…b$` 的相邻可变跨度产生组合数级回溯。
  await writeFile(join(root, `${'a'.repeat(80)}b.txt`), 'x');
  const tools = createReadonlyTools({ rootDir: root });
  let loopFiredAt = 0;
  const loopScheduledAt = Date.now();
  const loopTimer = setTimeout(() => { loopFiredAt = Date.now(); }, 80);
  const startedAt = Date.now();
  const result = await tools.run(
    'glob',
    { pattern: 'a*a*a*a*a*a*a*a*a*a*a*b' },
    undefined,
    { toolTimeoutMs: 300 },
  );
  const elapsed = Date.now() - startedAt;
  clearTimeout(loopTimer);
  assert.equal(result.isError, true, '病态匹配式必须按失败返回，不得假绿');
  assert.match(result.text, /超时/u, '失败说明按超时口径');
  assert.ok(elapsed < 2500, `时限到点即终止，不等回溯自然结束（实得 ${elapsed}ms）`);
  // 工作者烧 CPU 期间主线程定时器照常按点触发——事件循环未被阻塞。
  assert.ok(loopFiredAt > 0, '响应性探针定时器已触发');
  assert.ok(loopFiredAt - (loopScheduledAt + 80) < 200, `主事件循环保持响应（定时器时延 ${loopFiredAt - loopScheduledAt - 80}ms）`);
});

test('工作者在飞时请求取消 → 按取消口径返回，不等回溯自然结束', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-cancel-'));
  await writeFile(join(root, `${'a'.repeat(80)}b.txt`), 'x');
  const tools = createReadonlyTools({ rootDir: root });
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = tools.run(
    'glob',
    { pattern: 'a*a*a*a*a*a*a*a*a*a*a*b' },
    controller.signal,
    { toolTimeoutMs: 5000 },
  );
  setTimeout(() => controller.abort('user cancelled'), 120);
  const result = await pending;
  const elapsed = Date.now() - startedAt;
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/u, '取消口径的失败说明');
  assert.ok(elapsed < 2000, `取消即终止工作者（实得 ${elapsed}ms）`);
});

test('grep 的 glob 过滤式在工作者内执行——过滤后命中集与上限说明保持', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-filter-'));
  await writeFile(join(root, 'a.ts'), 'hello alpha\n');
  await writeFile(join(root, 'b.md'), 'hello beta\n');
  const tools = createReadonlyTools({ rootDir: root });
  const filtered = await tools.run('grep', { pattern: 'hello', path: root, glob: '*.ts' });
  assert.equal(filtered.isError, false);
  assert.match(filtered.text, /a\.ts:1: hello alpha/u);
  assert.doesNotMatch(filtered.text, /b\.md/u, '过滤式只保留匹配 glob 的候选');
  const all = await tools.run('grep', { pattern: 'hello', path: root });
  assert.match(all.text, /b\.md:1: hello beta/u, '不带过滤式时全部候选参与');});

test('grep 超长行整行跳过并计数说明（不截断）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-longline-'));
  await writeFile(join(root, 'x.txt'), `${'x'.repeat(600)}needle\nneedle\n`);
  const tools = createReadonlyTools({ rootDir: root });
  const result = await tools.run('grep', { pattern: 'needle', path: join(root, 'x.txt') });
  assert.equal(result.isError, false);
  assert.match(result.text, /x\.txt:2: needle/u, '短行照常命中');
  assert.match(result.text, /跳过 1 个超过 500 字符的超长行，整行跳过、不截断/u, '超长行跳过计数说明在场');
});

// ── 先脱敏后分页／执行目录缺失（design §3.4「read_file 的先脱敏后分页」与「路径」段，fs 执行面）──

/** 合成 PEM 分页样本（与 native-redaction-result.json 同构：普通文本文件内整块 PEM，
 *  整读可被清单遮蔽，旧次序两页截取可拼回完整秘密）。 */
const PEM_TEXT = 'header line\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC-ACCEPTANCE-NOT-A-REAL-KEY\n-----END PRIVATE KEY-----\nfooter line\n';
const PEM_PATTERN = '-----BEGIN PRIVATE KEY-----[\\s\\S]*?-----END PRIVATE KEY-----';

test('先脱敏后分页（fs 面）：两页从整文件脱敏结果切出，拼不回 PEM 秘密', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-pem-'));
  await writeFile(join(root, 'pem.txt'), PEM_TEXT);
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [PEM_PATTERN] });

  const page1 = await tools.run('read_file', { path: 'pem.txt', offset: 0, limit: 12 });
  assert.equal(page1.isError, false);
  assert.equal(stripLocalRef(page1.text), 'header line\n', '第一页切自整文件脱敏结果');
  const page2 = await tools.run('read_file', { path: 'pem.txt', offset: 12, limit: 1000 });
  assert.equal(page2.isError, false);
  assert.equal(stripLocalRef(page2.text), '[redacted]\nfooter line\n', '第二页越过被遮蔽区（旧次序页内会露出 PEM 头部碎片）');
  const whole = await tools.run('read_file', { path: 'pem.txt' });
  assert.equal(stripLocalRef(whole.text), 'header line\n[redacted]\nfooter line\n');
  assert.equal(
    stripLocalRef(whole.text),
    stripLocalRef(page1.text) + stripLocalRef(page2.text),
    '两页拼回的是整文件脱敏结果，无缺口',
  );
  for (const page of [page1, page2, whole]) {
    assert.ok(!/PRIVATE KEY|SYNTHETIC-ACCEPTANCE/u.test(page.text), '任何一页不携带 PEM 秘密碎片');
  }
  // 同请求同文件同代次的三次成功读取签发同一 localRef（记录表按对象身份＋代次复用）。
  assert.equal(localRefOfText(page1.text), localRefOfText(whole.text), '多页与整读共享同一 localRef');
  assert.equal(localRefOfText(page2.text), localRefOfText(whole.text), '分页续读不换 localRef');
});

test('整文件超过单文件扫描界（fs 面）：稳定失败码与实际覆盖说明，任何分段不返回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-huge-'));
  await writeFile(join(root, 'huge.bin'), Buffer.alloc(1024 * 1024 + 100, 0x58));
  const tools = createReadonlyTools({ rootDir: root });

  const whole = await tools.run('read_file', { path: 'huge.bin' });
  assert.equal(whole.isError, true);
  assert.match(whole.text, /whole-file-scan-limit/u, '稳定码随行');
  assert.equal(whole.bindingCode, 'whole-file-scan-limit', '稳定码随结果透传（evidenceQueries 条目按码单列）');
  assert.match(whole.text, /1048676/u, '实际覆盖说明（整文件字节数）');
  // 超限指引（缺省 zh 档）：错误指引只建议更小文件／更窄目标／其他佐证；提及
  // grep 时必须说明 grep 同样跳过超限文件（不能读出本文件）；不得建议拆分文件。
  // 指引句按事实要素断言（不冻结解释整句）：grep＋同样跳过的关系、替代佐证在场；
  // 稳定码与实际上限字节数已由上文 bindingCode／1048676 断言承担。
  assert.match(whole.text, /grep[^\n]{0,60}同样跳过/u, 'zh 档提及 grep 须说明其同样跳过超限文件');
  assert.match(whole.text, /佐证/u, 'zh 档指引落在替代取证');
  assert.ok(!whole.text.includes('拆'), 'zh 档不指引拆分文件');
  assert.ok(!whole.text.includes('X'), '不外送原文');

  // en 档同口径（requirements 5.4：两语键成对，指引同义）。
  const enWhole = await tools.run('read_file', { path: 'huge.bin' }, undefined, { lang: 'en' });
  assert.equal(enWhole.isError, true);
  assert.match(enWhole.text, /grep[^\n]{0,80}skip/u, 'en 档提及 grep 须说明同样跳过');
  assert.match(enWhole.text, /evidence/u, 'en 档指引落在替代取证');
  assert.ok(!enWhole.text.includes('split'), 'en 档不指引拆分文件');

  // 显式窄分页同样不返回：先整文件后分页的次序下，超界文件的任何页都不可得。
  const paged = await tools.run('read_file', { path: 'huge.bin', offset: 0, limit: 100 });
  assert.equal(paged.isError, true);
  assert.match(paged.text, /whole-file-scan-limit/u, '分页请求同样按扫描界失败，不退回局部读取');
  assert.equal(paged.bindingCode, 'whole-file-scan-limit', '分页形态稳定码同透传');
  assert.ok(!paged.text.includes('X'), '任何分段不外送');
});

test('整读初检后并发增长：读毕越过 1MiB 不按成功页放行（读毕固定上限复检）', async () => {
  // 竞态守卫回归（原 r7 探针坐实的缺陷形态）：文件在初检（fstat ≤1MiB）与读毕之间增长
  // 越过 READ_WHOLE_MAX_BYTES 时，读毕复检必须按 whole-file-scan-limit 稳定失败——
  // 断言「任何成功整读都不含 1MiB 之外的正文」，该断言只可能因缺陷而失败、不会因缺陷而通过；
  // 附健全性检查（本测试确实触到界两侧），避免空转即绿。
  const root = await mkdtemp(join(tmpdir(), 'dsafm-grow-'));
  const file = join(root, 'grow.txt');
  const CHUNK = 8 * 1024;
  const BASE = READ_WHOLE_MAX_BYTES - 64 * 1024;
  const TARGET = READ_WHOLE_MAX_BYTES + 256 * 1024;
  const tools = createReadonlyTools({ rootDir: root, timeoutMs: 60000 });
  let okReads = 0;
  let limitReads = 0;
  let straddled = false;
  for (let round = 0; round < 8 && straddled === false; round += 1) {
    await writeFile(file, Buffer.alloc(BASE, 0x78));
    // 并发增长（8KiB/步、约 1ms 间隔）：跨越 1MiB 的窗口覆盖多轮整读。
    let grown = 0;
    let finished = false;
    const append = (async () => {
      while (BASE + grown < TARGET) {
        await appendFile(file, Buffer.alloc(CHUNK, 0x79));
        grown += CHUNK;
        await new Promise((rest) => setTimeout(rest, 1));
      }
      finished = true;
    })();
    while (finished === false) {
      const result = await tools.run('read_file', { path: file });
      if (result.isError === true) {
        if (result.bindingCode === 'whole-file-scan-limit') limitReads += 1;
      } else {
        okReads += 1;
        // 超限探针：在 1MiB 偏移处再读一页；成功且「剥离 [localRef: …] 标记行后」正文非空
        // ⇒ 整读结果越过 1MiB 仍被当成功页（标记行不是正文，先剥离再量）。
        const beyond = await tools.run('read_file', { path: file, offset: READ_WHOLE_MAX_BYTES });
        const pageBody = String(beyond.text ?? '').replace(/\[localRef:\s*[^\]]*\]/gu, '').replace(/\s+/gu, '');
        assert.ok(
          beyond.isError === true || pageBody.length === 0,
          '整读结果不得越过 1MiB 仍被当成功页切出（读毕固定上限复检失效即红）',
        );
      }
    }
    await append;
    if (okReads > 0 && limitReads > 0) straddled = true;
  }
  assert.ok(okReads > 0, '健全性：本轮确实取得过成功整读（界内侧已触达）');
  assert.ok(limitReads > 0, '健全性：本轮确实遇到整读上限拒绝（界外侧已触达）');
  await rm(root, { recursive: true, force: true });
});

test('整读初检后并发增长（真账本×记录表）：预算按实际字节结清、失败不签发 localRef', async () => {
  // 组合证明（design §3.4/§3.6 固定界）：真实增长竞态配真实共享预算与真实 localRef
  // 记录表——（1）读毕结清按实际字节数落账，越界记 exceeded、不回裁成功；（2）累计
  // 用量到界后新整读被预扣拒绝（到界停止新增工作）；（3）失败回喂稳定码且不签发
  // localRef（正文无标记、记录表无锚定）；（4）成功页的 token 在记录表可查（签发只
  // 发生在界内整读，读毕复检已钉）。注意：预扣拒绝与结清越界共用稳定码
  // budget-scanned-bytes，按「结清越界」说明句区分两种形态。
  const root = await mkdtemp(join(tmpdir(), 'dsafm-growbudget-'));
  const file = join(root, 'grow.txt');
  const CHUNK = 8 * 1024;
  const BASE = READ_WHOLE_MAX_BYTES - 64 * 1024;
  const TARGET = READ_WHOLE_MAX_BYTES + 256 * 1024;
  const tools = createReadonlyTools({ rootDir: root, timeoutMs: 60000 });
  const rounds = [];
  for (let round = 0; round < 6; round += 1) {
    await writeFile(file, Buffer.alloc(BASE, 0x78));
    // 每轮新账本：轮内第一笔整读的结清可与增长竞态（reserve 放行、settle 越界），
    // 不被前轮累计用量先顶掉预扣——这正是「初检后增长」要触发的形态。
    const budget = createBudget({ limits: { directories: 10, fileCandidates: 10, scannedBytes: READ_WHOLE_MAX_BYTES } });
    const context = { rootDir: root, budget };
    const stats = { ok: 0, settleOver: 0, reserveRefused: 0, limit: 0, tokens: new Set() };
    let grown = 0;
    let finished = false;
    const append = (async () => {
      while (BASE + grown < TARGET) {
        await appendFile(file, Buffer.alloc(CHUNK, 0x79));
        grown += CHUNK;
        await new Promise((rest) => setTimeout(rest, 1));
      }
      finished = true;
    })();
    while (finished === false) {
      const result = await tools.run('read_file', { path: file }, undefined, context);
      if (result.isError === true) {
        const text = String(result.text ?? '');
        if (text.includes('结清越界')) stats.settleOver += 1;
        else if (result.bindingCode === 'budget-scanned-bytes') stats.reserveRefused += 1;
        else if (result.bindingCode === 'whole-file-scan-limit') stats.limit += 1;
        assert.ok(!text.includes('[localRef:'), '失败形态不签发 localRef（正文无标记）');
        assert.equal(tools.localRefInfoOf(context, result.localRef), undefined, '失败形态在记录表无锚定');
      } else {
        stats.ok += 1;
        assert.equal(typeof result.localRef, 'string', '成功页签发 localRef（界内整读）');
        const info = tools.localRefInfoOf(context, result.localRef);
        assert.ok(info !== undefined, '签发的 token 在记录表可查');
        assert.equal(info.face, 'fs', '记录条目带执行面');
        stats.tokens.add(result.localRef);
      }
    }
    await append;
    const snap = budget.snapshot();
    stats.used = snap.used.scannedBytes ?? 0;
    stats.exceededScanned = snap.exceeded.includes('scannedBytes');
    stats.ledger = tools.localRefListOf(context).map((row) => row.token).sort();
    stats.tokensSorted = [...stats.tokens].sort();
    rounds.push(stats);
  }
  assert.ok(rounds.some((r) => r.ok > 0), '健全性：取得过成功整读（预算与复检两侧都放行的读存在）');
  assert.ok(rounds.some((r) => r.settleOver > 0 || r.limit > 0 || r.reserveRefused > 0), '健全性：触到固定界（越界／复检／预扣至少一侧）');
  for (const [index, r] of rounds.entries()) {
    // 预算固定界：结清按实际字节数落账——结清越界的轮次，账面用量越过上限（不回裁、
    // 不静默），exceeded 如实记 scannedBytes。
    if (r.settleOver > 0) {
      assert.ok(r.exceededScanned, `round ${index}：结清越界如实记 exceeded`);
      assert.ok(r.used > READ_WHOLE_MAX_BYTES, `round ${index}：账面按实际读入字节落账（used=${r.used}）`);
    }
    // 记录表口径：失败不签发 ⇒ 表内 token 恰为成功页见过的集合（无越界锚定混入）。
    assert.deepEqual(r.tokensSorted, r.ledger, `round ${index}：记录表与成功签发集一致（失败读不落表）`);
  }
  await rm(root, { recursive: true, force: true });
});

test('整文件脱敏失败（fs 面）：任何页不返回，只回占位说明', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-redfail-'));
  await writeFile(join(root, 'grow.txt'), 'a'.repeat(100));
  // 确定性容量失败形态：替换膨胀 30 倍远超预留（isolation.mjs 的容量界）。
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['.', 'e'] });

  const whole = await tools.run('read_file', { path: 'grow.txt' });
  assert.equal(whole.isError, true);
  assert.match(whole.text, /\[redaction-unavailable:E_ISOLATION_CAPACITY\]/u, '占位说明在场（不返回原文）');
  assert.equal(whole.bindingCode, 'redaction-failed', '脱敏失败码随结果透传（投影侧记 partial）');
  assert.ok(!whole.text.includes('aaaa'), '原文不外送');
  const paged = await tools.run('read_file', { path: 'grow.txt', offset: 0, limit: 10 });
  assert.equal(paged.isError, true);
  assert.match(paged.text, /\[redaction-unavailable:E_ISOLATION_CAPACITY\]/u, '任何页不返回（无局部脱敏分页可退）');
});

// ── grep 送匹配前整文件脱敏（design §3.4「脱敏完成后交隔离匹配器」，fs 执行面）──

test('grep 先脱敏后匹配（fs 面·单文件）：多行敏感块整体遮蔽，体内片段不再可命中', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gpepem-'));
  await writeFile(join(root, 'pem.txt'), PEM_TEXT);
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [PEM_PATTERN] });

  // 旧序＝先匹配原文、只对命中行末端重复同一正则：多行 PEM 的体内行脱离块上下文后
  // 遮不住，正文照漏。新序在送匹配器前整体脱敏——体内片段在脱敏正文上无可命中行。
  const body = await tools.run('grep', { pattern: 'SYNTHETIC-ACCEPTANCE', path: join(root, 'pem.txt') });
  assert.equal(body.isError, false);
  assert.equal(body.text, '', '秘密体内片段零命中（空结果不带尾部说明）');
  const blockEnd = await tools.run('grep', { pattern: 'PRIVATE KEY', path: join(root, 'pem.txt') });
  assert.equal(blockEnd.isError, false);
  assert.equal(blockEnd.text, '', '块首尾行同样并入整块遮蔽');
  for (const result of [body, blockEnd]) {
    assert.ok(!/PRIVATE KEY|SYNTHETIC-ACCEPTANCE/u.test(result.text), '不携带 PEM 秘密碎片');
  }

  // 非敏感行照常命中；行号取自整文件脱敏正文（与 read_file 整文件脱敏分页同基准：
  // footer 在脱敏产物中是第 3 行，原文中是第 5 行）。
  const normal = await tools.run('grep', { pattern: 'footer|header', path: join(root, 'pem.txt') });
  assert.equal(normal.isError, false);
  assert.match(normal.text, /pem\.txt:1: header line/u, 'header 命中（第 1 行不变）');
  assert.match(normal.text, /pem\.txt:3: footer line/u, 'footer 命中且行号取自脱敏正文（原第 5 行→脱敏第 3 行）');
});

test('grep 先脱敏后匹配（fs 面·目录）：命中只出自脱敏正文，同目录正常文件不受影响', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gpepdir-'));
  await writeFile(join(root, 'pem.txt'), PEM_TEXT);
  await writeFile(join(root, 'plain.txt'), 'plain needle tag ok\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [PEM_PATTERN] });

  const result = await tools.run('grep', { pattern: 'needle|SYNTHETIC-ACCEPTANCE', path: root });
  assert.equal(result.isError, false);
  assert.match(result.text, /plain\.txt:1: plain needle tag ok/u, '正常文件照常命中');
  assert.doesNotMatch(result.text, /SYNTHETIC-ACCEPTANCE|PRIVATE KEY/u, '敏感文件无可命中行（整块遮蔽后不再暴露）');
  assert.doesNotMatch(result.text, /pem\.txt:/u, 'pem.txt 不产生命中项');
  // 对照：零跳过的完整成功不带结构化计数字段（不把完整成功伪装成部分失败）。
  assert.equal(result.skips, undefined, '无跳过不带 skips 对象');
  assert.equal(result.redactionSkipped, undefined, '无跳过不带 redactionSkipped 计数');
});

test('双目录 grep 并行不互锁：位内子作业立即执行、多候选串行对照与队列归还', async () => {
  // 反例形态：两个并行目录 grep 会话各占一个隔离执行位（上限 2），会话供给回调内逐候选
  // 正文脱敏子作业经同一池派发——旧实现里子作业排队等位、位持有者又在等子作业，双方
  // 互锁直到会话超时（双双回喂超时形态、命中全失）。修复后子作业识别父位在场立即执行。
  const roots = [];
  for (const tag of ['aa', 'bb']) {
    const root = await mkdtemp(join(tmpdir(), `afm-par545${tag}-`));
    for (let index = 0; index < 6; index += 1) {
      await writeFile(join(root, `f${index}.txt`), `par545 tag line ${index}\nsecret sk-par545tok${index}\n`);
    }
    roots.push(root);
  }
  const tools = createReadonlyTools({ rootDir: roots[0], redactPatterns: [...DEFAULT_REDACT_PATTERNS] });
  const opts = { toolTimeoutMs: 8000 };
  const startedAt = Date.now();
  const [a, b] = await Promise.all([
    tools.run('grep', { pattern: 'par545', path: roots[0] }, undefined, opts),
    tools.run('grep', { pattern: 'par545', path: roots[1] }, undefined, opts),
  ]);
  assert.equal(a.isError, false, 'A 路不受同池互锁影响（旧实现此断言红：超时形态）');
  assert.equal(b.isError, false, 'B 路不受同池互锁影响');
  assert.ok(a.text.includes('par545 tag line 0'), 'A 路命中在场（多候选逐个供给）');
  assert.ok(b.text.includes('par545 tag line 5'), 'B 路命中在场');
  assert.ok(!a.text.includes('sk-par545tok'), '正文先脱敏后匹配的保护保留（A 路）');
  assert.ok(!b.text.includes('sk-par545tok'), '同上（B 路）');
  assert.ok(Date.now() - startedAt < 6000, '并行完成时间远小于工具时限（互锁时两路到点超时）');

  // 串行对照：修复不改变顺序执行的基线行为。
  const serial = await tools.run('grep', { pattern: 'par545', path: roots[0] }, undefined, opts);
  assert.equal(serial.isError, false, '串行路径照常成功');
  assert.ok(serial.text.includes('par545 tag line 3'), '串行命中在场');

  // 队列归还：全部结束后隔离队列可排空（会话与子作业的 running 计数都归零）。
  await drainIsolation();
});

// ── 嵌套派发守卫（docs/issues.md 超时重派项）：单工具截止收缩＋会话终态停发 ──

test('病态正文脱敏：工具体内派发按剩余截止收缩——到点后不再各得完整单工具时限', async () => {
  // 反例形态（修复前）：目录逐候选正文脱敏各自获得**完整**单工具时限——N 个灾难回溯
  // 候选把后台隔离池占满 N×时限（外层超时只返回结果不终止任务）。修复后两层守卫：候选
  // 循环顶核剩余截止（首个作业吃满窗口后，后续候选不再新增读取／派发），体内派发按
  // `min(单工具时限, 剩余截止)` 收缩——到点后预算为 0、隔离层立即结算不建工作者。
  const records = [];
  setIsolationMeter((row) => records.push(row));
  try {
    const root = await mkdtemp(join(tmpdir(), 'afm-547cap-'));
    for (let index = 0; index < 3; index += 1) {
      // 灾难回溯形态：30 个 a 后接 b（+尾缀区分内容代次），脱敏工作者在时限内不可能完成。
      await writeFile(join(root, `c${index}.txt`), `${'a'.repeat(30)}b tail ${index}\n`);
    }
    const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['(a+)+$'] });
    const startedAt = Date.now();
    const result = await tools.run('grep', { pattern: 'tail', path: root }, undefined, { toolTimeoutMs: 700 });
    assert.equal(result.isError, true, '外层按单工具时限返回（超时/失败形态）');
    assert.ok(Date.now() - startedAt < 2000, '调用按时限返回，不等待后台派发链');
    // 等待后台供给链收尾（首个作业的到点结算与循环顶停发）。
    await new Promise((resolve) => setTimeout(resolve, 500));
    const wholeJobs = records.filter((row) => typeof row.correlation === 'string' && row.correlation.startsWith('grep-whole'));
    assert.equal(wholeJobs.length, 1, `只有首个候选派发过正文脱敏（实际 ${wholeJobs.length}——循环顶到点守卫使后续候选不再新增工作；修复前为 3 个各得完整时限）`);
    assert.ok(
      wholeJobs[0]?.queued === true && wholeJobs[0]?.runMs > 300,
      '首个作业真实起跑并吃满预算窗（到点终止）',
    );
  } finally {
    setIsolationMeter(undefined);
  }
  await drainIsolation();
});

test('病态路径批量脱敏：父会话终态后逐条目重发停发——session-closed 结算不再派发', async () => {
  // 反例形态（修复前）：路径批量作业块级失败后的逐条目重发各自获得**完整**单工具时限，
  // 且不核父会话存活——会话已终态后重发链仍逐条目吃满预算。修复后批次与逐条目重发前核
  // 会话存活：终态条目按 session-closed 稳定码结算、不派发（该计数不并入存活结果的脱敏
  // 跳过族——会话终态时整次调用按错误结算）。
  const records = [];
  setIsolationMeter((row) => records.push(row));
  try {
    const root = await mkdtemp(join(tmpdir(), 'afm-547path-'));
    for (let len of [30, 29, 28]) {
      // 文件名灾难回溯形态：a×n 后接 b——路径串在脱敏工作者内到点不可能完成。
      await writeFile(join(root, `${'a'.repeat(len)}b.txt`), 'plain tag line\n');
    }
    const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['(a+)+$'] });
    const startedAt = Date.now();
    const result = await tools.run('grep', { pattern: 'plain', path: root }, undefined, { toolTimeoutMs: 700 });
    assert.equal(result.isError, true, '外层按单工具时限返回');
    assert.ok(Date.now() - startedAt < 2000, '调用按时限返回');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pathJobs = records.filter((row) => typeof row.correlation === 'string' && row.correlation.startsWith('grep-path'));
    const ranJobs = pathJobs.filter((row) => row.queued === true);
    assert.equal(ranJobs.length, 1, `只有前置批量作业真实起跑（实际起跑 ${ranJobs.length}——修复前逐条目重发再各吃满时限）`);
    assert.ok(
      pathJobs.every((row) => row.queued === true || row.outcome !== 'ok'),
      '未起跑的条目按失败码结算（session-closed／0 预算），不冒充成功',
    );
  } finally {
    setIsolationMeter(undefined);
  }
  await drainIsolation();
});

// ── grep 命中行路径前缀脱敏（design §3.4「grep」行路径出口，fs 执行面）──

test('grep 路径前缀脱敏（fs 面·目录·默认清单项）：文件名中的口令键值秘密不随命中外送', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gppathdir-'));
  // 目录名携带口令键值形态（默认清单口令键值项命中）：与生产同清单（DEFAULT_REDACT_PATTERNS）。
  await mkdir(join(root, 'password=TopSecret123'), { recursive: true });
  await writeFile(join(root, 'password=TopSecret123', 'hit.txt'), 'needle here\n');
  await writeFile(join(root, 'plain.txt'), 'needle plain\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [...DEFAULT_REDACT_PATTERNS] });

  // 旧缺陷形态（修复前）：命中前缀携带原始绝对路径、返回体按 preRedacted 豁免末端脱敏
  // ——路径中的秘密原样进入模型结果。修复后路径段先过同一生效清单再组装：口令键值项
  // 连同键名整段遮蔽（键名是匹配段的一部分，不保留）。
  const result = await tools.run('grep', { pattern: 'needle', path: root });
  assert.equal(result.isError, false);
  assert.match(result.text, /plain\.txt:1: needle plain/u, '正常路径照常呈现（正常路径反例不受影响）');
  assert.match(result.text, /needle here/u, '命中正文照常返回（正文先脱敏后匹配的保护保留）');
  assert.doesNotMatch(result.text, /TopSecret123/u, '路径中的秘密不外送');
  assert.match(result.text, /\\\[redacted\]:1: needle here/u, '命中前缀的秘密段按生效清单整段遮蔽');
});

test('grep 路径前缀脱敏（fs 面·单文件·自定义规则）：目标名中的自定义秘密遮蔽，正文命中不受影响', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gppathsingle-'));
  const target = join(root, 'deploy-key-7f3a9b2c.txt');
  await writeFile(target, 'needle line one\nneedle line two\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['7f3a9b2c'] });

  const result = await tools.run('grep', { pattern: 'needle', path: target });
  assert.equal(result.isError, false);
  assert.match(result.text, /deploy-key-\[redacted\]\.txt:1: needle line one/u, '单文件命中前缀的秘密段遮蔽、行号保留');
  assert.match(result.text, /deploy-key-\[redacted\]\.txt:2: needle line two/u, '多行命中同口径');
  assert.doesNotMatch(result.text, /7f3a9b2c/u, '自定义规则秘密不外送');
});

test('grep 路径前缀脱敏失败（fs 面·目录）：候选跳过计数并入尾部说明，其余候选照常命中', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-gppathfail-'));
  // 失败判据：替换占位 [redacted] 自身含 'd'——'X' 换出的占位被 'd' 二次命中即嵌套膨胀
  // 超预留（确定性容量失败，与整文件脱敏失败同族）；文件名 X×64 自带触发字符，不依赖
  // 外层临时目录拼写。pattern 与正文都避开触发字符（X／d），正文脱敏稳定通过、命中不受
  // 清单改写——跳过只能来自路径面。注：'d' 是通用字符模式，同样会遮蔽通过候选路径中的
  // 普通字母（保守方向的过度遮蔽，不是泄漏）——命中断言只针对正文。
  await writeFile(join(root, `${'X'.repeat(64)}.txt`), 'tag in flat nam3\n');
  await writeFile(join(root, 'plain.txt'), 'tag plain\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['X', 'd'] });

  const result = await tools.run('grep', { pattern: 'tag', path: root });
  assert.equal(result.isError, false);
  assert.match(result.text, /tag plain/u, '路径脱敏通过的候选照常命中');
  assert.match(result.text, /跳过 1 个正文或路径整文件脱敏失败的文件/u, '路径脱敏失败并入同一跳过计数与尾部说明（文案区分正文或路径）');
  assert.ok(!result.text.includes('XXXX'), '路径脱敏失败的候选不外送（既不送原路径也不送命中）');
});

test('grep 单文件路径脱敏失败（fs 面）：整次调用失败回占位，文案指明失败面在路径（与正文失败区分）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'afm-gppathsfail-'));
  // 确定性容量失败形态：文件名 X×64 先经 'X' 膨胀为替换占位、'd' 在占位内二次命中即
  // 超预留（快速失败，不依赖时限竞速）；正文 'needle' 中的 'd' 只做普通替换、稳定通过
  // ——失败只能来自路径面（docs/issues.md 文案混称项的正例）。
  const target = join(root, `${'X'.repeat(64)}.txt`);
  await writeFile(target, 'needle plain body\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['X', 'd'] });

  const result = await tools.run('grep', { pattern: 'needle', path: target });
  assert.equal(result.isError, true, '单文件路径脱敏失败＝整次调用失败（不回退原路径组装）');
  assert.match(result.text, /本文件命中前缀的路径段脱敏失败/u, 'zh 档文案指明失败面在路径（不再是「整文件脱敏失败」混称）');
  assert.match(result.text, /\[redaction-unavailable:E_ISOLATION_CAPACITY\]/u, '稳定码随占位说明');
  assert.equal(result.bindingCode, 'redaction-failed', '失败码维持粗粒度闭集（细分只在文案层，防协议回响）');
  assert.ok(!result.text.includes('needle plain body'), '正文不随失败外送');

  // en 档同口径（两语键成对）：文案指明路径面、行为不变。
  const en = await tools.run('grep', { pattern: 'needle', path: target }, undefined, { lang: 'en' });
  assert.equal(en.isError, true);
  assert.match(en.text, /hit-line path prefix failed/u, 'en 档文案指明失败面在路径');
  assert.equal(en.bindingCode, 'redaction-failed');
});

test('grep 整文件脱敏失败（fs 面·单文件）：整次调用失败回占位，不回退先匹配原文的旧序', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gpefail-'));
  await writeFile(join(root, 'grow.txt'), 'a'.repeat(100));
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['.', 'e'] });

  const result = await tools.run('grep', { pattern: 'a', path: join(root, 'grow.txt') });
  assert.equal(result.isError, true);
  assert.match(result.text, /整文件脱敏失败，本文件不参与匹配/u, 'zh 档占位说明在场');
  assert.match(result.text, /\[redaction-unavailable:E_ISOLATION_CAPACITY\]/u, '稳定码随占位说明');
  assert.equal(result.bindingCode, 'redaction-failed', '脱敏失败码随结果透传');
  assert.ok(!result.text.includes('aaaa'), '原文不外送（不先匹配原文再遮蔽命中）');
});

test('grep 逐候选脱敏失败（fs 面·目录）：跳过计数并入尾部说明、其余候选照常命中，两语成对', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-gpeskip-'));
  // 按内容区分的确定性失败：'X'×n 先膨胀为替换占位，'e' 在占位内二次命中即超预留；
  // 不含 x/X 与 e/E 的文件零命中零改写、稳定通过。'e' 为通用字符模式，同样会遮蔽通过
  // 候选路径中的普通字母（保守方向的过度遮蔽，不是泄漏）——命中断言只针对正文。
  await writeFile(join(root, 'inflate.txt'), `${'X'.repeat(64)}\n`);
  await writeFile(join(root, 'okfile.txt'), 'n33dl3 tag ok\n');
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['X', 'e'], audit });

  const result = await tools.run('grep', { pattern: 'n33dl3', path: root });
  assert.equal(result.isError, false);
  assert.match(result.text, /n33dl3 tag ok/u, '脱敏通过的候选照常命中');
  assert.match(result.text, /跳过 1 个正文或路径整文件脱敏失败的文件/u, 'zh 档跳过计数说明在场（目录尾注口径随键更新）');
  assert.ok(!result.text.includes('XXXX'), '脱敏失败候选的原文不外送');
  // 部分脱敏跳过透出：部分不完整以结构化计数随结果与审计行透出（默认摘要/详情/审计一致）。
  assert.deepEqual(result.skips, { redaction: 1 }, '分族计数对象随结果透传');
  assert.equal(result.redactionSkipped, 1, '脱敏跳过计数随结果透传');
  assert.ok(
    audits.some((row) => row.reason?.includes('redactionSkipped=1')),
    '审计行记 redactionSkipped=1（与 fenceSkip 同位）',
  );
  assert.ok(
    audits.some((row) => row.reason?.includes('skips=redaction:1')),
    '审计行记 skips=redaction:1（分族计数与总数同位随记）',
  );

  // en 档同口径（两语键成对）：跳过说明换语言、行为不变。
  const en = await tools.run('grep', { pattern: 'n33dl3', path: root }, undefined, { lang: 'en' });
  assert.equal(en.isError, false);
  assert.match(en.text, /n33dl3 tag ok/u);
  assert.match(en.text, /\(1 file\(s\) skipped: whole-file redaction of content or path failed/u, 'en 档跳过计数说明在场（目录尾注口径随键更新）');
  assert.deepEqual(en.skips, { redaction: 1 }, 'en 档结构化计数同口径');
});

test('相对目标无已核实执行目录（fs 面）：cwd-unavailable 回喂，不以插件进程 cwd 顶替', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-nocwd-'));
  await writeFile(join(root, 'note.txt'), 'relative-ok\n');
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ audit }); // 不带 rootDir：实例也不设执行目录。

  // 进程 cwd 是仓库根（含 package.json）：若实现以 process.cwd() 顶替基准，仓库文件内容
  // 会进入回喂而使负向断言红。
  const read = await tools.run('read_file', { path: 'package.json' });
  assert.equal(read.isError, true);
  assert.equal(read.denied, false);
  assert.match(read.text, /cwd-unavailable/u, '稳定码随行');
  assert.equal(read.bindingCode, 'cwd-unavailable', '绑定族稳定码随结果透传（与审计行 binding= 同码）');
  assert.match(read.text, /没有已核实的执行目录/u, '可辨认的文案前缀');
  assert.ok(!read.text.includes('dsh-approve-for-me'), '不以插件进程 cwd 解析相对目标');
  const list = await tools.run('list_dir', { path: '.' });
  assert.match(list.text, /cwd-unavailable/u);
  const globbed = await tools.run('glob', { pattern: '*.md' });
  assert.match(globbed.text, /cwd-unavailable/u, '缺省基准（＝执行目录）同样回喂');
  const grepped = await tools.run('grep', { pattern: 'dsafm', path: 'package.json' });
  assert.match(grepped.text, /cwd-unavailable/u);
  assert.ok(
    audits.some((row) => row.reason?.includes('binding=cwd-unavailable')),
    '审计行记 binding=cwd-unavailable',
  );

  // 对照一：绝对目标不受执行目录缺失影响。
  const absolute = await tools.run('read_file', { path: join(root, 'note.txt') });
  assert.equal(absolute.isError, false);
  assert.equal(stripLocalRef(absolute.text), 'relative-ok\n');
  assert.match(absolute.text, LOCAL_REF_TAIL, '成功读取随附 localRef');

  // 对照二：请求绑定上下文给出基准时，相对目标按该基准解析（不落实例状态）。
  const bound = await tools.run('read_file', { path: 'note.txt' }, undefined, { rootDir: root });
  assert.equal(bound.isError, false);
  assert.equal(stripLocalRef(bound.text), 'relative-ok\n');
});

test('整文件脱敏的代次缓存（fs 面）：同代次分页复用，内容代次变化重建', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-cache-'));
  const target = join(root, 'pem.txt');
  await writeFile(target, PEM_TEXT);
  const { audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [PEM_PATTERN], audit });
  const records = [];
  setIsolationMeter((record) => records.push(record));
  try {
    const context = { rootDir: root, redactPatterns: [PEM_PATTERN] };
    const page1 = await tools.run('read_file', { path: 'pem.txt', offset: 0, limit: 12 }, undefined, context);
    assert.equal(stripLocalRef(page1.text), 'header line\n');
    const page2 = await tools.run('read_file', { path: 'pem.txt', offset: 12, limit: 1000 }, undefined, context);
    assert.equal(stripLocalRef(page2.text), '[redacted]\nfooter line\n');

    const wholeJobs = () => records.filter((record) => record.correlation === 'read-file-whole');
    assert.equal(wholeJobs().length, 1, '同请求两页只跑一次整文件脱敏（第二页命中缓存）');

    // 内容代次变化（mtime/size 变化）：整文件脱敏结果重建。
    await writeFile(target, `${PEM_TEXT}tail-mark\n`);
    const rebuilt = await tools.run('read_file', { path: 'pem.txt' }, undefined, context);
    assert.match(stripLocalRef(rebuilt.text), /tail-mark/u, '重建后反映新内容');
    assert.equal(wholeJobs().length, 2, '对象变化触发重读与重脱敏');
    assert.ok(!/PRIVATE KEY|SYNTHETIC-ACCEPTANCE/u.test(rebuilt.text), '重建仍先整文件脱敏');

    // 同代次再读：缓存复用，不新增脱敏作业。
    const again = await tools.run('read_file', { path: 'pem.txt' }, undefined, context);
    assert.equal(stripLocalRef(again.text), stripLocalRef(rebuilt.text));
    assert.equal(wholeJobs().length, 2, '同代次重复读取不新增脱敏作业');
  } finally {
    setIsolationMeter(null);
  }
});

// ── local ref 签发（design §3.2.1「designated」段＋§3.4「read_file 的先脱敏后分页」段）──
// 只有成功页签发：失败／超界／拒止形态不签发也不附标记行；记录表挂请求内状态
// （WeakMap 键＝toolContext），跨请求 token 查不到；绑定要素与脱敏缓存键同源。

test('local ref 签发（fs 面）：成功页附标记行，记录表条目带四要素且哈希与整文件脱敏结果一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-'));
  const target = join(root, 'spec.md');
  const BODY = 'designated body\nsecond line\n';
  await writeFile(target, BODY);
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: [PEM_PATTERN] });
  const context = { rootDir: root, redactPatterns: [PEM_PATTERN] };

  const page = await tools.run('read_file', { path: 'spec.md' }, undefined, context);
  assert.equal(page.isError, false);
  const token = localRefOfText(page.text);
  assert.ok(token !== undefined, '成功页随附 localRef 标记行');

  const info = tools.localRefInfoOf(context, token);
  assert.ok(info !== undefined, '记录表命中');
  assert.equal(info.face, 'fs');
  assert.equal(info.rootPath, root, '获准根记录＝已核实执行目录（fs 直测面标记）');
  assert.equal(info.path, target, '记录本次读取的已解析绝对路径');
  assert.equal(info.superseded, false);
  // 哈希绑定整文件脱敏结果（清单未命中时即原文本身）。
  const { createHash } = await import('node:crypto');
  assert.equal(info.hash, createHash('sha256').update(Buffer.from(BODY, 'utf8')).digest('hex'), '哈希＝整文件脱敏结果的 SHA-256');
  assert.match(info.identityKey, /^\d+:\d+$/u, '对象身份（dev:ino）');
  // 内容代次＝整读原文的 SHA-256（design §3.4「对象绑定」：两面同语义）。
  assert.equal(info.generation, createHash('sha256').update(Buffer.from(BODY, 'utf8')).digest('hex'), '内容代次＝整读原文的 SHA-256');
  // 整读原文 SHA-1（§3.4 内容对应比对基准）：与指令片段 change digest 同算法
  //（instruction-verify 的 verifySegment 摘要口径），登记面据此比对封存片段。
  assert.equal(info.contentSha1, createHash('sha1').update(Buffer.from(BODY, 'utf8')).digest('hex'), '条目随附整读原文 SHA-1');

  // 记录表未外泄无关字段（cacheKey 是内部绑定要素，校验面不消费）。
  assert.equal('cacheKey' in info, false);
  // 正文自称的 token 不在记录表：伪造值查不到。
  assert.equal(tools.localRefInfoOf(context, 'lref:00000000000000000000000000000000'), undefined);
  assert.equal(tools.localRefInfoOf(context, token.slice(0, -1)), undefined);
  assert.equal(tools.localRefInfoOf(context, 42), undefined, '非字符串 token 直接 miss');
});

test('local ref 不签发于失败／超界／拒止形态（fs 面）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-no-'));
  await writeFile(join(root, 'huge.bin'), Buffer.alloc(1024 * 1024 + 10, 0x41));
  await writeFile(join(root, 'grow.txt'), 'a'.repeat(100));
  await writeFile(join(root, 'id_rsa'), 'PRIVATE\n');
  const tools = createReadonlyTools({ rootDir: root, redactPatterns: ['.', 'e'] });
  const context = { rootDir: root, redactPatterns: ['.', 'e'] };

  const cases = [
    await tools.run('read_file', { path: 'huge.bin' }, undefined, context), // whole-file-scan-limit
    await tools.run('read_file', { path: 'grow.txt' }, undefined, context), // redaction-failed
    await tools.run('read_file', { path: 'id_rsa' }, undefined, context), // 名称清单拒止
    await tools.run('read_file', { path: 'missing.txt' }, undefined, context), // 不存在
    await tools.run('read_file', { path: 'relative.txt' }, undefined, { redactPatterns: [] }), // 实例有基准 → 按不存在失败
  ];
  for (const result of cases) {
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.text, LOCAL_REF_TAIL, '失败形态不附 localRef 标记行');
  }
  // 码口径（§8.2 证据查询投影消费）：绑定/到界族（whole-file-scan-limit／redaction-failed）
  // 随结果透传；策略拒止无绑定码（投影侧记 'denied'）；不存在等普通失败无码（投影侧记
  // 'failed'）。cwd-unavailable 的透传由「相对目标无已核实执行目录」用例单独断言。
  assert.equal(cases[0].bindingCode, 'whole-file-scan-limit');
  assert.equal(cases[1].bindingCode, 'redaction-failed');
  assert.equal(cases[2].denied, true);
  assert.equal(cases[2].bindingCode, undefined);
  assert.equal(cases[3].bindingCode, undefined, '不存在＝普通失败无绑定码');
  // 直测回退状态（未传上下文）的记录表里也没有这些形态的条目。
  assert.equal(tools.localRefInfoOf(undefined, 'lref:deadbeefdeadbeefdeadbeefdeadbeef'), undefined);
});

test('local ref 记录表跨请求隔离：另一 toolContext 的 token 查不到（跨请求负例面）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-ctx-'));
  await writeFile(join(root, 'a.txt'), 'same file\n');
  const tools = createReadonlyTools({ rootDir: root });
  const contextA = { rootDir: root };
  const contextB = { rootDir: root };

  const readA = await tools.run('read_file', { path: 'a.txt' }, undefined, contextA);
  const readB = await tools.run('read_file', { path: 'b-missing.txt' }, undefined, contextB);
  assert.equal(readA.isError, false);
  assert.equal(readB.isError, true);
  const tokenA = localRefOfText(readA.text);
  assert.ok(tokenA !== undefined);
  // 请求 B 的记录表查不到请求 A 签发的 token——designated 校验按「未签发」拒绝。
  assert.equal(tools.localRefInfoOf(contextB, tokenA), undefined, '另一 toolContext 查不到');
  assert.notEqual(tools.localRefInfoOf(contextA, tokenA), undefined, '原 toolContext 仍命中');
});

test('local ref 随内容代次失效（fs 面）：文件变化后再读，旧 token 标 superseded、新 token 有效', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-gen-'));
  const target = join(root, 'gen.txt');
  await writeFile(target, 'generation one\n');
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };

  const first = await tools.run('read_file', { path: 'gen.txt' }, undefined, context);
  const firstToken = localRefOfText(first.text);
  assert.ok(firstToken !== undefined);

  // 内容变化（mtime/size 变化）后再次读取：同对象身份读到新代次，旧 token 作废。
  await writeFile(target, 'generation two with more bytes\n');
  const second = await tools.run('read_file', { path: 'gen.txt' }, undefined, context);
  const secondToken = localRefOfText(second.text);
  assert.ok(secondToken !== undefined);
  assert.notEqual(secondToken, firstToken, '新代次签发新 token');
  const stale = tools.localRefInfoOf(context, firstToken);
  assert.ok(stale !== undefined, '旧条目仍在记录表（可观测失效原因）');
  assert.equal(stale.superseded, true, '旧 token 标 superseded：哈希不再与最新读取一致');
  const fresh = tools.localRefInfoOf(context, secondToken);
  assert.ok(fresh !== undefined);
  assert.equal(fresh.superseded, false);
  assert.notEqual(fresh.generation, stale.generation, '代次已前进');
});

test('空文件的成功读取同样签发 localRef（整文件脱敏结果为空串的哈希）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-empty-'));
  await writeFile(join(root, 'empty.txt'), '');
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };
  const page = await tools.run('read_file', { path: 'empty.txt' }, undefined, context);
  assert.equal(page.isError, false);
  const token = localRefOfText(page.text);
  assert.ok(token !== undefined, '空正文成功页照样独立成行附标记');
  assert.equal(page.text, `[localRef: ${token}]`);
  const { createHash } = await import('node:crypto');
  assert.equal(
    tools.localRefInfoOf(context, token).hash,
    createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
    '哈希＝空整文件脱敏结果的 SHA-256',
  );
});

// ── 记录表容量与钉住（design §3.4「指定授权的固定版本绑定」）──
// 记录表按请求内 FIFO 保最近 64 条：被依据登记引用的 token 经 pinLocalRef 钉住后
// 豁免容量淘汰——已成立的指定不因后续取证读取自我失效（结算点再核仍可命中）。

test('local ref 记录表容量淘汰（fs 面）：FIFO 保最近 64 条，超界旧条目按未签发消失', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-evict-'));
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };
  const tokens = [];
  for (let i = 0; i < 66; i += 1) {
    const name = `f${String(i).padStart(3, '0')}.txt`;
    await writeFile(join(root, name), `body ${i}\n`);
    const page = await tools.run('read_file', { path: name }, undefined, context);
    tokens.push(localRefOfText(page.text));
  }
  assert.equal(tools.localRefInfoOf(context, tokens[0]), undefined, '第 67 条进入时最早条目被淘汰');
  assert.equal(tools.localRefInfoOf(context, tokens[1]), undefined, '第二条同样被淘汰');
  assert.notEqual(tools.localRefInfoOf(context, tokens[2]), undefined, '界内最早条目仍在');
  assert.notEqual(tools.localRefInfoOf(context, tokens[65]), undefined, '最新条目仍在');
});

test('local ref 钉住（fs 面）：pinLocalRef 豁免容量淘汰，未钉条目照常 FIFO', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-pin-'));
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };
  const tokens = [];
  for (let i = 0; i < 4; i += 1) {
    const name = `f${String(i).padStart(3, '0')}.txt`;
    await writeFile(join(root, name), `body ${i}\n`);
    const page = await tools.run('read_file', { path: name }, undefined, context);
    tokens.push(localRefOfText(page.text));
  }
  // 登记面成功引用后的钉住形态。
  tools.pinLocalRef(context, tokens[0]);
  // 之后 64+ 次新读取把未钉旧条目逐出，被钉条目不动。
  for (let i = 4; i < 70; i += 1) {
    const name = `f${String(i).padStart(3, '0')}.txt`;
    await writeFile(join(root, name), `body ${i}\n`);
    await tools.run('read_file', { path: name }, undefined, context);
  }
  const pinned = tools.localRefInfoOf(context, tokens[0]);
  assert.ok(pinned !== undefined, '被钉 token 不参与容量淘汰');
  assert.equal(pinned.superseded, false, '钉住只豁免容量，不改写代次语义');
  assert.equal(tools.localRefInfoOf(context, tokens[1]), undefined, '未钉旧条目照常淘汰');
  // 钉住按 toolContext 隔离：另一上下文查不到（钉住集同样挂请求内状态）。
  assert.equal(tools.localRefInfoOf({ rootDir: root }, tokens[0]), undefined, '另一 toolContext 查不到被钉条目');
  // 未知 token 的钉住是防御形态（静默忽略，不抛出）。
  tools.pinLocalRef(context, 'lref:0000000000000000000000000000ffff');
});

// ── 对象绑定反例矩阵（design §3.4「对象绑定」：身份变＝替换、代次变＝改写）──────
// 两执行面共用同一判定语义；fs 面用 dev:ino 充当对象身份，绑定面用文件 id。

test('同尺寸改写（fs 面）：代次＝整读 SHA-256，mtime 复原也不冒充同代次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-rewrite-'));
  const target = join(root, 'same-size.txt');
  await writeFile(target, 'ALLOW this action now');
  const before = await stat(target);
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };

  const first = await tools.run('read_file', { path: 'same-size.txt' }, undefined, context);
  const firstToken = localRefOfText(first.text);
  assert.ok(firstToken !== undefined);
  assert.match(first.text, /ALLOW this action now/u, '首次读取呈现原文');

  // 同尺寸改写＋时间戳复原（反例矩阵：改写后把 mtime 拨回旧值）——代次不依赖时间戳，
  // 整读 SHA-256 变化即新代次：缓存重建、旧 token 作废。
  await writeFile(target, 'DENY! this action now');
  await utimes(target, before.atime, before.mtime);
  const second = await tools.run('read_file', { path: 'same-size.txt' }, undefined, context);
  const secondToken = localRefOfText(second.text);
  assert.ok(secondToken !== undefined);
  assert.notEqual(secondToken, firstToken, '同尺寸改写签发新 token');
  assert.match(second.text, /DENY! this action now/u, '新代次页呈现改写后正文');
  const stale = tools.localRefInfoOf(context, firstToken);
  assert.equal(stale.superseded, true, '旧 token 不再与最新读取一致');
  assert.notEqual(stale.generation, tools.localRefInfoOf(context, secondToken).generation, '哈希代次已前进');
});

test('同名替换（fs 面）：身份变化签新 token，旧 token 经引用时再核直接失效', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-replace-'));
  const target = join(root, 'replaced.txt');
  await writeFile(target, 'original object\n');
  const tools = createReadonlyTools({ rootDir: root });
  const context = { rootDir: root };

  const first = await tools.run('read_file', { path: 'replaced.txt' }, undefined, context);
  const firstToken = localRefOfText(first.text);
  assert.ok(firstToken !== undefined);

  // 同名替换（删后重建，正文不变）：dev:ino 变化＝新文件对象——新身份签新 token，
  // 旧 token 不因 superseded 作废（不同身份），失效由引用时再核的身份比对承接。
  await rm(target);
  await writeFile(target, 'original object\n');
  const second = await tools.run('read_file', { path: 'replaced.txt' }, undefined, context);
  const secondToken = localRefOfText(second.text);
  assert.ok(secondToken !== undefined);
  assert.notEqual(secondToken, firstToken, '新对象身份签发新 token');
  const stale = tools.localRefInfoOf(context, firstToken);
  const fresh = tools.localRefInfoOf(context, secondToken);
  assert.equal(stale.superseded, false, '不同身份不触发同身份 superseded 标记');
  assert.notEqual(stale.identityKey, fresh.identityKey, '对象身份已变化（新文件对象）');

  // 引用时再核（designated 四查之 b）：旧 token 重开比对身份直接失效。
  const reverified = await tools.reverifyLocalRef(context, firstToken);
  assert.ok(reverified !== undefined && reverified.ok === false, '旧 token 再核失败');
  assert.equal(reverified.reason, 'identity-changed', '同名替换按身份变化失效');
  const reverifiedFresh = await tools.reverifyLocalRef(context, secondToken);
  assert.ok(reverifiedFresh !== undefined && reverifiedFresh.ok === true, '当前 token 再核通过');
});

test('引用时再核（fs 面）：未改写通过、改写后按代次失效、未签发 token 查不到', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-verify-'));
  const target = join(root, 'verify.txt');
  await writeFile(target, 'stable content\n');
  const tools = createReadonlyTools({ rootDir: root });
  const budget = createBudget({ limits: { directories: 10, fileCandidates: 10, scannedBytes: 1 << 20 } });
  const context = { rootDir: root, budget };

  const page = await tools.run('read_file', { path: 'verify.txt' }, undefined, context);
  const token = localRefOfText(page.text);
  assert.ok(token !== undefined);
  const afterRead = budget.snapshot().used.scannedBytes;
  assert.ok(afterRead > 0, '签发读取本身已按整读落扫描字节');
  const ok = await tools.reverifyLocalRef(context, token);
  assert.ok(ok !== undefined && ok.ok === true, '未改写对象再核通过（身份＋重读哈希一致）');
  assert.equal(
    budget.snapshot().used.scannedBytes,
    afterRead + Buffer.byteLength('stable content\n', 'utf8'),
    '再核整读按实际读到的字节计 scannedBytes（requirements 3.1.5 复核共用扫描预算）',
  );

  await writeFile(target, 'rewritten content\n');
  const changed = await tools.reverifyLocalRef(context, token);
  assert.ok(changed !== undefined && changed.ok === false, '改写（含尺寸变化）再核失败');
  assert.equal(changed.reason, 'generation-changed', '重读哈希与登记代次不一致');
  assert.equal(
    budget.snapshot().used.scannedBytes,
    afterRead + Buffer.byteLength('stable content\n', 'utf8') + Buffer.byteLength('rewritten content\n', 'utf8'),
    '失败形态的再核整读同样走预扣-结清协议、按实际字节落账',
  );

  assert.equal(await tools.reverifyLocalRef(context, 'lref:not-issued-in-any-request'), undefined, '未签发 token 查不到');
  assert.equal(await tools.reverifyLocalRef(context, 42), undefined, '非字符串 token 直接 miss');
});

test('引用时再核（fs 面）：扫描预算余量不足 → 预扣拒绝即缺证（不读、用量不变、不落越界）', async () => {
  // 再核的整文件重读与普通整读同一预扣-结清协议——余量不足时预扣被拒即
  // 「缺必要再核」，不读文件、不结算、账本用量不变（区别于结清越界的 budget-exceeded）。
  const root = await mkdtemp(join(tmpdir(), 'dsafm-lref-budget-'));
  const target = join(root, 'budget.txt');
  await writeFile(target, 'stable content\n');
  const tools = createReadonlyTools({ rootDir: root });
  const content = Buffer.byteLength('stable content\n', 'utf8');
  const budget = createBudget({ limits: { directories: 10, fileCandidates: 10, scannedBytes: content * 2 } });
  const context = { rootDir: root, budget };

  const page = await tools.run('read_file', { path: 'budget.txt' }, undefined, context);
  const token = localRefOfText(page.text);
  assert.ok(token !== undefined, '前置：签发读取成功');
  // 把账本补到恰好用满（meter 直接落账、不越界）——再核整读的预扣无余量可用。
  budget.meter('scannedBytes', content);
  assert.equal(budget.snapshot().used.scannedBytes, content * 2, '前置：扫描字节恰用满（未越界）');

  const refused = await tools.reverifyLocalRef(context, token);
  assert.ok(refused !== undefined && refused.ok === false, '预算余量不足 → 再核按缺证失败');
  assert.equal(refused.reason, 'budget', '失败原因＝预扣被拒（budget，缺必要再核）');
  assert.equal(budget.snapshot().used.scannedBytes, content * 2, '拒绝发生在读取前：账本用量不变');
  assert.equal(budget.snapshot().exceeded.length, 0, '不是结清越界（budget-exceeded 是另一形态）');
});

// ── 共享账本接线（design §3.6 本地计量进共享账本：目录／候选／扫描字节） ──────

/** 计量用小树：根＋一个子目录、两个文本文件（计数可精确断言）。 */
async function budgetFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsafm-budget-'));
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'a.txt'), 'alpha-content');
  await writeFile(join(root, 'sub', 'b.txt'), 'beta-content');
  return root;
}

test('共享账本接线（fs 面）：目录／候选／扫描字节经 meter 落同一账本，缓存命中分页照常计量', async () => {
  const root = await budgetFixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  const budget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 1 << 20 } });
  const context = { rootDir: root, budget };

  const globbed = await tools.run('glob', { pattern: '**/*.txt' }, undefined, context);
  assert.equal(globbed.isError, false);
  const afterWalk = budget.snapshot().used;
  assert.equal(afterWalk.directories, 2, '目录数落账（根＋子目录）');
  assert.equal(afterWalk.fileCandidates, 2, '候选数落账（两个 txt）');
  assert.ok((afterWalk.scannedBytes ?? 0) > 0, '目录遍历的条目名字节进扫描字节');

  // 整文件读取按读入字节落账；同请求分页缓存命中照常计量（不因缓存命中免计量）。
  const alphaBytes = Buffer.byteLength('alpha-content', 'utf8');
  await tools.run('read_file', { path: 'a.txt' }, undefined, context);
  assert.equal(budget.snapshot().used.scannedBytes, afterWalk.scannedBytes + alphaBytes, '整文件读取落扫描字节');
  await tools.run('read_file', { path: 'a.txt', offset: 0, limit: 3 }, undefined, context);
  assert.equal(budget.snapshot().used.scannedBytes, afterWalk.scannedBytes + 2 * alphaBytes, '缓存命中分页照常计量');

  // grep 输入也进同一账本：单文件目标计候选 1、读入内容计扫描字节。
  const grepBudget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 1 << 20 } });
  await tools.run('grep', { path: 'a.txt', pattern: 'alpha' }, undefined, { rootDir: root, budget: grepBudget });
  const grepUsed = grepBudget.snapshot().used;
  assert.equal(grepUsed.fileCandidates, 1, '单文件 grep 目计候选');
  assert.equal(grepUsed.scannedBytes, alphaBytes, 'grep 输入按读入内容字节落扫描字节');

  assert.ok(audits.every((fields) => fields.phase === 'tool'), '审计行照写且不写文件内容');
});

test('共享账本到界（fs 面）：目录／候选停止遍历并按稳定码回喂，扫描字节到界拒读', async () => {
  const root = await budgetFixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });

  // 目录到界（0 值界＝无余量）：不开始遍历，walkLimit 说明＋binding=budget-directories。
  const dirCapped = createBudget({ limits: { directories: 0, fileCandidates: 100, scannedBytes: 1 << 20 } });
  const dirStopped = await tools.run('glob', { pattern: '**/*.txt' }, undefined, { rootDir: root, budget: dirCapped });
  assert.equal(dirStopped.isError, false);
  assert.ok(dirStopped.text.includes('遍历达到上限'), '不完整说明照常回喂（部分结果风格）');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-directories')), '目录到界稳定码随审计行可观测');
  assert.equal(dirCapped.snapshot().used.directories ?? 0, 0, '到界不再枚举任何目录');

  // 目录界＝1：根目录计入后即停，子目录不遍历——部分结果如实返回。
  const dirPartial = createBudget({ limits: { directories: 1, fileCandidates: 100, scannedBytes: 1 << 20 } });
  const partial = await tools.run('glob', { pattern: '**/*.txt' }, undefined, { rootDir: root, budget: dirPartial });
  assert.ok(partial.text.includes('a.txt'), '已枚举目录内的匹配照常返回');
  assert.ok(!partial.text.includes('b.txt'), '未遍历目录的结果不出现');
  assert.equal(dirPartial.snapshot().used.directories, 1, '恰计一个目录后停止');

  // 候选到界：首个候选入账后即停收集，binding=budget-file-candidates。
  const candCapped = createBudget({ limits: { directories: 100, fileCandidates: 1, scannedBytes: 1 << 20 } });
  const candStopped = await tools.run('glob', { pattern: '**/*.txt' }, undefined, { rootDir: root, budget: candCapped });
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-file-candidates')), '候选到界稳定码随审计行可观测');
  assert.equal(candCapped.snapshot().used.fileCandidates, 1, '恰计一个候选后停止收集');

  // 扫描字节到界：整文件读取拒读，稳定文本＋binding=budget-scanned-bytes，不发新隔离作业。
  const byteCapped = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 0 } });
  const refused = await tools.run('read_file', { path: 'a.txt' }, undefined, { rootDir: root, budget: byteCapped });
  assert.equal(refused.isError, true);
  assert.equal(refused.denied, false, '到界不是拒止命中');
  assert.ok(refused.text.includes('共享取证预算已到界'), '按稳定文案回喂到界原因');
  assert.ok(refused.text.includes('evidence.maxScannedBytes'), '文案点明账本项');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')), '扫描字节到界稳定码随审计行可观测');
  assert.equal(byteCapped.snapshot().used.scannedBytes ?? 0, 0, '拒读不产生新扫描计量');

  // 账本缺席（直测回退面）：行为不变——正常读取无任何计量副作用。
  const plain = await tools.run('read_file', { path: 'a.txt' }, undefined, { rootDir: root });
  assert.equal(plain.isError, false, '无账本时工具照常工作');
});

// ── 预扣-结清批协议（design §3.4/§3.6：按可知规模预扣、批毕结清、结清越界不回裁） ──

test('预扣反例（fs 面，design §3.4 验收反例）：1 字节扫描界＋1024 字节整读 → 稳定失败而非成功', async () => {
  const root = await budgetFixture();
  await writeFile(join(root, 'big.txt'), 'x'.repeat(1024));
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  const budget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 1 } });
  // 整文件读取在读取前按 fstat 尺寸预扣：1024 字节请求对 1 字节余量 → 拒绝且带三元组；
  // 不读文件、不切页、不签发 localRef、不落任何扫描计量（缓存未建立时无命中可走）。
  const refused = await tools.run('read_file', { path: 'big.txt' }, undefined, { rootDir: root, budget });
  assert.equal(refused.isError, true, '稳定失败而非成功');
  assert.equal(refused.denied, false, '到界不是拒止命中');
  assert.ok(refused.text.includes('共享取证预算已到界'), '基础到界文案在场');
  assert.ok(refused.text.includes('evidence.maxScannedBytes'), '文案点明账本项');
  assert.ok(refused.text.includes('1024'), '请求量可见');
  assert.ok(refused.text.includes('上限 1'), '上限可见');
  assert.ok(!refused.text.includes('[localRef:'), '失败形态不签发 localRef');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')), '稳定码随审计行可观测');
  assert.equal(budget.snapshot().used.scannedBytes ?? 0, 0, '预扣被拒不产生扫描计量');
});

test('结清越界（fs 面，design §3.4）：实际读入超过上限 → exhausted 失败、不返回页面', async () => {
  const root = await budgetFixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  // 假账本（真账本四函数面）：预扣放行、结清报越界——接线测试只关心工具面把结清失败
  // 按稳定失败码回喂且不回裁成成功页（真实越界数值口径由 lib/budget.mjs 自测承接）。
  const overSettle = {
    meter: () => {},
    atLimit: () => false,
    reserve: () => ({ ok: true }),
    settle: (item) => (item === 'scannedBytes'
      ? { ok: false, item, limit: 512, used: 1024 }
      : { ok: true, item }),
  };
  const failed = await tools.run('read_file', { path: 'a.txt' }, undefined, { rootDir: root, budget: overSettle });
  assert.equal(failed.isError, true, '结清越界按失败回喂');
  assert.equal(failed.denied, false);
  assert.ok(failed.text.includes('结清越界'), '结清说明可见');
  assert.ok(failed.text.includes('1024') && failed.text.includes('512'), '实际与上限数值可见');
  assert.ok(!failed.text.includes('alpha-content'), '页面正文不返回');
  assert.ok(!failed.text.includes('[localRef:'), '失败形态不签发 localRef');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')), '稳定码随审计行可观测');
});

test('list_dir 首批被拒＝零进展（fs 面，design §3.4）：不枚举、不落账、三元组可见', async () => {
  const root = await budgetFixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  // 目录预扣可过、枚举字节估算（201×1024）对 100 字节余量被拒：首批即拒＝零进展——
  // 不进入迭代、目录预扣归还（不落账）、无条目正文。
  const budget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 100 } });
  const refused = await tools.run('list_dir', { path: '.' }, undefined, { rootDir: root, budget });
  assert.equal(refused.isError, true);
  assert.ok(refused.text.includes('evidence.maxScannedBytes'), '点明字节项');
  assert.ok(refused.text.includes('205824'), '请求量＝估算 201×1024');
  assert.ok(refused.text.includes('剩余 100'), '剩余量可见');
  assert.ok(!refused.text.includes('a.txt'), '不返回任何条目正文');
  const snap = budget.snapshot();
  assert.equal(snap.used.scannedBytes ?? 0, 0, '零进展：无扫描字节落账');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')));
});

test('grep 逐候选读取预扣被拒（fs 面）：停止读取按部分结果回喂＋说明项＋稳定码', async () => {
  const root = await budgetFixture();
  const { audits, audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  // 可编程假账本：只拒绝 b.txt 尺寸（12 字节）的扫描字节预扣——目录枚举估算（512×1024）
  // 与首个候选（13 字节 a.txt）放行：收集照常完成，读取中停按部分结果回喂。
  const overSettle = {
    meter: () => {},
    atLimit: () => false,
    reserve: (item, n) => (item === 'scannedBytes' && n === 12
      ? { ok: false, item, limit: 25, basis: 13, asked: n }
      : { ok: true, item, asked: n }),
    settle: () => ({ ok: true }),
  };
  const partial = await tools.run('grep', { path: '.', pattern: 'content' }, undefined, { rootDir: root, budget: overSettle });
  assert.equal(partial.isError, false, '读取中停是部分结果，不是失败');
  assert.ok(partial.text.includes('a.txt'), '已读取候选的命中照常返回');
  assert.ok(!partial.text.includes('b.txt'), '未读取候选的命中不出现');
  assert.ok(partial.text.includes('扫描字节预算到界'), '部分说明可见');
  assert.ok(audits.some((fields) => (fields.reason ?? '').includes('binding=budget-scanned-bytes')), '稳定码随审计行可观测');
});

test('list_dir（fs 面）迭代中途抛错：批预扣按已耗量结清、无残留（design §3.4 批毕结清）', async () => {
  const root = await budgetFixture();
  const { audit } = spy();
  const tools = createReadonlyTools({ rootDir: root, audit });
  // 余量收紧到「两次枚举估算放行、一次泄漏即第二次被拒」的程度——后续调用能否成功
  // 即预扣是否泄漏的行为证明（不只看快照）。
  const budget = createBudget({ limits: { directories: 100, fileCandidates: 100, scannedBytes: 300000 } });
  const context = { rootDir: root, budget };
  const { Dir } = await import('node:fs');
  const origIterator = Dir.prototype[Symbol.asyncIterator];
  // 迭代器注错（测试缝）：产出第一条后按 IO 故障形态抛错——枚举批中途夭折。
  Dir.prototype[Symbol.asyncIterator] = function brokenIterator() {
    const real = origIterator.call(this);
    let yielded = false;
    return {
      next: async () => {
        const step = await real.next();
        if (step.done) return step;
        if (yielded) throw new Error('synthetic io failure mid-iteration');
        yielded = true;
        return step;
      },
      return: (...pass) => real.return(...pass),
      throw: (...pass) => real.throw(...pass),
    };
  };
  try {
    const failed = await tools.run('list_dir', { path: '.' }, undefined, context);
    assert.equal(failed.isError, true, '迭代故障按错误结果回喂（原样上抛路径）');
  } finally {
    Dir.prototype[Symbol.asyncIterator] = origIterator;
  }
  const snap = budget.snapshot();
  assert.equal(snap.used.directories, 1, '目录预扣已按已耗量结清落账（恰一个目录）');
  assert.ok((snap.used.scannedBytes ?? 0) > 0, '已收集条目的名字字节按已耗量落账');
  assert.deepEqual(snap.reserved, {}, '无预扣残留——估算预扣不泄漏给同请求后续工具');
  // 行为证明：残留存在时这次枚举估算（≈201×1024）会被占额顶掉；结清后照常放行。
  const followUp = await tools.run('list_dir', { path: '.' }, undefined, context);
  assert.equal(followUp.isError, false, '后续同请求调用不被泄漏的预扣阻塞');
});

// ── 终句柄观测比对（绑定面，design §3.4「路径」段；离线假 koffi 装置） ──────────

/**
 * 目标级敏感围栏的终句柄观测比对（design §3.4「路径」段修订口径）：每次打开的终句柄上
 * 逐次观测 NT 规范终路径过围栏——授权根被移动、8.3 短名一类非重解析别名使终对象实际
 * 位于敏感根内的形态由此命中；观测失败按 path-observation-unavailable 保守拒止。
 * 本块离线可跑（假 koffi：节点 devicePath 即该句柄的终路径观测值、finalPathFail 注入
 * 观测失败、dosDevices 注入盘符名映射）；真机形态（rename 整根、真实 8.3 短名、
 * subst／mountvol 第二盘符）在 readonly-deny-and-walk.test.mjs 的真机块验证。
 * 「alias 目录」是 8.3 短名别名形态的离线等价物：字面路径不含敏感根段（字面围栏与
 * 名称清单不命中），终句柄观测值落在敏感根 NT 围栏内——只有终句柄观测比对此形态可拒。
 */
import { createLocalEvidenceSession } from '../lib/local-evidence.js';
import { FakeKoffi, dirNode, fileNode } from './helpers/fake-koffi.mjs';

const OBS_WS = 'C:\\work\\root';
const OBS_WS_NT = '\\??\\C:\\work\\root';
/** 假件授权根的卷设备：根推导尾段对齐后 c: ↔ \Device\FakeVolume。 */
const OBS_VOLUME = '\\Device\\FakeVolume';
/** 伪造敏感根（Win32 形态，盘符 c:；NT 围栏＝OBS_VOLUME＋\\work\\root\\fence-home）。 */
const OBS_SENSITIVE = 'C:\\work\\root\\fence-home';

/**
 * 离线围栏装置：树＝root 下 a.txt（观测值在围栏外，正例）、b.txt（finalPathUnavailable＝
 * 观测失败）、alias 目录（观测值在敏感根内＝短名别名等价物）＋alias/secret.txt（同）。
 * dshHomeOf 指伪造敏感根；resolveActualPath 注入恒等解析器（离线无真实文件系统，围栏按
 * 字面形态算）。sensitiveNt 改写 alias 观测值的 NT 前缀（名映射闭合用例把观测值放进第二
 * 盘符围栏内）。
 */
function makeObsTools(options = {}) {
  const sensitiveNt = options.sensitiveNt ?? `${OBS_VOLUME}\\work\\root\\fence-home`;
  const fake = new FakeKoffi();
  const aliasDir = dirNode('alias', [fileNode('secret.txt', Buffer.from('SENSITIVE-ALIASED\n'))]);
  aliasDir.devicePath = `${sensitiveNt}\\alias`;
  const secret = aliasDir.children.get('secret.txt');
  secret.devicePath = `${sensitiveNt}\\alias\\secret.txt`;
  const tree = dirNode('root', [
    fileNode('a.txt', Buffer.from('plain-observable\n')),
    fileNode('b.txt', Buffer.from('unobservable-candidate\n')),
    aliasDir,
  ]);
  tree.children.get('a.txt').devicePath = `${OBS_VOLUME}\\work\\root\\a.txt`;
  tree.children.get('b.txt').finalPathUnavailable = true; // 逐候选观测失败注入。
  tree.devicePath = OBS_VOLUME + '\\work\\root';
  fake.rootsByNtName.set(OBS_WS_NT.toLowerCase(), tree);
  if (options.dosDevices !== undefined) {
    for (const [key, value] of options.dosDevices) fake.dosDevices.set(key, value);
  }
  if (options.finalPathFail === true) fake.finalPathFail = true;
  const audits = [];
  const session = createLocalEvidenceSession({
    session: { header: { cwd: OBS_WS } },
    koffi: fake,
    platform: 'win32',
  });
  const tools = createReadonlyTools({
    rootDir: OBS_WS,
    localEvidence: session,
    audit: (fields) => audits.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => options.dshHome ?? OBS_SENSITIVE,
    resolveActualPath: (pathText) => Promise.resolve(pathText),
  });
  const context = () => ({ rootDir: OBS_WS, lang: 'en', toolTimeoutMs: 30000, localEvidence: session });
  return { fake, session, tools, context, audits };
}

test('终句柄观测命中（绑定面，离线）：短名别名等价目录的 read_file/list_dir/grep 单文件均拒止正文', async () => {
  const { session, tools, context, audits } = makeObsTools();
  try {
    // 字面路径不含敏感根段——字面围栏与名称清单都不命中（这是离线装置的前提自证：
    // 退回根级观测值复用的实现在此形态会放行，红在 read_file 正文断言上）。
    const read = await tools.run('read_file', { path: `${OBS_WS}\\alias\\secret.txt` }, null, context());
    assert.equal(read.denied, true, '终句柄观测落在敏感根内 → 强制拒绝');
    assert.ok(!read.text.includes('SENSITIVE-ALIASED'), '正文不出');
    assert.equal(audits.find((row) => row.tool === 'read_file')?.reason.includes('deny=root-rejected'), true, 'root-rejected 随审计行');

    const list = await tools.run('list_dir', { path: `${OBS_WS}\\alias` }, null, context());
    assert.equal(list.denied, true);
    assert.ok(!list.text.includes('secret.txt'), '枚举结果不出');

    const grep = await tools.run('grep', { path: `${OBS_WS}\\alias\\secret.txt`, pattern: 'SENSITIVE' }, null, context());
    assert.equal(grep.denied, true);
    assert.ok(!grep.text.includes('SENSITIVE-ALIASED'));
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('终句柄观测失败（绑定面，离线）：注入 GetFinalPathNameByHandleW 失败 → path-observation-unavailable 拒止', async () => {
  // finalPathFail 使注册观测也失败（devicePath null）——围栏经名映射（dosDevices）闭合，
  // 终句柄观测失败按 path-observation-unavailable 保守拒止，正文与枚举结果不出。
  const { session, tools, context, audits } = makeObsTools({
    finalPathFail: true,
    dosDevices: [['c:', [OBS_VOLUME]]],
  });
  try {
    const read = await tools.run('read_file', { path: `${OBS_WS}\\a.txt` }, null, context());
    assert.equal(read.denied, true, '观测失败＝无法证明终对象不在敏感根内 → 保守拒止');
    assert.equal(read.isError, true);
    assert.ok(!read.text.includes('plain-observable'), '正文不出');
    const readRow = audits.find((row) => row.tool === 'read_file');
    assert.ok(readRow.reason.includes('deny=path-observation-unavailable'), '稳定码随审计行');
    assert.ok(read.text.includes('path-observation-unavailable'), '协议码原样随行（deniedDshUnverified 模板 reason 位）');

    const list = await tools.run('list_dir', { path: OBS_WS }, null, context());
    assert.equal(list.denied, true, '根枚举重观测失败同样保守拒止');
    assert.ok(!list.text.includes('a.txt'), '枚举结果不出');

    const grep = await tools.run('grep', { path: `${OBS_WS}\\a.txt`, pattern: 'plain' }, null, context());
    assert.equal(grep.denied, true, 'grep 单文件目标观测失败保守拒止');
    assert.ok(!grep.text.includes('plain-observable'));
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('grep 逐候选观测失败（绑定面，离线）：剔除并计入 skipped 说明与审计计数，围栏命中静默剔除', async () => {
  const { session, tools, context, audits } = makeObsTools();
  try {
    const result = await tools.run('grep', { path: OBS_WS, pattern: 'observable|unobservable|ALIASED', glob: '*.txt' }, null, context());
    assert.equal(result.isError, false);
    assert.ok(result.text.includes('plain-observable'), '观测在场的普通候选照常命中');
    assert.ok(!result.text.includes('unobservable-candidate'), '观测失败候选不读取（正文缺席）');
    assert.ok(!result.text.includes('SENSITIVE-ALIASED'), '围栏命中目录不进入候选（正文缺席）');
    assert.ok(
      result.text.includes('skipped:'),
      '观测失败剔除计入 skipped 说明（无法核实类别，模型可见）',
    );
    const row = audits.find((item) => item.tool === 'grep');
    assert.ok(row.reason.includes('fenceSkip='), `fenceSkip 计数可观测（reason=${row.reason}）`);
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('walkBound 目录跳过（绑定面，离线）：敏感根内目录跳过不枚举、其余正常、glob 计数可观测', async () => {
  const { session, tools, context, audits } = makeObsTools();
  try {
    // glob 遍历：alias 目录的终句柄观测命中围栏 → 跳过不枚举（其下 secret.txt 不进匹配）；
    // 普通文件 a.txt 照常匹配。fenceSkip 计数随审计行可观测。
    const glob = await tools.run('glob', { pattern: '**/*.txt', cwd: OBS_WS }, null, context());
    assert.equal(glob.isError, false);
    assert.ok(glob.text.includes('a.txt'), '普通文件照常匹配');
    assert.ok(!glob.text.includes('secret.txt'), '跳过目录下的文件不进匹配');
    const globRow = audits.find((item) => item.tool === 'glob');
    assert.ok(globRow.reason.includes('fenceSkip=1'), `目录跳过计数可观测（reason=${globRow.reason}）`);

    // list_dir（非根路径）不受影响：alias 之外的目录照常枚举。
    const list = await tools.run('list_dir', { path: OBS_WS }, null, context());
    assert.equal(list.isError, false, '根枚举观测在场（tree.devicePath 有值）照常放行');
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('再核面（绑定面，离线）：观测在场时再核通过、finalPathFail 注入后按 unavailable 失败', async () => {
  // 先正常签发（观测在场→再核通过对照），再对同一 fake 打开 finalPathFail：打开仍成功、
  // 终路径观测不可得——再核无法证明终对象不在敏感根内，按既有闭集码 unavailable 失败
  // （「再核面不可用→失效/缺证拒绝」；该码在结算侧显示面已逐码两语，不新造稳定码）。
  const { fake, session, tools, context } = makeObsTools();
  const ctx = context();
  try {
    const read = await tools.run('read_file', { path: `${OBS_WS}\\a.txt` }, null, ctx);
    assert.equal(read.isError, false);
    const token = localRefOfText(read.text);
    assert.ok(token !== undefined, '正例先签发 localRef（观测在场）');
    const control = await tools.reverifyLocalRef(ctx, token);
    assert.equal(control.ok, true, '对照：观测在场时再核通过');
    fake.finalPathFail = true;
    const verdict = await tools.reverifyLocalRef(ctx, token);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'unavailable', '观测失败→再核面不可用');
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('名映射闭合（绑定面，离线）：同卷第二盘符与 subst 形态的敏感根 NT 前缀可得、观测命中仍拒止', async () => {
  // 形态一：敏感根在第二盘符 X:（mountvol 形态，同卷）——根推导只有 c:（授权根在 c:），
  // 名映射 X: → \Device\FakeVolume 闭合围栏；字面授权路径下的对象终观测落在该围栏内
  // （反例 1 形态的注入式等价物：字面路径不含敏感段、根观测值不命中，只有终观测命中）。
  const second = makeObsTools({
    dshHome: 'X:\\sens\\home',
    sensitiveNt: `${OBS_VOLUME}\\sens\\home`,
    dosDevices: [['x:', [OBS_VOLUME]]],
  });
  try {
    const read = await second.tools.run('read_file', { path: `${OBS_WS}\\alias\\secret.txt` }, null, second.context());
    assert.equal(read.denied, true, '第二盘符围栏经名映射可得 → 终观测命中 root-rejected');
    assert.ok(!read.text.includes('SENSITIVE-ALIASED'));
  } finally {
    await second.session.dispose().catch(() => {});
  }
  // 形态二：subst（Y: → \??\c:\sub）——目标名不是 \Device\ 形态，递归换算一次得
  // \Device\FakeVolume\sub；敏感根 Y:\sens 的围栏＝\Device\FakeVolume\sub\sens。
  const substFake = new FakeKoffi();
  const aliasDir2 = dirNode('alias2', [fileNode('s.txt', Buffer.from('SUBST-SENSITIVE\n'))]);
  aliasDir2.devicePath = `${OBS_VOLUME}\\sub\\sens\\alias2`;
  const s2 = aliasDir2.children.get('s.txt');
  s2.devicePath = `${OBS_VOLUME}\\sub\\sens\\alias2\\s.txt`;
  const tree2 = dirNode('root', [fileNode('plain.txt', Buffer.from('plain\n')), aliasDir2]);
  tree2.children.get('plain.txt').devicePath = `${OBS_VOLUME}\\work\\root\\plain.txt`;
  tree2.devicePath = `${OBS_VOLUME}\\work\\root`;
  substFake.rootsByNtName.set(OBS_WS_NT.toLowerCase(), tree2);
  substFake.dosDevices.set('y:', ['\\??\\c:\\sub']);
  substFake.dosDevices.set('c:', [OBS_VOLUME]);
  const audits2 = [];
  const session2 = createLocalEvidenceSession({ session: { header: { cwd: OBS_WS } }, koffi: substFake, platform: 'win32' });
  const tools2 = createReadonlyTools({
    rootDir: OBS_WS,
    localEvidence: session2,
    audit: (fields) => audits2.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => 'Y:\\sens',
    resolveActualPath: (pathText) => Promise.resolve(pathText),
  });
  try {
    const read = await tools2.run('read_file', { path: `${OBS_WS}\\alias2\\s.txt` }, null, { rootDir: OBS_WS, lang: 'en', toolTimeoutMs: 30000, localEvidence: session2 });
    assert.equal(read.denied, true, 'subst 形态递归换算闭合 → 终观测命中 root-rejected');
    assert.ok(!read.text.includes('SUBST-SENSITIVE'));
  } finally {
    await session2.dispose().catch(() => {});
  }
});

/**
 * 终柄敏感名离线装置：字面路径全干净（link／data.txt／cfg／plain.txt 无敏感名、不在敏感根
 * 围栏内），但 link 目录与 cfg 文件的终句柄观测值落在 `\…\linked\.ssh` 敏感名上——经
 * junction／重解析落到敏感名的注入等价物。只有终柄路径并列过通用敏感名清单才会拒止。
 * @param {object} [options] - rootNt 改写根观测（根级命中用例）。
 * @returns {object} 装置（session/tools/context/audits/tree）。
 */
function nameObsTools(options = {}) {
  const fake = new FakeKoffi();
  const linkDir = dirNode('link', [fileNode('data.txt', Buffer.from('NAME-LINKED-SECRET\n'))]);
  linkDir.devicePath = `${OBS_VOLUME}\\work\\root\\linked\\.ssh`;
  const data = linkDir.children.get('data.txt');
  data.devicePath = `${OBS_VOLUME}\\work\\root\\linked\\.ssh\\data.txt`;
  const cfg = fileNode('cfg', Buffer.from('CANDIDATE-NAME-SECRET\n'));
  cfg.devicePath = `${OBS_VOLUME}\\work\\root\\linked\\.ssh\\cfg`;
  const tree = dirNode('root', [fileNode('plain.txt', Buffer.from('plain-ok\n')), cfg, linkDir]);
  tree.children.get('plain.txt').devicePath = `${OBS_VOLUME}\\work\\root\\plain.txt`;
  tree.devicePath = options.rootNt ?? `${OBS_VOLUME}\\work\\root`;
  fake.rootsByNtName.set(OBS_WS_NT.toLowerCase(), tree);
  const audits = [];
  const session = createLocalEvidenceSession({
    session: { header: { cwd: OBS_WS } },
    koffi: fake,
    platform: 'win32',
  });
  const tools = createReadonlyTools({
    rootDir: OBS_WS,
    localEvidence: session,
    audit: (fields) => audits.push(fields),
    timeoutMs: 30000,
    dshHomeOf: () => OBS_SENSITIVE,
    resolveActualPath: (pathText) => Promise.resolve(pathText),
  });
  const context = () => ({ rootDir: OBS_WS, lang: 'en', toolTimeoutMs: 30000, localEvidence: session });
  return { fake, session, tools, context, audits, tree };
}

test('终柄观测命中通用敏感名（终柄敏感名，绑定面离线）：四工具与逐候选不再经 junction 逃逸', async () => {
  const { session, tools, context, audits } = nameObsTools();
  try {
    // read：观测最终路径含 .ssh 段 → 与字面命中同一稳定拒绝（类别随审计行 deny= 随行）。
    const read = await tools.run('read_file', { path: `${OBS_WS}\\link\\data.txt` }, null, context());
    assert.equal(read.denied, true, '观测最终路径命中敏感名 → 拒止（字面判定不命中的逃逸形态）');
    assert.ok(read.text.includes('directory .ssh'), '名称清单 reason 随拒止文案随行（与字面命中同码）');
    assert.ok(!read.text.includes('NAME-LINKED-SECRET'), '正文不出');
    const readRow = audits.find((item) => item.tool === 'read_file');
    assert.ok(readRow.reason.includes('deny=directory .ssh'), '类别随审计行（deny=directory .ssh）');

    // list：目标目录的观测最终路径命中敏感名 → 拒止；根自身（观测干净）不受影响。
    const list = await tools.run('list_dir', { path: `${OBS_WS}\\link` }, null, context());
    assert.equal(list.denied, true);
    assert.ok(list.text.includes('directory .ssh'), 'list 同口径（reason 随文案）');
    const rootList = await tools.run('list_dir', { path: OBS_WS }, null, context());
    assert.equal(rootList.isError, false, '根观测干净 → 根枚举照常（普通授权读取不回归）');

    // grep 单文件目标：观测最终路径命中敏感名 → 稳定拒绝。
    const grep = await tools.run('grep', { path: `${OBS_WS}\\cfg`, pattern: 'CANDIDATE' }, null, context());
    assert.equal(grep.denied, true, 'grep 单文件目标同样拒止');
    assert.ok(grep.text.includes('directory .ssh'), 'grep 同口径（reason 随文案）');
    assert.ok(!grep.text.includes('CANDIDATE-NAME-SECRET'));

    // grep 目录遍历：敏感名目录（link）整目录跳过；根下候选 cfg 的观测命中敏感名 →
    // 静默剔除（不中断其余候选）；普通文件照常命中。
    const dirGrep = await tools.run('grep', { path: OBS_WS, pattern: 'plain-ok|NAME-LINKED|CANDIDATE', glob: '*' }, null, context());
    assert.equal(dirGrep.isError, false);
    assert.ok(dirGrep.text.includes('plain-ok'), '普通文件照常命中');
    assert.ok(!dirGrep.text.includes('NAME-LINKED-SECRET'), '敏感名目录下的文件不读取');
    assert.ok(!dirGrep.text.includes('CANDIDATE-NAME-SECRET'), '逐候选观测命中敏感名静默剔除');

    // glob 遍历：link 目录跳过不枚举；名称跳过不计入围栏计数（fenceSkip 保持 0——
    // 与围栏命中分属两形态，计数口径不混）。
    const glob = await tools.run('glob', { pattern: '**/*', cwd: OBS_WS }, null, context());
    assert.ok(glob.text.includes('plain.txt'), '普通文件照常匹配');
    assert.ok(!glob.text.includes('data.txt'), '敏感名目录下的文件不进匹配');
    const globRow = audits.find((item) => item.tool === 'glob');
    assert.ok(!globRow.reason.includes('fenceSkip=1'), '名称跳过不冒充围栏计数');
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('再核面观测命中敏感名（终柄敏感名，绑定面离线）：复用既有闭集码 fence-rejected 失效', async () => {
  const { session, tools, context, tree } = nameObsTools();
  const ctx = context();
  try {
    const read = await tools.run('read_file', { path: `${OBS_WS}\\plain.txt` }, null, ctx);
    assert.equal(read.isError, false);
    const token = localRefOfText(read.text);
    assert.ok(token !== undefined, '正例先签发（观测干净）');
    const control = await tools.reverifyLocalRef(ctx, token);
    assert.equal(control.ok, true, '对照：观测干净时再核通过');
    // 目标被替换为经 junction 落到敏感名的对象：重开观测命中 .ssh → 再核按既有
    // 闭集码 fence-rejected 失效（不新造稳定码），不回退读内容。
    tree.children.get('plain.txt').devicePath = `${OBS_VOLUME}\\work\\root\\linked\\.ssh\\plain.txt`;
    const verdict = await tools.reverifyLocalRef(ctx, token);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'fence-rejected', '观测命中敏感名 → 复用 fence-rejected（闭集码）');
  } finally {
    await session.dispose().catch(() => {});
  }
});

test('根登记实际路径命中敏感名（终柄敏感名，绑定面离线）：整根 root-rejected', async () => {
  // 授权根的字面路径干净（resolveActual 恒等），但根句柄观测落在 `\…\.ssh` 敏感名上
  // （整根经 junction 指向敏感目录的注入等价物）→ computeRootFence 名称命中 → 该根
  // root-rejected，根下普通文件的读取同样拒绝（不以「根换了别名」放行整根）。
  const { session, tools, context, audits } = nameObsTools({ rootNt: `${OBS_VOLUME}\\work\\root2\\.ssh` });
  try {
    const read = await tools.run('read_file', { path: `${OBS_WS}\\plain.txt` }, null, context());
    assert.equal(read.denied, true, '根观测命中敏感名 → 整根 root-rejected');
    assert.ok(!read.text.includes('plain-ok'), '正文不出');
    const readRow = audits.find((item) => item.tool === 'read_file');
    assert.ok(readRow.reason.includes('deny=root-rejected'), `root-rejected 随审计行（reason=${readRow.reason}）`);
  } finally {
    await session.dispose().catch(() => {});
  }
});
