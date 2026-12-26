#!/usr/bin/env node
/**
 * 公开文档静态检查器（design「测试与事实同步」「分发与验证安排」）。
 *
 * 事实全部取自真实实现：Config schema 树（.dict/.meta/.list 逐字段取 type/enum/min/max/
 * volatile）、normalizeConfig 默认值与写入校验、RETIRED_FIELDS 退役登记、DEFAULT_REDACT_PATTERNS
 * （lib/policy.js）、当前 runtime/trace-store 默认值与采集档、client.js 控件及保存路径、
 * package.json 与 lock 根互核。不维护第二份默认值表。
 *
 * 退役字段在 Config 中只以 z.any() 占位，必须从「实现中的配置键」事实里剔除：用户参考表
 * 若仍把退役键写成生效字段，会按「不是实现中的配置键」报出，而不是被 schema 占位吸收。
 *
 * 三种模式：
 *   node tools/check-docs.mjs              仓库静态检查（文档枚举 + 链接 + 用户参考表 + 版本身份）
 *   node tools/check-docs.mjs --package D  只读核一个已解包的包目录
 *   node tools/check-docs.mjs --pack       npm pack --ignore-scripts 到本次唯一临时目录并核真实包
 * 无网络、无实例、无模型；发现缺陷退出非零；工具/沙箱缺失记「未执行」退 2、npm 构建失败退 1。
 * @module dsh-approve-for-me/check-docs
 */
import { readFileSync, existsSync, readdirSync, statSync, rmSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { Config, normalizeConfig, isRetiredPath, RETIRED_FIELDS, validateConfigWrite } from '../lib/config.js';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';
import { CAPTURES, createTraceStore } from '../lib/runtime/trace-store.js';
import { admissionFromPackage, deriveLine, admits } from './host-admission.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 公共文档枚举 ────────────────────────────────────────────────────────────

/** 根级公开文档白名单：只认已知公开首页/参与指南/变更记录，不枚举未知用户文件。 */
const ROOT_PUBLIC_DOCS = ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'CHANGELOG.en.md'];
/** 目录级排除：内部区、依赖区与工具测试区；LICENSES 是法律文本整族豁免。docs 内只认 .md。 */
const DIR_SKIP = new Set(['.git', '.local', 'node_modules', 'scratch', 'test', 'tools', '.github', 'LICENSES']);

/**
 * 枚举公开文档：根级白名单 + docs 目录全部 .md。直接走文件系统（含未暂存新文件），
 * 不用 git ls-files——git 只列跟踪文件，会漏掉尚未提交的新文档。
 * @param {string} root 仓库根（或包根）。
 * @returns {string[]} 绝对路径列表。
 */
export function collectPublicDocs(root) {
  const out = [];
  for (const name of ROOT_PUBLIC_DOCS) {
    const full = path.join(root, name);
    if (existsSync(full)) out.push(full);
  }
  const docsDir = path.join(root, 'docs');
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        if (!DIR_SKIP.has(name)) walk(full);
      } else if (/\.md$/i.test(name)) out.push(full);
    }
  };
  if (existsSync(docsDir)) walk(docsDir);
  return out;
}

// ── 链接抽取与核验 ──────────────────────────────────────────────────────────

/** 去掉围栏代码块与行内代码，避免示例代码里的链接/标题形态被当成真链接/真标题。
 *  围栏替换为等量换行占位（行内代码不跨行、直接移除），使后续报出的行号与源文件真实行对齐。 */
export function stripCode(text) {
  const blankFence = (match) => '\n'.repeat((match.match(/\n/g) ?? []).length);
  return text.replace(/```[\s\S]*?```/g, blankFence).replace(/~~~[\s\S]*?~~~/g, blankFence).replace(/`[^`\n]*`/g, '');
}

/** GFM 标题 slug：小写 → 去非字母数字（unicode）与连字符外字符 → 空格转连字符。保留 CJK。 */export function headingSlug(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * 收集一个文档的可用 fragment：ATX 标题、Setext 标题（=== / --- 下划线）与显式
 * `<a id/name>` 锚点。围栏代码块内的伪标题不算。
 */
export function collectFragments(text) {
  const bare = text.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
  const frags = new Set();
  const lines = bare.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const atx = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (atx) {
      frags.add(headingSlug(atx[2]));
      continue;
    }
    // Setext：文本行的下一行是纯 === 或 ---。空行/标题/表格行后的 --- 是分隔线，不是 Setext。
    const underline = /^\s*(=+|-+)\s*$/.exec(lines[i]);
    const prev = i > 0 ? lines[i - 1].trim() : '';
    if (underline && prev !== '' && !/^[#>|]/.test(prev) && !/^\s*(=+|-+)\s*$/.test(lines[i - 1])) {
      frags.add(headingSlug(prev));
    }
  }
  for (const m of bare.matchAll(/<a\s[^>]*\b(?:id|name)\s*=\s*["']([^"']+)["'][^>]*>/gi)) frags.add(m[1]);
  return frags;
}

const isExternal = (target) => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith('//');

/** 解码一段链接文本；解码失败返回 null（调用方按问题报告，不崩溃）。 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * 抽取 Markdown 链接：内联（含尖括号包裹目标与 %20 编码）、引用式（含定义与用法）。
 * @param {string} text 正文（已去代码块）。
 * @returns {{raw: string, target: string, line: number}[]}
 */
export function extractLinks(text) {
  const links = [];
  const lineOf = (index) => text.slice(0, index).split('\n').length;
  const defs = new Map();
  for (const m of text.matchAll(/^ {0,3}\[([^\]]+)\]:\s*(\S+)(?:\s+"[^"]*")?\s*$/gm)) defs.set(m[1].toLowerCase(), m[2]);
  for (const m of text.matchAll(/\[([^\]]*)\]\(\s*<([^>]*)>|\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[2] ?? m[4];
    links.push({ raw: m[0], target, line: lineOf(m.index) });
  }
  for (const m of text.matchAll(/\[([^\]]*)\]\[([^\]]+)\]/g)) {
    const target = defs.get(m[2].toLowerCase());
    if (target) links.push({ raw: m[0], target, line: lineOf(m.index) });
  }
  for (const m of text.matchAll(/(^|[^\\])\[([^\]\n]+)\](?!\()/g)) {
    const target = defs.get(m[2].toLowerCase());
    if (target) links.push({ raw: m[0], target, line: lineOf(m.index) });
  }
  return links;
}

/** 解析链接目标：分离 fragment、解码编码。解码失败以 decodeError 标记。 */
function splitTarget(target) {
  const hashIndex = target.indexOf('#');
  const filePart = hashIndex === -1 ? target : target.slice(0, hashIndex);
  const fragPart = hashIndex === -1 ? '' : target.slice(hashIndex + 1);
  const frag = safeDecode(fragPart);
  const file = filePart && !isExternal(filePart) ? safeDecode(filePart) : '';
  const decodeError = (fragPart !== '' && frag === null) || (filePart !== '' && !isExternal(filePart) && file === null);
  return { file: file ?? '', frag: frag ?? '', external: isExternal(target), decodeError };
}

/**
 * 核验一组文档的相对文件链接与 fragment。相对链接不得逃出 root（不读授权目录外的文件）。
 * @param {string} root 根目录（相对链接的基准与 containment 边界）。
 * @param {string[]} docs 文档绝对路径。
 * @returns {{file: string, line: number, raw: string, problem: string}[]}
 */
export function checkDocLinks(root, docs) {
  const issues = [];
  for (const doc of docs) {
    const rel = path.relative(root, doc).replaceAll('\\', '/');
    const text = readFileSync(doc, 'utf8');
    const ownFrags = collectFragments(text);
    for (const link of extractLinks(stripCode(text))) {
      const { file, frag, external, decodeError } = splitTarget(link.target);
      if (decodeError) {
        issues.push({ file: rel, line: link.line, raw: link.raw, problem: `链接编码无法解码：${link.target}` });
        continue;
      }
      if (external) continue; // 外部链接未核实就记未核实，不在本检查器职责内
      if (!file && frag) {
        if (!ownFrags.has(frag)) issues.push({ file: rel, line: link.line, raw: link.raw, problem: `本文档不存在片段锚点 #${frag}` });
        continue;
      }
      const resolved = path.resolve(path.dirname(doc), file);
      const relInside = path.relative(root, resolved);
      if (relInside.startsWith('..') || path.isAbsolute(relInside)) {
        issues.push({ file: rel, line: link.line, raw: link.raw, problem: `相对链接逃出检查根目录：${file}` });
        continue;
      }
      if (!existsSync(resolved)) {
        issues.push({ file: rel, line: link.line, raw: link.raw, problem: `相对链接目标不存在：${file}` });
        continue;
      }
      if (frag && /\.md$/i.test(resolved)) {
        const targetFrags = collectFragments(readFileSync(resolved, 'utf8'));
        if (!targetFrags.has(frag)) {
          issues.push({ file: rel, line: link.line, raw: link.raw, problem: `目标文档 ${file} 不存在片段锚点 #${frag}` });
        }
      }
    }
  }
  return issues;
}

