/**
 * 客户端半边对宿主 `@deepseek-ai/dsh-client-ui-primitives` 的引用核验。
 *
 * 存在的理由：宿主（基线 dsh 0.2.1-rc.2，requirements §1.3）的图标用尺寸变体命名
 * （`IconXxxOutline` + `Regular`/`Medium`/`Artwork`），带像素后缀的旧式名（如
 * `IconXxxOutline14`）在宿主里不存在；`jsx(undefined)` 触发 React #130
 * 「Element type is invalid」，槽条目**整条崩溃且页面静默空白**（宿主 renderer 的
 * 报错模板：`slot entry crashed in '<slotKey>'`），使用该基元的挂点因此完全不渲染
 * （primitives 并非只用于设置卡片：设置卡片 `plugins.bundle.config` 用 `SettingsValueField`、
 * `Tag` 与帮助图标 `IconInfoOutlineRegular`；composer 下拉引 `Menu`，其提示行与设置卡的全局
 * 提示共用 `modelIssueLine`，渲染警告图标 `IconWarningOutlineRegular`。`Menu` 无尺寸变体命名，
 * 不涉像素后缀崩溃面；审批卡片与记录视图不引任何 primitives，不受此影响）。
 *
 * 本测试把「我们引用的每个 primitives 名字都必须真的存在于宿主制品里」变成一条
 * **能失败**的断言。宿主制品有两个来源，按优先级取第一个可读的：
 *
 * 1. 独立安装的 `@deepseek-ai/dsh-client-ui-primitives` 包（CI 与 verification §3.1 的独立依赖目录）：
 *    读实现入口与类型声明（两者合起来代表「对外提供的名字」）。
 * 2. 宿主发行树的 `@deepseek-ai/dsh-web-frontend` 浏览器产物：发行树**不单独安装** primitives 包，
 *    而是把它内联进前端 bundle，并以包名注册进 lazy-CJS 模块表；宿主自己的 client-ui 包正是经
 *    `require("@deepseek-ai/dsh-client-ui-primitives")` 消费它。模块表对象的键就是运行时导出名。
 *
 * 两个来源都解析不到才跳过（离线环境）。制品可读但形状认不出时明确失败，不跳过：那是核验器
 * 或宿主产物变了，不是缺环境。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT = join(here, '..', 'client.js');
const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives';
const FRONTEND = '@deepseek-ai/dsh-web-frontend';

/** 去掉块注释与行注释，避免把说明文字当成真实引用。 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/[^\n]*/gu, '$1');
}

/** 客户端源码里真实用到的 `primitives.<Name>` 名字（去重、保序）。 */
function usedPrimitives(source) {
  const names = new Set();
  for (const match of stripComments(source).matchAll(/primitives\.([A-Za-z_$][\w$]*)/gu)) names.add(match[1]);
  return [...names];
}

/**
 * 经 `--import ./tools/_host-hooks.mjs` 的解析钩子解析宿主包的 `package.json` 目录。
 * @param {string} packageName
 * @returns {string | undefined} 包目录；包不可解析（离线环境）时返回 `undefined`。
 */
function hostPackageDir(packageName) {
  try {
    return dirname(fileURLToPath(import.meta.resolve(`${packageName}/package.json`)));
  } catch (error) {
    const message = String(error?.message ?? error);
    const hostPackageMissing = error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/');
    if (hostPackageMissing) return undefined;
    throw error;
  }
}

/** 跳过一段字符串字面量（含转义），返回结束引号的下标。 */
function skipString(text, start) {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') { index += 1; continue; }
    if (text[index] === quote) return index;
  }
  return text.length - 1;
}

/**
 * 对象字面量的顶层键名（不含 `__proto__`）：从 `openIndex` 处的 `{` 扫到配对的 `}`，只收
 * 第一层的 `键:`，嵌套对象与字符串内的内容不计。
 * @param {string} text
 * @param {number} openIndex
 * @returns {string[]}
 */
