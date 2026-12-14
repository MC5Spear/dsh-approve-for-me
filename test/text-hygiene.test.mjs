import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicIssueIdsOf } from '../tools/check-public-surface.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** 公开问题清单里的稳定编号可被公开文档与实现引用；其余 ISS 编号仍按批次引用禁用。 */
const PUBLIC_ISSUE_IDS = publicIssueIdsOf(ROOT);
/** 判据自身不扫：规则源码必须能写出被禁词组的字面（与 lint 的词表同例）。 */
const SELF = fileURLToPath(import.meta.url);

/**
 * 不扫的目录：版本库元数据、本机侧工件、依赖与构建产物、独立 Git 工作树。
 * 独立 Git 工作树（.worktrees）不属本判据管辖：它们是其他职责（验收审查、文档评审等）
 * 的检出副本，各自按其自身判据收敛；把本树规则套在副本上会把上一轮的历史写法当成
 * 当前违规（判据自身的历史副本亦含反例样本字面，属「规则源码必须能写出被禁词组」
 * 的同例）。
 */
const SKIP_DIRS = new Set(['.git', '.local', '.worktrees', 'node_modules', 'dist']);
/**
 * 不扫的文件（当前／历史分职责）：变更记录是历史档案——历史条目只描述对应版本，真实
 * 历史（含当时的编号写法）保留；锁文件是生成物。当前条目的两语一致性不靠豁免溜过，
 * 由独立测试「变更记录：当前版本两语同版」承担。
 */
const SKIP_FILES = new Set(['CHANGELOG.md', 'CHANGELOG.en.md', 'package-lock.json']);
/**
 * 公开问题清单豁免（逐文件声明）：docs/issues.md 的稳定编号（ISS-数字）是该公开文档
 * 自身的主键与数据——问题描述、验收引用与后续核验都按它定位，不是「制作过程引用」；
 * 文档由验收侧维护，本树开发不改其内容。豁免只对这一文件生效，主树其余产物仍禁用
 * 批次编号引用。
 */
const SKIP_PUBLIC_REGISTRY = new Set([join(ROOT, 'docs', 'issues.md')]);
/**
 * 变异夹具豁免（逐文件声明，不作目录级豁免）：public-surface 测试的样本表是路径指纹
 * 检查器自身的变异语料——它必须携带真实形态的违规样本，且其完整性由该文件的两条
 * 变异测试自证（缺样本即红）。豁免只对样本表文件生效，不豁免任何叙述性文件。
 */
const SKIP_FIXTURES = new Set([join(ROOT, 'test', 'public-surface.test.mjs')]);

/**
 * 判据自身的豁免（逐文件声明）：公开范围检查器的规则表就是术语表 error 级黑话与内部编号
 * 形态的正则源码，它必须能写出被禁词组的字面，才能检查别处。与本文件自身同理，只豁免
 * 规则源码，不豁免任何叙述性文件。
 */
const SKIP_RULE_SOURCES = new Set([join(ROOT, 'tools', 'check-public-surface.mjs')]);

/**
 * 深度遍历仓库内的文本产物（受控中文的载体：文档、代码注释、留档夹具）。
 * @param {string} dir - 起始目录。
 * @returns {Generator<string>} 文件路径。
 */
function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (full === SELF || SKIP_RULE_SOURCES.has(full) || SKIP_FIXTURES.has(full) || SKIP_PUBLIC_REGISTRY.has(full)) continue;
    if (statSync(full).isDirectory()) {
      yield* walk(full);
      continue;
    }
    if (/\.(md|js|mjs|txt)$/u.test(name) && !SKIP_FILES.has(name)) yield full;
  }
}

/**
 * 禁用词组一（编号引用）：有明确公开依据的结构规则——按修复批次／复测轮次编号的引用
 * （CONTRIBUTING：按稳定主题定位，不按批次编号）。产物以「主题＋失败形态＋现行不变量」
 * 记录，制作轮次由 Git 历史承担。
 * 禁用词组二（error 级黑话整词）：术语表通用黑话表的 error 级整词固化防回潮。warn 级词与
 * 构词族（门／闸／硬／面）需语境判断，仍由人工审读与术语检查工具承担，不进静态断言；
 * 「收口」排除「验收口径」复合词；清单与级别的变更须经术语批准流程。
 */
const BANNED = [
  [/\b(?:LANG|UI|DOC|IR)-\d{2,}\b/u, '按批次编号的标签引用（文案／语言／文档批次同规）'],
  [/\bC-\d+\b/u, '按返修批次编号的引用'],
  [/\bV-\d+\b/u, '按复测轮次编号的引用'],
  [/\br\d{2,}\b/u, '按制作轮次编号的引用（过程稿／探针同理，用主题命名）'],
];

/** 禁用词组二：术语表通用黑话表的 error 级整词（无语境例外）。 */
const WORD_BANNED = [
  [/赋能|抓手|打通|拉通|颗粒度|沉淀|落地|底层逻辑|心智负担|底座|中台|飞轮|叙事|张力|闭环|台账|铁律|兜底|跑通|卡点|链路/u,
    '术语表 error 级黑话整词（按术语表规范表述改写）'],
  [/(?<!验)收口/u, '术语表 error 级黑话整词「收口」（改「收尾／收敛」；「验收口径」复合词放行）'],
];

test('文本防回潮：产物零批次／轮次编号引用', () => {
  const violations = [];
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const [pattern, why] of BANNED) {
      const match = text.match(pattern);
      if (match !== null) violations.push(`${relative(ROOT, file)}：${why}（命中「${match[0]}」）`);
    }
    // 测试不随包发布，允许保留已关闭问题的历史编号；公开文档与随包产物只认现行清单。
    if (!relative(ROOT, file).startsWith(`test${sep}`)) {
      for (const match of text.matchAll(/\bISS-\d+/gu)) {
        if (!PUBLIC_ISSUE_IDS.has(match[0])) violations.push(`${relative(ROOT, file)}：未在公开问题清单登记的编号引用（${match[0]}）`);
      }
    }
  }
  assert.deepEqual(violations, [], '禁用词组零命中（新增引用请改用稳定主题表述）');
});

test('文本防回潮：产物零术语表 error 级黑话整词', () => {
  const violations = [];
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const [pattern, why] of WORD_BANNED) {
      const match = text.match(pattern);
      if (match !== null) violations.push(`${relative(ROOT, file)}：${why}（命中「${match[0]}」）`);
    }
  }
  assert.deepEqual(violations, [], 'error 级黑话整词零命中（规范表述见术语表）');
});

test('变更记录：当前版本两语同版（历史各表其版，当前条目不得单语领先）', () => {
  const versionOf = (file) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const line of text.split('\n')) {
      const heading = /^## (\d+\.\d+\.\d+)(?=\s|—|——|$)/u.exec(line);
      if (heading !== null) return heading[1];
    }
    return undefined;
  };
  const zh = versionOf('CHANGELOG.md');
  const en = versionOf('CHANGELOG.en.md');
  assert.ok(typeof zh === 'string', '中文变更记录应有当前版本标题（## x.y.z）');
  assert.ok(typeof en === 'string', '英文变更记录应有当前版本标题（## x.y.z）');
  assert.equal(zh, en, `两语当前版本应同版（zh ${zh} / en ${en}——单语领先＝当前用户变化漏译）`);
});
