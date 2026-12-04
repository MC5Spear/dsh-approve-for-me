/**
 * 文档检查器按当前 schema、客户端写路径和运行时记录存储核对事实。
 * 用真实两语资料的临时副本种错；不修改仓库文档，也不把旧机制作为通过条件。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkPackageContents, checkReferenceTables, checkTraceDefaults, compatMappingEditable,
  configFieldFacts, dedicatedControlsEditable, main, parseClientFields, traceStoreFacts,
} from '../tools/check-docs.mjs';
import { Config, normalizeConfig, RETIRED_FIELDS } from '../lib/config.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const facts = configFieldFacts().fields;
const names = ['docs/user-reference.md', 'docs/user-reference.en.md'];
const sources = new Map(names.map((name) => [name, readFileSync(path.join(ROOT, name), 'utf8')]));

function makeRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsafm-checkdocs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'docs'));
  return root;
}

function checkPair(t, transform = (text) => text) {
  const root = makeRoot(t);
  for (const [name, source] of sources) writeFileSync(path.join(root, name), transform(source, name));
  return checkReferenceTables(root, facts);
}

/** 改指定数据行的单元格；不依赖表格总行数或章节顺序。 */
function changeRow(text, key, mutate) {
  let hits = 0;
  const changed = text.split('\n').map((line) => {
    if (!line.startsWith(`| \`${key}\` |`)) return line;
    hits += 1;
    const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim());
    return mutate(cells);
  }).join('\n');
  assert.equal(hits, 1, `反例必须恰改一行：${key}`);
  return changed;
}
const setCell = (text, key, column, value) => changeRow(text, key, (cells) => {
  cells[column] = value;
  return `| ${cells.join(' | ')} |`;
});
const expectIssue = (issues, key, message) => assert.ok(
  issues.some((issue) => issue.problem.includes(key) && issue.problem.includes(message)),
  `应检出 ${key} / ${message}，实际：${JSON.stringify(issues)}`,
);

test('配置事实与 schema 生效叶、完整生效默认逐项一致，退役占位不冒充字段', () => {
  const leavesOf = (value, prefix, out) => {
    for (const [key, child] of Object.entries(value)) {
      const at = prefix ? `${prefix}.${key}` : key;
      if (child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length > 0) leavesOf(child, at, out);
      else out.push(at);
    }
    return out;
  };
  // 两份独立锚点：运行时完整生效默认的叶路径；schema 树剔除退役登记后的叶路径。
  // 整节退役在 schema 里只留 any 中间节点，其下没有生效叶。
  const retired = Object.keys(RETIRED_FIELDS);
  const schemaLive = [];
  const walkSchema = (node, prefix) => {
    for (const [key, sub] of Object.entries(node.dict ?? {})) {
      const at = prefix ? `${prefix}.${key}` : key;
      if (retired.includes(at)) continue;
      if (sub.type === 'any' && retired.some((path) => path.startsWith(`${at}.`))) continue;
      if (sub.type === 'object') walkSchema(sub, at);
      else schemaLive.push(at);
    }
  };
  walkSchema(Config, '');
  assert.deepEqual([...facts.keys()].sort(), leavesOf(normalizeConfig({}), '', []).sort());
  assert.deepEqual([...facts.keys()].sort(), schemaLive.sort());
  assert.ok(retired.length > 0);
  for (const key of retired) assert.equal(facts.has(key), false, key);
  for (const key of facts.keys()) assert.equal(retired.some((path) => path.startsWith(`${key}.`)), false, key);
  assert.equal(facts.get('reviewer.temperature').default, undefined);
  assert.deepEqual(facts.get('reviewer.temperature').numericRange, [0, 2]);
  assert.equal(facts.get('reviewer.temperature').integer, false);
  assert.deepEqual(facts.get('reviewer.timeoutMs').numericRange, [0, 2147483647]);
  assert.deepEqual(facts.get('reviewer.maxTokens').numericRange, [0, Number.MAX_SAFE_INTEGER]);
  assert.equal(facts.get('migration.dataSendingAccepted').max, 128);
  assert.equal(facts.get('reviewer.temperature').effective, 'A');
  assert.equal(facts.get('reviewer.byParentModel').effective, 'A');
  assert.equal(facts.get('context.redactPatterns').effective, 'C');
});

