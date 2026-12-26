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
  checkPackageContents, checkReferenceTables, checkTraceDefaults, checkVersionIdentity, compatMappingEditable,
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
/** needle 在 text 中出现的次数。 */
const occurrences = (text, needle) => text.split(needle).length - 1;
/** 删掉第 index 处（从 0 起）出现的 needle，其余原样保留；不足时断言失败。 */
function removeNth(text, needle, index) {
  let at = -1;
  for (let i = 0; i <= index; i++) {
    at = text.indexOf(needle, at + 1);
    assert.ok(at >= 0, `"${needle}" 至少出现 ${index + 1} 次`);
  }
  return text.slice(0, at) + text.slice(at + needle.length);
}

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
  // 0.3.0 线退役的温度、回复上限、旧字典与迁移状态不再是生效字段。
  for (const key of ['reviewer.temperature', 'reviewer.maxTokens', 'reviewer.byParentModel', 'migration.dataSendingAccepted']) assert.equal(facts.has(key), false, key);
  // 生效数值字段按 schema 与写入校验给出整数性和范围：毫秒字段上限 2^31-1，计数字段到安全整数上界。
  assert.equal(facts.get('reviewer.timeoutMs').integer, true);
  assert.deepEqual(facts.get('reviewer.timeoutMs').numericRange, [0, 2147483647]);
  assert.equal(facts.get('reviewer.timeoutMs').boundClass, 'T');
  assert.equal(facts.get('concurrency.max').schemaType, 'any');
  assert.equal(facts.get('concurrency.max').numericRange, null, '留空不限或正整数：不再是连续数值区间，范围由文档说明与写入校验约束');
  assert.equal(facts.get('ui.trace.diskKeepSessions').default, '', '磁盘保留默认留空（不限）');
  assert.equal(facts.get('ui.trace.diskMaxBytes').unit, 'bytes');
  // 默认审查模型有真实页面控件（基本设置）并走保存路径，生效档是 A 而不是「仅宿主热更新」。
  assert.equal(facts.get('reviewer.model').default, '');
  assert.equal(facts.get('reviewer.model').page, true);
  assert.equal(facts.get('reviewer.model').effective, 'A');
  assert.equal(facts.get('context.redactPatterns').effective, 'C');
});

