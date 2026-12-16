/**
 * 客户端半边对宿主 `@deepseek-ai/dsh-client-ui-primitives` 的引用核验。
 *
 * 存在的理由：宿主图标用尺寸变体命名（`IconXxxOutline` + `Regular`/`Medium`/`Artwork`），带像素后缀的
 * 旧式名（如 `IconXxxOutline14`）在宿主里不存在；`jsx(undefined)` 触发 React #130
 * 「Element type is invalid」，槽条目**整条崩溃且页面静默空白**（宿主 renderer 的
 * 报错模板：`slot entry crashed in '<slotKey>'`），使用该基元的挂点因此完全不渲染
 * （primitives 并非只用于设置卡片：设置卡片 `plugins.bundle.config` 用 `SettingsValueField`、
 * `Tag` 与帮助图标 `IconInfoOutlineRegular`；composer 下拉引 `Menu`，其提示行与设置卡的全局
 * 提示共用 `modelIssueLine`，渲染警告图标 `IconWarningOutlineRegular`。`Menu` 无尺寸变体命名，
 * 不涉像素后缀崩溃面；审批卡片与记录视图不引任何 primitives，不受此影响）。
 *
 * 宿主制品的形状（本线核对对象 DSH 0.3.0-rc.1 与 rc.2，design §0，两版一致）：primitives 是一个
 * 客户端包，`package.json` 的 `exports["./client"]` 指向它的客户端 bundle；bundle 以
 * `window.__ModuleLoader__.load({ id: "<包名>", factory: require => { … exports.<名字> = …; return module.exports } })`
 * 向宿主模块装载器登记，所以 client.js 里的 `require("@deepseek-ai/dsh-client-ui-primitives")`
 * 在运行时拿到的就是这个 `exports` 对象，`exports.<名字>=` 赋值的键就是对外提供的名字。
 * 包根入口（`exports["."]`）只是宿主端 `immediately` 行的空 `apply`，不含组件导出，不能拿它核对。
 *
 * 本测试把「我们引用的每个 primitives 名字都必须真的存在于宿主客户端 bundle 的导出里」变成一条
 * **能失败**的断言：按 `exports` 映射定位入口文件，核对注册的包名，并把 `exports.<名字>=…;`
 * 赋值块取成导出名清单。宿主包不可解析时跳过（离线环境）；文件可读但形状认不出时明确失败，不跳过：
 * 那是宿主产物或打包格式变了，不是缺环境。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT = join(here, '..', 'client.js');
const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives';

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

/** `exports` 条目的运行时目标：字符串形式，或条件对象里的 default／import／require。 */
function entryTargetOf(entry) {
  if (typeof entry === 'string') return entry;
  if (entry === null || typeof entry !== 'object') return undefined;
  return entry.default ?? entry.import ?? entry.require;
}

/**
 * 客户端实现入口（相对包目录）：先取 `exports["./client"]`，其次 `exports["."]`，最后 `main`。
 * @param {object} manifest - 包的 `package.json`。
 * @returns {{subpath: string, file: string} | undefined} `subpath` 是用于说明制品来源的子路径。
 */
function clientEntryOf(manifest) {
  const table = manifest.exports !== null && typeof manifest.exports === 'object' && !Array.isArray(manifest.exports)
    ? manifest.exports
    : {};
  for (const [key, subpath] of [['./client', '/client'], ['.', '']]) {
    const target = entryTargetOf(table[key]);
    if (typeof target === 'string') return { subpath, file: target };
  }
  return typeof manifest.main === 'string' ? { subpath: ' (main)', file: manifest.main } : undefined;
}

/**
 * 客户端 bundle 向宿主登记的模块名与导出名。
 * 定位不依赖压缩后的变量名：模块名取 `__ModuleLoader__.load({ id: … })`，导出名取连续的
 * `exports.<名字>=…;` 赋值块（rolldown 的 CommonJS 输出把全部导出写成一段连续赋值）。
 * @param {string} text - 客户端 bundle 全文。
 * @returns {{id: string, names: string[]}} 登记的模块名与导出名；形状认不出时抛错（宿主产物变了，不是缺环境）。
 */
function clientBundleExports(text) {
  const load = /__ModuleLoader__\.load\(\{\s*id\s*:\s*([`'"])([^`'"]+)\1/u.exec(text);
  assert.ok(load !== null, `客户端 bundle 不是 window.__ModuleLoader__.load({ id, … }) 形状：宿主客户端装载格式变了，核验器需同步更新`);
  const statements = [...text.matchAll(/exports\.([A-Za-z_$][\w$]*)=[^;{}]*;/gu)];
  assert.ok(statements.length > 0, `客户端 bundle（登记名 ${load[2]}）里没有 exports.<名字>=… 赋值块：宿主客户端装载格式变了，核验器需同步更新`);
  for (let index = 1; index < statements.length; index += 1) {
    const previous = statements[index - 1];
    assert.equal(
      statements[index].index,
      previous.index + previous[0].length,
      `客户端 bundle 的 exports.<名字>=… 不是一段连续赋值（第 ${index + 1} 条前有其他内容）：可能混入嵌套模块的 exports，核验器需同步更新`,
    );
  }
  return { id: load[2], names: statements.map((match) => match[1]) };
}

/**
 * 取宿主 primitives 制品：按包的 `exports` 映射读客户端入口，再取登记名与导出名。
 * @returns {{origin: string, id: string, names: string[]} | undefined} 包不可解析时返回 `undefined`。
 */
function hostArtifact() {
  const primitivesDir = hostPackageDir(PRIMITIVES);
  if (primitivesDir === undefined) return undefined;
  const manifest = JSON.parse(readFileSync(join(primitivesDir, 'package.json'), 'utf8'));
  const entry = clientEntryOf(manifest);
  assert.ok(entry !== undefined, `${PRIMITIVES}/package.json 没有客户端入口（exports["./client"]、exports["."] 与 main 都缺）：宿主包布局变了，核验器需同步更新`);
  const text = readFileSync(join(primitivesDir, entry.file), 'utf8');
  return { origin: `${PRIMITIVES}${entry.subpath}`, ...clientBundleExports(text) };
}

/**
 * 制品是否提供该名字；取不到制品时跳过用例。
 * @param {object} t - 测试上下文。
 * @returns {{artifact: {origin: string, id: string, names: string[]}, provides: (name: string) => boolean} | undefined}
 */
function artifactOrSkip(t) {
  const artifact = hostArtifact();
  if (artifact === undefined) {
    t.skip('宿主 primitives 包不可解析（离线环境）');
    return undefined;
  }
  const names = new Set(artifact.names);
  return { artifact, provides: (name) => names.has(name) };
}

test('client.js 引用的每个 primitives 名字都存在于宿主客户端 bundle 的导出里', (t) => {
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

test('primitives 客户端 bundle 以包名向宿主模块装载器登记，client.js 的 require 运行时可解析', (t) => {
  const host = artifactOrSkip(t);
  if (host === undefined) return;
  // client.js 用 `require("@deepseek-ai/dsh-client-ui-primitives")` 取基元，登记名必须正是这个包名。
  assert.equal(host.artifact.id, PRIMITIVES, `客户端 bundle 登记名是 ${host.artifact.id}，client.js 按包名 require 解析不到（制品来源 ${host.artifact.origin}）`);
  const names = host.artifact.names;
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