test('客户端入口必须来自当前FIELDS、真实专用控件与保存路径，普通字典提及不算', () => {
  const client = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  const paths = parseClientFields(client);
  assert.ok(paths.includes('reviewer.temperature'));
  assert.ok(paths.includes('ui.trace.maxBytes'));
  assert.equal(paths.includes('reviewer.toolTimeoutMs'), false);
  assert.deepEqual(parseClientFields('const unrelated = [{section: "x", path: ["fake"]}];'), []);
  assert.deepEqual([...dedicatedControlsEditable(client)].sort(), [
    'concurrency.models', 'reviewer.model', 'reviewer.parentModelRules', 'trigger.presets',
  ]);
  assert.deepEqual(compatMappingEditable(client), ['reviewer.byParentModel']);
  assert.deepEqual(compatMappingEditable('// reviewer.byParentModel'), []);
  assert.equal(dedicatedControlsEditable(client.replace('path: CONCURRENCY_MODELS_PATH, value: persistable', 'path: removedPath, value: persistable')).includes('concurrency.models'), false);
  assert.equal(dedicatedControlsEditable(client.replace('concurrencyModels: concurrencyModelsRow', 'concurrencyModels: removedRow')).includes('concurrency.models'), false);
  assert.deepEqual(compatMappingEditable(client.replace('path: LEGACY_PATH, value: projection.legacy', 'path: removedPath, value: projection.legacy')), []);
});

test('当前两语完整五列表不误报；JSON默认空白和联合类型转义可等义表达', (t) => {
  assert.deepEqual(checkPair(t), []);
  const equivalent = checkPair(t, (text) => setCell(setCell(text, 'trigger.presets', 2, '`[ "auto-approve" ]`'), 'reviewer.model', 1, '`string \\| object`'));
  assert.deepEqual(equivalent, []);
});

test('每一个当前字段都检查类型和默认，缺失、退役、重复字段均失败', (t) => {
  for (const key of facts.keys()) {
    expectIssue(checkPair(t, (text) => setCell(text, key, 1, 'wrong-type')), key, '类型列');
    expectIssue(checkPair(t, (text) => setCell(text, key, 2, '`"wrong-default"`')), key, '默认值');
  }
  expectIssue(checkPair(t, (text) => changeRow(text, 'reviewer.maxTokens', () => '')), 'reviewer.maxTokens', '缺少字段');
  expectIssue(checkPair(t, (text) => changeRow(text, 'reviewer.timeoutMs', (cells) => `| ${cells.join(' | ')} |\n| \`reviewer.toolTimeoutMs\` | integer | \`5000\` | 毫秒，0立即到点 | 保存 |`)), 'reviewer.toolTimeoutMs', '不是实现中的配置键');
  // 退役键若被种回两语参考表，每份文档都必须各自报出，不能只在一份里检出。
  for (const key of Object.keys(RETIRED_FIELDS)) {
    const issues = checkPair(t, (text) => changeRow(text, 'mode', (cells) => `| ${cells.join(' | ')} |\n| \`${key}\` | array | \`[]\` | 任意非空清单 | 重载 |`));
    for (const name of names) expectIssue(issues.filter((issue) => issue.file === name), key, '不是实现中的配置键');
  }
  expectIssue(checkPair(t, (text) => changeRow(text, 'mode', (cells) => `| ${cells.join(' | ')} |\n| ${cells.join(' | ')} |`)), 'mode', '重复出现');
});