test('客户端入口必须来自当前FIELDS、经分组渲染的真实专用控件与保存路径，普通字典提及不算', () => {
  const client = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  const paths = parseClientFields(client);
  assert.ok(paths.includes('reviewer.timeoutMs'));
  assert.ok(paths.includes('ui.trace.diskKeepSessions'));
  assert.equal(paths.includes('ui.trace.diskMaxBytes'), false, 'diskMaxBytes 是宿主热更新，没有设置页控件');
  // 退役字段与专用控件都不在 FIELDS 普通行里。
  assert.equal(paths.includes('reviewer.toolTimeoutMs'), false);
  assert.equal(paths.includes('reviewer.model'), false);
  assert.deepEqual(parseClientFields('const unrelated = [{section: "x", path: ["fake"]}];'), []);
  // 五个专用控件都经 GROUPS 的 special 项与 specialOf[item.special]() 渲染，并进入保存计划。
  const all = ['concurrency.models', 'concurrency.perTask', 'reviewer.model', 'reviewer.parentModelRules', 'trigger.presets'];
  const editableOf = (source) => [...dedicatedControlsEditable(source)].sort();
  assert.deepEqual(editableOf(client), all);
  // 旧字典行的兼容入口已退役：源码里即使保留写入形态，也没有可编辑入口。
  assert.deepEqual(compatMappingEditable(client), []);
  assert.deepEqual(compatMappingEditable('ops.push({ op: "set", path: ["reviewer", "byParentModel"], value: x })'), []);
  // 分组挂载被移除：specialOf 表里不再有该行，或 GROUPS 里没有该项。
  for (const [key, needle] of [
    ['reviewer.model', 'model: modelRow'],
    ['trigger.presets', 'presets: presetsRow'],
    ['reviewer.parentModelRules', 'map: mapRow'],
    ['concurrency.models', 'concurrencyModels: concurrencyModelsRow'],
    ['concurrency.perTask', 'taskConcurrency: taskConcurrencyRow'],
  ]) {
    assert.equal(occurrences(client, needle), 1, needle);
    assert.deepEqual(editableOf(client.replace(needle, 'removed')), all.filter((name) => name !== key), needle);
  }
  for (const [key, special] of [['reviewer.model', 'model'], ['trigger.presets', 'presets'], ['reviewer.parentModelRules', 'map'], ['concurrency.models', 'concurrencyModels'], ['concurrency.perTask', 'taskConcurrency']]) {
    // 分组项可带额外折叠属性（如 fold）；只数 `special: "<名>"` 挂载，删掉该分组项即让对应控件不可编辑。
    const mount = new RegExp(`\\{ special: "${special}"[^}]*\\}`, 'u');
    assert.equal(occurrences(client, `special: "${special}"`), 1, special);
    assert.deepEqual(editableOf(client.replace(mount, '{ path: ["gone"] }')), all.filter((name) => name !== key), special);
  }
  // 行内 path 被删：扫描不得越过本行的 fieldShell 借用别处的同一路径（第二处是 modelRow 自己的 path）。
  assert.equal(occurrences(client, 'path: ["reviewer", "model"],'), 2);
  assert.equal(editableOf(removeNth(client, 'path: ["reviewer", "model"],', 1)).includes('reviewer.model'), false);
  assert.equal(editableOf(client.replace('path: RULES_PATH,', 'path: removedPath,')).includes('reviewer.parentModelRules'), false);
  assert.equal(editableOf(client.replace('path: CONCURRENCY_MODELS_PATH,', 'path: removedPath,')).includes('concurrency.models'), false);
  assert.equal(editableOf(client.replace('path: PER_TASK_PATH,', 'path: removedPath,')).includes('concurrency.perTask'), false);
  // 保存路径被删：SPECIAL_PLAN 条目、映射表写入口与两表共用的 spec.path 写出各自只使对应控件失效。
  assert.equal(editableOf(client.replace('{ path: ["reviewer", "model"], toValue:', '{ toValue:')).includes('reviewer.model'), false);
  assert.equal(editableOf(client.replace('{ path: ["trigger", "presets"], toValue:', '{ toValue:')).includes('trigger.presets'), false);
  assert.deepEqual(editableOf(client.replace('path: CONCURRENCY_MODELS_PATH, value: persistable', 'path: removedPath, value: persistable')), all.filter((name) => name !== 'concurrency.models'));
  assert.deepEqual(editableOf(client.replace('path: RULES_PATH, value: projection.rules', 'path: removedPath, value: projection.rules')), all.filter((name) => name !== 'reviewer.parentModelRules'));
  assert.equal(editableOf(client.replace('path: ["concurrency", "perTask"], value: nextPerTask', 'path: removedPath, value: nextPerTask')).includes('concurrency.perTask'), false);
  assert.equal(editableOf(client.replace('ops.push({ op: "unset", path: ["concurrency", "perTask"] })', 'ops.push({ op: "unset", path: "x" })')).includes('concurrency.perTask'), false);
  assert.equal(editableOf(client.replace('const PER_TASK_PATH = ["concurrency", "perTask"];', 'const PER_TASK_PATH = ["concurrency", "other"];')).includes('concurrency.perTask'), false);
  assert.deepEqual(editableOf(client.replace('ops.push({ op: "set", path: spec.path, value: nextValue })', 'ops.push({ op: "set", path: "x", value: nextValue })')), ['concurrency.models', 'concurrency.perTask', 'reviewer.parentModelRules']);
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
  expectIssue(checkPair(t, (text) => changeRow(text, 'concurrency.perTask', () => '')), 'concurrency.perTask', '缺少字段');
  expectIssue(checkPair(t, (text) => changeRow(text, 'reviewer.timeoutMs', (cells) => `| ${cells.join(' | ')} |\n| \`reviewer.toolTimeoutMs\` | integer | \`5000\` | 毫秒，0立即到点 | 保存 |`)), 'reviewer.toolTimeoutMs', '不是实现中的配置键');
  // 退役键若被种回两语参考表，每份文档都必须各自报出，不能只在一份里检出。
  for (const key of Object.keys(RETIRED_FIELDS)) {
    const issues = checkPair(t, (text) => changeRow(text, 'mode', (cells) => `| ${cells.join(' | ')} |\n| \`${key}\` | array | \`[]\` | 任意非空清单 | 重载 |`));
    for (const name of names) expectIssue(issues.filter((issue) => issue.file === name), key, '不是实现中的配置键');
  }
  expectIssue(checkPair(t, (text) => changeRow(text, 'mode', (cells) => `| ${cells.join(' | ')} |\n| ${cells.join(' | ')} |`)), 'mode', '重复出现');
});

