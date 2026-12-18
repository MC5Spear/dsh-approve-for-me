/**
 * 解析并核对需求文档的 §6.4 文案表：按「小节编号 + 行条件（表格第一列） + 语言」取出原文，
 * 交给测试逐字比对，而不是在用例里硬编码一份副本。测试运行时读取本仓库的 `docs/requirements.md`。
 *
 * 解析规则（与需求 §6.4 第 434 行「表格的条件、键名和 Markdown 格式不显示」一致）：
 * - 标题编号决定小节（`### 6.4 …` 是 `6.4`，`#### 6.4.6 …` 是 `6.4.6`）。
 * - 三栏文案表表头形如 `| 条件列 | 中文 | English（或 English original） |`（中间栏以「中文」开头，第三栏以
 *   「English」开头），且下一行必须是分隔行（`| --- | --- | --- |`）。候选表头只有紧跟分隔行才算表头：
 *   数据行即便三栏且含有「中文」「English」字样（如 §6.4.2 的「跟随 DSH／中文／英文」）也不会被吞掉。
 *   同一小节可以有多张表（如 §6.4 总表与恢复说明、§6.4.5 两张表），表之间由空行、标题或非表格行结束，
 *   后续出现「候选表头＋分隔行」时另起一张表继续读。表格结束于空行、标题或非表格行；表内出现的形似表头
 *   数据行一律按数据行读，不再跳过。
 * - 单元格内的 `<br>` 是同一格的多句原文，拆成数组；`\|` 还原成 `|`。
 * - 表格结构被改坏时（找不到小节、找不到匹配的行、取不到指定的一句）抛出 `CopySourceError`，测试因此失败
 *   而不是静默跳过。小节里没有「候选表头＋分隔行」时该小节没有文案表，取行同样抛错。
 * - 条件列列出的多项与中、英原句应对应（第 434 行：「以「／」分隔的是不同的按键、状态或短句」）：对短句行
 *   （条件列按「／」分词后多于一段，且中英原文都是短句）核对句数一致，不一致的行记入 `mismatches`；
 *   长句说明本身会带「／」符号，不当作结构差异。
 * @module test/helpers/copy-source
 */
import { readFileSync } from 'node:fs';

/** 需求文档未按预期出现时抛出；测试应失败，不得静默跳过。 */
export class CopySourceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CopySourceError';
  }
}

/** 默认按本文件位置解析到仓库根的 docs/requirements.md。 */
export const REQUIREMENTS_URL = new URL('../../docs/requirements.md', import.meta.url);

/**
 * 表头判定用的表格行分割：按未转义的竖线切分且恰为三栏时返回三格。
 * @param {string} line
 * @returns {string[] | undefined}
 */
function cellsOf(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined;
  const cells = trimmed.slice(1, -1).split(/(?<!\\)\|/u);
  return cells.length === 3 ? cells : undefined;
}

/**
 * 判断一行是否三栏文案表的表头：条件列、中文栏、English 栏（第三栏以「English」开头，允许括号说明），
 * 且中间栏与第三栏都不是数据行里常见的值（如 §6.4.2 的「跟随 DSH／中文／英文」）。
 * @param {string} line
 * @returns {boolean}
 */
function headerRowOf(line) {
  const cells = cellsOf(line);
  if (cells === undefined) return false;
  return /^中文/u.test(cells[1].trim()) && /^English/u.test(cells[2].trim());
}

/** 分隔行 `| --- | --- | --- |`（三格都是 `---` 或 `:--:` 形态）。 */
function separatorRow(line) {
  const cells = cellsOf(line);
  return cells !== undefined && cells.every((cell) => /^\s*:?-{3,}:?\s*$/u.test(cell));
}

/**
 * 解析单元格：`<br>` 拆句，`\|` 还原成 `|`。
 * @param {string} cell
 * @returns {string[]}
 */
function cellLines(cell) {
  const raw = cell.replace(/\\\|/gu, '|').trim();
  return raw.length === 0 ? [] : raw.split(/<br\s*\/?>/u).map((line) => line.trim());
}

/**
 * 把一行表格切成三栏；不是三栏表格行时返回 undefined。
 * @param {string} line
 * @returns {{key: string, zh: string[], en: string[]} | undefined}
 */
function tableRowOf(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined;
  // 按未转义的竖线切分，去掉首尾两个空段。
  const cells = trimmed.slice(1, -1).split(/(?<!\\)\|/u);
  if (cells.length !== 3) return undefined;
  return { key: cells[0].trim(), zh: cellLines(cells[1]), en: cellLines(cells[2]) };
}

/**
 * 读入需求文档并按小节编号建表。
 * @param {string} [text] - 需求文档正文；缺省读仓库根的 docs/requirements.md。
 * @returns {{tables: Map<string, object[]>, mismatches: string[], counts: Record<string, number>}}
 */