test('枚举全部值及非法附加值、默认温度缺席、范围上下界和单位均可检出', (t) => {
  for (const key of ['mode', 'language.ui', 'ui.trace.capture']) {
    const values = facts.get(key).enumValues;
    expectIssue(checkPair(t, (text) => setCell(text, key, 3, values.slice(1).join(' / '))), key, '允许值集合');
    expectIssue(checkPair(t, (text) => setCell(text, key, 3, `${values.join(' / ')} / illegal`)), key, '允许值集合');
  }
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.temperature', 2, '')), 'reviewer.temperature', '默认值');
  for (const range of ['[1,2]，0有效', '[0,3]，0有效']) {
    expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.temperature', 3, range)), 'reviewer.temperature', '范围');
  }
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '毫秒 10–2147483647，0立即超时')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '毫秒 0–9007199254740991，0立即超时')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => text.replaceAll('9007199254740991', '9007199254740990')), 'reviewer.maxTokens', '范围');
  expectIssue(checkPair(t, (text) => text.replaceAll('0–2147483647', '1–2147483647')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '0立即超时')), 'reviewer.timeoutMs', '单位');
  expectIssue(checkPair(t, (text) => setCell(text, 'ui.trace.maxBytes', 3, '0不裁剪')), 'ui.trace.maxBytes', '单位');
  expectIssue(checkPair(t, (text) => setCell(text, 'migration.dataSendingAccepted', 3, '最多127字符')), 'migration.dataSendingAccepted', '长度上限');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.parentModelRules', 3, '任意非空规则行')), 'reviewer.parentModelRules', '容量');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.byParentModel', 3, '任意非空旧字典')), 'reviewer.byParentModel', '容量');
  expectIssue(checkPair(t, (text) => setCell(text, 'context.redactPatterns', 3, '最多 64 条、每条 256 字符')), 'context.redactPatterns', '容量');
  expectIssue(checkPair(t, (text) => setCell(text, 'concurrency.models', 3, '最多 31 行')), 'concurrency.models', '容量');
  expectIssue(checkPair(t, (text) => setCell(text, 'context.redactPatterns', 2, 'Five bundled rules')), 'context.redactPatterns', '默认值');
});

test('两语枚举闭集不漏裸逗号附加值，不把大小写错误当合法值，也允许正常解释', (t) => {
  for (const range of ['rules, off, illegal', 'rules，off，illegal', 'rules、off、illegal', 'RULES / OFF', 'Rules, off', 'rules, off, RULES', '`RULES` / `off`', '`rules` / `off` / `illegal`', '`rules`', 'rules']) {
    const issues = checkPair(t, (text) => setCell(text, 'mode', 3, range));
    for (const name of names) expectIssue(issues.filter((issue) => issue.file === name), 'mode', '允许值集合');
  }
  for (const first of ['`rules`', 'rules']) {
    assert.deepEqual(checkPair(t, (text, name) => setCell(text, 'mode', 3, name.endsWith('.en.md')
      ? `${first}; off leaves handling to the host`
      : `${first}；off不接管`)), []);
  }
  assert.deepEqual(checkPair(t, (text, name) => setCell(text, 'mode', 3, name.endsWith('.en.md')
    ? 'rules, off; off leaves handling to the host'
    : 'rules、off；后者不接管')), []);
  assert.deepEqual(checkPair(t, (text, name) => {
    if (!name.endsWith('.en.md')) return text;
    const changed = text.replace('All notifies allows, denials, timeout, failure;', '`all` notifies allows, denials, timeout, failure;');
    assert.notEqual(changed, text, '等义排版正例须真实改变 ui.inject 的首词');
    return changed;
  }), []);
  // 当前英文使用 "Auto follows host"、"All notifies..."、"Off keeps..." 等普通句首。
  assert.deepEqual(checkPair(t), []);
});