// ── 配置事实（真实 schema 树派生，不建第二份表） ────────────────────────────

/** FIELDS 之外的专用设置控件；全部经设置页分组（GROUPS 的 `special` 项）渲染，是否可编辑还须核对渲染和保存路径。 */
export const DEDICATED_CONTROLS = ['trigger.presets', 'reviewer.model', 'reviewer.parentModelRules', 'concurrency.models', 'concurrency.perTask'];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pathArray = (key) => `\\[\\s*${key.split('.').map((part) => `"${part}"`).join('\\s*,\\s*')}\\s*\\]`;

/**
 * 专用控件必须同时满足三点，仅在字典或 schema 中出现路径不算入口：
 * 1. 挂进设置页分组（GROUPS 的 `special: "<名>"` 项），并经 `specialOf[item.special]()` 取该行的渲染函数；
 * 2. 该行自己的第一个 `fieldShell({...})` 调用里写明本字段的 `path`——扫描不越过下一个 `fieldShell(`，
 *    删掉行内路径后不能借别处的同一路径蒙混；
 * 3. 进入保存计划：两张映射表经各自路径常数写 `ops.push({ op: "set", ... })`；默认模型与接管预设列在
 *    `SPECIAL_PLAN` 数组字面量内（扫描到收尾的 `];` 即止），由 `spec.path` 统一写出操作。
 */
export function dedicatedControlsEditable(clientSource) {
  const out = [];
  for (const [key, row, special, alias, opsMode] of [
    ['reviewer.model', 'modelRow', 'model'],
    ['trigger.presets', 'presetsRow', 'presets'],
    ['reviewer.parentModelRules', 'mapRow', 'map', 'RULES_PATH'],
    ['concurrency.models', 'concurrencyModelsRow', 'concurrencyModels', 'CONCURRENCY_MODELS_PATH'],
    ['concurrency.perTask', 'taskConcurrencyRow', 'taskConcurrency', 'PER_TASK_PATH', 'literal-or-alias'],
  ]) {
    const target = alias ?? pathArray(key);
    const grouped = new RegExp(`special: "${special}"`).test(clientSource)
      && new RegExp(`\\b${special}: ${row}\\b`).test(clientSource)
      && /specialOf\[item\.special\]\(\)/u.test(clientSource);
    const rendered = grouped
      && new RegExp(`const ${row} = \\(\\) =>\\s*(?:\\{(?:(?!\\bfieldShell\\()[^])*?return\\s+)?fieldShell\\(\\{(?:(?!\\bfieldShell\\()[^])*?path:\\s*${target}\\s*,`).test(clientSource);
    let saved;
    if (alias && opsMode === 'literal-or-alias') {
      const pathOn = `(?:${alias}|${pathArray(key)})`;
      saved = new RegExp(`const ${alias} = ${pathArray(key)};`).test(clientSource)
        && new RegExp(`ops\\.push\\(\\{ op: "set", path: ${pathOn}, value:`).test(clientSource)
        && new RegExp(`ops\\.push\\(\\{ op: "unset", path: ${pathOn} \\}\\)`).test(clientSource);
    } else if (alias) {
      saved = new RegExp(`const ${alias} = ${pathArray(key)};`).test(clientSource)
        && new RegExp(`ops\\.push\\(\\{ op: "set", path: ${alias}, value:`).test(clientSource);
    } else {
      saved = new RegExp(`const SPECIAL_PLAN = \\[(?:(?!\\];)[^])*?path:\\s*${target}`).test(clientSource)
        && /ops\.push\(\{ op: "set", path: spec\.path, value: nextValue \}\)/u.test(clientSource);
    }
    if (rendered && saved) out.push(key);
  }
  return out;
}

/**
 * 旧字典行的兼容入口已随 0.3.0 线退役（design §6.2、§12.2）：`reviewer.byParentModel` 不再读取、不再显示，
 * 设置页没有它的编辑入口。保留函数名供调用方；始终返回空表。
 */
export function compatMappingEditable() {
  return [];
}