function objectLiteralKeys(text, openIndex) {
  const keys = [];
  let depth = 0;
  let expectKey = false;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipString(text, index);
      expectKey = false;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
      expectKey = depth === 1;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1;
      if (depth === 0) break;
      continue;
    }
    if (depth !== 1) continue;
    if (ch === ',') { expectKey = true; continue; }
    if (expectKey && /[A-Za-z_$]/u.test(ch)) {
      let end = index;
      while (end < text.length && /[\w$]/u.test(text[end])) end += 1;
      let after = end;
      while (after < text.length && text[after] === ' ') after += 1;
      const name = text.slice(index, end);
      if (text[after] === ':' && name !== '__proto__') keys.push(name);
      index = end - 1;
      expectKey = false;
    }
  }
  return keys;
}

/**
 * 宿主前端 bundle 里 primitives 模块的导出名。定位不依赖压缩后的变量名：先从模块表
 * `"@deepseek-ai/dsh-client-ui-primitives":<标识符>` 取标识符，再找 `const <标识符>=` 的定义。
 * @param {string} frontendDir - `@deepseek-ai/dsh-web-frontend` 包目录。
 * @returns {string[]} 导出名；bundle 里没有该模块时抛错（宿主产物变了，不是缺环境）。
 */
function frontendPrimitivesNames(frontendDir) {
  const assetsDir = join(frontendDir, 'dist', 'assets');
  const bundles = readdirSync(assetsDir).filter((name) => /^index-[\w-]+\.js$/u.test(name))
    .map((name) => readFileSync(join(assetsDir, name), 'utf8'));
  const table = /"@deepseek-ai\/dsh-client-ui-primitives":([A-Za-z_$][\w$]*)/u;
  let text;
  let ident;
  for (const bundle of bundles) {
    const hit = table.exec(bundle);
    if (hit !== null) { text = bundle; ident = hit[1]; break; }
  }
  assert.ok(ident !== undefined, `${FRONTEND}/dist/assets 里没有 "${PRIMITIVES}" 的模块表项：宿主前端产物形状变了，核验器需同步更新`);
  const definition = new RegExp(`const ${ident.replace(/\$/gu, '\\$')}=Object\\.freeze\\(Object\\.defineProperty\\(\\{`, 'u').exec(text);
  assert.ok(definition !== null, `前端 bundle 里 "${PRIMITIVES}" 的模块表项指向 ${ident}，但找不到 \`const ${ident}=Object.freeze(Object.defineProperty({\`：宿主前端产物形状变了，核验器需同步更新`);
  const openIndex = definition.index + definition[0].length - 1;
  return objectLiteralKeys(text, openIndex);
}

/**
 * 取宿主 primitives 制品。
 * @returns {{origin: string, names?: string[], text?: string} | undefined} 两个来源都不可解析时返回 `undefined`。
 */
function hostArtifact() {
  const primitivesDir = hostPackageDir(PRIMITIVES);
  if (primitivesDir !== undefined) {
    const files = ['lib/index.js', 'lib/types/index.d.ts'];
    const text = files.map((file) => {
      try {
        return readFileSync(join(primitivesDir, file), 'utf8');
      } catch {
        return '';
      }
    }).join('\n');
    return { origin: PRIMITIVES, text };
  }
  const frontendDir = hostPackageDir(FRONTEND);
  if (frontendDir !== undefined) return { origin: `${FRONTEND}/dist/assets`, names: frontendPrimitivesNames(frontendDir) };
  return undefined;
}

/**
 * 制品是否提供该名字；取不到制品时跳过用例。
 * @param {object} t - 测试上下文。
 * @returns {{artifact: {origin: string, names?: string[], text?: string}, provides: (name: string) => boolean} | undefined}
 */
function artifactOrSkip(t) {
  const artifact = hostArtifact();
  if (artifact === undefined) {
    t.skip('宿主 primitives 包与前端产物都不可解析（离线环境）');
    return undefined;
  }
  if (artifact.names !== undefined) {
    assert.ok(artifact.names.length > 0, `宿主前端产物里的 primitives 模块没有导出名：${artifact.origin}`);
    const names = new Set(artifact.names);
    return { artifact, provides: (name) => names.has(name) };
  }
  assert.ok(artifact.text.length > 0, '宿主 primitives 制品为空，无法核验');
  return { artifact, provides: (name) => new RegExp(`\\b${name}\\b`, 'u').test(artifact.text) };
}