export function parseRequirements(text = readFileSync(REQUIREMENTS_URL, 'utf8')) {
  /** @type {Map<string, object[]>} */
  const tables = new Map();
  /** @type {string[]} */
  const mismatches = [];
  /** @type {string | undefined} */
  let section;
  const rows = () => {
    if (!tables.has(section)) tables.set(section, []);
    return tables.get(section);
  };
  let inTable = false;
  /** 上一行是候选表头，等下一行确认是不是分隔行。 */
  let pendingHeader = false;
  for (const line of text.split(/\r?\n/u)) {
    const heading = /^(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      inTable = false;
      pendingHeader = false;
      // 标题编号：`6.4 插件…`、`6.4.6 …`、`6.4.1 …`；标题末尾的标点不算编号的一部分。
      const number = /^(\d+(?:\.\d+)*)[\s.：:]?/u.exec(heading[2].trim())?.[1];
      section = number;
      continue;
    }
    if (section === undefined) continue;
    const trimmed = line.trim();
    if (trimmed === '') {
      inTable = false;
      pendingHeader = false;
      continue;
    }
    if (pendingHeader) {
      pendingHeader = false;
      if (separatorRow(trimmed)) {
        // 表头后紧跟分隔行：确认是文案表，开始读数据行。
        inTable = true;
        continue;
      }
      // 没有分隔行：不算表头，按普通数据行处理。
    }
    if (!inTable) {
      // 只有出现「候选表头 + 分隔行」才开始一张表；数据行中间的「中文｜English」字样不会被当表头。
      if (headerRowOf(trimmed)) {
        pendingHeader = true;
        continue;
      }
      continue;
    }
    // 表内形似表头的行也是数据行；只有表外「候选表头 + 分隔行」才开始一张表。
    if (separatorRow(trimmed)) continue;
    if (!trimmed.startsWith('|')) {
      inTable = false;
      continue;
    }
    const row = tableRowOf(line);
    if (row === undefined) continue;
    rows().push(row);
    // 条件列用「／」分隔多句时核对中英句数：只核对「原文列每句都以‘／’分隔的短句形式」的行，
    // 长句说明（含标点、引用）本身会带「／」符号，句数与条件列不必相等。
    const foreignCount = row.key.split('／').length;
    const shortLines = (lines) => lines.length > 0
      && lines.every((item) => item.length <= 24 && !/[。．.]$/u.test(item));
    if (foreignCount > 1 && shortLines(row.zh) && shortLines(row.en)
      && (row.zh.length !== foreignCount || row.en.length !== foreignCount)) {
      mismatches.push(`${section} ${row.key}`);
    }
  }
  /** @type {Record<string, number>} */
  const counts = {};
  for (const [key, rowsOfSection] of tables) counts[key] = rowsOfSection.length;
  return { tables, mismatches, counts };
}

const source = parseRequirements();

/**
 * 取指定小节里条件列匹配的第一行；找不到就抛错，不跳过。
 * @param {string} section - 如 `6.4.6`。
 * @param {string | RegExp} condition - 条件列里须出现的文字（字符串）或匹配整列的正则。
 * @returns {{key: string, zh: string[], en: string[]}}
 */
export function copyRowOf(section, condition) {
  const table = source.tables.get(section);
  if (table === undefined || table.length === 0) {
    throw new CopySourceError(`requirements.md §${section} 应有文案原表（未找到该小节的表格）`);
  }
  const matches = typeof condition === 'string'
    ? (row) => row.key.includes(condition)
    : (row) => condition.test(row.key);
  const row = table.find(matches);
  if (row === undefined) {
    throw new CopySourceError(`requirements.md §${section} 找不到条件列含「${String(condition)}」的行`);
  }
  return row;
}

/**
 * 取一行里指定语言的原文：不传 index 时取整组，传 index 时取其中一句。
 * @param {{key: string, zh: string[], en: string[]}} row
 * @param {'zh' | 'en'} lang
 * @param {number} [index]
 * @returns {string[] | string}
 */
export function linesOf(row, lang, index) {
  const lines = lang === 'zh' ? row.zh : row.en;
  if (index === undefined) return lines;
  if (!Number.isInteger(index) || index < 0 || index >= lines.length) {
    throw new CopySourceError(`「${row.key}」的 ${lang} 列只有 ${lines.length} 句，取不到第 ${String(index)} 句`);
  }
  return lines[index];
}

/**
 * 按「小节 + 条件关键字 + 语言」取整组原文。
 * @param {string} section
 * @param {string | RegExp} condition
 * @param {'zh' | 'en'} lang
 * @returns {string[]}
 */
export function copyLines(section, condition, lang) {
  return /** @type {string[]} */ (linesOf(copyRowOf(section, condition), lang));
}

/**
 * 按「小节 + 条件关键字 + 语言 + 句序号」取一句原文。
 * @param {string} section
 * @param {string | RegExp} condition
 * @param {'zh' | 'en'} lang
 * @param {number} index
 * @returns {string}
 */
export function copyLine(section, condition, lang, index) {
  return /** @type {string} */ (linesOf(copyRowOf(section, condition), lang, index));
}

/** 条件列句数或中英句数不一致的行（`"6.4.6 …"`），供测试显式声明允许的差异。 */
export const copyMismatches = Object.freeze([...source.mismatches]);

/** 各表格行数（`"6.4.6"` → 行数），供测试核对总表与分表都读到了。 */
export const copyRowCounts = Object.freeze({ ...source.counts });

/**
 * 取一段原文里的 `{name}` 占位符名字集合（design §13.2）：供断言字典键与原稿的占位符一致（中英分别核对）。
 * 花括号本身按普通数据逐字填入，只认形如 `{name}` 的名字，不把正文里的 `$`、引号当成模板。
 * @param {unknown} text
 * @returns {Set<string>}
 */
export function placeholdersOf(text) {
  const names = new Set();
  if (typeof text !== 'string') return names;
  for (const match of text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) names.add(match[1]);
  return names;
}