test('枚举全部值及非法附加值、数组默认空白、范围上下界和单位均可检出', (t) => {
  for (const key of ['mode', 'language.ui', 'ui.trace.capture']) {
    const values = facts.get(key).enumValues;
    expectIssue(checkPair(t, (text) => setCell(text, key, 3, values.slice(1).join(' / '))), key, '允许值集合');
    expectIssue(checkPair(t, (text) => setCell(text, key, 3, `${values.join(' / ')} / illegal`)), key, '允许值集合');
  }
  expectIssue(checkPair(t, (text) => setCell(text, 'trigger.presets', 2, '')), 'trigger.presets', '默认值');
  // 计数字段的范围继承自表格前言（0–9007199254740991）：行内写成别的区间即报范围不符。
  for (const range of ['[1,2]，0不提供名额', '[0,9007199254740990]，0不提供名额']) {
    expectIssue(checkPair(t, (text) => setCell(text, 'concurrency.perTask', 3, range)), 'concurrency.perTask', '范围');
  }
  // concurrency.max 留空不限或正整数，不再是连续数值区间；其文档范围由写入校验与说明约束，不被当成数字区间核对。
  assert.deepEqual(checkPair(t, (text) => setCell(text, 'concurrency.max', 3, '全局同时审查上限；空串表示不限；正整数不小于 1；`0` 非法（显示配置错误，不按不限处理）')), []);
  assert.equal(facts.get('concurrency.max').numericRange, null);
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '毫秒 10–2147483647，0立即超时')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '毫秒 0–9007199254740991，0立即超时')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => text.replaceAll('9007199254740991', '9007199254740990')), 'concurrency.perTask', '范围');
  expectIssue(checkPair(t, (text) => text.replaceAll('0–2147483647', '1–2147483647')), 'reviewer.timeoutMs', '范围');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.timeoutMs', 3, '0立即超时')), 'reviewer.timeoutMs', '单位');
  expectIssue(checkPair(t, (text) => setCell(text, 'ui.trace.diskMaxBytes', 3, '0不裁剪')), 'ui.trace.diskMaxBytes', '单位');
  expectIssue(checkPair(t, (text) => setCell(text, 'reviewer.parentModelRules', 3, '任意非空规则行')), 'reviewer.parentModelRules', '容量');
  expectIssue(checkPair(t, (text) => setCell(text, 'trigger.presets', 3, '任意非空清单')), 'trigger.presets', '容量');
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
    const changed = text.replace('`all` reports', 'all reports');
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
  assert.equal(trace.diskKeepSessions, '', '磁盘保留默认留空不限');
  assert.equal(trace.diskMaxBytes, '', '磁盘字节上限默认留空不限');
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

test('宿主对等依赖漏标可选时，即使不检查锁文件也能检出', (t) => {
  const root = packageFixture(t);
  const file = path.join(root, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  delete pkg.peerDependenciesMeta['@deepseek-ai/cordis'];
  writeFileSync(file, JSON.stringify(pkg));
  expectIssue(checkVersionIdentity(root, { skipLock: true }), '@deepseek-ai/cordis', 'peerDependenciesMeta');
});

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