test('真实保存/重载及无控件说明不因五列格式被忽略', (t) => {
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 4, 'Reload; no page control')), 'reviewer.timeoutMs', '生效列');
  expectIssue(checkPair(t, (text) => setCell(text, 'audit.enabled', 4, 'Save')), 'audit.enabled', '生效列');
  expectIssue(checkPair(t, (text) => setCell(text, 'audit.enabled', 4, 'Reload')), 'audit.enabled', '无页面控件');
});

test('旧八列仍按事实核对，新增可选列不能变成绕过入口', (t) => {
  const eight = (text) => text.split('\n').map((line) => {
    if (/^\| (?:字段|Field) \|/u.test(line)) return '| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |';
    if (line === '| --- | --- | --- | --- | --- |') return '| --- | --- | --- | --- | --- | --- | --- | --- |';
    if (!line.startsWith('| `')) return line;
    const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim());
    const key = cells[0].replaceAll('`', '');
    const fact = facts.get(key);
    if (!fact) return line;
    cells.splice(4, 0, fact.unit === 'ms' ? 'ms' : fact.unit === 'bytes' ? 'bytes' : '—', '0见说明', fact.page ? 'Yes' : 'No');
    return `| ${cells.join(' | ')} |`;
  }).join('\n');
  assert.deepEqual(checkPair(t, eight), []);
  expectIssue(checkPair(t, (text) => setCell(eight(text), 'reviewer.timeoutMs', 4, 's')), 'reviewer.timeoutMs', '单位');
  expectIssue(checkPair(t, (text) => setCell(eight(text), 'mode', 6, 'No')), 'mode', '设置页列');
  expectIssue(checkPair(t, (text) => setCell(eight(text), 'enabled', 5, '')), 'enabled', '零值或空值列');
});

test('当前runtime默认/闭集独立核对，不强制旧轮转200/800/50', () => {
  const trace = traceStoreFacts();
  assert.equal(trace.diskKeepSessions, 0);
  assert.equal(trace.diskMaxBytes, 0);
  assert.deepEqual(checkTraceDefaults(facts), []);
  for (const key of ['capture', 'maxRecords', 'diskKeepSessions', 'diskMaxBytes']) {
    assert.ok(checkTraceDefaults(facts, { ...trace, [key]: 'wrong' }).some((issue) => issue.problem.includes(key)));
  }
  assert.ok(checkTraceDefaults(facts, { ...trace, captures: ['summary'] }).some((issue) => issue.problem.includes('采集档')));
});

/** 按真实分发清单复制包，无 npm/网络/实例；核对的是解包模式和CLI退出码。 */
function packageFixture(t) {
  const root = makeRoot(t);
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const entry of [...pkg.files, 'package.json']) cpSync(path.join(ROOT, entry), path.join(root, entry), { recursive: true });
  return root;
}

test('真实包副本事实正确可过；当前runtime/core事实源漂移和包内字段错误必须失败', (t) => {
  const good = packageFixture(t);
  assert.deepEqual(checkPackageContents(good, ROOT), []);
  for (const rel of ['lib/core/constants.js', 'lib/runtime/runtime.js', 'lib/runtime/trace-store.js', 'client.js']) {
    const fixture = packageFixture(t);
    writeFileSync(path.join(fixture, rel), '// drifted\n');
    assert.ok(checkPackageContents(fixture, ROOT).some((issue) => issue.file === rel && issue.problem.includes('与仓库源码不一致')));
  }
  const bad = packageFixture(t);
  const target = path.join(bad, names[0]);
  writeFileSync(target, setCell(readFileSync(target, 'utf8'), 'reviewer.timeoutMs', 2, '`1`'));
  expectIssue(checkPackageContents(bad, ROOT), 'reviewer.timeoutMs', '默认值');
  assert.equal(main(['node', 'check-docs', '--package', good]), 0);
  assert.equal(main(['node', 'check-docs', '--package', bad]), 1);
  assert.equal(main(['node', 'check-docs', '--bogus']), 2);
});