test('client.js 引用的每个 primitives 名字都存在于宿主制品里', (t) => {
  const used = usedPrimitives(readFileSync(CLIENT, 'utf8'));
  assert.ok(used.length > 0, 'client.js 应当通过 primitives 使用宿主组件（否则本测试失去对象）');
  const host = artifactOrSkip(t);
  if (host === undefined) return;
  const missing = used.filter((name) => !host.provides(name));
  assert.deepEqual(missing, [], `以下 primitives 名字在宿主里不存在（会触发 React #130；制品来源 ${host.artifact.origin}）：${missing.join(', ')}`);
});

test('核验器本身能失败：旧式像素后缀名在宿主里确实不存在', (t) => {
  const host = artifactOrSkip(t);
  if (host === undefined) return;
  // 反面对照：旧式像素后缀名正是崩溃元凶，必须查不到——
  // 若某天它们又出现了，说明断言对象变了，本用例会先红，提醒重估。
  assert.equal(host.provides('IconChevronDownOutline14'), false);
  assert.equal(host.provides('IconQuestionOutline14'), false);
  // 并确认真实使用的名字能查到（证明核验路径有效，不是恒假）。
  for (const name of usedPrimitives(readFileSync(CLIENT, 'utf8'))) {
    assert.equal(host.provides(name), true, `${name} 应当能在宿主制品里查到`);
  }
});

test('宿主前端 bundle 以包名注册 primitives 模块，client.js 的 require 运行时可解析', (t) => {
  // 这条只在发行树有前端产物时成立；独立包安装（CI）没有浏览器模块表，按缺环境跳过。
  const frontendDir = hostPackageDir(FRONTEND);
  if (frontendDir === undefined) {
    t.skip('宿主前端产物不可解析（离线环境或只装了独立包）');
    return;
  }
  const names = frontendPrimitivesNames(frontendDir);
  // 尺寸变体图标与无尺寸的 Menu/表单基元同时在场，且没有任何像素后缀旧名。
  assert.equal(names.includes('IconInfoOutlineRegular'), true);
  assert.equal(names.includes('IconWarningOutlineRegular'), true);
  assert.equal(names.includes('Menu'), true);
  assert.deepEqual(names.filter((name) => /^Icon\w*\d+$/u.test(name)), [], '宿主 primitives 不得含像素后缀图标名');
});

test('client.js 图标引用收敛：设置界面帮助/警告图标走宿主基元，其余内联', () => {
  const source = stripComments(readFileSync(CLIENT, 'utf8'));
  // 字段帮助按钮统一用官方 IconInfoOutlineRegular（12px），分置醒目提示行用官方
  // IconWarningOutlineRegular（12px，design §7.2.0 宿主连接指示器同款配对），不自造图标；
  // 多选触发器的下箭头仍内联 SVG（宿主图标名无像素后缀变体，引用即崩溃）。
  const iconRefs = [...source.matchAll(/primitives\.(Icon\w*)/gu)].map((match) => match[1]);
  // 只核对分类与已知崩溃形态，不冻结无关组件的数量或整段源码：新增合法尺寸变体图标不应误红。
  for (const name of iconRefs) {
    assert.match(name, /^Icon[A-Za-z0-9]*?(?:Regular|Medium|Artwork)$/u, `${name} 应是宿主尺寸变体名，不得使用像素后缀旧名`);
    assert.equal(/\d+$/u.test(name), false, `${name} 不得以像素数字结尾`);
  }
  assert.ok(iconRefs.includes('IconWarningOutlineRegular'), '警告图标应走宿主基元');
  assert.ok(iconRefs.includes('IconInfoOutlineRegular'), '帮助图标应走宿主基元');
  const menuRefs = [...source.matchAll(/primitives\.(Menu\w*)/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(menuRefs)], ['Menu'], 'Menu 无尺寸变体命名；若新增其他 Menu 基元应显式复核');
  assert.equal(/const ChevronDownIcon = /u.test(source), true, '内联下箭头组件缺失');
  assert.equal(/const QuestionIcon = /u.test(source), false, '源码不得定义自造问号图标（QuestionIcon 零定义）');
});
