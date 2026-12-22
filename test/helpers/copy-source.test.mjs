/**
 * `test/helpers/copy-source.mjs` 的自检：从需求文档按结构取原句，结构坏了要报错。
 *
 * 这里不锁任何界面文案的措辞（那是各功能测试的原稿比对），只验证解析器按「小节 + 行条件 + 语言」
 * 取到的原句与需求文档里写的一致，且表行缺失、句子缺失时抛出错误而不是静默跳过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CopySourceError, REQUIREMENTS_URL, copyLine, copyLines, copyMismatches, copyRowCounts, copyRowOf, linesOf, parseRequirements, placeholdersOf,
} from './copy-source.mjs';

test('copy-source：按小节与行条件取到的引文逐字出现在需求原文里', () => {
  const markdown = readFileSync(REQUIREMENTS_URL, 'utf8');
  // §6.4 已收为一张三栏总表；旧 §6.4.1–§6.4.7 分表不再存在。
  assert.equal(copyRowCounts['6.4'], 12, '§6.4 总表应有 12 行');
  for (const section of ['6.4.1', '6.4.2', '6.4.3', '6.4.4', '6.4.5', '6.4.6', '6.4.7']) {
    assert.equal(Object.hasOwn(copyRowCounts, section), false, `旧分表 §${section} 不应再有文案表`);
  }
  // §6.4 子代理开关行：`<br>` 拆成中英各 2 句，逐句取自文档且拼接同序。
  const deferred = copyRowOf('6.4', '子代理开关名称与说明');
  assert.equal(deferred.zh.length, 2);
  assert.equal(deferred.en.length, 2);
  assert.deepEqual(copyLines('6.4', '子代理开关名称与说明', 'zh'), deferred.zh);
  for (const line of deferred.zh) assert.ok(markdown.includes(line), `中文原句应逐字出现在文档里：${line}`);
  for (const line of deferred.en) assert.ok(markdown.includes(line), `英文原句应逐字出现在文档里：${line}`);
  // 句序号取句与整组取行一致；转义竖线还原为原文里的竖线。
  assert.equal(copyLine('6.4', '子代理开关名称与说明', 'zh', 1), deferred.zh[1]);
  assert.equal(linesOf(deferred, 'en', 1), deferred.en[1]);
  // §6.4 审查记录结果徽章行：同格内以「 / 」并列徽章名，中英各一条。
  const badges = copyRowOf('6.4', '审查记录结果徽章');
  assert.equal(badges.zh.length, 1);
  assert.equal(badges.en.length, 1);
  for (const line of [...badges.zh, ...badges.en]) assert.ok(markdown.includes(line), `徽章原句应逐字出现在文档里：${line}`);
  const denied = copyRowOf('6.4', '危险拒绝安全约束句');
  assert.equal(denied.zh.length, 1);
  assert.equal(denied.en.length, 1);
  for (const line of [...denied.zh, ...denied.en]) assert.ok(markdown.includes(line));
});

test('copy-source：表行或句子缺失、小节不存在时抛错（测试红灯，不跳过）', () => {
  assert.throws(() => copyRowOf('6.4', '这一行不存在'), CopySourceError);
  assert.throws(() => copyRowOf('9.9.9', '模型拒绝'), CopySourceError);
  assert.throws(() => linesOf({ key: 'k', zh: ['只有一句'], en: [] }, 'en', 0), CopySourceError);
  // 解析入口可接自备文本：缺行、改坏表头都会从结果里反映出来。
  const broken = parseRequirements('# 6.4 示例\n\n| 位置及条件 | 中文 | English |\n| --- | --- | --- |\n| 行一 | 甲 | A |\n');
  assert.equal(broken.tables.get('6.4')?.length, 1);
  assert.equal(parseRequirements('# 6.4 示例\n\n| 位置 | 中文 | English |\n').tables.get('6.4'), undefined);
});

test('copy-source：只以候选表头紧跟分隔行判定表头，小节内可有多张表，数据行里的「中文／English」字样不吞行', () => {
  // 构造形似 §6.4.2 的数据行：条件列含「中文」「English」字样、中英句数相同的前一行数据带「／」。
  const sample = [
    '# 6.4 示例',
    '',
    '| 位置及条件 | 中文原文 | English original |',
    '|---|---|---|',
    '| 模式选择 | 跟随 DSH<br>中文<br>英文 | Follow DSH<br>Chinese<br>English |',
    '| 第二行 | 甲 | A |',
    '| 表内像表头的行 | 中文数据 | English data |',
    '说明段落结束第一张表。',
    '',
    '| 位置及条件 | 中文 | English |',
    '| --- | --- | --- |',
    '| 第三行 | 乙 | B |',
    '',
  ].join('\n');
  const parsed = parseRequirements(sample);
  assert.equal(parsed.tables.get('6.4')?.length, 4, '同一小节的两张表都读入，数据行既不是表头也不是分隔行');
  assert.deepEqual(parsed.tables.get('6.4')?.map((row) => row.key), ['模式选择', '第二行', '表内像表头的行', '第三行']);
  assert.deepEqual(parsed.tables.get('6.4')?.[2].zh, ['中文数据'], '表内形似表头的数据行按数据行读出');
  assert.equal(parsed.counts['6.4'], 4);
  // 自备文本里第一行外观像表头但下一行不是分隔行：不算表头，不开始表。
  const noSep = parseRequirements('# 6.4 示例\n\n| 位置 | 中文 | English |\n| 行一 | 甲 | A |\n');
  assert.equal(noSep.tables.get('6.4'), undefined);
  // 真实需求文档：§6.4 总表含「中文」「English」栏，数据行不被当表头吞掉；旧分表不再存在。
  const real = parseRequirements(readFileSync(REQUIREMENTS_URL, 'utf8'));
  const rows64 = real.tables.get('6.4') ?? [];
  assert.equal(rows64.length, 12);
  const badgeRow = rows64.find((row) => row.key.includes('审查记录结果徽章'));
  assert.ok(badgeRow !== undefined, '§6.4 的审查记录结果徽章行应被读出');
  assert.deepEqual(badgeRow.zh, ['允许 / 模型拒绝 / 规则拦截 / 审查故障 / 人工允许 / 人工拒绝 / 已取消']);
  assert.deepEqual(badgeRow.en, ['Allowed / Model denied / Rule blocked / Review failed / Allowed manually / Denied manually / Cancelled']);
  assert.ok(rows64.some((row) => row.key === '默认模型空白项'), '§6.4 总表首行在');
  assert.ok(rows64.some((row) => row.key.includes('审批卡状态条')), '§6.4 状态条行在');
  assert.ok(rows64.some((row) => row.key.includes('危险拒绝安全约束句')), '§6.4 危险拒绝约束句行在');
  for (const section of ['6.4.1', '6.4.2', '6.4.3', '6.4.4', '6.4.5', '6.4.6', '6.4.7']) {
    assert.equal(real.tables.get(section), undefined, `§${section} 旧分表已移除`);
  }
});

test('copy-source：只报告中英句数不一致的短句行，不把长句说明误报为结构差异', () => {
  // 结构差异清单可检查：当前需求 §6.4 总表与其它三栏表不应有短句行结构破损。
  assert.equal(copyMismatches.filter((key) => key.startsWith('6.4 ')).length, 0, `6.4 的短句行应对应一致：${copyMismatches.join('; ')}`);
});

test('copy-source：placeholdersOf 取原文里的 {name} 占位符集合，按名字去重', () => {
  assert.deepEqual([...placeholdersOf('上限来源：{source}')], ['source']);
  assert.deepEqual([...placeholdersOf('已用 {elapsed} 秒，剩余约 {remaining} 秒，总时限 {total} 秒。')], ['elapsed', 'remaining', 'total']);
  assert.deepEqual([...placeholdersOf('{v}（{source}）')], ['v', 'source']);
  assert.deepEqual([...placeholdersOf('没有占位符。')], []);
  assert.deepEqual([...placeholdersOf(undefined)], []);
  // 花括号里的普通数据（非名字）不算占位符；`$` 与引号按普通数据逐字保留，不影响占位符提取。
  assert.deepEqual([...placeholdersOf('${x} 与 {1}')], ['x']);
  assert.deepEqual([...placeholdersOf('“{reason}”')], ['reason']);
});