/** 从 client.js 源文本解析 FIELDS 的字段路径（浏览器模块不可 import，只读源码抽路径）。 */
export function parseClientFields(clientSource) {
  const paths = [];
  const blockMatch = /\bconst FIELDS\s*=\s*\[([\s\S]*?)^\s*\];/mu.exec(clientSource);
  const block = blockMatch?.[1] ?? '';
  for (const m of block.matchAll(/\{\s*section:\s*"[^"]+",\s*path:\s*\[((?:"[^"]*"\s*,?\s*)+)\][^}]*\}/g)) {
    const kind = /kind:\s*"([^"]+)"/u.exec(m[0]);
    if (kind !== null && kind[1] === 'value') continue; // 只读展示项不是页面编辑入口。
    const parts = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    paths.push(parts.join('.'));
  }
  return paths;
}

/** 当前记录存储的默认值；只建未初始化句柄，不读写磁盘、不启动计时器。 */
export function traceStoreFacts() {
  const stats = createTraceStore().stats();
  return {
    capture: stats.capture,
    captures: [...CAPTURES],
    maxRecords: stats.windowSize,
    diskKeepSessions: stats.keepSessions,
    diskMaxBytes: stats.maxDiskBytes,
  };
}

/** schema 叶子：type 来自 schema 节点本身；union 全 const → 枚举；数组/字典按 inner 细分。 */
function schemaLeafInfo(node) {
  if (node.type === 'object') return { kind: 'object', children: node.dict ?? {} };
  if (node.type === 'union') {
    const list = node.list ?? [];
    if (list.length > 0 && list.every((x) => x.type === 'const')) {
      return { kind: 'enum', values: list.map((x) => x.value) };
    }
    return { kind: 'union' };
  }
  if (node.type === 'array') return { kind: node.inner?.type === 'object' ? 'array-object' : 'array-string' };
  if (node.type === 'dict') return { kind: 'dict' };
  return { kind: node.type }; // boolean / string / number / any
}

/**
 * 配置数组/字典的容量事实（design §5.4、§9.2、§9.4）。`denyPatterns`/`context.redactPatterns`
 * 额外有单条字符数与总字节上限；范围列必须写明这些数字，不能只写“有上限”。
 */
const CAPACITY_FACTS = Object.freeze({
  tools: { items: 256 },
  denyPatterns: { items: 64, chars: 256, bytes: 16384 },
  'trigger.presets': { items: 64 },
  'reviewer.parentModelRules': { items: 64 },
  'concurrency.models': { items: 32 },
  'context.redactPatterns': { items: 64, chars: 256, bytes: 16384 },
});

/**
 * 派生配置字段事实：沿 Config schema 树逐叶子取 type/enum/min/max/volatile/default。
 * 退役字段的 schema 占位（z.any()）不是生效配置，跳过；用户参考若写了退役键，会因不在
 * 事实表里而报「不是实现中的配置键」。
 * 数值保留 schema min/max/step，并用当前写入校验区分整数和有限数、补充运行时安全整数上界。
 * 生效档：volatile 且有真实控件/保存路径为 A，仅宿主热更新为 B，其余重载为 C。
 * @returns {{fields: Map<string, object>}}
 */
export function configFieldFacts() {
  const clientSource = readFileSync(path.join(REPO_ROOT, 'client.js'), 'utf8');
  const defaults = normalizeConfig({});
  const ordinarySaved = /for \(const field of FIELDS\)/u.test(clientSource)
    && /path: field\.path, value: parsed\.value/u.test(clientSource);
  const pageSet = new Set([...(ordinarySaved ? parseClientFields(clientSource) : []), ...dedicatedControlsEditable(clientSource), ...compatMappingEditable(clientSource)]);

  const fields = new Map();
  const walk = (node, prefix) => {
    for (const [key, sub] of Object.entries(node.dict ?? {})) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      if (isRetiredPath(fieldPath)) continue;
      const leaf = schemaLeafInfo(sub);
      if (leaf.kind === 'object') {
        walk(sub, fieldPath);
        continue;
      }
      // 整节退役只留下 any 中间节点；若未来出现生效 any，仍计入事实，不能静默漏字段。
      if (leaf.kind === 'any' && Object.keys(RETIRED_FIELDS).some((key) => key.startsWith(`${fieldPath}.`))) continue;
      const meta = sub.meta ?? {};
      const value = fieldPath.split('.').reduce((acc, k) => acc?.[k], defaults);
      const accepts = (candidate) => {
        const parts = fieldPath.split('.');
        const patch = {};
        let at = patch;
        for (const part of parts.slice(0, -1)) at = at[part] = {};
        at[parts.at(-1)] = candidate;
        return validateConfigWrite(patch).ok;
      };
      let boundClass = '';
      let numericRange = null;
      let integer = false;
      if (leaf.kind === 'number') {
        integer = !accepts(0.5);
        const min = meta.min ?? -Infinity;
        const max = meta.max ?? (integer && !accepts(Number.MAX_SAFE_INTEGER + 1) ? Number.MAX_SAFE_INTEGER : Infinity);
        numericRange = [min, max];
        if (integer) boundClass = meta.max === 2147483647 ? 'T' : 'N+S';
      }
      let unit = '';
      if (fieldPath.endsWith('Ms')) unit = 'ms';
      else if (/Bytes$/.test(key)) unit = 'bytes';
      const volatile = meta.volatile === true;
      fields.set(fieldPath, {
        path: fieldPath,
        schemaType: leaf.kind,
        default: value,
        defaultJson: JSON.stringify(value),
        enumValues: leaf.kind === 'enum' ? leaf.values : undefined,
        boundClass,
        numericRange,
        integer,
        min: meta.min,
        max: meta.max,
        step: meta.step,
        unit,
        page: pageSet.has(fieldPath),
        volatile,
        effective: volatile ? (pageSet.has(fieldPath) ? 'A' : 'B') : 'C',
        capacity: CAPACITY_FACTS[fieldPath],
      });
    }
  };
  walk(Config, '');
  return { fields };
}

// ── 用户参考逐字段表检查 ────────────────────────────────────────────────────

/** 五项必需事实列；旧表的单位、零空、页面列仍可单列并逐项核对。 */
const COLUMN_SYNONYMS = [
  ['field', ['字段', '键名', '键', 'field', 'key']],
  ['type', ['类型', 'type']],
  ['default', ['默认值', '默认', 'default']],
  ['range', ['取值范围', '合法范围', '范围', 'range']],
  ['unit', ['单位', 'unit']],
  ['zero', ['零值或空值', '零值/空值', '零空', 'zero or empty', 'zero/empty']],
  ['page', ['设置页', '页面入口', '入口', 'page']],
  ['effective', ['生效方式', '生效时机', '生效', 'effective', 'editing and effect']],
];

/** 兼容旧表格的图例记号；只有表格实际使用的记号才需要定义。 */
export const LEGEND_REQUIRED = ['N', 'S', 'T', 'A', 'B', 'C'];

