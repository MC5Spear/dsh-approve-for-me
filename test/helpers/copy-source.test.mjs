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
  CopySourceError, REQUIREMENTS_URL, copyLine, copyLines, copyMismatches, copyRowCounts, copyRowOf, linesOf, parseRequirements,
} from './copy-source.mjs';

test('copy-source：按小节与行条件取到的引文逐字出现在需求原文里', () => {
  const markdown = readFileSync(REQUIREMENTS_URL, 'utf8');
  // 6.4 总表与各分表都能读到。
  for (const section of ['6.4', '6.4.1', '6.4.2', '6.4.3', '6.4.4', '6.4.5', '6.4.6', '6.4.7']) {
    assert.ok((copyRowCounts[section] ?? 0) > 0, `§${section} 应有文案表`);
  }
  // §6.4.6 模型拒绝行：中文字句取自文档，且拼接还原与原文同序。
  const denied = copyRowOf('6.4.6', '模型拒绝');
  assert.deepEqual(copyLines('6.4.6', '模型拒绝', 'zh').map((line) => line.length > 0), [true, true, true, true]);
  for (const line of denied.zh) assert.ok(markdown.includes(line), `中文原句应逐字出现在文档里：${line}`);
  for (const line of denied.en) assert.ok(markdown.includes(line), `英文原句应逐字出现在文档里：${line}`);
  // 句序号取句与整组取行一致；转义竖线还原为原文里的竖线。
  assert.equal(copyLine('6.4.6', '模型拒绝', 'zh', 0), denied.zh[0]);
  assert.equal(linesOf(denied, 'en', 1), denied.en[1]);
});

test('copy-source：表行或句子缺失、小节不存在时抛错（测试红灯，不跳过）', () => {
  assert.throws(() => copyRowOf('6.4.6', '这一行不存在'), CopySourceError);
  assert.throws(() => copyRowOf('9.9.9', '模型拒绝'), CopySourceError);
  assert.throws(() => linesOf({ key: 'k', zh: ['只有一句'], en: [] }, 'en', 0), CopySourceError);
  // 解析入口可接自备文本：缺行、改坏表头都会从结果里反映出来。
  const broken = parseRequirements('# 6.4 示例\n\n| 位置及条件 | 中文 | English |\n| --- | --- | --- |\n| 行一 | 甲 | A |\n');
  assert.equal(broken.tables.get('6.4')?.length, 1);
  assert.equal(parseRequirements('# 6.4 示例\n\n| 位置 | 中文 | English |\n').tables.get('6.4'), undefined);
});

test('copy-source：只报告中英句数不一致的短句行，不把长句说明误报为结构差异', () => {
  // 结构差异清单可检查（当前需求下应全部不是通知、设置与记录表的结构破损；这里只确认它不含 6.4.6）。
  assert.equal(copyMismatches.filter((key) => key.startsWith('6.4.6 ')).length, 0, `6.4.6 的短句行应对应一致：${copyMismatches.join('; ')}`);
});