/** schema 类型词的同义写法（类型列写自然类型词，不强制图例记号）。 */
const TYPE_WORDS = {
  boolean: ['boolean', 'bool', '布尔'],
  string: ['string', '字符串'],
  number: ['number', '数字', '数值'],
  integer: ['integer', 'int', '整数'],
  enum: ['enum', '枚举', 'string', '字符串'],
  'array-string': ['array', '数组', 'string[]', '清单', '列表'],
  'array-object': ['array', '数组', 'object[]', '清单', '列表'],
  dict: ['dict', '字典', 'object', '对象', 'map'],
  union: ['union', '联合', 'string | object', 'string 或 modelchoice', 'string or modelchoice', 'modelchoice'],
};

/** GFM 表格以未转义的管道分列；行内类型可写 `string \\| object`。 */
function parseTableRow(line) {
  if (!/^\s*\|/.test(line) || !/\|\s*$/.test(line)) return null;
  return line.trim().slice(1, -1).split(/(?<!\\)(?:\\\\)*\|/u).map((cell) => cell.trim().replaceAll('\\|', '|'));
}

/** 在文档中找五项事实列，其他列按在场情况核对；围栏示例不当作正文。 */
function findFieldTable(text) {
  const lines = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu, (block) => '\n'.repeat((block.match(/\n/g) ?? []).length)).split('\n');
  const tables = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const cells = parseTableRow(lines[i]);
    if (cells === null) {
      if (current) {
        tables.push(current);
        current = null;
      }
      continue;
    }
    if (!current) {
      const mapping = new Map();
      for (const [group, synonyms] of COLUMN_SYNONYMS) {
        const idx = cells.findIndex((cell) => {
          const low = cell.toLowerCase();
          return synonyms.some((syn) => low.includes(syn.toLowerCase()));
        });
        if (idx !== -1) mapping.set(group, idx);
      }
      if (['field', 'type', 'default', 'range', 'effective'].every((key) => mapping.has(key))
        && new Set(mapping.values()).size === mapping.size) {
        current = { headerLine: i + 1, mapping, columns: cells.length, rows: [] };
      }
      continue;
    }
    if (/^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i])) continue;
    current.rows.push({ line: i + 1, cells });
  }
  if (current) tables.push(current);
  return tables;
}

/**
 * 图例记号（N/S/T 范围档、A/B/C 生效档）：扫描给定前文的定义行，兼容
 * `N：`、`` `N`: ``、`**N**：`、`- **A：页面保存。**` 等排版。图例允许出现在全页前文
 * （如生效定义在第3节、范围代号在第5节开头），不限表格紧邻行。
 */
export function parseLegend(text) {
  const letters = new Set();
  for (const m of text.matchAll(/(?:^|[^\p{L}\p{N}])([A-Z])(?:`|\*\*)?\s*[:：=＝]\s*\S/gu)) letters.add(m[1]);
  return letters;
}

const codeSpans = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** 单元格中的独立图例记号（字母两侧非字母数字才算独立 token）。 */
const legendTokensIn = (cell) => [...cell.matchAll(/(?:^|[^A-Za-z0-9])([A-Z])(?![A-Za-z0-9])/g)].map((m) => m[1]);

/** 独立数字 token（防止「10–2147483647」里的 0 被 includes 误认）。 */
const hasNumber = (cell, num) => new RegExp(`(^|[^0-9])${num}(?![0-9])`).test(cell);

/** 抽围栏代码块内容（redaction 默认规则清单以此形态落页，不是行内 code span）。 */
function fencedBlocks(text) {
  return [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
}

/** 默认规则可以摘要说明条数；若另外展开规则块，仍须逐条与真实数组一致。 */
function checkRedactionDefaults(cell, text, patterns) {
  const count = patterns.length;
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const chinese = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const counts = [String(count), words[count], chinese[count]].filter(Boolean).map(escapeRegExp).join('|');
  const summary = new RegExp(`^(?:${counts})(?:类默认规则|\\s+(?:default|built-in|bundled)\\s+rules)$`, 'iu');
  if (!summary.test(cell.replace(/`/gu, '').trim())) return false;
  if (collectFragments(text).has('redaction-defaults')) {
    return fencedBlocks(text).some((block) => {
      const lines = block.trim().split('\n').map((line) => line.trim());
      return JSON.stringify(lines) === JSON.stringify(patterns);
    });
  }
  return true;
}

/** 数值区间只认完整端点，不把 10 里的 0 当成下界。 */
function numericRanges(text) {
  const number = '-?\\d+(?:\\.\\d+)?';
  const intervals = new RegExp(`(${number})\\s*(?:[–—~～-]|至|到|\\bto\\b)\\s*(${number})|\\[\\s*(${number})\\s*,\\s*(${number})\\s*\\]`, 'giu');
  return [...text.replace(/`/gu, '').matchAll(intervals)].map((match) => [Number(match[1] ?? match[3]), Number(match[2] ?? match[4])]);
}

/** 共享类型范围只从首个字段表所属章节的前言读取，不借用旧版本说明或其他表格的数字。 */
function commonNumericRanges(text, headerLine) {
  const before = text.split('\n').slice(0, headerLine - 1);
  let start = before.findLastIndex((line) => /^##\s+/u.test(line));
  if (start < 0) start = 0;
  const preamble = before.slice(start).join('\n');
  const firstAfter = (pattern) => numericRanges(pattern.exec(preamble)?.[0] ?? '')[0];
  return {
    integer: firstAfter(/(?:整数|integers?)[^\n]*/iu),
    ms: firstAfter(/(?:毫秒|milliseconds?)[^\n]*/iu),
  };
}

/** 枚举值区分大小写；允许逗号、斜杠列表和自然解释，不将普通说明词当作取值。 */
function enumRangeMatches(cell, values) {
  const plain = cell.replace(/`/gu, '');
  const expected = values.map(String);
  const codeValues = codeSpans(cell).filter((token) => /^[A-Za-z][A-Za-z0-9_-]*$/u.test(token));
  const stated = [...codeValues];
  for (const match of plain.matchAll(/[A-Za-z][A-Za-z0-9_-]*(?:\s*[/／,，、]\s*[A-Za-z][A-Za-z0-9_-]*)+/gu)) {
    const tokens = match[0].split(/[/／,，、]/u).map((token) => token.trim());
    // 只把含本字段取值的列表识别为枚举；如 "allows, denials, timeout" 是结果说明。
    // 此处忽略大小写仅用于识别待检查列表，实际取值仍按下面的原值闭集核对。
    if (!tokens.some((token) => expected.some((value) => token.toLowerCase() === value.toLowerCase()))) continue;
    stated.push(...tokens);
  }
  if (stated.some((token) => !expected.includes(token))) return false;
  // 完整性按整格说明核对；行内代码只是排版，不要求它独自列全取值。
  return expected.every((value) => {
    if (new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(value)}(?![A-Za-z0-9_-])`, 'u').test(plain)) return true;
    // "Off keeps basic outcomes" 的句首大写是普通解释，不是允许把显式值写成 "OFF"。
    const title = value.charAt(0).toUpperCase() + value.slice(1);
    return new RegExp(`(?:^|[;；。.!?]\\s*)${escapeRegExp(title)}\\s+[A-Za-z][A-Za-z0-9_-]*\\b`, 'u').test(plain);
  });
}

/** 默认 JSON 语义比较；undefined 必须明确写“未指定”，空白或任意说明不能蒙混通过。 */
function defaultMatches(cell, fact, text) {
  if (fact.default === undefined) return /^(?:未指定|unspecified|undefined)$/iu.test(cell.replace(/`/gu, '').trim());
  const literal = codeSpans(cell)[0] ?? cell.trim();
  try {
    if (stable(JSON.parse(literal)) === stable(fact.default)) return true;
  } catch {
    // 非 JSON 摘要仅允许真实默认规则数组的条数说明。
  }
  return fact.path === 'context.redactPatterns' && checkRedactionDefaults(cell, text, fact.default);
}

/** 核对配置默认与正在使用的存储构造器；旧 lib/trace-store.js 的轮转常量不参与。 */
export function checkTraceDefaults(facts, trace = traceStoreFacts()) {
  const issues = [];
  for (const key of ['capture', 'maxRecords', 'diskKeepSessions', 'diskMaxBytes']) {
    if (facts.get(`ui.trace.${key}`)?.default !== trace[key]) {
      issues.push({ file: 'lib/runtime/trace-store.js', line: 0, problem: `当前记录存储默认 ${key} 与 Config/normalizeConfig 不一致` });
    }
  }
  if (stable([...trace.captures].sort()) !== stable([...(facts.get('ui.trace.capture')?.enumValues ?? [])].sort())) {
    issues.push({ file: 'lib/runtime/trace-store.js', line: 0, problem: '当前记录存储采集档与 Config 枚举不一致' });
  }
  return issues;
}

/** 核对两语逐字段表；五列与旧八列表达同一组事实，不为排版另造产品要求。 */
export function checkReferenceTables(root, facts) {
  const issues = [...checkTraceDefaults(facts)];
  for (const name of ['docs/user-reference.md', 'docs/user-reference.en.md']) {
    const full = path.join(root, name);
    if (!existsSync(full)) {
      issues.push({ file: name, line: 0, problem: '用户参考文件缺失：两语用户参考是随包公开资料，缺失即失败' });
      continue;
    }
    const text = readFileSync(full, 'utf8');
    const tables = findFieldTable(text);
    if (tables.length === 0) {
      issues.push({ file: name, line: 0, problem: '未找到字段事实表（字段/类型/默认/范围/生效五项必需列）' });
      continue;
    }
    const prefix = text.split('\n').slice(0, tables[0].headerLine - 1).join('\n');
    const legend = parseLegend(prefix);
    const common = commonNumericRanges(text, tables[0].headerLine);
    const seen = new Map();
    for (const table of tables) {
      for (const row of table.rows) {
        const get = (group) => row.cells[table.mapping.get(group)] ?? '';
        const key = codeSpans(get('field'))[0];
        if (!key) continue;
        const report = (problem) => issues.push({ file: name, line: row.line, problem });
        if (row.cells.length !== table.columns) report(`${key} 表格列数 ${row.cells.length} 与表头 ${table.columns} 不一致`);
        if (seen.has(key)) {
          report(`字段 ${key} 重复出现（首见于第 ${seen.get(key)} 行）`);
          continue;
        }
        seen.set(key, row.line);
        const fact = facts.get(key);
        if (!fact) {
          report(`字段 ${key} 不是实现中的配置键`);
          continue;
        }
        const typeWords = TYPE_WORDS[fact.integer ? 'integer' : fact.schemaType] ?? [String(fact.schemaType)];
        if (!typeWords.includes(get('type').replace(/`/gu, '').trim().toLowerCase())) {
          report(`${key} 类型列应为 ${typeWords.join('/')}，实际：${get('type') || '（空）'}`);
        }
        const effectiveForms = { A: /保存|\bsave\b|after saving/iu, B: /宿主热更新|host live update/iu, C: /重载|\breload\b/iu };
        const reported = [
          ...legendTokensIn(get('effective')).filter((code) => ['A', 'B', 'C'].includes(code)),
          ...Object.entries(effectiveForms).filter(([, pattern]) => pattern.test(get('effective'))).map(([code]) => code),
        ];
        if (!reported.includes(fact.effective) || reported.some((code) => code !== fact.effective)) {
          report(`${key} 生效列应为 ${fact.effective} 对应的方式（按真实控件/写路径及 volatile），实际：${get('effective') || '（空）'}`);
        }
        for (const code of [...legendTokensIn(get('effective')), ...legendTokensIn(get('range'))]) {
          if (LEGEND_REQUIRED.includes(code) && !legend.has(code)) report(`正文缺少记号 ${code} 的图例定义`);
        }
        if (!defaultMatches(get('default'), fact, text)) {
          report(`${key} 默认值应为 ${fact.defaultJson ?? '未指定/Unspecified'}${key === 'context.redactPatterns' ? '（或按真实条数说明默认规则）' : ''}，实际：${get('default') || '（空）'}`);
        }
        const range = get('range');
        if (!range || range === '—') report(`${key} 范围／特殊值列为空`);
        if (fact.schemaType === 'enum' && !enumRangeMatches(range, fact.enumValues)) {
          report(`${key} 范围列允许值集合应为 ${JSON.stringify(fact.enumValues)}，不得缺失或增加枚举值`);
        }
        if (fact.numericRange) {
          let ranges = numericRanges(range);
          const symbols = legendTokensIn(range).filter((code) => ['N', 'S', 'T'].includes(code));
          if (ranges.length === 0 && symbols.length > 0) {
            const definitions = prefix.split('\n').filter((line) => symbols.some((code) => new RegExp(`(?:^|[^A-Za-z])${code}(?:\u0060|\\*\\*)?\\s*[:：=＝]`).test(line)));
            ranges = numericRanges(definitions.join('\n'));
          } else if (ranges.length === 0) {
            const inherited = common[fact.unit === 'ms' ? 'ms' : fact.integer ? 'integer' : ''];
            if (inherited) ranges = [inherited];
          }
          if (ranges.length === 0 || ranges.some(([lo, hi]) => lo !== fact.numericRange[0] || hi !== fact.numericRange[1])) {
            report(`${key} 范围列或配置表前言应写明 ${fact.numericRange.join('–')}，实际范围不一致或缺失`);
          }
          const zero = table.mapping.has('zero') ? get('zero') : range;
          if (!/(?:\b0\b|零|\bzero\b)/iu.test(zero)) report(`${key} 缺少零值说明`);
        } else if (fact.schemaType === 'string' && fact.max !== undefined && !hasNumber(range, fact.max)) {
          report(`${key} 范围列应说明字符串长度上限 ${fact.max}`);
        }
        if (fact.capacity) {
          const missing = [];
          if (fact.capacity.items !== undefined && !hasNumber(range, fact.capacity.items)) missing.push(`最多 ${fact.capacity.items} 条/项`);
          if (fact.capacity.chars !== undefined && !hasNumber(range, fact.capacity.chars)) missing.push(`每条 ${fact.capacity.chars} 字符`);
          if (fact.capacity.bytes !== undefined && !hasNumber(range, fact.capacity.bytes)) missing.push(`合计 ${fact.capacity.bytes} 字节`);
          if (missing.length > 0) report(`${key} 范围列应说明数组/字典容量：${missing.join('、')}`);
        }
        const unit = table.mapping.has('unit') ? get('unit') : range;
        if (fact.unit === 'ms' && !/(?:\bms\b|毫秒|milliseconds?)/iu.test(unit)) report(`${key} 单位应为 ms/毫秒`);
        if (fact.unit === 'bytes' && !/(?:\bB\b|字节|bytes?)/iu.test(unit)) report(`${key} 单位应为 B/字节`);
        if (table.mapping.has('zero') && (!get('zero') || get('zero') === '—')) report(`${key} 零值或空值列为空`);
        if (table.mapping.has('page')) {
          const present = /^(?:是|✓|yes|true|兼容|compat|legacy)/iu.test(get('page'));
          const absent = /^(?:否|无|—|-|no|false)/iu.test(get('page'));
          if (fact.page ? !present : !absent) report(`${key} 设置页列应为「${fact.page ? '是' : '否'}」`);
        } else if (!fact.page && !/(?:无页面控件|no page control)/iu.test(get('effective'))) {
          report(`${key} 生效列应说明无页面控件`);
        } else if (fact.page && /(?:无页面控件|no page control)/iu.test(get('effective'))) {
          report(`${key} 存在真实设置控件，不能写无页面控件`);
        }
      }
    }
    for (const key of facts.keys()) {
      if (!seen.has(key)) issues.push({ file: name, line: 0, problem: `字段表缺少字段 ${key}` });
    }
  }
  return issues;
}

// ── 版本身份互核 ────────────────────────────────────────────────────────────

/** 键排序的稳定序列化（lock/包元数据与仓库声明比较用；内容相同、键序不同不算不一致）。 */
const stable = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? `{${Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
        .join(',')}}`
    : JSON.stringify(value);

/**
 * 版本身份互核（design §9.3/§10.4，三件独立检查）：
 * ① 兼容线身份——version 的 `+dsh.` 后缀按 9.3 文法判定（发布形态 `<线>-rc` 或
 *    过渡形态「准入集合内的具体 RC」）；
 * ② 准入集合一致性——engines.dsh 与七条宿主 peer 共八处声明经共享归一模块后必须
 *    同一集合；lock 根的 version 与在场元数据字段沿用独立比对；
 * ③ 公开文档宿主字面量——合法身份集合 = 准入集合 ∪ {线标识}；README 两语首页
 *    须含完整版本串与独立兼容线标识（CHANGELOG 历史按职责豁免）。
 * 检查器不接触实体解析——「实体构成合法环境」由宿主树守卫独立断言。
 * @param {string} root
 * @param {object} [opts] skipLock：包目录无 lock 时跳过。
 * @returns {{file: string, line: number, problem: string}[]}
 */
export function checkVersionIdentity(root, opts = {}) {
  const issues = [];
  const pkgPath = path.join(root, 'package.json');
  if (!existsSync(pkgPath)) return [{ file: 'package.json', line: 0, problem: 'package.json 不存在' }];
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  // ② 准入集合一致性：八处声明共享归一，失败即报（后续两件检查失去依据时直接返回）。
  const admission = admissionFromPackage(pkg);
  if (!admission.ok) return admission.errors.map((problem) => ({ file: 'package.json', line: 0, problem }));
  for (const name of Object.keys(pkg.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/') && pkg.peerDependenciesMeta?.[name]?.optional !== true) {
      issues.push({ file: 'package.json', line: 0, problem: `peerDependenciesMeta 中的 ${name} 必须标为可选` });
    }
  }
  const members = admission.members;
  const line = deriveLine(members);
  if (!line.ok) return [{ file: 'package.json', line: 0, problem: line.error }];
  // ① 兼容线身份：后缀 t 合法 ⟺ t = "<线>-rc"（发布形态）或 t ∈ 准入集合（过渡形态）。
  const releaseIdentity = `${line.line}-rc`;
  const versionMatch = /^(\d+\.\d+\.\d+(?:-alpha\.[1-9]\d*)?)\+dsh\.(.+)$/.exec(pkg.version);
  if (!versionMatch) {
    return [{ file: 'package.json', line: 0, problem: `version 缺少 +dsh.<兼容线标识> 后缀：${pkg.version}` }];
  }
  const identity = versionMatch[2];
  if (identity !== releaseIdentity && !admits(members, identity)) {
    issues.push({
      file: 'package.json',
      line: 0,
      problem: `version 后缀 ${identity} 不是合法兼容线标识：应为 ${releaseIdentity} 或准入集合内的具体 RC`,
    });
    return issues;
  }
  if (!opts.skipLock) {
    const lockPath = path.join(root, 'package-lock.json');
    if (!existsSync(lockPath)) {
      issues.push({ file: 'package-lock.json', line: 0, problem: 'package-lock.json 不存在' });
    } else {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      // 两处版本分别比较，不能合并后让任一声明遮蔽另一处。
      const lockRoot = lock.packages?.[''] ?? {};
      for (const [label, value] of [['顶层', lock.version], ['packages[""]', lockRoot.version]]) {
        if (value !== pkg.version) issues.push({ file: 'package-lock.json', line: 0, problem: `lock 根 version ${label} (${value}) != ${pkg.version}` });
      }
      if (lock.name !== undefined && lock.name !== pkg.name) issues.push({ file: 'package-lock.json', line: 0, problem: 'lock 顶层 name 与 package.json 不一致' });
      for (const key of ['name', 'license', 'engines', 'dependencies', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta']) {
        if (stable(lockRoot[key]) !== stable(pkg[key])) {
          issues.push({ file: 'package-lock.json', line: 0, problem: `lock 根 ${key} 与 package.json 不一致` });
        }
      }
    }
  }
  // ③ 公开文档宿主字面量：合法身份集合 = 准入集合 ∪ {线标识}。
  const legalIdentities = new Set([...members, releaseIdentity]);
  for (const name of ['README.md', 'README.en.md']) {
    const full = path.join(root, name);
    if (!existsSync(full)) {
      issues.push({ file: name, line: 0, problem: '两语首页之一缺失：README 是随包公开资料，缺失即失败；从源码仓库或交付源码恢复后重查' });
      continue;
    }
    const text = readFileSync(full, 'utf8');
    if (!text.includes(pkg.version)) issues.push({ file: name, line: 0, problem: `首页缺少当前完整版本串 ${pkg.version}` });
    // 兼容线标识必须独立在场：去掉完整版本串后仍要能找到与当前后缀完全相同的字面量，
    // 防止只写包版本而身份错误。t 为线标识时，出现处不得再后随 .数字（否则只是某个 rc.N 的前缀）。
    const withoutVersion = text.split(pkg.version).join('');
    const identityStandalone = new RegExp(`${identity.replace(/\./gu, '\\.')}(?!\\.\\d)`, 'u');
    if (!identityStandalone.test(withoutVersion)) {
      issues.push({ file: name, line: 0, problem: `首页缺少独立兼容线标识 ${identity}（不能只由完整包版本串隐含）` });
    }
  }
  for (const doc of collectPublicDocs(root)) {
    const rel = path.relative(root, doc).replaceAll('\\', '/');
    if (rel === 'CHANGELOG.md' || rel === 'CHANGELOG.en.md') continue;
    // 当前身份常用行内代码；只去围栏示例，保留代码字面量中的版本。
    const rawText = readFileSync(doc, 'utf8').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu, '').replace(/`/gu, '');
    // 配套的宿主—adapt分支对应关系是维护信息，不是当前安装身份声明；分支侧只保留三段版本。
    const text = rawText.replace(/(?:宿主|host)\s+(\d+\.\d+\.\d+)(?:-rc(?:\.\d+)?)?\s*(?:对应|corresponds to)\s+adapt\/dsh-\1/giu, '（宿主与分支对应关系）');
    for (const m of text.matchAll(/\d+\.\d+\.\d+\+dsh\.[0-9A-Za-z.+*-]+/g)) {
      if (m[0] !== pkg.version) issues.push({ file: rel, line: 0, problem: `文档中出现非当前包版本串 ${m[0]}` });
    }
    // 宿主身份声明（dsh.X、dsh X、宿主 X、host X）逐个核对；裸三段版本是底线陈述，
    // 不作身份比较（沿用）。t 为线标识时同样不后随 .数字。
    for (const m of text.matchAll(/(?:dsh\.|dsh\s|宿主\s*|host\s*)(\d+\.\d+\.\d+-rc(?:\.\d+)?)/gi)) {
      const claimed = m[1];
      if (!legalIdentities.has(claimed)) {
        issues.push({ file: rel, line: 0, problem: `文档宿主身份 ${claimed} 不在准入集合或兼容线标识内（${m[0]}）` });
      }
    }
  }
  return issues;
}

// ── 包内容检查（--package / --pack） ─────────────────────────────────────────

/** 包内必须在场的文件（真实 files 白名单 + 检查器要求随包在场的公开资料；LICENSES 目录须含具体许可文件）。 */
export const PACKAGE_REQUIRED = [
  'lib/index.js',
  'client.js',
  'typert.host.js',
  'cordis.patch.yml',
  'assets/tenant-policy.md',
  'assets/tenant-policy.zh.md',
  'README.md',
  'README.en.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'CHANGELOG.en.md',
  'LICENSE',
  'NOTICE',
  'LICENSES/',
  'docs/user-reference.md',
  'docs/user-reference.en.md',
  'docs/verification.md',
  'docs/requirements.md',
  'docs/design.md',
  'docs/issues.md',
];
/** 包内不得出现的内部目录。 */
const PACKAGE_FORBIDDEN_DIRS = ['node_modules', '.local', 'test', 'tools', '.github', 'scratch'];
/** 与仓库逐字节比（换行归一）的事实源模块：包检查的事实必须与源码独立一致。 */
const PACKAGE_MIRROR_FILES = ['lib/index.js', 'lib/config.js', 'lib/policy.js', 'lib/core/constants.js', 'lib/runtime/runtime.js', 'lib/runtime/trace-store.js', 'client.js'];

const normalizeEol = (text) => text.replaceAll('\r\n', '\n');

/** 递归列目录下全部文件（docs 随包核验用；不限扩展名，整目录带齐）。 */
function listFilesDeep(dir, prefix = '') {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFilesDeep(full, prefix ? `${prefix}/${name}` : name));
    else out.push(prefix ? `${prefix}/${name}` : name);
  }
  return out;
}

/**
 * 核对解包后的包目录：必在场文件、元数据独立比、事实源模块镜像、无内部目录/凭据形态、
 * package.json files 列出的 public 文档在场、包内文档相对链接与 fragment 有效、包内版本身份。
 * @param {string} pkgDir 解包出的 package 目录。
 * @param {string} repoRoot 仓库根（元数据与镜像的独立比较基准）。
 * @returns {{file: string, line: number, problem: string}[]}
 */
export function checkPackageContents(pkgDir, repoRoot) {
  const issues = [];
  for (const rel of PACKAGE_REQUIRED) {
    if (rel.endsWith('/')) {
      const entries = listFilesDeep(path.join(pkgDir, rel));
      if (entries.length === 0) issues.push({ file: rel, line: 0, problem: '包内目录为空或缺失（应含具体许可文件）' });
    } else if (!existsSync(path.join(pkgDir, rel))) {
      issues.push({ file: rel, line: 0, problem: '包内缺少必在场文件' });
    }
  }
  for (const name of PACKAGE_FORBIDDEN_DIRS) {
    if (existsSync(path.join(pkgDir, name))) issues.push({ file: name, line: 0, problem: '包内出现内部目录' });
  }
  const pkgMetaPath = path.join(pkgDir, 'package.json');
  if (existsSync(pkgMetaPath)) {
    const meta = JSON.parse(readFileSync(pkgMetaPath, 'utf8'));
    const repo = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    for (const key of ['name', 'version', 'description', 'license', 'main', 'engines', 'peerDependencies', 'peerDependenciesMeta', 'dependencies', 'exports']) {
      if (stable(meta[key]) !== stable(repo[key])) {
        issues.push({ file: 'package.json', line: 0, problem: `包元数据字段 ${key} 与仓库声明不一致` });
      }
    }
    for (const entry of meta.files ?? []) {
      if (!existsSync(path.join(pkgDir, entry))) issues.push({ file: entry, line: 0, problem: 'files 白名单项在包内不存在' });
    }
  } else {
    issues.push({ file: 'package.json', line: 0, problem: '包内缺少 package.json' });
  }
  for (const rel of PACKAGE_MIRROR_FILES) {
    const inPkg = path.join(pkgDir, rel);
    const inRepo = path.join(repoRoot, rel);
    if (!existsSync(inPkg)) {
      issues.push({ file: rel, line: 0, problem: '包内缺少事实源模块（镜像比对）' });
      continue;
    }
    if (!existsSync(inRepo)) continue; // 仓库侧缺失是实现漂移，不归包检查报
    if (normalizeEol(readFileSync(inPkg, 'utf8')) !== normalizeEol(readFileSync(inRepo, 'utf8'))) {
      issues.push({ file: rel, line: 0, problem: '包内文件与仓库源码不一致（换行归一后比较）' });
    }
  }
  // 凭据形态扫描（文档层；lib/ 与 assets/ 的规则源文本豁免）。
  const scanDir = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (statSync(full).isDirectory()) {
        scanDir(full, rel);
        continue;
      }
      if (!/\.md$/i.test(name) && name !== 'package.json') continue;
      if (rel.startsWith('lib/') || rel.startsWith('assets/')) continue;
      if (/sk-[A-Za-z0-9_-]{20,}/.test(readFileSync(full, 'utf8'))) {
        issues.push({ file: rel, line: 0, problem: '包内文档出现凭据形态（sk- 长 token）' });
      }
    }
  };
  scanDir(pkgDir, '');
  issues.push(...checkDocLinks(pkgDir, collectPublicDocs(pkgDir)));
  // 包内用户表必须与源码派生事实一致；文件在场和事实源镜像不能替代此检查。
  issues.push(...checkReferenceTables(pkgDir, configFieldFacts().fields));
  issues.push(...checkVersionIdentity(pkgDir, { skipLock: true }));
  return issues;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

/**
 * 真实打包检查：mkdtemp 本次唯一临时目录 → npm pack --ignore-scripts → 解包 → 检查 → 只清理自己。
 * spawn 层失败（工具/沙箱缺失）记 notExecuted（退出码 2）；npm/tar 实际执行但失败按构建失败报（退出码 1）。
 */
export function runPackCheck(repoRoot) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsafm-docs-pack-'));
  try {
    // 不经 cmd/shell 包装（受限环境下包装层可能拒绝派生），直接用当前 node 运行 npm-cli.js。
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const packRun = existsSync(npmCli)
      ? spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', tmp], { cwd: repoRoot, encoding: 'utf8' })
      : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--ignore-scripts', '--pack-destination', tmp], { cwd: repoRoot, shell: true, encoding: 'utf8' });
    if (packRun.error) {
      return { notExecuted: `npm 无法启动（${packRun.error.code ?? ''} ${packRun.error.message}）`, issues: [] };
    }
    if (packRun.status !== 0) {
      return {
        notExecuted: undefined,
        issues: [{ file: '(npm pack)', line: 0, problem: `npm pack --ignore-scripts 构建失败（exit ${packRun.status}）：${(packRun.stderr || '').slice(0, 400)}` }],
      };
    }
    const tgz = readdirSync(tmp).find((name) => name.endsWith('.tgz'));
    if (!tgz) {
      return { notExecuted: undefined, issues: [{ file: '(npm pack)', line: 0, problem: 'npm pack 未产出 tgz' }] };
    }
    const tarRun = spawnSync('tar', ['-xzf', path.join(tmp, tgz), '-C', tmp], { encoding: 'utf8' });
    if (tarRun.error) {
      return { notExecuted: `tar 无法启动（${tarRun.error.code ?? ''} ${tarRun.error.message}）`, issues: [] };
    }
    if (tarRun.status !== 0) {
      return {
        notExecuted: undefined,
        issues: [{ file: '(tar)', line: 0, problem: `tar 解包失败（exit ${tarRun.status}）：${(tarRun.stderr || '').slice(0, 400)}` }],
      };
    }
    return { notExecuted: undefined, issues: checkPackageContents(path.join(tmp, 'package'), repoRoot) };
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // 只清理本次 mkdtemp 的自有目录
  }
}

const printIssues = (issues) => {
  for (const issue of issues) console.error(`✗ ${issue.file}${issue.line ? `:${issue.line}` : ''} — ${issue.problem}`);
};

export function main(argv) {
  const args = argv.slice(2);
  // 参数校验：--pack 与 --package 互斥；未知参数拒绝。
  const hasPack = args.includes('--pack');
  const packageIndex = args.indexOf('--package');
  if (hasPack && packageIndex !== -1) {
    console.error('--pack 与 --package 互斥');
    return 2;
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--package') {
      if (i + 1 >= args.length) {
        console.error('--package 需要一个目录参数');
        return 2;
      }
      i++;
      continue;
    }
    if (args[i] !== '--pack') {
      console.error(`未知参数：${args[i]}`);
      return 2;
    }
  }
  const root = REPO_ROOT;
  if (hasPack) {
    const { notExecuted, issues } = runPackCheck(root);
    if (notExecuted) {
      console.error(`[未执行] ${notExecuted}`);
      return 2;
    }
    printIssues(issues);
    console.error(issues.length === 0 ? '包检查通过（真实 npm pack --ignore-scripts）' : `包检查发现 ${issues.length} 个问题`);
    return issues.length === 0 ? 0 : 1;
  }
  if (packageIndex !== -1) {
    const dir = args[packageIndex + 1];
    if (!existsSync(path.resolve(dir))) {
      console.error('--package 需要一个存在的解包目录');
      return 2;
    }
    const issues = checkPackageContents(path.resolve(dir), root);
    printIssues(issues);
    console.error(issues.length === 0 ? '包目录检查通过' : `包目录检查发现 ${issues.length} 个问题`);
    return issues.length === 0 ? 0 : 1;
  }
  const docs = collectPublicDocs(root);
  const issues = [...checkDocLinks(root, docs), ...checkReferenceTables(root, configFieldFacts().fields), ...checkVersionIdentity(root)];
  printIssues(issues);
  console.error(issues.length === 0 ? `静态文档检查通过（${docs.length} 个公开文档）` : `静态文档检查发现 ${issues.length} 个问题`);
  return issues.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv));
}
