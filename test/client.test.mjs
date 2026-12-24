import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// 客户端测试不加载服务端审阅器（W0 基线下 lib/ 正在迁移）：该回落句是记录协议常量，
// 文本由 lib/reviewer.js 的 DEFAULT_RATIONALE 固定，客户端只按原值识别，不复制其逻辑。
const DEFAULT_RATIONALE = 'No rationale provided by the reviewer.';
import { COPY_FACTS, FACT_KINDS, SUBCONDITION_IDS, NEGATIVE_RELATION_IDS, QUANTITY_IDS, PARTICIPANT_IDS, copyFactFailures } from './helpers/copy-facts.mjs';
import { copyRowOf, linesOf, placeholdersOf, parseRequirements } from './helpers/copy-source.mjs';
import { checkModeHelpFacts } from './helpers/mode-copy-facts.mjs';
import { Config, normalizeConfig, validateEffectiveConfig } from '../lib/config.js';
// 记录视图的端到端用例读取真实记录存储（只依赖 Node 文件系统，不接触宿主），核对磁盘上的记录显示成什么。
import { createTraceStore } from '../lib/runtime/trace-store.js';
import { traceRow, traceDetail, pendingEntry, getStateResult } from './fixtures/server-shapes.mjs';
// 决定归属用例用真实运行时产出记录（只依赖 Node 文件系统），按 RPC 结果 schema 投影后交给界面渲染。
import { harness } from './helpers/runtime-harness.mjs';
import { traceRecordsResultSchema, traceRecordResultSchema } from '../typert.host.js';

/** 渲染期望从真实字典模板组装；事实和固定名称另有独立断言，普通句不再转抄。 */
function warningText(dict, key, { configured = '', reason = '', layer, model = '' }) {
  const layerText = dict[`layer.${layer}`];
  const template = dict[key]
    .replace('{configured}', () => configured)
    .replace('{model}', () => configured)
    .replace('{reason}', () => reason);
  const fallbackKeys = ['warn.modelIssue.global', 'warn.modelIssue.rule', 'warn.modelIssue.session'];
  if (fallbackKeys.includes(key)) {
    const suffix = model
      ? dict['warn.modelIssue.fallback'].replace('{model}', () => model).replace('{source}', () => layerText)
      : dict['warn.modelIssue.noFallback'];
    return template.replace(/\s*(?:实际使用：|Currently using:)\s*\{effective\}[。.]\s*$/u, '') + (/[\u3400-\u9fff]/u.test(template) ? '' : ' ') + suffix;
  }
  return template;
}

/** 文件级收尾：清掉最后一个用例留下的轮询定时器，否则测试进程不退出。 */
after(() => {
  cleanupEffects();
  // 插件级 effect 清理（跨会话徽标管理器的 dispose 等）：替身 ctx.effect 收集的清理器
  // 统一执行——管理器节拍定时器否则会让测试进程不退出（侧栏待审批标记测试卫生）。
  for (const dispose of ctxEffectDisposers.splice(0)) {
    try {
      dispose();
    } catch {
      // 清理器幂等；失败不阻断其余清理。
    }
  }
});

/** makeCtx 替身 ctx.effect 收集到的清理器（真实 cordis 在上下文销毁时执行）。 */
const ctxEffectDisposers = [];

/** 客户端半是加载器脚本（无 import/export），用 `new Function` 在受控 window 下求值。 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/** 最小 react 替身：调用顺序稳定的 useState，支持跨次渲染读回更新。 */
let hookStates = [];
/** ref 槽：与 `hookStates` 平行，跨渲染持久。 */
let hookRefs = [];
let hookIndex = 0;
/** 副作用清理函数：替身同步执行副作用，返回值（清理函数）收在这里，文件结束时统一执行。 */
let effectCleanups = [];
const reactStub = {
  useState: (initial) => {
    const index = hookIndex;
    hookIndex += 1;
    if (!(index in hookStates)) hookStates[index] = typeof initial === 'function' ? initial() : initial;
    // 延迟回包只能更新原组件，不能在 resetHooks 后写进另一个组件的同号槽位。
    const states = hookStates;
    const setValue = (value) => {
      states[index] = typeof value === 'function' ? value(states[index]) : value;
    };
    return [states[index], setValue];
  },
  useEffect: (fn) => {
    // 替身同步执行副作用：异步 setState 由用例用 tick 推进后重新渲染读取。
    // 清理函数必须收集起来：组件里的轮询定时器否则会一直挂着，测试进程不退出。
    const cleanup = fn();
    if (typeof cleanup === 'function') effectCleanups.push(cleanup);
  },
  useRef: (initial) => {
    // ref 必须跨渲染持久（与 useState 同理）：每次渲染都新建对象会让"签名守卫"这类写法失效，
    // 测出来的行为与真实 React 不符。
    const index = hookIndex;
    hookIndex += 1;
    if (!(index in hookRefs)) hookRefs[index] = { current: initial };
    return hookRefs[index];
  },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useId: () => 'id',
  Fragment: Symbol('Fragment'),
};

/**
 * 执行并清空已收集的副作用清理函数。
 * @returns {void}
 */
function cleanupEffects() {
  for (const cleanup of effectCleanups.splice(0)) cleanup();
}

/**
 * 重置钩子存储；每个用例开头调用，避免用例间状态串味。
 * @returns {void}
 */
function resetHooks() {
  cleanupEffects();
  hookStates = [];
  hookRefs = [];
  hookIndex = 0;
}

/**
 * 渲染一个组件；每次渲染前重置钩子游标。
 * @param {Function} component - 组件。
 * @param {object} props - 属性。
 * @returns {object | null} 元素树。
 */
function render(component, props) {
  hookIndex = 0;
  return component(props);
}

/** 最小 jsx-runtime 替身：返回可断言的普通对象树。第三参 key 与真 runtime 同样归入 props.key（显式 props.key 优先）。 */
const jsxStub = {
  jsx: (type, props, key) => ({ type, props: key === undefined || props?.key !== undefined ? props : { ...props, key } }),
  jsxs: (type, props, key) => ({ type, props: key === undefined || props?.key !== undefined ? props : { ...props, key } }),
  Fragment: reactStub.Fragment,
};

/** 最小 primitives 替身：图标、菜单与官方字段组件都渲染成可查找的标记。 */
const primitivesStub = {
  Menu: function Menu(props) {
    return { type: 'Menu', props };
  },
  // 设置界面的三个基元——官方数字字段、胶囊 Tag、信息图标（requirements §6.1／design §7.2）。
  SettingsValueField: function SettingsValueField(props) {
    return { type: 'SettingsValueField', props };
  },
  Tag: function Tag(props) {
    return { type: 'Tag', props };
  },
  IconInfoOutlineRegular: function IconInfoOutlineRegular(props) {
    return { type: 'IconInfoOutlineRegular', props };
  },
  // 分置醒目提示行的警告图标（design §7.2.0；size=12 与说明按钮同规格）。
  IconWarningOutlineRegular: function IconWarningOutlineRegular(props) {
    return { type: 'IconWarningOutlineRegular', props };
  },
  // 风险、错误与故障分级的图标（requirements §6.1 第 390 行）。
  IconWarningTriangleOutlineRegular: function IconWarningTriangleOutlineRegular(props) {
    return { type: 'IconWarningTriangleOutlineRegular', props };
  },
  IconCloseCircleFillRegular: function IconCloseCircleFillRegular(props) {
    return { type: 'IconCloseCircleFillRegular', props };
  },
};

/**
 * 求值 client.js 并取回 factory 产物。
 * @returns {object} 模块导出（`apply` / `inject`）。
 */
function loadClient(source = SOURCE, windowExtras = {}) {
  let definition;
  const sandbox = { __ModuleLoader__: { load: (value) => { definition = value; } }, ...windowExtras };
  // eslint-disable-next-line no-new-func
  new Function('window', source)(sandbox);
  return definition.factory((name) => {
    if (name === 'react') return reactStub;
    if (name === 'react/jsx-runtime') return jsxStub;
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub;
    throw new Error(`client.js 只能 require 模块表里的包，收到：${name}`);
  });
}

/**
 * 深度优先查找第一个指定 type 的节点。
 * @param {unknown} node - 元素树根。
 * @param {string} type - 目标 type。
 * @returns {object | undefined} 节点。
 */
function findNode(node, type) {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, type);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (node.type === type) return node;
  return findNode(node.props?.children, type);
}

/**
 * 构造客户端上下文替身。
 * @param {object} [options] - 选项。
 * @returns {object} 上下文与可观测记录。
 */
function makeCtx(options = {}) {
  const registrations = [];
  const injected = [];
  const dictionaries = [];
  const formGets = [];
  const servedWatches = [];
  const liveSlotEntries = new Set();
  const writes = [];
  const initial = options.snapshot ?? { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true };
  // 快照按宿主语义演进：mutate 成功后推送全新快照对象（revision+1、user 层物化/删除）。
  // options.unsetRewrite='inherited' 模拟宿主把单个字段的 unset 改写为继承值（用户层路径仍在，
  // design B §7 unset 失败对照）；默认模拟宿主删除用户层键（整节无其他覆盖时的真实删除）。
  let current = initial;
  const listeners = new Set();
  const cloneInto = (target, source) => {
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, structuredClone(source));
  };
  const applyPath = (root, keys, action, payload) => {
    let cursor = root;
    for (const key of keys.slice(0, -1)) {
      if (typeof cursor[key] !== 'object' || cursor[key] === null) cursor[key] = {};
      cursor = cursor[key];
    }
    if (keys.length === 0) return;
    if (action === 'delete') delete cursor[keys[keys.length - 1]];
    else cursor[keys[keys.length - 1]] = structuredClone(payload);
  };
  const pathValue = (root, keys) => {
    let cursor = root;
    for (const key of keys) {
      if (cursor === undefined || cursor === null || typeof cursor !== 'object') return undefined;
      cursor = cursor[key];
    }
    return cursor;
  };
  const scope = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // ConfigFormController 语义：宿主拒绝时解为 false 而不抛错。
    // options.mutateRejects=true 模拟拒绝（快照不变化——recovery 已把宿主状态回读一致）；
    // options.mutateError=… 模拟抛错（真实原因路径，供保存失败前缀断言）。
    // pushOps：绕过 mutate 直接应用并推送新快照（设置保存生效层核对超时测试的迟到推送路径）。
    mutate: async (ops) => {
      if (options.mutateRejects === true) return false;
      if (options.mutateError !== undefined) throw options.mutateError;
      for (const op of ops) writes.push(op);
      // options.mutateSilent=true：宿主收单但不推新快照（设置保存生效层核对主诉形态——确认等待悬置）。
      if (options.mutateSilent === true) return true;
      return pushOps(ops);
    },
  };
  const pushOps = async (ops) => {
    const next = {
      status: 'ready',
      value: structuredClone(current.value),
      base: structuredClone(current.base),
      user: structuredClone(current.user),
      revision: current.revision + 1,
      writable: true,
    };
    for (const op of ops) {
      const keys = Array.isArray(op.path) ? op.path : [op.path];
      if (op.op === 'unset') {
        if (options.unsetRewrite === 'inherited') {
          // 宿主写回继承值：用户层路径仍在（覆盖未移除），组合层生效值＝基础层值。
          applyPath(next.user, keys, 'set', pathValue(next.base, keys));
        } else {
          applyPath(next.user, keys, 'delete');
        }
        if (!options.unsetLag) {
          applyPath(next.value, keys, 'delete');
          const baseValue = pathValue(next.base, keys);
          if (baseValue !== undefined) applyPath(next.value, keys, 'set', baseValue);
        }
      } else {
        applyPath(next.user, keys, 'set', op.value);
        // options.effectiveLag=true：宿主物化滞后形态（设置保存生效层核对生效层核对）——用户层已写入、
        // 生效层仍持旧值（value 不随本次写入更新）。
        if (options.effectiveLag !== true) applyPath(next.value, keys, 'set', op.value);
      }
    }
    current = next;
    for (const listener of listeners) listener();
    return true;
  };
  /**
   * 模拟网关调用：载荷是单一 `args` 对象。
   * @param {string} channel - 通道。
   * @param {string} endpoint - 端点。
   * @param {object} payload - 载荷。
   * @returns {Promise<object>} 应答。
   */
  const rpc = async (channel, endpoint, payload) => {
    if (options.call !== undefined) return options.call(endpoint, payload?.args, payload);
    if (options.probeOk === false) throw new Error('no host bridge');
    // 送审保护生效状态（恢复默认预览迁移）：默认桩＝现行服务端、默认保护（enabledSource=default →
    // 无常驻来源行，页面与既有断言形态一致）；RPC 失败形态由 options.call 定向构造。
    if (endpoint === 'approveForMe/reviewProtectionState') {
      return {
        ok: true,
        value: { ok: true, enabled: true, enabledSource: 'default', patternSource: 'default', categories: { operation: true, history: true, local: true }, askOnFailure: true, notes: [] },
      };
    }
    return { ok: true, value: { state: 'unknown', terminal: true } };
  };
  const ctx = {
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === "function") ctxEffectDisposers.push(dispose);
      return () => {};
    },
    locale: {
      register: (ns, dicts) => {
        dictionaries.push({ ns, dicts });
        if (ns === 'approve-for-me' && dicts !== undefined && dicts !== null) LAST_DICTS = dicts;
        return () => {};
      },
    },
    slots: {
      inject: (key, callback) => {
        injected.push(key);
        callback();
        return () => {};
      },
      // 宿主 SlotCore 的 list 槽语义（rc.5 实码考证）：同 id＋同 priority 再注册直接抛错（无 keyed
      // 替换）；注销器移除存活条目。凡带 id 的条目按此仿真——页签换词必须走 dispose→register，
      // 直接重注册的旧实现形态在此替身下会因抛错被插件静默吞掉、条目数不增而测试变红。
      register: (slotOptions, component) => {
        if (slotOptions.id !== undefined) {
          const key = `${slotOptions.name}|${slotOptions.id}|${slotOptions.priority ?? 0}`;
          if (liveSlotEntries.has(key)) {
            throw new Error(`list slot "${slotOptions.name}" already has an entry with id "${slotOptions.id}" at priority ${slotOptions.priority ?? 0}`);
          }
          registrations.push({ options: slotOptions, component });
          liveSlotEntries.add(key);
          let disposed = false;
          return () => {
            if (!disposed) {
              disposed = true;
              liveSlotEntries.delete(key);
            }
          };
        }
        registrations.push({ options: slotOptions, component });
        return () => {};
      },
    },
    connection: {
      rpc: {
        call: (channel, endpoint, payload) => rpc(channel, endpoint, payload),
      },
    },
    // configForms 服务：get(entryId) 返回控制器；whileServed(namespaces, register)
    // 在任一命名空间被服务时即 register(servedSet) 一次。默认模拟「已服务」立即注册；
    // options.unserved=true 模拟宿主未服务本命名空间（不调 register——卡片不应挂载）。
    configForms: {
      get: (entryId) => {
        formGets.push(entryId);
        return scope;
      },
      whileServed: (namespaces, register) => {
        servedWatches.push([...namespaces]);
        if (options.unserved === true) return () => {};
        const off = register(new Set(namespaces));
        return () => {
          if (typeof off === 'function') off();
        };
      },
    },
    sessions: {
      list: {
        // options.sessionList：会话列表快照的其余字段（ids／byId／phase），供侧栏跟踪与委派子代理判定用例注入。
        getSnapshot: () => ({ current: options.currentSession ?? '', ...(options.sessionList ?? {}) }),
        subscribe: () => () => {},
      },
    },
    // uiSession 服务（design §12.5 待决交互登记）：默认不提供（旧宿主形态——客户端必须可选链降级）；
    // 用例传入替身时照原样挂到 ctx 上，publish 生命周期才可观测。
    ...(options.uiSession !== undefined ? { uiSession: options.uiSession } : {}),
  };
  /**
   * 定向快照推送：变换整份快照（可独立改 user／value 两层——pushOps 只能按 op 同步写
   * 两层，无法构造「用户层已写、生效层物化错误值／曾物化后消失」形态）。
   */
  const pushSnapshot = async (mutate) => {
    const next = {
      status: 'ready',
      value: structuredClone(current.value),
      base: structuredClone(current.base),
      user: structuredClone(current.user),
      revision: current.revision + 1,
      writable: true,
    };
    mutate(next);
    current = next;
    for (const listener of listeners) listener();
  };
  return { ctx, registrations, injected, dictionaries, formGets, servedWatches, scope, writes, pushOps, pushSnapshot, setEffectiveLag: (value) => { options.effectiveLag = value; }, rpcCall: (endpoint, args) => rpc('/api', endpoint, { args }) };
}

/** 等一次微任务与探针 promise。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 手摇 promise 的放行端：乱序用例按反例时序逐个结算在飞 RPC，验证迟到回包不覆盖新结果。
 * @returns {{promise: Promise<unknown>, resolve: (value: unknown) => void}} 可单独放行的 promise。
 */
function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

/**
 * 深度优先收集全部满足谓词的节点。
 * @param {unknown} node - 元素树根。
 * @param {(entry: object) => boolean} predicate - 判定。
 * @returns {object[]} 命中节点。
 */
function findAllNodes(node, predicate) {
  const hits = [];
  const visit = (current) => {
    if (current === null || typeof current !== 'object') return;
    if (Array.isArray(current)) {
      for (const child of current) visit(child);
      return;
    }
    if (predicate(current)) hits.push(current);
    visit(current.props?.children);
  };
  visit(node);
  return hits;
}

/**
 * 按 class 名查找全部节点。
 * @param {unknown} node - 元素树根。
 * @param {string} className - class 名。
 * @returns {object[]} 命中节点。
 */
function findAllByClass(node, className) {
  return findAllNodes(node, (entry) => String(entry.props?.className ?? '').split(' ').includes(className));
}

/**
 * 按 class 名查找第一个节点。
 * @param {unknown} node - 元素树根。
 * @param {string} className - class 名。
 * @returns {object | undefined} 节点。
 */
function findByClass(node, className) {
  return findAllByClass(node, className)[0];
}

/**
 * 把元素树里的文本拼成一段（忽略属性与空节点），用于断言两段触发器的合并文本。
 * @param {unknown} node - 元素树根或子树。
 * @returns {string} 拼接后的文本。
 */
function flatText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flatText).join('');
  if (node.props && node.props.children !== undefined) return flatText(node.props.children);
  return '';
}

/**
 * 规则表／并发行内单元格（`.dsafm_cell`）的控件：第一个孩子是列名元素，第二个孩子是控件或堆叠容器。
 * @param {object} cell - `.dsafm_cell` 元素。
 * @returns {object} 控件元素。
 */
function cellControl(cell) {
  return cell.props.children[1];
}

/**
 * 按元素树解析控件的可访问名称：aria-labelledby 逐 id 取被引用元素的文字，否则取 aria-label，
 * 再否则取自身文字（与浏览器名称计算同序，不依赖 CSS 显隐）。
 * @param {object} tree - 渲染树根。
 * @param {object} control - 控件元素。
 * @returns {string} 可访问名称。
 */
function accessibleName(tree, control) {
  const labelledby = control.props['aria-labelledby'];
  if (typeof labelledby === 'string' && labelledby.length > 0) {
    return labelledby
      .split(' ')
      .map((id) => flatText(findAllNodes(tree, (node) => node.props?.id === id)[0]))
      .join(' ');
  }
  if (typeof control.props['aria-label'] === 'string') return control.props['aria-label'];
  return flatText(control);
}

/**
 * 渲染设置卡片并取稳定树：表单恒渲染、无折叠步骤；两次渲染＋tick 维持与时钟相关的副作用节奏。
 * @param {Function} component - 卡片组件。
 * @param {object} props - 属性。
 * @returns {Promise<object>} 渲染后的元素树。
 */
async function expandCard(component, props) {
  // 表单恒渲染，无折叠步骤：两次渲染＋tick 维持与时钟相关的副作用节奏。
  render(component, props);
  await tick();
  hookIndex = 0;
  render(component, props);
  await tick();
  await tick();
  hookIndex = 0;
  return render(component, props);
}

test('设置加载期间保留跨页定位请求，展开后聚焦表格字段而不是不可聚焦的容器', async () => {
  resetHooks();
  const pending = Promise.withResolvers();
  const env = makeCtx({ call: (endpoint) => endpoint.endsWith('/getState') ? pending.promise : Promise.resolve({ ok: true, value: {} }) });
  loadClient().apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, ...card.options.inject() };
  let taken = 0;
  props.takeLocateField = () => ++taken === 1 ? 'concurrency.models' : null;
  const draw = () => render(card.component, props);
  draw();
  await tick();
  assert.equal(taken, 0);
  pending.resolve({ ok: true, value: {} });
  await tick();
  draw();
  assert.equal(taken, 1);
  const previous = globalThis.document;
  const actions = [];
  try {
    globalThis.document = { getElementById: (id) => ({ tabIndex: -1, scrollIntoView: () => actions.push('scroll'), focus: () => actions.push(id) }) };
    const tree = draw();
    assert.equal(findAllByClass(tree, 'dsafm_group_head').find((node) => node.props['aria-controls'] === 'dsafm-group-concurrency').props['aria-expanded'], true);
    assert.deepEqual(actions, ['scroll', 'approve-for-me-field-concurrency-models']);
    assert.equal(env.writes.length, 0);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('设置从加载中切换到可编辑表单时，父组件 Hook 的数量和顺序不变', async (t) => {
  resetHooks();
  const env = makeCtx();
  loadClient().apply(env.ctx);
  const { component } = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const order = [];
  for (const key of Object.keys(reactStub).filter((key) => key.startsWith('use'))) {
    const hook = reactStub[key];
    t.mock.method(reactStub, key, (...args) => { order.push(key); return hook(...args); });
  }
  assert.ok(findByClass(render(component, props), 'dsafm_form_blocked'));
  const loading = order.splice(0);
  assert.ok(loading.includes('useEffect'));
  await tick();
  assert.ok(findByClass(render(component, props), 'dsafm_save'));
  assert.deepEqual(order, loading);
});

test('client.js 只 require 模块表里的包名', () => {
  const client = loadClient();
  assert.deepEqual(client.inject, ["slots", "locale", "connection", "configForms", "sessions", "uiSession"]);
  assert.equal(typeof client.apply, 'function');
});

test('注册五个挂点：设置卡片、composer 下拉、输入条上方接管审批卡、审批卡片关联命令（抢 seat）、会话视图', async () => {
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  await tick();
  assert.deepEqual(env.dictionaries.map((entry) => entry.ns), ['approve-for-me']);
  const names = env.registrations.map((entry) => entry.options.name);
  assert.deepEqual(names, ['plugins.bundle.config', 'conversation.input.left', 'conversation.input.dock', 'conversation.approval.detail', 'conversation.view']);
  assert.equal(env.injected.length, 5);
  // 设置表单走 keyed 槽（落点唯一）：键 = 包名；控制器以行 id（不是槽位键）获取，不注册 `plugins.row.config`。
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  assert.equal(card.options.key, 'dsh-approve-for-me');
  assert.deepEqual(env.servedWatches, [['approve-for-me'], ['approve-for-me']], 'whileServed 看守的两个生命周期（设置卡＋页签标签换语言）都只守本命名空间');
  assert.equal(env.injected[0], 'plugins.bundle.config');
  // 接管审批卡（需求增补 H7，design §12.5）：`conversation.input.dock` 是 `list` 座位，
  // `order` 10 位于宿主待办条（0）与排队条（20）之间；会话作用域、不抢 seat。
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  assert.equal(dock.options.id, 'approve-for-me');
  assert.equal(dock.options.order, 10);
  assert.equal(dock.options.priority, undefined, 'list 座位不需要抢 seat，不写 priority');
  assert.equal(typeof dock.component, 'function');
  // `conversation.approval.detail` 是 `single`：既有占用者（`ApprovalCommand`）priority 为 0，
  // 只有负数才能成为 `entriesOfSlot[0]`。
  const detail = env.registrations.find((entry) => entry.options.name === 'conversation.approval.detail');
  assert.equal(typeof detail.options.priority, 'number');
  assert.ok(detail.options.priority < 0, `priority 必须是负数，实际 ${detail.options.priority}`);
  // 该 seat 的 owner props 只有 `callId`，标准 props 里要用 `useChat` 自己渲染命令。
  assert.equal(typeof detail.component, 'function');
  // 会话视图（design §8.5）：`list` 座位按 priority 再 order 升序，20 排在 chat(0)/trajectory(10) 之后；
  // label 是 thunk（宿主 resolveSlotLabel 会调用它），注册时机早于字典也会安全退回键名。
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  assert.equal(view.options.id, 'approve-for-me');
  assert.equal(view.options.order, 20);
  assert.equal(view.options.priority, undefined, 'list 座位不需要抢 seat，不写 priority');
  assert.equal(typeof view.options.label, 'function');
  assert.equal(view.options.label(), 'view.review', 'label 走字典键（无 locale.bind 时退回键名）');
  assert.equal(typeof view.component, 'function');
});

test('中英字典齐备：每个字段都有 help 与 hint 键，覆盖组文案成对', async () => {
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const keys = Object.keys(dicts.zh).filter((key) => key.startsWith('help.'));
  assert.ok(keys.length >= 15, `help 键太少：${keys.length}`);
  for (const key of keys) {
    assert.equal(typeof dicts.en[key], 'string', `英文缺 ${key}`);
    assert.ok(dicts.en[key].length > 0, `英文 ${key} 为空`);
  }
  // 下列 18 项是基础字段抽查，不是 FIELDS 全集：15 个 FIELDS 普通行样例＋预设/模型/父映射 3 个结构化字段，
  // 每项必须有常驻说明 `hint.<path>` 与展开帮助 `help.<path>`；FIELDS 当前行集（含并发、上下文、可信
  // 补取、证据开关与预算键）以 client.js 的 FIELDS 定义为准，help/hint 覆盖不由此循环断言。
  for (const path of ['mode', 'fallback', 'reviewer.timeoutMs', 'rules.h2Mode', 'reviewer.allowShareReads', 'ui.cardStyleDuringReview', 'trigger.subagents', 'allowEscalationTo', 'concurrency.max', 'concurrency.perTask', 'reviewer.parentModelRules', 'concurrency.models', 'language.ui', 'ui.inject', 'ui.trace.capture', 'ui.trace.diskKeepSessions', 'ui.trace.ownView', 'reviewer.model', 'trigger.presets']) {
    assert.ok(dicts.zh[`help.${path}`], `缺中文 help 键 help.${path}`);
    assert.ok(dicts.en[`help.${path}`], `缺英文 help 键 help.${path}`);
    assert.ok(dicts.zh[`hint.${path}`], `缺中文 hint 键 hint.${path}`);
    assert.ok(dicts.en[`hint.${path}`], `缺英文 hint 键 hint.${path}`);
    assert.notEqual(dicts.zh[`hint.${path}`], dicts.zh[`help.${path}`], `hint.${path} 不应照抄 help 全文`);
  }
  // 反向：不该存在 `card.help.*` 这类错前缀键。
  for (const key of Object.keys(dicts.zh)) {
    assert.equal(key.startsWith('card.help.'), false, `前缀写错的 help 键：${key}`);
  }
  // 覆盖组文案（官方词表）：「已单独设置」「恢复默认」（含字段级无障碍名称）与新校验提示，中英成对。
  for (const key of ['card.override', 'card.resetField', 'card.resetField.aria', 'card.save', 'card.clearUnlimited', 'validate.positiveInt', 'validate.seconds', 'validate.unlimited', 'validate.rowMaxRequired', 'option.unlimited', 'configFix.concurrency.max', 'configFix.concurrency.models.max', 'group.core', 'group.safety', 'group.concurrency', 'group.records', 'summary.core', 'summary.safety', 'summary.concurrency', 'summary.records']) {
    assert.ok(dicts.zh[key], `缺中文 ${key}`);
    assert.ok(dicts.en[key], `缺英文 ${key}`);
  }
  // 退役键零命中（字典侧）——分区标题、全局重置、当前生效值、已保存横幅、旧保存确认整句、旧统一数字错误句（design §2.5/§2.8）。
  for (const key of ['card.resetAll', 'card.resolved', 'card.saved', 'card.invalid', 'card.invalidNumber', 'card.section.trigger', 'card.section.model', 'card.section.advanced', 'card.confirmTimeout', 'card.reread', 'card.unresetNote', 'card.verifyMismatch', 'card.verifyEffectiveMismatch', 'detail.decisionReason']) {
    assert.equal(dicts.zh[key], undefined, `退役键不得存在：${key}`);
    assert.equal(dicts.en[key], undefined, `英文退役键不得存在：${key}`);
  }
});

test('设置卡数据源：configForms 以行 id 取控制器，whileServed 管理挂载生命周期', () => {
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  // 注入槽是 thunk：渲染器解析条目时才求值，故测试显式调用一次。
  const injectedProps = card.options.inject();
  assert.ok(
    env.formGets.length >= 1 && env.formGets.every((id) => id === 'approve-for-me'),
    '控制器以行 id（命名空间）获取，不是槽位键',
  );
  assert.equal(injectedProps.scope, env.scope, '注入的 scope 是 configForms.get 的返回值');
  assert.equal(typeof injectedProps.rpcCall, 'function');
});

test('宿主未服务命名空间时不挂设置卡（whileServed 管理生命周期），其余挂点不受影响', async () => {
  const client = loadClient();
  const env = makeCtx({ unserved: true });
  client.apply(env.ctx);
  await tick();
  const names = env.registrations.map((entry) => entry.options.name);
  assert.equal(names.includes('plugins.bundle.config'), false, '未服务时不应注册设置表单');
  assert.deepEqual(env.formGets, [], '未服务时不应请求控制器');
  for (const name of ['conversation.input.left', 'conversation.input.dock', 'conversation.approval.detail', 'conversation.view']) {
    assert.ok(names.includes(name), `其余挂点应在场：${name}`);
  }
});

test('设置表单首屏：四组字段竖排、初始只展开核心组、摘要与保存置灰、无退役键', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', reviewer: { model: 'deepseek-official/deepseek-v4-pro' }, concurrency: { max: 4 } },
      base: { fallback: 'reject' },
      user: { fallback: 'ask' },
      revision: 2,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const form = await expandCard(card.component, { t: (key) => key, scope: env.scope });
  const serialized = JSON.stringify(form);
  // 退役类与退役键零残留（旧折叠外壳、旧分区标题、旧重置全部、旧生效值行、旧盘符查询提示）。
  for (const retired of ['dsafm_head', 'dsafm_card', 'card.resetAll', 'card.section.', 'card.resolved', 'dsafm_drivetypes', 'dsafm_share_notice', 'language.prompt', 'ui.trace.diskMaxBytes', 'human.timeoutMs', 'trigger.unknown']) {
    assert.equal(serialized.includes(retired), false, `退役键/类不得渲染：${retired}`);
  }
  // 四组 19 个字段壳：14 个普通行 FIELDS ＋ 5 个专用控件（模型行、预设、父映射、模型限速、同任务并发）。
  const fields = findAllByClass(form, 'dsafm_field');
  assert.equal(fields.length, 19, `字段壳数量应＝19（14 普通＋5 专用），实际 ${fields.length}`);
  const markers = findAllNodes(form, (node) => node.type === primitivesStub.SettingsValueField);
  assert.equal(markers.length, 3, '数字字段走官方 SettingsValueField（审查时限、全局并发、保留会话数）');
  assert.equal(findAllByClass(form, 'dsafm_readonly').length, 0, '设置表单不再有只读展示字段');
  const overridden = fields.filter((field) => JSON.stringify(field).includes('card.override'));
  assert.equal(overridden.length, 1, '只有 user 层带键的 fallback 字段显示覆盖组');
  const fallbackField = overridden[0];
  assert.match(JSON.stringify(fallbackField), /card\.resetField/, '覆盖组必须带「恢复默认」');
  const fallbackSelect = findAllByClass(fallbackField, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(fallbackSelect?.props.value, 'ask', '控件值就是生效值');
  // 保存按钮：唯一、无改动置灰、字数文案。
  const save = findByClass(form, 'dsafm_save');
  assert.ok(save, '底部应有唯一保存按钮');
  assert.equal(save.props.disabled, true, '无改动时保存应 disabled');
  assert.equal(findAllByClass(form, 'dsafm_save').length, 1, '只有一个保存按钮');
  assert.match(flatText(form), /card\.save/);
  assert.doesNotMatch(serialized, /card\.readonly/);
  // 四组渐进式披露：仅核心组初次展开，其余收起；面板 hidden 仍挂载。
  const groupHeads = findAllByClass(form, 'dsafm_group_head');
  assert.equal(groupHeads.length, 4, `折叠组应恰 4 个，实际 ${groupHeads.length}`);
  assert.deepEqual(groupHeads.map((head) => head.props.children), ['group.core', 'group.safety', 'group.concurrency', 'group.records'], '四组顺序固定');
  assert.equal(groupHeads[0].props['aria-expanded'], true, '初次只展开核心设置');
  for (const head of groupHeads.slice(1)) assert.equal(head.props['aria-expanded'], false, '其余组默认收起');
  for (const head of groupHeads) assert.equal(typeof head.props['aria-controls'], 'string', '组头关联具名面板');
  const panels = findAllByClass(form, 'dsafm_group_panel');
  assert.equal(panels.length, 4);
  assert.equal(panels[0].props.hidden, false, '核心设置面板展开');
  assert.ok(panels.slice(1).every((panel) => panel.props.hidden === true), '其余面板 hidden（挂载不变量）');
  // 每组摘要行（只读生效值）与右侧问号（可见问号）。
  const summaries = findAllByClass(form, 'dsafm_group_summary');
  assert.equal(summaries.length, 4, '每组恰一行摘要');
  for (const [index, key] of [[0, 'summary.core'], [1, 'summary.safety'], [2, 'summary.concurrency'], [3, 'summary.records']]) {
    assert.ok(flatText(summaries[index]).includes(key), `第 ${index + 1} 组摘要走 ${key}`);
  }
  const groupHelp = findAllByClass(form, 'dsafm_group_help');
  assert.equal(groupHelp.length, 4, '每组右侧一个问号');
  assert.ok(groupHelp.every((button) => button.props.children === '?'));
  // 资料用途说明移入模型行问号展开区：未点开时不重复常驻在默认模型下。
  assert.equal(serialized.includes('datause.recommend'), false, '收起时资料用途建议句不占页面');
  assert.equal(serialized.includes('datause.body'), false, '收起时资料用途正文不重复出现');
  assert.equal(findAllByClass(form, 'dsafm_datause_help').length, 1, '模型行保留资料用途问号入口');
  // 字段顺序（按组与显示位置）。
  const labels = fields.map((field) => {
    const label = findByClass(field, 'dsafm_f_label');
    return label === null ? '' : String(label.props.children ?? '');
  });
  assert.deepEqual(labels, [
    'field.mode', 'card.field.defaultModel', 'field.fallback', 'field.reviewer.timeoutMs',
    'field.rules.h2Mode', 'field.reviewer.allowShareReads', 'field.ui.cardStyleDuringReview', 'field.trigger.subagents', 'card.presets.label', 'field.allowEscalationTo',
    'field.concurrency.max', 'field.concurrency.perTask', 'card.field.parentModelRules', 'card.field.concurrencyModels',
    'field.language.ui', 'field.ui.inject', 'field.ui.trace.capture', 'field.ui.trace.diskKeepSessions', 'field.ui.trace.ownView',
  ], '字段按四组顺序排列');
});

test('设置页：退役字段不渲染控件、说明或零值提示；旧配置值仍可在快照中加载但不显示', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        ui: { injectMaxBytes: 64, trace: { maxRecords: 0, maxBytes: 1024, legacyRow: false } },
        reviewer: { maxTokens: 0, temperature: 0.5, interpreterHints: false },
      },
      base: {},
      user: { ui: { trace: { maxRecords: 0 } } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
  const serialized = JSON.stringify(tree);
  const retiredControls = [
    'approve-for-me-ctl-reviewer-maxTokens', 'approve-for-me-ctl-reviewer-temperature',
    'approve-for-me-ctl-reviewer-interpreterHints',
    'approve-for-me-ctl-ui-trace-maxRecords', 'approve-for-me-ctl-ui-trace-maxBytes',
    'approve-for-me-ctl-ui-injectMaxBytes',
  ];
  for (const id of retiredControls) assert.equal(serialized.includes(id), false, `退役控件不得渲染：${id}`);
  for (const key of ['todo.temperature', 'field.ui.trace.maxRecords', 'field.ui.trace.maxBytes', 'field.ui.injectMaxBytes', 'field.reviewer.maxTokens', 'field.reviewer.interpreterHints']) {
    assert.equal(serialized.includes(key), false, `退役字段文案不得渲染：${key}`);
  }
  // design §2.1：legacyRow 与 maxRecords/maxBytes 一并退役，设置页不渲染该控件。
  assert.equal(findAllByClass(tree, 'dsafm_field').some((node) => JSON.stringify(node).includes('approve-for-me-ctl-ui-trace-legacyRow')), false, '退役 legacyRow 字段不得渲染');
  const dicts = env.dictionaries[0].dicts;
  for (const key of ['hint.ui.trace.maxRecords', 'help.ui.trace.maxRecords', 'hint.ui.injectMaxBytes', 'help.reviewer.maxTokens', 'todo.temperature.label', 'view.historyOff', 'field.ui.trace.legacyRow', 'hint.ui.trace.legacyRow', 'help.ui.trace.legacyRow']) {
    assert.equal(dicts.zh[key], undefined, `退役字典键不得存在（zh）：${key}`);
    assert.equal(dicts.en[key], undefined, `退役字典键不得存在（en）：${key}`);
  }
});

test('设置页：安全组含共享盘读取开关与资料用途说明，核心组含审查时限；布尔下拉两语取 §6.4.2 原文，常驻说明经 aria-describedby 关联，组右侧问号；暂存与恢复默认同其他布尔字段', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true } });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  const groups = findAllByClass(tree, 'dsafm_group');
  const groupOf = (id) => groups.find((group) => JSON.stringify(group).includes(`dsafm-group-${id}`));
  const coreGroup = groupOf('core');
  const safetyGroup = groupOf('safety');
  assert.ok(coreGroup && safetyGroup, '核心设置与安全边界组在场');
  assert.equal(findAllByClass(coreGroup, 'dsafm_field').some((node) => node.props.id === 'approve-for-me-field-reviewer-timeoutMs'), true, '审查时限在核心设置组');
  assert.equal(findAllByClass(coreGroup, 'dsafm_datause').length, 0, '资料说明不再常驻在核心设置模型行下');
  assert.equal(findAllByClass(coreGroup, 'dsafm_datause_help').length, 1, '核心设置模型行保留资料用途问号入口');
  assert.equal(findAllByClass(safetyGroup, 'dsafm_field').some((node) => node.props.id === 'approve-for-me-field-reviewer-allowShareReads'), true, '共享盘开关在安全边界组');
  assert.ok(groups.indexOf(coreGroup) < groups.indexOf(safetyGroup), '核心设置排在安全边界组之前');
  let field = findAllByClass(tree, 'dsafm_field').find((node) => node.props.id === 'approve-for-me-field-reviewer-allowShareReads');
  assert.equal(flatText(findByClass(field, 'dsafm_f_label')), 'field.reviewer.allowShareReads');
  const hint = findByClass(field, 'dsafm_f_hint');
  assert.match(hint.props.id, /^approve-for-me-hint-reviewer-allowShareReads-?\w*$/u, '常驻说明的 id 随字段路径命名');
  assert.equal(flatText(hint), 'hint.reviewer.allowShareReads');
  const select = findAllByClass(field, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(select.props.value, '', '未设置时显示未设置项');
  assert.equal(select.props['aria-describedby'], hint.props.id, '常驻说明经 aria-describedby 关联到控件');
  assert.deepEqual(select.props.children.map((option) => option.props.value), ['', 'true', 'false']);
  assert.deepEqual(select.props.children.map((option) => option.props.children), ['card.value.unset', 'card.bool.on', 'card.bool.off']);
  // 字段通用行不再挂说明按钮：详细说明由本组右侧问号的组详情按字段名称组织。
  assert.equal(findByClass(field, 'dsafm_f_help'), undefined, '布尔字段行没有文字说明按钮');
  assert.equal(findAllByClass(field, 'dsafm_f_helpregion').length, 0, '布尔字段行没有字段内展开区');
  assert.equal(flatText(field).includes('help.reviewer.allowShareReads'), false, '字段行不重复展开说明文字');
  const safetyHelp = findByClass(safetyGroup, 'dsafm_group_help');
  assert.equal(safetyHelp.props['aria-controls'], 'dsafm-group-help-safety', '安全组问号指向本组详情区');
  assert.equal(findAllByClass(safetyGroup, 'dsafm_helpregion').length, 0, '组详情初始收起');
  const shellChildren = field.props.children;
  assert.ok(shellChildren.indexOf(select) < shellChildren.indexOf(hint), '常驻说明在控件之后');
  assert.equal(findAllByClass(field, 'dsafm_reset').length, 0, '没有覆盖时不显示恢复默认');
  // 两语字典：标签与常驻说明取 §6.4 定稿句；布尔选项与未设置项取 §6.4.2。
  const dicts = env.dictionaries[0].dicts;
  assert.equal(dicts.zh['field.reviewer.allowShareReads'], '允许审查器读取共享盘');
  assert.equal(dicts.en['field.reviewer.allowShareReads'], 'Allow reviewer to read network shares');
  assert.equal(dicts.zh['hint.reviewer.allowShareReads'], '关闭时自动跳过 UNC（`\\\\server\\share`）、映射网络盘与符号链接；开启后仅在本次判断需要时只读查看，不扩大执行助手权限。');
  assert.equal(dicts.en['hint.reviewer.allowShareReads'], 'When off, UNC paths, mapped network drives, and symlinks are skipped. When on, read-only access is used only as needed without widening assistant permissions.');
  assert.equal(dicts.zh['card.bool.on'], '开启');
  assert.equal(dicts.en['card.bool.off'], 'Off');
  assert.equal(dicts.zh['card.value.unset'], '未设置，沿用默认值');
  assert.equal(typeof dicts.zh['help.reviewer.allowShareReads'], 'string', '有折叠说明句');
  // 改动：选「开启」暂存，保存写入布尔 true（不是字符串）；保存后生效值回显为开启。
  select.props.onChange({ target: { value: 'true' } });
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '改动后可保存');
  findByClass(tree, 'dsafm_save').props.onClick();
  await tick();
  const writes = env.writes.filter((op) => op.path.join('.') === 'reviewer.allowShareReads');
  assert.deepEqual(writes, [{ op: 'set', path: ['reviewer', 'allowShareReads'], value: true }], '写入严格布尔 true');
  // 已有覆盖时：下拉回显开启，恢复默认按钮在场；点恢复默认再保存写 unset。
  resetHooks();
  const overridden = makeCtx({ snapshot: { status: 'ready', value: { reviewer: { allowShareReads: true } }, base: {}, user: { reviewer: { allowShareReads: true } }, revision: 1, writable: true } });
  client.apply(overridden.ctx);
  const overriddenCard = overridden.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const overriddenProps = { t: (key) => key, scope: overridden.scope, ...overriddenCard.options.inject() };
  tree = await expandCard(overriddenCard.component, overriddenProps);
  field = findAllByClass(tree, 'dsafm_field').find((node) => node.props.id === 'approve-for-me-field-reviewer-allowShareReads');
  assert.equal(findAllByClass(field, 'dsafm_input').find((node) => node.type === 'select').props.value, 'true', '已有覆盖回显开启');
  findByClass(field, 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(overriddenCard.component, overriddenProps);
  findByClass(tree, 'dsafm_save').props.onClick();
  await tick();
  const cleared = overridden.writes.filter((op) => op.path.join('.') === 'reviewer.allowShareReads');
  assert.deepEqual(cleared, [{ op: 'unset', path: ['reviewer', 'allowShareReads'] }], '恢复默认写 unset，不回写 false');
});

test('共享盘读取开关的展开说明（design §10.2）：两语原文不重复常驻短句，回答“关掉会不会删掉已有内容”“打开会不会给执行助手加权限”两个问题', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  // 展开说明回答关闭开关对已有资料和执行助手权限有何影响（design §10.2 定稿短句）。
  const HELP = {
    zh: '关闭后，审查器不再主动读取共享盘。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。',
    en: 'When this is off, the reviewer does not read network shares. Material already in the session may still be used for review, and anything already sent is not retracted. It does not change the assistant’s permissions or which actions need approval.',
  };
  assert.equal(zh['help.reviewer.allowShareReads'], HELP.zh);
  assert.equal(en['help.reviewer.allowShareReads'], HELP.en);
  // 非 Windows 只删掉“关闭后不再主动查询共享盘”，平台限制与仍为真的后果都保留。
  assert.ok(zh['help.reviewer.allowShareReads.platform'].startsWith(zh['shareReads.platformLimit']));
  assert.ok(zh['help.reviewer.allowShareReads.platform'].includes('已进入会话的资料仍可能用于审查，已发送的内容也不会收回。'));
  assert.ok(zh['help.reviewer.allowShareReads.platform'].includes('此开关不改变执行助手的权限或哪些操作需要审批。'));
  assert.equal(zh['help.reviewer.allowShareReads.platform'].includes('关闭后，审查器不再主动读取共享盘。'), false);
  assert.ok(en['help.reviewer.allowShareReads.platform'].startsWith(en['shareReads.platformLimit']));
  assert.ok(en['help.reviewer.allowShareReads.platform'].includes('Material already in the session may still be used for review. Turning this off cannot recall anything already sent. It does not change the assistant’s permissions or which actions need approval.'));
  assert.equal(en['help.reviewer.allowShareReads.platform'].includes('the reviewer does not look up network shares'), false);
  const sentencesOf = (text) => text.split(/(?<=[。])/u).flatMap((part) => part.split(/(?<=[.])\s+/u)).map((part) => part.trim()).filter((part) => part.length > 0);
  // 定稿短句（design §2.1/§6.4）：开启后仅在需要时只读查看、不扩大执行助手权限，单句。
  assert.equal(sentencesOf(zh['hint.reviewer.allowShareReads']).length >= 1 && sentencesOf(en['hint.reviewer.allowShareReads']).length >= 1, true, '常驻短句按句拆分有效');
  for (const [lang, dicts, points] of [
    ['zh', zh, ['已发送的内容也不会收回', '不改变执行助手的权限']],
    ['en', en, ['already sent is not retracted', 'does not change the assistant’s permissions']],
  ]) {
    const help = dicts['help.reviewer.allowShareReads'];
    assert.equal(help.includes(dicts['hint.reviewer.allowShareReads']), false, `${lang}：展开说明不照抄常驻短句`);
    for (const sentence of sentencesOf(dicts['hint.reviewer.allowShareReads'])) {
      assert.equal(help.includes(sentence), false, `${lang}：展开说明不重复常驻短句里的句子：${sentence}`);
    }
    for (const point of points) assert.ok(help.includes(point), `${lang}：展开说明回答“${point}”`);
  }
  // 真实组件：点隐私组右侧问号，组详情区里包含这段两语原文；收起时不在页面里。
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  for (const [lang, dicts] of [['zh', zh], ['en', en]]) {
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    const privacyGroupOf = (node) => findAllByClass(node, 'dsafm_group').find((group) => JSON.stringify(group).includes('dsafm-group-safety'));
    let tree = await expandCard(card.component, props);
    assert.equal(findAllByClass(privacyGroupOf(tree), 'dsafm_helpregion').length, 0, `${lang}：初始收起`);
    findByClass(privacyGroupOf(tree), 'dsafm_group_help').props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const region = findAllByClass(privacyGroupOf(tree), 'dsafm_helpregion')[0];
    assert.ok(region, `${lang}：点击后说明区在场`);
    assert.equal(region.props.id, 'dsafm-group-help-safety');
    assert.ok(flatText(region).includes(HELP[lang]), `${lang}：组详情包含共享盘读取的完整说明原文`);
    assert.ok(flatText(region).includes(dicts['field.reviewer.allowShareReads']), `${lang}：组详情按字段名称组织`);
    assert.equal(findAllByClass(tree, 'dsafm_helpregion').length, 1, `${lang}：只展开被点击组的详情`);
    resetHooks();
  }
});

test('共享盘读取开关显示实际生效的值：默认关闭时控件直接显示「关闭」，没有「已单独设置」标记；手动关闭同样显示「关闭」但带标记（design §10.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  const snapshotOf = (value, user) => ({ status: 'ready', value: { reviewer: { allowShareReads: value } }, base: {}, user, revision: 1, writable: true });
  // 设置卡片自取控制器（`inject()` 带宿主给的 scope）：每个场景新建环境并 apply，快照才真正进入组件；
  // 每个场景之前重置钩子，快照状态才取自新环境。
  const show = async (lang, snapshot) => {
    resetHooks();
    const dicts = { zh, en }[lang];
    const scoped = makeCtx({ snapshot });
    client.apply(scoped.ctx);
    const scopedCard = scoped.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(scopedCard.component, { t: (key) => dicts[key] ?? key, ...scopedCard.options.inject() });
    const field = findAllByClass(tree, 'dsafm_field').find((node) => node.props.id === 'approve-for-me-field-reviewer-allowShareReads');
    const select = findAllByClass(field, 'dsafm_input').find((node) => node.type === 'select');
    const shown = select.props.children.find((option) => option.props.value === select.props.value)?.props.children;
    const badges = findAllByClass(field, 'dsafm_badges');
    // 标记组里的第一项是「已单独设置」标签（其后是恢复默认按钮）。
    return { value: select.props.value, shown, tag: badges.length === 0 ? '' : flatText(badges[0].props.children[0]) };
  };
  for (const [lang, dicts, off, on] of [['zh', zh, '关闭', '开启'], ['en', en, 'Off', 'On']]) {
    assert.equal(dicts['card.bool.off'], off);
    assert.equal(dicts['card.bool.on'], on);
    assert.deepEqual(await show(lang, snapshotOf(false, {})), { value: 'false', shown: off, tag: '' }, `${lang}：默认关闭——控件显示关闭，没有单独设置标记`);
    assert.deepEqual(await show(lang, snapshotOf(false, { reviewer: { allowShareReads: false } })), { value: 'false', shown: off, tag: dicts['card.override'] }, `${lang}：手动关闭——同样显示关闭，带「已单独设置」标记`);
    assert.deepEqual(await show(lang, snapshotOf(true, { reviewer: { allowShareReads: true } })), { value: 'true', shown: on, tag: dicts['card.override'] }, `${lang}：手动开启`);
    resetHooks();
  }
});

test('设置页分置提示（§7.2.0）：global 渲染在表单顶部，rule 挂对应映射行附近', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        reviewer: {
          model: 'zai/gone-1',
          parentModelRules: [{ match: { provider: null, model: 'glm-5.3' }, target: { provider: 'zai', model: 'gone-2' }, effort: '' }],
        },
      },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/presetCatalog') {
        // 真实目录非空（design B §1）：空目录＝故障信号，本测试只验证分置提示不涉预设故障。
        return { ok: true, value: { presets: [{ id: 'auto-approve', label: '自动批准', group: '内置' }], configured: ['auto-approve'] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [], defaultEffort: '' } };
      if (endpoint === 'approveForMe/reviewProtectionState') {
        // 现行服务端、默认保护（恢复默认预览迁移）：本用例聚焦 modelIssue 分置，保护来源无新行。
        return {
          ok: true,
          value: { ok: true, enabled: true, enabledSource: 'default', patternSource: 'default', categories: { operation: true, history: true, local: true }, askOnFailure: true, notes: [] },
        };
      }
      if (endpoint === 'approveForMe/getState') {
        // 空会话求值：global 与 rule 条目不依赖会话（design §7.2.0）；session 条目不应在设置页渲染。
        return {
          ok: true,
          value: {
            found: false,
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/gone-1',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: 'zai/gone-1', reason: '模型不在目录', effectiveLayer: 'unavailable', effectiveModel: '' },
              { scope: 'rule', ruleProvider: null, ruleModel: 'glm-5.3', configured: 'zai/gone-2', reason: 'provider 不存在', effectiveLayer: 'global', effectiveModel: 'zai/gone-1' },
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/x', reason: 'r', effectiveLayer: 'follow-parent', effectiveModel: '' },
            ],
            effective: 'zai/gone-1',
            effectiveEffort: '',
            layer: 'global',
            preset: 'auto-approve',
            active: true,
            trace: {},
          },
        };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const warns = findAllByClass(tree, 'dsafm_warnline');
  // 映射组默认收起，rule 故障在组外回显一条（与行内同文案，
  // 定位按钮携带）；session 条目仍不在此渲染。
  assert.equal(warns.length, 3, '设置页消费 global＋rule 条目：global 行内一条＋闭组组外回显一条＋rule 行内一条');
  // global 在表单顶部：位于第一个分组（基本设置）之前（design §7.2.0 位置表）。
  const form = findByClass(tree, 'dsafm_form');
  const topLevel = form.props.children.filter(Boolean);
  assert.equal(topLevel[0].props.className, 'dsafm_warnline', '表单顶层第一个节点应是 global 提示');
  const globalText = JSON.stringify(topLevel[0]);
  assert.equal(flatText(topLevel[0]), warningText(dicts.zh, 'warn.modelIssue.global', { reason: '模型不在目录', layer: 'unavailable' }), 'global模板渲染真实原因和终点');
  assert.match(globalText, /模型不在目录/, '提示正文包含不可用原因');
  assert.match(flatText(topLevel[0]), /没有其他可用的审查模型。$/, '没有回退模型时用定稿回退句承接');
  assert.doesNotMatch(globalText, /当前生效/, '不可用句后不再拼「当前生效：」层含义句');
  assert.doesNotMatch(globalText, /实际使用/, '没有回退模型时不拼「实际使用」句');
  assert.ok(topLevel[1].props.className.startsWith('dsafm_out_notice'), '顶层第二个节点是闭组组外回显（rule 故障）');
  assert.ok(findAllByClass(topLevel[1], 'dsafm_locate').length === 1, '组外回显带定位按钮（以字段标签命名）');
  assert.equal(topLevel[2].props.className, 'dsafm_group', '其后的顶层节点应是第一个分组');
  assert.equal(flatText(findByClass(topLevel[2], 'dsafm_group_head')), dicts.zh['group.core'], '第一个分组是核心设置');
  // 提示行视觉：官方 IconWarningOutlineRegular（12px）；文字/图标分主题取色（浅色深琥珀、深色 warn-label，design §7.2.0；背景由样式令牌承担）。
  const warnIcons = findAllNodes(topLevel[0], (node) => node.type === primitivesStub.IconWarningOutlineRegular);
  assert.equal(warnIcons.length, 1, '提示行应带一个警告图标');
  assert.equal(warnIcons[0].props.size, 12, '警告图标规格 size=12');
  // rule 提示挂对应映射行附近（按 ruleProvider/ruleModel 配对），生效结果＝「层含义：引用」。
  const mapField = findAllByClass(tree, 'dsafm_field').find((field) => JSON.stringify(field).includes('按执行模型匹配审查模型'));
  assert.ok(mapField, '映射字段应在场');
  const ruleWarns = findAllByClass(mapField, 'dsafm_warnline');
  assert.equal(ruleWarns.length, 1, 'rule 提示应恰好一条并挂在映射字段内');
  const ruleText = JSON.stringify(ruleWarns[0]);
  assert.match(ruleText, /provider 不存在/, 'rule 提示包含原因');
  assert.match(ruleText, /改用 zai\/gone-1（全局默认）。/, '有回退模型时另起「改用 {model}（{source}）」句');
  // 回退句与不可用句分开：来源放在括号里，不再拼「层含义：引用」。
  assert.doesNotMatch(ruleText, /实际使用：/, '不得把实际模型拼进不可用句');
  // en 档同型拼接：半角冒号＋后随空格（空格只在冒号后），冒号前无空白。
  const enProps = { t: (key) => dicts.en[key] ?? key, scope: env.scope, ...card.options.inject() };
  render(card.component, enProps);
  await tick();
  hookIndex = 0;
  render(card.component, enProps);
  await tick();
  await tick();
  hookIndex = 0;
  const enTree = render(card.component, enProps);
  const enMapField = findAllByClass(enTree, 'dsafm_field').find((field) => JSON.stringify(field).includes(dicts.en['card.field.parentModelRules']));
  const enRuleWarn = enMapField === undefined ? undefined : findAllByClass(enMapField, 'dsafm_warnline')[0];
  assert.ok(enRuleWarn, 'en 档 rule 提示在场');
  const enRuleText = JSON.stringify(enRuleWarn);
  assert.match(enRuleText, /Using zai\/gone-1 instead \(Global default\)\./, 'en 档回退句用半角括号与句点');
  assert.doesNotMatch(enRuleText, /Currently using:/, 'en 档不再拼「Currently using」句');
});

test('设置页空全局默认提示（§7.2.0）：globalUnset 键渲染在表单顶部，空串省略「实际使用」句', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [], defaultEffort: '' } };
      if (endpoint === 'approveForMe/getState') {
        // reviewer.model 为空（零值语义生效）：宿主追加空全局默认条目；设置页无会话求值，effectiveModel 空串。
        return {
          ok: true,
          value: {
            found: false,
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'follow-parent',
            preset: 'auto-approve',
            active: true,
            trace: {},
          },
        };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const warns = findAllByClass(tree, 'dsafm_warnline');
  assert.equal(warns.length, 0, '空全局默认不再占用表单顶部警告框');
  const notes = findAllByClass(tree, 'dsafm_noteline');
  assert.ok(notes.some((note) => flatText(note) === warningText(dicts.zh, 'warn.modelIssue.globalUnset', { layer: 'follow-parent' })), '说明渲染在默认审查模型字段内');
  const text = flatText(notes[0]);
  assert.equal(text, warningText(dicts.zh, 'warn.modelIssue.globalUnset', { layer: 'follow-parent' }), '空 configured 选择 globalUnset');
  assert.doesNotMatch(JSON.stringify(notes[0]), /不可用|故障/, '状态语义：空默认说明不写成故障');
  assert.doesNotMatch(JSON.stringify(notes[0]), /实际使用/, 'effectiveModel 为空串时省略「实际使用」句');
  assert.equal(findAllNodes(notes[0], (node) => node.type === primitivesStub.IconWarningOutlineRegular).length, 0, '中性说明不带警告图标');
});

test('设置页空全局默认提示（§7.2.0）：旧宿主无 modelIssues 字段时不渲染提示', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: {} },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      if (endpoint === 'approveForMe/getState') {
        // 旧宿主：状态里没有 modelIssues 字段——不渲染任何提示，不影响表单本身。
        return { ok: true, value: { found: false, sessionModel: null, globalDefault: '', effective: '', layer: 'follow-parent' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_warnline').length, 0, '旧宿主无模型诊断时不渲染模型提示');
  assert.equal(findByClass(tree, 'dsafm_out_risk'), undefined, '旧宿主不下发平台信息时不显示非 Windows 平台限制');
  assert.equal(findAllByClass(tree, 'dsafm_field').length, 19, '表单本体不受影响（四组 19 个字段壳）');
});

test('设置页组外提示：非 Windows 平台限制在安全组收起时可见并可定位（requirements §6.1、§10.2）', async () => {
  const mountWith = async (platform) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { reviewer: { allowShareReads: false } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { modelIssues: [], platform } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: { state: 'unknown', terminal: true } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    return { tree, dicts, card, props };
  };
  // 非 Windows 且安全组收起：平台限制在组外可见，带黄色警示三角与定位按钮。
  let view = await mountWith('linux');
  assert.equal(findAllByClass(view.tree, 'dsafm_share_notice').length, 0, '不再渲染已拆除的盘符查询提示');
  let risk = findAllByClass(view.tree, 'dsafm_out_risk').find((node) => flatText(node).includes(view.dicts['shareReads.platformLimit']));
  assert.ok(risk, '非 Windows 平台限制在安全组收起时于组外显示');
  assert.equal(
    findAllNodes(risk, (node) => node.type === primitivesStub.IconWarningTriangleOutlineRegular).length,
    1,
    '组外风险提示使用黄色警示三角图标，不只靠颜色区分',
  );
  let locate = findByClass(risk, 'dsafm_locate');
  assert.equal(
    flatText(locate),
    view.dicts['risk.locate'].replace('{field}', view.dicts['field.reviewer.allowShareReads']),
    '组外平台限制带对应字段的定位按钮',
  );
  // 非 Windows 组详情写平台限制与仍为真的后果，不写“关闭后不再查询共享盘”。
  let safety = findAllByClass(view.tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
  findByClass(safety, 'dsafm_group_help').props.onClick();
  hookIndex = 0;
  let tree = render(view.card.component, view.props);
  safety = findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
  const safetyHelpText = flatText(findByClass(safety, 'dsafm_group_helpregion'));
  assert.ok(safetyHelpText.includes(view.dicts['help.reviewer.allowShareReads.platform']), '非 Windows 安全组详情显示平台限制与仍为真的后果说明');
  assert.ok(safetyHelpText.includes('已进入会话的资料仍可能用于审查，已发送的内容也不会收回。'), '非 Windows 仍说明已有会话资料与已发送内容');
  assert.ok(safetyHelpText.includes('此开关不改变执行助手的权限或哪些操作需要审批。'), '非 Windows 仍说明开关不改变权限与审批范围');
  assert.equal(safetyHelpText.includes('关闭后，审查器不再主动读取共享盘。'), false, '非 Windows 安全组详情不声称关闭后不再查询共享盘');
  risk = findAllByClass(tree, 'dsafm_out_risk').find((node) => flatText(node).includes(view.dicts['shareReads.platformLimit']));
  locate = findByClass(risk, 'dsafm_locate');
  locate.props.onClick();
  hookIndex = 0;
  tree = render(view.card.component, view.props);
  safety = findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
  assert.equal(findByClass(safety, 'dsafm_group_panel').props.hidden, false, '点击定位打开安全组');
  assert.ok(flatText(safety).includes(view.dicts['shareReads.platformLimit']), '展开后字段内仍显示平台限制');
  assert.equal(findAllByClass(tree, 'dsafm_out_risk').some((node) => flatText(node).includes(view.dicts['shareReads.platformLimit'])), false, '安全组展开后组外平台提示撤下');
  // Windows 下不显示平台限制；平台未知时也不凭猜测声称平台无法识别网络目录。
  view = await mountWith('win32');
  assert.equal(findAllByClass(view.tree, 'dsafm_out_risk').some((node) => flatText(node).includes(view.dicts['shareReads.platformLimit'])), false, 'Windows 不声称平台无法识别网络目录');
  view = await mountWith(undefined);
  assert.equal(findAllByClass(view.tree, 'dsafm_out_risk').some((node) => flatText(node).includes(view.dicts['shareReads.platformLimit'])), false, '平台未知时不显示平台限制');
});

test('说明入口（§6.1、§6.5、§10.2）：四组右侧问号＋模型行与规则行资料用途问号，通用字段行无文字说明按钮，aria 成对，键盘 Enter/Space 可达', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope };
  const first = await expandCard(card.component, props);
  // 说明入口：每组右侧一个问号；资料用途问号只在 INV-10 两处（默认审查模型行与每行模型选择规则）。
  const buttons = findAllByClass(first, 'dsafm_helpbtn');
  const groupButtons = buttons.filter((button) => String(button.props.className).includes('dsafm_group_help'));
  assert.equal(groupButtons.length, 4, `组问号 4 个，实际 ${groupButtons.length}`);
  const datauseButtons = buttons.filter((button) => String(button.props.className).includes('dsafm_datause_help'));
  assert.equal(datauseButtons.length, 1, '无规则行时模型行资料用途问号 1 个');
  assert.equal(findAllByClass(first, 'dsafm_f_help').length, 0, '字段通用行没有文字说明按钮');
  assert.equal(findAllByClass(first, 'dsafm_helpbtn_text').length, 0, '设置页不出现可见文字帮助按钮');
  assert.equal(findAllByClass(first, 'dsafm_f_helpregion').length, 0, '字段通用行没有字段内展开区');
  const datauseButton = buttons.find((button) => button.props['aria-controls'] === 'approve-for-me-datause-model');
  assert.ok(datauseButton, '默认审查模型行旁有资料用途问号入口');
  assert.equal(findAllByClass(first, 'dsafm_datause_region').length, 0, '资料用途区初始收起');
  const labelHelpButtons = findAllByClass(first, 'dsafm_labelgroup').flatMap((group) => findAllByClass(group, 'dsafm_helpbtn'));
  assert.equal(labelHelpButtons.filter((button) => String(button.props.className).includes('dsafm_datause_help')).length, 1, '标签行保留模型行的资料用途问号');
  assert.equal(labelHelpButtons.filter((button) => String(button.props.className).includes('dsafm_f_help')).length, 0, '字段标签行不再有文字说明按钮');
  assert.equal(JSON.stringify(first).includes('Tooltip'), false, '设置界面不用 Tooltip');
  const groupIds = ['core', 'safety', 'concurrency', 'records'];
  for (const groupId of groupIds) {
    const button = groupButtons.find((node) => node.props['aria-controls'] === `dsafm-group-help-${groupId}`);
    assert.ok(button, `${groupId}：组右侧问号在场`);
    assert.equal(button.props['aria-expanded'], false, '初始未展开');
    assert.equal(button.props['aria-label'], `help.expand for group.${groupId}`, '无障碍名取「{group}：说明」的组名');
    assert.equal(button.props.children, '?', '右侧问号可见');
    assert.equal(typeof button.props.onKeyDown, 'function', '键盘路径必须可达（Enter/Space）');
  }
  const safetyButton = groupButtons.find((button) => button.props['aria-controls'] === 'dsafm-group-help-safety');
  safetyButton.props.onClick();
  hookIndex = 0;
  const open = render(card.component, props);
  const reopened = findAllByClass(open, 'dsafm_helpbtn').find((button) => button.props['aria-controls'] === 'dsafm-group-help-safety');
  assert.equal(reopened.props['aria-expanded'], true, '点击后应 aria-expanded=true');
  assert.equal(reopened.props['aria-label'], 'help.collapse for group.safety');
  const regions = findAllByClass(open, 'dsafm_helpregion');
  assert.equal(regions.length, 1, '只展开被点击的组');
  assert.equal(regions[0].props.id, 'dsafm-group-help-safety');
  assert.equal(regions[0].props.role, 'region');
  assert.equal(regions[0].props['aria-label'], 'help.collapse for group.safety');
  const regionText = JSON.stringify(regions[0].props.children);
  assert.match(regionText, /help\.rules\.h2Mode/, '安全组字段说明进入组详情');
  assert.match(regionText, /field\.rules\.h2Mode/, '组详情按字段名称组织');
  assert.match(regionText, /help\.trigger\.presets/, '专用字段说明也进入组详情');
  // 键盘路径与点击等价：Space 键 preventDefault 后同一开合动作。
  reopened.props.onKeyDown({ key: ' ', preventDefault: () => {} });
  hookIndex = 0;
  const closed = render(card.component, props);
  assert.equal(findAllByClass(closed, 'dsafm_helpregion').length, 0, 'Space 应收起展开区');
  const closedButton = findAllByClass(closed, 'dsafm_helpbtn').find((button) => button.props['aria-controls'] === 'dsafm-group-help-safety');
  closedButton.props.onKeyDown({ key: 'Enter', preventDefault: () => {} });
  hookIndex = 0;
  assert.equal(findAllByClass(render(card.component, props), 'dsafm_helpregion').length, 1, 'Enter 应再次展开');
});

test('资料用途问号入口（design §10.2 INV-10）：默认审查模型行与每行模型选择规则可展开同一份资料说明，开合不改草稿', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { reviewer: { model: 'zai/glm-5.3', parentModelRules: [{ match: { provider: 'zai' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }] } },
        base: {},
        user: {},
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } } } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    const fieldNameOf = (fieldLabel, isOpen) => lang === 'zh'
      ? `${fieldLabel}\uFF1A${isOpen ? '收起说明' : '说明'}`
      : `${isOpen ? 'Hide help' : 'Help'} for ${fieldLabel}`;
    const modelName = dicts[lang]['card.field.defaultModel'];
    const ruleName = dicts[lang]['card.field.parentModelRules'];
    let tree = await expandCard(card.component, props);
    const modelButton = findAllByClass(tree, 'dsafm_datause_help').find((node) => node.props['aria-controls'] === 'approve-for-me-datause-model');
    assert.ok(modelButton, `${lang} 模型行资料用途问号在场`);
    assert.equal(modelButton.props.children, '?', `${lang} 可见文字是问号，不是「说明」`);
    assert.equal(modelButton.props['aria-expanded'], false);
    assert.equal(modelButton.props['aria-label'], fieldNameOf(modelName, false), `${lang} 无障碍名按本行字段名取「{field}：说明」`);
    const ruleButton = findAllByClass(tree, 'dsafm_datause_help').find((node) => node.props['aria-controls'] === 'approve-for-me-datause-rule-0');
    assert.ok(ruleButton, `${lang} 规则行资料用途问号在场`);
    assert.equal(ruleButton.props.children, '?', `${lang} 规则行问号可见`);
    assert.equal(ruleButton.props['aria-expanded'], false);
    assert.equal(ruleButton.props['aria-label'], fieldNameOf(ruleName, false), `${lang} 规则行无障碍名按本行字段名`);
    assert.equal(findAllByClass(tree, 'dsafm_datause_region').length, 0, `${lang} 初始收起`);
    const modelFieldClosed = findAllByClass(tree, 'dsafm_field').find((node) => JSON.stringify(node).includes('approve-for-me-datause-model'));
    assert.equal(flatText(someByClass(modelFieldClosed, 'dsafm_datause')).includes(dicts[lang]['datause.recommend']), false, `${lang} 收起时资料建议不常驻`);
    assert.equal(flatText(someByClass(modelFieldClosed, 'dsafm_datause')).includes(dicts[lang]['datause.body']), false, `${lang} 收起时资料正文不常驻`);
    modelButton.props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const modelRegion = findAllByClass(tree, 'dsafm_datause_region').find((node) => node.props.id === 'approve-for-me-datause-model');
    assert.ok(modelRegion, `${lang} 点击后模型行资料用途区在本字段内`);
    assert.equal(modelRegion.props.role, 'region');
    assert.equal(modelRegion.props['aria-label'], fieldNameOf(modelName, true), `${lang} 展开区名取「{field}：收起说明」`);
    assert.equal(flatText(modelRegion).includes(dicts[lang]['datause.recommend']), true, `${lang} 显示同一份资料说明建议`);
    assert.equal(flatText(modelRegion).includes(dicts[lang]['datause.body']), true, `${lang} 显示同一份资料说明正文`);
    const ruleButtonOpen = findAllByClass(tree, 'dsafm_datause_help').find((node) => node.props['aria-controls'] === 'approve-for-me-datause-rule-0');
    ruleButtonOpen.props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const ruleRegion = findAllByClass(tree, 'dsafm_datause_region').find((node) => node.props.id === 'approve-for-me-datause-rule-0');
    assert.ok(ruleRegion, `${lang} 点击后规则行资料用途区在本行内`);
    assert.equal(flatText(ruleRegion).includes(dicts[lang]['datause.body']), true, `${lang} 规则行显示同一份资料说明正文`);
    assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, `${lang} 开合不改变草稿/保存状态`);
  }
});

/** 取指定 class 的首个节点（资料用途常驻块断言用）。 */
function someByClass(node, className) {
  return findAllByClass(node, className)[0] ?? { props: {} };
}

test('说明入口辅助名称按 requirements §6.4.2：英文 Help for 分组／Hide help for 分组，中文 分组：说明', async () => {
  for (const [lang, openName, closedName] of [
    ['en', 'Help for Safety & appearance', 'Hide help for Safety & appearance'],
    ['zh', '安全边界与外观：说明', '安全边界与外观：收起说明'],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx();
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const buttonOf = (root) => findAllByClass(root, 'dsafm_helpbtn')
      .find((button) => button.props['aria-controls'] === 'dsafm-group-help-safety');
    let button = buttonOf(tree);
    assert.ok(button, `${lang}: 安全边界组说明按钮应在场`);
    assert.equal(button.props['aria-label'], openName, `${lang}: 折叠态无障碍名`);
    assert.equal(button.props.children, '?', `${lang}: 可见问号`);
    button.props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    button = buttonOf(tree);
    assert.equal(button.props['aria-expanded'], true, `${lang}: 点击后应展开`);
    assert.equal(button.props['aria-label'], closedName, `${lang}: 展开态无障碍名`);
    const region = findAllByClass(tree, 'dsafm_helpregion')
      .find((node) => node.props.id === 'dsafm-group-help-safety');
    assert.ok(region, `${lang}: 展开区应在场`);
    assert.equal(region.props['aria-label'], closedName, `${lang}: 展开区无障碍名与按钮一致`);
  }
});

test('说明入口（§10.2）：开合不改动草稿、保存计划与常驻提示（纯展示状态）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', reviewer: { timeoutMs: 0 } },
      base: { fallback: 'reject', reviewer: { timeoutMs: 60000 } },
      user: { fallback: 'ask' },
      revision: 2,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope };
  const first = await expandCard(card.component, props);
  const saveBefore = findByClass(first, 'dsafm_save').props.disabled;
  assert.equal(saveBefore, true, '存量超时为 0 未改动不阻塞其他字段保存');
  // 零值语义常驻句在场（hint.timeoutZero），不再有退役秒数读数或提醒。
  assert.ok(flatText(first).includes('hint.timeoutZero'), '存量 0 显示「0 秒＝立即超时」常驻句');
  assert.equal(findAllByClass(first, 'dsafm_sec_warn').length, 0, '不再有旧秒数读数提醒');
  const coreButton = findAllByClass(first, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === 'dsafm-group-help-core');
  coreButton.props.onClick();
  hookIndex = 0;
  const mid = render(card.component, props);
  const safetyButton = findAllByClass(mid, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === 'dsafm-group-help-safety');
  assert.ok(safetyButton, '安全组问号应在场');
  safetyButton.props.onClick();
  hookIndex = 0;
  const mid2 = render(card.component, props);
  assert.equal(findAllByClass(mid2, 'dsafm_helpregion').length, 2, '两组详情可同时展开');
  const again = findAllByClass(mid2, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === 'dsafm-group-help-core');
  again.props.onClick();
  hookIndex = 0;
  const after = render(card.component, props);
  assert.equal(findByClass(after, 'dsafm_save').props.disabled, saveBefore, '开合不改保存按钮状态');
  assert.equal(findAllByClass(after, 'dsafm_helpregion').length, 1, '收起一组后另一组仍展开');
  assert.ok(flatText(after).includes('hint.timeoutZero'), '常驻提示不被开合挤掉');
  assert.equal(env.writes.length, 0, '开合不写库');
});

test('非 loopback（不可写）时卡片显示只读提示', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: false } });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const expanded = await expandCard(card.component, { t: (key) => key, scope: env.scope });
  assert.match(JSON.stringify(expanded), /card\.readonly/);
});

test('composer 下拉：缺会话 id 不渲染，有 id 且 RPC 可用时渲染 Menu', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { found: true,
            active: true,
            preset: 'auto-approve', sessionModel: null, globalDefault: 'zai/glm-5.3', byParentModel: {}, effective: 'zai/glm-5.3', layer: 'global' } };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: false, error: 'unknown endpoint' };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  assert.equal(render(dropdown.component, { t: (key) => key, sessionIdOf: () => '' }), null);

  const props = { t: (key) => key, ...dropdown.options.inject() };
  assert.equal(props.sessionIdOf(), '', '未选中会话时应当读不到 id');
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  assert.ok(findNode(tree, primitivesStub.Menu) === undefined, '无会话时不渲染菜单');
});

test('composer 下拉：有当前会话时渲染 Menu 并可清除本会话选择', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      calls.push([endpoint, args]);
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { found: true, active: true, preset: 'auto-approve', sessionModel: null, globalDefault: 'zai/glm-5.3', byParentModel: {}, effective: 'zai/glm-5.3', layer: 'global' } };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { ok: true } };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  assert.equal(props.sessionIdOf(), 's1');
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  assert.ok(menu, '未渲染 Menu');
  assert.equal(menu.props.items[0].id, '__source_note__', '当前来源说明移到菜单顶部');
  const restoreItem = menu.props.items.find((item) => item.id === '__restore_default__');
  assert.ok(restoreItem, '恢复默认项仍在');
  assert.equal(restoreItem.label, 'composer.restoreDefaultGlobal', '恢复默认取全局默认去向文案键');
  assert.ok(JSON.stringify(menu.props.anchor).includes('zai/glm-5.3'), '触发按钮未显示生效值');

  menu.props.onSelect('__restore_default__');
  await tick();
  assert.ok(
    calls.some(([endpoint, args]) => endpoint === 'approveForMe/setSessionModel' && args.model === null),
    '恢复默认应当写 model=null',
  );
});

test('composer 下拉：写后回读 getState 只写发起会话，切会话后的迟到应答丢弃', async () => {
  resetHooks();
  const client = loadClient();
  let currentSession = 's1';
  const listeners = new Set();
  const setModel = deferred();
  const s1State = { found: true, active: true, preset: 'auto-approve', sessionModel: null, globalDefault: 'zai/glm-5.3', byParentModel: {}, effective: 'zai/glm-5.3', layer: 'global' };
  const s2State = { found: true, active: true, preset: 'auto-approve', sessionModel: null, globalDefault: 'deepseek/other', byParentModel: {}, effective: 'deepseek/other', layer: 'global' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/setSessionModel') return setModel.promise;
      if (endpoint === 'approveForMe/getState') return { ok: true, value: args.sessionId === 's1' ? s1State : s2State };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = {
    t: (key) => key,
    ...dropdown.options.inject(),
    sessionIdOf: () => currentSession,
    subscribeSessions: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const draw = () => {
    hookIndex = 0;
    return render(dropdown.component, props);
  };
  draw();
  await tick();
  await tick();
  let tree = draw();
  await tick();
  await tick();
  tree = draw();
  assert.ok(listeners.size >= 1, `会话订阅应已登记：${listeners.size}`);
  assert.ok(tree !== null, '切换前组件应渲染');
  findNode(tree, primitivesStub.Menu).props.onSelect('zai/glm-5.3');
  await tick();
  // 写请求在飞时切到 s2：s2 的状态刷新先写入状态。
  currentSession = 's2';
  for (const listener of listeners) listener();
  await tick();
  draw();
  await tick();
  await tick();
  tree = draw();
  const seatAfterSwitch = findNode(tree, primitivesStub.Menu).props.anchor;
  assert.ok(flatText(seatAfterSwitch).includes('deepseek/other'), `切换后的会话状态已生效：${flatText(seatAfterSwitch)}`);
  // s1 的写后回读迟到：不得把 s1 的状态写进 s2 的控件。
  setModel.resolve({ ok: true, value: { ok: true } });
  await tick();
  await tick();
  tree = draw();
  const seatText = flatText(findNode(tree, primitivesStub.Menu).props.anchor);
  assert.ok(seatText.includes('deepseek/other'), '保留 s2 的生效模型');
  assert.ok(!seatText.includes('zai/glm-5.3'), '旧会话的写后回读不得覆盖新会话');
});

test('composer 下拉：模型目录读取失败时显示原因，不只留一颗不可点的空下拉', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { found: true, active: true, preset: 'auto-approve', sessionModel: null, globalDefault: 'zai/glm-5.3', byParentModel: {}, effective: 'zai/glm-5.3', layer: 'global' } };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: false, error: { code: 'gateway/internal', message: 'catalog down', details: {} } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const text = JSON.stringify(tree);
  assert.ok(text.includes('composer.catalogFailed'), '目录失败时显示读取失败原因');
  const menu = findNode(tree, primitivesStub.Menu);
  assert.ok(menu, '控件仍渲染（座位不消失）');
});

test('设置表单不自带标题块：插件名与描述由宿主详情页渲染', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  // 标题/描述由宿主详情页提供：设置字典不消费这些键，中英两侧都不得出现。
  assert.equal('card.title' in dicts.zh, false);
  assert.equal('card.title' in dicts.en, false);
  assert.equal('card.description' in dicts.zh, false);
  assert.equal('card.description' in dicts.en, false);
  assert.equal('card.summary.presets' in dicts.zh, false);
  assert.equal('card.summary.presets' in dicts.en, false);

  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = render(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
  const flat = JSON.stringify(tree);
  assert.equal(flat.includes('dsafm_head_meta'), false, '渲染树无折叠头元信息块');
  assert.equal(flat.includes('dsafm_title'), false, '渲染树无卡片自带标题');
  assert.equal(flat.includes('dsafm_desc'), false, '渲染树无卡片自带描述');
});

test('模型档位乱序返回不覆盖后选模型、其他行编辑或删除，等待期间不能提交旧选择', async () => {
  resetHooks();
  const waits = new Map(['B', 'C', 'D', 'E'].map((id) => [id, Promise.withResolvers()]));
  const reply = (id) => ({ ok: true, value: { efforts: [{ id }] } });
  const reviewer = {
    model: { model: 'p/A', effort: 'low' },
    parentModelRules: ['one', 'two'].map((model) => ({ match: { provider: null, model }, target: { provider: 'p', model: 'A' }, effort: 'low' })),
  };
  const env = makeCtx({
    snapshot: { status: 'ready', revision: 1, user: { reviewer }, value: { reviewer }, base: {}, writable: true },
    call: async (endpoint, args) => {
      if (endpoint.endsWith('/modelCatalog')) return { ok: true, value: { providers: [{ id: 'p', models: [...'ABCDE'].map((id) => ({ id })) }] } };
      if (endpoint.endsWith('/modelEfforts')) return waits.get(args.model)?.promise ?? reply('low');
      return { ok: true, value: {} };
    },
  });
  loadClient().apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  await expandCard(card.component, props);
  const draw = () => render(card.component, props);
  const row = (i) => findAllByClass(draw(), 'dsafm_map_row')[i];
  const model = (i) => findAllByClass(draw(), 'dsafm_model')[i];
  const choose = (i, value) => model(i).props.onChange({ target: { value } });
  choose(0, 'p/B');
  assert.equal(model(0).props.value, 'p/B');
  choose(0, 'p/C');
  const save = () => findByClass(draw(), 'dsafm_save');
  assert.equal(save().props.disabled, true);
  save().props.onClick();
  assert.equal(env.writes.length, 0);
  waits.get('C').resolve(reply('low'));
  await tick();
  assert.equal(save().props.disabled, false, '不等待已被替换的选择');
  waits.get('B').resolve(reply('high'));
  await tick();
  assert.equal(model(0).props.value, 'p/C');
  choose(1, 'p/D');
  choose(2, 'p/E');
  findByClass(row(1), 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
  findByClass(row(0), 'dsafm_map_del').props.onClick();
  assert.equal(save().props.disabled, true);
  waits.get('E').resolve(reply('high'));
  await tick();
  assert.equal(save().props.disabled, false);
  waits.get('D').resolve(reply('low'));
  await tick();
  assert.equal(findAllByClass(draw(), 'dsafm_map_row').length, 1);
  save().props.onClick();
  await tick();
  const written = Object.fromEntries(env.writes.map((op) => [op.path.join('.'), op.value]));
  assert.deepEqual(written['reviewer.model'], { model: 'p/C', effort: 'low' });
  assert.deepEqual(written['reviewer.parentModelRules'], [{ match: { provider: 'p', model: 'two' }, target: { provider: 'p', model: 'E' }, effort: '' }]);
});

test('显式填回继承值会新增覆盖，没有覆盖时清空不写 unset', async () => {
  resetHooks();
  const value = { reviewer: { timeoutMs: 15000 }, mode: 'rules' };
  const env = makeCtx({ snapshot: { status: 'ready', revision: 1, user: {}, value, base: value, writable: true } });
  loadClient().apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const input = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-reviewer-timeoutMs')[0];
  const mode = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-mode')[0];
  const save = () => findByClass(render(card.component, props), 'dsafm_save');
  input.props.onEdit('-1');
  const error = findByClass(render(card.component, props), 'dsafm_field_error');
  assert.equal(error.props.children.type, primitivesStub.IconCloseCircleFillRegular);
  input.props.onEdit('');
  mode.props.onChange({ target: { value: '' } });
  assert.equal(save().props.disabled, true);
  input.props.onEdit('15');
  assert.equal(save().props.disabled, false);
  save().props.onClick();
  await tick();
  assert.deepEqual(env.writes.map(({ op, path, value }) => [op, path.join('.'), value]), [['set', 'reviewer.timeoutMs', 15000]]);
});

test('默认审查模型行：模型与推理强度两个下拉，换模型只暂存、保存才写 scope', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { model: { model: 'zai/glm-5.3', effort: 'low' } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint, args) => {
      calls.push([endpoint, args]);
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-4.6' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') {
        return { ok: true, value: { efforts: args.model === 'glm-4.6' ? [{ id: 'high' }] : [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);

  const modelSelect = findByClass(tree, 'dsafm_model');
  assert.ok(modelSelect, '未渲染模型下拉');
  assert.equal(modelSelect.props.value, 'zai/glm-5.3');
  const effortSelect = findByClass(tree, 'dsafm_effort');
  assert.ok(effortSelect, '未渲染推理强度下拉');
  // requirements §6.4.1 第 433 行：推理强度（模型行与规则行）的名称、常驻短句与展开说明落库；
  // 模型行内档位控件带名称并用 aria-describedby 关联自己的常驻短句。
  assert.equal(effortSelect.props['aria-label'], 'card.map.col.effort', '档位控件带名称键');
  assert.equal(effortSelect.props['aria-describedby'], 'approve-for-me-hint-reviewer-effort', '档位控件关联自身常驻短句');
  assert.ok(JSON.stringify(tree).includes('hint.effort'), '推理强度常驻短句进入 DOM');
  assert.deepEqual(effortSelect.props.children.map((option) => option.props.value), ['', 'low', 'high']);
  assert.equal(effortSelect.props.children[0].props.children, 'effort.default', '首项应当是自动选择');
  assert.ok(
    calls.some(([endpoint, args]) => endpoint === 'approveForMe/modelEfforts' && args.model === 'glm-5.3'),
    '未按当前模型请求档位',
  );
  // 无改动时保存置灰（启用条件见首屏用例）。
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '无改动时保存应 disabled');

  // 换到只支持 high 的模型：原档位 low 不受支持，暂存清空档位，但尚未写库。
  modelSelect.props.onChange({ target: { value: 'zai/glm-4.6' } });
  await tick();
  await tick();
  hookIndex = 0;
  const next = render(card.component, props);
  assert.ok(
    calls.some(([endpoint, args]) => endpoint === 'approveForMe/modelEfforts' && args.model === 'glm-4.6'),
    '换模型后未请求新模型的档位',
  );
  assert.equal(findByClass(next, 'dsafm_model').props.value, 'zai/glm-4.6', '暂存值应立即显示在控件里');
  assert.equal(env.writes.length, 0, '选择即暂存，不应写库');
  const save = findByClass(next, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有改动后保存应可点');
  save.props.onClick();
  await tick();
  const written = env.writes.filter((op) => op.path.join('.') === 'reviewer.model').map((op) => op.value);
  assert.deepEqual(written[written.length - 1], { model: 'zai/glm-4.6', effort: '' }, '保存应一次写入模型选择');
});

test('映射表：任意供应商行回显纯 id；增删行只暂存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_map_row').length, 1, '应当渲染一行映射');

  // 字段壳：标签行（labelgroup）＋全宽表（map 容器即控件本体，id 挂在容器上）。
  assert.ok(findByClass(tree, 'dsafm_map'), '映射表缺自己的容器');
  assert.equal(findByClass(tree, 'dsafm_map').props.id, 'approve-for-me-ctl-reviewer-parentModelRules', '控件 id 应挂在表容器上');
  assert.ok(findAllByClass(tree, 'dsafm_f_label').some((node) => node.props.children === 'card.field.parentModelRules'), '字段应有标签行');
  const head = findByClass(tree, 'dsafm_map_head');
  assert.ok(head, '缺表头行');
  assert.deepEqual(
    head.props.children.map((cell) => cell.props.children),
    ['card.map.col.scope', 'card.map.col.parent', 'card.map.col.reviewer', 'card.map.col.effort', 'card.map.col.action'],
    '五列表头（design §7.2）',
  );
  const mapRow = findAllByClass(tree, 'dsafm_map_row')[0];
  const scopeSelect = findByClass(mapRow, 'dsafm_map_scope_mode');
  assert.equal(scopeSelect.props.value, 'any');
  assert.equal(findByClass(mapRow, 'dsafm_map_parent').props.value, 'deepseek-chat', '任意 provider 行的回显应是纯模型 id');
  assert.equal(findByClass(mapRow, 'dsafm_map_parent').props.title, 'deepseek-chat', '执行助手模型下拉的 title 应当是纯 id');
  assert.equal(findByClass(mapRow, 'dsafm_model').props.title, 'zai/glm-5.3', '审查模型下拉的 title 应当是当前值');
  assert.equal(findByClass(mapRow, 'dsafm_effort').props.title, 'low', '档位下拉的 title 应当是当前档位');
  assert.match(String(findByClass(mapRow, 'dsafm_map_del').props.className), /dsafm_button/, '删除按钮沿用 dsafm_button');
  assert.match(String(findByClass(tree, 'dsafm_map_add').props.className), /dsafm_button/, '添加一行沿用 dsafm_button');
  // 层叠顺序约束：.dsafm_map_add 的边框/底色/内边距规则必须排在 .dsafm_button 之后，
  // 同为单类选择器时靠后者胜出——排在前面会被 .dsafm_button 的 border:none/background:none/padding:0
  // 覆盖回纯文本形态。
  {
    const cssAt = SOURCE.indexOf('const CSS = [');
    const cssEnd = SOURCE.indexOf('].join("")', cssAt);
    const rules = new Function(`return ${SOURCE.slice(cssAt + 'const CSS = '.length, cssEnd + 1)}`)().join('\n');
    const addButton = rules.indexOf('.dsafm_button{');
    const addMap = rules.indexOf('.dsafm_map_add{');
    assert.ok(addButton !== -1 && addMap !== -1, '两条规则都应在 CSS 串中');
    assert.ok(addMap > addButton, '空态按钮规则必须排在 .dsafm_button 之后（层叠顺序）');
    assert.match(rules.slice(addMap, addMap + 200), /border:\.5px solid/, '空态按钮应带边框形态');
    // 映射表视觉定稿（design §7.2／§10.2）：添加一行与表头左缘对齐、操作列 56px 下限、
    // 空条件行说明用 secondary 正文色。
    assert.match(rules.slice(addMap, addMap + 220), /align-self:flex-start/, '「添加一行」应与表头左缘对齐（align-self:flex-start）');
    assert.match(rules, /\.dsafm_map_head,\.dsafm_map_row\{[^}]*minmax\(56px,auto\)/u, '「操作」列应有 56px 下限');
    assert.match(rules, /\.dsafm_map_note\{[^}]*font-size:12px[^}]*label-secondary/u, '空条件行说明应为 12px、secondary 正文色');
  }
  // 任意 provider 列的选项按纯 id 去重并附 provider 信息（design §7.2）。
  const optionTexts = findByClass(mapRow, 'dsafm_map_parent').props.children.filter(Boolean).map((option) => option.props.children);
  assert.ok(optionTexts.some((text) => String(text).startsWith('deepseek-chat (deepseek)')), `选项应附 provider 信息，实际 ${JSON.stringify(optionTexts)}`);

  // 增删行都只是暂存：操作后行数变化、写计数不变。
  findByClass(tree, 'dsafm_map_add').props.onClick();
  hookIndex = 0;
  const added = render(card.component, props);
  assert.equal(findAllByClass(added, 'dsafm_map_row').length, 2, '添加一行后应当有两行');
  assert.equal(env.writes.length, 0, '添加行不应写库');

  findAllByClass(added, 'dsafm_map_del')[1].props.onClick();
  await tick();
  hookIndex = 0;
  const removed = render(card.component, props);
  assert.equal(findAllByClass(removed, 'dsafm_map_row').length, 1, '删除后应当回到一行');
  // 添加又删除＝回到与快照同值：保存计划应跳过同值条目，保存仍置灰。
  assert.equal(findByClass(removed, 'dsafm_save').props.disabled, true, '回到原值后应视为无改动');

  findAllByClass(removed, 'dsafm_map_del')[0].props.onClick();
  hookIndex = 0;
  const emptied = render(card.component, props);
  const save = findByClass(emptied, 'dsafm_save');
  assert.equal(save.props.disabled, false, '删掉现存行是有效改动');
  save.props.onClick();
  await tick();
  assert.deepEqual(env.writes.map((op) => [op.path.join('.'), op.value]), [['reviewer.parentModelRules', []]]);
});

test('已退役的工具名单与文本拒绝规则：设置页不再渲染两控件，旧表单文案键一并移除', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  // requirements §3.4／§6.4.1：两个字段已从设置 schema 与页面移除，旧标签、短句与帮助句不再保留。
  for (const key of ['field.tools', 'field.denyPatterns', 'hint.tools', 'hint.denyPatterns', 'help.tools', 'help.denyPatterns']) {
    assert.equal(dicts.zh[key], undefined, `zh 退役键不得存在：${key}`);
    assert.equal(dicts.en[key], undefined, `en 退役键不得存在：${key}`);
  }
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
  const serialized = JSON.stringify(tree);
  for (const marker of ['field.tools', 'field.denyPatterns', 'hint.tools', 'hint.denyPatterns', 'help.tools', 'help.denyPatterns']) {
    assert.equal(serialized.includes(marker), false, `渲染树不得出现退役控件键：${marker}`);
  }
  // 用真字典取词渲染：页面文本不再出现两个退役控件的标签。
  const treeZh = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall });
  assert.doesNotMatch(JSON.stringify(treeZh), /纳入审批的工具|直接拒绝的文本规则/u, '页面文本不再出现退役控件标签');
});

test('用户文案三档：auto 沿用宿主绑定，zh/en 直查字典且互不相同，非法值回落 auto', async () => {
  resetHooks();
  const client = loadClient();
  const base = { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true };
  const make = (ui) => {
    const env = makeCtx({ snapshot: { ...base, value: ui === undefined ? {} : { language: { ui } } } });
    client.apply(env.ctx);
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    return { t: card.options.inject().useNsT((key) => `host:${key}`), env };
  };

  // auto（缺省）：宿主绑定原样透传——强制机制没有劫持 auto 档。
  const auto = make(undefined);
  assert.equal(auto.t('field.mode'), 'host:field.mode');

  // zh 强制：直查 zh 字典；en 强制：同一键给英文（两档互不相同＝行为差异，不是存在性）。
  const zh = make('zh');
  const en = make('en');
  assert.equal(zh.t('field.mode'), '启用自动审批');
  assert.equal(en.t('field.mode'), 'Enable auto approval');
  assert.notEqual(zh.t('field.mode'), en.t('field.mode'));
  assert.equal(zh.t('card.save'), '保存设置');
  assert.equal(en.t('card.save'), 'Save settings');

  // 非法档位回落 auto（不抛、不落另一语言）。
  const bad = make('fr');
  assert.equal(bad.t('field.mode'), 'host:field.mode');

  // 强制档缺键抛错：不静默回退、不落键名。
  assert.throws(() => zh.t('no.such.key'), /missing "no\.such\.key" in "zh"/u);
  assert.throws(() => en.t('no.such.key'), /missing "no\.such\.key" in "en"/u);
});

test('composer 下拉：两级模型菜单，模型项只显示 provider / model，二级含自动与档位（experimental）', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      calls.push([endpoint, args]);
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') {
        return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  // 两轮：先等 getState 到货，再等档位表到货。
  render(dropdown.component, props);
  await tick();
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  assert.ok(menu, '未渲染 Menu');
  const ids = menu.props.items.map((item) => item.id);
  assert.equal(ids[0], '__source_note__', '首项为当前来源说明');
  const restoreItem = menu.props.items.find((item) => item.id === '__restore_default__');
  assert.ok(restoreItem, '恢复默认项仍在');
  assert.equal(restoreItem.label, dicts.zh['composer.restoreDefaultGlobal'].replace('{model}', 'zai/glm-5.3'), '恢复默认文案显示全局默认实际去向');
  const modelItem = menu.props.items.find((item) => item.id === 'zai/glm-5.3');
  assert.ok(modelItem, '缺模型项');
  assert.equal(modelItem.label, 'zai / glm-5.3', '模型项只显示目录原名');
  assert.deepEqual(modelItem.submenu.map((item) => item.id), ['zai/glm-5.3::__auto__', 'zai/glm-5.3::__default_note__', 'zai/glm-5.3::low', 'zai/glm-5.3::high']);
  assert.equal(modelItem.submenu[0].label, dicts.zh['effort.default'], '二级首项为自动（模型默认）');
  assert.equal(modelItem.submenu[1].type, 'label');
  assert.equal(modelItem.submenu[1].text, '模型默认 low');
  const seat = menu.props.anchor;
  assert.equal(flatText(seat), '审查模型：zai/glm-5.3 · low');
  // 选中项由当前模型与档位组合。
  assert.equal(menu.props.selectedIds.includes('zai/glm-5.3::low'), true);
  menu.props.onSelect('zai/glm-5.3::high');
  await tick();
  const written = calls.find(([endpoint]) => endpoint === 'approveForMe/setSessionModel');
  assert.deepEqual(written[1], { sessionId: 's1', model: 'zai/glm-5.3', effort: 'high' });
});

test('composer 下拉：没有生效模型时档位段不出现', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            byParentModel: {},
            effective: '',
            effectiveEffort: '',
            layer: 'unavailable',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  const ids = menu.props.items.filter((item) => typeof item.id === 'string').map((item) => item.id);
  assert.equal(ids.includes('__restore_default__'), true, '恢复默认项恒在场');
  const modelItem = menu.props.items.find((item) => item.id === 'zai/glm-5.3');
  assert.ok(modelItem && Array.isArray(modelItem.submenu), '模型项带二级档位菜单');
  // 无生效模型的形态（design §7.3）：只有模型段一段，文本为未指定；无障碍名以该文本开头。
  assert.equal(flatText(menu.props.anchor), '未指定', '未配置时触发器显示未指定');
  assert.equal(findByClass(menu.props.anchor, 'dsafm_seat_effort'), undefined, '无生效模型时不显示档位段');
  assert.match(String(menu.props.anchor.props['aria-label']), /^未指定；/, '无模型时无障碍名以未指定与中文分隔符开头');
});

test('composer 下拉：未指定档位显示自动选择；英文界面标点用半角（design §7.3.2、§7.5）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: { found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '', globalDefault: 'zai/glm-5.3', globalEffort: '', byParentModel: {}, effective: 'zai/glm-5.3', effectiveEffort: '', layer: 'global' },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.en[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  const anchor = menu.props.anchor;
  // 英文界面：模型项只显示目录原名，二级首项为 Auto (model default)。
  const modelItem = menu.props.items.find((item) => item.id === 'zai/glm-5.3');
  assert.ok(modelItem && Array.isArray(modelItem.submenu), '缺模型二级菜单');
  assert.equal(modelItem.label, 'zai / glm-5.3');
  assert.equal(modelItem.submenu[0].label, dicts.en['effort.default']);
  assert.match(flatText(anchor), /^Review model: zai\/glm-5\.3/, '英文触发器模型段用半角冒号加空格');
  assert.ok(!flatText(anchor).includes('：'), '英文界面可见文本不得出现全角冒号');
});

test('composer 下拉：宿主不提供档位时不渲染档位段（design §7.3.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // effectiveEffort 缺失（旧宿主或求值失败）：档位不可知，不补造取值。
        return {
          ok: true,
          value: { found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '', globalDefault: 'zai/glm-5.3', byParentModel: {}, effective: 'zai/glm-5.3', layer: 'global' },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  const anchor = menu.props.anchor;
  assert.equal(flatText(anchor), '审查模型：zai/glm-5.3', '档位不可知时只显示模型段');
  assert.equal(findByClass(anchor, 'dsafm_seat_effort'), undefined, '档位不可知时不渲染档位段');
  assert.match(String(anchor.props['aria-label']), /^审查模型：zai\/glm-5\.3；/, '无障碍名只含模型段与分隔符');
});

test('composer 下拉：宿主里没有该会话时仍可写（会话开始前即可设置，requirements §6.2）', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      calls.push([endpoint, args]);
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: false,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'unavailable',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  const seat = menu.props.anchor;
  assert.equal(seat.props.disabled, false, '会话未激活不得禁用控件');
  assert.equal(seat.props.title, 'composer.pendingSession', '说明「会话开始后生效」');
  assert.match(JSON.stringify(seat.props.children), /composer\.pendingSession/);
  // 不出现「会话未激活，请先发一条消息」这类阻止性提示。
  assert.doesNotMatch(JSON.stringify(seat.props), /composer\.inactive/);

  // 且确实能写入：写会话级选择时不因 found=false 而拒绝。
  menu.props.onSelect('zai/glm-5.3');
  await tick();
  assert.ok(
    calls.some(([endpoint, args]) => endpoint === 'approveForMe/setSessionModel' && args.sessionId === 's1' && args.model === 'zai/glm-5.3'),
    'found=false 时也必须发出 setSessionModel',
  );
});

test('composer 下拉：非接管预设（active=false）时不渲染控件（design §7.3）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: false,
            preset: 'workspace-write',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  assert.equal(findNode(tree, primitivesStub.Menu), undefined, '非接管预设下不得渲染下拉');
});

/** composer 接管条件用例共用：挂载并推进两拍后渲染；返回元素树与座位（未渲染时 seat=null）。 */
async function renderComposer(env, lang = 'zh') {
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const dicts = env.dictionaries[0].dicts;
  const props = { t: (key) => dicts[lang][key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const menu = findNode(tree, primitivesStub.Menu);
  return { tree, menu, seat: menu === undefined ? null : menu.props.anchor };
}

/** composer 接管条件用例共用：按会话状态、会话列表与配置快照挂插件。 */
function mountComposer({ state = getStateResult(), rootState = getStateResult(), sessionList, snapshot, currentSession = 's1' } = {}) {
  const client = loadClient();
  const env = makeCtx({
    currentSession,
    sessionList,
    snapshot,
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: args?.sessionId === 'root' ? rootState : state };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  return env;
}

/** 旧宿主 getState：没有 `blockedBy` 字段，客户端按会话事实推导（design §10.3 容错）。 */
function withoutBlockedBy(state) {
  const next = { ...state };
  delete next.blockedBy;
  return next;
}

test('会话选模控件不以部署默认冒充实际预设：尚未开始用「会话开始后将使用此设置。」；已开始但预设未知不显示', async () => {
  // ① 尚未开始（found=false，preset 只是未来会话的默认预设回退）：控件可设置，但说明是「尚未开始」句，不写接管句。
  resetHooks();
  let env = mountComposer({ state: getStateResult({ found: false, preset: 'auto-approve', active: true }) });
  let rendered = await renderComposer(env);
  assert.ok(rendered.seat !== null, '尚未开始的会话仍可设置（requirements §6.2）');
  assert.equal(rendered.seat.props.title, '会话开始后将使用此设置。', '尚未开始句（requirements §6.4.3 定稿）');
  assert.match(JSON.stringify(rendered.seat.props.children), /会话开始后将使用此设置。/u, '可见徽标同句');
  assert.equal(JSON.stringify(rendered.tree).includes('插件将独立调用'), false, '不以默认预设宣称自动审查');
  resetHooks();
  env = mountComposer({ state: getStateResult({ found: false, preset: 'auto-approve', active: true }) });
  rendered = await renderComposer(env, 'en');
  assert.equal(rendered.seat.props.title, 'This setting will apply when the session starts.', 'en 定稿句');
  // ② 新宿主 blockedBy=null：已开始但预设未知（preset=null，active 只是 trigger.unknown 的折算）——
  // 服务端没有给出原因不等于可接管，客户端仍按会话事实推导：不显示控件。
  resetHooks();
  env = mountComposer({ state: getStateResult({ found: true, preset: null, active: true }) });
  rendered = await renderComposer(env);
  assert.equal(rendered.menu, undefined, '预设未知时不以部署默认冒充实际预设');
  assert.equal(JSON.stringify(rendered.tree).includes('插件将独立调用'), false, '不宣称自动审查');
  // ③ 已开始且预设已知：显示并用接管句。
  resetHooks();
  env = mountComposer({ state: getStateResult({ found: true, preset: 'auto-approve', active: true }) });
  rendered = await renderComposer(env);
  assert.equal(rendered.seat?.props.title, '插件将独立调用 zai/glm-5.3 审查下一次申请。', '预设已知的会话显示接管句');
  // ④ 旧宿主无 preset 字段（undefined）：按可知处理（与 active 缺席同口径）。
  resetHooks();
  const legacyState = getStateResult();
  delete legacyState.preset;
  env = mountComposer({ state: legacyState });
  rendered = await renderComposer(env);
  assert.ok(rendered.seat !== null, '旧宿主无 preset 字段时照常显示');
});

test('根预设不覆盖子代理：委派子代理会话按 trigger.subagents 与委派链根会话接管态显示控件；主会话不受影响', async () => {
  // 新宿主的 getState 始终带 blockedBy（string 或 null）：null 只表示服务端没有给出原因，客户端仍按
  // 会话事实推导——服务端原因优先，随后仍跑委派覆盖推导，任一环节判定不接管就隐藏控件。
  const subagentList = {
    phase: 'ready',
    ids: ['root'],
    byId: {
      root: { id: 'root', running: true },
      sub: { id: 'sub', origin: 'subagent', parentId: 'root', running: true },
      leaf: { id: 'leaf', origin: 'subagent', parentId: 'sub', running: true },
    },
  };
  const skipConfig = { status: 'ready', value: { trigger: { subagents: 'skip' } }, base: {}, user: {}, revision: 1, writable: true };
  const reviewConfig = { status: 'ready', value: { trigger: { subagents: 'review' } }, base: {}, user: {}, revision: 1, writable: true };
  // ① 子代理会话、trigger.subagents=skip：根预设再怎么在名单内也不覆盖——不显示。
  resetHooks();
  let env = mountComposer({ state: getStateResult(), currentSession: 'sub', sessionList: subagentList, snapshot: skipConfig });
  assert.equal((await renderComposer(env)).menu, undefined, 'trigger.subagents=skip 时子代理会话不显示控件');
  // ② 子代理会话、覆盖开启、但根会话预设已切出名单（getState(active=false)）：不显示。
  resetHooks();
  env = mountComposer({ state: getStateResult(), currentSession: 'sub', sessionList: subagentList, snapshot: reviewConfig, rootState: getStateResult({ active: false, preset: 'workspace-write' }) });
  assert.equal((await renderComposer(env)).menu, undefined, '根预设不覆盖时不显示控件');
  // ③ 覆盖开启且根会话在名单内：显示并用接管句。
  resetHooks();
  env = mountComposer({ state: getStateResult(), currentSession: 'sub', sessionList: subagentList, snapshot: reviewConfig, rootState: getStateResult({ active: true, preset: 'auto-approve' }) });
  const covered = await renderComposer(env);
  assert.equal(covered.seat?.props.title, '插件将独立调用 zai/glm-5.3 审查下一次申请。', '根预设覆盖子代理时显示接管句');
  // ④ 嵌套委派：上溯到委派链根（leaf→sub→root），按根会话判定。
  resetHooks();
  env = mountComposer({ state: getStateResult(), currentSession: 'leaf', sessionList: subagentList, snapshot: reviewConfig, rootState: getStateResult({ active: false }) });
  assert.equal((await renderComposer(env)).menu, undefined, '嵌套委派按委派链根会话的接管态判定');
  // ⑤ 覆盖设置读不到（配置快照未就绪）：不能确认覆盖，子代理会话不显示。
  resetHooks();
  env = mountComposer({ state: getStateResult(), currentSession: 'sub', sessionList: subagentList, snapshot: { ...reviewConfig, status: 'pending' } });
  assert.equal((await renderComposer(env)).menu, undefined, '覆盖设置读不到时不宣称自动审查');
  // ⑥ 主会话：trigger.subagents=skip 不影响主会话的控件。
  resetHooks();
  env = mountComposer({ currentSession: 'root', sessionList: subagentList, snapshot: skipConfig });
  assert.ok((await renderComposer(env)).seat !== null, '主会话不受子代理覆盖设置影响');
  // ⑦ 旧宿主对照：getState 没有 blockedBy 字段（undefined），与 null 同样走客户端推导。
  resetHooks();
  env = mountComposer({ state: withoutBlockedBy(getStateResult()), currentSession: 'sub', sessionList: subagentList, snapshot: skipConfig });
  const legacy = await renderComposer(env);
  assert.equal(legacy.menu, undefined, '旧宿主无 blockedBy 字段时同样按子代理覆盖推导');
  assert.equal(JSON.stringify(legacy.tree).includes('插件将独立调用'), false, '旧宿主形态也不宣称自动审查');
});

test('会话控件接管判定的次序：服务端 blockedBy 非空时以它为先，为 null 时继续客户端推导；推导出的原因只隐藏不提醒', async () => {
  const subagentList = {
    phase: 'ready',
    ids: ['root'],
    byId: { root: { id: 'root', running: true }, sub: { id: 'sub', origin: 'subagent', parentId: 'root', running: true } },
  };
  const skipConfig = { status: 'ready', value: { trigger: { subagents: 'skip' } }, base: {}, user: {}, revision: 1, writable: true };
  // ① 新宿主：getState 带 blockedBy=null、active=true——服务端没给原因不等于可接管，控件不能凭 active 显示；
  //    客户端按 trigger.subagents=skip 推导出不接管：无菜单。推导出的会话原因只隐藏控件，不在原座位显示
  //    全局提醒（提醒只随服务端给出的全局原因出现）。
  resetHooks();
  let env = mountComposer({ state: getStateResult({ blockedBy: null, active: true }), currentSession: 'sub', sessionList: subagentList, snapshot: skipConfig });
  let rendered = await renderComposer(env);
  assert.equal(rendered.menu, undefined, 'blockedBy=null 时仍按子代理覆盖推导，不显示模型菜单');
  assert.equal(JSON.stringify(rendered.tree).includes('插件将独立调用'), false, '不宣称自动审查');
  assert.equal(JSON.stringify(rendered.tree).includes('插件配置无效'), false, '推导出的会话原因只隐藏控件，不显示全局提醒');
  // ② 服务端给出非空原因时以它为先：全局原因（config-blocked）在原座位显示提醒并给设置入口，客户端推导不再改写它。
  resetHooks();
  env = mountComposer({ state: getStateResult({ blockedBy: 'config-blocked', active: false }), currentSession: 'sub', sessionList: subagentList, snapshot: skipConfig });
  rendered = await renderComposer(env);
  assert.equal(rendered.menu, undefined, '不显示模型菜单');
  assert.ok(JSON.stringify(rendered.tree).includes('插件配置无效'), '服务端全局原因优先：原座位显示配置阻断提醒');
  assert.equal(JSON.stringify(rendered.tree).includes('插件将独立调用'), false, '提醒不冒充已接管');
});

test('composer 下拉：写入失败时触发器出现 dsafm_badge 错误徽标（design §7.3）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/setSessionModel') {
        return { ok: false, error: 'session-store-unwritable' };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const first = findNode(render(dropdown.component, props), primitivesStub.Menu);
  // 选一个模型：写入必然失败。
  first.props.onSelect('zai/glm-5.3');
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  const after = findNode(render(dropdown.component, props), primitivesStub.Menu);
  const seat = after.props.anchor;
  assert.match(String(seat.props.title), /未能更改本会话的审查模型。/, '悬停标题应当显示失败句');
  assert.match(String(seat.props.title), /无法写入本地模型选择，原设置未变。/, 'zh 档按字典解释 session-store-unwritable');
  assert.ok(!String(seat.props.title).includes('session-store-unwritable'), 'zh 档不得直显错误码');
  assert.match(JSON.stringify(seat.props.children), /dsafm_seat_err/, '触发器上应当出现错误徽标');
  assert.match(JSON.stringify(seat.props.children), /未能更改本会话的审查模型。/, '徽标文案用 composer.failed');
});

test('composer 下拉：稳定错误码按界面语言解释，已知旧整句精确映射、未知串原文显示', async () => {
  resetHooks();
  const client = loadClient();
  /**
   * 走一轮「选模型 → 失败」并取触发器标题。
   * @param {string} lang - 字典语言档。
   * @param {string} rpcError - setSessionModel 返回的 error 字符串。
   * @returns {Promise<string>} 悬停标题。
   */
  const round = async (lang, rpcError) => {
    resetHooks();
    hookIndex = 0;
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found: true,
              active: true,
              preset: 'auto-approve',
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              byParentModel: {},
              effective: 'zai/glm-5.3',
              effectiveEffort: 'low',
              layer: 'global',
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') {
          return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        }
        if (endpoint === 'approveForMe/setSessionModel') {
          return { ok: false, error: rpcError };
        }
        return { ok: true, value: { efforts: [{ id: 'low' }] } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts[lang][key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const first = findNode(render(dropdown.component, props), primitivesStub.Menu);
    first.props.onSelect('zai/glm-5.3');
    await tick();
    await tick();
    await tick();
    hookIndex = 0;
    const after = findNode(render(dropdown.component, props), primitivesStub.Menu);
    return String(after.props.anchor.props.title);
  };
  // 两个稳定错误码：zh/en 各按本语言字典解释，不直显码、不出现另一语言。
  for (const [code, zhCopy, enCopy] of [
    ['invalid-model-ref', '请填写供应商和完整的模型 ID。', 'Enter the provider and the full model ID.'],
    ['session-store-unwritable', '无法写入本地模型选择，原设置未变。', 'Could not write the local model choice. The previous setting is unchanged.'],
    ['session-store-capacity-full', '已达到存储上限。本次选择没有保存，已有选择未变。', 'The storage limit has been reached. This choice was not saved; existing choices are unchanged.'],
  ]) {
    const zhTitle = await round('zh', code);
    assert.ok(zhTitle.includes(zhCopy), `zh 档 ${code} 应含「${zhCopy}」：${zhTitle}`);
    assert.ok(!zhTitle.includes(code), `zh 档不得直显错误码 ${code}`);
    const enTitle = await round('en', code);
    assert.ok(enTitle.includes(enCopy), `en 档 ${code} 应含「${enCopy}」：${enTitle}`);
    assert.ok(!enTitle.includes('请填写供应商和完整的模型 ID。') && !enTitle.includes('无法写入本地模型选择，原设置未变。'), `en 档 ${code} 不得出现中文文案：${enTitle}`);
  }
  // 兼容旧桥接：两个已知旧整句精确映射到本语言解释，不在 en 档直显中文；未知字符串按原文透传。
  const legacyKnown = await round('en', '会话级选择写入失败：本地存储不可写。');
  assert.ok(legacyKnown.includes('Could not write the local model choice. The previous setting is unchanged.'), `已知旧整句应按 en 字典解释：${legacyKnown}`);
  assert.ok(!legacyKnown.includes('会话级选择写入失败'), `en 档不得直显旧中文整句：${legacyKnown}`);
  const legacyUnknown = await round('en', 'boom');
  assert.ok(legacyUnknown.includes('boom'), `未知字符串应按原文显示：${legacyUnknown}`);
  // 原型名不是映射键：Map 精确匹配，"constructor"/"toString"/"__proto__" 按原文透传，不得命中原型成员。
  for (const proto of ['constructor', 'toString', '__proto__']) {
    const title = await round('en', proto);
    assert.ok(title.includes(proto), `原型名 ${proto} 应按原文显示：${title}`);
    assert.ok(!title.includes('composer.error') && !title.includes('Switch failed: function'), `原型名 ${proto} 不得被当成错误码：${title}`);
  }
});

test('composer 分置提示（§7.2.0）：session 条目渲染在选择控件附近，空串省略「实际使用」句', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider 不存在', effectiveLayer: 'follow-parent', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'follow-parent',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  // 会话提示挂在选择控件附近：座位包裹层内＝Menu＋提示行（design §7.2.0/§7.3.1）。
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.ok(wrap, '有 session 条目时应有座位包裹层');
  const menu = findNode(wrap, primitivesStub.Menu);
  assert.ok(menu, '包裹层内应仍有 Menu');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 1, '应渲染一条 session 提示');
  const text = JSON.stringify(warns[0]);
  assert.equal(flatText(warns[0]), warningText(dicts.zh, 'warn.modelIssue.session', { configured: 'zai/gone-9', reason: 'provider 不存在', layer: 'follow-parent' }), 'session模板包含所配引用、原因和真实回退层');
  assert.match(text, /provider 不存在/, '正文包含原因');
  assert.match(text, /没有其他可用的审查模型。/, '没有回退模型时用定稿回退句，不再拼已退役的层含义句');
  assert.doesNotMatch(text, /当前生效：/, '层含义句已退役');
  assert.doesNotMatch(text, /实际使用/, 'effectiveModel 为空串时不拼「实际使用」句');
  assert.equal(findAllNodes(wrap, (node) => node.type === primitivesStub.IconWarningOutlineRegular).length, 1, '提示行带警告图标');
});

test('composer 分置提示（§7.2.0/§7.5）：英文空串形态以层含义句承接且句间恰一个半角空格', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    language: 'en',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: 'pb/gone',
            globalEffort: '',
            modelIssues: [
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'unknown model', effectiveLayer: 'unavailable', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'unavailable',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.en[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 1, '应渲染一条 session 提示');
  const text = flatText(warns[0]);
  assert.equal(
    text,
    warningText(dicts.en, 'warn.modelIssue.session', { configured: 'zai/gone-9', reason: 'unknown model', layer: 'unavailable' }),
    '没有回退模型时英文用 noFallback 句承接，句间恰一个半角空格（design §7.2.0/§7.5）',
  );
});

test('composer 触发器档位随生效层（§7.3.2）：回退形态档位段取生效档位并出现回退标识段', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'high',
            modelIssues: [
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider 不存在', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: 'high',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  // 模型段显示回退后的生效模型，档位段取生效档位（effectiveEffort）：回退形态下座位呈现真实生效组合。
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '审查模型：zai/glm-5.3', '模型段显示回退后的生效模型');
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_effort')), ' · high', '档位段取回退后的生效档位（不取会话未指定的「自动选择」）');
  // 回退标识段：插在档位段之后、复用 dsafm_badge 样式；无障碍名以一个半角空格承接标识文案。
  const kids = anchor.props.children.filter((node) => node && node.props && typeof node.props.className === 'string');
  assert.deepEqual(kids.map((node) => node.props.className), ['dsafm_seat_model', 'dsafm_seat_effort', 'dsafm_badge', 'dsafm_chevron'], '回退标识段应插在档位段之后、箭头之前');
  assert.equal(flatText(kids[2]), '已回退', '回退标识段文本为 composer.fallbackBadge 中文取值');
  assert.match(String(anchor.props['aria-label']), /^审查模型：zai\/glm-5\.3 · high 已回退；/, '无障碍名以两段全文加空格承接回退标识再加中文分隔符');
  // 分置提示（同一数据源）与标识同帧在场：包裹层承载提示行；提示句含所配引用原值（design §10.2/§10.3）。
  assert.ok(findByClass(tree, 'dsafm_seatwrap'), '回退形态应渲染包裹层（分置提示在场）');
  const fbWarn = findByClass(tree, 'dsafm_warnline');
  assert.ok(fbWarn, '回退形态应有会话指定不可用提示行');
  assert.ok(flatText(fbWarn).includes('zai/gone-9'), '提示显示退回前所配引用原值');
  assert.ok(flatText(fbWarn).includes(dicts.zh['warn.modelIssue.session'].split('{model}')[0]), '提示选用session模板而不是global/rule');
  // 座位模型段引用与提示句回退引用逐字一致（design §10.2：条目 effectiveModel 归一，同 state.effective 口径）。
  assert.ok(flatText(fbWarn).includes('改用 zai/glm-5.3（全局默认）。') && flatText(findByClass(anchor, 'dsafm_seat_model')).endsWith('zai/glm-5.3'), '座位与提示句的生效模型引用逐字一致');
});

test('composer 触发器回退标识段（§7.3.2）：英文形态标识取 Fallback、无障碍名以半角空格承接', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'high',
            modelIssues: [
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider gone', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: 'high',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.en[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  // 扁平文本中标识段紧随档位段（间隔由样式 margin 提供；标识不参与两段相连契约）。
  assert.equal(flatText(anchor), 'Review model: zai/glm-5.3 · highFallback', '英文回退形态两段加标识的可见文本');
  const badge = findAllByClass(anchor, 'dsafm_badge').find((node) => flatText(node) === 'Fallback');
  assert.ok(badge, '英文回退标识段取 Fallback');
  assert.match(String(anchor.props['aria-label']), /^Review model: zai\/glm-5\.3 · high Fallback; /, '英文无障碍名以半角空格承接 Fallback 再加分号');
});

test('ISS-624 映射回退：控件显示实际接收方与回退原因，不把仅目录可解析的配置目标当成接收方；目录刷新后重新解析', async () => {
  resetHooks();
  const client = loadClient();
  let stateCalls = 0;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        stateCalls += 1;
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            // 会话没有自己的选择；规则目标 zai/rule-a 在目录里可解析，但审批因该路由不支持
            // 调查工具回退到全局 zai/glm-5.3——控件必须显示实际接收方与原因。
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            modelIssues: [
              {
                scope: 'rule', ruleProvider: 'zai', ruleModel: 'glm-5.3', configured: 'zai/rule-a',
                reason: '所选模型不支持本次审查需要的调查工具。', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3',
              },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'rule-a' }] }] } };
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '审查模型：zai/glm-5.3', '控件显示实际接收方（回退后的全局模型）');
  assert.ok(!flatText(anchor).includes('zai/rule-a'), '不把仅目录可解析的规则目标当成接收方');
  const warn = findByClass(tree, 'dsafm_warnline');
  assert.ok(warn, '映射回退在控件附近给提示');
  assert.equal(
    flatText(warn),
    warningText(dicts.zh, 'warn.modelIssue.rule', { reason: '所选模型不支持本次审查需要的调查工具。', layer: 'global', model: 'zai/glm-5.3' }),
    '提示句同时给出回退原因与实际接收方',
  );
  assert.ok(stateCalls >= 2, '目录取得后重新解析状态（首拉＋目录刷新各一次）');
});

test('composer 触发器档位段取会话所选档位（§7.3.2）：会话已指定档位时显示该档位原值', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/glm-5.3',
            sessionEffort: 'high',
            globalDefault: '',
            globalEffort: '',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'session',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '审查模型：zai/glm-5.3', '模型段取会话所选模型');
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_effort')), ' · high', '档位段取会话所选档位原值（不被生效档位改写）');
  assert.equal(findAllByClass(anchor, 'dsafm_badge').length, 0, '会话层生效形态不得出现回退标识段');
});

test('composer 档位段显隐跟随所取来源（§7.3.2）：会话层生效但会话档位缺失时不补显生效档位', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 会话层生效（layer='session'）但宿主未提供会话档位；生效档位有值——按取源口径不补显。
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/glm-5.3',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'high',
            modelIssues: [],
            effective: 'zai/glm-5.3',
            effectiveEffort: 'high',
            layer: 'session',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '审查模型：zai/glm-5.3', '模型段取会话所选模型');
  assert.equal(findAllByClass(anchor, 'dsafm_seat_effort').length, 0, '所取来源（会话档位）为 undefined 时不得渲染档位段');
  assert.equal(flatText(anchor), '审查模型：zai/glm-5.3', '另一字段（生效档位）有值不补显（design §7.3.2 显隐跟随所取来源）');
  assert.equal(findAllByClass(anchor, 'dsafm_badge').length, 0, '无回退形态不得出现回退标识段');
});

test('composer 失败分支冒号随界面语言（design §7.5）：中文全角、英文半角加空格', async () => {
  const round = async (lang, expected) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return { ok: true, value: { found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '', globalDefault: 'zai/glm-5.3', globalEffort: '', byParentModel: {}, effective: 'zai/glm-5.3', effectiveEffort: 'low', layer: 'global' } };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
        if (endpoint === 'approveForMe/setSessionModel') return { ok: false, error: 'boom' };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts[lang][key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    let tree = render(dropdown.component, props);
    findNode(tree, primitivesStub.Menu).props.onSelect('zai/glm-5.3');
    await tick();
    await tick();
    hookIndex = 0;
    tree = render(dropdown.component, props);
    const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
    assert.ok(String(anchor.props['aria-label']).endsWith(expected), `无障碍名说明句的失败分支应为「${expected}」结尾`);
  };
  await round('zh', '未能更改本会话的审查模型。boom');
  await round('en', 'Could not change this session’s review model. boom');
});

test('设置页拼接标点随界面语言（design §7.5）：枚举标签不带内部码、预设并列与保存失败冒号两语言各自断言', async () => {
  const collect = (node, pred, found) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) collect(child, pred, found);
      return;
    }
    if (pred(node)) found.push(node);
    collect(node.props?.children, pred, found);
  };
  const round = async (lang, expect, failure) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { trigger: { presets: ['auto-approve', 'workspace-write'] } }, base: {}, user: {}, revision: 1, writable: true },
      // 保存失败两形态：宿主拒绝（解为 false，无可用原因）与真实原因（抛错经前缀机制呈现）。
      ...(failure === 'cause' ? { mutateError: new Error('boom') } : { mutateRejects: true }),
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/presetCatalog') {
          return { ok: true, value: { presets: [{ id: 'auto-approve', label: '自动审批', description: '', isDefault: true }, { id: 'workspace-write', label: 'workspace-write', description: '', isDefault: false }], configured: ['auto-approve'] } };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, rpcCall: env.rpcCall };
    const tree = await expandCard(card.component, props);
    // 枚举标签：mode 下拉的 rules 选项只显示字典文案，不追加内部值。
    const selects = [];
    collect(tree, (node) => node.type === 'select', selects);
    const options = selects.flatMap((sel) => (Array.isArray(sel.props.children) ? sel.props.children : [sel.props.children]));
    const rulesOption = options.find((opt) => opt?.props?.value === 'rules');
    assert.ok(rulesOption, '未找到 mode 下拉的 rules 选项');
    assert.equal(rulesOption.props.children, expect.rules, '枚举标签不追加内部码');
    // 预设并列：已选清单的连接符（拼接项是宿主预设名，判定源走同组件必经的 count 字典值）。
    assert.equal(findByClass(tree, 'dsafm_picker_text').props.children, expect.presetJoin, '已选清单并列连接随界面语言');
    // 保存失败两形态（design §7.5）：宿主拒绝（无可用原因）为单条完整说明、无冒号；真实原因经既有
    // 前缀机制呈现，冒号随界面语言（中文全角、英文半角加空格）。
    findByClass(tree, 'dsafm_picker').props.onClick();
    await tick();
    hookIndex = 0;
    const open = render(card.component, props);
    findByClass(open, 'dsafm_check').props.onChange();
    await tick();
    hookIndex = 0;
    const staged = render(card.component, props);
    const save = findByClass(staged, 'dsafm_save');
    assert.equal(save.props.disabled, false, '有改动后保存应可点');
    save.props.onClick();
    await tick();
    await tick();
    hookIndex = 0;
    const failed = render(card.component, props);
    const failedLine = findAllByClass(failed, 'dsafm_failed')[0];
    assert.ok(failedLine, '保存失败应渲染失败段');
    // 事实判据（不整句冻结）：失败段以真实字典模板 card.failed 为底——client.js 的渲染职责就是
    // 「模板＋语言冒号＋原因」。宿主拒绝（无可用原因）为单条完整说明且无冒号；真实原因时冒号随
    // 界面语言（中文全角、英文半角）且原因片段原样收尾。空白与装饰性标点（逗号/顿号/括号）不是
    // 事实，压平后比较——等义改写不红。
    const template = dicts[lang]['card.failed'];
    const squeeze = (text) => String(text).replace(/\s+/gu, '').replace(/[，、；()（）]/gu, '');
    const saveFailedFacts = (text) => {
      const flat = String(text).replace(/\s+/gu, '');
      if (failure !== 'cause') return !/[::]/u.test(flat) && squeeze(flat) === squeeze(template);
      // 真因前缀：模板句本身（card.failed 原文）后接语言冒号与实际原因（design §7.5）。不再砍掉模板尾标点。
      const colon = /[\u3400-\u9fff]/u.test(template) ? '：' : ':';
      const parts = flat.split(colon);
      return parts.length === 2 && squeeze(parts[0]) === squeeze(template) && parts[1] === 'boom';
    };
    const dirtyPrefix = flatText(`${dicts[lang]['card.unsaved']}${dicts[lang]['card.leaveWarning']}`);
    const line = flatText(failedLine).replace(dirtyPrefix, '');
    assert.equal(saveFailedFacts(line), true, `保存失败两形态按事实判据成立（${lang}/${failure}）`);
    // 对照形态：对渲染产物做空白/标点扰动（等义改写），事实判据仍成立——证明判据约束的是事实，不是逐字措辞。
    const perturbed = line.replace(/\(/gu, ' (').replace(/\)/gu, ' ) ').replace(/,/gu, '、');
    assert.equal(saveFailedFacts(perturbed), true, `等义改写（空白/标点扰动）不破坏保存失败事实判据（${lang}/${failure}）`);
  };
  await round('zh', { rules: '开启', presetJoin: '自动审批、workspace-write' }, 'reject');
  await round('en', { rules: 'On', presetJoin: 'Auto approval, workspace-write' }, 'reject');
  await round('zh', { rules: '开启', presetJoin: '自动审批、workspace-write' }, 'cause');
  await round('en', { rules: 'On', presetJoin: 'Auto approval, workspace-write' }, 'cause');
});

test('缺失清单并列连接随界面语言（design §7.5）：中文顿号、英文半角逗号加空格', async () => {
  const round = async (lang, expected) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { trigger: { presets: ['ghost-a', 'ghost-b'] } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: [], configured: ['ghost-a', 'ghost-b'] } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, rpcCall: env.rpcCall });
    const hints = findAllByClass(tree, 'dsafm_hint').map(flatText);
    assert.ok(hints.includes(expected), `缺失清单的并列连接随界面语言（实际 hints：${hints.join(' | ')}）`);
  };
  await round('zh', '当前目录没有这个已配置的预设：ghost-a、ghost-b。请检查它是否仍在 DSH 中启用。');
  await round('en', 'This configured preset is not in the catalog: ghost-a, ghost-b. Check whether it is still enabled in DSH.');
});

test('审查视图：降级码原样进技术与审计标识抽屉（两语），旧码表文案不再出现', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apE' }];
  const detail = { ...rows[0], humanWaitMs: 0, capture: 'summary' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') {
        return args?.approvalId === 'apE'
          ? { ok: true, value: { status: 'partial', record: detail, degraded: 'queue-overflow,entry:tool-call' } }
          : { ok: true, value: { status: 'ok', record: null } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const readTech = async (lang) => {
    resetHooks();
    const props = { t: (key) => dicts[lang][key] ?? key, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.tech');
    return { tree, text: JSON.stringify(tree), degraded: techValueOf(tree, techLabelOf(dicts[lang], 'detail.degradedCodes')) };
  };
  const en = await readTech('en');
  assert.equal(en.degraded, 'queue-overflow,entry:tool-call', '英文界面原样列出降级码');
  assert.ok(!en.text.includes('Missing information or errors:'), '不再按旧码表把降级码改写成英文句');
  assert.ok(!en.text.includes('Queue full'), '旧码表文案不出现');
  const zh = await readTech('zh');
  assert.equal(zh.degraded, 'queue-overflow,entry:tool-call', '中文界面原样列出降级码');
  assert.ok(!zh.text.includes('缺失或异常情况：'), '不再按旧码表把降级码改写成中文句');
});

test('调查摘要两语展示（design §8.6；ISS-549）：英文形态逐工具状态、截断、跳过计数与范围用半角标点；零调用如实写 0', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apE' }, { ...TRACE_ROWS[1], approvalId: 'apF' }];
  const detailE = { ...rows[0], humanWaitMs: 0, capture: 'summary', investigation: INVESTIGATION_A };
  // 旧记录没带 calls 计数、工具列表为空：调查段在场，按已列条目如实写 0 次调用，不整段隐藏。
  const detailF = { ...rows[1], humanWaitMs: 0, capture: 'summary', investigation: { tools: [] } };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') {
        return args?.approvalId === 'apE' || args?.approvalId === 'apF'
          ? { ok: true, value: { status: 'ok', record: args.approvalId === 'apE' ? detailE : detailF } }
          : { ok: true, value: { status: 'ok', record: null } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.en[key] ?? key, ...view.options.inject() };
  const openAndRead = async (headIndex) => {
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[headIndex].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.tech');
    return { text: JSON.stringify(tree), summary: techValueOf(tree, techLabelOf(dicts.en, 'detail.investigation')) };
  };
  render(view.component, props);
  await tick();
  await tick();
  // 列表倒序：最新行 F 在前、E 在后；调查摘要进技术与审计标识抽屉（design §4.3）。
  const textF = await openAndRead(0);
  assert.equal(textF.summary, 'Investigation calls: 0', '零调用如实写 0 次并保留调查段');
  const textE = await openAndRead(1);
  assert.equal(
    textE.summary,
    'Investigation calls: 3, Failed calls: 1. search_files: Matches are shown for the part searched. Some material was not checked.; Result truncated; Earlier material remains unread; Skipped items: Oversized files 1, Binary or non-text files 2, Skipped links (targets not checked) 2; Range checked: Files attempted 12, Matches found so far 1, Bytes read 4096, Next byte offset 4096. read_file: Call failed; Error code: FS_TIMEOUT. list_dir: No matches in the part searched. Some material was not checked.; Search incomplete; Range checked: Items returned 0, Total directory entries 0',
    '英文形态逐工具展示且标点半角',
  );
  assert.ok(!/[\u3000-\u303F\uFF01-\uFF60]/u.test(textE.summary), '英文调查摘要不得出现全角标点');
});

/**
 * 跳过的链接在记录里的两种形态（design §4.3）。
 * - 现行记录：审查器只写合并计数 `symlinksSkipped`——遍历按目录项识别链接后不跟随，也不探查被跳过的目标，
 *   所以分不清指向目录还是文件；需求负责人定的标签是“跳过的链接（未检查目标）”。
 * - alpha.6 及更早版本的记录：分 `symlinkFilesSkipped` 与 `symlinkDirsSkipped` 两个计数，键的先后沿用当时
 *   `INVESTIGATION_SKIP_KEYS` 的顺序（文件在前、目录在后）。显示时保留原有分类，不合并成一项，也不改用合并项的标签。
 */
const LINK_SKIP_INVESTIGATION_NEW = {
  rounds: 1, calls: 1, failures: 0,
  tools: [{ name: 'search_files', status: 'ok', truncated: true, skipped: { filesSkippedLarge: 1, symlinksSkipped: 2 }, range: { files: 12, total: 1 } }],
};
const LINK_SKIP_INVESTIGATION_OLD = {
  rounds: 1, calls: 1, failures: 0,
  tools: [{ name: 'search_files', status: 'ok', truncated: true, skipped: { filesSkippedLarge: 1, symlinkFilesSkipped: 2, symlinkDirsSkipped: 1 }, range: { files: 12, total: 1 } }],
};

test('跳过的链接：现行记录显示合并计数与“跳过的链接（未检查目标）”，不出现目录或文件的分类（两语）', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apLinkNew' }];
  const detail = { ...rows[0], humanWaitMs: 0, capture: 'summary', investigation: LINK_SKIP_INVESTIGATION_NEW };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: args?.approvalId === 'apLinkNew' ? detail : null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const openAndRead = async (lang) => {
    // 换语言前重置组件状态：行头再点一次会收起详情，每种语言都从收起状态重新点开。
    resetHooks();
    const props = { t: (key) => dicts[lang][key] ?? key, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.tech');
    return { text: JSON.stringify(tree), summary: techValueOf(tree, techLabelOf(dicts[lang], 'detail.investigation')) };
  };
  const zh = await openAndRead('zh');
  assert.match(zh.summary, /跳过的项目：文件过大 1、跳过的链接（未检查目标） 2/u, '合并后的数量只出现一次，标签用需求负责人定的原文');
  assert.doesNotMatch(zh.summary, /未跟随|链接目录|链接文件|目录或文件/u, '现行记录不出现旧分类的任何字样');
  const en = await openAndRead('en');
  assert.match(en.summary, /Skipped items: Oversized files 1, Skipped links \(targets not checked\) 2/u);
  assert.doesNotMatch(en.summary, /not followed|directory or file|Linked (?:directories|files)/u, 'the English view gives no directory/file split');
});

test('跳过的链接：alpha.6 及更早版本的记录保留原有的目录与文件分类，不合并、不改用合并项的标签（两语）', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apLinkOld' }];
  const detail = { ...rows[0], humanWaitMs: 0, capture: 'summary', investigation: LINK_SKIP_INVESTIGATION_OLD };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: args?.approvalId === 'apLinkOld' ? detail : null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const openAndRead = async (lang) => {
    // 换语言前重置组件状态：行头再点一次会收起详情，每种语言都从收起状态重新点开。
    resetHooks();
    const props = { t: (key) => dicts[lang][key] ?? key, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.tech');
    return { text: JSON.stringify(tree), summary: techValueOf(tree, techLabelOf(dicts[lang], 'detail.investigation')) };
  };
  const zh = await openAndRead('zh');
  assert.match(zh.summary, /跳过的项目：文件过大 1、未跟随的链接文件 2、未跟随的链接目录 1/u, '两个旧计数各按原值显示，先后沿用记录里的键序');
  assert.doesNotMatch(zh.summary, /跳过的链接/u, '旧记录不并成“跳过的链接 3”');
  const en = await openAndRead('en');
  assert.match(en.summary, /Skipped items: Oversized files 1, Linked files not followed 2, Linked directories not followed 1/u);
  assert.doesNotMatch(en.summary, /Skipped links/u, 'old records are not relabelled as one merged item');
});

test('跳过的链接：磁盘上的现行记录与 alpha.6 记录经真实记录存储读回后，记录视图按各自口径显示（两语）', async (t) => {
  // 端到端：旧记录按 alpha.6 写入时的行形态直接写入会话文件（同一 schemaVersion，调查摘要的 skipped 分目录与
  // 文件两个计数）；现行记录随后由真实存储追加写出。换一个新的存储实例从磁盘读回，再交给真实的记录视图渲染。
  const dir = mkdtempSync(join(tmpdir(), 'afm-linkskip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const oldBase = { sessionId: 's1', callId: 'c_old', toolName: 'pwsh', origin: 'main', capture: 'summary', persisted: true, schemaVersion: 2 };
  appendFileSync(join(dir, 's1.jsonl'), `${[
    { ...oldBase, reviewId: 's1:c_old:review:apOld', kind: 'review', approvalId: 'apOld', startedAt: 1000, stage: 'reviewing', modelOutcome: 'allow', risk: 'low', rationale: '范围内', investigation: LINK_SKIP_INVESTIGATION_OLD },
    { ...oldBase, reviewId: 's1:c_old:settle:apOld', kind: 'settle', approvalId: 'apOld', startedAt: 1000, endedAt: 1500, finalOutcome: 'allowed-once', decisionSource: 'model' },
  ].map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const store = createTraceStore({ dir });
  assert.equal((await store.init()).ok, true);
  const base = { sessionId: 's1', callId: 'c_new', toolName: 'pwsh', origin: 'main', capture: 'summary' };
  assert.equal(await store.record({
    ...base, kind: 'review', approvalId: 'apNew', startedAt: 3000, stage: 'reviewing', modelOutcome: 'allow', risk: 'low', rationale: '范围内',
    investigation: LINK_SKIP_INVESTIGATION_NEW,
  }), true);
  assert.equal(await store.record({ ...base, kind: 'settle', approvalId: 'apNew', startedAt: 3000, endedAt: 3500, finalOutcome: 'allowed-once', decisionSource: 'model' }), true);
  await store.flush();
  const fresh = createTraceStore({ dir });
  await fresh.init();
  const listed = await fresh.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 2, '两条记录都从磁盘读回');
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: await fresh.list('s1') };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: await fresh.detail('s1', args?.approvalId) };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const openAndRead = async (lang, headIndex) => {
    // 换语言前重置组件状态：行头再点一次会收起详情，每种语言都从收起状态重新点开。
    resetHooks();
    const props = { t: (key) => dicts[lang][key] ?? key, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[headIndex].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.tech');
    const text = JSON.stringify(tree);
    return { text, summary: techValueOf(tree, techLabelOf(dicts[lang], 'detail.investigation')) };
  };
  // 列表按服务端顺序倒过来显示：后写入的现行记录在前，旧记录在后。点开后以详情里的调用标识核对点的是哪一条。
  // 跳过清单都以“紧跟分号与已查范围”收尾：清单后面多出任何一项（例如读取器给旧记录补上合并项）都会失败。
  const newZh = await openAndRead('zh', 0);
  assert.ok(newZh.text.includes('c_new') && !newZh.text.includes('c_old'), '前置：第一行是现行记录');
  assert.match(newZh.summary, /跳过的项目：文件过大 1、跳过的链接（未检查目标） 2；已查范围/u, '磁盘上的现行记录');
  const oldZh = await openAndRead('zh', 1);
  assert.ok(oldZh.text.includes('c_old') && !oldZh.text.includes('c_new'), '前置：第二行是 alpha.6 记录');
  assert.match(oldZh.summary, /跳过的项目：文件过大 1、未跟随的链接文件 2、未跟随的链接目录 1；已查范围/u, '磁盘上的 alpha.6 记录保留原有分类');
  assert.doesNotMatch(oldZh.summary, /跳过的链接/u, '读取器没有给旧记录补合并项');
  const newEn = await openAndRead('en', 0);
  assert.ok(newEn.text.includes('c_new') && !newEn.text.includes('c_old'), 'precondition: the first row is the current record');
  assert.match(newEn.summary, /Skipped items: Oversized files 1, Skipped links \(targets not checked\) 2; Range checked/u);
  const oldEn = await openAndRead('en', 1);
  assert.ok(oldEn.text.includes('c_old') && !oldEn.text.includes('c_new'), 'precondition: the second row is the alpha.6 record');
  assert.match(oldEn.summary, /Skipped items: Oversized files 1, Linked files not followed 2, Linked directories not followed 1; Range checked/u);
  assert.doesNotMatch(oldEn.summary, /Skipped links/u, 'the reader adds no merged item to the old record');
});

test('composer 回退且无生效模型（§7.3.2:580）：未指定承载模型段、无档位段、标识段仍在场', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider 不存在', effectiveLayer: 'global', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const anchor = findNode(tree, primitivesStub.Menu).props.anchor;
  // 无生效模型：模型段只显「未指定」，无档位段（不补造档位取值）。
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '未指定', '无生效模型时模型段显示未指定');
  assert.equal(findAllByClass(anchor, 'dsafm_seat_effort').length, 0, '无生效模型时不得渲染档位段');
  // 回退形态标识段仍在场（「未指定」本身即回退结果）。
  const badge = findAllByClass(anchor, 'dsafm_badge').find((node) => flatText(node) === '已回退');
  assert.ok(badge, '回退且无生效模型时回退标识段仍应在场');
  assert.match(String(anchor.props['aria-label']), /^未指定 已回退；/, '无障碍名以空格承接标识再加分隔符');
});

test('拼接标点封闭白名单（design §7.5）：英文字典零全角、client.js 全角扫描命中只在白名单内', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({});
  client.apply(env.ctx);
  // 字典层：英文字典全部键值对全角字符类零命中（静态断言）。
  const en = env.dictionaries[0].dicts.en;
  const badKeys = Object.entries(en).filter(([, value]) => /[\u3000-\u303F\uFF01-\uFF60]/u.test(value)).map(([key]) => key);
  assert.deepEqual(badKeys, [], '英文字典不得含全角字符');
  // 扫描层：client.js 的字符串值、模板字符串与正则式按 7.5 封闭白名单断言——
  // ①中文字典条目 ②代码注释 ③两语言双形剥离正则 ④语言判定分支的中文侧取值 ⑤中文内容判定式。
  const violations = [];
  SOURCE.split('\n').forEach((line, index) => {
    if (!/[\u3000-\u303F\uFF01-\uFF60]/u.test(line)) return;
    if (/^\s*\*/u.test(line) || /^\s*\/\*/u.test(line)) return; // ②块注释（含续行）
    const code = line.replace(/\/\/.*$/u, '');
    if (!/[\u3000-\u303F\uFF01-\uFF60]/u.test(code)) return; // ②行注释
    const inWhitelist =
      // ①（英文侧零全角由字典层保证）；键名可含冒号——枚举值随键落字典（如 binding.origin.delegated:*）。
      /^\s*"[A-Za-z0-9_.:\-]+":\s*"[^"]*[\u3000-\u303F\uFF01-\uFF60][^"]*",?\s*$/u.test(line) ||
      /^\s*\[?"[^"]*[\u3000-\u303F\uFF01-\uFF60][^"]*",\s*"composer\.error\.[A-Za-z]+"\]?,?\s*$/u.test(line) || // ①-b 旧版中文整句键（Map 数组项，值是 ASCII 字典键；兼容映射，非新拼接点）
      /\?\s*"[：、；（。]"\s*:/u.test(code) || /\?\s*`（\$\{[^}]*\}）`\s*:/u.test(code) || // ④（语言判定分支的中文侧取值：冒号、顿号、分号、左括号、句号——句号用于调查摘要分段收尾，ISS-549）
      /\?\s*`（行 \$\{[^}]*\}）`/u.test(code) || // ④-b 组外提示行号拼接（rowTag：中文档「（行 N）」、英文档半角）
      /（\\?\{v\\?\}）|\[:：\]|实际使用：\|Currently using:/u.test(code) || // ③
      /startsWith\("审查未执行："\)|startsWith\("review not run: "\)|\^(?:\(\?:)?审查未执行：/u.test(code) || /^const NOT_RUN_PREFIX/u.test(code) || // ⑤（判定式常量实名；调度失败前缀两语——zh/en 各一形；ATTEMPT_PREFIX 是纯 ASCII 正则，不涉全角）
      /^\s*"(?:用户拒绝规则 denyPatterns\[|命令命中规则强制拒绝清单：)",\s*$/u.test(code); // ⑤-b 旧自定义规则理由句前缀（LEGACY_CUSTOM_RULE_PREFIXES 数组项）：只用于 startsWith 判定，不参与拼接
    if (!inWhitelist) violations.push(`${index + 1}: ${line.trim().slice(0, 90)}`);
  });
  // 已知边界：`//` 剥离按行注释处理——字符串值内位于 `//` 之后的全角会被当注释剥掉（静默漏报，
  // 不会被扫出）；位于 `//` 之前的仍会命中。当前 client.js 的字符串值无 `//` 形态，属可接受边界；
  // 如需收严须先剥字符串再剥注释。
  assert.deepEqual(violations, [], `client.js 全角字符出现在封闭白名单之外（design §7.5，新增拼接点须同步清单与断言）：\n${violations.join('\n')}`);
});

test('设置页补入缺失预设：旧表说明、添加按钮、确认文案、一次性标识和成功提示按需求原文显示', async () => {
  resetHooks();
  const calls = [];
  const env = makeCtx({
    call: async (endpoint, args) => {
      calls.push({ endpoint, args });
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } } } };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: [], configured: [] } };
      if (endpoint === 'approveForMe/presetRepairState') {
        return { ok: true, value: { status: 'old-table', canAdd: true, profile: '工作', oldTableOverride: true } };
      }
      if (endpoint === 'approveForMe/presetRepairPreview') {
        return { ok: true, value: { status: 'preview', operationId: 'op-0123456789abcdef', profile: '工作' } };
      }
      if (endpoint === 'approveForMe/presetRepairConfirm') return { ok: true, value: { status: 'added', profile: '工作' } };
      if (endpoint === 'approveForMe/presetRepairCancel') return { ok: true, value: { status: 'cancelled' } };
      return { ok: true, value: {} };
    },
  });
  loadClient().apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const draw = () => render(card.component, props);
  let tree = await expandCard(card.component, props);
  const repair = () => findAllByClass(tree, 'dsafm_repair')[0];
  assert.ok(repair(), '缺项说明在表单顶部');
  assert.ok(flatText(repair()).includes(dicts.zh['presetRepair.oldTable']));
  assert.equal(calls.some((item) => item.endpoint === 'approveForMe/presetRepairPreview'), false, '未点添加前不核对会话/不预览');
  const add = findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === dicts.zh['presetRepair.add']);
  assert.ok(add, '提供添加按钮');
  add.props.onClick();
  await tick();
  await tick();
  tree = draw();
  assert.ok(calls.some((item) => item.endpoint === 'approveForMe/presetRepairPreview' && item.args.pageId.startsWith('page-')));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.confirmNeed'].replace('{profile}', '工作')));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.confirmPreserve']));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.confirmUninstall']));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.sessionRead']));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.reload']));
  const confirm = findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === dicts.zh['presetRepair.confirm']);
  assert.ok(confirm, '确认按钮');
  confirm.props.onClick();
  await tick();
  await tick();
  tree = draw();
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.added']));
  assert.ok(flatText(tree).includes(dicts.zh['presetRepair.menuHint']));
  const confirmCall = calls.find((item) => item.endpoint === 'approveForMe/presetRepairConfirm');
  assert.ok(confirmCall);
  assert.deepEqual(confirmCall.args, { pageId: calls.find((item) => item.endpoint === 'approveForMe/presetRepairPreview').args.pageId, operationId: 'op-0123456789abcdef' });
  assert.equal(findAllByClass(tree, 'dsafm_button').some((button) => button.props.children === dicts.zh['presetRepair.add']), false, '成功后不再显示添加按钮');
});

test('设置页补入缺失预设：未保存草稿时点添加只显示先保存说明，不发起预览', async () => {
  resetHooks();
  const calls = [];
  const env = makeCtx({
    call: async (endpoint) => {
      calls.push(endpoint);
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } } } };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      if (endpoint === 'approveForMe/presetRepairState') return { ok: true, value: { status: 'old-table', canAdd: true, profile: '工作' } };
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: [{ id: 'workspace-write', label: 'workspace-write', description: '', isDefault: true, isAuto: false, sandbox: 'workspace-write', approval: 'ask' }], configured: [] } };
      return { ok: true, value: {} };
    },
  });
  loadClient().apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 打开接管名单选择面板并切换一项，形成未保存草稿。
  findByClass(tree, 'dsafm_picker').props.onClick();
  await tick();
  hookIndex = 0;
  const opened = render(card.component, props);
  findByClass(opened, 'dsafm_check').props.onChange();
  await tick();
  hookIndex = 0;
  const current = render(card.component, props);
  const addButton = findAllByClass(current, 'dsafm_button').find((button) => button.props.children === dicts.zh['presetRepair.add']);
  assert.ok(addButton);
  addButton.props.onClick();
  await tick();
  assert.equal(calls.includes('approveForMe/presetRepairPreview'), false, '有草稿不发起预览');
  const next = render(card.component, props);
  assert.ok(flatText(next).includes(dicts.zh['presetRepair.dirty']));
});

test('composer 分置提示（§7.2.0）：无 modelIssues 字段（旧宿主）时不渲染提示行，也不显示资料提醒', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 旧宿主：状态里没有 modelIssues 字段。
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_warnline').length, 0, '旧宿主无 modelIssues 时不渲染模型提示行');
  assert.equal(JSON.stringify(tree).includes('datause.title'), false, '会话输入框不再显示资料提醒');
});

test('composer 配置阻断：在原模型按钮位置说明插件配置无效、申请由 DSH 审批，并提供设置入口', async () => {
  resetHooks();
  const env = mountComposer({ state: { ...getStateResult(), active: false, blockedBy: 'config-blocked' } });
  const rendered = await renderComposer(env);
  assert.equal(rendered.menu, undefined, '不显示会被误认为恢复的模型菜单');
  const text = JSON.stringify(rendered.tree);
  assert.ok(text.includes('插件配置无效，暂由 DSH 审批。请检查 DSH 启动日志，修正配置后再试。'), '说明实际接管状态与原因');
  assert.equal(text.includes('拒绝规则'), false, '不引用已退役的文本拒绝规则');
  assert.equal(text.includes('内置危险规则'), false, '不声称只保留内置规则（该状态下申请整体交宿主）');
  assert.ok(text.includes('插件设置'), '提供打开插件设置入口');
});

test('composer blockedBy 以服务端为准：会话可接管性原因隐藏提醒与控件，全局原因才显示提醒', async () => {
  const cases = [
    ['mode-off', false],
    ['preset-unknown', false],
    ['preset-not-listed', false],
    ['root-not-takeover', false],
    ['subagents-skip', false],
    ['subagents-unknown', false],
    ['config-blocked', true],
    // 官方 auto 但已保存名单不含 auto（默认夹具 list=['auto-approve']）：与普通会话原因一样只隐藏（requirements §6.2 第 406 行）。
    ['official-auto', false],
  ];
  for (const [blockedBy, reminder] of cases) {
    resetHooks();
    const env = mountComposer({ state: { ...getStateResult(), active: false, blockedBy } });
    const rendered = await renderComposer(env);
    assert.equal(rendered.menu, undefined, `${blockedBy} 不显示模型菜单`);
    const text = JSON.stringify(rendered.tree);
    const hasReminder = text.includes('插件配置无效');
    assert.equal(hasReminder, reminder, `${blockedBy} 提醒显隐与服务端原因一致`);
  }
});

test('composer 空全局默认提示（ISS-654）：跟随成功用中性来源行，不显示警告', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 会话未单独选择审查模型（sessionModel 空）＋全局默认为空：空默认条目的
        // effectiveModel 填会话执行助手当前模型（design §7.2.0），随「实际使用」句展示。
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'follow-parent',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.ok(wrap, '空默认条目也应渲染座位包裹层');
  assert.ok(findNode(wrap, primitivesStub.Menu), '包裹层内应仍有 Menu');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 0, '正常跟随不显示警告');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '来源说明不再常驻按钮下方');
  const sourceItem = findNode(wrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.ok(sourceItem, '来源说明在菜单顶部');
  assert.equal(sourceItem.text, dicts.zh['composer.currentSource'].replace('{source}', dicts.zh['layer.follow-parent']), '顶层说明实际来源是跟随执行助手');
  assert.equal(sourceItem.label, undefined, '菜单标签项按宿主契约只用 text');
  assert.doesNotMatch(JSON.stringify(sourceItem), /不可用|故障|警告/u, '来源行不带警告措辞');
});

test('composer 空全局默认提示（ISS-654）：生效模型为空时中性来源行仍不补「实际使用」', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'follow-parent',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.ok(wrap, '空默认条目应渲染座位包裹层');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 0, '正常跟随不显示警告');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '来源说明不再常驻按钮下方');
  const sourceItem = findNode(wrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.ok(sourceItem, '来源说明在菜单顶部');
  const text = sourceItem.text;
  assert.equal(text, dicts.zh['composer.currentSource'].replace('{source}', dicts.zh['layer.follow-parent']), '来源说明不依赖生效模型是否存在');
  assert.doesNotMatch(text, /实际使用/u, 'effectiveModel 为空串时不补「实际使用」句');
});

test('composer 空全局默认提示（ISS-654）：父模型引用不可用时才显示警告与无回退说明', async () => {
  // 空全局默认条目直退终点 unavailable（父引用校验失败）：只显示 followFailed 与无回退句，
  // 不再渲染旧 globalUnsetShadowed 警告，也不以中性来源行冒充可用。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'unavailable', effectiveModel: '' },
            ],
            effective: '',
            effectiveEffort: '',
            layer: 'unavailable',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 1, '不可用只显示一条警告');
  const warningText = flatText(warns[0]);
  assert.equal(warningText, `${dicts.zh['warn.modelIssue.followFailed']}${dicts.zh['warn.modelIssue.noFallback']}`, '警告说明独立调用不可用且没有回退，中文句间直连');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '不可用时不显示中性来源行');
  assert.doesNotMatch(warningText, /实际使用/u, '生效模型为空时不显示实际使用句');
});

test('composer 空全局默认提示（ISS-654）：被有效映射截住时用中性规则行说明实际接收方', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 空全局默认条目的 effectiveLayer＝parent-map（解析被有效映射截住，未落到零值语义）→
        // 控件用 globalUnsetShadowed 键：不声称当前跟随，实际生效按真实解析呈现（design §7.3.1）。
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'parent-map', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'parent-map',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.ok(wrap, 'shadowed 条目应渲染座位包裹层');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 0, '规则命中不是警告');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '规则说明不再常驻按钮下方');
  const sourceItem = findNode(wrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.ok(sourceItem, '规则说明在菜单顶部');
  assert.equal(sourceItem.text, dicts.zh['composer.ruleNext'].replace('{model}', 'zai/glm-5.3'), '规则行说明实际接收方');
  assert.doesNotMatch(sourceItem.text, /跟随/u, '被映射截住不得声称当前跟随');
  assert.doesNotMatch(JSON.stringify(wrap), /本会话未单独选择审查模型/, '不得误用已退役的 followParent 键文案');
});

test('空全局默认提示：规则模型缺席时退回中性来源行，不拼「按规则使用 。」残句（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'parent-map', effectiveModel: '' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'parent-map',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '来源说明不再常驻按钮下方');
  const sourceItem = findNode(wrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.ok(sourceItem, '仍给出菜单顶部来源说明');
  assert.equal(sourceItem.text, dicts.zh['composer.currentSource'].replace('{source}', dicts.zh['layer.parent-map']), '模型缺席时说明规则来源，不空出 {model}');
  assert.equal(JSON.stringify(tree).includes('此会话按规则使用 。'), false, '不得拼出残句');
  assert.doesNotMatch(JSON.stringify(tree), /按规则使用\s*。/u, '不得留下空的按规则使用句');
  assert.equal(findAllByClass(wrap, 'dsafm_warnline').length, 0, '中性来源不是警告');
});

test('空全局默认提示：未知生效层用中性来源行写明未知，不静默留空（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'future-layer', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'future-layer',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.equal(findAllByClass(wrap, 'dsafm_noteline').length, 0, '来源说明不再常驻按钮下方');
  const sourceItem = findNode(wrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.ok(sourceItem, '未知生效层仍在菜单顶部说明');
  assert.equal(sourceItem.text, dicts.zh['composer.currentSource'].replace('{source}', dicts.zh['enum.unknown'].replace('{v}', 'future-layer')), '未知层按「{v}（含义未知）」写明来源');
  assert.equal(findAllByClass(wrap, 'dsafm_warnline').length, 0, '未知层不冒充不可用警告');
});

test('composer 提示互斥（§7.2.0）：会话已选择且不可用时只渲染 session 条目，不另渲染空默认行', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 两条同时在数据通道里（宿主按 reviewer.model 为空照发 global 空默认条目）：
        // 会话已单独选择且不可用 → 控件附近只渲染 session 条目，跟随状态由其回退结果承载。
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: 'zai/gone-9',
            sessionEffort: '',
            globalDefault: '',
            globalEffort: '',
            modelIssues: [
              { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
              { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider 不存在', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
            ],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'follow-parent',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  const wrap = findByClass(tree, 'dsafm_seatwrap');
  assert.ok(wrap, '有提示时应渲染座位包裹层');
  const warns = findAllByClass(wrap, 'dsafm_warnline');
  assert.equal(warns.length, 1, '互斥：控件附近至多一条（design §7.2.0）');
  const text = JSON.stringify(warns[0]);
  assert.equal(flatText(warns[0]), warningText(dicts.zh, 'warn.modelIssue.session', { configured: 'zai/gone-9', reason: 'provider 不存在', layer: 'follow-parent', model: 'zai/glm-5.3' }), 'session不可用条目独占提示并展示真实跟随结果');
  assert.doesNotMatch(text, /本会话未单独选择审查模型/, '不得另渲染空全局默认行（warn.modelIssue.followParent）');
});

test('没有空全局默认条目时不渲染来源行：normal／legacy／session-selected／mutex 四类（ISS-561）', async () => {
  const cases = [
    {
      name: 'normal（已配置全局默认）',
      state: {
        found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '',
        globalDefault: 'zai/glm-5.3', globalEffort: '', modelIssues: [],
        effective: 'zai/glm-5.3', effectiveEffort: '', layer: 'global',
      },
    },
    {
      name: 'legacy（旧宿主无 modelIssues）',
      state: {
        found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '',
        globalDefault: 'zai/glm-5.3', globalEffort: '',
        effective: 'zai/glm-5.3', effectiveEffort: '', layer: 'global',
      },
    },
    {
      name: 'session-selected（会话已单独选择）',
      state: {
        found: true, active: true, preset: 'auto-approve', sessionModel: 'zai/glm-5.3', sessionEffort: '',
        globalDefault: '', globalEffort: '',
        modelIssues: [
          { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
        ],
        effective: 'zai/glm-5.3', effectiveEffort: '', layer: 'follow-parent',
      },
    },
    {
      name: 'mutex（会话已选不可用＋空全局默认并存）',
      state: {
        found: true, active: true, preset: 'auto-approve', sessionModel: 'zai/gone-9', sessionEffort: '',
        globalDefault: '', globalEffort: '',
        modelIssues: [
          { scope: 'global', ruleProvider: null, ruleModel: '', configured: '', reason: '全局默认审查模型未设置', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
          { scope: 'session', ruleProvider: null, ruleModel: '', configured: 'zai/gone-9', reason: 'provider 不存在', effectiveLayer: 'follow-parent', effectiveModel: 'zai/glm-5.3' },
        ],
        effective: 'zai/glm-5.3', effectiveEffort: '', layer: 'follow-parent',
      },
    },
  ];
  for (const item of cases) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: item.state };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: { efforts: [{ id: 'low' }] } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(dropdown.component, props);
    assert.equal(findAllByClass(tree, 'dsafm_noteline').length, 0, `${item.name}：没有空全局默认条目时不得常驻来源行`);
    // 包裹层始终保留：它是宿主工具行的 flex 项，负责收缩并让出宿主模式控件宽度（design §7.3）。
    assert.ok(findByClass(tree, 'dsafm_seatwrap'), `${item.name}：无提示时也保留座位包裹层（窄屏不压宿主模式控件）`);
  }
});

test('结构化规则行：目录选择全 id 往返不变形，两种作用范围回显口径不同（design §6.2/§7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: {} },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  findByClass(tree, 'dsafm_map_add').props.onClick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_scope_mode').props.value, 'any', '新行默认任意 provider');

  // 切到「指定 provider」：行内出现 provider 选择，默认取目录首个 provider。
  findByClass(row, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  const providerSelect = findByClass(row, 'dsafm_map_provider');
  assert.ok(providerSelect, '指定 provider 时应有 provider 选择');
  assert.equal(providerSelect.props.value, 'deepseek', 'provider 默认取目录首个');
  assert.deepEqual(providerSelect.props.children.filter(Boolean).map((option) => option.props.children), ['card.map.placeholder.provider', 'deepseek', 'zai', 'card.map.custom']);

  // 执行助手模型下拉只列该 provider 的模型；选项值＝provider 与 id 的拼接，选择查回纯 id，不切斜杠。
  const agentSelect = findByClass(row, 'dsafm_map_parent');
  assert.deepEqual(agentSelect.props.children.filter(Boolean).map((option) => option.props.value), ['', 'deepseek/deepseek-chat', '__custom__']);
  agentSelect.props.onChange({ target: { value: 'deepseek/deepseek-chat' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'deepseek/deepseek-chat', '指定 provider 的回显是拼接值（design §6.2）');

  // 审查模型与档位。
  findByClass(row, 'dsafm_model').props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(env.writes.length, 0, '编辑只暂存，不应写库');
  let save = findByClass(current, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有改动后保存应可点');
  save.props.onClick();
  await tick();
  let rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.equal(env.writes.some((op) => op.path.join('.') === 'reviewer.byParentModel'), false, '旧字典无内容不应写旧字典路径');
  assert.deepEqual(
    rulesOps[rulesOps.length - 1].value,
    [{ match: { provider: 'deepseek', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }],
    '保存写入结构化规则，id 全程不变形（不切斜杠、不剥前缀；档位原为空则保持空）',
  );
  // 设置写入形状契约：客户端写出的规则必须直接通过服务端 schema 与生效校验，
  // 而不是只与客户端自己的读法自洽。
  const savedRules = normalizeConfig(Config({ reviewer: { parentModelRules: rulesOps[rulesOps.length - 1].value } }));
  assert.deepEqual(validateEffectiveConfig(savedRules), [], '客户端写出的父模型规则与服务端 schema 同形');
  // 确认回读通过后清理（替身需再渲染一轮让确认 effect 的清理进闭包，真实 React 自动重渲染）。
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];

  // 作用范围切回任意：回显变纯 id，保存写 provider=null 的规则。
  findByClass(row, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'any' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_provider'), undefined, '任意 provider 时不应有 provider 选择');
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'deepseek-chat', '任意 provider 的回显是纯 id（design §6.2）');
  save = findByClass(current, 'dsafm_save');
  save.props.onClick();
  await tick();
  rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.deepEqual(
    rulesOps[rulesOps.length - 1].value,
    [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }],
    '切回任意 provider 保存应写 provider:null',
  );
});

test('映射表空条件行：行级说明在场、选模型后消失（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: {} },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_map_note').length, 0, '初始无空条件行说明');
  // 新增空行：行级说明在场（保存计划丢弃该行＝无有效改动，保存置灰的原因亮在行上）。
  findByClass(tree, 'dsafm_map_add').props.onClick();
  hookIndex = 0;
  let current = render(card.component, props);
  const notes = findAllByClass(current, 'dsafm_map_note');
  assert.equal(notes.length, 1, '空条件行应出现行级说明');
  assert.equal(notes[0].props.children, 'card.map.incomplete', '说明文案走字典键 card.map.incomplete');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '空行被丢弃＝无有效改动，保存置灰');
  // 选定执行助手模型：条件说明换成审查模型说明；行仍不完整，保存继续置灰。
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(row, 'dsafm_map_parent').props.onChange({ target: { value: 'deepseek/deepseek-chat' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const targetNotes = findAllByClass(current, 'dsafm_map_note');
  assert.equal(targetNotes.length, 1, '条件填好、审查模型未选时保留行级说明');
  assert.equal(targetNotes[0].props.children, 'card.map.targetIncomplete', '说明改走审查模型不完整键');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '目标未填的行仍被丢弃，保存置灰');
  // 选定审查模型：行完整，说明消失、保存恢复可用。
  row = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(row, 'dsafm_model').props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_note').length, 0, '选定审查模型后行级说明消失');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '有可保存的规则改动');
});

test('映射表空审查模型行：行级说明在场、保存时丢弃，写出规则通过服务端校验', async () => {
  resetHooks();
  const client = loadClient();
  const seedRule = { match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' };
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [seedRule] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-chat-mini' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-air' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '未改动时保存置灰');
  // 新行只填执行助手模型，审查模型留空：该行在保存计划里不保留，不能写出无效 target。
  findByClass(tree, 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let rows = findAllByClass(current, 'dsafm_map_row');
  assert.equal(rows.length, 2, '新增行进入显示表');
  findByClass(rows[1], 'dsafm_map_parent').props.onChange({ target: { value: 'deepseek-chat-mini' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  rows = findAllByClass(current, 'dsafm_map_row');
  const notes = findAllByClass(current, 'dsafm_map_note');
  assert.equal(notes.length, 1, '空审查模型行应有行级说明');
  assert.equal(notes[0].props.children, 'card.map.targetIncomplete', '说明文案走字典键 card.map.targetIncomplete');
  assert.equal(findByClass(rows[1], 'dsafm_model').props.disabled, false, '合法控件不因另一行不完整被禁用');
  assert.equal(findAllByClass(current, 'dsafm_map_dup').length, 0, '不同执行助手模型不构成重复条件');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '只新增不保留的行不构成有效改动');
  // 合法行的有效改动仍可保存；不保留的空目标行不得写进规则清单。
  findByClass(rows[0], 'dsafm_model').props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const save = findByClass(current, 'dsafm_save');
  assert.equal(save.props.disabled, false, '合法行改动应可保存');
  save.props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.equal(rulesOps.length, 1, '保存写入一次规则清单');
  const written = rulesOps[rulesOps.length - 1].value;
  assert.deepEqual(
    written,
    [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3-air' }, effort: '' }],
    '空审查模型行被丢弃，只写合法行',
  );
  const saved = normalizeConfig(Config({ reviewer: { parentModelRules: written } }));
  assert.deepEqual(validateEffectiveConfig(saved), [], '客户端写出的规则直接通过服务端 schema 与生效校验');
});

test('清空已有映射行的审查模型：保存按不保留该行处理，配置仍通过服务端校验', async () => {
  resetHooks();
  const client = loadClient();
  const seedRule = { match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' };
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [seedRule] } },
      base: {},
      user: { reviewer: { parentModelRules: [seedRule] } },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const row = findAllByClass(tree, 'dsafm_map_row')[0];
  findByClass(row, 'dsafm_model').props.onChange({ target: { value: '' } });
  await tick();
  hookIndex = 0;
  const current = render(card.component, props);
  const notes = findAllByClass(current, 'dsafm_map_note');
  assert.equal(notes.length, 1, '清空审查模型后应有行级说明');
  assert.equal(notes[0].props.children, 'card.map.targetIncomplete', '说明文案与新建空目标行一致');
  const save = findByClass(current, 'dsafm_save');
  assert.equal(save.props.disabled, false, '清空已有行构成可保存改动');
  save.props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.deepEqual(rulesOps[rulesOps.length - 1].value, [], '清空审查模型的行不写入规则清单');
  const saved = normalizeConfig(Config({ reviewer: { parentModelRules: rulesOps[rulesOps.length - 1].value } }));
  assert.deepEqual(validateEffectiveConfig(saved), [], '写出空清单仍通过服务端 schema 与生效校验');
});

test('映射行重复条件：仅比较现行规则，行级错误阻止保存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        fallback: 'ask',
        reviewer: {
          parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }, { match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }],
          byParentModel: {
            'deepseek-chat': { model: 'zai/glm-5.3', effort: 'low' },
            'deepseek/deepseek-chat': { model: 'zai/glm-5.3', effort: '' },
          },
        },
      },
      base: {},
      user: { fallback: 'ask' },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const wraps = findAllByClass(tree, 'dsafm_map_rowwrap');
  assert.equal(wraps.length, 2);
  assert.equal(findAllByClass(tree, 'dsafm_map_dup').length, 2, '两行都应有行级重复错误');
  // 快照自带重复：即便只改其他字段，保存也应被阻止（错误在场却可保存会自相矛盾）。
  const fallbackSelect = findAllByClass(tree, 'dsafm_input').find((node) => node.type === 'select' && node.props.value === 'ask');
  fallbackSelect.props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '重复条件在场时保存应禁用');
  assert.equal(env.writes.length, 0, '不应写库');

  // 手输同一纯 id 到新行也构成重复；换条件后错误消失、恢复可保存。
  hookIndex = 0;
  current = render(card.component, props);
  const add = findByClass(current, 'dsafm_map_add');
  add.props.onClick();
  hookIndex = 0;
  current = render(card.component, props);
  let newRow = findAllByClass(current, 'dsafm_map_row')[2];
  findByClass(newRow, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  newRow = findAllByClass(current, 'dsafm_map_row')[2];
  const customInput = findAllByClass(newRow, 'dsafm_input').find((node) => node.type === 'input');
  customInput.props.onChange({ target: { value: 'deepseek-chat' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_dup').length, 3);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '重复条件应阻止保存');
  const rows3 = findAllByClass(current, 'dsafm_map_row');
  const typed = findAllByClass(rows3[2], 'dsafm_input').find((node) => node.type === 'input');
  typed.props.onChange({ target: { value: 'glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_dup').length, 2, '换条件后新行不再重复（旧表自带的重复仍在）');
});

test('映射行重复条件同口径 trim：空白前后缀条件判重复并禁存（不待入库后被宿主防线拒绝）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        reviewer: {
          parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }],
        },
      },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_map_dup').length, 0, '单行条件不报重复');

  // 新行手输带空白前后缀的同 id：比较键与持久化同口径（键化前 trim），行级即判重复。
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_map_add').props.onClick();
  hookIndex = 0;
  current = render(card.component, props);
  let newRow = findAllByClass(current, 'dsafm_map_row')[1];
  findByClass(newRow, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  newRow = findAllByClass(current, 'dsafm_map_row')[1];
  const customInput = findAllByClass(newRow, 'dsafm_input').find((node) => node.type === 'input');
  customInput.props.onChange({ target: { value: ' deepseek-chat ' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_dup').length, 2, '「chat」与「 chat」两行都应报行级重复错误');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '重复条件应阻止保存');
  assert.equal(env.writes.length, 0, '禁存：不写库（避免入库成重复规则后 normalizeConfig 读取抛错）');
});

test('映射行重复条件 provider 侧空白：快照两行「foo」与「 foo 」即报行级重复并禁存', async () => {
  resetHooks();
  const client = loadClient();
  // 快照直构（不走真实 normalizeConfig——重复对会在读取层即被拦截，到不了行级防线断言）。
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        reviewer: {
          parentModelRules: [
            { match: { provider: 'foo', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' },
            { match: { provider: ' foo ', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' },
          ],
        },
      },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_map_dup').length, 2, 'provider 去空白行与首尾空白行都应报行级重复');
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '重复条件应阻止保存');
});

test('退役字典不产生规则、确认或重复提示，改其他字段、删除规则及恢复默认都不写旧键', async () => {
  for (const action of ['fallback', 'delete', 'reset', 'model', 'provider']) {
    resetHooks();
    const old = { 'deepseek-chat': 'old/model', 'deepseek/deepseek-chat': 'old/model', other: 42 };
    const reviewer = { byParentModel: old, model: 'zai/glm-5.3', parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }] };
    const env = makeCtx({ call: async (endpoint) => ({ ok: true, value: endpoint.endsWith('/modelCatalog') ? { providers: [{ id: 'specific', models: [] }] } : {} }),
      snapshot: { status: 'ready', writable: true, revision: 1,
      value: { reviewer, fallback: 'ask' }, user: { reviewer }, base: { reviewer: { model: 'base/m', byParentModel: old } } } });
    loadClient().apply(env.ctx);
    const { component } = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
    const tree = await expandCard(component, props);
    const draw = () => render(component, props);
    assert.equal(findAllByClass(tree, 'dsafm_map_row').length, 1);
    assert.equal(findAllByClass(tree, 'dsafm_map_confirm').length, 0);
    assert.equal(findAllByClass(tree, 'dsafm_map_dup').length, 0);
    const change = (control, value) => control.props.onChange({ target: { value } });
    if (action === 'fallback') change(findAllByClass(tree, 'dsafm_input').find((node) => node.props.value === 'ask'), 'reject');
    if (action === 'delete') findByClass(tree, 'dsafm_map_del').props.onClick();
    if (action === 'reset') {
      const field = findAllByClass(tree, 'dsafm_field').find((entry) => JSON.stringify(entry).includes('card.field.parentModelRules'));
      findByClass(field, 'dsafm_reset').props.onClick();
      assert.equal(findAllByClass(draw(), 'dsafm_map_row').length, 0);
    }
    if (action === 'model') change(findAllByClass(tree, 'dsafm_model').find((node) => node.props.id === 'approve-for-me-ctl-reviewer-model'), '');
    if (action === 'provider') {
      change(findByClass(tree, 'dsafm_map_scope_mode'), 'named');
      for (const blank of ['', '   ']) {
        change(findByClass(draw(), 'dsafm_map_provider'), blank);
        const invalid = draw();
        assert.equal(findByClass(invalid, 'dsafm_save').props.disabled, true);
        assert.match(flatText(invalid), /card.cmap.badRoute/);
        assert.equal(findByClass(invalid, 'dsafm_map_scope_mode').props.value, 'named');
      }
      change(findByClass(draw(), 'dsafm_map_provider'), 'specific');
    }
    await tick();
    const save = findByClass(draw(), 'dsafm_save');
    assert.equal(save.props.disabled, false, action);
    save.props.onClick();
    await tick();
    assert.equal(env.writes.length, 1, action);
    const [op] = env.writes;
    assert.equal(op.path.join('.'), action === 'fallback' ? 'fallback' : action === 'model' ? 'reviewer.model' : 'reviewer.parentModelRules');
    assert.equal(op.op, action === 'reset' ? 'unset' : 'set');
    if (action === 'model') assert.equal(op.value, '');
    if (action === 'provider') assert.equal(op.value[0].match.provider, 'specific');
  }
});

test('映射表保存失败保留草稿；目录不可读时行值保留、provider 走手输（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    mutateRejects: true,
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') return { ok: false };
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [], defaultEffort: '' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 目录不可读：任意 provider 行保留原值并附保留选项（不因缺目录丢数据）。
  const row = findAllByClass(tree, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'deepseek-chat', '目录不可读时回显仍是纯 id');
  // 切指定 provider：目录不可读时 provider 控件退化为手输。
  findByClass(row, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let currentRow = findAllByClass(current, 'dsafm_map_row')[0];
  const providerInput = findAllByClass(currentRow, 'dsafm_map_provider').find((node) => node.type === 'input');
  assert.ok(providerInput, '目录不可读时 provider 应为文本输入');
  providerInput.props.onChange({ target: { value: 'deepseek' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  currentRow = findAllByClass(current, 'dsafm_map_row')[0];
  // 目录缺项：模型 id 走「自定义…」手输，完整纯 id 原样入行；指定 provider 的回显是拼接值。
  const agentSelect = findByClass(currentRow, 'dsafm_map_parent');
  assert.equal(agentSelect.props.value, 'deepseek/deepseek-chat', '目录不可读时指定 provider 行的值仍按拼接口径保留');
  agentSelect.props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  currentRow = findAllByClass(current, 'dsafm_map_row')[0];
  const typed = findAllByClass(currentRow, 'dsafm_input').find((node) => node.type === 'input' && node.props.placeholder === 'card.map.placeholder.parent');
  typed.props.onChange({ target: { value: 'deepseek-chat' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  // 保存被宿主拒绝：显示失败、暂存保留（行仍在、可再次保存）。
  const save = findByClass(current, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有改动后保存应可点');
  save.props.onClick();
  await tick();
  hookIndex = 0;
  const failed = render(card.component, props);
  assert.match(JSON.stringify(failed), /card\.failed/, '保存失败应显示失败提示');
  const failedRow = findAllByClass(failed, 'dsafm_map_row')[0];
  assert.equal(findByClass(failedRow, 'dsafm_map_scope_mode').props.value, 'named', '失败后暂存保留（仍是指定 provider）');
  const failedSave = findByClass(failed, 'dsafm_save');
  assert.equal(failedSave.props.disabled, false, '暂存仍在，保存应仍可点');
});

test('映射表模型列双向切换（design §7.2）：列表⇄自定义、草稿保留、返回带入三形态', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 列表形态：模型列是下拉，值为纯 id。
  assert.equal(findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_map_parent').props.value, 'glm-5.3');
  // 进入自定义：文本框＋「返回列表选择」按钮，下拉退场；纯切换不构成改动（保存仍置灰）。
  findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  const customWrap = findByClass(row, 'dsafm_map_custom');
  const customInput = findAllByClass(customWrap, 'dsafm_map_parent').find((node) => node.type === 'input');
  assert.ok(customInput, '自定义形态应是文本框');
  assert.equal(customInput.props.value, 'glm-5.3', '进入自定义时当前值带入文本框');
  assert.equal(findByClass(customWrap, 'dsafm_map_back').props.children, 'card.map.backToList', '返回按钮文案走字典键 card.map.backToList');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '纯切换形态不构成改动，保存仍置灰');
  // 手输目录外完整 id，改动成立；返回列表把草稿带回下拉（目录缺项值走保留项）。
  customInput.props.onChange({ target: { value: 'future/model' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '改模型 id 后保存可点');
  findByClass(row, 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'future/model', '返回列表应带回草稿（目录缺项值走保留项）');
  // 再进自定义：草稿仍在文本框；改选目录项后返回＝选中该目录项。
  findByClass(row, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(
    findAllByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_parent').find((node) => node.type === 'input').props.value,
    'future/model',
    '再次进入自定义时草稿保留',
  );
  findByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(row, 'dsafm_map_parent').props.onChange({ target: { value: 'glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'glm-5.3', '选目录项后回到选中形态');
  findByClass(row, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(
    findAllByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_parent').find((node) => node.type === 'input').props.value,
    'glm-5.3',
    '选中目录项进入自定义带入纯 id（回显口径不拼接）',
  );
  // 空值形态：新增行未选模型时进入自定义，返回列表回到占位项。
  findByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const newRow = findAllByClass(current, 'dsafm_map_row')[1];
  findByClass(newRow, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const emptyRow = findAllByClass(current, 'dsafm_map_row')[1];
  assert.equal(
    findAllByClass(findByClass(emptyRow, 'dsafm_map_custom'), 'dsafm_map_parent').find((node) => node.type === 'input').props.value,
    '',
    '空值行进入自定义带入空串',
  );
  findByClass(findByClass(emptyRow, 'dsafm_map_custom'), 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(findAllByClass(current, 'dsafm_map_row')[1], 'dsafm_map_parent').props.value, '', '空值返回列表回到占位项');
  // 往返全程零写入：切换与草稿都不写配置。
  assert.equal(env.writes.length, 0, '双向切换全程不得写配置');
});

test('映射表切换不变量（design §7.2）：纯切换与增删空行不产生映射暂存条目', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: 'zai', model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const mapFieldOf = (node) =>
    findAllByClass(node, 'dsafm_field').find((entry) => JSON.stringify(entry).includes('card.field.parentModelRules'));
  // 种子即指定 provider 行：provider 列与模型列都在列表形态。
  const seedRow = findAllByClass(tree, 'dsafm_map_row')[0];
  assert.equal(findByClass(seedRow, 'dsafm_map_provider').props.value, 'zai');
  assert.equal(findByClass(seedRow, 'dsafm_map_parent').props.value, 'zai/glm-5.3');
  // provider 列纯切换（自定义→返回）：值原样、保存置灰、「恢复默认」不在场。
  findByClass(seedRow, 'dsafm_map_provider').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  const providerWrap = findByClass(row, 'dsafm_map_custom');
  assert.equal(
    findAllByClass(providerWrap, 'dsafm_map_provider').find((node) => node.type === 'input').props.value,
    'zai',
    'provider 进入自定义带入当前值',
  );
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, 'provider 纯切换不构成改动');
  assert.ok(!JSON.stringify(mapFieldOf(current)).includes('card.resetField'), '纯切换不得产生映射暂存条目（恢复默认按钮不在场）');
  findByClass(providerWrap, 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_provider').props.value, 'zai', 'provider 返回列表回到原选项');
  // 手输改动后改回种子等价值：暂存条目应被移除（保存回到置灰、按钮退场）。
  findByClass(row, 'dsafm_map_provider').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  findAllByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_provider')
    .find((node) => node.type === 'input')
    .props.onChange({ target: { value: 'z-ai' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, 'provider 改动成立后保存可点');
  row = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_provider').props.value, '__keep__', '目录缺项的 provider 值走保留项回显');
  findByClass(row, 'dsafm_map_provider').props.onChange({ target: { value: 'zai' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '改回与种子等价的取值后暂存条目应移除');
  assert.ok(!JSON.stringify(mapFieldOf(current)).includes('card.resetField'), '差异消失后恢复默认按钮应退场');
  // 增删空行同样不构成暂存：保存置灰、按钮不在场。
  findByClass(current, 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '纯增空行不构成改动');
  assert.ok(!JSON.stringify(mapFieldOf(current)).includes('card.resetField'), '纯增空行不产生映射暂存条目');
  const removeButtons = findAllByClass(current, 'dsafm_map_del');
  removeButtons[removeButtons.length - 1].props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '删掉空行后仍无改动');
  assert.equal(env.writes.length, 0, '切换与增删空行全程零写入');
});

test('映射表作用范围切换与自定义形态（design §7.2）：modelCustom 不受范围切换影响', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 任意 provider 行进入自定义（文本框形态）。
  findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.ok(findByClass(row, 'dsafm_map_custom'), '任意 provider 行进入自定义后是文本框形态');
  // 切到指定 provider：provider 列取目录首项进列表形态，模型列仍是文本框（modelCustom 不受影响）。
  findByClass(row, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_provider').props.value, 'deepseek', '切指定 provider 后 provider 列取目录首项');
  assert.equal(
    findAllByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_parent').find((node) => node.type === 'input').props.value,
    'glm-5.3',
    '范围切换后模型列保持文本框形态且值不丢',
  );
  // 切回任意 provider：provider 列退场，模型列仍是文本框；条件与种子等价后暂存条目移除。
  findByClass(row, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'any' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findAllByClass(row, 'dsafm_map_provider').length, 0, '任意 provider 行没有 provider 控件');
  assert.ok(findByClass(row, 'dsafm_map_custom'), '切回任意 provider 后模型列仍是文本框形态');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '回到与种子等价的行后保存置灰');
  assert.equal(env.writes.length, 0, '全程零写入');
});

test('目录不可读时的双向切换（design §7.2）：provider 恒手输无返回，模型列仍可往返', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') return { ok: false };
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [], defaultEffort: '' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 切指定 provider：目录不可读时 provider 列是文本框且没有返回按钮（下拉无可列项）。
  const seedRow = findAllByClass(tree, 'dsafm_map_row')[0];
  findByClass(seedRow, 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  const providerInput = findAllByClass(row, 'dsafm_map_provider').find((node) => node.type === 'input');
  assert.ok(providerInput, '目录不可读时 provider 列恒为文本框');
  assert.equal(findAllByClass(row, 'dsafm_map_back').length, 0, '目录不可读时 provider 列无返回按钮');
  // 手输 provider 后模型列按指定 provider 口径：占位＋保留（拼接值）＋自定义三项。
  providerInput.props.onChange({ target: { value: 'deepseek' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  const agentSelect = findByClass(row, 'dsafm_map_parent');
  assert.equal(agentSelect.type, 'select', '目录不可读时模型列仍是下拉');
  assert.deepEqual(
    agentSelect.props.children.filter(Boolean).map((option) => option.props.value),
    ['', 'deepseek/deepseek-chat', '__custom__'],
    '目录不可读时模型下拉＝占位＋保留＋自定义',
  );
  // 模型列进入自定义：文本框（纯 id 口径）＋返回按钮；返回带回保留项。
  agentSelect.props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  const wrap = findByClass(row, 'dsafm_map_custom');
  assert.equal(
    findAllByClass(wrap, 'dsafm_map_parent').find((node) => node.type === 'input').props.value,
    'deepseek-chat',
    '目录不可读时进入自定义带入纯 id（不拼接 provider）',
  );
  assert.equal(findByClass(wrap, 'dsafm_map_back').props.children, 'card.map.backToList', '模型列手输形态有返回按钮');
  findByClass(wrap, 'dsafm_map_back').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  row = findAllByClass(current, 'dsafm_map_row')[0];
  assert.equal(findByClass(row, 'dsafm_map_parent').props.value, 'deepseek/deepseek-chat', '返回列表带回保留项（拼接口径）');
  assert.equal(env.writes.length, 0, '纯切换零写入');
});

test('映射表保存成功后回列表形态（design §7.2）：暂存与工作副本一并清空', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: [{ match: { provider: null, model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 进入自定义并手输新 id，保存成功。
  findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let row = findAllByClass(current, 'dsafm_map_row')[0];
  findAllByClass(findByClass(row, 'dsafm_map_custom'), 'dsafm_map_parent')
    .find((node) => node.type === 'input')
    .props.onChange({ target: { value: 'future/model' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props); // 确认回读通过后清理（替身需再渲染一轮进闭包）。
  row = findAllByClass(current, 'dsafm_map_row')[0];
  // 保存成功：行由快照重建回列表形态（下拉、无返回按钮），保存回到置灰。
  const after = findByClass(row, 'dsafm_map_parent');
  assert.equal(after.type, 'select', '保存成功后模型列应回到列表形态');
  assert.equal(findAllByClass(row, 'dsafm_map_back').length, 0, '保存成功后无返回按钮');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '暂存清空后保存应置灰');
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.equal(rulesOps[rulesOps.length - 1].value[0].match.model, 'future/model', '手输 id 按纯 id 写入规则');
});

test('映射表 clear 后行编辑以最终清单为准（design §7.2 定稿句）：值条目取代 clear、保存落 set', async () => {
  resetHooks();
  const client = loadClient();
  const seedRules = [{ match: { provider: 'zai', model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }];
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { parentModelRules: seedRules } },
      base: {},
      user: { reviewer: { parentModelRules: seedRules } },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const mapFieldOf = (node) => findAllByClass(node, 'dsafm_field').find((entry) => JSON.stringify(entry).includes('card.field.parentModelRules'));
  // 用户层带映射键：覆盖组在场、初始无改动。
  assert.ok(findByClass(mapFieldOf(tree), 'dsafm_reset'), '用户层带映射键时字段应带恢复默认按钮');
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '初始无改动保存置灰');
  // 点「恢复默认」：暂存 clear（未落库），工作副本回到组合层默认的空表。
  findByClass(mapFieldOf(tree), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_row').length, 0, 'clear 暂存后工作副本回到空表');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, 'clear 是有效改动');
  assert.equal(env.writes.length, 0, '恢复默认只暂存不写库');
  // clear 之后再编辑行（添加一行并选模型）：值条目应取代 clear 条目。
  findByClass(current, 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  let newRow = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(newRow, 'dsafm_map_parent').props.onChange({ target: { value: 'glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  newRow = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(newRow, 'dsafm_model').props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '行编辑后仍是有效改动');
  // 保存：落 set（新结构全量），不落 unset；用户层键在场——「已单独设置」胶囊如实反映显式覆盖。
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.equal(rulesOps.length, 1, '保存应恰好产生一条映射写入');
  assert.equal(rulesOps[0].op, 'set', 'clear 后的行编辑以值条目为准，保存应落 set 而非 unset（design §7.2 定稿句）');
  assert.deepEqual(
    rulesOps[0].value,
    [{ match: { provider: null, model: 'glm-5.3' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: '' }],
    'set 写入编辑后的新结构全量',
  );
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(mapFieldOf(current)).includes('card.resetField'), '保存 set 后用户层键在场，覆盖组（已单独设置）应保留');
});

test('映射表样式（design §7.2）：输入盒模型归一与自定义单元格堆叠、返回按钮防越界', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const inputRule = source.match(/\.dsafm_input\{[^}]*\}/u)?.[0] ?? '';
  for (const fragment of ['box-sizing:border-box', 'height:34px', 'border-radius:8px', 'width:100%', 'min-width:0']) {
    assert.ok(inputRule.includes(fragment), `.dsafm_input 规则应含 ${fragment}（design §7.2 盒模型归一）`);
  }
  const customRule = source.match(/\.dsafm_map_custom\{[^}]*\}/u)?.[0] ?? '';
  for (const fragment of ['display:grid', 'grid-template-columns:minmax(0,1fr)', 'gap:4px', 'min-width:0']) {
    assert.ok(customRule.includes(fragment), `.dsafm_map_custom 规则应含 ${fragment}（文本框与返回按钮纵向堆叠，且不吃 flex 主轴塌高度）`);
  }
  const scopeRule = source.match(/\.dsafm_map_scope\{[^}]*\}/u)?.[0] ?? '';
  for (const fragment of ['display:grid', 'grid-template-columns:minmax(0,1fr)', 'gap:4px', 'min-width:0']) {
    assert.ok(scopeRule.includes(fragment), `.dsafm_map_scope 规则应含 ${fragment}（作用范围列堆叠同款，控件保持官方高度）`);
  }
  const backRule = source.match(/\.dsafm_map_back\{[^}]*\}/u)?.[0] ?? '';
  for (const fragment of ['justify-self:start', 'max-width:100%', 'white-space:normal']) {
    assert.ok(backRule.includes(fragment), `.dsafm_map_back 规则应含 ${fragment}（左对齐、宽度上限、正常换行不裁切）`);
  }
});

test('接管预设：多选下拉的选项来自宿主目录，勾选暂存、保存写 trigger.presets（requirements §6.1）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { trigger: { presets: ['auto-approve'], unknown: 'skip' } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/presetCatalog') {
        return {
          ok: true,
          value: {
            presets: [
              { id: 'auto-approve', label: '自动审批', description: '由审查模型决定', isDefault: true },
              { id: 'workspace-write', label: 'workspace-write', description: '', isDefault: false },
            ],
            configured: ['auto-approve'],
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const zh = env.dictionaries[0].dicts.zh;
  const props = { t: (key) => zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);

  // 触发器是按钮而不是文本框：文案用宿主给的展示名，并标出默认预设；id 挂在触发器上（label 关联）。
  const trigger = findByClass(tree, 'dsafm_picker');
  assert.ok(trigger, '未渲染多选触发器');
  assert.equal(trigger.props.id, 'approve-for-me-ctl-trigger-presets', '字段外壳的控件 id 应挂在触发器上');
  assert.match(JSON.stringify(trigger.props.children), /自动审批/);
  assert.doesNotMatch(JSON.stringify(trigger.props.children), /dsafm_map_parent/, '不应退化成文本输入');
  // 预设无缺失时补救指引行不得出现（指引服务于缺失态，不是常驻文案——requirements §6.1／design §9.2）。
  assert.doesNotMatch(JSON.stringify(tree), /card\.presets\.missing\.remedy/, 'missing 为空时指引行不应渲染');
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '无改动时保存应 disabled');

  // 展开面板：每个预设一行复选框，默认预设带标记。
  trigger.props.onClick();
  hookIndex = 0;
  const open = render(card.component, props);
  const options = findAllByClass(open, 'dsafm_option');
  assert.equal(options.length, 2, '选项数应等于目录条目数');
  assert.ok(JSON.stringify(open).includes(zh['card.presets.default']), '默认预设应带标记');
  // 取消勾选 → 只暂存空数组（合法配置：临时停用接管），并出现内联提示；保存才落库。
  findByClass(open, 'dsafm_check').props.onChange();
  await tick();
  assert.equal(env.writes.length, 0, '勾选只暂存，不应写库');
  hookIndex = 0;
  const after = render(card.component, props);
  assert.ok(JSON.stringify(findByClass(after, 'dsafm_warn')).includes(zh['card.presets.none']), '空数组应有内联提示');
  const save = findByClass(after, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有改动后保存应可点');
  save.props.onClick();
  await tick();
  const written = env.writes.filter((op) => op.path.join('.') === 'trigger.presets');
  assert.deepEqual(written[0].value, [], '保存应写入空数组');
  assert.equal(written[0].op, 'set');
});

test('接管预设：说明目录不可用并列出未知 id，不附旧版配置指引', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { trigger: { presets: ['ghost'] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: [], configured: ['ghost'] } };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
  const text = JSON.stringify(tree);
  assert.match(text, /card\.presets\.unavailable/);
  assert.match(text, /card\.presets\.missing/);
  assert.match(text, /ghost/);
  assert.doesNotMatch(text, /card\.presets\.missing\.remedy/);
});

test('设置项文案：每个 select/bool 字段的选项都有中文标签键（requirements §6.1）', async () => {
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  // 与 client.js 的 FIELDS 逐项对应：字段路径 → 选项集合（bool 是 true/false）。
  const expected = {
    'rules.h2Mode': ['strict', 'recurse-and-autovar'],
    'ui.cardStyleDuringReview': ['compact', 'expanded'],
    'trigger.subagents': ['review', 'skip'],
    mode: ['rules', 'off'],
    allowEscalationTo: ['workspace-write', 'danger-full-access'],
    'language.ui': ['auto', 'zh', 'en'],
    fallback: ['reject', 'ask'],
    'ui.inject': ['all', 'reject', 'off'],
    'ui.trace.capture': ['off', 'summary', 'full'],
  };
  for (const [path, options] of Object.entries(expected)) {
    for (const option of options) {
      const key = `option.${path}.${option}`;
      assert.ok(dicts.zh[key], `缺中文标签 ${key}`);
      assert.ok(dicts.en[key], `缺英文标签 ${key}`);
    }
  }
  for (const key of ['card.bool.on', 'card.bool.off', 'card.value.unset', 'card.presets.label', 'card.presets.none']) {
    assert.ok(dicts.zh[key] && dicts.en[key], `缺键 ${key}`);
  }
});

test('composer 下拉：旧宿主没有 active 字段时照常渲染（混合部署容错）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        // 旧宿主的应答：没有 preset/active（client 比 host 新的部署形态）。
        return { ok: true, value: { found: true, sessionModel: null, sessionEffort: '', globalDefault: 'zai/glm-5.3', globalEffort: 'low', byParentModel: {}, effective: 'zai/glm-5.3', effectiveEffort: 'low', layer: 'global' } };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  assert.ok(findNode(tree, primitivesStub.Menu), '缺 active 字段时不应隐藏控件');
});

test('composer 下拉：权限预设一变就立即重拉（design §7.3，不等轮询）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    let active = true;
    let preset = 'auto-approve';
    const projection = { get currentValue() { return preset; }, options: [] };
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found: true,
              active,
              preset,
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              byParentModel: {},
              effective: 'zai/glm-5.3',
              effectiveEffort: 'low',
              layer: 'global',
              trace: { capture: 'summary', ownView: true, turnSummary: true },
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => key, useProjection: (key) => (key === 'permissions' ? projection : undefined), ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    assert.ok(findNode(render(dropdown.component, props), primitivesStub.Menu), '接管时应显示控件');

    // 宿主把预设切走：投影的 currentValue 变化，组件随之重拉 → 立刻隐藏，无需推进任何定时器。
    preset = 'workspace-write';
    active = false;
    hookIndex = 0;
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    assert.equal(findNode(render(dropdown.component, props), primitivesStub.Menu), undefined, '预设变化后应立刻隐藏控件');

    // 回退轮询仍然存在（10 s），且能被清理。
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应保留 10 s 回退轮询');
    cleanupEffects();
    assert.equal(poll.cleared, true, '清理副作用时应清掉回退轮询');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('composer 下拉：同值刷新不重渲染（避免自激与空转）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            byParentModel: {},
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
            trace: { capture: 'summary', ownView: true, turnSummary: true },
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const projection = { currentValue: 'auto-approve', options: [] };
  const props = { t: (key) => key, useProjection: (key) => (key === 'permissions' ? projection : undefined), ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  // 状态对象留在钩子状态里：同值重渲染必须**保持同一个对象引用**（没有 setState 就没有重渲染）。
  const stateOf = () => hookStates.find((value) => value !== null && typeof value === 'object' && 'effective' in value);
  const before = stateOf();
  assert.ok(before, '未拿到 getState 的状态对象');
  hookIndex = 0;
  render(dropdown.component, props);
  await tick();
  await tick();
  assert.equal(stateOf(), before, '同值刷新不应替换状态对象');
});

test('composer 下拉：损坏标记进渲染签名——轮询只翻转 storeCorrupt 也重渲染（requirements §5.1）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    let storeCorrupt = false;
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found: true,
              active: true,
              preset: 'auto-approve',
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              effective: 'zai/glm-5.3',
              effectiveEffort: 'low',
              layer: 'global',
              storeCorrupt,
              trace: { capture: 'summary', ownView: true, turnSummary: true },
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    const stateOf = () => hookStates.find((value) => value !== null && typeof value === 'object' && 'effective' in value);
    const before = stateOf();
    assert.ok(before, '未拿到 getState 的状态对象');
    assert.equal(JSON.stringify(render(dropdown.component, props)).includes('会话模型选择文件已损坏'), false, '未损坏时无警示行');

    // 文件随后损坏：其余字段全同、仅 storeCorrupt 翻转——10 s 轮询也必须重渲染出警示行。
    storeCorrupt = true;
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应存在 10 s 回退轮询');
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(dropdown.component, props);
    assert.ok(stateOf() !== before, '仅损坏标记变化也要替换状态对象');
    assert.equal(JSON.stringify(tree).includes('会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。'), true, '轮询后警示行出现');
    assert.ok(JSON.stringify(tree).includes('原有选择需要重新设置'), '警示行须说明原有选择需要重新设置（requirements §6.2 第 618 行）');

    // 另一窗口完成备份重建：仅 storeCorrupt 翻回 false——警示行随之消失。
    storeCorrupt = false;
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    assert.equal(JSON.stringify(render(dropdown.component, props)).includes('会话模型选择文件已损坏'), false, '恢复后警示行消失');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('composer 下拉：blockedBy 进渲染签名——仅全局阻断原因变化也刷新说明（ISS-636）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    let blockedBy = 'config-blocked';
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found: true,
              active: false,
              blockedBy,
              preset: 'auto-approve',
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              effective: 'zai/glm-5.3',
              effectiveEffort: 'low',
              layer: 'global',
              trace: { capture: 'summary', ownView: true, turnSummary: true },
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    assert.ok(JSON.stringify(render(dropdown.component, props)).includes('插件配置无效'), '初始显示 config-blocked 原因');

    // 同一会话 active 仍为 false，仅 blockedBy 从 config-blocked 变为会话原因 mode-off：轮询不得去重吞掉——
    // 全局提醒随原因消失（会话原因只隐藏不提醒），不留旧原因。
    blockedBy = 'mode-off';
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应存在 10 s 回退轮询');
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    const rerendered = render(dropdown.component, props);
    const tree = JSON.stringify(rerendered);
    assert.equal(tree.includes('插件配置无效'), false, 'mode-off 原因替换 config-blocked：全局提醒消失，不保留旧原因');
    assert.equal(findNode(rerendered, primitivesStub.Menu), undefined, '会话原因同样不显示模型菜单');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('composer 触发器刷新签名含 effectiveEffort：仅有效档位变化也刷新档位段（design §7.3）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    // 非会话层生效（layer=global）：档位段取生效档位 effectiveEffort 原值。
    let effectiveEffort = 'low';
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found: true,
              active: true,
              preset: 'auto-approve',
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              effective: 'zai/glm-5.3',
              effectiveEffort,
              layer: 'global',
              trace: { capture: 'summary', ownView: true, turnSummary: true },
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => key, ...dropdown.options.inject() };
    const seatOf = (node) => findNode(node, primitivesStub.Menu).props.anchor;
    const effortTextOf = (node) =>
      seatOf(node).props.children.find((child) => child?.props?.className === 'dsafm_seat_effort');
    render(dropdown.component, props);
    await tick();
    await tick();
    assert.equal(effortTextOf(render(dropdown.component, props))?.props.children, ' · low', '初始档位段显示 low');

    // 其余签名字段全同、仅 effectiveEffort 变化（全局默认改档后经映射层生效）：
    // 刷新不得被签名去重吞掉，档位段随新值重渲染。
    effectiveEffort = 'high';
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应存在 10 s 回退轮询');
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(dropdown.component, props);
    assert.equal(effortTextOf(tree)?.props.children, ' · high', '仅有效档位变化也刷新档位段');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('composer 触发器刷新签名含 found：会话建立后仅 found 翻转也刷新（pendingSession 徽标消失）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    // 非活会话经 defaultPreset 承接：active=true 且 found=false——写入按会话 id 落文件载体，
    // 会话开始后仅 found 翻转、其余签名字段可全同。
    let found = false;
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              found,
              active: true,
              preset: 'auto-approve',
              sessionModel: null,
              sessionEffort: '',
              globalDefault: 'zai/glm-5.3',
              globalEffort: 'low',
              effective: 'zai/glm-5.3',
              effectiveEffort: 'low',
              layer: 'global',
              trace: { capture: 'summary', ownView: true, turnSummary: true },
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => key, ...dropdown.options.inject() };
    const seatOf = (node) => findNode(node, primitivesStub.Menu).props.anchor;
    render(dropdown.component, props);
    await tick();
    await tick();
    const before = seatOf(render(dropdown.component, props));
    assert.equal(before.props.title, 'composer.pendingSession', '会话未建立时说明为「会话开始后生效」');
    assert.ok(JSON.stringify(before.props.children).includes('composer.pendingSession'), 'pendingSession 徽标在场');

    // 会话建立：仅 found 翻转 true——刷新须替换状态，徽标消失、说明回到现行句。
    found = true;
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应存在 10 s 回退轮询');
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    const after = seatOf(render(dropdown.component, props));
    // 会话建立后（已有当前请求）说明切到「插件将独立调用 {model} 审查下一次申请。」（ISS-615，requirements §6.4.3）。
    assert.equal(after.props.title, 'composer.takeoverNext', '会话建立后说明回到现行句（接管句）');
    assert.equal(after.props['aria-label'].includes('composer.takeoverNext'), true, '无障碍名携带接管句');
    assert.equal(JSON.stringify(after.props.children).includes('composer.pendingSession'), false, 'pendingSession 徽标消失');
    assert.equal(after.props['aria-label'].includes('composer.pendingSession'), false, '无障碍名不再携带 pendingSession');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('composer 下拉：保存触发备份重建时提示备份位置；备份失败按字典解释错误码（requirements §5.1）', async () => {
  resetHooks();
  const client = loadClient();
  let saveResult = { ok: true, value: { ok: true, backupFile: 'session-models.corrupt-20250101T000000000-00.json' } };
  let corrupt = true;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: 'low',
            effective: 'zai/glm-5.3',
            effectiveEffort: 'low',
            layer: 'global',
            storeCorrupt: corrupt,
            trace: { capture: 'summary', ownView: true, turnSummary: true },
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      if (endpoint === 'approveForMe/setSessionModel') return saveResult;
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const first = findNode(render(dropdown.component, props), primitivesStub.Menu);
  // 保存前把损坏态翻为健康：保存流程自带的 getState 刷新带回 storeCorrupt=false（备份重建后的真实形态）。
  corrupt = false;
  first.props.onSelect('zai/glm-5.3');
  await tick();
  await tick();
  await tick();
  // 保存成功且经历备份重建：恢复提示带具体备份文件名（{file} 已替换），损坏警示随新状态消失。
  hookIndex = 0;
  const recovered = JSON.stringify(render(dropdown.component, props));
  assert.ok(recovered.includes('原文件已备份到 session-models.corrupt-20250101T000000000-00.json'), `恢复提示应含备份文件名：${recovered.slice(0, 200)}`);
  assert.ok(recovered.includes('本次选择已保存，其余会话的选择需要重新设置。'), '恢复提示须明说其余会话的选择需要重新设置（requirements §6.2 第 618 行）');
  assert.ok(!recovered.includes('会话模型选择文件已损坏'), '保存后损坏警示行消失');

  // 普通成功（无备份重建）：value 信封不带 backupFile，不得出现恢复提示（外层 ok 不冒充业务成功）。
  saveResult = { ok: true, value: { ok: true } };
  hookIndex = 0;
  const plain = findNode(render(dropdown.component, props), primitivesStub.Menu);
  plain.props.onSelect('zai/glm-5.3');
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  const plainText = JSON.stringify(render(dropdown.component, props));
  assert.ok(!plainText.includes('原文件已备份到'), '普通成功不出现备份位置提示');
  assert.ok(!plainText.includes('未能备份损坏的选择文件'), '普通成功不出现失败反馈');

  // 备份失败的稳定错误码：zh 档按字典解释，不直显错误码。
  saveResult = { ok: true, value: { ok: false, error: 'session-store-backup-failed' } };
  corrupt = true;
  hookIndex = 0;
  const again = findNode(render(dropdown.component, props), primitivesStub.Menu);
  again.props.onSelect('zai/glm-5.3');
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  const failed = String(findNode(render(dropdown.component, props), primitivesStub.Menu).props.anchor.props.title);
  assert.ok(failed.includes('未能备份损坏的选择文件，原文件未被覆盖。请检查本地存储后重试。'), `zh 档应按字典解释备份失败：${failed}`);
  assert.ok(!failed.includes('session-store-backup-failed'), '不得直显错误码');
});

/** 接管审批卡用例的公共字典：真实中文模板（带占位符），状态行/倒计时/按钮断言才有效。 */
const DOCK_TEXT = {
  "cardstate.waiting": "等待你决定",
  "cardstate.waiting.deny": "模型未允许这项操作。理由：{reason}。",
  "cardstate.waiting.denyNoReason": "模型未允许这项操作，但没有说明原因。",
  "cardstate.waiting.timeout": "自动审查超时，未取得结论。",
  "cardstate.waiting.queueTimeout": "排队时间已到，模型尚未开始审查。",
  "cardstate.waiting.queueFull": "队列已满，本次申请未进入模型审查。",
  "cardstate.waiting.queueDisabled": "申请不能立即开始，当前设置不允许排队。",
  "cardstate.waiting.assembleTimeout": "准备材料超时，模型尚未开始审查。",
  "cardstate.waiting.error": "自动审查未能完成。这不是操作危险的判定。",
  "countdown.seconds": "等待你决定。若未作答，{n} 秒后自动拒绝。",
  "countdown.review": "正在审查，还剩 {n} 秒",
  "cardstate.reviewing": "正在审查",
  "cardstate.reviewingQueued": "正在等待审查空位",
  "cardstate.reviewingAssembling": "正在准备审查材料",
  "view.reasonDefaulted": "模型未提供判断理由。",
  "dock.title": "等待审批",
  "dock.reasonFallback": "{tool} 申请使用更高权限。",
  "dock.command": "关联命令",
  "dock.commandPreview": "命令预览",
  "dock.commandLoading": "正在读取全文…",
  "dock.commandMissing": "此操作没有可显示的命令文本。",
  "dock.commandReadFailed": "未能读取全文，当前显示的是预览。",
  "dock.commandUnavailable": "暂时无法取得这次申请的全文。",
  "dock.commandEnded": "这次审批已结束，全文已不可用。",
  "dock.reloadFull": "重新读取全文",
  "dock.expand": "展开",
  "dock.collapse": "收起",
  "dock.reject": "拒绝",
  "dock.allowOnce": "允许一次",
  "dock.ended": "这次审批已结束。",
  "dock.statusUnknown": "未能确认审批状态。",
  "dock.answerInvalid": "这次申请已不能作答。",
  "dock.answerFailed": "答复未能提交。请先确认申请仍待答，再重试。",
  "dock.answerEvidencePhase": "该审批正在等待发送确认，接管卡暂不可作答",
  "dock.evidenceTitle": "发送确认",
  "dock.evidenceRecipient": "接收方",
  "dock.evidenceItem": "{kind} · {locator} · 字节 {start}–{end} · 用途 {check}",
  "dock.evidenceSend": "发送",
  "dock.evidenceWithhold": "不发送",
  "dock.evidenceAnswered": "已记录确认选择",
  "dock.evidenceAnsweredNote": "该确认只代表已同意发送；原文是否已发出不可从本卡观测。",
  "dock.evidenceFailed": "确认选择提交失败，可重试",
  "dock.evidenceStale": "确认状态读取失败，暂不能在此作答",
  "dock.evidenceResuming": "已同意发送，等待继续审查；原文尚未发送。",
  "dock.evidenceReason": "发送资料以核验：{checks}",
  "dock.evidenceReasonUnavailable": "发送理由暂不可用：未读取到本次确认的资料范围。",
  "cardstate.waitingEvidence": "等待确认发送取证资料（接管卡暂不可答）",
  "cardstate.resumingEvidence": "已收到确认，正在恢复审查",
  "dock.initialReadFailed": "暂时无法读取审批状态。正在重新读取。",
  "restartRequired.service": "插件刚从停用状态重新启用，需要重启 DSH 后生效。请先保存工作，再重启 DSH 并重新打开插件设置。",
  "dock.refreshFailed": "未能刷新审批状态。当前显示的是上次读取的内容，暂不能在此作答。",
  "pending.runtimeUnavailable": "审批服务尚未就绪，暂时无法显示待答申请。",
  "pending.reason": "原因：{v}",
  "help.expand": "说明",
  "help.collapse": "收起说明",
  "dock.stop.reject": "要阻止这次操作，请在审批结束前选择「拒绝」。",
  "dock.stop.host": "要取消原申请，请使用 DSH 的取消操作并确认结果。发送消息不会取消申请。",
  "score.note.model": "模型提供",
  "score.note.pluginDefault": "模型未提供；旧版插件补写",
  "score.note.missing": "模型未提供",
  "score.note.invalid": "模型给出的值无效",
  "level.risk.low": "低",
  "level.risk.medium": "中",
  "level.risk.high": "高",
  "level.risk.critical": "严重",
  "level.risk.unknown": "未知",
  "level.auth.unknown": "未知",
  "level.auth.low": "低",
  "level.auth.medium": "中",
  "level.auth.high": "高",
  "stage.intake": "收到申请",
  "stage.passthrough": "由 DSH 处理",
  "stage.screened": "检查接管条件和规则",
  "stage.queued": "排队",
  "stage.assembling": "准备材料",
  "stage.reviewing": "模型审查",
  "stage.rechecking": "核对变化",
  "stage.waiting-human": "等待人工作答",
  "stage.settled": "审批结束",
  "stage.error": "发生错误",
  "source.model": "审查模型",
  "source.failure": "审批故障",
  "source.unknown": "未知",
  "score.value": "{v}（{note}）",
  "score.risk": "风险：{v}",
  "score.auth": "授权：{v}",
  "score.reportedOutcome": "模型原建议：{v}",
  "score.outcome.allow": "允许",
  "score.outcome.deny": "拒绝",
  "score.reason.reported": "理由：模型已给出",
  "score.reason.missing": "理由：模型未给出",
  "score.nonChannelVeto": "非通道否决：{v}",
  "score.veto.risk-policy-contradiction": "风险与结论矛盾（risk-policy-contradiction）",
  "dock.action.program": "程序内容",
  "dock.action.arguments": "操作参数",
  "dock.action.reason": "申请理由",
  "dock.aria.card": "{action}：等待审批",
  "dock.aria.expand": "展开{action}的全文",
  "dock.aria.collapse": "收起{action}的全文",
  "dock.aria.reject": "拒绝{action}",
  "dock.aria.allowOnce": "仅本次允许{action}",
  "cardstate.waiting.risk": "模型指出风险：{reason}",
  "cardstate.waiting.authorization": "授权没有覆盖：{scope}",
  "cardstate.waiting.providerRateLimited": "模型接口触发并发限流，短退避重试后仍不可用，本次未自动放行。请稍后重试，或降低该模型的并发上限。",
  "cardline.reviewing": "自动审批审查中 · {model} · 还剩 {s} 秒",
  "cardline.reviewing.noModel": "自动审批审查中 · 还剩 {s} 秒",
  "cardline.reviewing.noTime": "自动审批审查中 · {model}",
  "cardline.reviewing.noTimeNoModel": "自动审批审查中",
  "cardline.queued": "自动审批排队中（前面还有 {n} 条）",
  "cardline.queued.noCount": "自动审批排队中",
  "cardline.handoff": "需要你决定 · 自动审批未放行",
  "cardline.handoffRemaining": "剩余 {n} 秒",
  "cardline.handoffReasonTitle": "AI 审查未放行原因（{model}）",
  "cardline.handoffReasonTitle.noModel": "AI 审查未放行原因",
  "cardline.handoffTimeout": "超时未答将自动拒绝",
  "cardline.effortSuffix": "· {effort}",
  "dock.takeover": "查看 / 人工接管",
  "dock.takeoverCollapse": "收起",
  "dock.takeoverHint": "不想等 AI？可直接抢答",
  "dock.submitting": "正在提交…",
  "dock.commandSummary": "命令摘要",
  "card.unset": "默认（跟随当前执行模型）",
  "card.map.parent": "执行助手模型",
  "card.map.add": "添加一行",
  "card.map.remove": "删除",
  "card.map.col.scope": "作用范围",
  "card.map.col.parent": "执行助手模型",
  "card.map.col.reviewer": "审查模型",
  "card.map.col.effort": "推理强度",
  "card.map.col.action": "操作",
  "card.map.custom": "自定义…",
  "card.map.placeholder.parent": "执行助手模型 ID",
  "card.map.placeholder.provider": "供应商 ID",
  "card.map.duplicate": "每种供应商和执行助手模型组合只能有一条规则。",
  "card.map.incomplete": "此行没有执行助手模型，保存时不会保留。",
  "card.map.targetIncomplete": "此行没有完整的审查模型，保存时不会保留。",
  "card.map.backToList": "返回列表选择",
  "option.scope.any": "任意供应商",
  "option.scope.named": "指定供应商",
  "warn.modelIssue.global": "默认审查模型不可用：{reason}。",
  "warn.modelIssue.rule": "规则所选模型不可用：{reason}。",
  "warn.modelIssue.session": "本会话所选的 {model} 不可用：{reason}。",
  "warn.modelIssue.root": "根会话所选的 {model} 不可用：{reason}。",
  "warn.modelIssue.effortUnsupported": "此模型不支持 {effort}，插件不会发送这项强度设置。",
  "warn.modelIssue.fallback": "改用 {model}（{source}）。",
  "warn.modelIssue.noFallback": "没有其他可用的审查模型。",
  "warn.modelIssue.globalUnset": "默认审查模型未设置。若用到这一设置，插件会用执行助手当前的模型发起独立审查，不在执行助手的会话里作判断。",
  "warn.modelIssue.followFailed": "无法用执行助手当前的模型发起独立审查。",
  "warn.modelIssue.globalSuspended": "默认审查模型不可用，本次没有其他可用模型。",
  "warn.modelIssue.suspendedReason": "仍有 {n} 个模型调用未确认退出，已暂停发起审查",
  "warn.modelIssue.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
  "health.unconfirmedTotal": "仍有 {n} 个模型调用未确认退出。",
  "health.limitExceeded": "供应商实际处理的请求数可能暂时超过你设置的上限。",
  "health.routeSuspended": "{provider}/{model}：已暂停发起审查（仍有 {n} 个模型调用未确认退出）",
  "health.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复；若一直未减少到该数量，需重启 DSH。",
  "health.reservedTotal": "仍有 {n} 个停用前开始的审查尚未结束，占用着并发名额。",
  "health.reservedRecovery": "尚未确认后台工作已结束。确认结束后会自动释放名额。若长时间没有变化，请联系 DSH 管理员核实。",
  "a11y.rowField": "第 {row} 行：{field}",
  "a11y.removeRow": "删除第 {row} 行",
  "a11y.expandGroup": "展开{group}",
  "a11y.collapseGroup": "收起{group}",
  "a11y.viewField": "查看{field}",
  "composer.ruleNext": "此会话按规则使用 {model}。",
  "card.field.defaultModel": "默认审查模型",
  "card.field.parentModelRules": "按执行模型匹配审查模型",
  "card.field.concurrencyModels": "按模型单独限速",
  "card.cmap.unset": "未选择",
  "card.cmap.col.model": "审查模型",
  "card.cmap.col.max": "并发上限",
  "card.cmap.placeholder": "供应商/模型 ID",
  "card.cmap.duplicate": "同一供应商和模型只能设置一个并发上限。",
  "card.cmap.badRoute": "请填写完整的供应商和模型 ID。",
  "card.cmap.badMax": "请输入不小于 1 的整数作为并发上限。",
  "card.cmap.incomplete": "此行未选模型，保存时不会保留。",
  "card.effort.unsupported": "不支持",
  "effort.default": "自动（模型默认）",
  "card.override": "已单独设置",
  "group.core": "核心设置",
  "group.core.hint": "启用自动审批，选择默认审查模型与推理强度，设置未允许时的处置和单次审查时限。",
  "group.safety": "安全边界与外观",
  "group.safety.hint": "设置删除类规则的严格度、共享盘读取、审查中的卡片样式和子代理申请的接管。",
  "group.concurrency": "并发与模型规则",
  "group.concurrency.hint": "限制同时审查的申请数，按执行模型选择审查模型，按模型单独限速。",
  "group.records": "记录、语言与通知",
  "group.records.hint": "选择界面与理由语言、通知执行助手的结果、记录采集档与保留数量。",
  "summary.on": "开启",
  "summary.off": "关闭",
  "summary.core": "自动审批：{on} · 模型：{model} · 时限：{limit}",
  "summary.core.modelFollow": "跟随执行模型",
  "summary.core.limit": "{n} 秒",
  "summary.safety": "H2：{h2} · 共享盘：{share} · 卡片：{card} · 子代理：{subagent}",
  "summary.safety.h2Strict": "严格字面",
  "summary.safety.h2Recurse": "递归与自动变量",
  "summary.safety.cardCompact": "简洁状态条",
  "summary.safety.cardExpanded": "直接展开",
  "summary.safety.subagentReview": "审查",
  "summary.safety.subagentSkip": "不审查",
  "summary.concurrency": "全局上限：{max} · 同任务：{task} · 规则 {rules} 条 · 限速 {limits} 条",
  "summary.concurrency.serial": "串行",
  "summary.concurrency.parallel": "并发 {n}",
  "summary.records": "界面：{lang} · 记录：{capture} · 保留：{keep}",
  "summary.records.langAuto": "跟随 DSH",
  "summary.records.langZh": "中文",
  "summary.records.langEn": "英文",
  "summary.records.captureOff": "关闭",
  "summary.records.captureSummary": "摘要",
  "summary.records.captureFull": "全文",
  "summary.enabled.off": "自动审批已在配置文件中关闭（enabled=false），需改配置文件并重启 DSH 才能开启。",
  "summary.autoInList": "名单含官方 auto",
  "configError.title": "插件配置无效，暂由 DSH 审批。以下字段需要修正后重新加载：",
  "configError.other": "字段 {path} 的取值无效。请在配置文件里改为合法值，或删除该键。",
  "configFix.concurrency.max": "在配置文件里把 concurrency.max 改为不小于 1 的整数，或删除该键。",
  "configFix.concurrency.models.max": "在配置文件里把该行的 max 补为不小于 1 的整数，或删除该行。",
  "summary.takeover.blocked": "插件配置无效，暂由 DSH 审批。",
  "summary.takeover.scope": "查看接管范围",
  "card.resetField": "恢复默认",
  "card.resetField.aria": "{field}：恢复默认",
  "card.clearUnlimited": "清空设为「不限」",
  "card.save": "保存设置",
  "card.saving": "保存中…",
  "card.failed": "未能保存。修改内容已保留，可以重试。",
  "card.unsaved": "有未保存的修改。",
  "card.leaveWarning": "离开此页会丢失未保存的修改。",
  "save.status.rereadFailed": "未能读取设置。",
  "save.status.noResponse": "设置服务没有响应。请先重新读取，确认是否已保存。",
  "save.status.rereadLoading": "正在重新读取…",
  "save.status.saved": "设置已保存。",
  "save.status.unconfirmed": "保存请求已提交，尚未确认生效。请重新读取设置。",
  "save.status.mismatch": "读回的设置与修改不符：{field}。草稿已保留。",
  "save.status.effectiveMismatch": "{field} 已写入配置，但尚未生效。请重新读取。",
  "save.status.unreset": "{field} 仍有单独设置，尚未恢复继承。",
  "save.status.unresetNext": "请通过 DSH 配置移除此字段的覆盖。其他字段不需要改动。",
  "save.reread": "重新读取",
  "card.readonly": "此页面只读。请在运行 DSH 的设备上打开插件设置。",
  "help.trigger.presets": "官方自动审查（auto）不由本插件接管。空清单不匹配任何已知预设。读不到预设时，使用「无法识别权限预设时」的设置。",
  "help.reviewer.parentModelRules": "先匹配指定供应商和模型，再匹配任意供应商下的同名模型。每个条件只能有一条规则。",
  "help.reviewer.model": "插件先看本会话的选择。委派子代理未单独选择时，再看根会话的选择。之后才查执行模型规则。选定的模型不可用时，直接尝试全局默认。",
  "help.effort": "默认强度不一定是低档，耗时和费用可能不同。需要低档时，请在支持的模型上选择 low。",
  "help.reviewer.timeoutMs": "单次审查共用的总时限，包括准备材料、调查、压缩与重试；重试不会重新计时。建议填不小于 10 秒的正整数。",
  "help.mode": "关闭后由 DSH 处理新申请。更改模式不会撤回已作出的决定，也不会删除记录或会话的模型选择。",
  "help.allowEscalationTo": "权限在上限以内时，插件仍会检查规则并审查本次操作。",
  "option.rules.h2Mode.strict": "严格字面路径（默认：递归或强制删除含变量一律拦截）",
  "option.rules.h2Mode.recurse-and-autovar": "递归与自动变量（实验：仅拦递归变量与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交模型判）",
  "field.rules.h2Mode": "H2 静态规则严格度",
  "hint.rules.h2Mode": "控制删除类命令（H2 规则）拦得多严。实验档更宽松，可能放行更多带变量的删除。",
  "help.rules.h2Mode": "严格档：递归或强制删除的目标路径含变量时一律拦截。实验档：只拦递归变量删除与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交给审查模型判断。",
  "field.ui.cardStyleDuringReview": "自动审查进行时的卡片样式",
  "option.ui.cardStyleDuringReview.compact": "简洁状态条",
  "option.ui.cardStyleDuringReview.expanded": "直接展开人工按钮",
  "hint.ui.cardStyleDuringReview": "简洁状态条只显示状态与命令摘要，点「查看 / 人工接管」才展开按钮。",
  "help.ui.cardStyleDuringReview": "无论选哪种，真正需要你决定时卡片都会切换为黄色警示卡并置顶。",
  "field.concurrency.perTask": "允许同一任务并发审批",
  "field.concurrency.perTaskCount": "单个任务最多同时审查",
  "hint.concurrency.perTask": "默认同一任务串行审查。开启后可设 2 或更多；请留意下方风险提醒。",
  "help.concurrency.perTask": "同一任务的申请默认一条审完再审下一条，避免并发重复执行。开启后同一任务的多条申请可同时审查。",
  "risk.taskConcurrency.title": "风险提醒（并发竞态风险）",
  "risk.taskConcurrency.order": "执行顺序与前提错乱：两条操作同一目录或文件的命令并发审过后，实际执行顺序可能颠倒，或一条改掉了另一条审查时依赖的前提（例如一条刚写入目录，另一条并行把该目录删掉）。",
  "risk.taskConcurrency.duplicate": "一次性授权被重复消费：遇到「只做一次」的不可逆操作，两条并发申请各自审查时都以为尚未执行，可能各自放行一次。",
  "option.safety.advanced": "接管预设与最高权限",
  "option.concurrency.modelRules": "按执行模型匹配审查模型",
  "option.concurrency.rateLimits": "按模型单独限速",
  "tag.experimental": "实验性",
  "tag.subagent": "子代理",
  "option.unlimited": "不限",
  "hint.timeoutZero": "0 秒＝立即超时。",
  "help.fallback": "分叉会话可像主会话一样转给人工。这两类会话能否在审查结束前作答，由「审查期间显示人工审批卡片」另行设置。",
  "help.ui.inject": "通知会说明决定、关键理由和适用的下一步。可以不通知允许结果，也可以关闭通知。审查记录另行设置。",
  "composer.label": "审查模型",
  "composer.openSettings": "打开插件设置",
  "composer.officialAuto": "当前使用官方自动审查（auto），本插件不生效。",
  "composer.title": "为本会话选择审查模型。根会话的选择也适用于没有单独选择的委派子代理。",
  "composer.rootChoice": "根会话选择：{model}",
  "composer.actualModel": "实际使用：{model}",
  "composer.actualUnknown": "尚不能确定实际模型。",
  "composer.source": "来源：{source}",
  "composer.currentSource": "当前：{source}",
  "composer.unspecified": "未指定",
  "composer.empty": "没有可选模型",
  "composer.catalogFailed": "未能读取模型目录。请检查模型服务后重试。",
  "composer.failed": "未能更改本会话的审查模型。",
  "composer.error.invalidModelRef": "请填写供应商和完整的模型 ID。",
  "composer.error.storeUnwritable": "无法写入本地模型选择，原设置未变。",
  "composer.error.storeCapacityFull": "已达到存储上限。本次选择没有保存，已有选择未变。",
  "composer.error.storeBackupFailed": "未能备份损坏的选择文件，原文件未被覆盖。请检查本地存储后重试。",
  "composer.storeReadFailed": "未能读取会话的审查模型选择。请检查本地存储。",
  "composer.storeCorrupt": "会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。",
  "composer.storeDamaged": "部分会话的审查模型选择已损坏。下次保存前，插件会先备份原文件。",
  "composer.storeReselect": "请重新选择本会话的审查模型。",
  "composer.storeRecovered": "原文件已备份到 {file}。本次选择已保存，其余会话的选择需要重新设置。",
  "composer.storeRecoveredDamaged": "原文件已备份到 {file}。本次选择已保存。",
  "composer.fallbackBadge": "已回退",
  "composer.pendingSession": "会话开始后将使用此设置。",
  "composer.restoreDefault": "恢复默认（跟随当前执行模型）",
  "composer.effortDefaultNote": "模型默认 {id}",
  "composer.takeoverNext": "插件将独立调用 {model} 审查下一次申请。",
  "card.presets.label": "接管预设",
  "card.presets.empty": "未选择预设",
  "card.presets.count": "已选 {n} 个",
  "card.presets.default": "默认",
  "card.presets.none": "没有已知预设会使用自动审批。",
  "card.presets.missing": "当前目录没有这个已配置的预设：{preset}。请检查它是否仍在 DSH 中启用。",
  "card.presets.unavailable": "未能读取权限预设目录。请检查 DSH 的权限预设服务后重试。",
  "presetRepair.missing": "权限菜单里没有「自动审批」，暂时无法选择。",
  "presetRepair.oldTable": "DSH 使用了以前保存的权限列表，里面没有插件新增的选项。",
  "presetRepair.catalogUnreadable": "未能读取权限列表，暂时无法确认是否缺少「自动审批」。",
  "presetRepair.add": "添加「自动审批」预设",
  "presetRepair.confirm": "确认添加",
  "presetRepair.cancel": "取消",
  "presetRepair.recheck": "重新检查权限列表",
  "presetRepair.confirmNeed": "DSH 将在当前配置「{profile}」中增加「自动审批」。它使用工作区写入沙箱，需要更高权限时仍须申请。",
  "presetRepair.confirmPreserve": "原有选项和默认权限不变。添加不会切换会话的权限，也不会改变插件接管哪些预设。",
  "presetRepair.confirmUninstall": "DSH 会保存这个选项。卸载插件后，选项可能仍在，但插件不会再处理审批。",
  "presetRepair.sessionRead": "为了避免改变已有会话的权限，DSH 可能需要在本机读取会话来核对权限状态。插件不会为此向模型发送会话内容。",
  "presetRepair.reload": "添加时，DSH 会重新加载权限服务。请先保存工作，操作完成前不要开始新任务或更改权限设置。",
  "presetRepair.notWritable": "请在运行 DSH 的设备上，用有权修改该配置的账号打开本机设置。",
  "presetRepair.notReady": "DSH 的配置或权限服务尚未就绪，请稍后重新检查。",
  "presetRepair.cannotConfirm": "无法确认只会修改当前配置，未添加。",
  "presetRepair.shared": "共享配置或启动设置控制着权限列表。请联系管理员检查这些设置。",
  "presetRepair.sameName": "已有同名预设，但设置不同。插件不会替换它。",
  "presetRepair.wouldChange": "无法保证原有权限设置和会话保持不变，未添加。请联系管理员核对。",
  "presetRepair.unsafeNow": "现在重新加载权限服务可能打断会话。请先完成正在进行的工作和待处理的审批，再重新检查。",
  "presetRepair.dirty": "请先保存或放弃未保存的设置。",
  "presetRepair.restart": "请先保存工作。确认可以安全重启 DSH 后，重启并先打开插件设置，再开始任务。",
  "presetRepair.stale": "配置或会话状态已变化。请重新检查后再决定是否添加。",
  "presetRepair.already": "「自动审批」已在权限列表中，无需添加。",
  "presetRepair.checking": "正在检查权限设置和会话状态…",
  "presetRepair.submitting": "正在添加「自动审批」…",
  "presetRepair.added": "已添加「自动审批」，没有切换任何会话。需要使用时，请在会话的权限菜单中选择它。",
  "presetRepair.menuHint": "如果菜单里还看不到新选项，请先保存草稿，再刷新页面查看。",
  "presetRepair.notAdded": "未能添加，已确认原设置不变。",
  "presetRepair.writtenNotEffective": "已写入配置，但权限列表还没有这个选项。",
  "presetRepair.unknown": "暂时无法确认是否已添加。请先重新检查，不要重复提交。",
  "presetRepair.recoveryFailed": "DSH 未能恢复原设置。请暂停使用自动审批，联系管理员检查配置。",
  "presetRepair.guidance": "请核对权限菜单、默认权限和插件接管范围。",
  "preset.builtin.auto-approve.label": "自动审批",
  "preset.builtin.auto-approve.description": "默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。",
  "preset.officialAuto.label": "官方自动审查（auto）",
  "preset.officialAuto.tag": "本插件不接管",
  "card.valueUnset": "未设置",
  "unit.bytes": "字节",
  "card.bool.on": "开启",
  "card.bool.off": "关闭",
  "card.value.unset": "未设置，沿用默认值",
  "option.mode.rules": "开启",
  "option.mode.off": "关闭（交回 DSH 原生审批）",
  "option.allowEscalationTo.workspace-write": "工作区内修改",
  "option.allowEscalationTo.danger-full-access": "完全访问",
  "option.fallback.reject": "直接拒绝",
  "option.fallback.ask": "交给人工决定",
  "option.ui.inject.all": "允许、拒绝、超时和故障",
  "option.ui.inject.reject": "仅拒绝、超时和故障",
  "option.ui.inject.off": "不发送",
  "conclusion.riskLevel": "风险等级",
  "conclusion.authorizationLevel": "授权程度",
  "conclusion.line": "{label}：{value}",
  "conclusion.unverifiedFact": "仍需核对：{fact}",
  "conclusion.permissionTarget": "已有授权是否覆盖本次权限变更",
  "conclusion.continueFrom": "可从{source}继续核对。",
  "conclusion.continueFrom.source": "{source} 事件序号 {from} 起",
  "conclusion.unverified.session-material": "{source} 在审查材料固定后新增的会话材料",
  "conclusion.unverified.pending-input": "{source} 已接收但尚未处理的输入",
  "conclusion.unverified.other": "复核本次结论所需的审查材料",
  "conclusion.source.current": "当前会话",
  "conclusion.source.parent": "父会话",
  "conclusion.source.root": "根会话",
  "conclusion.source.ancestor": "祖先会话",
  "conclusion.source.generic": "会话",
  "level.authorization.unknown": "未知",
  "level.authorization.low": "低",
  "level.authorization.medium": "中",
  "level.authorization.high": "高",
  "limit.field": "本次限制：{field}",
  "limit.fieldRow": "（{row}）",
  "limit.value": "当时生效的上限：{limit}",
  "limit.usage": "本次用量：{usage}",
  "limit.source": "上限来源：{source}",
  "limit.source.plugin-default": "插件默认值",
  "limit.source.host-config": "DSH 配置",
  "limit.source.user-setting": "用户设置",
  "limit.source.session-setting": "本会话设置",
  "limit.source.unknown": "来源未知",
  "limit.valueMissing": "未记录当时的上限。",
  "limit.usageMissing": "本次用量未知。",
  "limit.sourceUnknown": "上限来源未知。",
  "limit.unit.ms": "毫秒",
  "limit.unit.tokens": "token",
  "limit.actionLocate": "查看「{field}」设置",
  "limit.actionReadonly": "设置可查看，但此处不能修改。",
  "limit.actionNone": "当前无法打开插件设置。",
  "limit.actionService": "此限制由模型服务决定，不能在插件中修改。",
  "view.review": "审查记录",
  "view.needSession": "请先打开一个会话。",
  "view.empty": "当前没有可显示的审查记录。",
  "view.loading": "正在读取…",
  "view.staleList": "未能刷新。当前显示的是上次读取的内容。",
  "view.readFailedEmpty": "未能读取审查记录。",
  "view.detailLoadFailed": "未能读取这条记录的详情。",
  "view.detailMissing": "未找到这条记录。",
  "view.partial": "只读到了部分内容。",
  "view.damagedLines": "部分记录行已损坏，其余可读内容仍可查看。",
  "view.tornLastLine": "最后一条记录不完整。",
  "view.staleDetail": "未能刷新。当前显示的是上次读取的内容。",
  "view.noOutcomeUnknown": "无法确认最终审批结果。",
  "view.streamExit.unconfirmed.waited": "已等待 {ms} 毫秒，仍未确认模型调用已结束。",
  "view.streamExit.unconfirmed": "尚未确认模型调用已结束。",
  "view.streamExit.error": "模型调用在退出时出错：{reason}。",
  "view.streamExit.exited-late": "请求结束后，模型调用才确认退出。",
  "view.reload": "重新读取",
  "view.retry": "重试",
  "view.count": "共 {n} 条",
  "view.count.one": "共 {n} 条",
  "view.count.loaded": "已加载 {n} 条",
  "view.count.loaded.one": "已加载 {n} 条",
  "view.loadEarlier": "加载更早记录",
  "view.loadingEarlier": "正在读取更早的记录…",
  "view.loadEarlierFailed": "未能读取更早的记录。已显示的记录仍可查看。",
  "view.retryLoadEarlier": "重新读取更早的记录",
  "view.earliest": "已到最早的记录。",
  "view.refresh": "刷新",
  "view.filter.all": "全部",
  "view.filter.denied": "仅拒绝与故障",
  "view.filter.human": "仅人工",
  "view.filterEmpty": "当前筛选条件下没有审查记录。",
  "view.filterLabel": "筛选审查记录",
  "view.calls": "{n} 次调用",
  "view.disabled": "此会话的审查记录视图已关闭。",
  "view.unpersistedBanner": "部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。",
  "view.recordUnpersisted": "这条记录含尚未写入磁盘的内容。",
  "view.unpersistedTag": "未保存到磁盘",
  "view.noOutcome": "本次未记录最终审批结果。",
  "decision.allow": "建议允许",
  "decision.allowed-once": "允许一次",
  "decision.deny": "建议拒绝",
  "decision.rejected": "已拒绝",
  "badge.allow": "允许",
  "badge.modelDeny": "模型拒绝",
  "badge.rule": "规则拦截",
  "badge.failed": "审查故障",
  "badge.humanAllow": "人工允许",
  "badge.humanDeny": "人工拒绝",
  "badge.cancelled": "已取消",
  "badge.unsettled": "未结算",
  "badge.unknown": "未知",
  "badge.modelDenyNote": "模型曾拒绝",
  "note.handoff.timeout": "审查超时后转人工",
  "note.handoff.failure": "审查故障后转人工",
  "note.humanTimeout": "人工等待超时，已自动拒绝",
  "note.ruleKind": "{kind}",
  "detail.unavailable": "审批不可用",
  "enum.ruleKind.hard": "硬性危险拦截",
  "enum.ruleKind.guard": "保护性拦截",
  "decision.timed-out": "已超时",
  "decision.error": "失败",
  "decision.cancelled": "已取消",
  "decision.unavailable": "不可用",
  "time.total": "工具总耗时：{duration}",
  "time.approvalOnly": "审批耗时：{duration}",
  "time.execEstimated": "业务工具执行（估算）：{duration}",
  "time.execUnknown": "无法确认业务工具的执行时长。",
  "time.unit.s": "s",
  "time.queue": "排队：{n}",
  "time.review": "模型审查：{n}",
  "time.human": "等待人工：{n}",
  "persisted.saved": "已保存",
  "persisted.unsaved": "未保存",
  "persisted.unknown": "未知",
  "time.prepare": "准备材料：{duration}",
  "time.investigation": "调查工具：{duration}",
  "time.exec": "业务工具执行：{duration}",
  "detail.outcome": "最终审批结果",
  "detail.decision": "模型结论",
  "detail.decisionSource": "决定方式",
  "detail.decisionRule": "规则原因",
  "detail.manualNote": "人工备注",
  "detail.noModelCall": "本次没有调用审查模型。",
  "detail.unknownModelCall": "无法确认是否调用了审查模型。",
  "detail.actualModel": "实际调用的模型",
  "detail.requestedModel": "请求的模型",
  "detail.effort": "推理强度",
  "detail.modelSource": "模型选择来源",
  "detail.fallbackReason": "回退原因",
  "detail.fallbackRecovery": "恢复条件",
  "detail.actualNone": "无",
  "detail.fallbackRecoveryText": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
  "detail.rationaleTruncated": "仅保存了部分判断理由。",
  "detail.programCheckScope": "程序内容未经过 H1–H3 命令专项检查。",
  "detail.checkScope": "检查范围",
  "detail.attempts": "尝试次数",
  "detail.usage": "实际用量",
  "detail.estimatedInput": "估算输入",
  "detail.providerWaitMs": "等待供应商",
  "detail.risk": "风险等级",
  "detail.riskSource": "风险等级来源",
  "detail.authorization": "授权程度",
  "detail.authorizationSource": "授权判断来源",
  "detail.rationale": "判断理由",
  "detail.rationaleSource": "理由来源",
  "hard.rule.sentence1": "专项规则 {rule} 阻止了本次操作：{form}。位置：{location}。",
  "hard.rule.sentence2Delete": "命令文字符合删除拦截规则。本次操作没有执行。",
  "hard.rule.sentence2Remote": "命令文字符合加载远程内容的拦截规则。本次操作没有执行。",
  "hard.rule.sentence3": "请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。",
  "hard.form.posixRmRecursiveForce": "强制递归删除",
  "hard.form.psDeleteRecurse": "PowerShell 递归删除",
  "hard.form.cmdDelForce": "CMD 强制删除文件",
  "hard.form.cmdRdSubdirsQuiet": "CMD 静默删除目录及子目录",
  "hard.form.deleteTargetNotLiteral": "删除目标需要运行时求值",
  "hard.form.mshtaLoadUrl": "mshta 加载网址",
  "hard.form.rundll32FileprotocolhandlerLoadUrl": "rundll32 通过 FileProtocolHandler 加载网址",
  "detail.investigation": "调查摘要",
  "detail.contextSources": "已查范围",
  "detail.contextGaps": "材料缺口",
  "gaps.note.agents-file-skipped-share-off": "当前目录的 AGENTS.md 没有补读：执行目录位于共享盘或其盘符类型无法确认，而共享盘读取已关闭，没有访问该路径。",
  "gaps.note.agents-file-skipped-unverified": "当前目录的 AGENTS.md 没有补读：到该文件的路径经过符号链接、目录联结点或无法核实的路径段，没有访问该路径。",
  "gaps.note.agents-file-missing": "当前目录没有 AGENTS.md，没有补读。",
  "gaps.note.agents-file-empty": "当前目录的 AGENTS.md 是空文件，没有可补读的内容。",
  "gaps.note.agents-file-read-failed": "当前目录的 AGENTS.md 读取失败，没有取得内容。",
  "gaps.agentsFileReadFailureReason": "读取失败原因：{reason}",
  "gaps.otherReadFailures": "另有 {n} 项材料未能读取。",
  "gaps.otherReadFailuresReason": "另有 {n} 项材料未能读取；首项原因：{reason}。",
  "detail.finishReason": "停止原因",
  "detail.failureCategory": "未能完成的原因",
  "detail.failureStage": "发生问题的阶段",
  "detail.reviewFailureCategory": "自动审查未能完成的原因",
  "detail.reviewFailureStage": "自动审查发生问题的阶段",
  "detail.reviewFailureLimit": "自动审查未能完成时的限制",
  "detail.degraded": "缺失或异常情况",
  "detail.preset": "接管预设",
  "detail.origin": "会话类型",
  "detail.escalation": "申请的权限",
  "detail.capture": "记录内容",
  "detail.persisted": "是否已存盘",
  "detail.writeError": "写入失败原因",
  "detail.recordedAt": "记录时间",
  "detail.schemaVersion": "记录格式版本",
  "detail.toolArgsSummary": "参数摘要",
  "detail.requestReason": "申请理由",
  "detail.cwd": "工作目录",
  "detail.cwdUnknown": "工作目录未知",
  "detail.shareReads": "本次审查允许读取共享盘",
  "shareReads.allowed": "是",
  "shareReads.disallowed": "否",
  "shareReads.notRecorded": "未记录",
  "detail.callId": "调用标识",
  "detail.reviewId": "记录标识",
  "detail.sourceLine": "来源：{source}",
  "detail.detailsLine": "详情：{detail}",
  "contextSource.events": "已取事件数：{events}",
  "contextSource.seqRange": "本页事件序号范围：{seqRange}",
  "contextSource.cutSeq": "本次可读取的最大事件序号：{cutSeq}",
  "contextSource.unscanned": "未查范围：{range}",
  "contextSource.reason": "原因：{reason}",
  "detail.prompt": "提示词",
  "detail.input": "模型输入",
  "detail.reasoning": "模型返回的推理文本",
  "detail.output": "模型输出",
  "invest.calls": "调查次数：{n}",
  "invest.failures": "失败次数：{n}",
  "invest.code": "错误码",
  "invest.truncated": "返回内容已截短",
  "invest.incomplete": "没有查完",
  "invest.hasMore": "还有更早的内容未读",
  "invest.skipped": "跳过的项目",
  "invest.skip.filesSkippedLarge": "文件过大",
  "invest.skip.filesBinary": "二进制或非文本文件",
  "invest.skip.filesUnreadable": "文件不可读",
  "invest.skip.symlinksSkipped": "跳过的链接（未检查目标）",
  "invest.skip.symlinkDirsSkipped": "未跟随的链接目录",
  "invest.skip.symlinkFilesSkipped": "未跟随的链接文件",
  "invest.skip.mountsSkipped": "位于网络挂载或无法确认挂载类型的挂载上、已跳过的子项",
  "invest.skip.depthCuts": "超出搜索深度的目录",
  "invest.skip.dirErrors": "无法列举的目录",
  "invest.range": "已查范围",
  "invest.range.scope": "会话范围",
  "invest.scope.current": "当前会话",
  "invest.scope.parent": "父会话",
  "invest.scope.root": "根会话",
  "invest.range.offset": "起始字节位置",
  "invest.range.bytes": "读取字节数",
  "invest.range.size": "总大小（字节）",
  "invest.range.nextOffset": "下次读取的字节位置",
  "invest.range.total": "目录项总数",
  "invest.range.matchesFound": "已找到的匹配项数",
  "invest.range.returned": "已返回项数",
  "invest.range.scanned": "已扫描事件数",
  "invest.range.files": "尝试读取的文件数",
  "invest.range.entriesSeen": "已遍历项数",
  "invest.range.seqRange": "本页事件序号范围",
  "invest.range.cutSeq": "本次可读取的最大事件序号",
  "invest.status.ok": "调用成功",
  "invest.status.empty": "没有匹配项",
  "invest.status.error": "调用出错",
  "invest.status.cancelled": "已取消",
  "invest.status.timeout": "已超时",
  "invest.status.unavailable": "不可用",
  "invest.partialEmpty": "只查了部分范围，已查部分没有匹配项。",
  "invest.partialMatches": "只查了部分范围，已返回其中的匹配项。",
  "absent.noContext": "未读取会话上下文。",
  "absent.noProbes": "本次没有调用调查工具。",
  "absent.modelNotProvided": "模型未提供",
  "absent.notFullCapture": "本次未开启全文采集。",
  "absent.unknown": "本次未记录此项。",
  "absent.unreadable": "未能读取此项。",
  "detail.partialText": "仅显示部分内容。",
  "detail.showSaved": "展开已保存的内容",
  "detail.showMore": "继续查看",
  "detail.collapse": "收起",
  "detail.showSaved.field": "展开「{field}」已保存的内容",
  "detail.showMore.field": "继续查看「{field}」",
  "detail.collapse.field": "收起「{field}」",
  "drawer.label": "调试与审计",
  "drawer.reasoning": "推理过程",
  "drawer.input": "模型输入",
  "drawer.prompt": "系统提示词",
  "drawer.output": "原始输出 JSON",
  "drawer.tech": "技术与审计标识",
  "action.copy": "复制",
  "action.copied": "已复制",
  "action.copyFailed": "复制失败",
  "action.expandAll": "展开全部",
  "reason.title": "判断理由",
  "reason.manualNote": "人工备注",
  "reason.modelRationale": "模型判断理由",
  "reason.cwd": "工作目录",
  "reason.requestReason": "申请理由",
  "reason.command": "待审命令",
  "reason.requestedPermission": "申请权限",
  "reason.inferred": "（推断）",
  "reason.sourceNote": "（{source}）",
  "reason.rationaleSource": "理由来源：{source}",
  "detail.delegationDepth": "委派深度：{n}",
  "detail.failureCode": "故障码：{code}",
  "detail.ruleHit": "命中规则：{rule} / {form} / {key}",
  "detail.residualId": "残留标识：{id}",
  "detail.readState": "读取状态：{state}",
  "detail.damagedLinesCount": "损坏行数：{n}",
  "detail.missingParts": "缺失部分：{parts}",
  "detail.degradedCodes": "读取降级：{codes}",
  "detail.loadingMore": "正在读取后续内容…",
  "detail.moreFailed": "没能读取后续内容。已显示的部分仍可查看。",
  "detail.retryMore": "重新读取后续内容",
  "detail.allShown": "已显示这项记录中可读取的全部内容。",
  "detail.savedPart": "当时只保存了部分内容。",
  "detail.removed": "这部分记录已清理。",
  "detail.noPermission": "当前没有权限读取这部分记录。",
  "detail.unknownComplete": "无法确认当时是否保存了完整内容。",
  "detail.generationTruncated": "模型达到生成上限，未能给出完整结论。",
  "layer.session": "本会话选择",
  "layer.root": "继承根会话选择",
  "layer.parent-map": "执行助手模型规则",
  "layer.global": "全局默认",
  "layer.follow-parent": "跟随执行助手的模型",
  "layer.unavailable": "没有可用的审查模型",
  "usage.inputTokens": "输入：{n} token",
  "usage.outputTokens": "输出：{n} token",
  "usage.totalTokens": "合计：{n} token",
  "usage.cacheReadTokens": "缓存读取：{n} token",
  "usage.cacheWriteTokens": "缓存写入：{n} token",
  "usage.reasoningTokens": "推理：{n} token",
  "metric.title.model": "审查模型",
  "metric.title.decision": "决定来源",
  "metric.title.timing": "耗时拆解",
  "metric.title.usage": "Token 用量",
  "metric.calls.total": "共调用 {n} 次",
  "metric.calls.attempts": "尝试 {a}",
  "metric.calls.formatRepairs": "格式修复 {b}",
  "metric.calls.rateLimitRetries": "限流退避 {c}",
  "metric.reviewFailure": "转人工前：{text}",
  "metric.usage.input": "输入 {v}",
  "metric.usage.output": "输出 {v}",
  "metric.usage.cacheRead": "（缓存命中 {v}）",
  "metric.usage.none": "未记录用量",
  "metric.timing.total": "审批总计 {v}",
  "metric.timing.queue": "排队 {v}",
  "metric.timing.assemble": "准备材料 {v}",
  "metric.timing.review": "模型审查 {v}",
  "metric.timing.human": "等待人工 {v}",
  "metric.timing.investigation": "调查 {v}",
  "metric.timing.execEstimated": "业务工具执行（估算）{v}",
  "metric.timing.execUnknown": "无法确认业务工具的执行时长",
  "metric.timing.totalTrajectory": "工具行总时长 {v}",
  "metric.originalChoice": "原选 {requested}，{reason}",
  "metric.denialKind": "拒绝类型：{kind}",
  "finishReason.stop": "已正常结束",
  "finishReason.tool-calls": "模型请求调用工具",
  "finishReason.length": "达到生成上限",
  "finishReason.max-tokens": "达到生成上限",
  "finishReason.error": "模型响应出错",
  "finishReason.aborted": "模型响应已中止",
  "finishReason.unknown": "未记录停止原因",
  "capture.off": "不采详情",
  "capture.summary": "摘要",
  "capture.full": "全文",
  "degraded.command": "无法辨认本次操作。",
  "degraded.cwd": "工作目录未知。",
  "degraded.session-cwd": "工作目录未知。",
  "degraded.transcript": "未能读取会话材料。",
  "degraded.transcript-read-failed": "未能读取会话材料。",
  "degraded.transcript-truncated": "只读到了部分会话材料。",
  "degraded.entry": "这条材料只保留了一部分。",
  "degraded.redaction-failed": "旧版未能遮蔽这段内容。",
  "degraded.redaction-ambiguous": "旧版无法确定这段内容的遮蔽范围。",
  "degraded.all": "模型没有给出结论。",
  "degraded.output-truncated": "未能收全模型回复。",
  "degraded.output-empty": "模型没有给出结论。",
  "degraded.superseded": "这次申请已有最终决定。",
  "degraded.queue-overflow": "队列已满（queue-overflow）",
  "degraded.queue-timeout": "排队超时（queue-timeout）",
  "degraded.queue-full": "队列已满（queue-full）",
  "degraded.read-failed": "未能读取记录。",
  "degraded.record-dropped": "容量不足，部分记录未能保存。",
  "degraded.corrupt-lines": "部分记录行已损坏，其余可读内容仍可查看。",
  "degraded.torn-line": "最后一条记录不完整。",
  "degraded.file-store-failed": "记录未能写入磁盘。",
  "degraded.multi-writer": "另一个实例正在写入这个记录目录。请为每个实例使用独立目录。",
  "degraded.dir-unavailable": "记录目录不可用。",
  "degraded.runtime-unavailable": "审批运行时未接入（runtime-unavailable）",
  "degraded.inject-fail": "通知未送达执行助手。",
  "degraded.entries-omitted": "旧记录省略了部分{item}。",
  "degraded.transcript-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.trusted-entries-omitted": "旧记录省略了部分{item}。",
  "degraded.trusted-entry": "这条材料只保留了一部分。",
  "degraded.trusted-bytes-truncated": "旧记录省略了部分{item}。",
  "degraded.trusted-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.backfill-failed": "旧版补读历史失败。",
  "degraded.legacy-history-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.ref-bindings-omitted": "旧记录省略了部分{item}。",
  "degraded.evidence-queries-omitted": "旧记录省略了部分{item}。",
  "degraded.budget-exhausted": "旧版达到当时的用量上限：{item}。",
  "degraded.pending-entries-omitted": "旧记录省略了部分{item}。",
  "degraded.pending-entry": "这条材料只保留了一部分。",
  "degraded.source-unverified": "无法确认这条材料的来源。",
  "degraded.turn-unverified": "无法确认这条材料属于哪一轮。",
  "degraded.workspace-unavailable": "发起会话无已确认工作目录，本地取证无获准根（workspace-unavailable）",
  "degraded.root-changed": "获准根身份改变或句柄失效，同名替换不当作新授权（root-changed）",
  "degraded.root-rejected": "获准根命中敏感围栏，该根不可用（root-rejected）",
  "degraded.delegation-brief": "委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）",
  "degraded.fixed-version-unavailable": "该段正文不可用。",
  "degraded.pending-unavailable": "已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）",
  "degraded.history-partial": "无法读取本次任务的相关历史。",
  "degraded.history-unavailable": "无法读取本次任务的相关历史。",
  "degraded.history-exhausted": "旧版达到当时的用量上限：{item}。",
  "degraded.breaker-open": "旧版处于冷却期，本次没有启动审查。",
  "degraded.material-scope-incomplete": "旧版未能固定所需的材料范围。",
  "degraded.external-condition-unverified": "未能核对影响本次决定的外部条件。",
  "degraded.authorization-basis-missing": "旧版未取得可采用的授权依据。",
  "degraded.context-changed": "用户在审查期间更改了与本次操作有关的要求。",
  "degraded.recheck-incomplete": "要求已改变，原结论不再适用；本次未能完成重新审查。",
  "degraded.recheck-failed": "未能核实一项可能改变决定的信息：{fact}。",
  "degraded.item.entries": "执行记录",
  "degraded.item.trustedEntries": "授权材料",
  "degraded.item.pendingEntries": "待处理输入",
  "degraded.item.evidenceQueries": "历史查询结果",
  "degraded.item.refBindings": "引文关联",
  "degraded.item.trustedBytes": "已取正文（字节）",
  "backfill.none": "旧版没有启动历史补读。",
  "backfill.ok": "旧版已补读历史。",
  "backfill.no-match": "旧版在已查范围内没有找到可信消息。",
  "backfill.failed": "旧版补读历史失败。",
  "backfill.exhausted": "旧版达到当时的用量上限：{item}。",
  "backfill.disabled": "旧版按当时的设置关闭了这项读取。",
  "backfill.omittedNone": "未省略。",
  "backfill.rangeKnown": "省略的事件序号：{range}",
  "backfill.rangeUnknown": "无法确认省略了哪一段。",
  "authzMode.crossOn": "跨轮授权开启（{name}）",
  "authzMode.crossOff": "跨轮授权关闭（{name}）",
  "eligibility.current-turn": "本轮可信（current-turn）×{n}",
  "eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）×{n}",
  "eligibility.history-only": "仅历史参考（history-only）×{n}",
  "eligibility.unverified": "未核验（unverified）×{n}",
  "absent.unrecordedUnknown": "本次未记录该项，原因未知",
  "budgetItem.toolRounds": "工具轮（toolRounds，审批内累计）＝{n} 轮",
  "budgetItem.toolCalls": "取证工具调用（toolCalls，审批内累计）＝{n} 次",
  "budgetItem.modelCalls": "模型流（modelCalls，含重试与复核）＝{n} 次",
  "budgetItem.capturedEvents": "捕获事件（capturedEvents，含重复扫描）＝{n} 条",
  "budgetItem.scannedEvents": "扫描事件（scannedEvents，审批内累计）＝{n} 条",
  "budgetItem.capturedBytes": "捕获正文（capturedBytes，脱敏前原文）＝{n} 字节",
  "budgetItem.scannedBytes": "扫描字节（scannedBytes，历史与本地累计）＝{n} 字节",
  "budgetItem.directories": "目录（directories，审批内累计）＝{n} 个",
  "budgetItem.fileCandidates": "文件候选（fileCandidates，审批内累计）＝{n} 个",
  "budgetItem.modelOutputBytes": "单流模型输出（modelOutputBytes，单次上限）＝{n} 字节",
  "budgetItem.cumulativeModelOutputBytes": "模型输出（cumulativeModelOutputBytes，累计）＝{n} 字节",
  "budgetItem.resultBytes": "单次返回（resultBytes，单次上限）＝{n} 字节",
  "budgetItem.returnedBytes": "返回字节（returnedBytes，累计）＝{n} 字节",
  "budgetItem.modelInputBytes": "单次模型输入（modelInputBytes，单次上限）＝{n} 字节",
  "budgetItem.cumulativeModelInputBytes": "模型输入（cumulativeModelInputBytes，累计）＝{n} 字节",
  "enum.unknown": "{v}（含义未知）",
  "source.rule": "专项规则",
  "source.ruleCheck": "规则判断",
  "source.custom": "自定义规则",
  "source.hard": "专项规则",
  "source.llm": "审查模型",
  "source.human": "人工作答",
  "source.timeout": "超时",
  "source.gateway": "人工通道已关闭",
  "source.signal": "原请求已取消",
  "source.error": "审批故障",
  "failureCategory.queue-timeout": "排队超时",
  "failureCategory.queue-full": "队列已满",
  "failureCategory.review-budget": "总审查时限已到",
  "failureCategory.assemble-failed": "材料准备失败",
  "failureCategory.assemble-timeout": "材料准备超时",
  "failureCategory.review-timeout": "模型审查超时",
  "failureCategory.review-failed": "自动审查失败",
  "failureCategory.human-timeout": "人工等待超时",
  "failureCategory.human-unavailable": "人工审批不可用",
  "failureCategory.plugin-stopped": "插件已停止",
  "failureCategory.format-invalid": "模型回复不含有效的审批结论。",
  "failureCategory.invalid-verdict": "结论无效",
  "failureCategory.internal-error": "插件内部错误",
  "failureCategory.unknown": "原因未知",
  "origin.main": "主会话",
  "origin.fork": "分叉会话",
  "origin.subagent": "委派子代理",
  "origin.ambiguous": "无法确认会话类型",
  "legacy.row": "自动审批 · {tool} · {outcome} · {duration}",
  "legacy.outcome.allowed-once": "允许一次",
  "legacy.outcome.rejected": "已拒绝",
  "legacy.outcome.cancelled": "已取消",
  "legacy.outcome.unavailable": "不可用",
  "field.reviewer.allowShareReads": "允许审查器读取共享盘",
  "field.reviewer.timeoutMs": "单次审查时限（秒）",
  "field.ui.trace.ownView": "显示审查记录页",
  "help.ui.trace.ownView": "关闭后隐藏记录视图，不再为该视图读取历史列表。新审批仍按「记录内容」保存，旧记录不会因此删除。",
  "hint.ui.trace.ownView": "打开记录页时按需读取历史记录。",
  "field.ui.trace.capture": "审查记录采集",
  "help.ui.trace.capture": "不采详情时仍保留基本结果；全文另保存实际取得的提示、输入和模型回复。减少采集不会删除旧记录。",
  "hint.ui.trace.capture": "默认保存摘要。选择全文可能在本机保存私人资料。",
  "field.ui.trace.diskKeepSessions": "保留已结束会话数",
  "help.ui.trace.diskKeepSessions": "设正整数后，超过数量的最久未写已结束会话记录会被清理。留空不自动删除。",
  "hint.ui.trace.diskKeepSessions": "留空表示不自动删除。",
  "validate.min": "{label} 需要不小于 {min} 的整数。",
  "validate.positiveInt": "请输入不小于 {min} 的整数。",
  "validate.seconds": "请输入不小于 1 的秒数（建议不小于 10 秒）。",
  "validate.unlimited": "留空表示不限。",
  "validate.rowMaxRequired": "每行须填不小于 1 的上限，清空即删除该行。",
  "option.ui.trace.capture.off": "不采集详情",
  "option.ui.trace.capture.summary": "仅摘要",
  "option.ui.trace.capture.full": "全文",
  "field.mode": "启用自动审批",
  "field.allowEscalationTo": "最高可批权限",
  "field.fallback": "自动审查未允许时",
  "field.ui.inject": "给执行助手的审批通知",
  "field.concurrency.max": "全局同时审查上限",
  "field.language.ui": "界面与理由语言",
  "validate.number": "{label} 需要非负整数。",
  "validate.option": "请选择 {label} 支持的选项。",
  "validate.duplicate": "{label} 中有重复项：{item}。",
  "validate.limit": "{label} 超过允许的上限（{limit}）。",
  "validate.ruleRow": "第 {row} 条规则无效：{reason}。尚未保存。",
  "option.language.ui.auto": "跟随 DSH",
  "option.language.ui.zh": "中文",
  "option.language.ui.en": "英文",
  "help.language.ui": "选择跟随 DSH 时，插件随宿主界面切换。已有记录中的原始命令和模型回复保持原样。",
  "hint.trigger.presets": "只有使用所选预设的会话才交给插件审查。",
  "field.trigger.subagents": "自动审批子代理的提权申请",
  "option.trigger.subagents.review": "开启",
  "option.trigger.subagents.skip": "关闭",
  "hint.trigger.subagents": "开启后，只要主会话处于「自动审批」模式，它派出的子代理发起提权也会一并自动审查。你可以在子代理自己的子会话里单独切换它的审查模型；若审查未通过，子代理无法弹出人工确认卡，会直接拒绝。",
  "help.trigger.subagents": "插件不会扩大子代理的沙箱。插件接管的子代理申请不能转人工；关闭时由 DSH 处理。",
  "hint.reviewer.model": "没有适用的会话选择或匹配规则时使用。",
  "hint.effort": "选择「自动（模型默认）」时，沿用 DSH 或模型服务的默认强度。",
  "hint.reviewer.parentModelRules": "本会话和委派根会话都没选审查模型时，才按当前执行助手的模型匹配。",
  "hint.language.ui": "选择插件设置、审批卡和记录使用的语言。",
  "hint.reviewer.timeoutMs": "准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。",
  "hint.reviewer.allowShareReads": "关闭时自动跳过 UNC（`\\\\server\\share`）、映射网络盘与符号链接；开启后仅在本次判断需要时只读查看，不扩大执行助手权限。",
  "help.reviewer.allowShareReads": "关闭后，审查器不再主动读取共享盘。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。",
  "help.reviewer.allowShareReads.platform": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。",
  "shareReads.platformLimit": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。",
  "hint.mode": "开启后，符合条件的升权申请由插件先审查，通过后直接执行；关闭则全部交回 DSH 原生审批。",
  "hint.allowEscalationTo": "超过此权限的申请会被直接拒绝。",
  "hint.fallback": "有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。",
  "hint.ui.inject": "选择哪些结果要通知发起操作的助手。",
  "hint.concurrency.models": "每行填完整的供应商/模型与不小于 1 的并发上限；清空上限即删除该行。",
  "hint.concurrency.max": "留空表示不限。提高上限会立即唤醒排队的申请；降低不中断正在进行的审查。",
  "help.concurrency.models": "按模型单独限制同时进行的审查数，与全局上限同时生效。",
  "help.concurrency.max": "同一时刻最多同时进行的审查数。按模型的单独限速在下方另行设置。",
  "auth.risk": "开启后，由审查模型核对旧授权是否仍适用于本次操作。如果模型判断错误，可能允许不该执行的操作。只有在模型能可靠核对时才开启。",
  "risk.takeover.configBlocked": "插件配置无效，暂由 DSH 审批。请检查 DSH 启动日志，修正配置后再试。",
  "risk.autoInList": "接管名单里有官方自动审查（auto）。本插件不会接管该预设。请从名单中移除 auto 并保存。",
  "risk.autoInList.remove": "移除该项",
  "risk.takeover.expanded": "保存后，更多升权申请将交给插件审查。",
  "risk.capture.current": "正在保存全文记录",
  "risk.capture.full": "保存后将开始保存全文记录。",
  "risk.capture.risk": "本机记录可能包含私人对话、命令和模型回复。",
  "risk.records.view": "查看记录设置",
  "risk.locate": "检查「{field}」",
  "native.missing": "缺少 {component}，暂时不能读取本地文件来审查。请联系 DSH 管理员核对安装。",
  "native.unsupportedVersion": "暂时不能读取本地文件来审查。当前组件版本为 {installedVersion}，需要 {supportedVersions}。请检查 DSH 是否需要更新或修复。",
  "native.loadFailed": "本地文件取证组件未能加载。请查看加载错误，并请 DSH 管理员检查安装。",
  "native.unknown": "暂时不能读取本地文件来审查。原因未确认，请联系 DSH 管理员排查。",
  "native.impact": "目前不能用本地文件取证。如果其他证据足以核实本次操作，审查仍可继续；确实缺少必要证据时，不会自动允许。",
  "datause.title": "审查会使用哪些资料",
  "datause.recommend": "建议选用能读懂长对话与脚本的模型（如 DeepSeek V4.1 Flash、GLM-5.4）。",
  "datause.body": "送审时会把判断所需的命令、相关对话和文件内容发给所选模型服务，启用前请确认所选服务适合处理这些资料。",
  "install.loading": "正在读取安装状态…",
  "install.incomplete": "安装尚未完成。",
  "install.failed": "插件未能加载。",
  "install.unknown": "无法确认安装状态。",
  "install.fileServiceUnavailable": "DSH 暂时不能为审查读取本地文件。请联系管理员检查文件服务。",
  "install.detail": "详情：{detail}",
  "card.clearStagedNote": "保存后取消此处的单独设置。",
  "card.source": "来源：{source}",
  "value.off": "关闭"
};

/** 构造一条待决条目（design §12.5 条目形状）。默认截止取构造时刻 +90s：未冻结时钟的用例
 * 不再把条目当已过人工截止（倒计时与可作答判定共用该截止），冻结时钟到 startedAt 的用例
 * 仍得到同一读数。 */
const dockEntry = (overrides = {}) => {
  const entry = pendingEntry({ deadlineAt: Date.now() + 90_000, remainingMs: undefined, ...overrides });
  if (overrides.stage === undefined) entry.stage = entry.state === 'waiting-human' ? 'waiting-human' : 'reviewing';
  return entry;
};

/** 渲染接管审批卡并推进一次轮询：返回第三次渲染后的元素树（第一次挂载、tick 后两次，
 * 使卡级测量 effect 写回的溢出集合在返回树中已可见——mock 无调度器，状态写入发生在
 * 渲染期 effect，需再一次渲染读回）。 */
async function renderDock(dock, props) {
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  render(dock.component, props);
  hookIndex = 0;
  return render(dock.component, props);
}

test('接管审批卡：渲染标题、理由、关联命令、状态行、倒计时与双按钮（design §12.5）', async () => {
  resetHooks();
  let clock = 1_700_000_000_000;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/pendingState') {
          return { ok: true, value: { entries: [dockEntry({ escalationReason: '需要越权安装依赖' })] } };
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    const tree = await renderDock(dock, props);
    const text = JSON.stringify(tree);
    assert.match(text, /等待审批/, '缺少卡片标题');
    assert.match(text, /需要越权安装依赖/, '升权申请理由必须渲染');
    assert.match(text, /关联命令/, '命令块缺少标签');
    assert.match(text, /rm -rf \/tmp\/x/, '关联命令必须渲染');
    assert.match(text, /需要你决定 · 自动审批未放行/, '缺少转人工状态行');
    assert.match(text, /模型未允许这项操作。理由：删除系统目录。/, '原因子句必须点明自动审查结论并带理由');
    assert.match(text, /剩余 90 秒/, '缺少人工等待倒计时（requirements §6.4 定稿句）');
    assert.match(text, /超时未答将自动拒绝/, '缺少转人工超时后果句');
    // 按钮行：拒绝与允许一次两个实体按钮（用词与宿主面板一致）。
    const buttons = findAllNodes(tree, (node) => node.type === 'button');
    assert.ok(buttons.some((button) => flatText(button) === '拒绝'), '缺少「拒绝」按钮');
    assert.ok(buttons.some((button) => flatText(button) === '允许一次'), '缺少「允许一次」按钮');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡 §6.4.4：待答卡不常驻材料规则或操作说明；停止步骤走「说明／收起说明」并按实际可用的操作选句', async () => {
  // 排队／准备材料／审查中／转人工都不得再出现旧「后发消息不改变判断」一类断言，也不常驻
  // 停止说明；说明入口折叠，展开后按当前能否作答给「拒绝」或宿主取消步骤（requirements §6.4.4）。
  const shapes = [
    { name: 'reviewing×queued（等待审查空位）', entry: { state: 'reviewing', stage: 'queued', cause: null, reason: '', deadlineAt: null }, answerable: true, want: 'dock.stop.reject' },
    { name: 'reviewing×assembling（正在准备材料）', entry: { state: 'reviewing', stage: 'assembling', cause: null, reason: '', deadlineAt: null }, answerable: true, want: 'dock.stop.reject' },
    { name: 'reviewing×reviewing（审查中）', entry: { state: 'reviewing', stage: 'reviewing', cause: null, reason: '', deadlineAt: null }, answerable: true, want: 'dock.stop.reject' },
    { name: 'waiting-human×timeout（转人工且当前不可答）', entry: { state: 'waiting-human', cause: 'timeout' }, answerable: false, want: 'dock.stop.host' },
    { name: 'waiting-human×queue-timeout（未进入审查）', entry: { state: 'waiting-human', cause: 'queue-timeout' }, answerable: true, want: 'dock.stop.reject' },
    { name: 'reviewing×未知 stage', entry: { state: 'reviewing', stage: 'made-up', cause: null, reason: '', deadlineAt: null }, answerable: true, want: 'dock.stop.reject' },
  ];
  const staleClaims = ['不改变本次自动判断', '仍会影响本次判断', '未固定审查材料', '不是紧急停止', '双 Esc'];
  for (const shape of shapes) {
    resetHooks();
    const clock = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => clock;
    try {
      const client = loadClient();
      const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { status: 'ok', revision: 1, entries: [dockEntry({ ...shape.entry, answerable: shape.answerable })] } }) });
      client.apply(env.ctx);
      const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
      const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
      let tree = await renderDock(dock, props);
      const text = flatText(tree);
      for (const claim of staleClaims) assert.equal(text.includes(claim), false, `${shape.name}：不得再出现「${claim}」这类材料/操作断言`);
      assert.equal(findAllByClass(tree, 'dsafm_dock_notice').length, 0, `${shape.name}：停止说明不常驻（未展开前无说明区）`);
      // 说明入口复用「说明／收起说明」：折叠 → 展开显示对应停止步骤 → 再收起。
      const helpButton = () => findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '') === 'dsafm_helpbtn')[0];
      if (shape.entry.state === 'reviewing') {
        // 中性简洁状态条不常驻说明入口；可展开接管按钮在场。
        assert.equal(helpButton(), undefined, `${shape.name}：简洁状态条不渲染说明入口`);
        assert.ok(findByClass(tree, 'dsafm_takeoverbtn'), `${shape.name}：简洁状态条带「查看 / 人工接管」入口`);
        continue;
      }
      assert.ok(helpButton(), `${shape.name}：说明入口在场`);
      assert.equal(helpButton().props['aria-expanded'], false, `${shape.name}：说明默认收起`);
      assert.equal(flatText(helpButton()), '说明', `${shape.name}：入口可见文字为「说明」`);
      helpButton().props.onClick();
      hookIndex = 0;
      tree = render(dock.component, props);
      const regions = findAllByClass(tree, 'dsafm_dock_notice');
      assert.equal(regions.length, 1, `${shape.name}：展开后恰好一段停止步骤`);
      assert.equal(flatText(regions[0]), DOCK_TEXT[shape.want], `${shape.name}：按实际可用的操作给停止步骤`);
      const opened = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '') === 'dsafm_helpbtn')[0];
      assert.equal(opened.props['aria-expanded'], true, `${shape.name}：展开态 aria-expanded=true`);
      assert.equal(flatText(opened), '收起说明', `${shape.name}：展开态入口文字为「收起说明」`);
      opened.props.onClick();
      hookIndex = 0;
      tree = render(dock.component, props);
      assert.equal(findAllByClass(tree, 'dsafm_dock_notice').length, 0, `${shape.name}：再次收起后说明区消失`);
    } finally {
      Date.now = realNow;
    }
  }
});

test('接管审批卡 §6.4.4 对照：真实更正、不变排队消息、只发送普通消息都不在卡片文案里产生「后发消息不改判」断言', async () => {
  // 客户端只消费 pendingState 的待决投影：真实更正（服务端复核后条目更新）与两类消息流在
  // 卡片上都表现为同一条待决条目，页面不得据此写任何材料固定/后发消息宣言（提前于核心复核
  // 的断言由服务端 return 前复核承担，非客户端可判）。
  const scenarios = [
    { name: '真实更正进入复核', entry: { state: 'reviewing', stage: 'reviewing', updatedAt: 1_700_000_001_000 } },
    { name: '排队消息内容不变', entry: { state: 'reviewing', stage: 'queued', updatedAt: 1_700_000_000_500 } },
    { name: '只发送普通消息', entry: { state: 'reviewing', stage: 'queued', updatedAt: 1_700_000_000_000 } },
  ];
  for (const scenario of scenarios) {
    resetHooks();
    const clock = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => clock;
    try {
      const client = loadClient();
      const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { status: 'ok', revision: 1, entries: [dockEntry(scenario.entry)] } }) });
      client.apply(env.ctx);
      const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
      const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
      const tree = await renderDock(dock, props);
      const text = flatText(tree);
      assert.equal(text.includes('不改变本次自动判断'), false, `${scenario.name}：不得宣称后发消息不改变判断`);
      assert.equal(text.includes('仍会影响本次判断'), false, `${scenario.name}：不得宣称材料固定时点规则`);
      assert.equal(text.includes('此后发送'), false, `${scenario.name}：不得出现旧固定窗口说法`);
      const stageTitles = ['自动审批审查中', '自动审批排队中'];
      assert.ok(stageTitles.some((title) => text.includes(title)), `${scenario.name}：仍显示真实阶段`);
      assert.equal(findAllByClass(tree, 'dsafm_dock_notice').length, 0, `${scenario.name}：不常驻操作说明`);
    } finally {
      Date.now = realNow;
    }
  }
});

test('接管审批卡 §7.2：pendingState status=failed 时显示不可用与原因，不显示成没有条目', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { status: 'failed', revision: 0, entries: [], reason: 'runtime-unavailable' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const tree = await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
  const text = JSON.stringify(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.initialReadFailed']), '不可用必须显式提示，不能显示为空');
  assert.ok(text.includes(DOCK_TEXT['pending.runtimeUnavailable']), '显示服务端 reason');
  assert.equal(findAllByClass(tree, 'dsafm_dock_card').length, 0, '不伪造审批卡');
});

test('接管审批卡：退役评分投影字段不再渲染（服务端 pendingState 不提供这些字段）', async () => {
  resetHooks();
  const clock = 1_700_000_000_000;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async () => ({ ok: true, value: { status: 'ok', revision: 1, entries: [dockEntry({
        risk: 'critical', auth: 'medium', reportedOutcome: 'deny', riskStatus: 'reported', authStatus: 'reported',
        reasonStatus: 'reported', riskSource: 'model', authSource: 'model', reasonSource: 'model',
        nonChannelVeto: 'risk-policy-contradiction',
      })] } }),
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const text = JSON.stringify(await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() }));
    for (const fragment of ['风险：', '授权：', '模型原建议', '非通道否决', '理由：模型']) {
      assert.ok(!text.includes(fragment), `退役投影片段不得渲染：${fragment}`);
    }
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡 §7.4 首帧：带截止条目晚到时，首帧剩余按当前时刻计算（不沿用挂载缓存的旧时刻）', async () => {
  resetHooks();
  const clock0 = 1_700_000_000_000;
  let clock = clock0;
  const realNow = Date.now;
  Date.now = () => clock;
  let deliver;
  try {
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/pendingState') {
          // 挂载轮询挂起：带截止条目在挂载 10 秒后才到达（间隔远大于 250ms 刷新周期）。
          return new Promise((resolve) => {
            deliver = resolve;
          });
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    render(dock.component, props);
    await tick();
    clock = clock0 + 10_000;
    deliver({ ok: true, value: { entries: [dockEntry({ deadlineAt: clock0 + 100_000 })] } });
    await tick();
    await tick();
    hookIndex = 0;
    // 条目帧：截止效果同步把 now 刷新到当前时刻；下一个渲染（首个可见帧）按新时刻计算剩余。
    render(dock.component, props);
    hookIndex = 0;
    const text = JSON.stringify(render(dock.component, props));
    assert.match(text, /剩余 90 秒/, '首帧剩余＝截止−当前时刻（100s−10s＝90s）');
    assert.equal(text.includes('100 秒'), false, '不得沿用挂载时缓存的旧时刻（会显示 100 秒）');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡：理由缺席时按「{tool} 申请使用更高权限。」模板回落；无 command/cmd/code 时显示最小缺失说明且不显示展开', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingCommand') calls.push(endpoint);
      return { ok: true, value: { entries: [dockEntry({ command: '', commandDigest: null, commandBytes: 0 })] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const tree = await renderDock(dock, { sessionId: 's1', t: (key) => (key === 'dock.reasonFallback' ? dicts.zh[key] : DOCK_TEXT[key] ?? key), ...dock.options.inject() });
  const text = JSON.stringify(tree);
  assert.match(text, /pwsh 申请使用更高权限。/, '理由缺席时按工具名模板回落（requirements §6.4.4 第 538 行）');
  assert.match(text, /此操作没有可显示的命令文本。/, '无可展示文本显示定稿缺失句，不显示空命令块');
  assert.ok(!findByClass(tree, 'dsafm_dock_cmd'), '无文本不渲染命令块');
  assert.ok(!findAllNodes(tree, (node) => node.type === 'button').some((button) => flatText(button) === '展开' || flatText(button) === '收起'), '无摘要标识不显示展开');
  assert.deepEqual(calls, [], '无文本时不取全文');
});

test('接管审批卡 §12.5 理由 union：auto 档按宿主当前 locale 解析——两个不同 UI 语言页面显示各自分支，共用 approvalId、截止与应答按钮', async () => {
  // 同一条目（同一 approvalId 与截止）投给两个仅宿主 locale 不同的页面：zh 页显示 zh 分支、
  // en 页显示 en 分支。分支选择只发生在显示侧（服务端透传完整分支，design §12.5）。
  const reason = { en: 'Allow this operation with danger-full-access permissions: run build', zh: '允许本次操作使用 danger-full-access 权限：运行构建' };
  const renderOnPage = async (hostLocale) => {
    resetHooks();
    const clock = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => clock;
    try {
      const client = loadClient();
      const env = makeCtx({
        currentSession: 's1',
        call: async () => ({ ok: true, value: { entries: [dockEntry({ escalationReason: reason })] } }),
      });
      // 宿主 locale 服务的 resolveText 替身（rc.5 形态：按当前 locale 取支、?? 语义、串原样）。
      env.ctx.locale.resolveText = (text) => (typeof text === 'string' ? text : text[hostLocale] ?? text.en);
      client.apply(env.ctx);
      const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
      assert.equal(typeof dock.options.inject().resolveLocalized, 'function', '接管审批卡槽位应注入 resolveLocalized（union 解析通道）');
      const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
      const tree = await renderDock(dock, props);
      const buttons = findAllNodes(tree, (node) => node.type === 'button');
      return {
        text: JSON.stringify(tree),
        hasReject: buttons.some((button) => flatText(button) === '拒绝'),
        hasAllowOnce: buttons.some((button) => flatText(button) === '允许一次'),
      };
    } finally {
      Date.now = realNow;
    }
  };
  const zhPage = await renderOnPage('zh');
  assert.match(zhPage.text, /允许本次操作使用 danger-full-access 权限：运行构建/, '宿主 locale=zh 的页面显示 zh 分支');
  assert.ok(!zhPage.text.includes('run build'), 'zh 页不得显示 en 分支文本');
  const enPage = await renderOnPage('en');
  assert.match(enPage.text, /Allow this operation with danger-full-access permissions: run build/, '宿主 locale=en 的页面显示 en 分支');
  assert.ok(!enPage.text.includes('运行构建'), 'en 页不得显示 zh 分支文本');
  // 共用 approvalId、截止与唯一应答：两页倒计时同文（同一截止时刻），应答双按钮两页齐备。
  assert.match(zhPage.text, /剩余 90 秒/);
  assert.match(enPage.text, /剩余 90 秒/, '两页共用同一条目的截止时刻');
  assert.ok(zhPage.hasReject && zhPage.hasAllowOnce, 'zh 页有应答双按钮');
  assert.ok(enPage.hasReject && enPage.hasAllowOnce, 'en 页有应答双按钮');
});

test('接管审批卡 §12.5 理由 union：强制 zh/en 取对应键，键缺席回退 en，空串分支保留（模板回落），旧后端字符串原样', async () => {
  const renderForced = async (ui, escalationReason) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      snapshot: { status: 'ready', value: { language: { ui } }, base: {}, user: {}, revision: 1, writable: true },
      call: async () => ({ ok: true, value: { entries: [dockEntry({ escalationReason })] } }),
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    return JSON.stringify(await renderDock(dock, props));
  };
  const both = { en: 'EN branch text', zh: '中文分支文本' };
  // 强制档取对应键：分支选择按本页面插件 UI 语言，不随宿主 t。
  assert.match(await renderForced('zh', both), /中文分支文本/, '强制 zh 档显示 zh 分支');
  assert.match(await renderForced('en', both), /EN branch text/, '强制 en 档显示 en 分支');
  // 键缺席按宿主 resolveText 规则回退 en：zh 档页面、对象只有 en 分支。
  assert.match(await renderForced('zh', { en: 'EN only branch' }), /EN only branch/, 'zh 键缺席回退 en 分支');
  // 空串原样保留（?? 语义：空串胜出、不回退）：理由行为空，按工具名模板回落，不得显示 en 文本。
  const emptyZh = await renderForced('zh', { en: 'EN branch text', zh: '' });
  assert.match(emptyZh, /pwsh 申请使用更高权限。/, '空串分支保留为空：按工具名模板回落');
  assert.ok(!emptyZh.includes('EN branch text'), '空串分支不得回退显示 en 分支文本');
  // 旧后端字符串（union 的字符串支）在强制档下原样显示——数据不翻译。
  assert.match(await renderForced('en', 'legacy machine string'), /legacy machine string/, '旧后端字符串原样显示');
});

test('接管审批卡：协议回落理由按界面语言改写，zh 卡片无英文行', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry({ reason: DEFAULT_RATIONALE })] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const text = JSON.stringify(await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() }));
  assert.match(text, /模型未允许这项操作，但没有说明原因。/, '协议回落理由按「没有说明原因」句改写');
  assert.ok(!text.includes(DEFAULT_RATIONALE), 'zh 卡片不得出现英文回落行');
});

test('接管审批卡：审查中显示审查时限倒计时；截止缺失不渲染无时限文案（退役文案防回潮）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry({ state: 'reviewing', reason: '', deadlineAt: null, deadlineKind: null })] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const text = JSON.stringify(await renderDock(dock, { sessionId: 's1', t: (key) => key, ...dock.options.inject() }));
  assert.match(text, /cardline\.reviewing/, '审查中显示定稿状态句');
  assert.ok(!text.includes('countdown.unlimited'), '退役文案 countdown.unlimited 不得出现');
  assert.ok(!text.includes('还剩'), '缺失截止不得渲染倒计时');
});

test('接管审批卡：非审查状态的 null 截止不渲染任何无时限等待文案（design §7.4）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry({ cause: 'error', reason: '风险高', deadlineAt: null, deadlineKind: null })] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const t = (key) => ({ ...DOCK_TEXT, 'cardcause.other': '其他通道故障（{v}）', 'countdown.unlimited': '审查无时限', 'countdown.none': '无自动拒绝时限，将一直等待你的决定' })[key] ?? key;
  const text = JSON.stringify(await renderDock(dock, { sessionId: 's1', t, ...dock.options.inject() }));
  assert.match(text, /需要你决定 · 自动审批未放行/);
  assert.match(text, /自动审查未能完成。这不是操作危险的判定。/, '故障态显示 §6.4 定稿句');
  assert.ok(!text.includes('其他通道故障'), '故障定稿句不追加原因类别');
  assert.ok(!text.includes('风险高'), '故障定稿句不追加原文原因');
  assert.ok(!text.includes('审查无时限'), '非审查状态的 null 截止不得显示无上限文案');
  assert.ok(!text.includes('无自动拒绝时限'), '退役文案 countdown.none 不得出现');
  assert.ok(!text.includes('后自动拒绝'), '没有倒计时时不得渲染自动拒绝倒计时文案');
  assert.ok(!text.includes('dsafm_state_time'), '没有倒计时时不得残留时间槽位');
});

test('接管审批卡：首读失败不伪造卡片、只显示区域提示并重读；轮询失败保留旧卡、禁答并换用 stale 文案（design §12.5 失败处理）', async () => {
  resetHooks();
  const client = loadClient();
  let entries = [dockEntry()];
  let fail = false;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint !== 'approveForMe/pendingState') return { ok: true, value: {} };
      if (fail) return { ok: false };
      return { ok: true, value: { entries } };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  // 从未成功（首轮即失败）：不渲染卡片，只显示首读失败区域提示（不伪造状态）。
  fail = true;
  let tree = await renderDock(dock, props);
  assert.ok(!findByClass(tree, 'dsafm_dockcard'), '首读失败不伪造卡片');
  assert.match(JSON.stringify(tree), /暂时无法读取审批状态/, '首读失败区域提示在场');
  // 恢复成功：卡片出现、提示消失。
  fail = false;
  resetHooks();
  tree = await renderDock(dock, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '读取成功后渲染卡片');
  assert.ok(!JSON.stringify(tree).includes('暂时无法读取审批状态') && !JSON.stringify(tree).includes('未能刷新审批状态'), '成功读取时无失败提示');
  // 再失败：保留最后条目、stale 横幅换用刷新失败文案并禁答——不 resetHooks（真实 React 里组件实例记忆连续）。
  fail = true;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '轮询失败保留最后一次成功条目');
  assert.match(JSON.stringify(tree), /未能刷新审批状态/, 'stale 横幅在场（刷新失败文案）');
  assert.ok(!JSON.stringify(tree).includes('暂时无法读取审批状态'), '有旧卡时不误用首读失败文案');
  const answerButtons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(answerButtons.length > 0 && answerButtons.every((button) => button.props.disabled === true), 'stale 卡禁用作答按钮');
});

test('接管审批卡：pendingState 返回 status=failed 时保留最后一次条目并标旧，不显示成空', async () => {
  resetHooks();
  const client = loadClient();
  const first = dockEntry();
  let failed = false;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') {
        return failed
          ? { ok: true, value: { status: 'failed', entries: [], revision: 1, reason: 'runtime-unavailable' } }
          : { ok: true, value: { status: 'ok', entries: [first], revision: 1 } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '先取得条目');
  failed = true;
  tree = await renderDock(dock, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), 'failed 保留旧条目');
  assert.match(JSON.stringify(tree), /未能刷新审批状态/, '旧条目标为刷新失败/旧状态');
  const buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(buttons.length > 0 && buttons.every((button) => button.props.disabled === true), '旧条目不可作答');
});

test('接管审批卡：无待决条目或取不到会话 id 时渲染 null，且不发布待决交互', async () => {
  resetHooks();
  const client = loadClient();
  const published = [];
  const env = makeCtx({
    currentSession: '',
    uiSession: { registerPendingInteraction: () => (interaction) => { published.push(interaction); return () => {}; } },
    call: async () => ({ ok: true, value: { entries: [] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const tree = await renderDock(dock, { sessionId: '', t: (key) => key, ...dock.options.inject() });
  assert.equal(tree, null, '空会话 id 渲染 null');
  assert.deepEqual(published, [], '空会话 id 不发布待决交互');
});

test('接管审批卡：待决交互随条目在场发布、随清空撤除（precedence −1，design §12.5）', async () => {
  resetHooks();
  const client = loadClient();
  let entries = [dockEntry()];
  const published = [];
  const removed = [];
  let registeredPrecedence = null;
  const env = makeCtx({
    currentSession: 's1',
    uiSession: {
      registerPendingInteraction: (precedence) => {
        registeredPrecedence = precedence;
        return (interaction, delegate) => {
          published.push({ interaction, delegate });
          return () => removed.push(interaction);
        };
      },
    },
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries } };
      // 发送确认暂停恢复：侧栏可作答结论改经服务端 pendingSessions（活的实际登记）；替身按当前
      // 条目是否仍可作答回条目（waiting-human 有人工登记→可作答）。
      if (endpoint === 'approveForMe/pendingSessions') {
        return {
          ok: true,
          value: {
            status: 'ok',
            entries: (args?.sessionIds ?? []).map((id) => ({ sessionId: id, actionable: entries.length > 0, revision: 1 })),
          },
        };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '有条目时渲染卡片');
  // 发布域 precedence 恒 −1（低于宿主审批域 0 与问题域 1/2）：宿主投影同值时后注册域覆盖，
  // 插件域后装载，取 0 会顶掉同会话并存的宿主 PendingApproval，取 −1 让宿主审批/问题域恒胜出。
  // 交互对象携带会话限定 key（宿主按 key 域内去重、重复抛错）与 sessionId（宿主投影键）。
  assert.equal(registeredPrecedence?.(), -1, 'precedence 恒 -1');
  await tick();
  assert.ok(published.length >= 1, '条目在场期间发布待决交互');
  assert.equal(published[0].interaction.sessionId, 's1');
  assert.equal(published[0].interaction.key, 'dsh-approve-for-me-pending:s1', 'key 按会话限定（域内去重键）');
  // kind 用宿主白名单的 "approval"（侧栏待审批标记）：宿主会话列表只对 approval/plan-review/question
  // 投影「待审批」状态点与本地化标签；precedence −1 让宿主原生域并存时恒胜出。
  assert.equal(published[0].interaction.kind, 'approval', 'kind 为宿主白名单 approval（会话列表待审批提示）');
  assert.equal(typeof published[0].delegate, 'function');
  // 条目清空：卡片消失、服务端结论翻为不可作答、交互被撤除。不复位钩子——撤除必须来自
  // 条目清空后的同步/后台探询，而不是测试替身的卸载清理（否则断言恒真、覆盖不到目标路径）。
  entries = [];
  const cleared = await renderDock(dock, props);
  await tick();
  assert.equal(cleared, null, '条目清空后渲染 null');
  assert.ok(removed.length >= 1, '条目清空即撤除待决交互');
});

test('跨会话待决徽标（侧栏待审批标记）：切走会话状态点由后台探询维持，结算或读失败即撤，未确认不亮', async () => {
  resetHooks();
  const client = loadClient();
  // 按会话分派的待决条目：s1/s2 各有应答中条目；可控翻转（结算/读失败）。
  const entriesBySession = {
    s1: [dockEntry()],
    s2: [dockEntry({ approvalId: 'a2', callId: 'call_2' })],
  };
  const published = [];
  const removed = [];
  const env = makeCtx({
    currentSession: 's1',
    uiSession: {
      registerPendingInteraction: () => (interaction) => {
        published.push(interaction);
        return () => removed.push(interaction);
      },
    },
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') {
        const rows = entriesBySession[args?.sessionId];
        if (rows === 'fail') throw new Error('rpc down');
        return { ok: true, value: { entries: rows ?? [] } };
      }
      // 发送确认暂停恢复：侧栏可作答结论由服务端 pendingSessions 给出（活的实际登记）；替身按当前
      // 每会话条目是否仍可作答回结论，失败时抛错（未知不亮）。
      if (endpoint === 'approveForMe/pendingSessions') {
        const entries = [];
        for (const id of args?.sessionIds ?? []) {
          const rows = entriesBySession[id];
          if (rows === 'fail') throw new Error('rpc down');
          entries.push({ sessionId: id, actionable: Array.isArray(rows) && rows.length > 0, revision: 1 });
        }
        return { ok: true, value: { status: 'ok', entries } };
      }
      return { ok: true, value: {} };
    },
  });
  // 手动节拍（管理器 lazily 调 setInterval——桩必须在首次渲染前装好）＋可控时钟（探询到期
  // 判定读 Date.now）。
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realNow = Date.now;
  let clock = 1_700_000_000_000;
  const tickers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    tickers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  Date.now = () => clock;
  /** 触发一次后台节拍并推进探询 promise。 */
  const fireTick = async () => {
    for (const entry of tickers) if (entry.cleared !== true) entry.fn();
    await tick();
    await tick();
  };
  try {
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const propsOf = (sessionId) => ({ sessionId, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
    // ① 在场卡确认应答中 → s1 发布状态点。
    await renderDock(dock, propsOf('s1'));
    assert.ok(published.some((item) => item.key === 'dsh-approve-for-me-pending:s1'), '应答中条目在场的会话发布状态点');
    // ② 切走会话（s2 成为当前查看）：s1 卡卸载——状态点不随之消失（仍待决）。
    resetHooks();
    await renderDock(dock, propsOf('s2'));
    assert.ok(published.some((item) => item.key === 'dsh-approve-for-me-pending:s2'), '新会话的应答中条目同样发布');
    assert.ok(!removed.some((item) => item.key === 'dsh-approve-for-me-pending:s1'), '切走不是撤销——s1 状态点保持（侧栏待审批标记主诉）');
    // ③ 后台探询：s1 仍应答中 → 保持且不重复发布。
    clock += 2500;
    await fireTick();
    assert.equal(published.filter((item) => item.key === 'dsh-approve-for-me-pending:s1').length, 1, '后台确认不重复发布');
    assert.ok(!removed.some((item) => item.key === 'dsh-approve-for-me-pending:s1'), 's1 仍待决，状态点保持');
    // ④ s1 结算（条目清空）：后台探询撤下状态点；s2 在场卡持续同步不受影响。
    entriesBySession.s1 = [];
    clock += 2500;
    await fireTick();
    assert.ok(removed.some((item) => item.key === 'dsh-approve-for-me-pending:s1'), '结算后后台探询撤下 s1 状态点');
    assert.ok(!removed.some((item) => item.key === 'dsh-approve-for-me-pending:s2'), 's2 状态点不受 s1 结算影响');
    // ⑤ 读失败（stale）＝未确认：在场卡同步 stale 即撤（H7-6 不亮未知状态）。
    resetHooks();
    entriesBySession.s2 = 'fail';
    // 先成功一次发布，再翻转失败触发 stale。
    entriesBySession.s2 = [dockEntry({ approvalId: 'a2', callId: 'call_2' })];
    await renderDock(dock, propsOf('s2'));
    entriesBySession.s2 = 'fail';
    resetHooks();
    const staleTree = await renderDock(dock, propsOf('s2'));
    assert.ok(staleTree !== null, 'stale 卡保留最后条目（既有语义）');
    assert.ok(removed.some((item) => item.key === 'dsh-approve-for-me-pending:s2'), '读失败＝未确认即撤状态点（不亮未知状态）');
    // ⑥ 恢复成功 → 重新发布（撤不是终局；②首次发布、⑥恢复后重建各一次；stale 期间不亮）。
    entriesBySession.s2 = [dockEntry({ approvalId: 'a2', callId: 'call_2' })];
    resetHooks();
    await renderDock(dock, propsOf('s2'));
    await tick();
    assert.equal(published.filter((item) => item.key === 'dsh-approve-for-me-pending:s2').length, 2, '恢复确认后重新发布状态点');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    Date.now = realNow;
  }
});

/**
 * 侧栏徽标用例共用环境（ISS-607）：可控时钟＋手动节拍；会话列表（`ids` 全部为侧栏会话）；按会话分派的待决
 * 条目（`entriesBySession`，'fail'＝读失败）；`pendingSessions` 替身按 `actionable`（Set 或 `(id) => boolean|'fail'`）
 * 给结论，超过 `maxBatch` 即像服务端一样拒绝整批，并记录每批请求的会话数。`events` 按发生顺序记录发布／撤销。
 * @returns {Promise<object>} 环境；用例须在 finally 调用 `restore()` 还原全局定时器与时钟。
 */
async function mountBadgeEnv({ ids, entriesBySession = {}, actionable = new Set(), revisionOf = () => 1, maxBatch = 64, currentSession, uiSession, duplicateRowFor = '' } = {}) {
  const events = [];
  const batches = [];
  const verdictOf = typeof actionable === 'function' ? actionable : (id) => (actionable.has(id) ? true : false);
  const byId = Object.fromEntries(ids.map((id) => [id, { id, running: false }]));
  const publish = (interaction) => {
    events.push({ type: 'publish', key: interaction.key, interaction });
    return () => events.push({ type: 'remove', key: interaction.key, interaction });
  };
  const env = makeCtx({
    currentSession,
    sessionList: { phase: 'ready', ids, byId },
    uiSession: uiSession ?? { registerPendingInteraction: () => publish },
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') {
        const rows = entriesBySession[args?.sessionId];
        if (rows === 'fail') throw new Error('rpc down');
        return { ok: true, value: { entries: rows ?? [] } };
      }
      if (endpoint === 'approveForMe/pendingSessions') {
        const requested = args?.sessionIds ?? [];
        batches.push(requested);
        if (requested.length > maxBatch) throw new Error('approve-for-me: pendingSessions requires 1..64 session ids');
        const rows = [];
        for (const id of requested) {
          const verdict = verdictOf(id);
          if (verdict === 'fail') throw new Error('rpc down');
          rows.push({ sessionId: id, actionable: verdict === true, revision: revisionOf(id) });
        }
        if (duplicateRowFor !== '' && requested.includes(duplicateRowFor)) rows.push({ sessionId: duplicateRowFor, actionable: false, revision: revisionOf(duplicateRowFor) });
        return { ok: true, value: { status: 'ok', entries: rows } };
      }
      return { ok: true, value: {} };
    },
  });
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realNow = Date.now;
  let clock = 1_700_000_000_000;
  const tickers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    tickers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  Date.now = () => clock;
  resetHooks();
  const client = loadClient();
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const propsOf = (sessionId) => ({ sessionId, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
  return {
    env,
    events,
    batches,
    dock,
    propsOf,
    entriesBySession,
    /** 触发一次后台节拍（先推进时钟，使被跟踪会话全部到期）并推进 promise。 */
    fireTick: async (advanceMs = 2500) => {
      clock += advanceMs;
      for (const entry of tickers) if (entry.cleared !== true) entry.fn();
      await tick();
      await tick();
      await tick();
    },
    /** 某会话最近一次事件。 */
    lastEventOf: (sessionId) => events.filter((event) => event.key === `dsh-approve-for-me-pending:${sessionId}`).at(-1)?.type ?? null,
    countOf: (sessionId, type) => events.filter((event) => event.key === `dsh-approve-for-me-pending:${sessionId}` && event.type === type).length,
    restore: () => {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      Date.now = realNow;
    },
  };
}

test('ISS-607 侧栏待审批标记不以前台访问为前提：未打开的会话新建待答即点亮；两会话切换互不影响；最后一项结束即撤', async () => {
  const actionable = new Set(['s3']);
  const h = await mountBadgeEnv({
    ids: ['s1', 's2', 's3'],
    currentSession: 's1',
    entriesBySession: { s1: [], s2: [dockEntry({ approvalId: 'a2', callId: 'call_2' })], s3: [dockEntry({ approvalId: 'a3', callId: 'call_3' })] },
    actionable,
  });
  try {
    // ① s3 从未打开：列表跟踪即进入后台确认，首次探询点亮 s3；s1／s2 无待答不亮。
    await h.fireTick();
    assert.equal(h.lastEventOf('s3'), 'publish', '未打开的会话有待答即点亮');
    assert.equal(h.lastEventOf('s1'), null, '无待答的会话不亮');
    assert.equal(h.lastEventOf('s2'), null, '无待答的会话不亮');
    // 当前查看 s1（无条目）不改变结论。
    await renderDock(h.dock, h.propsOf('s1'));
    assert.equal(h.lastEventOf('s3'), 'publish', '查看其他会话不撤 s3');
    assert.equal(h.lastEventOf('s1'), null, '在场卡无条目不点亮当前会话');
    // ② 切到 s2：在场卡确认点亮 s2；s3 保持、不被重复发布。
    actionable.add('s2');
    resetHooks();
    await renderDock(h.dock, h.propsOf('s2'));
    assert.equal(h.lastEventOf('s2'), 'publish', '切到有待答的会话即点亮');
    assert.equal(h.lastEventOf('s3'), 'publish', '切换会话不撤 s3');
    assert.equal(h.countOf('s3', 'publish'), 1, '切换会话不重复发布 s3');
    // ③ s2 最后一项结束：在场卡同步向服务端确认 → 撤下 s2；s3 不受影响。
    h.entriesBySession.s2 = [];
    actionable.delete('s2');
    resetHooks();
    await renderDock(h.dock, h.propsOf('s2'));
    assert.equal(h.lastEventOf('s2'), 'remove', '最后一项结束即撤下 s2');
    assert.equal(h.lastEventOf('s3'), 'publish', 's2 结束不影响 s3');
    // ④ s3 的申请结算（用户从未打开 s3）：后台探询撤下 s3。
    actionable.delete('s3');
    await h.fireTick();
    assert.equal(h.lastEventOf('s3'), 'remove', '未打开会话的申请结算后由后台探询撤下');
  } finally {
    h.restore();
  }
});

test('ISS-607 多批查询：侧栏会话超过 64 个时按 64 分批并在合并时去重，不再被服务端整批拒绝；某批读失败只撤该批', async () => {
  const ids = Array.from({ length: 70 }, (_, index) => `s${index + 1}`);
  const actionable = new Set(['s3', 's70']);
  const h = await mountBadgeEnv({ ids, actionable, duplicateRowFor: 's70' });
  try {
    // ① 70 个会话：64＋6 两批，单批不超 64；两批的待答会话都点亮，重复行合并后只发布一次。
    await h.fireTick();
    assert.deepEqual(h.batches.map((batch) => batch.length).sort((a, b) => a - b), [6, 64], '70 个会话分两批（64＋6）');
    assert.equal(h.batches.flat().length, 70, '请求无重复');
    assert.equal(new Set(h.batches.flat()).size, 70, '每个会话恰在一批');
    assert.equal(h.lastEventOf('s3'), 'publish', '第一批的待答会话点亮');
    assert.equal(h.lastEventOf('s70'), 'publish', '第二批的待答会话点亮（重复行合并取首条结论）');
    assert.equal(h.countOf('s70', 'publish'), 1, '合并去重后同一会话只发布一次');
    assert.equal(h.events.filter((event) => event.type === 'publish').length, 2, '只有两个待答会话被发布');
  } finally {
    h.restore();
  }
  // ② 某批读失败：只有该批会话按未知不亮，其余批照常确认。
  resetHooks();
  const partial = await mountBadgeEnv({ ids, actionable: (id) => (id === 's70' ? 'fail' : id === 's3') });
  try {
    await partial.fireTick();
    assert.equal(partial.batches.length, 2, '两批都已发出');
    assert.equal(partial.lastEventOf('s3'), 'publish', '读成功的那批照常点亮');
    assert.equal(partial.lastEventOf('s70'), null, '读失败的那批不亮');
    assert.equal(partial.lastEventOf('s65'), null, '读失败那批的其余会话同样不亮');
  } finally {
    partial.restore();
  }
});

test('ISS-607 失读恢复且修订不变：后台读失败撤标后，同一修订号的成功读取重新点亮（不靠旧状态保持点亮）', async () => {
  let mode = 'ok';
  const h = await mountBadgeEnv({
    ids: ['s1'],
    currentSession: 's1',
    entriesBySession: { s1: [dockEntry()] },
    revisionOf: () => 7,
    actionable: () => (mode === 'ok' ? true : 'fail'),
  });
  try {
    await renderDock(h.dock, h.propsOf('s1'));
    assert.equal(h.lastEventOf('s1'), 'publish', '在场确认点亮');
    // 读失败：撤下（未知不亮），不用旧状态保持。
    mode = 'fail';
    await h.fireTick();
    assert.equal(h.lastEventOf('s1'), 'remove', '读失败即撤');
    // 恢复：服务端修订号仍是 7、结论仍是可作答——状态点必须重建。
    mode = 'ok';
    await h.fireTick();
    assert.equal(h.lastEventOf('s1'), 'publish', '恢复后同一修订号也重新点亮');
    assert.equal(h.countOf('s1', 'publish'), 2, '重建一次发布');
    // 再读成功且状态已在场：不重复发布。
    await h.fireTick();
    assert.equal(h.countOf('s1', 'publish'), 2, '状态点已在场时不重复发布');
  } finally {
    h.restore();
  }
});

test('ISS-607 宿主原生问题并存：插件状态点按 precedence −1 发布、不覆盖宿主原生审批／问题；插件项结算只撤插件项', async () => {
  // 模拟宿主 uiSession 的按会话合并（rc.5 实码语义）：同会话多条交互取 precedence 最高者投影。
  const domains = new Map();
  let pluginPrecedence = null;
  const uiSession = {
    registerPendingInteraction: (precedenceOf) => (interaction) => {
      const precedence = precedenceOf(interaction);
      if (precedence === -1) pluginPrecedence = precedence;
      const values = domains.get(precedence) ?? new Map();
      domains.set(precedence, values);
      values.set(interaction.sessionId, interaction);
      return () => values.delete(interaction.sessionId);
    },
  };
  const actionable = new Set(['s1']);
  const h = await mountBadgeEnv({ ids: ['s1'], currentSession: 's1', entriesBySession: { s1: [dockEntry()] }, actionable, uiSession });
  const projectionOf = (sessionId) => [...domains.entries()]
    .filter(([, values]) => values.has(sessionId))
    .sort((a, b) => b[0] - a[0])[0]?.[1].get(sessionId);
  try {
    await renderDock(h.dock, h.propsOf('s1'));
    assert.equal(pluginPrecedence, -1, '插件域 precedence 为 −1');
    const ours = domains.get(-1)?.get('s1');
    assert.equal(ours?.kind, 'approval', 'kind 用宿主白名单的 approval');
    assert.equal(ours?.sessionId, 's1', '按会话寻址');
    assert.equal(ours?.key, 'dsh-approve-for-me-pending:s1', 'key 按会话限定');
    // 宿主原生问题（precedence 1）并存：投影取宿主项；插件项仍登记，不覆盖宿主项也不被宿主项替换。
    const nativePublish = uiSession.registerPendingInteraction(() => 1);
    const native = { kind: 'question', key: 'host:question:s1', sessionId: 's1' };
    const removeNative = nativePublish(native, async () => {});
    assert.equal(projectionOf('s1'), native, '宿主原生问题并存时投影为宿主项');
    assert.ok(domains.get(-1).has('s1'), '插件状态点仍登记');
    // 插件申请结算：只撤插件项，宿主问题不受影响。
    actionable.delete('s1');
    await h.fireTick();
    assert.equal(domains.get(-1).has('s1'), false, '插件项已撤');
    assert.equal(projectionOf('s1'), native, '宿主问题不受插件项结算影响');
    // 宿主问题撤除后插件又出现待答：投影回到插件项。
    actionable.add('s1');
    await h.fireTick();
    removeNative();
    assert.equal(projectionOf('s1')?.key, 'dsh-approve-for-me-pending:s1', '宿主项撤除后插件项可投影');
  } finally {
    h.restore();
  }
});

/** 故障定位用例共用：按语言取真实字典渲染接管卡（返回树与 JSON 文本）。 */
async function renderDockDict(env, sessionId, lang = 'zh') {
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const dicts = env.dictionaries[0].dicts;
  const props = { sessionId, t: (key) => dicts[lang][key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  return { tree, text: JSON.stringify(tree), props };
}

/** 故障定位用例共用：挂插件，待决条目由 `entries` 给出，`openSettings` 记录定位请求。 */
function mountLimitDock({ entries, snapshot } = {}) {
  const client = loadClient();
  const opened = [];
  const env = makeCtx({
    currentSession: 's1',
    snapshot,
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { status: 'ok', entries: entries ?? [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const originalInject = dock.options.inject;
  dock.options.inject = () => ({ ...originalInject(), openSettings: (fieldId) => opened.push(fieldId) });
  return { env, opened };
}

test('ISS-606 接管卡故障定位事实：插件字段按 copy-card 渲染本次限制／当时上限／本次用量／上限来源并给「查看「{field}」设置」入口；来源未知如实写', async () => {
  const limit = { category: 'review-timeout', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 60000, unit: 'ms', source: 'unknown', usage: 60000, usageUnit: 'ms', missing: [] };
  const conclusion = { risk: null, authorization: null, rationale: null, riskSource: 'not-provided', authorizationSource: 'not-provided', rationaleSource: 'not-provided', policyLoaded: false };
  const { env, opened } = mountLimitDock({ entries: [dockEntry({ cause: 'timeout', reason: '', limit, conclusion })] });
  let rendered = await renderDockDict(env, 's1');
  assert.ok(rendered.text.includes('本次限制：单次审查时限'), '本次限制：{field} 用自然字段名，不露内部键');
  assert.ok(rendered.text.includes('当时生效的上限：60 秒'), '当时生效的上限：{limit}，超时值用秒');
  assert.ok(rendered.text.includes('本次用量：60 秒'), '本次用量：{usage}，超时值用秒');
  assert.ok(rendered.text.includes('上限来源未知。'), 'source=unknown 写「上限来源未知。」');
  for (const absent of ['上限来源：', '未记录当时的上限', '本次用量未知', '此限制由模型服务决定', '当前无法打开插件设置', '设置可查看，但此处不能修改']) {
    assert.equal(rendered.text.includes(absent), false, `不应出现：${absent}`);
  }
  // 不推断危险等级、不补造原因：conclusion 没有给出风险／授权／理由，卡片不写「风险」「危险」。
  for (const absent of ['风险', '危险', '授权']) assert.equal(rendered.text.includes(absent), false, `不推断：${absent}`);
  const locate = findByClass(rendered.tree, 'dsafm_limit_locate');
  assert.equal(locate.props.children, '查看「单次审查时限」设置', '原位操作入口按定稿句');
  locate.props.onClick();
  assert.deepEqual(opened, ['reviewer.timeoutMs'], '点击即打开设置并定位到该字段，不保存、不重试');
  rendered = await renderDockDict(env, 's1', 'en');
  for (const expected of ['Limit for this request: Review time limit', 'Limit in effect: 60 seconds', 'Usage for this request: 60 seconds', 'The limit source is unknown.']) {
    assert.ok(rendered.text.includes(expected), `en：${expected}`);
  }
  assert.equal(findByClass(rendered.tree, 'dsafm_limit_locate').props.children, 'View the “Review time limit” setting', 'en 原位操作入口');
  // 有 fieldRow 时优先用该行名称，不再把机器字段键名摆给用户。
  const row = mountLimitDock({ entries: [dockEntry({ cause: 'queue-timeout', reason: '', limit: { category: 'queue-timeout', field: 'concurrency.queueTimeoutMs', fieldRow: 'zai/glm-5.3', adjustable: 'plugin', value: 5000, unit: 'ms', source: 'unknown', usage: 5000, usageUnit: 'ms', missing: [] } })] });
  rendered = await renderDockDict(row.env, 's1');
  assert.ok(rendered.text.includes('本次限制：zai/glm-5.3'), 'fieldRow 作为自然字段名');
});

test('卡片辅助名称使用完整 callId：长调用标识不截断，不做省略号', async () => {
  const longCallId = `call_${'0123456789abcdef'.repeat(12)}`;
  const { env } = mountLimitDock({ entries: [dockEntry({ callId: longCallId, toolName: 'pwsh' })] });
  const rendered = await renderDockDict(env, 's1');
  assert.ok(rendered.text.includes(`pwsh · ${longCallId}：等待审批`), 'aria 卡名含完整工具名与 callId');
});

test('ISS-606 接管卡故障定位事实：上限／用量缺失按 missing 选句，不补 0、不猜', async () => {
  const limit = { category: 'queue-timeout', field: 'concurrency.queueTimeoutMs', adjustable: 'plugin', value: null, unit: 'ms', source: 'unknown', usage: null, usageUnit: 'ms', missing: ['limit', 'usage'] };
  const { env } = mountLimitDock({ entries: [dockEntry({ cause: 'queue-timeout', reason: '', limit })] });
  let rendered = await renderDockDict(env, 's1');
  assert.ok(rendered.text.includes('本次限制：concurrency.queueTimeoutMs'), '字段仍写');
  assert.ok(rendered.text.includes('未记录当时的上限。'), 'missing 含 limit');
  assert.ok(rendered.text.includes('本次用量未知。'), 'missing 含 usage');
  assert.ok(rendered.text.includes('上限来源未知。'), '来源未知如实写');
  for (const absent of ['当时生效的上限：', '本次用量：', '0 毫秒']) assert.equal(rendered.text.includes(absent), false, `不补造：${absent}`);
  rendered = await renderDockDict(env, 's1', 'en');
  for (const expected of ['The limit in effect was not recorded.', 'Usage for this request is unknown.']) assert.ok(rendered.text.includes(expected), `en：${expected}`);
  // 只缺上限：用量照常带值。
  const partial = mountLimitDock({ entries: [dockEntry({ cause: 'queue-full', reason: '', limit: { category: 'queue-full', field: 'concurrency.queueMax', adjustable: 'plugin', value: null, unit: 'count', source: 'unknown', usage: 3, usageUnit: 'count', missing: ['limit'] } })] });
  rendered = await renderDockDict(partial.env, 's1');
  assert.ok(rendered.text.includes('本次用量：3') && !rendered.text.includes('本次用量：3 个'), '计数单位无后缀');
  assert.ok(rendered.text.includes('未记录当时的上限。') && !rendered.text.includes('本次用量未知'), '只缺上限时不写用量未知');
});

test('ISS-606 接管卡原位操作：服务侧限制不显示可调入口；只读页改写为只读说明；无可打开入口如实说明；无事实不渲染', async () => {
  // ① 服务侧限制（模型窗口／供应商等待）：只说明不能在插件中修改，不给「查看设置」。
  const service = mountLimitDock({ entries: [dockEntry({ cause: 'error', reason: '', limit: { category: 'model-capacity-wait', field: null, adjustable: 'service', value: 128000, unit: 'tokens', source: null, usage: 130000, usageUnit: 'tokens', missing: [] } })] });
  let rendered = await renderDockDict(service.env, 's1');
  assert.ok(rendered.text.includes('当时生效的上限：128000 token') && rendered.text.includes('本次用量：130000 token'), '服务侧上限与用量照常显示（单位随值，token 按 §6.4.2 单位行）');
  assert.ok(rendered.text.includes('此限制由模型服务决定，不能在插件中修改。'), '服务侧句');
  assert.equal(findByClass(rendered.tree, 'dsafm_limit_locate'), undefined, '服务侧限制没有可调入口');
  for (const absent of ['上限来源', '查看「', '当前无法打开插件设置']) assert.equal(rendered.text.includes(absent), false, `不应出现：${absent}`);
  rendered = await renderDockDict(service.env, 's1', 'en');
  assert.ok(rendered.text.includes('The model service sets this limit. It cannot be changed in the plugin.'), 'en 服务侧句');
  assert.ok(rendered.text.includes('Limit in effect: 128000 tokens') && rendered.text.includes('Usage for this request: 130000 tokens'), 'en 上限与用量带 tokens 单位');
  assert.equal(rendered.text.includes('View the'), false, 'en 也没有可调入口');
  // ② 只读页（非回环地址）：可定位字段改写为只读说明，不渲染入口。
  const readonly = mountLimitDock({
    entries: [dockEntry({ cause: 'timeout', reason: '', limit: { category: 'review-timeout', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 60000, unit: 'ms', source: 'unknown', usage: 60000, usageUnit: 'ms', missing: [] } })],
    snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: false },
  });
  rendered = await renderDockDict(readonly.env, 's1');
  assert.ok(rendered.text.includes('设置可查看，但此处不能修改。'), '只读说明');
  assert.equal(findByClass(rendered.tree, 'dsafm_limit_locate'), undefined, '只读页不渲染入口');
  assert.deepEqual(readonly.opened, [], '没有点击也没有打开');
  rendered = await renderDockDict(readonly.env, 's1', 'en');
  assert.ok(rendered.text.includes('You can view the setting but cannot change it here.'), 'en 只读说明');
  // ③ 无可打开入口（普通故障，没有可定位字段）：如实说明，不推荐调参。
  const none = mountLimitDock({ entries: [dockEntry({ cause: 'error', reason: '', limit: { category: 'internal-error', field: null, adjustable: 'none', value: null, unit: null, source: null, usage: null, usageUnit: null, missing: ['limit', 'usage'] } })] });
  rendered = await renderDockDict(none.env, 's1');
  assert.ok(rendered.text.includes('当前无法打开插件设置。'), '无入口句');
  assert.ok(rendered.text.includes('未记录当时的上限。') && rendered.text.includes('本次用量未知。'), '缺失项照常');
  assert.equal(findByClass(rendered.tree, 'dsafm_limit_locate'), undefined, '无入口');
  // ④ 无事实：adjustable=none 且无字段／值／用量／缺失项，或 limit 为 null——整块不渲染，不暗示可调限制。
  for (const limit of [{ category: 'review-failed', field: null, adjustable: 'none', value: null, unit: null, source: null, usage: null, usageUnit: null, missing: [] }, null, undefined]) {
    const quiet = mountLimitDock({ entries: [dockEntry({ cause: 'error', reason: '', limit })] });
    rendered = await renderDockDict(quiet.env, 's1');
    assert.equal(findAllByClass(rendered.tree, 'dsafm_limit').length, 0, `limit=${JSON.stringify(limit)} 不渲染事实块`);
    assert.equal(rendered.text.includes('当前无法打开插件设置'), false, '无事实时也不写无入口句');
  }
});

test('ISS-513 卡片结论分行：风险等级与授权程度按服务端 conclusion 分行，缺值与不可信来源省略，limit 定位照常', async () => {
  // ① 两项都实报且来源可信：各占一行，等级按 §6.4.5 第 570 行本地化；deny 理由走定稿句。
  const both = mountLimitDock({ entries: [dockEntry({
    cause: 'deny',
    reason: '删除系统目录',
    conclusion: { risk: 'high', authorization: 'low', riskSource: 'model', authorizationSource: 'model' },
    limit: { category: 'review-failed', field: null, adjustable: 'none', value: null, unit: null, source: null, usage: null, usageUnit: null, missing: [] },
  })] });
  let rendered = await renderDockDict(both.env, 's1');
  assert.ok(rendered.text.includes('风险等级：高'), '实报风险等级成行');
  assert.ok(rendered.text.includes('授权程度：低'), '实报授权程度成行');
  assert.ok(rendered.text.includes('模型未允许这项操作。理由：删除系统目录。'), '拒绝理由仍按定稿句显示');
  const pills = findAllByClass(rendered.tree, 'dsafm_pill');
  assert.equal(pills.length, 2, '两项等级各一枚胶囊');
  assert.equal(pills[0].props.children, '风险等级：高');
  assert.equal(pills[1].props.children, '授权程度：低');
  assert.equal(findAllByClass(rendered.tree, 'dsafm_conclusion').length, 0, '只有等级事实时不额外渲染结论块');
  rendered = await renderDockDict(both.env, 's1', 'en');
  assert.ok(rendered.text.includes('Risk level: High') && rendered.text.includes('Authorization level: Low'), '英文按 §6.4.5 英文等级名');
  // ② 缺值／来源不可信：整行省略，不补「未知」也不从结论倒推。
  for (const conclusion of [
    { risk: null, authorization: null, riskSource: 'not-provided', authorizationSource: 'not-provided' },
    { risk: 'high', riskSource: 'not-provided', authorization: 'low', authorizationSource: 'invalid' },
    null,
  ]) {
    const quiet = mountLimitDock({ entries: [dockEntry({ cause: 'deny', reason: 'r', conclusion })] });
    rendered = await renderDockDict(quiet.env, 's1');
    assert.equal(findAllByClass(rendered.tree, 'dsafm_pill').some((node) => /风险等级|授权程度|Risk level|Authorization level/u.test(flatText(node))), false, `conclusion=${JSON.stringify(conclusion)} 不渲染等级胶囊`);
    assert.ok(!rendered.text.includes('风险等级') && !rendered.text.includes('授权程度'), '缺值不写等级句');
  }
  // ③ 目录外的协议等级按原值作数据，不冒充已知枚举。
  const odd = mountLimitDock({ entries: [dockEntry({ cause: 'deny', reason: 'r', conclusion: { risk: 'severe', riskSource: 'model' } })] });
  rendered = await renderDockDict(odd.env, 's1');
  assert.ok(rendered.text.includes('风险等级：severe'), '未知协议等级按原值显示');
  // ④ conclusion 与 limit 同时在场时互不吞掉：limit 的字段／上限／入口照常渲染。
  const withLimit = mountLimitDock({ entries: [dockEntry({
    cause: 'deny',
    reason: 'r',
    conclusion: { risk: 'critical', riskSource: 'model' },
    limit: { category: 'review-failed', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 60000, unit: 'ms', source: 'unknown', usage: 60000, usageUnit: 'ms', missing: [] },
  })] });
  rendered = await renderDockDict(withLimit.env, 's1');
  assert.ok(rendered.text.includes('风险等级：严重'));
  assert.ok(rendered.text.includes('本次限制：单次审查时限') && rendered.text.includes('当时生效的上限：60 秒'), 'limit 定位块不被结论块替代');
  assert.ok(findByClass(rendered.tree, 'dsafm_limit_locate'), '原位操作入口照常');
});

test('ISS-513 卡片结论分行：旧服务端结构化缺项与续核位置按旧字段回读，无字段省略', async () => {
  // 需求 §6.4.4 第 542 行「仍需核对：{fact}」与 §6.4.7 第 611 行「可从{source}继续核对。」：
  // 只读服务端 conclusion.unverifiedFact／continueFrom；角色和来源都按服务端结构化值取词。
  const withGap = mountLimitDock({ entries: [dockEntry({
    cause: 'error',
    reason: '',
    conclusion: {
      unverifiedFact: [
        { role: 'session-material', kind: 'source-unreadable', sourceRole: 'parent', sessionId: 's0', detail: 'EACCES' },
        { role: 'pending-input', kind: 'pending-input-unreadable', sourceRole: 'mystery', sessionId: 's1' },
      ],
      continueFrom: [{ sessionId: 's0', sourceRole: 'parent', fromSeq: 7, toSeq: 9 }],
    },
  })] });
  let rendered = await renderDockDict(withGap.env, 's1');
  assert.ok(rendered.text.includes('仍需核对：'), '缺事实行按定稿句显示');
  assert.ok(rendered.text.includes('父会话 s0 在审查材料固定后新增的会话材料'), '已知来源角色带会话标识');
  assert.ok(rendered.text.includes('会话 s1 已接收但尚未处理的输入'), '未知来源角色退回通用「会话」，不冒充父会话');
  assert.ok(rendered.text.includes('可从父会话 s0 事件序号 7 起继续核对。'), '续核位置带来源与会话事件序号');
  rendered = await renderDockDict(withGap.env, 's1', 'en');
  assert.ok(rendered.text.includes('Still to be checked:'), '英文缺事实行');
  assert.ok(rendered.text.includes('new session material in the parent session s0 since the review material was captured'), '英文已知来源');
  assert.ok(rendered.text.includes('accepted input awaiting processing in the session s1'), '英文未知来源退回通用来源');
  assert.ok(rendered.text.includes('You can continue checking the parent session s0 from event number 7.'), '英文续核行');
  // 点名核对缺项：服务端带 permissionTarget 时显示需求 §6.4.5 第 623 行原句，不落成通用审查材料；
  // 已核实的撤销（conclusion.revoked）显示撤销原因，即使旧服务端还带着缺项也不写「仍需核对」。
  const permissionFact = mountLimitDock({ entries: [dockEntry({
    cause: 'authorization',
    reason: '',
    conclusion: { unverifiedFact: [{ role: 'other', kind: 'unclassified', permissionTarget: true }] },
  })] });
  rendered = await renderDockDict(permissionFact.env, 's1');
  assert.ok(rendered.text.includes('仍需核对：已有授权是否覆盖本次权限变更'), '未核实的点名缺项用第 623 行原句');
  rendered = await renderDockDict(permissionFact.env, 's1', 'en');
  assert.ok(rendered.text.includes('Still to be checked: whether the existing authorization covers this permission change'), '英文点名缺项句');
  const permission = mountLimitDock({ entries: [dockEntry({
    cause: 'authorization',
    reason: '用户已禁止或撤销本次权限变更，不要执行这项操作。',
    conclusion: { revoked: true, unverifiedFact: [{ role: 'other', kind: 'unclassified', permissionTarget: true }] },
  })] });
  rendered = await renderDockDict(permission.env, 's1');
  assert.equal(rendered.text.includes('仍需核对'), false, '已核实的撤销不显示仍需核对');
  assert.ok(rendered.text.split('用户已禁止或撤销本次权限变更').length - 1 >= 2, '状态行与结论行都显示撤销原因');
  // 旧服务端用工具名代填的 scope 不能盖过撤销原因。
  const legacyRevoked = mountLimitDock({ entries: [dockEntry({
    cause: 'authorization',
    reason: '用户已禁止或撤销本次权限变更，不要执行这项操作。',
    conclusion: { revoked: true, scope: '本次操作（pwsh，请求 workspace-write）' },
  })] });
  rendered = await renderDockDict(legacyRevoked.env, 's1');
  assert.ok(rendered.text.includes('用户已禁止或撤销本次权限变更'), '撤销原因优先于旧 scope');
  assert.equal(rendered.text.includes('授权没有覆盖：本次操作'), false, '不用工具名代填的范围冒充授权不覆盖');
  rendered = await renderDockDict(permission.env, 's1', 'en');
  assert.equal(rendered.text.includes('Still to be checked:'), false, '英文卡片同样不显示缺项行');
  // 没有缺项字段：不渲染「仍需核对」，已有风险／授权行照常。
  const quiet = mountLimitDock({ entries: [dockEntry({ cause: 'deny', reason: 'r', conclusion: { risk: 'high', riskSource: 'model' } })] });
  rendered = await renderDockDict(quiet.env, 's1');
  assert.ok(rendered.text.includes('风险等级：高'));
  for (const absent of ['仍需核对', '继续核对']) assert.equal(rendered.text.includes(absent), false, `无缺项不补造：${absent}`);
  // 空数组与非法项也不补造；未知 role 用通用说明，不猜成具体来源类别。
  const odd = mountLimitDock({ entries: [dockEntry({ cause: 'error', reason: '', conclusion: { unverifiedFact: [{ role: 'mystery', kind: 'unknown', sourceRole: 'mystery' }], continueFrom: [{ sessionId: '', fromSeq: -1 }] } })] });
  rendered = await renderDockDict(odd.env, 's1');
  assert.ok(rendered.text.includes('复核本次结论所需的审查材料'), '未知 role 用通用缺项说明');
  assert.equal(rendered.text.includes('继续核对'), false, '没有合格续核位置时不写继续句');
  for (const conclusion of [{ unverifiedFact: [], continueFrom: [] }, {}]) {
    const empty = mountLimitDock({ entries: [dockEntry({ cause: 'error', reason: '', conclusion })] });
    rendered = await renderDockDict(empty.env, 's1');
    assert.equal(findAllByClass(rendered.tree, 'dsafm_conclusion').length, 0, `空缺项=${JSON.stringify(conclusion)} 不渲染结论块`);
  }
});

test('模型拒绝转人工卡片：按 missingScope／unverifiedFact／rationale 选句，缺字段不代填（design §5.2/§7.2/§10.4）', async () => {
  const scopeCase = mountLimitDock({ entries: [dockEntry({
    cause: 'deny', reason: '模型理由', conclusion: { missingScope: '对 D:/Q/proj 授予完全控制', rationale: '模型理由', risk: 'high', authorization: 'low', riskSource: 'model', authorizationSource: 'model' },
  })] });
  let rendered = await renderDockDict(scopeCase.env, 's1');
  assert.ok(rendered.text.includes('授权没有覆盖：对 D:/Q/proj 授予完全控制'), 'missingScope 显示为授权没有覆盖原因行');
  assert.ok(!rendered.text.includes('模型指出风险：模型理由'), '有 missingScope 时不改用理由句');
  assert.ok(rendered.text.includes('风险等级：高') && rendered.text.includes('授权程度：低'), '结论等级行照常显示');
  const factCase = mountLimitDock({ entries: [dockEntry({
    cause: 'deny', reason: '模型理由', conclusion: { unverifiedFact: '已有授权是否覆盖本次权限变更', rationale: '模型理由' },
  })] });
  rendered = await renderDockDict(factCase.env, 's1');
  assert.ok(rendered.text.includes('仍需核对：已有授权是否覆盖本次权限变更'), 'unverifiedFact 字符串显示为结论行');
  assert.ok(!rendered.text.includes('模型指出风险：'), '有 unverifiedFact 时原因行不用理由句');
  rendered = await renderDockDict(factCase.env, 's1', 'en');
  assert.ok(rendered.text.includes('Still to be checked: 已有授权是否覆盖本次权限变更'), '英文界面用英文标签，模型数据不翻译');
  const riskCase = mountLimitDock({ entries: [dockEntry({
    cause: 'deny', reason: '模型理由', conclusion: { rationale: '删除系统目录', riskSource: 'model', authorizationSource: 'model' },
  })] });
  rendered = await renderDockDict(riskCase.env, 's1');
  assert.ok(rendered.text.includes('模型指出风险：删除系统目录'), '两字段都缺时用模型理由句');
  assert.ok(!rendered.text.includes('授权没有覆盖：') && !rendered.text.includes('仍需核对：'), '不代填范围或事实');
  const missingReason = mountLimitDock({ entries: [dockEntry({ cause: 'deny', reason: '', conclusion: null })] });
  rendered = await renderDockDict(missingReason.env, 's1');
  assert.ok(rendered.text.includes('模型未允许这项操作，但没有说明原因。'), '没有理由时如实说明');
  // 旧待决原因 authorization 仍可按旧字段回读。
  const legacy = mountLimitDock({ entries: [dockEntry({
    cause: 'authorization', reason: '', conclusion: { scope: '旧范围' },
  })] });
  rendered = await renderDockDict(legacy.env, 's1');
  assert.ok(rendered.text.includes('授权没有覆盖：旧范围'), '旧 permission-target 待决原因仍按旧字段回读');
});

test('ISS-606 记录详情：已结束记录按当时 limit 事实显示字段／上限／用量／来源并给「查看设置」入口；失败码不显示', async () => {
  resetHooks();
  const client = loadClient();
  const limit = { category: 'review-timeout', field: 'reviewer.timeoutMs', adjustable: 'plugin', value: 60000, unit: 'ms', source: 'unknown', usage: 60000, usageUnit: 'ms', missing: [] };
  const row = traceRow({ approvalId: 'apLimit', callId: 'call_limit', toolName: 'pwsh-limit', finalOutcome: 'rejected', decisionSource: 'timeout', failureCategory: 'review-timeout' });
  const opened = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: traceDetail({ ...row, limit, failureCode: 'review-timeout', capture: 'summary' }) } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const originalInject = view.options.inject;
  const injected = originalInject();
  assert.equal(typeof injected.openSettings, 'function', '真实 inject 暴露设置定位入口');
  assert.equal(typeof injected.settingsWritable, 'function', '真实 inject 暴露设置可写判定');
  const dicts = env.dictionaries[0].dicts;
  const props = { t: (key) => dicts.zh[key] ?? key, ...injected, openSettings: (fieldId) => opened.push(fieldId) };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(view.component, props);
  const text = JSON.stringify(tree);
  for (const expected of ['本次限制：单次审查时限', '当时生效的上限：60 秒', '本次用量：60 秒', '上限来源未知。']) {
    assert.ok(text.includes(expected), `详情应含：${expected}`);
  }
  assert.ok(!text.includes('失败代码'), '失败码不显示（design §10.5：没有它的标签）');
  assert.ok(!text.includes('review-timeout'), '限制定位块与详情头不显示内部失败码');
  const techTree = await openDrawer(view, props, 'drawer.tech');
  assert.equal(techValueOf(techTree, techLabelOf(LAST_DICTS.zh, 'detail.failureCategory')), '模型审查超时', '失败类别只用标签，不附内部代码');
  assert.equal(techValueOf(techTree, techLabelOf(LAST_DICTS.zh, 'detail.failureCode')), 'review-timeout', '故障码原值只在技术标识抽屉');
  const locate = findByClass(tree, 'dsafm_limit_locate');
  assert.equal(locate.props.children, '查看「单次审查时限」设置', '已结束记录同样能定位到设置字段');
  locate.props.onClick();
  assert.deepEqual(opened, ['reviewer.timeoutMs'], '打开设置并定位，不自动保存或重试');
});

test('ISS-606「查看「{field}」设置」定位：设置页挂载时取走请求并展开所在组、定位到字段；只展开聚焦不保存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ call: async () => ({ ok: true, value: {} }) });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  // 经插件级登记：接管卡／记录详情调 inject().openSettings(field)，再由设置页 inject().takeLocateField() 取走。
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  dock.options.inject().openSettings('concurrency.max');
  assert.equal(env.writes.length, 0, '登记定位请求不写配置');
  const dicts = env.dictionaries[0].dicts;
  const tree = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() });
  const groupHead = findAllByClass(tree, 'dsafm_group_head').find((node) => node.props['aria-controls'] === 'dsafm-group-concurrency');
  assert.ok(groupHead, '并发与模型规则组在场');
  assert.equal(groupHead.props['aria-expanded'], true, '所在组已展开');
  assert.equal(card.options.inject().takeLocateField(), null, '请求一次性取走');
  assert.equal(env.writes.length, 0, '定位不触发保存');
  // 核心设置字段（审查时限）在默认展开的组内，定位不需要额外开组，也不报错。
  hookIndex = 0;
  findAllByClass(render(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() }), 'dsafm_group_head').find((node) => node.props['aria-controls'] === 'dsafm-group-concurrency').props.onClick();
  dock.options.inject().openSettings('reviewer.timeoutMs');
  const tree2 = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() });
  const coreHead = findAllByClass(tree2, 'dsafm_group_head').find((node) => node.props['aria-controls'] === 'dsafm-group-core');
  assert.equal(coreHead.props['aria-expanded'], true, '核心设置保持展开');
  assert.equal(findAllByClass(tree2, 'dsafm_group_head').find((node) => node.props['aria-controls'] === 'dsafm-group-concurrency').props['aria-expanded'], false, '定位核心设置字段不会展开并发组');
  assert.ok(findAllByClass(tree2, 'dsafm_field').some((node) => node.props.id === 'approve-for-me-field-reviewer-timeoutMs'), '审查时限字段在场并可聚焦');
});

test('接管审批卡：按钮点击与键盘应答（Enter=允许一次、Esc=拒绝），RPC 按 approvalId 寻址', async () => {
  resetHooks();
  const client = loadClient();
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry()] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  const cardOf = (current) => findByClass(current, 'dsafm_dockcard');
  // 键盘寻址回归防护（真实 DOM 语义）：渲染属性必须是 data-entry-key（与 React key 同源
  // 的投递唯一键）——DOM 把属性名规范化为全小写，dataset 按 camelCase↔短横线映射读取，
  // 写 data-entryKey 会规范成 data-entrykey，dataset.entryKey（映射自 data-entry-key）
  // 读不到，真实页面键盘永不命中。data-call-id 仅作展示关联保留。
  const cardProps = cardOf(tree).props;
  assert.equal(cardProps['data-entry-key'], 'a:a1', '卡片渲染属性键为 data-entry-key（entryStateKey）');
  assert.equal(cardProps['data-call-id'], 'call_1', 'data-call-id 保留作展示关联');
  assert.equal('data-entryKey' in cardProps, false, '不得写 data-entryKey（dataset.entryKey 读不到）');
  // 键盘事件目标：位于卡片内部的元素——closest('.dsafm_dockcard') 命中卡片、closest('button') 不命中。
  // 假卡片的 dataset 从渲染属性 data-entry-key 构造（模拟 DOM 属性→dataset 规范化链）。
  const dockTarget = (tag = 'DIV') => ({
    tagName: tag,
    closest: (selector) => (selector === '.dsafm_dockcard' ? { dataset: { entryKey: cardProps['data-entry-key'] } } : null),
  });
  const fire = (current, event) => cardOf(current).props.onKeyDown({ preventDefault() {}, stopPropagation() {}, target: dockTarget('DIV'), ...event });
  // 键盘纪律（design §12.5，与宿主面板一致）：输入类目标不触发；Enter 且目标在按钮上不触发
  // （交给按钮自身）；修饰键、输入法合成态、按住重复、其他键都不触发。
  fire(tree, { key: 'Enter', target: { tagName: 'INPUT' } });
  fire(tree, { key: 'Enter', target: { tagName: 'TEXTAREA' } });
  fire(tree, { key: 'Enter', target: { tagName: 'BUTTON' } });
  fire(tree, { key: 'Escape', target: { isContentEditable: true } });
  fire(tree, { key: 'Enter', target: { tagName: 'DIV' }, ctrlKey: true });
  fire(tree, { key: 'Enter', target: { tagName: 'DIV' }, isComposing: true });
  fire(tree, { key: 'Enter', target: { tagName: 'DIV' }, repeat: true });
  fire(tree, { key: 'Tab', target: { tagName: 'DIV' } });
  // 目标不在任何接管卡内（closest 未命中）也不触发。
  fire(tree, { key: 'Enter', target: { tagName: 'DIV', closest: () => null } });
  await tick();
  assert.deepEqual(answers, [], '守卫命中（输入类/按钮 Enter/修饰键/合成态/repeat/其他键/卡外目标）都不提交');
  // 干净 Enter＝允许一次：RPC 按 {sessionId, approvalId} 寻址（design §12.5）。
  fire(tree, { key: 'Enter' });
  await tick();
  assert.deepEqual(answers, [{ sessionId: 's1', approvalId: 'a1', outcome: 'allowed-once' }], 'Enter＝允许一次');
  // answered 后按钮禁用：重渲染取新闭包，Esc 不再提交。
  hookIndex = 0;
  tree = render(dock.component, props);
  const buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.equal(buttons.length, 2, '两个应答按钮应在场');
  assert.ok(buttons.every((button) => button.props.disabled === true), '已应答后两个按钮都禁用');
  fire(tree, { key: 'Escape', target: { tagName: 'DIV' } });
  await tick();
  assert.equal(answers.length, 1, '已应答后 Esc 不再提交');
});

test('接管审批卡：应答失败显示可恢复的提交失败并保持可重试；迟到 no-pending 视为已结束且不再接受应答', async () => {
  resetHooks();
  const client = loadClient();
  let answerResult = { ok: false };
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return answerResult;
      }
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry()] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  // 点「拒绝」按钮（buttons 的第一个实体按钮）。
  const rejectButton = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '拒绝');
  assert.ok(rejectButton, '「拒绝」按钮应在场');
  rejectButton.props.onClick();
  await tick();
  assert.equal(answers.length, 1, '点击提交一次');
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.match(flatText(tree), /答复未能提交。请先确认申请仍待答，再重试。/, 'RPC 失败显示可恢复的提交失败句');
  assert.ok(!flatText(tree).includes(DOCK_TEXT['dock.ended']), '提交失败不推断审批已结束');
  // 失败后按钮可重试：再点「允许一次」时 RPC 已恢复为 ok:true + no-pending（条目已被
  // 他路结算的迟到形态）——迟到答复不再接受，卡片显示已结束。
  answerResult = { ok: true, value: { status: 'no-pending' } };
  const allowButton = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '允许一次');
  assert.ok(allowButton, '「允许一次」按钮应在场');
  allowButton.props.onClick();
  await tick();
  assert.equal(answers.length, 2, '失败后可重试');
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(!flatText(tree).includes(DOCK_TEXT['dock.answerFailed']), '迟到 no-pending 不显示提交失败句');
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.ended']), '迟到 no-pending 显示「这次审批已结束。」');
  const remaining = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.equal(remaining.length, 0, '已证结束不接受应答');
  // 键盘路径同样被结束守卫挡住。
  const card = findByClass(tree, 'dsafm_dockcard');
  const target = { tagName: 'DIV', closest: (selector) => (selector === '.dsafm_dockcard' ? { dataset: { entryKey: card.props['data-entry-key'] } } : null) };
  card.props.onKeyDown({ key: 'Enter', target, preventDefault() {}, stopPropagation() {} });
  await tick();
  assert.equal(answers.length, 2, '迟到点击后键盘不再派发应答');
});

test('接管审批卡：answerable=false 的条目只展示不渲染应答按钮，键盘也不派发（design §12.5）', async () => {
  resetHooks();
  const client = loadClient();
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { status: 'ok', entries: [dockEntry({ answerable: false })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  const buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.equal(buttons.length, 0, 'answerable=false 时不渲染应答按钮（不伪造可答状态）');
  // 键盘路径同样被 input 的 answerable 守卫挡住（构造卡内目标事件）。
  const card = findByClass(tree, 'dsafm_dockcard');
  const target = { tagName: 'DIV', closest: (selector) => (selector === '.dsafm_dockcard' ? { dataset: { entryKey: card.props['data-entry-key'] } } : null) };
  card.props.onKeyDown({ key: 'Enter', target, preventDefault() {}, stopPropagation() {} });
  await tick();
  assert.deepEqual(answers, [], '不可作答条目不派发 answerPending');
});

test('接管审批卡：not-answerable 显示「这次申请已不能作答。」并停用按钮；failed 显示可恢复的提交失败', async () => {
  resetHooks();
  const client = loadClient();
  let result = { ok: true, value: { status: 'not-answerable' } };
  let approvalId = 'a1';
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return result;
      }
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { status: 'ok', entries: [dockEntry({ approvalId, callId: `call_${approvalId}` })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const actionButtons = (current) => findAllNodes(current, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  const allowOf = (current) => actionButtons(current).find((button) => flatText(button) === '允许一次');
  let tree = await renderDock(dock, props);
  allowOf(tree).props.onClick();
  await tick();
  assert.equal(answers.length, 1);
  hookIndex = 0;
  tree = render(dock.component, props);
  const invalidText = flatText(tree);
  assert.ok(invalidText.includes(DOCK_TEXT['dock.answerInvalid']), 'not-answerable 显示「这次申请已不能作答。」');
  assert.equal(invalidText.includes(DOCK_TEXT['dock.answerFailed']), false, 'not-answerable 不混用可恢复的提交失败句');
  assert.equal(actionButtons(tree).length, 0, '已失效的答复不再保留可答按钮');
  // 换一条新申请：failed（bridge 在运行时缺席时的业务状态）显示可恢复的提交失败并可重试。
  approvalId = 'a2';
  result = { ok: true, value: { status: 'failed', reason: 'runtime-unavailable' } };
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  allowOf(tree).props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.answerFailed']), 'failed 显示「答复未能提交。请先确认申请仍待答，再重试。」');
  assert.equal(allowOf(tree).props.disabled, false, 'failed 后按钮回到可重试');
});

test('ISS-635 服务端确认同一张卡恢复可答后，短时「不能作答」被清除并恢复按钮', async () => {
  resetHooks();
  const client = loadClient();
  let answerable = true;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/answerPending') {
        answerable = false;
        return { ok: true, value: { status: 'not-answerable' } };
      }
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { status: 'ok', entries: [dockEntry({ approvalId: 'a1', callId: 'call_a1', ...(answerable === false ? { answerable: false } : {}) })] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const allowOf = (tree) => findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn')).find((button) => flatText(button) === '允许一次');
  let tree = await renderDock(dock, props);
  allowOf(tree).props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(allowOf(tree), undefined, '服务端判 not-answerable 后按钮先隐藏');
  answerable = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(allowOf(tree) !== undefined, '轮询确认 answerable 后按钮恢复，不永久锁死');
});

test('接管审批卡：approvalId 空串（无法寻址）不渲染应答按钮，只展示', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ approvalId: '' })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const tree = await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
  const buttons = findAllNodes(tree, (node) => node.type === 'button').map(flatText);
  assert.ok(!buttons.includes('拒绝') && !buttons.includes('允许一次'), '无法寻址时不渲染应答按钮（不伪造可应答状态）');
  assert.match(JSON.stringify(tree), /需要你决定 · 自动审批未放行/, '状态行照常展示');
});

test('接管审批卡：多条目逐卡渲染，展开与应答按条目互不串扰（design §12.5）', async () => {
  resetHooks();
  const client = loadClient();
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { entries: [dockEntry({ callId: 'call_1', approvalId: 'a1', command: 'rm -rf /tmp/one' }), dockEntry({ callId: 'call_2', approvalId: 'a2', command: `${'pwsh -File long-step.ps1 --target workspace\n'.repeat(6)}` })] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  // 测量注入按内容区分：多行长命令溢出、单行短命令放得下。
  const props = { sessionId: 's1', measureCommandOverflow: (text) => text.includes('long-step'), t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  const cards = findAllByClass(tree, 'dsafm_dockcard');
  assert.equal(cards.length, 2, '两条待决条目渲染两张卡');
  // 展开键只配给放不下的长命令：短命令常驻展开键点击无可见变化，是噪音。
  const buttonsOfCard = (card) => findAllNodes(card, (node) => node.type === 'button');
  assert.ok(!buttonsOfCard(cards[0]).some((button) => flatText(button) === '展开'), '短命令卡不渲染展开键');
  // 各自展开互不影响：展开第二张，第一张保持限高形态。
  const expandSecond = buttonsOfCard(cards[1]).find((button) => flatText(button) === '展开');
  assert.ok(expandSecond, '第二张卡的展开按钮在场');
  expandSecond.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const after = findAllByClass(tree, 'dsafm_dockcard');
  assert.ok(String(findByClass(after[1], 'dsafm_dock_cmd').props.className).includes('dsafm_dock_cmd_open'), '第二张卡进入展开形态');
  assert.ok(!String(findByClass(after[0], 'dsafm_dock_cmd').props.className).includes('dsafm_dock_cmd_open'), '第一张卡不受影响');
  // 应答按各自的 approvalId 寻址：答第二张不动第一张。
  const allowSecond = findAllNodes(after[1], (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn')).find((button) => flatText(button) === '允许一次');
  allowSecond.props.onClick();
  await tick();
  assert.deepEqual(answers, [{ sessionId: 's1', approvalId: 'a2', outcome: 'allowed-once' }], '应答按第二张卡的 approvalId 寻址');
  hookIndex = 0;
  tree = render(dock.component, props);
  const afterAnswer = findAllByClass(tree, 'dsafm_dockcard');
  const buttonsOf = (card) => findAllNodes(card, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(buttonsOf(afterAnswer[1]).every((button) => button.props.disabled === true), '已应答的第二张卡按钮禁用');
  assert.ok(buttonsOf(afterAnswer[0]).every((button) => button.props.disabled === false), '第一张卡仍可应答（本地状态按条目隔离，entryStateKey 键为投递唯一）');
});

test('接管审批卡：条目清场后同 callId 再登记（再投递），残留应答状态不锁死新条目（design §5.1）', async () => {
  resetHooks();
  const client = loadClient();
  let approvalId = 'a1';
  let present = true;
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { entries: present ? [dockEntry({ approvalId })] : [] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  // 第一轮：应答并确认按钮禁用。
  let tree = await renderDock(dock, props);
  let buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  buttons.find((button) => flatText(button) === '拒绝').props.onClick();
  await tick();
  assert.deepEqual(answers, [{ sessionId: 's1', approvalId: 'a1', outcome: 'rejected' }]);
  // 条目离场（结算清场）再以新 approvalId 回到同 callId：清理效果必须把旧 answered 状态带走。
  present = false;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  present = true;
  approvalId = 'a2';
  tree = await renderDock(dock, props);
  buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(buttons.length === 2 && buttons.every((button) => button.props.disabled === false), '再投递的新条目按钮必须可用（不残留第一轮的已应答态）');
  buttons.find((button) => flatText(button) === '允许一次').props.onClick();
  await tick();
  assert.deepEqual(answers[1], { sessionId: 's1', approvalId: 'a2', outcome: 'allowed-once' }, '第二轮可按新 approvalId 应答');
});

test('接管审批卡：再投递快于轮询间隔（未观察到条目离场）也不被残留已应答态锁死（design §5.1）', async () => {
  resetHooks();
  const client = loadClient();
  // 无 entries=[] 中间态：approvalId a1→a2 直接换（「结算清理→再登记」整个落在两次轮询之间）。
  let approvalId = 'a1';
  const answers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ approvalId })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  // 第一轮：应答（answered 状态入表）。
  let tree = await renderDock(dock, props);
  let buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  buttons.find((button) => flatText(button) === '拒绝').props.onClick();
  await tick();
  assert.deepEqual(answers, [{ sessionId: 's1', approvalId: 'a1', outcome: 'rejected' }]);
  // 第二轮：同 callId、新 approvalId，客户端从未见过条目消失——状态键按投递唯一（a:a1→a:a2），
  // 旧 answered 键天然不指向新条目。
  approvalId = 'a2';
  tree = await renderDock(dock, props);
  buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(buttons.length === 2 && buttons.every((button) => button.props.disabled === false), '新投递条目按钮可用（无离场观察也解锁）');
  buttons.find((button) => flatText(button) === '允许一次').props.onClick();
  await tick();
  assert.deepEqual(answers[1], { sessionId: 's1', approvalId: 'a2', outcome: 'allowed-once' }, '可按新 approvalId 应答');
});

test('接管审批卡：长命令默认限高可展开，展开后换用展开类（design §12.5 实测溢出）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ command: `node tools/build.mjs --release ${'stable-channel '.repeat(20)}` })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  // 测试替身无 DOM：经 props.measureCommandOverflow 注入测量（design §12.5 测量顺序的
  // 第二级），返回真实溢出。
  const props = { sessionId: 's1', measureCommandOverflow: () => true, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  let cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(cmd, '命令块在场');
  assert.ok(!String(cmd.props.className).includes('dsafm_dock_cmd_open'), '默认限高形态');
  assert.equal(cmd.props.id, 'dsafm_cmd_a:a1', '命令块携带开合关联 id');
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '展开按钮在场（实测溢出才出现）');
  assert.equal(expand.props['aria-expanded'], false, '展开键 aria-expanded 初始为 false');
  assert.equal(expand.props['aria-controls'], 'dsafm_cmd_a:a1', '展开键关联命令块 id');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(String(cmd.props.className).includes('dsafm_dock_cmd_open'), '展开后换用展开类');
  const collapse = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '收起');
  assert.ok(collapse, '收起按钮在场（展开态常驻）');
  assert.equal(collapse.props['aria-expanded'], true, '收起键 aria-expanded 为 true');
});

test('接管审批卡：短命令不渲染展开键——折叠态放得下时常驻键点击无可见变化', async () => {
  resetHooks();
  const client = loadClient();
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ command: 'npm test' })] } };
      if (endpoint === 'approveForMe/pendingCommand') calls.push(endpoint);
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  const cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(cmd, '命令块在场且折叠态完整显示短命令');
  const buttons = findAllNodes(tree, (node) => node.type === 'button');
  assert.ok(!buttons.some((button) => flatText(button) === '展开' || flatText(button) === '收起'), '折叠上限内不渲染展开／收起键');
  assert.deepEqual(calls, [], '短命令未取全文');
});

test('接管审批卡：无法确认放得下时保守渲染展开键（design §12.5 测量缺位不是放得下）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ command: 'npm test' })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  // 不注入 measureCommandOverflow 且无 DOM 节点：未确认匹配——按放不下处理，保留展开入口。
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '未确认放得下时仍渲染展开键（保守方向，不锁内容）');
});

test('接管审批卡：展开按摘要经 pendingCommand 取全文并缓存，收起恢复预览，刷新保留展开且不重复取（design §10.1、§10.4）', async () => {
  resetHooks();
  const client = loadClient();
  const full = `pwsh -File long-step.ps1 ${'--target workspace '.repeat(40)}`;
  const preview = `${full.slice(0, 40)}…`;
  const digest = pendingEntry({ command: full }).commandDigest;
  const commandCalls = [];
  const answerCalls = [];
  let failPoll = false;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') {
        if (failPoll) throw new Error('poll down');
        return { ok: true, value: { entries: [dockEntry({ command: preview, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      }
      if (endpoint === 'approveForMe/pendingCommand') {
        commandCalls.push(args);
        return { ok: true, value: { status: 'ok', approvalId: args?.approvalId, command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') } };
      }
      if (endpoint === 'approveForMe/answerPending') answerCalls.push(args);
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  // 预览被服务端按 2048 字节截断（commandBytes 大于预览字节）：即使当前宽度测得放得下也要提供展开。
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '折叠态显示预览');
  let expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '服务端截断预览时提供展开');
  expand.props.onClick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '展开态显示取回的完整文本，不把预览当全文');
  assert.ok(String(findByClass(tree, 'dsafm_dock_cmd').props.className).includes('dsafm_dock_cmd_open'), '展开形态');
  assert.deepEqual(commandCalls, [{ sessionId: 's1', approvalId: 'a1' }], '按会话与审批取全文');
  // 收起恢复预览；缓存保留，再次展开直接复用全文，不再请求。
  let collapse = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '收起');
  collapse.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '收起恢复预览');
  expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '再次展开复用缓存全文');
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '轮询刷新后仍展开并显示全文');
  assert.equal(commandCalls.length, 1, '同一摘要只取一次全文');
  assert.deepEqual(answerCalls, [], '展开、取全文与收起都不触发审批应答');
  const buttons = findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(buttons.length === 2 && buttons.every((button) => button.props.disabled === false), '展开不改变按钮可用状态');
  // 审批已结算但卡片仍显示（刷新失败保留旧内容）时，已取得的全文继续可用，不显示「全文不再可取」。
  failPoll = true;
  await tick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '结算后仍显示的卡片保留已取得全文');
  assert.ok(!JSON.stringify(tree).includes(DOCK_TEXT['dock.commandEnded']), '已有全文时不显示已结束提示');
});

test('接管审批卡：取全文失败显示「未能读取全文，当前显示的是预览。」并保留预览；重新读取全文成功后恢复全文（design §10.4）', async () => {
  resetHooks();
  const client = loadClient();
  const full = `${'Get-ChildItem -Recurse '.repeat(120)}| Measure-Object`;
  const preview = `${full.slice(0, 60)}…`;
  const digest = pendingEntry({ command: full }).commandDigest;
  const commandCalls = [];
  const answerCalls = [];
  let attempt = 0;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { entries: [dockEntry({ command: preview, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      }
      if (endpoint === 'approveForMe/pendingCommand') {
        commandCalls.push(args);
        attempt += 1;
        if (attempt === 1) throw new Error('rpc down');
        // 第二次：摘要不一致（同 approvalId 换了动作）——客户端必须拒绝把别的文本当全文。
        if (attempt === 2) return { ok: true, value: { status: 'ok', approvalId: args?.approvalId, command: 'other action', commandDigest: 'sha256:0000000000000000:12', commandBytes: 12 } };
        return { ok: true, value: { status: 'ok', approvalId: args?.approvalId, command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') } };
      }
      if (endpoint === 'approveForMe/answerPending') answerCalls.push(args);
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const actionButtons = (current) => findAllNodes(current, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  let tree = await renderDock(dock, props);
  let expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  expand.props.onClick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const failedText = flatText(tree);
  assert.match(failedText, /未能读取全文，当前显示的是预览。/, '读取失败用定稿句，不冒充完整动作');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '失败时保留预览');
  assert.ok(failedText.includes('重新读取全文'), '读取失败提供「重新读取全文」');
  assert.equal(failedText.includes(DOCK_TEXT['dock.commandUnavailable']), false, '传输失败不写成「暂时无法取得」');
  assert.equal(failedText.includes(DOCK_TEXT['dock.commandEnded']), false, '取全文失败不推断结束');
  // 已核对仍待答：可答按钮恢复；但不自动重取失败摘要。
  assert.equal(commandCalls.length, 1);
  assert.equal(actionButtons(tree).length, 2, '核实仍待答后恢复应答按钮');
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(commandCalls.length, 1, '失败摘要不随轮询重复取');
  // 「重新读取全文」＝用户显式重试；第二次返回的摘要不一致，仍按读取失败处理，不显示别的动作文本。
  const reload = () => findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '重新读取全文');
  reload().props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(commandCalls.length, 2);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '摘要不一致时保留预览');
  assert.match(flatText(tree), /未能读取全文/, '摘要不一致按取全文失败处理');
  assert.ok(!flatText(tree).includes('other action'), '不把摘要不一致的文本当全文');
  assert.ok(reload(), '再次失败仍保留重试入口');
  // 第三次重试成功。
  reload().props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '重试取到完整文本');
  assert.equal(commandCalls.length, 3);
  assert.ok(!flatText(tree).includes('未能读取全文'), '成功后清除读取失败句');
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.commandPreview']), false, '取得全文后标「关联命令」而非「命令预览」');
  assert.ok(flatText(tree).includes('关联命令'), '取得全文后恢复「关联命令」标签');
  assert.equal(actionButtons(tree).length, 2, '重试成功不改变按钮可用状态');
  assert.deepEqual(answerCalls, [], '展开与取全文不触发审批应答');
});

test('接管审批卡 §10.4：not-found 不证明结束——先显示「暂时无法取得…」并保留可答按钮；独立核实待决集合不含本审批后才写终态并停用按钮', async () => {
  resetHooks();
  const client = loadClient();
  const full = `${'Remove-Item -Recurse '.repeat(150)}C:\\probe`;
  const preview = `${full.slice(0, 50)}…`;
  const digest = pendingEntry({ command: full }).commandDigest;
  let present = true;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { entries: present ? [dockEntry({ command: preview, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] : [] } };
      }
      if (endpoint === 'approveForMe/pendingCommand') {
        // 只表示此次取不到全文：可能是不存在、属于其他会话、已超保留期或没有可展示文本。
        return { ok: true, value: { status: 'not-found', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'not-found' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const actionButtons = (current) => findAllNodes(current, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  let tree = await renderDock(dock, props);
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  expand.props.onClick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const unavailableText = flatText(tree);
  assert.ok(unavailableText.includes(DOCK_TEXT['dock.commandUnavailable']), 'not-found 初次显示「暂时无法取得这次申请的全文。」');
  assert.equal(unavailableText.includes(DOCK_TEXT['dock.commandEnded']), false, '未证结束不写已结束');
  assert.equal(unavailableText.includes(DOCK_TEXT['dock.ended']), false, '状态行不写已结束');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '暂不可取时保留预览，不冒充全文');
  assert.ok(findAllNodes(tree, (node) => node.type === 'button').some((button) => flatText(button) === '重新读取全文'), '暂不可取提供「重新读取全文」');
  // 独立核实同一会话待决集合仍含本审批：仍待答，保留可答按钮。
  assert.equal(actionButtons(tree).length, 2, '独立核实仍待答后保留应答按钮');
  // 等本轮轮询结算完再改快照，避免在飞响应把尚未确证的离场当作结束。
  await tick();
  // 核实待决集合不含本审批：这时才确证结束，全文问题转为终态句、按钮消失。
  present = false;
  findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '重新读取全文').props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const endedText = flatText(tree);
  assert.ok(endedText.includes(DOCK_TEXT['dock.commandEnded']), '确证结束后显示「这次审批已结束，全文已不可用。」');
  assert.ok(endedText.includes(DOCK_TEXT['dock.ended']), '状态行显示「这次审批已结束。」');
  assert.equal(endedText.includes(DOCK_TEXT['dock.commandUnavailable']), false, '已证结束不再显示暂不可取句（不混用）');
  assert.equal(actionButtons(tree).length, 0, '已证结束不接受应答');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button').some((button) => flatText(button) === '重新读取全文'), false, '终态不再提供重新读取');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '') === 'dsafm_helpbtn').length, 0, '终态不再提供停止入口');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '结束提示旁仍保留预览');
  // 下一次轮询条目离场即移除卡片。
  await tick();
  hookIndex = 0;
  const cleared = render(dock.component, props);
  assert.equal(cleared, null, '条目离场后卡片移除');
});

test('接管审批卡 §10.4：run_code 程序体只有预览时标「命令预览」，展开显示「正在读取全文…」，取得全文后恢复「程序内容」', async () => {
  resetHooks();
  const client = loadClient();
  const full = `import os\n${'print("step")\n'.repeat(80)}`;
  const preview = `${full.slice(0, 40)}…`;
  const digest = pendingEntry({ command: full }).commandDigest;
  const deferredCommand = deferred();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ toolName: 'run_code', actionKind: 'program', command: preview, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      if (endpoint === 'approveForMe/pendingCommand') return deferredCommand.promise;
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.commandPreview']), '程序体只有预览时标「命令预览」');
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '长程序体仍提供展开');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.commandLoading']), '读取期间显示「正在读取全文…」');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, preview, '读取期间不冒充全文');
  deferredCommand.resolve({ ok: true, value: { status: 'ok', approvalId: 'a1', command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') } });
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '取得 run_code 完整程序体');
  assert.ok(flatText(tree).includes('程序内容'), '取得全文后标「程序内容」');
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.commandLoading']), false, '加载完成后不再显示读取中');
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.commandPreview']), false, '取得全文后不再标「命令预览」');
});

test('旧宿主缺 actionKind 时按工具名还原：run_code 仍标「程序内容」，不漂成「关联命令」（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ toolName: 'run_code', actionKind: undefined, command: 'print(1)' })] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  const text = flatText(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.action.program']), 'run_code 无 actionKind 仍标「程序内容」');
  assert.equal(text.includes(DOCK_TEXT['dock.command']), false, '不漂成「关联命令」');
  assert.ok(text.includes('print(1)'), '程序内容照常显示');
});

test('操作参数标签、摘要进文本块、展开发 pendingCommand；空摘要仍可展开；读取失败用不可用句', async () => {
  const full = '{\n  "file_path": "D:\\\\tmp\\\\x.json",\n  "sandbox_permissions": "danger-full-access"\n}';
  const summary = 'file_path=D:\\tmp\\x.json\nsandbox_permissions=danger-full-access';
  const digest = `sha256:0123456789abcdef:${Buffer.byteLength(full, 'utf8')}`;
  const mount = async (entry, commandReply) => {
    resetHooks();
    const client = loadClient();
    const calls = [];
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { status: 'ok', revision: 1, entries: [entry] } };
        if (endpoint === 'approveForMe/pendingCommand') {
          calls.push(args);
          return commandReply();
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((item) => item.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    return { tree: await renderDock(dock, props), calls, dock, props };
  };
  const expandButtonOf = (tree) => findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === DOCK_TEXT['dock.expand']);
  const entryOf = (command) => pendingEntry({ toolName: 'write', actionKind: 'arguments', command, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') });

  // 有摘要：标签为「操作参数」，摘要进 <pre>，无「命令预览」/缺失句；展开请求全文并显示全文与「收起」。
  const withSummary = await mount(entryOf(summary), () => ({ ok: true, value: { status: 'ok', approvalId: 'a1', command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') } }));
  let tree = withSummary.tree;
  let text = flatText(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.action.arguments']), '标签显示「操作参数」');
  assert.ok(text.includes('write'), '标签行可见工具名');
  assert.ok(text.includes(summary), '摘要作为文本块内容显示');
  assert.equal(text.includes(DOCK_TEXT['dock.command']), false, 'arguments 不标「关联命令」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandPreview']), false, 'arguments 不标「命令预览」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandMissing']), false, '有摘要时不显示缺失句');
  const pre = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(pre, '摘要渲染进 <pre> 文本块');
  assert.equal(pre.props.children, summary, '文本块内容是摘要');
  const expand = expandButtonOf(tree);
  assert.ok(expand, 'arguments 提供「展开」');
  assert.equal(expand.props['aria-expanded'], false, '展开前 aria-expanded=false');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(withSummary.dock.component, withSummary.props);
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(withSummary.dock.component, withSummary.props);
  text = flatText(tree);
  assert.equal(withSummary.calls.length, 1, '点展开恰好请求一次 pendingCommand');
  assert.equal(withSummary.calls[0].approvalId, 'a1', '按 approvalId 请求全文');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '取得全文后替换摘要');
  assert.ok(text.includes(DOCK_TEXT['dock.collapse']), '展开后显示「收起」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandLoading']), false, '加载完成后不再显示读取中');

  // 空摘要：没有 <pre> 但仍有「展开」，展开后取得全文并显示文本块。
  const empty = await mount(entryOf(''), () => ({ ok: true, value: { status: 'ok', approvalId: 'a1', command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') } }));
  tree = empty.tree;
  assert.equal(findByClass(tree, 'dsafm_dock_cmd'), undefined, '空摘要不渲染文本块');
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.action.arguments']), '空摘要仍标「操作参数」');
  const emptyExpand = expandButtonOf(tree);
  assert.ok(emptyExpand, '空摘要仍有「展开」');
  emptyExpand.props.onClick();
  hookIndex = 0;
  tree = render(empty.dock.component, empty.props);
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(empty.dock.component, empty.props);
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '空摘要展开后显示全文');

  // 读取失败（空摘要）：保留「操作参数」，用 arguments 的不可用句，不冒充关联命令读取失败。
  const failed = await mount(entryOf(''), () => ({ ok: true, value: { status: 'failed', approvalId: 'a1' } }));
  tree = failed.tree;
  expandButtonOf(tree).props.onClick();
  hookIndex = 0;
  tree = render(failed.dock.component, failed.props);
  await tick();
  await tick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(failed.dock.component, failed.props);
  text = flatText(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.commandUnavailable']), '读取失败显示「暂时无法取得这次申请的全文。」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandReadFailed']), false, 'arguments 不用命令读取失败句');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd'), undefined, '失败时不补造文本块');
  assert.ok(text.includes(DOCK_TEXT['dock.reloadFull']), '失败后提供「重新读取全文」');
});

test('接管审批卡：完整 command/program 仅因宽度放不下而展开，不请求全文、不误标预览', async () => {
  resetHooks();
  const client = loadClient();
  const full = 'Get-Content ./a-very-long-file-name-that-does-not-fit.txt';
  const digest = pendingEntry({ command: full }).commandDigest;
  let pendingCommandCalls = 0;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') {
        return { ok: true, value: { entries: [dockEntry({ toolName: 'run_code', actionKind: 'program', command: full, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      }
      if (endpoint === 'approveForMe/pendingCommand') {
        pendingCommandCalls += 1;
        return { ok: false, error: { message: 'must not be called for complete text' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => true, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.action.program']), '完整程序体仍标「程序内容」');
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.commandPreview']), false, '视觉溢出不得标成「命令预览」');
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '视觉放不下时仍有展开入口');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(pendingCommandCalls, 0, '全文已完整取得，展开只是显示，不发 pendingCommand');
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.commandLoading']), false, '不进入读取中');
  assert.equal(findByClass(tree, 'dsafm_dock_cmd').props.children, full, '展开后显示已取得的完整程序体');
});

test('接管审批卡 §10.4：服务端 not-found 原因 no-command-text 显示「此操作没有可显示的命令文本。」，不写成读取失败或结束', async () => {
  resetHooks();
  const client = loadClient();
  const full = 'Get-Content ./missing.txt';
  const digest = pendingEntry({ command: full }).commandDigest;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries: [dockEntry({ command: `${full.slice(0, 8)}…`, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      if (endpoint === 'approveForMe/pendingCommand') return { ok: true, value: { status: 'not-found', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'no-command-text' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开').props.onClick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const text = flatText(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.commandMissing']), '无文本用「此操作没有可显示的命令文本。」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandReadFailed']), false, '无文本不是读取失败');
  assert.equal(text.includes(DOCK_TEXT['dock.commandUnavailable']), false, '无文本不是暂不可取');
  assert.equal(text.includes(DOCK_TEXT['dock.commandEnded']), false, '无文本不推断结束');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button').some((button) => flatText(button) === '重新读取全文'), false, '无文本不提供重新读取');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn')).length, 2, '条目仍可答时保留应答按钮');
});

test('接管审批卡 §10.4：全文与待决状态都读不到时不写结束、不保留可答按钮，重连并确认仍可答后恢复', async () => {
  resetHooks();
  const client = loadClient();
  const full = `${'Write-Output "probe" '.repeat(60)}`;
  const preview = `${full.slice(0, 40)}…`;
  const digest = pendingEntry({ command: full }).commandDigest;
  let down = false;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') {
        if (down) throw new Error('rpc down');
        return { ok: true, value: { entries: [dockEntry({ command: preview, commandDigest: digest, commandBytes: Buffer.byteLength(full, 'utf8') })] } };
      }
      if (endpoint === 'approveForMe/pendingCommand') {
        if (down) throw new Error('rpc down');
        return new Promise(() => {});
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  down = true;
  findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开').props.onClick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const text = flatText(tree);
  assert.ok(text.includes(DOCK_TEXT['dock.commandReadFailed']), '断开时显示「未能读取全文，当前显示的是预览。」');
  assert.ok(text.includes(DOCK_TEXT['dock.statusUnknown']), '无法独立核实待决状态时显示「未能确认审批状态。」');
  assert.equal(text.includes(DOCK_TEXT['dock.commandUnavailable']), false, '断开不写成暂不可取');
  assert.equal(text.includes(DOCK_TEXT['dock.commandEnded']), false, '断开不写结束');
  assert.equal(text.includes(DOCK_TEXT['dock.ended']), false, '状态行不写结束');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn')).length, 0, '状态未知时不保留可答按钮');
  // 恢复连接：轮询成功确认仍待答 → 未知解除、按钮恢复；全文问题仍需用户重新读取。
  down = false;
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.equal(flatText(tree).includes(DOCK_TEXT['dock.statusUnknown']), false, '确认仍待答后清除状态未知句');
  assert.ok(flatText(tree).includes(DOCK_TEXT['dock.commandReadFailed']), '全文读取失败句保留到重试');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn')).length, 2, '确认仍可答后恢复应答按钮');
});

test('接管审批卡：刷新失败保留旧卡但禁用作答、快捷键与倒计时（design §12.5 stale）', async () => {
  resetHooks();
  const client = loadClient();
  const answers = [];
  let pendingOk = true;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/answerPending') {
        answers.push(args);
        return { ok: true, value: { status: 'answered' } };
      }
      if (endpoint === 'approveForMe/pendingState') {
        if (!pendingOk) throw new Error('poll failed');
        return { ok: true, value: { entries: [dockEntry()] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  // 冻结时钟到条目 startedAt：deadlineAt=+90s，正常态倒计时为 90 秒（不冻结会算成已过期 0 秒）。
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
  let tree = await renderDock(dock, props);
  assert.match(JSON.stringify(tree), /剩余 90 秒/, '正常态显示实时倒计时');
  const answerButtons = () => findAllNodes(tree, (node) => node.type === 'button' && String(node.props.className ?? '').includes('dsafm_dock_btn'));
  assert.ok(answerButtons().length > 0 && answerButtons().every((button) => button.props.disabled === false), '正常态可作答');
  // 刷新失败：保留旧卡（上次内容仍在）并标 stale——禁答、无倒计时、区域提示。
  // 时序：tick 清掉进行中的轮询 → 渲染发起失败轮询 → tick 落定拒绝 → 再渲染读取 stale。
  pendingOk = false;
  await tick();
  hookIndex = 0;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  const staleText = JSON.stringify(tree);
  assert.match(staleText, /未能刷新审批状态/, 'stale 区域提示在场');
  assert.match(staleText, /rm -rf \/tmp\/x/, '旧卡内容保留');
  assert.ok(!/剩余 \d+ 秒/.test(staleText), 'stale 不显示实时倒计时');
  assert.ok(answerButtons().every((button) => button.props.disabled === true), 'stale 禁用作答按钮');
  // 键盘：stale 卡消费按键但不作答。
  const card = findByClass(tree, 'dsafm_dockcard');
  card.props.onKeyDown({ preventDefault() {}, stopPropagation() {}, key: 'Enter', target: { tagName: 'DIV', closest: (selector) => (selector === '.dsafm_dockcard' ? { dataset: { entryKey: card.props['data-entry-key'] } } : null) } });
  await tick();
  assert.deepEqual(answers, [], 'stale 卡 Enter 不派发作答');
  // 恢复：重新读到同一待决条目，回到可答（同样先发动成功轮询再落定读取）。
  pendingOk = true;
  await tick();
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(answerButtons().every((button) => button.props.disabled === false), '恢复后可再次作答');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡：人工截止已过不渲染作答按钮，截止前渲染的旧按钮在点击时按到达时刻拒绝（人工截止单调仲裁·追加）', async () => {
  const realNow = Date.now;
  const answers = [];
  try {
    // 情形一：挂载即已过人工截止——倒计时归零，不渲染应答按钮（卡等待服务端结算撤回）。
    let clock = 1_700_000_100_000;
    Date.now = () => clock;
    resetHooks();
    let client = loadClient();
    let env = makeCtx({
      currentSession: 's1',
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/answerPending') {
          answers.push(args);
          return { ok: true, value: { status: 'answered' } };
        }
        if (endpoint === 'approveForMe/pendingState') {
          return { ok: true, value: { entries: [dockEntry({ deadlineAt: clock - 1 })] } };
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    let dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    let props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    let tree = await renderDock(dock, props);
    assert.ok(findByClass(tree, 'dsafm_dockcard'), '过期卡仍显示最后一次快照（等待服务端结算撤回）');
    const answerButtonTexts = () => findAllNodes(tree, (node) => node.type === 'button').map(flatText);
    assert.ok(!answerButtonTexts().includes('拒绝') && !answerButtonTexts().includes('允许一次'), '人工截止已过：不渲染作答按钮');
    assert.match(JSON.stringify(tree), /剩余 0 秒/, '倒计时归零，不显示虚假剩余时间');

    // 情形二：截止前挂载（按钮在场）→ 时钟越过截止后点击旧按钮：按到达时刻拒绝，不派发 RPC。
    clock = 1_700_000_000_000;
    resetHooks();
    client = loadClient();
    env = makeCtx({
      currentSession: 's1',
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/answerPending') {
          answers.push(args);
          return { ok: true, value: { status: 'answered' } };
        }
        if (endpoint === 'approveForMe/pendingState') {
          return { ok: true, value: { entries: [dockEntry()] } };
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    tree = await renderDock(dock, props);
    const allow = findAllNodes(tree, (node) => node.type === 'button' && flatText(node) === '允许一次')[0];
    assert.ok(allow, '截止前渲染「允许一次」按钮');
    clock += 90_001; // 到达晚于人工截止（默认截止＝挂载时＋90s）
    allow.props.onClick();
    await tick();
    assert.deepEqual(answers, [], '旧按钮在截止后点击不派发应答（不谎报已作答）');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡：remainingMs 单调锚点——墙钟回拨不复活过期人工卡，旧按钮点击不派发', async () => {
  const realNow = Date.now;
  const realPerfNow = performance.now;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let wall = 1_700_000_100_000;
  let mono = 1_000;
  Date.now = () => wall;
  performance.now = () => mono;
  const tickers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    tickers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  const answers = [];
  try {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/answerPending') {
          answers.push(args);
          return { ok: true, value: { status: 'answered' } };
        }
        if (endpoint === 'approveForMe/pendingState') {
          return {
            ok: true,
            value: {
              entries: [dockEntry({ deadlineAt: wall + 90_000, remainingMs: 90_000 })],
            },
          };
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    let tree = await renderDock(dock, props);
    const allowBefore = findAllNodes(tree, (node) => node.type === 'button' && flatText(node) === '允许一次')[0];
    assert.ok(allowBefore, '截止前渲染「允许一次」按钮');
    // 服务端 remainingMs 与墙钟截止同刻：90 秒倒计时。
    assert.match(JSON.stringify(tree), /剩余 90 秒/u);
    // 单调推进越过截止，同时把系统墙钟回拨两分钟（旧实现在此处会把截止算回未来）。
    mono += 90_001;
    wall -= 120_000;
    for (const ticker of tickers) if (ticker.cleared !== true && ticker.ms === 250) ticker.fn();
    hookIndex = 0;
    tree = render(dock.component, props);
    const allowAfter = findAllNodes(tree, (node) => node.type === 'button' && flatText(node) === '允许一次');
    assert.equal(allowAfter.length, 0, '墙钟回拨后仍按单调剩余判为过期：不渲染作答按钮');
    assert.match(JSON.stringify(tree), /剩余 0 秒/u, '倒计时按单调剩余归零');
    allowBefore.props.onClick();
    await tick();
    assert.deepEqual(answers, [], '截止前渲染的旧按钮在墙钟回拨后点击也不派发应答');
  } finally {
    Date.now = realNow;
    performance.now = realPerfNow;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('审批卡片关联命令（design §12.5 瘦身）：无论有无状态条目都只渲染命令文本', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry()] } }),
  });
  client.apply(env.ctx);
  const detail = env.registrations.find((entry) => entry.options.name === 'conversation.approval.detail');
  const props = { callId: 'call_1', t: (key) => DOCK_TEXT[key] ?? key, useChat: () => 'ls -la', ...detail.options.inject() };
  render(detail.component, props);
  await tick();
  hookIndex = 0;
  const tree = render(detail.component, props);
  // 第三参 key（callId）由替身归入 props.key：seat 复用时按 callId 对位，不同命令不互相复用 DOM。
  assert.deepEqual(tree, { type: 'span', props: { className: 'dsafm_cmd', children: 'ls -la', key: 'call_1' } }, '接管 seat 后只渲染关联命令（状态行由接管卡承担），带 callId 作 key');
});

test('审批卡片关联命令：命令缺失时渲染 null（不再回退状态行）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [] } }) });
  client.apply(env.ctx);
  const detail = env.registrations.find((entry) => entry.options.name === 'conversation.approval.detail');
  const tree = render(detail.component, { callId: 'call_1', t: (key) => key, useChat: () => undefined, ...detail.options.inject() });
  assert.equal(tree, null, '命令缺失渲染 null');
});

/** 审查视图用的字典映射：返回真实模板，等式与文案才能断言替换结果。 */
const REVIEW_TEXT = {
  "view.needSession": "请先打开一个会话。",
  "view.empty": "当前没有可显示的审查记录。",
  "view.loading": "正在读取…",
  "view.loadFailed": "未能读取审查记录。",
  "view.readFailedEmpty": "未能读取审查记录。",
  "view.disabled": "此会话的审查记录视图已关闭。",
  "view.staleList": "未能刷新。当前显示的是上次读取的内容。",
  "view.staleDetail": "未能刷新。当前显示的是上次读取的内容。",
  "view.damagedLines": "部分记录行已损坏，其余可读内容仍可查看。",
  "view.tornLastLine": "最后一条记录不完整。",
  "view.refresh": "刷新",
  "view.detailLoadFailed": "未能读取这条记录的详情。",
  "view.detailMissing": "未找到这条记录。",
  "view.partial": "只读到了部分内容。",
  "view.noOutcomeUnknown": "无法确认最终审批结果。",
  "view.reload": "重新读取",
  "view.retry": "重试",
  "view.count": "共 {n} 条",
  "view.count.one": "共 {n} 条",
  "view.count.loaded": "已加载 {n} 条",
  "view.count.loaded.one": "已加载 {n} 条",
  "view.loadEarlier": "加载更早记录",
  "view.loadingEarlier": "正在读取更早的记录…",
  "view.loadEarlierFailed": "未能读取更早的记录。已显示的记录仍可查看。",
  "view.retryLoadEarlier": "重新读取更早的记录",
  "view.earliest": "已到最早的记录。",
  "view.writeFailed": "部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。",
  "view.recordUnpersisted": "这条记录含尚未写入磁盘的内容。",
  "view.retention": "列表先显示最近的记录，可以继续加载更早记录。翻页或展开详情不会修改已保存的内容。启用磁盘清理后，插件只删除已结束会话中最久没有写入的记录文件。请提前备份需要保留的记录。",
  "list.outcome": "最终审批：{v}",
  "list.decision": "模型结论：{v}",
  "view.noOutcome": "本次未记录最终审批结果。",
  "view.reasonDefaulted": "模型未提供判断理由。",
  "decision.allow": "建议允许",
  "decision.allowed-once": "允许一次",
  "decision.deny": "建议拒绝",
  "decision.rejected": "已拒绝",
  "decision.error": "失败",
  "recommendation.allow": "建议允许",
  "recommendation.allowed-once": "允许一次",
  "recommendation.deny": "建议拒绝",
  "recommendation.rejected": "已拒绝",
  "recommendation.error": "失败",
  "time.total": "工具总耗时：{duration}",
  "time.approvalOnly": "审批耗时：{duration}",
  "time.execEstimated": "业务工具执行（估算）：{duration}",
  "time.execUnknown": "无法确认业务工具的执行时长。",
  "time.queue": "排队：{n}",
  "time.prepare": "准备材料：{duration}",
  "time.review": "模型审查：{n}",
  "time.exec": "业务工具执行：{duration}",
  "time.human": "等待人工：{n}",
  "limit.unit.ms": "毫秒",
  "limit.source": "上限来源：{source}",
  "limit.source.plugin-default": "插件默认值",
  "limit.source.host-config": "DSH 配置",
  "limit.source.user-setting": "用户设置",
  "limit.source.session-setting": "本会话设置",
  "limit.source.unknown": "来源未知",
  "limit.sourceUnknown": "上限来源未知。",
  "seconds.unit": "秒",
  "persisted.saved": "已保存",
  "persisted.unsaved": "未保存",
  "persisted.unknown": "未知",
  "detail.outcome": "最终审批结果",
  "detail.decision": "模型结论",
  "detail.decisionSource": "决定方式",
  "detail.actualModel": "实际调用的模型",
  "detail.requestedModel": "请求的模型",
  "detail.modelSource": "模型选择来源",
  "detail.sourceLine": "来源：{source}",
  "detail.detailsLine": "详情：{detail}",
  "detail.contextSources": "已查范围",
  "contextSource.events": "已取事件数：{events}",
  "contextSource.seqRange": "本页事件序号范围：{seqRange}",
  "contextSource.cutSeq": "本次可读取的最大事件序号：{cutSeq}",
  "contextSource.unscanned": "未查范围：{range}",
  "contextSource.reason": "原因：{reason}",
  "detail.fallbackReason": "回退原因",
  "detail.fallbackRecovery": "恢复条件",
  "detail.actualNone": "无",
  "detail.fallbackRecoveryText": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
  "detail.rationaleTruncated": "仅保存了部分判断理由。",
  "detail.programCheckScope": "程序内容未经过 H1–H3 命令专项检查。",
  "detail.checkScope": "检查范围",
  "detail.shareReads": "本次审查允许读取共享盘",
  "shareReads.allowed": "是",
  "shareReads.disallowed": "否",
  "shareReads.notRecorded": "未记录",
  "view.streamExit.unconfirmed.waited": "已等待 {ms} 毫秒，仍未确认模型调用已结束。",
  "view.streamExit.unconfirmed": "尚未确认模型调用已结束。",
  "view.streamExit.error": "模型调用在退出时出错：{reason}。",
  "view.streamExit.exited-late": "请求结束后，模型调用才确认退出。",
  "detail.usage": "实际用量",
  "detail.estimatedInput": "估算输入",
  "detail.providerWaitMs": "等待供应商",
  "detail.riskSource": "风险等级来源",
  "detail.authorization": "授权程度",
  "detail.authorizationSource": "授权判断来源",
  "detail.rationale": "判断理由",
  "detail.rationaleSource": "理由来源",
  "detail.investigation": "调查摘要",
  "detail.contextGaps": "材料缺口",
  "gaps.note.agents-file-read-failed": "当前目录的 AGENTS.md 读取失败，没有取得内容。",
  "gaps.agentsFileReadFailureReason": "读取失败原因：{reason}",
  "gaps.otherReadFailuresReason": "另有 {n} 项材料未能读取；首项原因：{reason}。",
  "invest.calls": "调查次数：{n}",
  "invest.failures": "失败次数：{n}",
  "invest.code": "错误码",
  "invest.truncated": "返回内容已截短",
  "invest.incomplete": "没有查完",
  "invest.hasMore": "还有更早的内容未读",
  "invest.skipped": "跳过的项目",
  "invest.skip.filesSkippedLarge": "文件过大",
  "invest.skip.filesBinary": "二进制或非文本文件",
  "invest.skip.symlinksSkipped": "跳过的链接（未检查目标）",
  "invest.range": "已查范围",
  "invest.range.scope": "会话范围",
  "invest.scope.current": "当前会话",
  "invest.range.bytes": "读取字节数",
  "invest.range.nextOffset": "下次读取的字节位置",
  "invest.range.total": "目录项总数",
  "invest.range.matchesFound": "已找到的匹配项数",
  "invest.range.returned": "已返回项数",
  "invest.range.files": "尝试读取的文件数",
  "invest.status.ok": "调用成功",
  "invest.status.empty": "没有匹配项",
  "invest.status.error": "调用出错",
  "invest.partialEmpty": "只查了部分范围，已查部分没有匹配项。",
  "invest.partialMatches": "只查了部分范围，已返回其中的匹配项。",
  "detail.finishReason": "停止原因",
  "detail.failureCategory": "未能完成的原因",
  "detail.failureStage": "发生问题的阶段",
  "detail.capture": "记录内容",
  "detail.persisted": "是否已存盘",
  "detail.writeError": "写入失败原因",
  "detail.recordedAt": "记录时间",
  "detail.schemaVersion": "记录格式版本",
  "detail.toolArgsSummary": "参数摘要",
  "detail.requestReason": "申请理由",
  "detail.cwd": "工作目录",
  "detail.cwdUnknown": "工作目录未知",
  "detail.callId": "调用标识",
  "detail.reviewId": "记录标识",
  "view.unpersistedTag": "未保存到磁盘",
  "view.unpersistedBanner": "部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。",
  "view.legacyRow": "旧版本记录",
  "view.stillAnswerable": "仍可在这张审批卡片上决定。",
  "view.approvalEnded": "这次审批已结束。更改设置不会改变本次结果。",
  "source.model": "审查模型",
  "source.failure": "审批故障",
  "source.unknown": "未知",
  "usage.inputTokens": "输入：{n} token",
  "usage.outputTokens": "输出：{n} token",
  "usage.totalTokens": "合计：{n} token",
  "usage.cacheReadTokens": "缓存读取：{n} token",
  "usage.cacheWriteTokens": "缓存写入：{n} token",
  "usage.reasoningTokens": "推理：{n} token",
  "finishReason.stop": "已正常结束",
  "finishReason.tool-calls": "模型请求调用工具",
  "finishReason.length": "达到生成上限",
  "finishReason.max-tokens": "达到生成上限",
  "finishReason.error": "模型响应出错",
  "finishReason.aborted": "模型响应已中止",
  "finishReason.unknown": "未记录停止原因",
  "capture.off": "不采详情",
  "capture.summary": "摘要",
  "capture.full": "全文",
  "degraded.read-failed": "未能读取记录。",
  "degraded.record-dropped": "容量不足，部分记录未能保存。",
  "degraded.corrupt-lines": "部分记录行已损坏，其余可读内容仍可查看。",
  "degraded.torn-line": "最后一条记录不完整。",
  "degraded.file-store-failed": "记录未能写入磁盘。",
  "degraded.multi-writer": "另一个实例正在写入这个记录目录。请为每个实例使用独立目录。",
  "degraded.dir-unavailable": "记录目录不可用。",
  "degraded.runtime-unavailable": "审批运行时未接入（runtime-unavailable）",
  "degraded.command": "无法辨认本次操作。",
  "degraded.cwd": "工作目录未知。",
  "degraded.entry": "这条材料只保留了一部分。",
  "degraded.source-unverified": "无法确认这条材料的来源。",
  "degraded.turn-unverified": "无法确认这条材料属于哪一轮。",
  "degraded.fixed-version-unavailable": "该段正文不可用。",
  "degraded.history-partial": "无法读取本次任务的相关历史。",
  "degraded.budget-exhausted": "旧版达到当时的用量上限：{item}。",
  "detail.source": "决定方式",
  "detail.stage": "当前阶段",
  "detail.origin": "会话类型",
  "detail.escalation": "申请的权限",
  "option.allowEscalationTo.workspace-write": "工作区内修改",
  "option.allowEscalationTo.danger-full-access": "完全访问",
  "detail.preset": "接管预设",
  "detail.model": "模型",
  "detail.effort": "推理强度",
  "detail.layer": "模型选择来源",
  "detail.attempts": "尝试次数",
  "detail.tokens": "推理 token 用量",
  "detail.risk": "风险等级",
  "detail.auth": "授权",
  "detail.fieldsDefaulted": "自动补全的字段",
  "detail.degraded": "缺失或异常情况",
  "score.note.model": "模型提供",
  "score.note.pluginDefault": "模型未提供；旧版插件补写",
  "score.note.missing": "模型未提供",
  "score.note.invalid": "模型给出的值无效",
  "level.risk.low": "低",
  "level.risk.medium": "中",
  "level.risk.high": "高",
  "level.risk.critical": "严重",
  "level.risk.unknown": "未知",
  "level.auth.unknown": "未知",
  "level.auth.low": "低",
  "level.auth.medium": "中",
  "level.auth.high": "高",
  "stage.intake": "收到申请",
  "stage.passthrough": "由 DSH 处理",
  "stage.screened": "检查接管条件和规则",
  "stage.queued": "排队",
  "stage.assembling": "准备材料",
  "stage.reviewing": "模型审查",
  "stage.rechecking": "核对变化",
  "stage.waiting-human": "等待人工作答",
  "stage.settled": "审批结束",
  "stage.error": "发生错误",
  "score.value": "{v}（{note}）",
  "score.risk": "风险：{v}",
  "score.auth": "授权：{v}",
  "score.reportedOutcome": "模型原建议：{v}",
  "score.outcome.allow": "允许",
  "score.outcome.deny": "拒绝",
  "score.reason.reported": "理由：模型已给出",
  "score.reason.missing": "理由：模型未给出",
  "score.nonChannelVeto": "非通道否决：{v}",
  "score.veto.risk-policy-contradiction": "风险与结论矛盾（risk-policy-contradiction）",
  "detail.reportedOutcome": "模型原建议",
  "detail.nonChannelVeto": "非通道否决",
  "detail.stopCause": "停流原因",
  "stopCause.configured-zero-reject": "模型回复被显式旧零值拒收（保留旧行为）",
  "stopCause.configured-zero-reject.unknown": "模型回复被生效的旧零值拒收（配置来源未核实；不声称显式设置）",
  "stopCause.plugin-limit-exceeded": "模型回复达到配置的输出上限而停止（记录的上限与已计入量已核对）",
  "stopCause.plugin-limit-exceeded.unverified": "记录称输出上限到界，但上限或已计入量未核实——不能确认已超过配置上限",
  "stopCause.reservation-held": "模型回复为后续必要工作保留输出额度而停止（未超过配置上限）",
  "stopCause.stream-protocol-fault": "模型流未正常终止（协议故障，不是字节截停）",
  "stopCause.provider-generation-truncated": "供应商按生成上限截断（不是插件字节截停）",
  "stopCause.detail-not-recorded": "记录未留下具体停流原因（只有输出预算到界标记）",
  "stopCause.unknown": "停流原因未知（记录码：{code}）",
  "detail.modelReason": "模型原理由（脱敏摘要）",
  "rd.modeLine": "{kind}：{mode}（来源 {source}）",
  "rd.kind.operation": "操作命令（operation）",
  "rd.kind.history": "会话历史（history）",
  "rd.kind.local": "本地取证（local）",
  "rd.mode.redacted": "保护模式：脱敏后送审",
  "rd.mode.configured-original": "保护模式：按配置以原文送审",
  "rd.mode.confirmed-original": "保护模式：经确认的原文送审（是否已发出另行显示）",
  "rd.failures": "脱敏失败细因：{v}",
  "rd.asked.no": "发送确认面未询问过",
  "rd.asked.unknown": "是否询问过发送确认：未记录/未知",
  "rd.decision": "发送确认决定：选择 {choice}，{result}",
  "rd.decision.send": "发送（send）",
  "rd.decision.withhold": "不发送（withhold）",
  "rd.decision.effective": "同意发送已生效（同意不等于已发出）",
  "rd.decision.ineffective": "发送同意已失效，未发送原文（{code}）",
  "rd.delivery.unknown": "无法确认这部分原文是否已发出。",
  "rd.delivery.sent": "经确认，已发送此范围的未脱敏资料供审查。",
  "rd.absent": "未取得细因/未知（未保存送审例外摘要，不倒推）",
  "evidenceReason.redaction-ambiguous": "无法确定哪些文字需要遮蔽。",
  "evidenceReason.redaction-timeout": "未能在时限内完成脱敏。",
  "evidenceReason.redaction-failed": "脱敏处理失败。",
  "evidenceReason.redaction-resource": "脱敏所需的资源不足，未能处理这份资料。",
  "detail.tools": "取证工具调用",
  "detail.configTag": "配置标识",
  "detail.policyTag": "策略标识",
  "detail.evidence": "上下文证据",
  "detail.probes": "只读取证",
  "detail.reason": "理由",
  "detail.prompt": "提示词",
  "detail.input": "模型输入",
  "detail.reasoning": "模型返回的推理文本",
  "detail.output": "模型输出",
  "detail.truncated": "已截断",
  "detail.generationTruncated": "模型达到生成上限，未能给出完整结论。",
  "detail.partialText": "仅显示部分内容。",
  "detail.showSaved": "展开已保存的内容",
  "detail.showMore": "继续查看",
  "detail.collapse": "收起",
  "detail.showSaved.field": "展开「{field}」已保存的内容",
  "detail.showMore.field": "继续查看「{field}」",
  "detail.collapse.field": "收起「{field}」",
  "detail.loadingMore": "正在读取后续内容…",
  "detail.moreFailed": "没能读取后续内容。已显示的部分仍可查看。",
  "detail.retryMore": "重新读取后续内容",
  "detail.allShown": "已显示这项记录中可读取的全部内容。",
  "detail.savedPart": "当时只保存了部分内容。",
  "detail.removed": "这部分记录已清理。",
  "detail.noPermission": "当前没有权限读取这部分记录。",
  "detail.unknownComplete": "无法确认当时是否保存了完整内容。",
  "detail.authorizationMode": "授权模式",
  "detail.evidenceSources": "来源与轮次",
  "detail.authorizationBasis": "允许依据",
  "detail.revalidated": "允许前复核",
  "detail.revalidateBaseline": "复核基线",
  "detail.revalidateFailed": "复核失败",
  "detail.budgetUsage": "资源用量",
  "authzMode.crossOn": "跨轮授权开启（{name}）",
  "authzMode.crossOff": "跨轮授权关闭（{name}）",
  "evidenceSources.currentTurn": "当前轮次 {n}",
  "evidenceSources.noTurn": "当前轮次未知",
  "eligibility.current-turn": "本轮可信（current-turn）×{n}",
  "eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）×{n}",
  "eligibility.history-only": "仅历史参考（history-only）×{n}",
  "eligibility.unverified": "未核验（unverified）×{n}",
  "evidenceSources.trustedDisabled": "可信采集已主动关闭",
  "evidenceSources.historyOn": "历史工具开放（scope {scopes}，委派链 {chain}）",
  "evidenceSources.historyOff": "历史工具未开放",
  "evidenceSources.insufficient": "委派链不足（{at}）",
  "authzBasis.refs": "引用 {n} 条",
  "authzBasis.basis.risk-rule": "风险规则（risk-rule）",
  "authzBasis.basis.trusted-original": "可信原文（trusted-original）",
  "authzBasis.effect.routine-read": "例行只读（routine-read）",
  "authzBasis.effect.substantive": "实质操作（substantive）",
  "authzBasis.effect.unknown": "未归类（unknown）",
  "authzBasis.registeredBy.model": "模型登记（model）",
  "authzBasis.registeredBy.json-field": "模型答复字段登记（json-field）",
  "authzBasis.registeredBy.program": "程序登记（program）",
  "authzBasis.registeredBy": "{v} 登记",
  "authzBasis.missing": "缺依据（{v}）",
  "authzBasis.refsLegacy": "引用 {n} 条（旧记录未保存引用身份）",
  "authzBasis.refsBindings": "引用绑定 {n} 条",
  "authzBasis.refsOmitted": "另有 {n} 条超防御上限省略",
  "absent.unrecordedUnknown": "本次未记录该项，原因未知",
  "detail.bindings": "引用身份绑定",
  "detail.evidenceQueries": "取证查询",
  "detail.coverage": "查询覆盖",
  "detail.materialScope": "材料范围",
  "detail.settlementChecks": "结算检查",
  "detail.evidenceQueriesOmitted": "取证查询省略",
  "binding.ref": "ref {v}",
  "binding.seqRef": "seq {n}（初始可信行）",
  "binding.inputIndex": "逐输入条目 {n}",
  "binding.session": "会话 {v}",
  "binding.sessionUnknown": "会话未知",
  "binding.origin.this-session": "本会话（this-session）",
  "binding.origin.unknown": "来源未知",
  "binding.version": "证据版本 {v}",
  "binding.versionUnknown": "证据版本未知",
  "binding.turn": "轮次 {n}",
  "binding.turnUnknown": "轮次未知",
  "binding.provenTurn": "派出轮 {n}",
  "binding.eligibility.current-turn": "本轮可信（current-turn）",
  "binding.eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）",
  "binding.eligibility.history-only": "仅历史参考（history-only）",
  "binding.eligibility.unverified": "未核验（unverified）",
  "binding.sourceVerified": "识别已核",
  "binding.sourceUnverified": "识别未核",
  "binding.hash": "哈希 {v}",
  "binding.hashUnavailable": "哈希缺席（hashUnavailable）",
  "binding.delivered": "送达 {v}",
  "binding.totalBytes": "共 {n} 字节",
  "binding.deliveredComplete": "采集行完整送达",
  "binding.deliveredIncomplete": "采集行不完整",
  "binding.segment": "片段 {n}（{path}）",
  "binding.designated": "指定关联 localRef={local} 父={parent}（{source}）",
  "binding.designated.model": "模型自附",
  "binding.designated.program": "程序锚定",
  "binding.excerpt": "摘录：{v}",
  "binding.excerptTruncated": "（截断）",
  "binding.quote": "引文：{v}",
  "binding.quoteCheck.ok": "引文核对通过（ok）",
  "binding.quoteCheck.quote-not-in-row": "引文不是所引行正文的连续子串（quote-not-in-row）",
  "binding.quoteCheck.quote-not-in-segment": "引文未落在所引片段自身正文内（quote-not-in-segment）",
  "binding.quoteCheck.quote-no-granting-wording": "引文无许可语标记（quote-no-granting-wording）",
  "binding.quoteUnrecorded": "引文：本次未保存，原因未知",
  "binding.unresolved": "投影时点不可解析（unresolved）",
  "query.status.ok": "成功",
  "query.status.partial": "部分结果（partial）",
  "query.status.stale": "证据版本过期（stale）",
  "query.status.exhausted": "到界（exhausted）",
  "query.status.failed": "失败",
  "query.status.disabled": "未开放（disabled）",
  "query.query": "检索「{v}」",
  "query.cursorOpen": "续查游标未走完",
  "query.code": "码 {v}",
  "query.redactionSkipped": "跳过脱敏失败的文件 {v} 个",
  "query.skipFamily.large": "跳过超过大小上限的文件 {v} 个",
  "query.skipFamily.unverified": "跳过无法核验的文件 {v} 个",
  "query.skipFamily.redaction": "跳过脱敏失败的文件 {v} 个",
  "query.skipFamily.long": "跳过超长行 {v} 行",
  "query.skipFamily.unknown": "跳过未知类别 {code} {v} 项",
  "query.truncCandidates": "候选文件截断为前 {v} 个",
  "query.truncHits": "命中数达到上限 {v} 条",
  "query.truncLongSegments": "超长行按有界片段部分覆盖 {v} 行",
  "query.truncTraversal": "遍历或读取提前停止，部分候选未搜索",
  "queries.omitted": "另有 {n} 条超防御上限省略",
  "queries.none": "未发起取证查询",
  "coverage.scanned": "已扫描 seq {v}",
  "coverage.unscanned": "未扫描 seq {v}",
  "coverage.range": "{start}-{end}",
  "coverage.rangeOpen": "{start}-末尾",
  "coverage.reachedStart": "已到最早事件",
  "coverage.reachedEnd": "已到最新事件",
  "coverage.notQueried": "该范围未查询",
  "coverage.citationsComplete": "被引事件全部完整送达",
  "coverage.citationsIncomplete": "被引事件 {bad}/{n} 条不完整送达",
  "coverage.scopeHead": "{origin} · 会话 {session}",
  "coverage.scopeUnknownSession": "{origin} · 会话未知",
  "ms.coverage.complete": "覆盖完整",
  "ms.coverage.incomplete": "覆盖不完整",
  "ms.coverage.unavailable": "覆盖不可得",
  "ms.sealedAt": "封存于 {v}",
  "ms.sourceLine": "{order}：{origin} · 会话 {session} · 事件 {events} 条 · 版本 {ver}",
  "ms.sourceCoverageUnavailable": "（该来源覆盖不可得）",
  "ms.retentionKept": "固定版本保留",
  "ms.retentionUnavailable": "固定版本未保留",
  "ms.note": "注：{v}",
  "ms.chain": "委派链 {n} 层",
  "ms.insufficient": "关系证明不足（{at}）",
  "ms.pendingDigest": "已接受待处理输入摘要 {v}",
  "ms.pendingUnavailable": "待处理输入摘要不可得",
  "check.passed": "通过",
  "check.failed": "未通过",
  "check.basis": "依据",
  "check.basis.reason.authorization-basis-missing": "缺依据标记在场",
  "check.basis.reason.basis-status-not-ok": "依据结论非 ok",
  "check.budget": "预算",
  "check.budget.items": "（到界：{items}）",
  "check.cancel": "取消",
  "check.identity": "身份",
  "check.fixedVersion": "固定版本",
  "check.fixedVersion.reason.fixed-version-unavailable": "固定版本不可得",
  "check.fixedVersion.reason.material-scope-incomplete": "材料范围不完整",
  "check.designated": "指定再核",
  "check.designated.allPassed": "全部通过（{n} 个 token）",
  "check.designated.tokenFailed": "{token}：未通过（{reason}）",
  "check.designated.reason.root-changed": "root-changed——该路径此刻不再映射到签发时的授权根",
  "check.designated.reason.identity-changed": "identity-changed——文件对象身份与登记时不一致（同名替换为新对象）",
  "check.designated.reason.budget": "budget——扫描预算余量不足，再核未执行",
  "check.designated.reason.unknown": "含义未知（{v}）",
  "check.designated.pending-integration": "结果待接入（pending-integration）",
  "budgetItem.toolRounds": "工具轮（toolRounds，审批内累计）＝{n} 轮",
  "budgetItem.toolCalls": "取证工具调用（toolCalls，审批内累计）＝{n} 次",
  "budgetItem.modelCalls": "模型流（modelCalls，含重试与复核）＝{n} 次",
  "budgetItem.capturedEvents": "捕获事件（capturedEvents，含重复扫描）＝{n} 条",
  "budgetItem.scannedEvents": "扫描事件（scannedEvents，审批内累计）＝{n} 条",
  "budgetItem.capturedBytes": "捕获正文（capturedBytes，脱敏前原文）＝{n} 字节",
  "budgetItem.scannedBytes": "扫描字节（scannedBytes，历史与本地累计）＝{n} 字节",
  "budgetItem.directories": "目录（directories，审批内累计）＝{n} 个",
  "budgetItem.fileCandidates": "文件候选（fileCandidates，审批内累计）＝{n} 个",
  "budgetItem.modelOutputBytes": "单流模型输出（modelOutputBytes，单次上限）＝{n} 字节",
  "budgetItem.cumulativeModelOutputBytes": "模型输出（cumulativeModelOutputBytes，累计）＝{n} 字节",
  "budgetItem.resultBytes": "单次返回（resultBytes，单次上限）＝{n} 字节",
  "budgetItem.returnedBytes": "返回字节（returnedBytes，累计）＝{n} 字节",
  "budgetItem.modelInputBytes": "单次模型输入（modelInputBytes，单次上限）＝{n} 字节",
  "budgetItem.cumulativeModelInputBytes": "模型输入（cumulativeModelInputBytes，累计）＝{n} 字节",
  "budgetUsage.exceeded": "到界：{items}",
  "budgetUsage.unfinished": "未完成：{v}",
  "revalidate.baseline": "（基线回退）",
  "revalidate.failed.observe": "复核观察失败",
  "revalidate.failed.unstable": "复核观察不稳定",
  "absent.noContext": "未读取会话上下文。",
  "absent.noProbes": "本次没有调用调查工具。",
  "absent.modelNotProvided": "模型未提供",
  "absent.notFullCapture": "本次未开启全文采集。",
  "absent.unknown": "本次未记录此项。",
  "absent.unreadable": "未能读取此项。",
  "layer.session": "本会话选择",
  "layer.parent-map": "执行助手模型规则",
  "layer.global": "全局默认",
  "layer.follow-parent": "跟随执行助手的模型",
  "layer.unavailable": "没有可用的审查模型",
  "fieldsDefaulted.risk": "风险分级（risk）",
  "fieldsDefaulted.auth": "授权分级（auth）",
  "fieldsDefaulted.reason": "理由（reason）",
  "degraded.session-cwd": "工作目录未知。",
  "degraded.transcript": "未能读取会话材料。",
  "degraded.transcript-read-failed": "未能读取会话材料。",
  "degraded.transcript-truncated": "只读到了部分会话材料。",
  "degraded.all": "模型没有给出结论。",
  "degraded.output-truncated": "未能收全模型回复。",
  "degraded.output-empty": "模型没有给出结论。",
  "degraded.superseded": "这次申请已有最终决定。",
  "degraded.queue-overflow": "队列已满（queue-overflow）",
  "degraded.queue-timeout": "排队超时（queue-timeout）",
  "degraded.queue-full": "队列已满（queue-full）",
  "degraded.breaker-open": "旧版处于冷却期，本次没有启动审查。",
  "degraded.inject-fail": "通知未送达执行助手。",
  "degraded.entries-omitted": "旧记录省略了部分{item}。",
  "degraded.transcript-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.trusted-entries-omitted": "旧记录省略了部分{item}。",
  "degraded.trusted-entry": "这条材料只保留了一部分。",
  "degraded.trusted-bytes-truncated": "旧记录省略了部分{item}。",
  "degraded.trusted-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.backfill-failed": "旧版补读历史失败。",
  "degraded.legacy-history-disabled": "旧版按当时的设置关闭了这项读取。",
  "degraded.history-unavailable": "无法读取本次任务的相关历史。",
  "degraded.history-exhausted": "旧版达到当时的用量上限：{item}。",
  "degraded.ref-bindings-omitted": "旧记录省略了部分{item}。",
  "degraded.evidence-queries-omitted": "旧记录省略了部分{item}。",
  "degraded.pending-entries-omitted": "旧记录省略了部分{item}。",
  "degraded.pending-entry": "这条材料只保留了一部分。",
  "degraded.workspace-unavailable": "发起会话无已确认工作目录，本地取证无获准根（workspace-unavailable）",
  "degraded.root-changed": "获准根身份改变或句柄失效，同名替换不当作新授权（root-changed）",
  "degraded.root-rejected": "获准根命中敏感围栏，该根不可用（root-rejected）",
  "degraded.delegation-brief": "委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）",
  "degraded.pending-unavailable": "已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）",
  "degraded.material-scope-incomplete": "旧版未能固定所需的材料范围。",
  "degraded.external-condition-unverified": "未能核对影响本次决定的外部条件。",
  "degraded.authorization-basis-missing": "旧版未取得可采用的授权依据。",
  "backfill.none": "旧版没有启动历史补读。",
  "backfill.ok": "旧版已补读历史。",
  "backfill.no-match": "旧版在已查范围内没有找到可信消息。",
  "backfill.failed": "旧版补读历史失败。",
  "backfill.exhausted": "旧版达到当时的用量上限：{item}。",
  "backfill.disabled": "旧版按当时的设置关闭了这项读取。",
  "backfill.omittedNone": "未省略。",
  "backfill.rangeKnown": "省略的事件序号：{range}",
  "backfill.rangeUnknown": "无法确认省略了哪一段。",
  "detail.trusted": "可信上下文摘要",
  "detail.backfill": "历史补取结果",
  "cardcause.modelUnavailable": "审查模型不可用（model unavailable）",
  "cardcause.outputInvalid": "输出无有效结论（{v}）",
  "cardcause.other": "其他通道故障（{v}）",
  "cardcause.timeout": "审查超时（review timeout）",
  "enum.unknown": "{v}（含义未知）",
  "source.llm": "审查模型",
  "source.human": "人工作答",
  "source.timeout": "超时",
  "source.rule": "专项规则",
  "source.hard": "专项规则",
  "source.gateway": "人工通道已关闭",
  "source.signal": "原请求已取消",
  "source.error": "审批故障",
  "stage.queue": "排队（queue）",
  "stage.assembly": "装配（assembly）",
  "stage.review": "审查（review）",
  "stage.human": "人工（human）",
  "failureCategory.queue-timeout": "排队超时",
  "failureCategory.queue-full": "队列已满",
  "failureCategory.review-budget": "总审查时限已到",
  "failureCategory.assemble-failed": "材料准备失败",
  "failureCategory.assemble-timeout": "材料准备超时",
  "failureCategory.review-timeout": "模型审查超时",
  "failureCategory.review-failed": "自动审查失败",
  "failureCategory.human-timeout": "人工等待超时",
  "failureCategory.human-unavailable": "人工审批不可用",
  "failureCategory.plugin-stopped": "插件已停止",
  "failureCategory.format-invalid": "模型回复不含有效的审批结论。",
  "failureCategory.invalid-verdict": "结论无效",
  "failureCategory.internal-error": "插件内部错误",
  "failureCategory.unknown": "原因未知",
  "origin.main": "主会话",
  "origin.subagent": "委派子代理",
  "time.investigation": "调查工具：{duration}",
  "source.custom": "自定义规则",
  "degraded.item.entries": "执行记录",
  "degraded.item.trustedEntries": "授权材料",
  "degraded.item.pendingEntries": "待处理输入",
  "degraded.item.evidenceQueries": "历史查询结果",
  "degraded.item.refBindings": "引文关联",
  "degraded.item.trustedBytes": "已取正文（字节）",
  "card.unset": "默认（跟随当前执行模型）",
  "card.map.parent": "执行助手模型",
  "card.map.add": "添加一行",
  "card.map.remove": "删除",
  "card.map.col.scope": "作用范围",
  "card.map.col.parent": "执行助手模型",
  "card.map.col.reviewer": "审查模型",
  "card.map.col.effort": "推理强度",
  "card.map.col.action": "操作",
  "card.map.custom": "自定义…",
  "card.map.placeholder.parent": "执行助手模型 ID",
  "card.map.placeholder.provider": "供应商 ID",
  "card.map.duplicate": "每种供应商和执行助手模型组合只能有一条规则。",
  "card.map.incomplete": "此行没有执行助手模型，保存时不会保留。",
  "card.map.targetIncomplete": "此行没有完整的审查模型，保存时不会保留。",
  "card.map.backToList": "返回列表选择",
  "option.scope.any": "任意供应商",
  "option.scope.named": "指定供应商",
  "warn.modelIssue.global": "默认审查模型不可用：{reason}。",
  "warn.modelIssue.rule": "规则所选模型不可用：{reason}。",
  "warn.modelIssue.session": "本会话所选的 {model} 不可用：{reason}。",
  "warn.modelIssue.root": "根会话所选的 {model} 不可用：{reason}。",
  "warn.modelIssue.effortUnsupported": "此模型不支持 {effort}，插件不会发送这项强度设置。",
  "warn.modelIssue.fallback": "改用 {model}（{source}）。",
  "warn.modelIssue.noFallback": "没有其他可用的审查模型。",
  "warn.modelIssue.globalUnset": "默认审查模型未设置。若用到这一设置，插件会用执行助手当前的模型发起独立审查，不在执行助手的会话里作判断。",
  "warn.modelIssue.followFailed": "无法用执行助手当前的模型发起独立审查。",
  "warn.modelIssue.globalSuspended": "默认审查模型不可用，本次没有其他可用模型。",
  "warn.modelIssue.suspendedReason": "仍有 {n} 个模型调用未确认退出，已暂停发起审查",
  "warn.modelIssue.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
  "health.unconfirmedTotal": "仍有 {n} 个模型调用未确认退出。",
  "health.limitExceeded": "供应商实际处理的请求数可能暂时超过你设置的上限。",
  "health.routeSuspended": "{provider}/{model}：已暂停发起审查（仍有 {n} 个模型调用未确认退出）",
  "health.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复；若一直未减少到该数量，需重启 DSH。",
  "health.reservedTotal": "仍有 {n} 个停用前开始的审查尚未结束，占用着并发名额。",
  "health.reservedRecovery": "尚未确认后台工作已结束。确认结束后会自动释放名额。若长时间没有变化，请联系 DSH 管理员核实。",
  "a11y.rowField": "第 {row} 行：{field}",
  "a11y.removeRow": "删除第 {row} 行",
  "a11y.expandGroup": "展开{group}",
  "a11y.collapseGroup": "收起{group}",
  "a11y.viewField": "查看{field}",
  "composer.ruleNext": "此会话按规则使用 {model}。",
  "card.field.defaultModel": "默认审查模型",
  "card.field.parentModelRules": "按执行模型匹配审查模型",
  "card.field.concurrencyModels": "按模型单独限速",
  "card.cmap.unset": "未选择",
  "card.cmap.col.model": "审查模型",
  "card.cmap.col.max": "并发上限",
  "card.cmap.placeholder": "供应商/模型 ID",
  "card.cmap.duplicate": "同一供应商和模型只能设置一个并发上限。",
  "card.cmap.badRoute": "请填写完整的供应商和模型 ID。",
  "card.cmap.badMax": "请输入不小于 1 的整数作为并发上限。",
  "card.cmap.incomplete": "此行未选模型，保存时不会保留。",
  "card.effort.unsupported": "不支持",
  "effort.default": "自动（模型默认）",
  "card.override": "已单独设置",
  "group.core": "核心设置",
  "group.core.hint": "启用自动审批，选择默认审查模型与推理强度，设置未允许时的处置和单次审查时限。",
  "group.safety": "安全边界与外观",
  "group.safety.hint": "设置删除类规则的严格度、共享盘读取、审查中的卡片样式和子代理申请的接管。",
  "group.concurrency": "并发与模型规则",
  "group.concurrency.hint": "限制同时审查的申请数，按执行模型选择审查模型，按模型单独限速。",
  "group.records": "记录、语言与通知",
  "group.records.hint": "选择界面与理由语言、通知执行助手的结果、记录采集档与保留数量。",
  "summary.on": "开启",
  "summary.off": "关闭",
  "summary.core": "自动审批：{on} · 模型：{model} · 时限：{limit}",
  "summary.core.modelFollow": "跟随执行模型",
  "summary.core.limit": "{n} 秒",
  "summary.safety": "H2：{h2} · 共享盘：{share} · 卡片：{card} · 子代理：{subagent}",
  "summary.safety.h2Strict": "严格字面",
  "summary.safety.h2Recurse": "递归与自动变量",
  "summary.safety.cardCompact": "简洁状态条",
  "summary.safety.cardExpanded": "直接展开",
  "summary.safety.subagentReview": "审查",
  "summary.safety.subagentSkip": "不审查",
  "summary.concurrency": "全局上限：{max} · 同任务：{task} · 规则 {rules} 条 · 限速 {limits} 条",
  "summary.concurrency.serial": "串行",
  "summary.concurrency.parallel": "并发 {n}",
  "summary.records": "界面：{lang} · 记录：{capture} · 保留：{keep}",
  "summary.records.langAuto": "跟随 DSH",
  "summary.records.langZh": "中文",
  "summary.records.langEn": "英文",
  "summary.records.captureOff": "关闭",
  "summary.records.captureSummary": "摘要",
  "summary.records.captureFull": "全文",
  "summary.enabled.off": "自动审批已在配置文件中关闭（enabled=false），需改配置文件并重启 DSH 才能开启。",
  "summary.autoInList": "名单含官方 auto",
  "configError.title": "插件配置无效，暂由 DSH 审批。以下字段需要修正后重新加载：",
  "configError.other": "字段 {path} 的取值无效。请在配置文件里改为合法值，或删除该键。",
  "configFix.concurrency.max": "在配置文件里把 concurrency.max 改为不小于 1 的整数，或删除该键。",
  "configFix.concurrency.models.max": "在配置文件里把该行的 max 补为不小于 1 的整数，或删除该行。",
  "summary.takeover.blocked": "插件配置无效，暂由 DSH 审批。",
  "summary.takeover.scope": "查看接管范围",
  "card.resetField": "恢复默认",
  "card.resetField.aria": "{field}：恢复默认",
  "card.clearUnlimited": "清空设为「不限」",
  "card.save": "保存设置",
  "card.saving": "保存中…",
  "card.failed": "未能保存。修改内容已保留，可以重试。",
  "card.unsaved": "有未保存的修改。",
  "card.leaveWarning": "离开此页会丢失未保存的修改。",
  "save.status.rereadFailed": "未能读取设置。",
  "save.status.noResponse": "设置服务没有响应。请先重新读取，确认是否已保存。",
  "save.status.rereadLoading": "正在重新读取…",
  "save.status.saved": "设置已保存。",
  "save.status.unconfirmed": "保存请求已提交，尚未确认生效。请重新读取设置。",
  "save.status.mismatch": "读回的设置与修改不符：{field}。草稿已保留。",
  "save.status.effectiveMismatch": "{field} 已写入配置，但尚未生效。请重新读取。",
  "save.status.unreset": "{field} 仍有单独设置，尚未恢复继承。",
  "save.status.unresetNext": "请通过 DSH 配置移除此字段的覆盖。其他字段不需要改动。",
  "save.reread": "重新读取",
  "card.readonly": "此页面只读。请在运行 DSH 的设备上打开插件设置。",
  "help.expand": "说明",
  "help.collapse": "收起说明",
  "help.trigger.presets": "官方自动审查（auto）不由本插件接管。空清单不匹配任何已知预设。读不到预设时，使用「无法识别权限预设时」的设置。",
  "help.reviewer.parentModelRules": "先匹配指定供应商和模型，再匹配任意供应商下的同名模型。每个条件只能有一条规则。",
  "help.reviewer.model": "插件先看本会话的选择。委派子代理未单独选择时，再看根会话的选择。之后才查执行模型规则。选定的模型不可用时，直接尝试全局默认。",
  "help.effort": "默认强度不一定是低档，耗时和费用可能不同。需要低档时，请在支持的模型上选择 low。",
  "help.reviewer.timeoutMs": "单次审查共用的总时限，包括准备材料、调查、压缩与重试；重试不会重新计时。建议填不小于 10 秒的正整数。",
  "help.mode": "关闭后由 DSH 处理新申请。更改模式不会撤回已作出的决定，也不会删除记录或会话的模型选择。",
  "help.allowEscalationTo": "权限在上限以内时，插件仍会检查规则并审查本次操作。",
  "option.rules.h2Mode.strict": "严格字面路径（默认：递归或强制删除含变量一律拦截）",
  "option.rules.h2Mode.recurse-and-autovar": "递归与自动变量（实验：仅拦递归变量与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交模型判）",
  "field.rules.h2Mode": "H2 静态规则严格度",
  "hint.rules.h2Mode": "控制删除类命令（H2 规则）拦得多严。实验档更宽松，可能放行更多带变量的删除。",
  "help.rules.h2Mode": "严格档：递归或强制删除的目标路径含变量时一律拦截。实验档：只拦递归变量删除与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交给审查模型判断。",
  "field.ui.cardStyleDuringReview": "自动审查进行时的卡片样式",
  "option.ui.cardStyleDuringReview.compact": "简洁状态条",
  "option.ui.cardStyleDuringReview.expanded": "直接展开人工按钮",
  "hint.ui.cardStyleDuringReview": "简洁状态条只显示状态与命令摘要，点「查看 / 人工接管」才展开按钮。",
  "help.ui.cardStyleDuringReview": "无论选哪种，真正需要你决定时卡片都会切换为黄色警示卡并置顶。",
  "field.concurrency.perTask": "允许同一任务并发审批",
  "field.concurrency.perTaskCount": "单个任务最多同时审查",
  "hint.concurrency.perTask": "默认同一任务串行审查。开启后可设 2 或更多；请留意下方风险提醒。",
  "help.concurrency.perTask": "同一任务的申请默认一条审完再审下一条，避免并发重复执行。开启后同一任务的多条申请可同时审查。",
  "risk.taskConcurrency.title": "风险提醒（并发竞态风险）",
  "risk.taskConcurrency.order": "执行顺序与前提错乱：两条操作同一目录或文件的命令并发审过后，实际执行顺序可能颠倒，或一条改掉了另一条审查时依赖的前提（例如一条刚写入目录，另一条并行把该目录删掉）。",
  "risk.taskConcurrency.duplicate": "一次性授权被重复消费：遇到「只做一次」的不可逆操作，两条并发申请各自审查时都以为尚未执行，可能各自放行一次。",
  "option.safety.advanced": "接管预设与最高权限",
  "option.concurrency.modelRules": "按执行模型匹配审查模型",
  "option.concurrency.rateLimits": "按模型单独限速",
  "tag.experimental": "实验性",
  "tag.subagent": "子代理",
  "option.unlimited": "不限",
  "hint.timeoutZero": "0 秒＝立即超时。",
  "help.fallback": "分叉会话可像主会话一样转给人工。这两类会话能否在审查结束前作答，由「审查期间显示人工审批卡片」另行设置。",
  "help.ui.inject": "通知会说明决定、关键理由和适用的下一步。可以不通知允许结果，也可以关闭通知。审查记录另行设置。",
  "composer.label": "审查模型",
  "composer.openSettings": "打开插件设置",
  "composer.officialAuto": "当前使用官方自动审查（auto），本插件不生效。",
  "composer.title": "为本会话选择审查模型。根会话的选择也适用于没有单独选择的委派子代理。",
  "composer.rootChoice": "根会话选择：{model}",
  "composer.actualModel": "实际使用：{model}",
  "composer.actualUnknown": "尚不能确定实际模型。",
  "composer.source": "来源：{source}",
  "composer.currentSource": "当前：{source}",
  "composer.unspecified": "未指定",
  "composer.empty": "没有可选模型",
  "composer.catalogFailed": "未能读取模型目录。请检查模型服务后重试。",
  "composer.failed": "未能更改本会话的审查模型。",
  "composer.error.invalidModelRef": "请填写供应商和完整的模型 ID。",
  "composer.error.storeUnwritable": "无法写入本地模型选择，原设置未变。",
  "composer.error.storeCapacityFull": "已达到存储上限。本次选择没有保存，已有选择未变。",
  "composer.error.storeBackupFailed": "未能备份损坏的选择文件，原文件未被覆盖。请检查本地存储后重试。",
  "composer.storeReadFailed": "未能读取会话的审查模型选择。请检查本地存储。",
  "composer.storeCorrupt": "会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。",
  "composer.storeDamaged": "部分会话的审查模型选择已损坏。下次保存前，插件会先备份原文件。",
  "composer.storeReselect": "请重新选择本会话的审查模型。",
  "composer.storeRecovered": "原文件已备份到 {file}。本次选择已保存，其余会话的选择需要重新设置。",
  "composer.storeRecoveredDamaged": "原文件已备份到 {file}。本次选择已保存。",
  "composer.fallbackBadge": "已回退",
  "composer.pendingSession": "会话开始后将使用此设置。",
  "composer.restoreDefault": "恢复默认（跟随当前执行模型）",
  "composer.effortDefaultNote": "模型默认 {id}",
  "composer.takeoverNext": "插件将独立调用 {model} 审查下一次申请。",
  "card.presets.label": "接管预设",
  "card.presets.empty": "未选择预设",
  "card.presets.count": "已选 {n} 个",
  "card.presets.default": "默认",
  "card.presets.none": "没有已知预设会使用自动审批。",
  "card.presets.missing": "当前目录没有这个已配置的预设：{preset}。请检查它是否仍在 DSH 中启用。",
  "card.presets.unavailable": "未能读取权限预设目录。请检查 DSH 的权限预设服务后重试。",
  "presetRepair.missing": "权限菜单里没有「自动审批」，暂时无法选择。",
  "presetRepair.oldTable": "DSH 使用了以前保存的权限列表，里面没有插件新增的选项。",
  "presetRepair.catalogUnreadable": "未能读取权限列表，暂时无法确认是否缺少「自动审批」。",
  "presetRepair.add": "添加「自动审批」预设",
  "presetRepair.confirm": "确认添加",
  "presetRepair.cancel": "取消",
  "presetRepair.recheck": "重新检查权限列表",
  "presetRepair.confirmNeed": "DSH 将在当前配置「{profile}」中增加「自动审批」。它使用工作区写入沙箱，需要更高权限时仍须申请。",
  "presetRepair.confirmPreserve": "原有选项和默认权限不变。添加不会切换会话的权限，也不会改变插件接管哪些预设。",
  "presetRepair.confirmUninstall": "DSH 会保存这个选项。卸载插件后，选项可能仍在，但插件不会再处理审批。",
  "presetRepair.sessionRead": "为了避免改变已有会话的权限，DSH 可能需要在本机读取会话来核对权限状态。插件不会为此向模型发送会话内容。",
  "presetRepair.reload": "添加时，DSH 会重新加载权限服务。请先保存工作，操作完成前不要开始新任务或更改权限设置。",
  "presetRepair.notWritable": "请在运行 DSH 的设备上，用有权修改该配置的账号打开本机设置。",
  "presetRepair.notReady": "DSH 的配置或权限服务尚未就绪，请稍后重新检查。",
  "presetRepair.cannotConfirm": "无法确认只会修改当前配置，未添加。",
  "presetRepair.shared": "共享配置或启动设置控制着权限列表。请联系管理员检查这些设置。",
  "presetRepair.sameName": "已有同名预设，但设置不同。插件不会替换它。",
  "presetRepair.wouldChange": "无法保证原有权限设置和会话保持不变，未添加。请联系管理员核对。",
  "presetRepair.unsafeNow": "现在重新加载权限服务可能打断会话。请先完成正在进行的工作和待处理的审批，再重新检查。",
  "presetRepair.dirty": "请先保存或放弃未保存的设置。",
  "presetRepair.restart": "请先保存工作。确认可以安全重启 DSH 后，重启并先打开插件设置，再开始任务。",
  "presetRepair.stale": "配置或会话状态已变化。请重新检查后再决定是否添加。",
  "presetRepair.already": "「自动审批」已在权限列表中，无需添加。",
  "presetRepair.checking": "正在检查权限设置和会话状态…",
  "presetRepair.submitting": "正在添加「自动审批」…",
  "presetRepair.added": "已添加「自动审批」，没有切换任何会话。需要使用时，请在会话的权限菜单中选择它。",
  "presetRepair.menuHint": "如果菜单里还看不到新选项，请先保存草稿，再刷新页面查看。",
  "presetRepair.notAdded": "未能添加，已确认原设置不变。",
  "presetRepair.writtenNotEffective": "已写入配置，但权限列表还没有这个选项。",
  "presetRepair.unknown": "暂时无法确认是否已添加。请先重新检查，不要重复提交。",
  "presetRepair.recoveryFailed": "DSH 未能恢复原设置。请暂停使用自动审批，联系管理员检查配置。",
  "presetRepair.guidance": "请核对权限菜单、默认权限和插件接管范围。",
  "preset.builtin.auto-approve.label": "自动审批",
  "preset.builtin.auto-approve.description": "默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。",
  "preset.officialAuto.label": "官方自动审查（auto）",
  "preset.officialAuto.tag": "本插件不接管",
  "card.valueUnset": "未设置",
  "unit.bytes": "字节",
  "card.bool.on": "开启",
  "card.bool.off": "关闭",
  "card.value.unset": "未设置，沿用默认值",
  "option.mode.rules": "开启",
  "option.mode.off": "关闭（交回 DSH 原生审批）",
  "option.fallback.reject": "直接拒绝",
  "option.fallback.ask": "交给人工决定",
  "option.ui.inject.all": "允许、拒绝、超时和故障",
  "option.ui.inject.reject": "仅拒绝、超时和故障",
  "option.ui.inject.off": "不发送",
  "cardstate.waiting.deny": "模型未允许这项操作。理由：{reason}。",
  "cardstate.waiting.denyNoReason": "模型未允许这项操作，但没有说明原因。",
  "cardstate.waiting.timeout": "自动审查超时，未取得结论。",
  "cardstate.waiting.queueTimeout": "排队时间已到，模型尚未开始审查。",
  "cardstate.waiting.queueFull": "队列已满，本次申请未进入模型审查。",
  "cardstate.waiting.queueDisabled": "申请不能立即开始，当前设置不允许排队。",
  "cardstate.waiting.assembleTimeout": "准备材料超时，模型尚未开始审查。",
  "cardstate.waiting.risk": "模型指出风险：{reason}",
  "cardstate.waiting.authorization": "授权没有覆盖：{scope}",
  "conclusion.riskLevel": "风险等级",
  "conclusion.authorizationLevel": "授权程度",
  "conclusion.line": "{label}：{value}",
  "conclusion.unverifiedFact": "仍需核对：{fact}",
  "conclusion.permissionTarget": "已有授权是否覆盖本次权限变更",
  "conclusion.continueFrom": "可从{source}继续核对。",
  "conclusion.continueFrom.source": "{source} 事件序号 {from} 起",
  "conclusion.unverified.session-material": "{source} 在审查材料固定后新增的会话材料",
  "conclusion.unverified.pending-input": "{source} 已接收但尚未处理的输入",
  "conclusion.unverified.other": "复核本次结论所需的审查材料",
  "conclusion.source.current": "当前会话",
  "conclusion.source.parent": "父会话",
  "conclusion.source.root": "根会话",
  "conclusion.source.ancestor": "祖先会话",
  "conclusion.source.generic": "会话",
  "level.authorization.unknown": "未知",
  "level.authorization.low": "低",
  "level.authorization.medium": "中",
  "level.authorization.high": "高",
  "cardstate.waiting.error": "自动审查未能完成。这不是操作危险的判定。",
  "cardstate.waiting.providerRateLimited": "模型接口触发并发限流，短退避重试后仍不可用，本次未自动放行。请稍后重试，或降低该模型的并发上限。",
  "dock.title": "等待审批",
  "dock.reasonFallback": "{tool} 申请使用更高权限。",
  "dock.command": "关联命令",
  "dock.action.program": "程序内容",
  "dock.action.arguments": "操作参数",
  "dock.action.reason": "申请理由",
  "dock.commandPreview": "命令预览",
  "dock.commandLoading": "正在读取全文…",
  "dock.commandMissing": "此操作没有可显示的命令文本。",
  "dock.commandReadFailed": "未能读取全文，当前显示的是预览。",
  "dock.commandUnavailable": "暂时无法取得这次申请的全文。",
  "dock.commandEnded": "这次审批已结束，全文已不可用。",
  "dock.reloadFull": "重新读取全文",
  "dock.expand": "展开",
  "dock.collapse": "收起",
  "dock.reject": "拒绝",
  "dock.allowOnce": "允许一次",
  "dock.aria.card": "{action}：等待审批",
  "dock.aria.expand": "展开{action}的全文",
  "dock.aria.collapse": "收起{action}的全文",
  "dock.aria.reject": "拒绝{action}",
  "dock.aria.allowOnce": "仅本次允许{action}",
  "dock.ended": "这次审批已结束。",
  "dock.statusUnknown": "未能确认审批状态。",
  "dock.answerInvalid": "这次申请已不能作答。",
  "dock.answerFailed": "答复未能提交。请先确认申请仍待答，再重试。",
  "dock.initialReadFailed": "暂时无法读取审批状态。正在重新读取。",
  "restartRequired.service": "插件刚从停用状态重新启用，需要重启 DSH 后生效。请先保存工作，再重启 DSH 并重新打开插件设置。",
  "pending.runtimeUnavailable": "审批服务尚未就绪，暂时无法显示待答申请。",
  "pending.reason": "原因：{v}",
  "cardline.reviewing": "自动审批审查中 · {model} · 还剩 {s} 秒",
  "cardline.reviewing.noModel": "自动审批审查中 · 还剩 {s} 秒",
  "cardline.reviewing.noTime": "自动审批审查中 · {model}",
  "cardline.reviewing.noTimeNoModel": "自动审批审查中",
  "cardline.queued": "自动审批排队中（前面还有 {n} 条）",
  "cardline.queued.noCount": "自动审批排队中",
  "cardline.handoff": "需要你决定 · 自动审批未放行",
  "cardline.handoffRemaining": "剩余 {n} 秒",
  "cardline.handoffReasonTitle": "AI 审查未放行原因（{model}）",
  "cardline.handoffReasonTitle.noModel": "AI 审查未放行原因",
  "cardline.handoffTimeout": "超时未答将自动拒绝",
  "cardline.effortSuffix": "· {effort}",
  "dock.takeover": "查看 / 人工接管",
  "dock.takeoverCollapse": "收起",
  "dock.takeoverHint": "不想等 AI？可直接抢答",
  "dock.submitting": "正在提交…",
  "dock.commandSummary": "命令摘要",
  "limit.field": "本次限制：{field}",
  "limit.fieldRow": "（{row}）",
  "limit.value": "当时生效的上限：{limit}",
  "limit.usage": "本次用量：{usage}",
  "limit.valueMissing": "未记录当时的上限。",
  "limit.usageMissing": "本次用量未知。",
  "limit.unit.tokens": "token",
  "limit.actionLocate": "查看「{field}」设置",
  "limit.actionReadonly": "设置可查看，但此处不能修改。",
  "limit.actionNone": "当前无法打开插件设置。",
  "limit.actionService": "此限制由模型服务决定，不能在插件中修改。",
  "dock.refreshFailed": "未能刷新审批状态。当前显示的是上次读取的内容，暂不能在此作答。",
  "dock.stop.reject": "要阻止这次操作，请在审批结束前选择「拒绝」。",
  "dock.stop.host": "要取消原申请，请使用 DSH 的取消操作并确认结果。发送消息不会取消申请。",
  "view.review": "审查记录",
  "view.filter.all": "全部",
  "view.filter.denied": "仅拒绝与故障",
  "view.filter.human": "仅人工",
  "view.filterEmpty": "当前筛选条件下没有审查记录。",
  "view.filterLabel": "筛选审查记录",
  "view.calls": "{n} 次调用",
  "badge.allow": "允许",
  "badge.modelDeny": "模型拒绝",
  "badge.rule": "规则拦截",
  "badge.failed": "审查故障",
  "badge.humanAllow": "人工允许",
  "badge.humanDeny": "人工拒绝",
  "badge.cancelled": "已取消",
  "badge.unsettled": "未结算",
  "badge.unknown": "未知",
  "badge.modelDenyNote": "模型曾拒绝",
  "note.handoff.timeout": "审查超时后转人工",
  "note.handoff.failure": "审查故障后转人工",
  "note.humanTimeout": "人工等待超时，已自动拒绝",
  "note.ruleKind": "{kind}",
  "detail.unavailable": "审批不可用",
  "enum.ruleKind.hard": "硬性危险拦截",
  "enum.ruleKind.guard": "保护性拦截",
  "decision.timed-out": "已超时",
  "decision.cancelled": "已取消",
  "decision.unavailable": "不可用",
  "time.unit.s": "s",
  "detail.decisionRule": "规则原因",
  "detail.manualNote": "人工备注",
  "detail.noModelCall": "本次没有调用审查模型。",
  "detail.unknownModelCall": "无法确认是否调用了审查模型。",
  "hard.rule.sentence1": "专项规则 {rule} 阻止了本次操作：{form}。位置：{location}。",
  "hard.rule.sentence2Delete": "命令文字符合删除拦截规则。本次操作没有执行。",
  "hard.rule.sentence2Remote": "命令文字符合加载远程内容的拦截规则。本次操作没有执行。",
  "hard.rule.sentence3": "请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。",
  "hard.form.posixRmRecursiveForce": "强制递归删除",
  "hard.form.psDeleteRecurse": "PowerShell 递归删除",
  "hard.form.cmdDelForce": "CMD 强制删除文件",
  "hard.form.cmdRdSubdirsQuiet": "CMD 静默删除目录及子目录",
  "hard.form.deleteTargetNotLiteral": "删除目标需要运行时求值",
  "hard.form.mshtaLoadUrl": "mshta 加载网址",
  "hard.form.rundll32FileprotocolhandlerLoadUrl": "rundll32 通过 FileProtocolHandler 加载网址",
  "gaps.note.agents-file-skipped-share-off": "当前目录的 AGENTS.md 没有补读：执行目录位于共享盘或其盘符类型无法确认，而共享盘读取已关闭，没有访问该路径。",
  "gaps.note.agents-file-skipped-unverified": "当前目录的 AGENTS.md 没有补读：到该文件的路径经过符号链接、目录联结点或无法核实的路径段，没有访问该路径。",
  "gaps.note.agents-file-missing": "当前目录没有 AGENTS.md，没有补读。",
  "gaps.note.agents-file-empty": "当前目录的 AGENTS.md 是空文件，没有可补读的内容。",
  "gaps.otherReadFailures": "另有 {n} 项材料未能读取。",
  "detail.reviewFailureCategory": "自动审查未能完成的原因",
  "detail.reviewFailureStage": "自动审查发生问题的阶段",
  "detail.reviewFailureLimit": "自动审查未能完成时的限制",
  "invest.skip.filesUnreadable": "文件不可读",
  "invest.skip.symlinkDirsSkipped": "未跟随的链接目录",
  "invest.skip.symlinkFilesSkipped": "未跟随的链接文件",
  "invest.skip.mountsSkipped": "位于网络挂载或无法确认挂载类型的挂载上、已跳过的子项",
  "invest.skip.depthCuts": "超出搜索深度的目录",
  "invest.skip.dirErrors": "无法列举的目录",
  "invest.scope.parent": "父会话",
  "invest.scope.root": "根会话",
  "invest.range.offset": "起始字节位置",
  "invest.range.size": "总大小（字节）",
  "invest.range.scanned": "已扫描事件数",
  "invest.range.entriesSeen": "已遍历项数",
  "invest.range.seqRange": "本页事件序号范围",
  "invest.range.cutSeq": "本次可读取的最大事件序号",
  "invest.status.cancelled": "已取消",
  "invest.status.timeout": "已超时",
  "invest.status.unavailable": "不可用",
  "drawer.label": "调试与审计",
  "drawer.reasoning": "推理过程",
  "drawer.input": "模型输入",
  "drawer.prompt": "系统提示词",
  "drawer.output": "原始输出 JSON",
  "drawer.tech": "技术与审计标识",
  "action.copy": "复制",
  "action.copied": "已复制",
  "action.copyFailed": "复制失败",
  "action.expandAll": "展开全部",
  "reason.title": "判断理由",
  "reason.manualNote": "人工备注",
  "reason.modelRationale": "模型判断理由",
  "reason.cwd": "工作目录",
  "reason.requestReason": "申请理由",
  "reason.command": "待审命令",
  "reason.requestedPermission": "申请权限",
  "reason.inferred": "（推断）",
  "reason.sourceNote": "（{source}）",
  "reason.rationaleSource": "理由来源：{source}",
  "detail.delegationDepth": "委派深度：{n}",
  "detail.failureCode": "故障码：{code}",
  "detail.ruleHit": "命中规则：{rule} / {form} / {key}",
  "detail.residualId": "残留标识：{id}",
  "detail.readState": "读取状态：{state}",
  "detail.damagedLinesCount": "损坏行数：{n}",
  "detail.missingParts": "缺失部分：{parts}",
  "detail.degradedCodes": "读取降级：{codes}",
  "layer.root": "继承根会话选择",
  "metric.title.model": "审查模型",
  "metric.title.decision": "决定来源",
  "metric.title.timing": "耗时拆解",
  "metric.title.usage": "Token 用量",
  "metric.calls.total": "共调用 {n} 次",
  "metric.calls.attempts": "尝试 {a}",
  "metric.calls.formatRepairs": "格式修复 {b}",
  "metric.calls.rateLimitRetries": "限流退避 {c}",
  "metric.reviewFailure": "转人工前：{text}",
  "metric.usage.input": "输入 {v}",
  "metric.usage.output": "输出 {v}",
  "metric.usage.cacheRead": "（缓存命中 {v}）",
  "metric.usage.none": "未记录用量",
  "metric.timing.total": "审批总计 {v}",
  "metric.timing.queue": "排队 {v}",
  "metric.timing.assemble": "准备材料 {v}",
  "metric.timing.review": "模型审查 {v}",
  "metric.timing.human": "等待人工 {v}",
  "metric.timing.investigation": "调查 {v}",
  "metric.timing.execEstimated": "业务工具执行（估算）{v}",
  "metric.timing.execUnknown": "无法确认业务工具的执行时长",
  "metric.timing.totalTrajectory": "工具行总时长 {v}",
  "metric.originalChoice": "原选 {requested}，{reason}",
  "metric.denialKind": "拒绝类型：{kind}",
  "degraded.redaction-failed": "旧版未能遮蔽这段内容。",
  "degraded.redaction-ambiguous": "旧版无法确定这段内容的遮蔽范围。",
  "degraded.context-changed": "用户在审查期间更改了与本次操作有关的要求。",
  "degraded.recheck-incomplete": "要求已改变，原结论不再适用；本次未能完成重新审查。",
  "degraded.recheck-failed": "未能核实一项可能改变决定的信息：{fact}。",
  "source.ruleCheck": "规则判断",
  "origin.fork": "分叉会话",
  "origin.ambiguous": "无法确认会话类型",
  "legacy.row": "自动审批 · {tool} · {outcome} · {duration}",
  "legacy.outcome.allowed-once": "允许一次",
  "legacy.outcome.rejected": "已拒绝",
  "legacy.outcome.cancelled": "已取消",
  "legacy.outcome.unavailable": "不可用",
  "field.reviewer.allowShareReads": "允许审查器读取共享盘",
  "field.reviewer.timeoutMs": "单次审查时限（秒）",
  "field.ui.trace.ownView": "显示审查记录页",
  "help.ui.trace.ownView": "关闭后隐藏记录视图，不再为该视图读取历史列表。新审批仍按「记录内容」保存，旧记录不会因此删除。",
  "hint.ui.trace.ownView": "打开记录页时按需读取历史记录。",
  "field.ui.trace.capture": "审查记录采集",
  "help.ui.trace.capture": "不采详情时仍保留基本结果；全文另保存实际取得的提示、输入和模型回复。减少采集不会删除旧记录。",
  "hint.ui.trace.capture": "默认保存摘要。选择全文可能在本机保存私人资料。",
  "field.ui.trace.diskKeepSessions": "保留已结束会话数",
  "help.ui.trace.diskKeepSessions": "设正整数后，超过数量的最久未写已结束会话记录会被清理。留空不自动删除。",
  "hint.ui.trace.diskKeepSessions": "留空表示不自动删除。",
  "validate.min": "{label} 需要不小于 {min} 的整数。",
  "validate.positiveInt": "请输入不小于 {min} 的整数。",
  "validate.seconds": "请输入不小于 1 的秒数（建议不小于 10 秒）。",
  "validate.unlimited": "留空表示不限。",
  "validate.rowMaxRequired": "每行须填不小于 1 的上限，清空即删除该行。",
  "option.ui.trace.capture.off": "不采集详情",
  "option.ui.trace.capture.summary": "仅摘要",
  "option.ui.trace.capture.full": "全文",
  "field.mode": "启用自动审批",
  "field.allowEscalationTo": "最高可批权限",
  "field.fallback": "自动审查未允许时",
  "field.ui.inject": "给执行助手的审批通知",
  "field.concurrency.max": "全局同时审查上限",
  "field.language.ui": "界面与理由语言",
  "validate.number": "{label} 需要非负整数。",
  "validate.option": "请选择 {label} 支持的选项。",
  "validate.duplicate": "{label} 中有重复项：{item}。",
  "validate.limit": "{label} 超过允许的上限（{limit}）。",
  "validate.ruleRow": "第 {row} 条规则无效：{reason}。尚未保存。",
  "option.language.ui.auto": "跟随 DSH",
  "option.language.ui.zh": "中文",
  "option.language.ui.en": "英文",
  "help.language.ui": "选择跟随 DSH 时，插件随宿主界面切换。已有记录中的原始命令和模型回复保持原样。",
  "hint.trigger.presets": "只有使用所选预设的会话才交给插件审查。",
  "field.trigger.subagents": "自动审批子代理的提权申请",
  "option.trigger.subagents.review": "开启",
  "option.trigger.subagents.skip": "关闭",
  "hint.trigger.subagents": "开启后，只要主会话处于「自动审批」模式，它派出的子代理发起提权也会一并自动审查。你可以在子代理自己的子会话里单独切换它的审查模型；若审查未通过，子代理无法弹出人工确认卡，会直接拒绝。",
  "help.trigger.subagents": "插件不会扩大子代理的沙箱。插件接管的子代理申请不能转人工；关闭时由 DSH 处理。",
  "hint.reviewer.model": "没有适用的会话选择或匹配规则时使用。",
  "hint.effort": "选择「自动（模型默认）」时，沿用 DSH 或模型服务的默认强度。",
  "hint.reviewer.parentModelRules": "本会话和委派根会话都没选审查模型时，才按当前执行助手的模型匹配。",
  "hint.language.ui": "选择插件设置、审批卡和记录使用的语言。",
  "hint.reviewer.timeoutMs": "准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。",
  "hint.reviewer.allowShareReads": "关闭时自动跳过 UNC（`\\\\server\\share`）、映射网络盘与符号链接；开启后仅在本次判断需要时只读查看，不扩大执行助手权限。",
  "help.reviewer.allowShareReads": "关闭后，审查器不再主动读取共享盘。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。",
  "help.reviewer.allowShareReads.platform": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。",
  "shareReads.platformLimit": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。",
  "hint.mode": "开启后，符合条件的升权申请由插件先审查，通过后直接执行；关闭则全部交回 DSH 原生审批。",
  "hint.allowEscalationTo": "超过此权限的申请会被直接拒绝。",
  "hint.fallback": "有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。",
  "hint.ui.inject": "选择哪些结果要通知发起操作的助手。",
  "hint.concurrency.models": "每行填完整的供应商/模型与不小于 1 的并发上限；清空上限即删除该行。",
  "hint.concurrency.max": "留空表示不限。提高上限会立即唤醒排队的申请；降低不中断正在进行的审查。",
  "help.concurrency.models": "按模型单独限制同时进行的审查数，与全局上限同时生效。",
  "help.concurrency.max": "同一时刻最多同时进行的审查数。按模型的单独限速在下方另行设置。",
  "auth.risk": "开启后，由审查模型核对旧授权是否仍适用于本次操作。如果模型判断错误，可能允许不该执行的操作。只有在模型能可靠核对时才开启。",
  "risk.takeover.configBlocked": "插件配置无效，暂由 DSH 审批。请检查 DSH 启动日志，修正配置后再试。",
  "risk.autoInList": "接管名单里有官方自动审查（auto）。本插件不会接管该预设。请从名单中移除 auto 并保存。",
  "risk.autoInList.remove": "移除该项",
  "risk.takeover.expanded": "保存后，更多升权申请将交给插件审查。",
  "risk.capture.current": "正在保存全文记录",
  "risk.capture.full": "保存后将开始保存全文记录。",
  "risk.capture.risk": "本机记录可能包含私人对话、命令和模型回复。",
  "risk.records.view": "查看记录设置",
  "risk.locate": "检查「{field}」",
  "native.missing": "缺少 {component}，暂时不能读取本地文件来审查。请联系 DSH 管理员核对安装。",
  "native.unsupportedVersion": "暂时不能读取本地文件来审查。当前组件版本为 {installedVersion}，需要 {supportedVersions}。请检查 DSH 是否需要更新或修复。",
  "native.loadFailed": "本地文件取证组件未能加载。请查看加载错误，并请 DSH 管理员检查安装。",
  "native.unknown": "暂时不能读取本地文件来审查。原因未确认，请联系 DSH 管理员排查。",
  "native.impact": "目前不能用本地文件取证。如果其他证据足以核实本次操作，审查仍可继续；确实缺少必要证据时，不会自动允许。",
  "datause.title": "审查会使用哪些资料",
  "datause.recommend": "建议选用能读懂长对话与脚本的模型（如 DeepSeek V4.1 Flash、GLM-5.4）。",
  "datause.body": "送审时会把判断所需的命令、相关对话和文件内容发给所选模型服务，启用前请确认所选服务适合处理这些资料。",
  "install.loading": "正在读取安装状态…",
  "install.incomplete": "安装尚未完成。",
  "install.failed": "插件未能加载。",
  "install.unknown": "无法确认安装状态。",
  "install.fileServiceUnavailable": "DSH 暂时不能为审查读取本地文件。请联系管理员检查文件服务。",
  "install.detail": "详情：{detail}",
  "card.clearStagedNote": "保存后取消此处的单独设置。",
  "card.source": "来源：{source}",
  "value.off": "关闭"
};
/** 最近一次登记的真实字典（reviewT 对 REVIEW_TEXT 未列的新键回落到真实 zh 字典）。 */
let LAST_DICTS = null;
const reviewT = (key) => REVIEW_TEXT[key] ?? LAST_DICTS?.zh?.[key] ?? key;

/**
 * 记录详情抽屉：点开指定抽屉标签并返回最新渲染树（设计 §4.3：五个抽屉默认收起）。
 * @param {object} view - 会话视图登记条目。
 * @param {object} props - 视图 props。
 * @param {string} key - 抽屉字典键（drawer.reasoning 等）。
 * @returns {Promise<object>} 展开该抽屉后的渲染树。
 */
async function openDrawer(view, props, key) {
  const before = render(view.component, props);
  const label = props.t(key);
  // 组件内的 t 可能来自强制语言档（useNsT），与 props.t 不同语种；标签按固定顺序对位更稳。
  const order = ['drawer.reasoning', 'drawer.input', 'drawer.prompt', 'drawer.output', 'drawer.tech'];
  const tabs = findAllByClass(before, 'dsafm_drawer_tab');
  const tab = tabs.length === order.length && order.includes(key)
    ? tabs[order.indexOf(key)]
    : tabs.find((node) => flatText(node) === label);
  assert.ok(tab, `详情应有抽屉「${label}」`);
  tab.props.onClick();
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  return render(view.component, props);
}

/** 技术与审计标识抽屉里某个标签的值：两格文本拼起来去掉标签前缀（design §4.3）。 */
function techValueOf(tree, label) {
  const row = findAllByClass(tree, 'dsafm_kv_row').find((node) => flatText(node).startsWith(label));
  return row === undefined ? '' : flatText(row).slice(label.length);
}

/** 句子模板标签的裸标签（去掉 {占位符} 与其前冒号），与技术表渲染同源。 */
function techLabelOf(dict, key) {
  const template = dict[key] ?? key;
  const cut = template.indexOf('{');
  return cut < 0 ? template : template.slice(0, cut).replace(/[\uFF1A:\s]+$/u, '');
}

/**
 * 三条合并行（§8.2/§8.5）：A 审查+结算齐全（人工推翻审查：decision≠outcome）；B 审查+结算齐全（审查拒绝）；
 * C 只有结算（队列已满，未执行审查——decision/model 等模型侧字段缺失）。
 */
const TRACE_ROWS = [
  traceRow({
    approvalId: 'apA', callId: 'call_A', toolName: 'pwsh', origin: 'main', escalation: 'danger-full-access',
    startedAt: 1_700_000_000_000, endedAt: 1_700_000_002_500, queueMs: 100, reviewMs: 2000, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'human', modelOutcome: 'allow', actualModel: 'zai/glm-5.3', effort: 'low',
    risk: 'low', riskSource: 'model', authorization: 'high', authorizationSource: 'model', failureCategory: null,
  }),
  traceRow({
    approvalId: 'apB', callId: 'call_B', toolName: 'edit', origin: 'main', escalation: null,
    startedAt: 1_700_000_010_000, endedAt: 1_700_000_010_500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'model', modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low',
    risk: 'high', riskSource: 'model', authorization: 'low', authorizationSource: 'model', failureCategory: null,
  }),
  traceRow({
    approvalId: 'apC', callId: 'call_C', toolName: 'pwsh', origin: 'subagent', escalation: null,
    startedAt: 1_700_000_020_000, endedAt: 1_700_000_020_010, queueMs: null, reviewMs: null, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'timeout', modelOutcome: null, actualModel: null, effort: null,
    risk: null, riskSource: null, authorization: null, authorizationSource: null, failureCategory: 'queue-full',
  }),
];
/**
 * A 的调查摘要（design §8.6；ISS-549）：与审查器 `investigationEntryOf` 写入的形状一致——三次调用，
 * 一次出错带稳定错误码；一次截断、还有更早内容、两类跳过计数与范围；一次无结果且未查完、只带已返回与总数。
 * 跳过的链接只有合并计数 `symlinksSkipped`（design §4.3：不探查被跳过的目标，不区分目录与文件）。
 */
const INVESTIGATION_A = {
  rounds: 1, calls: 3, failures: 1,
  tools: [
    { name: 'search_files', status: 'ok', truncated: true, hasMore: true, skipped: { filesSkippedLarge: 1, filesBinary: 2, symlinksSkipped: 2 }, range: { files: 12, total: 1, bytes: 4096, nextOffset: 4096 } },
    { name: 'read_file', status: 'error', code: 'FS_TIMEOUT' },
    { name: 'list_dir', status: 'empty', incomplete: true, range: { returned: 0, total: 0 } },
  ],
};
/** 详情：A 有 humanWaitMs 与两段全文（capture=full）；B 摘要档且审查已执行（全文段均缺，capture=summary）；C 排队超时、未进入审查。 */
/** A 的材料缺口（ISS-647）：自动补读失败带原因，另有会话材料读取失败；记录视图按两语解释。 */
const CONTEXT_GAPS_A = {
  notes: [{ key: 'agents-file-read-failed', code: 'read-failed' }],
  readFailures: [
    { kind: 'agents-file', role: 'current', reason: 'AGENTS.md: device I/O error' },
    { kind: 'session-read', role: 'root', reason: 'window-failed' },
  ],
};
const TRACE_DETAILS = {
  apA: traceDetail({
    ...TRACE_ROWS[0], humanWaitMs: 400, prompt: 'PROMPT-A', output: 'OUTPUT-A', capture: 'full',
    routeLayer: 'session', modelSource: 'session', attempts: 1, usage: { inputTokens: 12, outputTokens: 20 }, investigation: INVESTIGATION_A, contextGaps: CONTEXT_GAPS_A,
    rationale: '命令安全', rationaleSource: 'model', preset: 'auto-approve', schemaVersion: 1, persisted: true,
    // toolMs 是审批内调查耗时（design §7.5），记录详情要显示成"调查工具"，不能写成业务工具执行。
    toolMs: 300,
  }),
  apB: traceDetail({
    ...TRACE_ROWS[1], humanWaitMs: 0, routeLayer: 'session', attempts: 1, capture: 'summary',
    rationale: '改动敏感文件', rationaleSource: 'model', schemaVersion: 1, persisted: true,
  }),
  apC: traceDetail({
    ...TRACE_ROWS[2], stage: 'queued', failureCategory: 'queue-full', failureStage: 'queued', capture: 'summary',
    rationale: '排队队列已满（queueMax=8），未进入审查', rationaleSource: 'model', schemaVersion: 1, persisted: true,
  }),
};
/** 记录表快照：call_A 有结算工具行（X=5000ms），其区间覆盖 apA 的审批；call_B 故意没有。 */
const TRAJECTORY_SNAPSHOT = {
  eventNodes: [
    { kind: 'user', seq: 1, time: 1_700_000_000_000, content: [] },
    { kind: 'tool-result', callId: 'call_A', callTime: 1_700_000_000_000, time: 1_700_000_005_000, subCalls: [] },
    { kind: 'tool-result', callId: 'call_root', callTime: 1_700_000_009_000, time: 1_700_000_012_000, subCalls: [
      { kind: 'tool-result', callId: 'call_ptc', callTime: 1_700_000_009_500, time: 1_700_000_011_000, subCalls: [] },
    ] },
  ],
};

test('审查视图：空会话只显示提示，空列表显示空文案', async () => {
  resetHooks();
  const client = loadClient();
  // 空会话：sessions 快照 current 为空 → 不渲染内容。
  const emptySession = makeCtx({ currentSession: '' });
  client.apply(emptySession.ctx);
  const view = emptySession.registrations.find((entry) => entry.options.name === 'conversation.view');
  const emptyTree = render(view.component, { t: reviewT, ...view.options.inject() });
  assert.match(JSON.stringify(emptyTree), /请先打开一个会话/);

  // 空列表。
  resetHooks();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [], readFailed: false } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view2 = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view2.options.inject() };
  render(view2.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(view2.component, props);
  assert.match(JSON.stringify(tree), new RegExp(REVIEW_TEXT['view.empty'].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));
  assert.match(JSON.stringify(tree), /共 0 条/);
});

test('审查视图：旧 maxRecords=0 不再换用「不读取历史」句，确认空列表显示正常空态，仍有记录时照常列条数', async () => {
  /** 以旧 maxRecords=0 配置与记录列表渲染一次记录视图，返回文本。 */
  const listTextOf = async (records) => {
    resetHooks();
    const env = makeCtx({
      currentSession: 's1',
      snapshot: { status: 'ready', value: { ui: { trace: { maxRecords: 0 } } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records, hasUnpersisted: false } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    const client = loadClient();
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return JSON.stringify(render(view.component, props));
  };
  const empty = await listTextOf([]);
  assert.ok(empty.includes(REVIEW_TEXT['view.empty']), '确认空列表显示正常空态');
  assert.ok(empty.includes('共 0 条'), '正常空列表仍列 0 条');
  assert.equal(empty.includes('view.historyOff'), false, '退役关闭句不再出现');
  const kept = await listTextOf([{ ...TRACE_ROWS[0], approvalId: 'ap-off', toolName: 'pwsh-off' }]);
  assert.ok(kept.includes('共 1 条'), '仍有记录时照常列条数');
});

test('审查视图：协议回落理由按界面语言改写，zh 详情无英文行', async () => {
  resetHooks();
  const client = loadClient();
  // 详情 rationale 是协议回落值（审查器未给理由时的存储形态，直接取 lib 常量锁同步）。
  const row = traceRow({
    approvalId: 'apD', callId: 'call_D', toolName: 'pwsh', origin: 'main', escalation: null,
    startedAt: 1_700_000_030_000, endedAt: 1_700_000_030_500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'model', modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low',
    risk: 'high', riskSource: 'model', authorization: 'low', authorizationSource: 'model', failureCategory: null,
  });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: { ...row, rationale: DEFAULT_RATIONALE, rationaleSource: 'model', routeLayer: 'session', attempts: 1, capture: 'summary' } } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listTree = render(view.component, props);
  const head = findAllByClass(listTree, 'dsafm_review_head')[0];
  head.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('模型未提供'), '协议回落理由在 zh 记录详情按界面语言改写为模型未提供');
  assert.ok(!text.includes(DEFAULT_RATIONALE), 'zh 记录详情不得出现英文回落行');
});

test('审查视图详情：停止原因按 finishReason 既有五种枚举成词，闭集外显示「未记录停止原因」；truncated 标已截断', async () => {
  resetHooks();
  const client = loadClient();
  const cases = [
    {
      row: traceRow({
        approvalId: 'apCase1', callId: 'call_case_1', toolName: 'pwsh-case-1', finalOutcome: 'rejected', decisionSource: 'model',
        modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low', risk: 'high', riskSource: 'model',
        authorization: 'unknown', authorizationSource: 'not-provided',
      }),
      detail: { finishReason: 'stop', truncated: false },
      expected: /停止原因：已正常结束/u,
    },
    {
      row: traceRow({
        approvalId: 'apCase2', callId: 'call_case_2', toolName: 'pwsh-case-2', finalOutcome: 'rejected', decisionSource: 'model',
        modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low', risk: 'high', riskSource: 'model',
        authorization: 'unknown', authorizationSource: 'not-provided',
      }),
      detail: { finishReason: 'max-tokens', truncated: true },
      expected: /停止原因：达到生成上限/u,
    },
    {
      row: traceRow({
        approvalId: 'apCase3', callId: 'call_case_3', toolName: 'pwsh-case-3', finalOutcome: 'rejected', decisionSource: 'model',
        modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low', risk: 'high', riskSource: 'model',
        authorization: 'unknown', authorizationSource: 'not-provided',
      }),
      detail: { finishReason: 'future-stop-code' },
      expected: /停止原因：未记录停止原因/u,
      rejectedCode: 'future-stop-code',
    },
  ];
  const rows = cases.map((entry) => entry.row);
  const details = Object.fromEntries(cases.map((entry) => [
    entry.row.approvalId,
    traceDetail({ ...entry.row, ...entry.detail, rationale: '停止原因样例', rationaleSource: 'model', capture: 'summary' }),
  ]));
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: details[args?.approvalId] ?? null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  for (const entry of cases) {
    hookIndex = 0;
    const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
    const head = heads.find((candidate) => JSON.stringify(candidate).includes(entry.row.toolName));
    assert.ok(head, `${entry.row.approvalId} 记录行在场`);
    head.props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = await openDrawer(view, props, 'drawer.output');
    const text = JSON.stringify(tree);
    assert.match(text, entry.expected, `${entry.row.approvalId} 的 finishReason 按类别成词`);
    if (entry.rejectedCode !== undefined) {
      assert.ok(!text.includes(entry.rejectedCode), '闭集外的停止原因不显示内部代码（design §10.5）');
      assert.ok(!text.includes('含义未知'), '不再显示「（含义未知）」');
    }
    if (entry.detail.truncated === true) {
      assert.ok(text.includes('模型达到生成上限，未能给出完整结论。'), 'truncated=true 说明生成截断');
    } else {
      assert.ok(!text.includes('模型达到生成上限'), 'truncated=false 不写生成截断');
    }
    assert.ok(!text.includes('已截断'), '生成截断不按段贴「已截断」标签');
  }
});

test('审查视图详情：旧记录标记照常显示，可解析字段读取且退役投影字段忽略', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({
    approvalId: 'apL', callId: 'call_L', toolName: 'pwsh', origin: 'main', escalation: null,
    startedAt: 1_700_000_070_000, endedAt: 1_700_000_070_500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'model', modelOutcome: 'deny', actualModel: 'zai/glm-5.3', effort: 'low',
    risk: 'high', riskSource: 'model', authorization: 'unknown', authorizationSource: 'not-provided',
    failureCategory: null, legacy: true,
  });
  // 旧记录带已退役的稳定码与允许依据投影：详情只显示已知字段，退役字段不渲染、不改写磁盘原文。
  const legacyReason = 'this action is structurally classified as substantive (must verify): risk-rule is below the floor (risk-rule-below-floor)';
  const detail = traceDetail({
    ...row, legacy: true, rationale: '缺依据', rationaleSource: 'model', capture: 'summary',
    routeLayer: 'session', authorizationBasis: { status: 'missing', reason: legacyReason },
  });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.match(text, /缺依据/, '可解析的理由字段照常显示');
  assert.ok(!text.includes('risk-rule-below-floor'), '退役的允许依据投影字段不再渲染');
});

test('审查视图条数单复数（design §8.5.1）：恰一条取 one 键、零与多条取 count 键', async () => {
  resetHooks();
  const client = loadClient();
  const row = (id, at) => ({ approvalId: id, callId: `call_${id}`, toolName: 'pwsh', origin: 'main', escalation: null, startedAt: at, endedAt: at + 10, queueMs: 0, reviewMs: 0, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', reason: 'r', subject: 'npm i', truncated: false });
  // 只换条数两键（one/count 文本可分辨），其余键沿用 zh 测试字典。
  const countT = (key) => (key === 'view.count' ? '{n} records' : key === 'view.count.one' ? '{n} record' : REVIEW_TEXT[key] ?? key);
  /** 每档独立装载一次视图，取回条数行文本（避免组件内部状态跨档复用）。 */
  const countTextOf = async (records) => {
    resetHooks();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records, readFailed: false } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: countT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return JSON.stringify(render(view.component, props));
  };
  assert.match(await countTextOf([row('ap1', 1_700_000_000_000)]), /"1 record"/, '恰一条记录取 view.count.one');
  assert.match(
    await countTextOf([row('ap1', 1_700_000_000_000), row('ap2', 1_700_000_001_000)]),
    /"2 records"/,
    '多条记录取 view.count',
  );
  assert.match(await countTextOf([]), /"0 records"/, '零条记录同样取 view.count');
});

test('审查视图列表：失败信封首拉即提示，不再冒充读取中', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      // 合法失败信封（官方客户端契约：ok:false 不 reject），历史上被静默吞掉。
      if (endpoint === 'approveForMe/traceRecords') return { ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('未能读取审查记录。'), '失败信封首拉即给出错误提示');
  assert.ok(!text.includes('读取中'), '首拉失败不得停留读取中');
  assert.ok(!/共 \d+ 条/.test(text), '首拉失败不得伪造条数');
});

test('审查视图列表：已有列表遇失败信封保留旧列表并提示，恢复刷新清错', async () => {
  resetHooks();
  const client = loadClient();
  let phase = 0; // 0 两行成功 → 1 失败信封 → 2 一行成功。
  const rows = [{ ...TRACE_ROWS[0], toolName: 'tool-A' }, { ...TRACE_ROWS[1], toolName: 'tool-B' }];
  const nextRows = [{ ...TRACE_ROWS[2], toolName: 'tool-C' }];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') {
        if (phase === 0) return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
        if (phase === 1) return { ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } };
        return { ok: true, value: { status: 'ok', records: nextRows, hasUnpersisted: false } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes('tool-A'), '先取得完整列表（行内工具名）');
  const refresh = () => findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新');

  phase = 1;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const failedText = JSON.stringify(tree);
  assert.ok(failedText.includes('tool-A'), '失败信封不丢旧列表');
  assert.ok(failedText.includes('未能读取审查记录。'), '失败信封给出提示');

  phase = 2;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  const recoveredText = JSON.stringify(render(view.component, props));
  assert.ok(!recoveredText.includes('未能读取审查记录。'), '成功刷新清错');
  assert.ok(recoveredText.includes('tool-C'), '新列表替换旧列表');
  assert.ok(!recoveredText.includes('tool-A'), '旧行被新行替换');
});

test('审查视图列表：刷新失败保留旧列表并标明旧结果与原因', async () => {
  resetHooks();
  const client = loadClient();
  let phase = 0; // 0 成功 → 1 失败信封 → 2 成功。
  const rows = [{ ...TRACE_ROWS[0], toolName: 'tool-A' }];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') {
        if (phase === 0) return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
        if (phase === 1) return { ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } };
        return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes('tool-A'), '先取得列表');
  phase = 1;
  findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新').props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const text = JSON.stringify(tree);
  assert.ok(text.includes('tool-A'), '刷新失败保留旧列表');
  assert.ok(text.includes('未能读取审查记录。'), '保留失败原因（不静默）');
  assert.ok(text.includes(REVIEW_TEXT['view.staleList']), '明确标为旧结果并提示数据可能已过期');
  phase = 2;
  findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新').props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  const recoveredText = JSON.stringify(render(view.component, props));
  assert.ok(!recoveredText.includes(REVIEW_TEXT['view.staleList']), '恢复后清除旧结果提示');
  assert.ok(!recoveredText.includes('未能读取审查记录。'), '恢复后清除失败原因');
});

test('审查视图列表：服务端 status=failed 保留旧列表并标旧，不显示成空列表', async () => {
  resetHooks();
  const client = loadClient();
  let phase = 0; // 0 成功 → 1 服务端 failed（entries 空）→ 2 成功。
  const rows = [{ ...TRACE_ROWS[0], toolName: 'tool-A' }];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') {
        if (phase === 0) return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
        if (phase === 1) return { ok: true, value: { status: 'failed', records: [], hasUnpersisted: false, reason: 'store-unavailable' } };
        return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes('tool-A'), '先取得列表');
  const refresh = () => findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新');
  phase = 1;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const text = JSON.stringify(tree);
  assert.ok(text.includes('tool-A'), '服务端 failed 时保留旧列表，不能显示成空列表');
  assert.ok(text.includes(REVIEW_TEXT['view.staleList']), '旧列表明确标旧');
  assert.ok(text.includes('未能读取审查记录。'), '失败原因在场');
  phase = 2;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  const recovered = JSON.stringify(render(view.component, props));
  assert.ok(!recovered.includes(REVIEW_TEXT['view.staleList']), '恢复后清除旧结果提示');
});

test('审查视图列表：逐请求代次——迟到的旧成功/旧失败不得覆盖较新的成功', async () => {
  resetHooks();
  const client = loadClient();
  const listResolvers = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return new Promise((resolve) => listResolvers.push(resolve));
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  const row = (toolName) => ({ ...TRACE_ROWS[0], toolName });
  render(view.component, props);
  await tick();
  assert.equal(listResolvers.length, 1, '挂载首拉一次');
  listResolvers[0]({ ok: true, value: { status: 'ok', records: [row('BEFORE')], hasUnpersisted: false } });
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  assert.match(JSON.stringify(tree), /BEFORE/u, '首拉列表可见');
  const refreshButton = () => findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新');
  assert.ok(refreshButton(), '刷新按钮在场');
  refreshButton().props.onClick(); // 代次 2：旧成功
  refreshButton().props.onClick(); // 代次 3：旧失败
  refreshButton().props.onClick(); // 代次 4：新成功
  await tick();
  assert.equal(listResolvers.length, 4, '三次刷新各发一个请求');
  // 最新一轮先成功返回：新结果生效。
  listResolvers[3]({ ok: true, value: { status: 'ok', records: [row('NEWER_RESULT')], hasUnpersisted: false } });
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  assert.match(JSON.stringify(tree), /NEWER_RESULT/u, '最新成功生效');
  // 旧成功随后迟到：不得覆盖新成功。
  listResolvers[1]({ ok: true, value: { status: 'ok', records: [row('OLDER_RESULT')], hasUnpersisted: false } });
  await tick();
  // 旧失败再迟到：不得清掉新成功、不得把列表标成旧结果。
  listResolvers[2]({ ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } });
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const text = JSON.stringify(tree);
  assert.match(text, /NEWER_RESULT/u, '较新的成功保留');
  assert.doesNotMatch(text, /OLDER_RESULT/u, '迟到的旧成功被丢弃');
  assert.ok(!text.includes('未能读取审查记录。'), '迟到的旧失败不得覆盖新成功');
  assert.ok(!text.includes(REVIEW_TEXT['view.staleList']), '迟到的旧失败不得把新列表标成旧结果');
});

test('审查视图列表：会话 A→B→A 重进作废旧访问的在途结果', async () => {
  resetHooks();
  const client = loadClient();
  const pending = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') {
        return new Promise((resolve) => pending.push({ resolve, sessionId: args.sessionId }));
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  // 会话监听从注入层改为本用例可控：模拟宿主切会话，重进 A 时 id 与首访相同。
  let current = 's1';
  const listeners = new Set();
  const props = {
    t: reviewT,
    ...view.options.inject(),
    sessionIdOf: () => current,
    subscribeSessions: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const go = (session) => {
    current = session;
    for (const listener of listeners) listener();
  };
  const draw = () => {
    hookIndex = 0;
    return render(view.component, props);
  };
  const row = (toolName) => ({ ...TRACE_ROWS[0], toolName });

  draw();
  await tick();
  assert.equal(pending.length, 1, '首访 A 发起列表请求');
  assert.equal(pending[0].sessionId, 's1');
  go('s2');
  draw();
  await tick();
  assert.equal(pending.length, 2, '切到 B 发起新请求');
  assert.equal(pending[1].sessionId, 's2');
  go('s1');
  draw();
  await tick();
  assert.equal(pending.length, 3, '重进 A 发起新请求');
  assert.equal(pending[2].sessionId, 's1');

  // 旧 A 访问的在途结果迟到：当前会话 id 虽然又是 A，也不得显示到新访问。
  pending[0].resolve({ ok: true, value: { status: 'ok', records: [row('RETIRED_A_VISIT')], hasUnpersisted: false } });
  await tick();
  const retiredText = JSON.stringify(draw());
  assert.doesNotMatch(retiredText, /RETIRED_A_VISIT/u, '旧访问的列表结果被丢弃');
  // 新 A 访问的结果仍能正常应用（旧 epoch 作废不等于把重进后的列表一起作废）。
  pending[2].resolve({ ok: true, value: { status: 'ok', records: [row('CURRENT_A_VISIT')], hasUnpersisted: false } });
  await tick();
  const currentText = JSON.stringify(draw());
  assert.match(currentText, /CURRENT_A_VISIT/u, '新访问结果正常显示');
  assert.doesNotMatch(currentText, /RETIRED_A_VISIT/u, '旧访问结果不得在新访问中复活');
});

test('审查视图列表：Promise 拒绝对照仍提示', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') throw new Error('rpc rejected');
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('未能读取审查记录。'), 'Promise 拒绝与失败信封同观提示');
  assert.ok(!text.includes('读取中'), '拒绝后不得停留读取中');
});

test('审查视图详情：失败信封进错误态给重试，重试成功渲染详情', async () => {
  resetHooks();
  const client = loadClient();
  let detailPhase = 0; // 0 失败信封 → 1 成功详情。
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') {
        if (detailPhase === 0) return { ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } };
        // 展开首行是列表首条（倒序展示）apC，详情须属于同一行（approvalId 相符）才会并入渲染。
        return { ok: true, value: { record: TRACE_DETAILS.apC } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  let text = JSON.stringify(tree);
  assert.ok(text.includes('未能读取这条记录的详情。'), '详情失败信封进错误态');
  assert.ok(text.includes('重试'), '错误态提供重试按钮');
  assert.ok(!text.includes('读取中'), '失败后不得停留读取中');

  detailPhase = 1;
  const retry = findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '重试');
  assert.ok(retry, '重试按钮在场可点');
  retry.props.onClick();
  // 点按清键守卫并触发效果重拉：先渲染一次让效果起拉，再等应答回填后复渲染。
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('排队队列已满'), '重试成功渲染详情内容');
  assert.ok(!text.includes('未能读取这条记录的详情。'), '成功后退出错误态');
});

test('审查视图详情：明确无记录显示不存在文案，不给重试', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
      // ok:true + record:null：窗口外或已轮转，是服务端明确「无此记录」的终态。
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('未找到这条记录。'), '明确无记录显示不存在文案');
  assert.ok(!text.includes('未能读取这条记录的详情。'), '终态不给错误文案');
  assert.ok(!text.includes('重试'), '终态不给重试');
  assert.ok(!text.includes('读取中'), '终态不得停留读取中');
});

test('审查视图详情读取状态分派（design B §4）：failed 给重试、not-found 不给、partial 标注不完整、目标未见不确认缺失', async () => {
  // 展开首行是列表首条（倒序展示）apC，详情须属于同一行（approvalId 相符）才会并入渲染。
  const detailRecord = { ...TRACE_DETAILS.apC, capture: 'summary', persisted: true, truncated: false };
  const cases = [
    { status: 'failed', record: null, expect: ['未能读取这条记录的详情。', '重试'], absent: ['未找到这条记录。'] },
    { status: 'not-found', record: null, expect: ['未找到这条记录。'], absent: ['重试', '只读到了部分内容。'] },
    { status: 'partial', record: detailRecord, expect: ['只读到了部分内容。'], absent: ['未找到这条记录。'] },
    { status: 'partial', record: null, expect: ['只读到了部分内容。', '无法确认最终审批结果', '重新读取'], absent: ['未找到这条记录。', '未能读取这条记录的详情。'] },
    { status: 'ok', record: detailRecord, expect: [], absent: ['只读到了部分内容。', '未找到这条记录。', '未能读取这条记录的详情。'] },
  ];
  for (const value of cases) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { ...value } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    let tree = render(view.component, props);
    findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    tree = render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const text = JSON.stringify(render(view.component, props));
    for (const fragment of value.expect) assert.ok(text.includes(fragment), `status=${value.status} 应含「${fragment}」`);
    for (const fragment of value.absent) assert.ok(!text.includes(fragment), `status=${value.status} 不应含「${fragment}」`);
    assert.ok(!text.includes('读取中'), `status=${value.status} 不得停留读取中`);
  }
});

test('审查视图详情（审查视图读取状态）：partial 态提供重新读取入口；无旧内容的失败照旧错误态', async () => {
  // 展开首行是列表首条（倒序展示）apC，详情须属于同一行（approvalId 相符）才会并入渲染。
  const detailRecord = { ...TRACE_DETAILS.apC, capture: 'summary', persisted: true, truncated: false };
  resetHooks();
  const client = loadClient();
  let detailResponse = { ok: true, value: { status: 'partial', record: detailRecord } };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return detailResponse;
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  let text = JSON.stringify(tree);
  assert.ok(text.includes('只读到了部分内容。'), 'partial 首读带不完整标注');
  // partial（record 在场）分支提供「重新读取」——【审查视图读取状态】可重读入口（stale 保留形态的进入路径）。
  const reloadButtons = findAllNodes(tree, (entry) => typeof entry.props?.onClick === 'function'
    && JSON.stringify(entry.props?.children ?? '').includes('重新读取'));
  assert.ok(reloadButtons.length > 0, 'partial 态提供重新读取按钮');

  // 对照：无旧内容（关行再开＝首读形态）的失败照旧进错误态——保留语义只对同键重读生效。
  detailResponse = { ok: true, value: { status: 'failed', record: null, reason: 'read-failed' } };
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick(); // 关行（清详情）
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  hookIndex = 0;
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick(); // 再开同行＝首读形态
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('未能读取这条记录的详情。'), '关行再开＝无旧内容，失败照旧错误态给重试');
  assert.ok(!text.includes('上一次成功读取'), '无旧内容不标 stale');
});

test('审查视图详情：Promise 拒绝进错误态（不再吞掉）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') throw new Error('rpc rejected');
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('未能读取这条记录的详情。'), '拒绝也进错误态');
  assert.ok(text.includes('重试'), '错误态提供重试按钮');
});

test('审查视图详情：倒序响应不串显——后展开行先回、先展开行的迟到成功不得覆盖当前详情', async () => {
  // 两条可区分记录：先展开 A、后展开 B（B 成为当前展开行）；详情 Promise 受控，按 B→A 顺序
  // 结清。详情状态绑定当前会话＋条目＋请求代次，A 的迟到成功不得把 B 的理由换成 A 的数据。
  resetHooks();
  const client = loadClient();
  const baseRow = (approvalId, toolName, startedAt) => traceRow({
    approvalId, callId: `call_${approvalId}`, toolName, origin: 'main', escalation: null,
    startedAt, endedAt: startedAt + 500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    finalOutcome: 'allowed-once', decisionSource: 'model', modelOutcome: 'allow', actualModel: 'zai/glm-5.3',
    effort: 'low', risk: 'low', riskSource: 'model', authorization: 'high', authorizationSource: 'model', failureCategory: null,
  });
  const rowA = baseRow('apA2', 'tool-A', 1_700_000_100_000);
  const rowB = baseRow('apB2', 'tool-B', 1_700_000_101_000);
  const detailOf = (row, refToken) => traceDetail({ ...row, rationale: refToken, rationaleSource: 'model', capture: 'summary' });
  const pending = [];
  const settle = (approvalId, value) => {
    const index = pending.findIndex((item) => item.args?.approvalId === approvalId);
    assert.ok(index >= 0, `应有在途详情请求 ${approvalId}`);
    pending.splice(index, 1)[0].resolve(value);
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [rowB, rowA], hasUnpersisted: false } };
      // 详情请求挂起待手动结清（按 approvalId 区分 A／B 两笔）。
      if (endpoint === 'approveForMe/traceRecord') return new Promise((resolve) => pending.push({ args, resolve }));
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
  heads.find((head) => JSON.stringify(head).includes('tool-A')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  heads.find((head) => JSON.stringify(head).includes('tool-B')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  // 微任务让 A/B 两笔详情请求真正进入在途队列，再按 B→A 顺序手动结清。
  await tick();
  settle('apB2', { ok: true, value: { status: 'ok', record: detailOf(rowB, 'hr_ref_B') } });
  await tick();
  await tick();
  hookIndex = 0;
  let text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('hr_ref_B'), 'B 先回时当前展开行显示 B 的详情');
  settle('apA2', { ok: true, value: { status: 'ok', record: detailOf(rowA, 'hr_ref_A') } });
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  // 当前展开的是 B：理由不得被 A 的迟到结果覆盖。
  assert.ok(text.includes('hr_ref_B'), 'A 迟到后当前展开行仍是 B 的理由');
  assert.ok(!text.includes('hr_ref_A'), 'A 的迟到理由不得写入 B 的详情');
  assert.ok(!text.includes('未能读取这条记录的详情。'), 'A 的迟到成功不得把状态改成错误');
});

test('审查视图详情：过期错误与关行作废——旧代失败不污染当前详情，关行后迟到响应不回填', async () => {
  resetHooks();
  const client = loadClient();
  const baseRow = (approvalId, toolName, startedAt) => traceRow({
    approvalId, callId: `call_${approvalId}`, toolName, origin: 'main', escalation: null,
    startedAt, endedAt: startedAt + 500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    finalOutcome: 'allowed-once', decisionSource: 'model', modelOutcome: 'allow', actualModel: 'zai/glm-5.3',
    effort: 'low', risk: 'low', riskSource: 'model', authorization: 'high', authorizationSource: 'model', failureCategory: null,
  });
  const rowA = baseRow('apA3', 'tool-A3', 1_700_000_110_000);
  const rowB = baseRow('apB3', 'tool-B3', 1_700_000_111_000);
  const detailOf = (row, refToken) => traceDetail({ ...row, rationale: refToken, rationaleSource: 'model', capture: 'summary' });
  const pending = [];
  const settle = (approvalId, value) => {
    const index = pending.findIndex((item) => item.args?.approvalId === approvalId);
    assert.ok(index >= 0, `应有在途详情请求 ${approvalId}`);
    pending.splice(index, 1)[0].resolve(value);
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [rowB, rowA], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return new Promise((resolve) => pending.push({ args, resolve }));
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  const headOf = (toolName) => {
    hookIndex = 0;
    return findAllByClass(render(view.component, props), 'dsafm_review_head').find((head) => JSON.stringify(head).includes(toolName));
  };
  // 阶段一：A 先展开（在途），B 后展开并就绪；A 以失败信封迟到——不得把 B 的详情改成错误态。
  headOf('tool-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  headOf('tool-B3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick(); // 两笔详情请求进入在途队列后再结清。
  settle('apB3', { ok: true, value: { status: 'ok', record: detailOf(rowB, 'hr_ref_B3') } });
  await tick();
  await tick();
  settle('apA3', { ok: false, error: { code: 'gateway/internal', message: 'late failure', details: {} } });
  await tick();
  await tick();
  hookIndex = 0;
  let text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('hr_ref_B3'), '过期失败信封不落时当前详情仍是 B');
  assert.ok(!text.includes('未能读取这条记录的详情。'), '过期失败信封不得把 B 的详情改成错误态');
  assert.ok(!text.includes('重试'), '过期失败不得在 B 的行下给重试');
  // 阶段二：重开 A（在途）后关行使旧代作废——迟到的成功不得回填已关闭的详情。
  headOf('tool-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  headOf('tool-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick(); // 重开的详情请求进入在途队列。
  settle('apA3', { ok: true, value: { status: 'ok', record: detailOf(rowA, 'hr_ref_A3') } });
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  assert.ok(!text.includes('hr_ref_A3'), '关行后旧代迟到成功不得回填详情');
  assert.ok(!text.includes('读取中'), '关行后不得停留读取中');
});

test('页签标签随插件界面语言换词：保存成功且文本变化才按同 id 重注册（design §7.5 页签合同）', async () => {
  const client = loadClient();
  const snapshot = { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true };
  const env = makeCtx({ snapshot });
  // 控制器订阅可观测：通知即模拟「保存成功后快照变化」被投递到订阅方。
  const listeners = new Set();
  env.scope.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  client.apply(env.ctx);
  const viewsBefore = env.registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.equal(viewsBefore.length, 1, '初次装载恰注册一次');
  assert.equal(viewsBefore[0].options.label(), 'view.review', 'auto 档无宿主绑定时退回键名');
  // 快照未变的通知（保存失败或无关字段变化）：不重注册。
  for (const listener of listeners) listener();
  assert.equal(env.registrations.filter((entry) => entry.options.name === 'conversation.view').length, 1, '标签文本未变不重注册');
  // 保存成功：language.ui=zh → 标签文本变化 → 同 id 重注册。
  snapshot.value.language = { ui: 'zh' };
  for (const listener of listeners) listener();
  const views = env.registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.equal(views.length, 2, '文本变化触发同 id 重注册（借 slots.subscribe 触发宿主重投影）');
  assert.equal(views[1].options.id, viewsBefore[0].options.id, '同 id 替换该格条目');
  assert.equal(views[1].options.order, viewsBefore[0].options.order);
  assert.equal(views[1].options.label(), '审查记录', '重注册条目的标签按新语言档现读');
  // 再次无变化通知：不再叠加注册。
  for (const listener of listeners) listener();
  assert.equal(env.registrations.filter((entry) => entry.options.name === 'conversation.view').length, 2, '重复通知幂等');
});

test('页签标签基线随宿主 locale 同步：auto 换语言后保存强制档不因陈旧基线漏重注册（design §7.5）', async () => {
  const client = loadClient();
  const snapshot = { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true };
  const env = makeCtx({ snapshot });
  // 自备宿主 locale 替身：bind 按当前环境语言取词、subscribe 收集宿主 locale 变化订阅方。
  let ambient = 'zh';
  const dicts = new Map();
  const localeListeners = new Set();
  env.ctx.locale = {
    register: (ns, payload) => {
      dicts.set(ns, payload);
      return () => {};
    },
    bind: (ns) => (key) => dicts.get(ns)?.[ambient]?.[key] ?? key,
    subscribe: (listener) => {
      localeListeners.add(listener);
      return () => localeListeners.delete(listener);
    },
  };
  const listeners = new Set();
  env.scope.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  client.apply(env.ctx);
  const viewCount = () => env.registrations.filter((entry) => entry.options.name === 'conversation.view').length;
  assert.equal(viewCount(), 1, '初次装载恰注册一次');
  assert.equal(
    env.registrations.find((entry) => entry.options.name === 'conversation.view').options.label(),
    '审查记录',
    'auto 档页签文本随宿主环境语言（bind 现读）',
  );
  // 宿主 locale 切到 en：宿主自己重投影页签（thunk 现读、基线现钉），插件不重注册。
  ambient = 'en';
  for (const listener of localeListeners) listener();
  assert.equal(viewCount(), 1, '宿主 locale 变化不额外重注册（宿主触发源自己重投影）');
  // 宿主重投影＝现读 label thunk（基线由 thunk 现钉，插件侧不依赖 locale 订阅）。
  assert.equal(
    env.registrations.find((entry) => entry.options.name === 'conversation.view').options.label(),
    'Review records',
    'auto 档页签文本随宿主重投影换词（bind 现读）',
  );
  // 保存强制 zh：新文本与订阅启动时的旧基线同文（审查记录），但页签当前显示的是英文——必须重注册。
  snapshot.value.language = { ui: 'zh' };
  for (const listener of listeners) listener();
  const views = env.registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.equal(views.length, 2, '与陈旧基线同文也不漏真正的换词重注册');
  assert.equal(views[1].options.label(), '审查记录', '重注册条目按强制档现读');
});

test('页签标签受服务挂点对表：投影停在 auto 而语言档早已强制时补一次重注册', async () => {
  const client = loadClient();
  // 重载形态还原：会话视图注册时设置命名空间尚未被服务（控制器取不到、页签按 auto
  // 投影）；事后（页面重载后首次打开设置页）命名空间开始被服务，且快照早已是强制 zh——
  // 受服务挂点不得把基线静默重置为 nsT 现值（页签会停在旧投影且永不补注册）。
  const snapshot = { status: 'ready', value: { language: { ui: 'zh' } }, base: {}, user: {}, revision: 1, writable: true };
  const env = makeCtx({ snapshot });
  const listeners = new Set();
  env.scope.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let serving = false;
  const realGet = env.ctx.configForms.get;
  env.ctx.configForms.get = (entryId) => (serving ? realGet(entryId) : undefined);
  const watches = [];
  env.ctx.configForms.whileServed = (namespaces, register) => {
    watches.push(register);
    return () => {};
  };
  client.apply(env.ctx);
  const viewCount = () => env.registrations.filter((entry) => entry.options.name === 'conversation.view').length;
  assert.equal(viewCount(), 1, '初次装载恰注册一次');
  assert.equal(
    env.registrations.find((entry) => entry.options.name === 'conversation.view').options.label(),
    'view.review',
    '控制器未服务时页签按 auto 投影（无宿主绑定退回键名）',
  );
  // 设置命名空间开始被服务（快照无变更事件——重载后打开设置页）：挂点对表必须补注册。
  serving = true;
  for (const register of watches) register(new Set(['approve-for-me']));
  const views = env.registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.equal(views.length, 2, '受服务挂点对表补一次重注册（页签不停在 auto 投影）');
  assert.equal(views[1].options.label(), '审查记录', '补注册条目按强制档现读');
  // 幂等：再次受服务挂点（文本已与投影一致）不再叠加注册。
  for (const register of watches) register(new Set(['approve-for-me']));
  assert.equal(viewCount(), 2, '对表幂等，不重复注册');
  // 后续保存换档仍走订阅对表（既有机制不回归）。
  snapshot.value.language = { ui: 'en' };
  for (const listener of listeners) listener();
  const afterSwitch = env.registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.equal(afterSwitch.length, 3, '换档保存仍触发重注册');
  assert.equal(afterSwitch[2].options.label(), 'Review records', '重注册条目按新档现读');
});

test('审查视图：列表行徽章、摘要与时间；详情四格与抽屉按新设计分层', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: TRACE_ROWS, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: TRACE_DETAILS[args?.approvalId] ?? null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listTree = render(view.component, props);
  const listText = JSON.stringify(listTree);
  assert.match(listText, /共 3 条/);
  // 列表行：徽章＋模型短名与档位＋耗时（design §4.2）。
  assert.match(listText, /人工拒绝/, 'A 行：人工拒绝徽章');
  assert.match(listText, /模型拒绝/, 'B 行：模型拒绝徽章');
  assert.match(listText, /审查故障/, 'C 行：审查故障徽章');
  assert.match(listText, /队列已满/, 'C 行副行：失败类别成词');
  assert.match(listText, /glm-5\.3/, '副行模型短名（去掉 provider 前缀）');
  assert.match(listText, /2\.5 s/, 'A 行审批耗时（与记录表同口径）');
  assert.match(listText, /0\.01 s/, 'C 行审批耗时，短耗时也统一用秒');
  assert.ok(!listText.includes('最终审批：') && !listText.includes('模型结论：'), '旧「最终审批：」「模型结论：」前缀不再出现');

  // 展开 A：第一层理由卡＋命令框＋申请理由/目录；第二层四格；第三层抽屉默认收起。
  const headA = findAllByClass(listTree, 'dsafm_review_head')[2];
  headA.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const allowTree = render(view.component, props);
  const allowText = JSON.stringify(allowTree);
  assert.match(allowText, /命令安全/, '理由卡显示 rationale');
  assert.match(allowText, /风险等级：低/);
  assert.match(allowText, /授权程度：高/);
  assert.match(allowText, /pwsh -c npm test/, '命令框显示 toolArgsSummary');
  assert.match(allowText, /run tests/, '申请理由在场');
  assert.match(allowText, /D:\/project/, '工作目录在场');
  assert.match(allowText, /决定来源/, '第二层：决定来源格');
  assert.match(allowText, /人工拒绝/, '决定来源格取徽章文案');
  assert.match(allowText, /尝试 1/, '分项调用次数');
  assert.match(allowText, /zai\/glm-5\.3 · low/, '模型格显示实际模型与档位');
  assert.match(allowText, /本会话选择/, '模型来源层');
  assert.match(allowText, /审批总计 2\.5 s/, '耗时格只列非零段并给总计');
  assert.match(allowText, /工具总耗时：5\.0 s/, '耗时对照');
  assert.ok(!allowText.includes('审批耗时：'), '第二行不重复审批耗时（第一行审批总计已有）');
  assert.ok(!allowText.includes('业务工具执行（估算）'), '最终审批拒绝时不显示执行耗时估算');
  assert.match(allowText, /输入 12/);
  assert.match(allowText, /输出 20/);
  assert.match(allowText, /排队 0\.1 s · 模型审查 2\.0 s · 等待人工 0\.4 s/, '在场分段逐项列出，统一秒');
  assert.ok(!allowText.includes('准备材料'), '缺席分段（assembleMs 未记录）不显示');
  assert.ok(!allowText.includes('当前阶段'), '已结束记录无「当前阶段」句');
  assert.ok(!allowText.includes('这次审批已结束'), '已移除重复的审批结束句');
  assert.equal(findAllByClass(allowTree, 'dsafm_drawer_tab').length, 5, '五个抽屉标签');
  assert.ok(findAllByClass(allowTree, 'dsafm_drawer_tab').every((tab) => tab.props['aria-selected'] === false), '抽屉默认全部收起');

  // 技术与审计标识抽屉：完整字段；调查摘要按事实成词；材料缺口带原因。
  const techTree = await openDrawer(view, props, 'drawer.tech');
  assert.equal(techValueOf(techTree, '调用标识'), 'call_A');
  assert.equal(techValueOf(techTree, '记录内容'), '全文');
  assert.equal(techValueOf(techTree, '接管预设'), '自动审批');
  assert.equal(techValueOf(techTree, '会话类型'), '主会话');
  assert.equal(techValueOf(techTree, '申请的权限'), '完全访问');
  assert.equal(techValueOf(techTree, '记录格式版本'), '1');
  const investigation = techValueOf(techTree, '调查摘要');
  assert.match(investigation, /调查次数：3、失败次数：1。/, '调查摘要计数打头');
  assert.match(investigation, /search_files：只查了部分范围，已返回其中的匹配项。；返回内容已截短；还有更早的内容未读；跳过的项目：文件过大 1、二进制或非文本文件 2、跳过的链接（未检查目标） 2；已查范围：尝试读取的文件数 12、已找到的匹配项数 1、读取字节数 4096、下次读取的字节位置 4096。/, '逐工具状态、跳过计数与范围');
  assert.match(investigation, /read_file：调用出错；错误码：FS_TIMEOUT。/, '错误码');
  assert.match(investigation, /list_dir：只查了部分范围，已查部分没有匹配项。；没有查完；已查范围：已返回项数 0、目录项总数 0/, '未查完');
  const gaps = techValueOf(techTree, '材料缺口');
  assert.match(gaps, /当前目录的 AGENTS\.md 读取失败，没有取得内容。；另有 1 项材料未能读取；首项原因：window-failed。/u, '材料缺口带原因');

  // 输出抽屉：停止原因成词。
  const outputTree = await openDrawer(view, props, 'drawer.output');
  assert.match(JSON.stringify(outputTree), /停止原因：已正常结束/, '输出抽屉带停止原因');

  // 展开 B（summary 档且审查已执行）：四段全文缺段各显示未开启全文采集。
  const headB = findAllByClass(render(view.component, props), 'dsafm_review_head')[1];
  headB.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  for (const key of ['drawer.reasoning', 'drawer.input', 'drawer.prompt', 'drawer.output']) {
    const tree = await openDrawer(view, props, key);
    assert.ok(JSON.stringify(tree).includes('本次未开启全文采集。'), `${key} 缺段归未开启全文采集`);
  }

  // 展开 C（队列已满结算、未进入审查）：阶段句删除；失败类别成词，理由原文在理由卡。
  const headC = findAllByClass(render(view.component, props), 'dsafm_review_head')[0];
  headC.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const cText = JSON.stringify(render(view.component, props));
  assert.match(cText, /审查故障/, 'C 主位徽章');
  assert.match(cText, /排队队列已满（queueMax=8），未进入审查/, '详情 rationale 显示');
  assert.ok(!cText.includes('当前阶段：排队'), '已结束记录无「当前阶段」句');
  assert.equal((cText.match(/本次未开启全文采集/g) ?? []).length, 0, '抽屉收起时不渲染全文缺段');
  const cOutput = JSON.stringify(await openDrawer(view, props, 'drawer.output'));
  assert.match(cOutput, /本次未开启全文采集。/, '抽屉展开后缺段说明');
  assert.equal((cOutput.match(/本次未开启全文采集/g) ?? []).length, 1, '一次只展开一个抽屉');
  assert.ok(!cText.includes('queue-full'), '失败类别不附内部代码');
  assert.ok(!cText.includes('工具总耗时'), '匹配不上时不得显示总时长');
  assert.match(cText, /审批总计 0\.01 s/, '耗时拆解保留审批总计');
  assert.equal(cText.includes('审批耗时：'), false, '无轨迹时不重复审批总计句');
});

test('规则原因按理由正文显示、未定稿缺口说明不显示（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({ approvalId: 'apN12', callId: 'call_N12', decisionSource: 'rule', finalOutcome: 'rejected' });
  const detail = traceDetail({
    ...row,
    decisionReason: 'internal-rule-42',
    contextGaps: { notes: [{ key: 'agents-file-read-stopped' }], readFailures: [] },
  });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail, readState: 'complete', missing: [] } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  // 规则来源：徽章与决定来源格给「规则拦截」，规则原因按理由正文显示，不再渲染「规则原因」标签。
  assert.ok(text.includes('规则拦截'), '规则拦截进主位与决定来源格');
  assert.equal(text.includes('规则原因'), false, '不再渲染「规则原因」标签');
  assert.equal(text.includes('detail.decisionReason'), false, '不得以键名占位冒充标签');
  assert.ok(text.includes('internal-rule-42'), '规则原因按理由正文显示');
  assert.equal(detail.decisionReason, 'internal-rule-42', '记录字段仍保留');
  // 未定稿的缺口说明不显示，也不留内部术语或键名；无定稿句时整条材料缺口不出现。
  const techTree = await openDrawer(view, props, 'drawer.tech');
  const techText = JSON.stringify(techTree);
  assert.equal(techText.includes('agents-file-read-stopped'), false, '未定稿缺口说明不显示');
  assert.equal(techText.includes('中止'), false, '不显示内部「中止」术语');
  assert.equal(techText.includes('材料缺口'), false, '没有可显示的缺口句时不渲染整条');
});
test('耗时单位跟插件界面语言，不读宿主 document.lang（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({ approvalId: 'apN5', callId: 'call_N5' });
  const detail = traceDetail({ ...row, queueMs: 350 });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail, readState: 'complete', missing: [] } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.en[key] ?? key, ...view.options.inject() };
  const previousDocument = globalThis.document;
  // 宿主页面语言与插件《界面语言》可以不同：document.lang=中文时，英文界面仍用英文单位。
  globalThis.document = { documentElement: { lang: 'zh-CN' } };
  try {
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const text = JSON.stringify(render(view.component, props));
    const label = dicts.en['metric.timing.queue'];
    assert.ok(text.includes(`${label.replace('{v}', '0.35 s')}`), `英文界面用英文单位（实际渲染：${text.includes('0.35 s') ? '0.35 s' : '未命中'}）`);
    assert.equal(text.includes('排队 350 毫秒'), false, '不因宿主页面是中文而改用中文单位');
    assert.equal(text.includes('350 毫秒'), false, '不因宿主页面是中文而改用中文单位');
    assert.equal(text.includes('0.35 秒'), false, '统一秒后英文界面仍用英文单位');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
test('审查视图：旧自定义文本规则拒绝的记录按规则拦截显示，专项规则与模型拒绝不被误标（design §5.4）', async () => {
  // 记录只存 decisionSource=rule；升级前被已退役 denyPatterns 拒绝的旧记录只能按理由句识别。
  // 理由句逐字取自写入它们的历史版本：alpha 退役前 lib/core/decision-texts.js 的中英两句，0.2.0 lib/policy.js 一句。
  const LEGACY_CUSTOM = [
    '用户拒绝规则 denyPatterns[2] 命中「format c:」（arguments.command）。',
    'User deny rule denyPatterns[2] matched "format c:" at arguments.command.',
    '命令命中规则强制拒绝清单：键 "arguments.command" 命中模式 format\\s+[a-z]:',
  ];
  // 反例：现行专项规则拒绝（中英）、模型拒绝、人工拒绝——不得标成自定义规则。
  // 模型反例的理由故意以旧自定义规则句式开头（模型引用旧句式、或人工粘贴），锁定 decisionSource==="rule" 守卫：
  // 只看前缀不看来源会把模型拒绝误标成自定义规则。
  const NOT_CUSTOM = [
    ['rule', '专项规则 H1 命中：带 -Recurse 的删除命令。'],
    ['rule', 'Hard rule H1 matched: a delete verb with the -Recurse flag.'],
    ['model', '用户拒绝规则 denyPatterns[0] 曾命中这条命令，现在由模型判断：会删除用户主目录，风险高。'],
    ['human', '命令命中规则强制拒绝清单：这是人工答复里引用的旧句式，不是规则拒绝。'],
  ];
  const rows = [...LEGACY_CUSTOM, ...NOT_CUSTOM].map(([index], i) => traceRow({
    approvalId: `legacy-${i}`, callId: `call_legacy_${i}`, toolName: 'pwsh', origin: 'main', escalation: 'danger-full-access',
    startedAt: 1_700_000_030_000 + i, endedAt: 1_700_000_030_500 + i, queueMs: 0, reviewMs: 0, humanWaitMs: null,
    finalOutcome: 'rejected',
    decisionSource: i < LEGACY_CUSTOM.length ? 'rule' : NOT_CUSTOM[i - LEGACY_CUSTOM.length][0],
    modelOutcome: null, actualModel: null, effort: null, risk: null, riskSource: null, authorization: null, authorizationSource: null,
    failureCategory: null,
    rationale: i < LEGACY_CUSTOM.length ? LEGACY_CUSTOM[i] : NOT_CUSTOM[i - LEGACY_CUSTOM.length][1],
  }));
  const details = Object.fromEntries(rows.map((row, i) => [`legacy-${i}`, traceDetail({
    ...row, capture: 'summary', rationaleSource: i < LEGACY_CUSTOM.length ? 'model' : 'model', schemaVersion: 1, persisted: true,
  })]));
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: details[args?.approvalId] ?? null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.zh[key] ?? key, useTrajectory: (selector) => selector({ eventNodes: [] }), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  render(view.component, props);
  await tick();
  await tick();
  // 列表按时间倒序：首行是最后一条。逐个点开，读详情「决定来源」格（徽章文案）。
  const decisionOf = (tree) => {
    const metric = findAllByClass(tree, 'dsafm_metric').find((node) => flatText(node).startsWith(dicts.zh['metric.title.decision']));
    return metric === undefined ? '' : flatText(metric).slice(dicts.zh['metric.title.decision'].length);
  };
  const expected = rows.map((signal, i) => {
    const source = i < LEGACY_CUSTOM.length ? 'rule' : NOT_CUSTOM[i - LEGACY_CUSTOM.length][0];
    return source === 'rule' ? dicts.zh['badge.rule'] : source === 'model' ? dicts.zh['badge.modelDeny'] : dicts.zh['badge.humanDeny'];
  });
  for (let step = 0; step < rows.length; step += 1) {
    hookIndex = 0;
    const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
    const index = rows.length - 1 - step;
    heads[step].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(view.component, props);
    const decision = decisionOf(tree);
    assert.ok(decision.includes(expected[index]), `record ${index} should show [${expected[index]}]; got: ${decision}`);
    if (index < LEGACY_CUSTOM.length) {
      assert.ok(!JSON.stringify(tree).includes(dicts.zh['source.custom']), `记录 ${index} 不再以「自定义规则」单独成词`);
    }
  }
  // 英文档同一映射：界面语言只换标签，不换判定。
  hookIndex = 0;
  const enProps = { ...props, t: (key) => dicts.en[key] ?? key };
  render(view.component, enProps);
  await tick();
  await tick();
  hookIndex = 0;
  const enTree = render(view.component, enProps);
  const enDecision = findAllByClass(enTree, 'dsafm_metric').find((node) => flatText(node).startsWith(dicts.en['metric.title.decision']));
  assert.ok(enDecision !== undefined && flatText(enDecision).includes(dicts.en['badge.rule']), '英文档旧记录显示 Rule blocked');
});
test('审查视图：人工作答不改变原有模型理由的来源，人工备注单列', async () => {
  const row = traceRow({ decisionSource: 'human', finalOutcome: 'allowed-once', modelOutcome: 'deny' });
  const record = traceDetail({ ...row, schemaVersion: 2, rationale: 'request only', rationaleSource: 'model', decisionReason: 'noted separately' });
  for (const lang of ['zh', 'en']) {
    const { blockText, detailText } = await mountReviewDetail({ records: [row] }, { record }, { lang });
    const text = `${blockText}${detailText}`;
    if (lang === 'zh') {
      assert.ok(text.includes('人工允许'), '徽章与决定来源格为人工允许');
      assert.ok(text.includes('模型曾拒绝'), '副行标明模型曾拒绝');
      assert.ok(text.includes('人工备注') && text.includes('noted separately'), '人工备注单列');
      assert.ok(text.includes('模型判断理由') && text.includes('request only'), '模型理由另起一段');
      assert.ok(!text.includes('理由来源：模型提供'), '来源为模型时不拼「理由来源：模型提供」');
      assert.ok(!text.includes('决定方式：人工作答'), '旧「决定方式：人工作答」前缀不再出现');
    } else {
      assert.ok(text.includes('Allowed manually'));
      assert.ok(text.includes('Model denied first'));
      assert.ok(text.includes('Manual note') && text.includes('noted separately'));
      assert.ok(text.includes('Model rationale') && text.includes('request only'));
      assert.ok(!text.includes('Rationale source: Reported by the model'));
      assert.ok(!text.includes('Decision made by: Manual answer'));
    }
  }
});
test('审查视图：自动审查未完成后转人工的记录分列两处原因——最终结果与转交前的自动阶段故障各一行、定位事实各一块；旧记录没有该事实时不补造（design §8.4、§10.5）', async () => {
  const row = traceRow({ approvalId: 'apH', callId: 'call_H', toolName: 'pwsh-H', finalOutcome: 'rejected', decisionSource: 'timeout', modelOutcome: null, actualModel: null, failureCategory: 'human-timeout' });
  const fact = (category, field, value, usage) => ({ category, field, adjustable: 'plugin', value, unit: 'ms', source: 'user', usage, usageUnit: 'ms', missing: [] });
  const record = traceDetail({
    ...row, schemaVersion: 2, stage: 'waiting-human', failureStage: 'waiting-human', attempts: 0, rationale: undefined, rationaleSource: 'not-provided',
    limit: fact('human-timeout', 'human.timeoutMs', 0, 0),
    reviewFailure: { failureCategory: 'review-budget', failureStage: 'screened', limit: fact('review-budget', 'reviewer.timeoutMs', 0, 0) },
  });
  const zh = await mountReviewDetail({ records: [row] }, { record });
  assert.ok(zh.detailText.includes('审查故障'), '最终决定来源为审查故障');
  assert.ok(zh.detailText.includes('人工等待超时，已自动拒绝'), '决定来源格写人工等待超时并自动拒绝');
  assert.ok(zh.detailText.includes('转人工前：总审查时限已到'), '转交前的自动阶段原因单列一行');
  assert.ok(zh.detailText.includes('人工审批等待时限') && zh.detailText.includes('单次审查时限'), '两处定位事实各自指向自己的字段，不露内部键');
  assert.ok(zh.detailText.includes('自动审查未能完成时的限制'), '转交前故障的定位事实另起一块并带标题');
  const zhTech = await openDrawer(zh.view, zh.props, 'drawer.tech');
  assert.equal(techValueOf(zhTech, '未能完成的原因'), '人工等待超时', '最终结果的故障只用标签');
  assert.equal(techValueOf(zhTech, '发生问题的阶段'), '等待人工作答');
  assert.equal(techValueOf(zhTech, '自动审查未能完成的原因'), '总审查时限已到', '转交前原因单列一项');
  assert.equal(techValueOf(zhTech, '自动审查发生问题的阶段'), '检查接管条件和规则', '转交前阶段单列一项');
  assert.ok(!zh.detailText.includes('理由来源：模型提供'), '没有模型理由时不写成模型提供');
  const en = await mountReviewDetail({ records: [row] }, { record }, { lang: 'en' });
  assert.ok(en.detailText.includes('Before handoff: Total review time expired'), '英文档同样分列');
  assert.ok(en.detailText.includes('Limits in effect when automatic review did not finish'), '英文档定位事实另起一块');
  const enTech = await openDrawer(en.view, en.props, 'drawer.tech');
  assert.equal(techValueOf(enTech, 'Reason automatic review did not finish'), 'Total review time expired');
  assert.equal(techValueOf(enTech, 'Affected stage of automatic review'), 'Checking eligibility and rules');
  // 旧记录没有 reviewFailure：不补造这一行或这一块；原「未能完成的原因」仍照常显示。
  const legacy = await mountReviewDetail({ records: [row] }, { record: traceDetail({ ...row, schemaVersion: 1, stage: 'waiting-human', failureStage: 'waiting-human', rationale: '人工等待未取得允许（…）', limit: null }) });
  assert.ok(legacy.detailText.includes('人工等待超时，已自动拒绝'), '旧记录同样给副行');
  assert.ok(!legacy.detailText.includes('自动审查未能完成的原因'), '旧记录不补造转交前原因');
  assert.ok(!legacy.detailText.includes('自动审查未能完成时的限制'), '旧记录不补造转交前定位事实');
});
test('审查视图：旧记录规则拦截回读——徽章与规则分类、规则原因进理由卡、专项规则与无模型调用说明（design §8.4/§10.5）', async () => {
  // 旧记录中已有模型允许建议、但权限核对未通过：决定来源是规则，理由按规则原因显示。
  const guardRow = traceRow({ approvalId: 'apR', callId: 'call_R', toolName: 'pwsh-R', finalOutcome: 'rejected', decisionSource: 'rule', modelOutcome: 'allow', decisionRuleKind: 'guard' });
  const guardDetail = traceDetail({
    ...guardRow, decisionSource: 'rule', decisionRuleKind: 'guard',
    decisionReason: '所申请的范围没有出现在你点名允许的内容里。', rationale: '模型建议允许。', rationaleSource: 'model',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const guard = await mountReviewDetail({ records: [guardRow] }, { record: guardDetail });
  assert.ok(guard.listText.includes('规则拦截'), '列表主位为规则拦截');
  assert.ok(guard.listText.includes('保护性拦截'), '列表副行按决定规则类别成词');
  assert.ok(guard.detailText.includes('规则拦截'), '详情决定来源为规则拦截');
  assert.ok(guard.detailText.includes('保护性拦截'));
  assert.ok(!guard.detailText.includes('规则判断'), '不再使用旧「规则判断」标签');
  assert.ok(guard.detailText.includes('所申请的范围没有出现在你点名允许的内容里。'), '规则原因按理由正文显示');
  assert.ok(!guard.detailText.includes('规则原因：'), '不再有「规则原因」标签');
  assert.ok(!guard.detailText.includes('模型建议允许。'), '规则决定时理由卡显示规则原因，不并列模型理由');
  // H1—H3：按硬性危险拦截成词；没有调用模型时如实说明。
  const hardRow = traceRow({ approvalId: 'apHard', callId: 'call_hard', toolName: 'pwsh-hard', finalOutcome: 'rejected', decisionSource: 'rule', modelOutcome: null, actualModel: null, decisionRuleKind: 'hard' });
  const hardDetail = traceDetail({
    ...hardRow, decisionSource: 'rule', decisionRuleKind: 'hard',
    rationale: 'Hard rule H1 matched: a delete verb with the -Recurse flag.', rationaleSource: 'rule',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const hard = await mountReviewDetail({ records: [hardRow] }, { record: hardDetail });
  assert.ok(hard.detailText.includes('规则拦截') && hard.detailText.includes('硬性危险拦截'), '专项规则按硬性危险拦截');
  assert.ok(hard.detailText.includes('Hard rule H1 matched: a delete verb with the -Recurse flag.'), '回退显示已保存理由原文');
  assert.ok(hard.detailText.includes('本次没有调用审查模型。'), '没有调用模型时如实说明');
  assert.ok(!hard.detailText.includes('模型未提供'), '规则理由不写成模型未提供');
  // 规则核对后转人工到点：最终来源是超时，理由按已存 rationale 显示。
  const timedRow = traceRow({ approvalId: 'apT', callId: 'call_T', toolName: 'pwsh-T', finalOutcome: 'rejected', decisionSource: 'timeout', modelOutcome: 'allow', actualModel: null });
  const timedDetail = traceDetail({
    ...timedRow, decisionSource: 'timeout', attempts: 0,
    decisionReason: '所申请的范围没有出现在你点名允许的内容里。',
    rationale: '等待人工作答超时。', rationaleSource: 'model', capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const timed = await mountReviewDetail({ records: [timedRow] }, { record: timedDetail });
  assert.ok(timed.detailText.includes('审查故障'), '最终来源仍是审查故障（超时）');
  assert.ok(timed.detailText.includes('等待人工作答超时。'), '理由按已存 rationale 显示');
  assert.ok(timed.detailText.includes('本次没有调用审查模型。'), '0 次尝试如实说明没有调用模型');
  assert.ok(!timed.detailText.includes('实际调用的模型：zai/'), '不把计划路由列成实际调用者');
  // 旧记录没有 decisionRuleKind：只按规则拦截显示，不补保护性/硬性分类；规则原因照常回读。
  const legacyGuardDetail = traceDetail({
    ...guardRow, decisionSource: 'rule',
    decisionReason: '所申请的范围没有出现在你点名允许的内容里。', rationale: '模型建议允许。', rationaleSource: 'model',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const legacyGuard = await mountReviewDetail({ records: [{ ...guardRow, decisionRuleKind: null }] }, { record: legacyGuardDetail });
  assert.ok(legacyGuard.detailText.includes('规则拦截'), '旧核对记录按规则拦截显示');
  assert.ok(!legacyGuard.detailText.includes('保护性拦截') && !legacyGuard.detailText.includes('硬性危险拦截'), '旧记录不补造规则类别');
  assert.ok(legacyGuard.detailText.includes('所申请的范围没有出现在你点名允许的内容里。'), '旧记录规则原因照常回读');
  const nullGuardDetail = traceDetail({
    ...guardRow, decisionSource: 'rule', decisionRuleKind: null,
    decisionReason: '所申请的范围没有出现在你点名允许的内容里。', rationale: '模型建议允许。', rationaleSource: 'model',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const nullGuard = await mountReviewDetail({ records: [{ ...guardRow, decisionRuleKind: null }] }, { record: nullGuardDetail });
  assert.ok(nullGuard.detailText.includes('所申请的范围没有出现在你点名允许的内容里。'), 'null 类别按旧记录回读规则原因');
  // 0 次调用（装配超时等）：列表不写模型结论，详情确认没有调用。
  const zeroRow = traceRow({ approvalId: 'apZero', callId: 'call_zero', toolName: 'pwsh-zero', finalOutcome: 'rejected', decisionSource: 'timeout', modelOutcome: null, actualModel: null });
  const zeroDetail = traceDetail({
    ...zeroRow, attempts: 0, capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const zero = await mountReviewDetail({ records: [zeroRow] }, { record: zeroDetail });
  assert.ok(!zero.listText.includes('模型结论'), '列表不再有模型结论列');
  assert.ok(zero.detailText.includes('本次没有调用审查模型。'), '详情确认没有调用审查模型');
  // 已有模型结论但没有实际路由：不能谎称没有调用，只能说无法确认。
  const unknownRow = traceRow({ approvalId: 'apUnknown', callId: 'call_unknown', toolName: 'pwsh-unknown', finalOutcome: 'rejected', decisionSource: 'rule', modelOutcome: 'allow', actualModel: null, decisionRuleKind: 'guard' });
  const unknownDetail = traceDetail({
    ...unknownRow, decisionRuleKind: 'guard', attempts: 1, rationale: '模型建议允许。', rationaleSource: 'model',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const unknown = await mountReviewDetail({ records: [unknownRow] }, { record: unknownDetail });
  assert.ok(unknown.detailText.includes('无法确认是否调用了审查模型。'), '有模型结论但缺实际路由时说无法确认');
  // 规则直拒（如超过获准档位）：理由来源为规则时句末标（专项规则），不写成模型未提供。
  const ceilingRow = traceRow({ approvalId: 'apC', callId: 'call_C', toolName: 'pwsh-C', finalOutcome: 'rejected', decisionSource: 'rule', modelOutcome: null, actualModel: null, decisionRuleKind: 'guard' });
  const ceilingDetail = traceDetail({
    ...ceilingRow, decisionRuleKind: 'guard', rationale: '超过获准档位。', rationaleSource: 'rule',
    capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const ceiling = await mountReviewDetail({ records: [ceilingRow] }, { record: ceilingDetail });
  assert.ok(ceiling.detailText.includes('规则拦截') && ceiling.detailText.includes('保护性拦截'), '规则直拒也说规则拦截');
  assert.ok(!ceiling.detailText.includes('规则判断'), '新记录没有规则判断字样');
  assert.ok(ceiling.detailText.includes('（专项规则）'), '规则句来源标专项规则');
  assert.ok(!ceiling.detailText.includes('模型未提供'), '规则句不说成模型未提供');
  // 新记录即使源字段带分类而无规则原因句：理由仍按已存原文显示。
  const newRuleDetail = traceDetail({
    ...ceilingRow, decisionRuleKind: 'hard', rationale: '专项规则命中。', rationaleSource: 'rule',
    capture: 'summary', schemaVersion: 3, persisted: true,
  });
  const newRule = await mountReviewDetail({ records: [{ ...ceilingRow, decisionRuleKind: 'hard' }] }, { record: newRuleDetail });
  assert.ok(newRule.detailText.includes('硬性危险拦截'));
  // 实际调用：与 requestedModel 一致写 provider/model；模型名已带同一 provider 前缀时不重复拼。
  const calledRow = traceRow({ approvalId: 'apM', callId: 'call_M', toolName: 'pwsh-M', finalOutcome: 'rejected', decisionSource: 'model', modelOutcome: 'deny', actualModel: 'reviewer-x' });
  const calledDetail = traceDetail({
    ...calledRow, actualProvider: 'p', rationale: '越权写入', rationaleSource: 'model', capture: 'summary', schemaVersion: 1, persisted: true,
  });
  const called = await mountReviewDetail({ records: [calledRow] }, { record: calledDetail });
  assert.ok(called.detailText.includes('p/reviewer-x'), '实际调用写 provider/model');
});
test('ISS-699 专项规则命中事实：判断理由按界面语言组三句，不使用给助手的英文理由；raw、未知形态与旧记录回退原文；只读自动变量形态成词', async () => {
  const devRationale = 'Hard rule H1 matched: a delete verb with the -Recurse flag.';
  const hardCase = async ({ ruleHit, lang = 'zh', rationale = devRationale }) => {
    const row = traceRow({
      approvalId: 'apHardRule',
      callId: 'call_hard_rule',
      toolName: 'pwsh',
      finalOutcome: 'rejected',
      decisionSource: 'rule',
      decisionRuleKind: 'hard',
      modelOutcome: null,
      actualModel: null,
    });
    const detail = traceDetail({
      ...row,
      rationale,
      rationaleSource: 'rule',
      capture: 'summary',
      schemaVersion: 3,
      persisted: true,
      ...(ruleHit === undefined ? {} : { ruleHit }),
    });
    return mountReviewDetail({ records: [row] }, { record: detail }, { lang });
  };
  const h1 = await hardCase({ ruleHit: { rule: 'H1', form: 'ps-delete-recurse', key: 'script.command', wrapDepth: 2 } });
  assert.ok(h1.detailText.includes('专项规则 H1 阻止了本次操作：PowerShell 递归删除。位置：script.command。'), '首句按规则、形态与参数键路径原样填实');
  assert.ok(h1.detailText.includes('命令文字符合删除拦截规则。本次操作没有执行。'), 'H1 使用删除拦截第二句');
  assert.ok(h1.detailText.includes('请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。'), '第三句取合规重送句');
  assert.equal(findAllByClass(h1.detailTree, 'dsafm_review_sentence').length, 3, '三句各占一个块级 span');
  assert.equal(h1.detailText.includes(devRationale), false, '有 ruleHit 时不显示给助手的英文理由原文');
  // 已保存理由被裁短但正文换成三句时，裁短标签须按实际显示的三句定，不能挂在组句旁。
  const h1WithClippedRationale = await hardCase({
    ruleHit: { rule: 'H1', form: 'ps-delete-recurse', key: 'script.command', wrapDepth: 2 },
    rationale: '一段被截短的理由…',
  });
  assert.equal(h1WithClippedRationale.detailText.includes('仅显示部分内容。'), false, '三句正文不受已保存理由的裁短标记影响');
  assert.equal(findAllByClass(h1WithClippedRationale.detailTree, 'dsafm_review_sentence').length, 3, '三句仍完整显示');
  assert.ok(h1.detailText.includes('规则拦截') && h1.detailText.includes('硬性危险拦截'), '决定来源与规则分类仍为规则拦截');
  const h2 = await hardCase({ ruleHit: { rule: 'H2', form: 'delete-target-not-literal', key: 'command', wrapDepth: 0 } });
  assert.ok(h2.detailText.includes('命令文字符合删除拦截规则。本次操作没有执行。'), 'H2 也使用删除拦截第二句');
  const readonlyAutovar = await hardCase({ ruleHit: { rule: 'H2', form: 'delete-readonly-autovar', key: 'command', wrapDepth: 0 } });
  assert.ok(readonlyAutovar.detailText.includes('专项规则 H2 阻止了本次操作：删除目标或参数引用只读自动变量（如 $HOME）。位置：command。'), 'H2 只读自动变量形态成词');
  assert.equal(findAllByClass(readonlyAutovar.detailTree, 'dsafm_review_sentence').length, 3, '只读自动变量形态同样组三句');
  const h3 = await hardCase({ lang: 'en', ruleHit: { rule: 'H3', form: 'mshta-load-url', key: 'command', wrapDepth: 0 } });
  assert.ok(h3.detailText.includes('Special rule H3 stopped this action: mshta loading a URL. Location: command.'), '英文首句按需求原文与形态名称');
  assert.ok(h3.detailText.includes('The command text matched a rule against loading remote content. This action did not run.'), 'H3 使用加载远程内容第二句');
  assert.ok(h3.detailText.includes('Choose a materially safer action. If only unrelated explanatory text matched, remove that text before submitting a new request.'), '英文第三句取合规重送句');
  assert.equal(h3.detailText.includes(devRationale), false, '英文界面同样不显示英文开发文案');
  // raw 键、未知形态、缺少 ruleHit：都回退到已保存的理由原文并保留来源标注，不解析原文反推事实。
  for (const [label, ruleHit] of [
    ['raw', { rule: 'H1', form: 'ps-delete-recurse', key: 'raw', wrapDepth: 0 }],
    ['未知形态', { rule: 'H1', form: 'not-registered', key: 'command', wrapDepth: 0 }],
    ['缺少 ruleHit', undefined],
  ]) {
    const fallback = await hardCase({ ruleHit });
    assert.equal(fallback.detailText.includes('专项规则 H1 阻止了本次操作'), false, `${label} 不生成三句中的首句`);
    assert.ok(fallback.detailText.includes(devRationale), `${label} 回退显示已保存的理由原文`);
    assert.ok(fallback.detailText.includes('（专项规则）'), `${label} 保留来源标注`);
  }
});
test('ISS-699 详情归属：迟到的他行详情不并入当前展开行，也不回读其调查摘要', async () => {
  const rowA = traceRow({ approvalId: 'apA', callId: 'call_A', toolName: 'pwsh-A', finalOutcome: 'rejected' });
  const rowB = traceRow({ approvalId: 'apB', callId: 'call_B', toolName: 'pwsh-B', finalOutcome: 'rejected' });
  const detailA = traceDetail({
    ...rowA,
    rationale: 'ROW_A_SECRET',
    investigation: { calls: [], status: 'ok' },
    capture: 'summary', schemaVersion: 3, persisted: true,
  });
  const mounted = await mountReviewDetail({ records: [rowA, rowB] }, { record: detailA }, { keepDetailApprovalId: true });
  assert.ok(mounted.detailText.includes('pwsh-B'), '展开的首行是列表末行 B');
  assert.equal(mounted.detailText.includes('ROW_A_SECRET'), false, 'B 行不显示 A 的理由');
  assert.equal(mounted.detailText.includes('调查摘要'), false, 'B 行不显示 A 的调查摘要');
});

// ── 决定归属：真实运行时的记录经 RPC 结果形状渲染成什么 ────────────────────────

/**
 * 旧线点名核对（已退役，需求 §3.3、design §5.2）产生的旧记录：模型建议允许、核对以撤销为由不采纳，最终来源 rule、
 * 类别 guard、规则原因单列。新运行时不再产生这类记录（模型允许不被程序改判）；需求 §6.4.5“仅回读旧记录”行
 * 要求界面仍按“规则判断／规则原因”显示。下面的用例用它核对新线运行时不改判模型允许，以及旧记录的回读渲染。
 */
const REVOKED_REASON = '用户已禁止或撤销本次权限变更，不要执行这项操作。';

/** 旧线审查端口交回的 `scopeGuard`：已核实的撤销（新线不再读取这个字段）。 */
const revokedGuard = () => ({
  adopt: false,
  status: 'unverified',
  revoked: true,
  rule: 'permission-target',
  late: false,
  changes: [{ form: 'icacls', shape: 'broad', targets: ['D:\\Q\\proj'], recursive: false }],
  uncovered: [],
  reason: REVOKED_REASON,
  evidence: { sources: [{ role: 'current', status: 'incomplete', covered: false, missing: [[0, 9]] }], lookup: 'assembly', clipped: false, notes: [] },
});

/**
 * 用真实运行时跑一次审批，返回界面实际收到的列表与详情（经 RPC 结果 schema 投影）及通知。
 * @param {object} t - 测试上下文。
 * @param {object} verdict - 审查端口交回的结论。
 * @returns {Promise<{outcome: string, notice: string, list: object, detail: object}>}
 */
async function revokedApprovalOf(t, verdict) {
  const env = harness({
    records: true,
    config: { language: { agent: 'zh' } },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return verdict;
    },
  });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const outcome = await env.request('s1', 'c-attribution', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  await env.runtime.idle();
  const listed = await env.runtime.traceRecords('s1');
  const detail = await env.runtime.traceRecord('s1', listed.records[0].approvalId);
  const wire = (schema, value) => JSON.parse(JSON.stringify(schema.parse(value)));
  return { outcome, notice: env.sent[0].text, list: wire(traceRecordsResultSchema, listed), detail: wire(traceRecordResultSchema, detail) };
}

/** 旧线点名核对记录的 RPC 应答形状（列表行 + 详情）：按“仅回读旧记录”行的字段组合。 */
function legacyGuardRecord({ modelOutcome, rationale, risk, authorization }) {
  const row = {
    approvalId: 'apLegacyGuard', sessionId: 's1', callId: 'call_legacy_guard', toolName: 'pwsh', origin: 'main', escalation: 'workspace-write',
    startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_400, queueMs: 0, assembleMs: 100, reviewMs: 300, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'rule', modelOutcome, actualModel: 'p/m', effort: 'low',
    risk, riskSource: 'model', authorization, authorizationSource: 'model', failureCategory: null,
    decisionRuleKind: 'guard', unpersisted: false, legacy: true,
  };
  const record = {
    ...row, schemaVersion: 1, persisted: true, capture: 'summary',
    decisionReason: REVOKED_REASON, rationale, rationaleSource: 'model', attempts: 1,
    requestedProvider: 'p', requestedModel: 'm', actualProvider: 'p', stage: 'reviewing',
  };
  return { list: { status: 'ok', records: [row], hasUnpersisted: false }, detail: { status: 'ok', record } };
}

/**
 * 按给定列表与详情应答挂审查视图，展开首行后返回列表与详情的 JSON 文本。
 * @param {object} listValue - `traceRecords` 应答的 value。
 * @param {object} detailValue - `traceRecord` 应答的 value。
 * @param {{lang?: string}} [options] - 界面语言档。
 * @returns {Promise<{listText: string, detailText: string}>}
 */
async function mountRecords(listValue, detailValue, { lang = 'zh' } = {}) {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: listValue };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: detailValue };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const dicts = env.dictionaries[0].dicts;
  const t = (key) => dicts[lang][key] ?? key;
  const props = { t, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listTree = render(view.component, props);
  findAllByClass(listTree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailBlock = findByClass(render(view.component, props), 'dsafm_review_detail');
  return { listText: JSON.stringify(listTree), detailText: JSON.stringify(detailBlock) };
}

test('决定归属：模型建议允许——新线不再有模型允许之后的点名核对，允许照实结算、模型结论与理由不被改判', async (t) => {
  // 旧线会按 scopeGuard.revoked 把允许改判为 rejected/source:rule；需求 §3.3 与 design §5.2 退役了这条路径，
  // 程序不在模型作答后重新解释用户意图（design §5.2 第 760 行、§5.2 结算段第 772 行）。
  const run = await revokedApprovalOf(t, {
    kind: 'model-allow', risk: 'low', authorization: 'high', rationale: '模型给出的允许理由',
    riskSource: 'model', authorizationSource: 'model', rationaleSource: 'model', attempts: 1, provider: 'p', model: 'm',
    scopeGuard: revokedGuard(),
  });
  assert.equal(run.outcome, 'allowed-once', '模型允许不再被程序按核对结果改判');
  const record = run.detail.record;
  assert.equal(record.finalOutcome, 'allowed-once');
  assert.equal(record.modelOutcome, 'allow');
  assert.equal(record.decisionSource, 'model', '新记录的决定来源只有 model/rule（H1—H3、升权上限、无法辨认动作）/human');
  assert.equal(record.decisionRuleKind, null, '新记录不再有 permission-target 类别');
  assert.equal(record.decisionReason ?? null, null, '没有程序核对结果，规则原因不带');
  assert.equal(record.rationale, '模型给出的允许理由');
  assert.equal(record.rationaleSource, 'model');
  assert.match(run.notice, /^\[自动审批\]/u);
});

test('决定归属：旧点名核对记录回读——规则拦截与保护性分类、规则原因进理由卡（两语）', async () => {
  // 旧线点名核对记录（已退役）：模型建议允许、核对以撤销为由不采纳，决定来源 rule、类别 guard、规则原因单列。
  const { list, detail } = legacyGuardRecord({ modelOutcome: 'allow', rationale: '模型给出的允许理由', risk: 'low', authorization: 'high' });
  const { listText, detailText } = await mountRecords(list, detail);
  assert.ok(listText.includes('规则拦截'), '列表主位是规则拦截');
  assert.ok(listText.includes('保护性拦截'), '列表副行按规则类别成词');
  assert.ok(!listText.includes('最终审批：') && !listText.includes('模型结论：'), '旧「最终审批：」「模型结论：」前缀不再出现');
  assert.ok(detailText.includes('规则拦截'), '详情决定来源为规则拦截');
  assert.ok(detailText.includes('保护性拦截'));
  assert.ok(detailText.includes(REVOKED_REASON), '规则原因按理由正文显示');
  assert.ok(!detailText.includes('规则原因：') && !detailText.includes('决定方式：'), '不再有「规则原因：」「决定方式：」标签');
  assert.ok(!detailText.includes('模型给出的允许理由'), '规则决定时理由卡显示规则原因，不并列模型理由');
  const en = await mountRecords(list, detail, { lang: 'en' });
  assert.ok(en.detailText.includes('Rule blocked'), '英文档决定来源为 Rule blocked');
  assert.ok(en.detailText.includes('Guard block'), '英文档规则类别成词');
  assert.ok(en.detailText.includes(REVOKED_REASON), '规则原因原文不翻译');
  assert.ok(!en.detailText.includes('Reason for the rule decision:'), '英文档不再有旧「规则原因」标签');
});
test('决定归属：旧线核对类结论（kind: permission-target）在新线不是合法审查结论——按结论无效结算，不写成规则否决', async (t) => {
  // 审查端口的合法结论类别里没有 permission-target：端口按“无效的结论类别”报 failure，运行时按结论无效拒绝
  // （design §5.2 第 772 行：模型未取得有效结论时转人工或拒绝，卡片与通知用故障句）。模型实报的 deny 与等级照实
  // 保留，决定来源是 failure 而不是 rule，没有规则原因句。
  const run = await revokedApprovalOf(t, {
    kind: 'permission-target', reason: REVOKED_REASON, risk: 'high', authorization: 'low',
    rationale: '模型自己给出的拒绝理由', riskSource: 'model', authorizationSource: 'model', rationaleSource: 'model',
    finishReason: 'stop', modelOutcome: 'deny', scopeGuard: revokedGuard(),
  });
  assert.equal(run.outcome, 'rejected');
  const record = run.detail.record;
  assert.equal(record.finalOutcome, 'rejected');
  assert.equal(record.decisionSource, 'failure', '不是规则否决：核对类别在新线按结论无效处理');
  assert.equal(record.failureCategory, 'invalid-verdict');
  assert.equal(record.decisionRuleKind, null);
  assert.equal(record.decisionReason ?? null, null, '没有规则原因句');
  assert.equal(record.modelOutcome, 'deny', '模型确实建议拒绝时不改写成允许');
  assert.equal(record.risk, 'high');
  assert.equal(record.riskSource, 'model');
  assert.match(run.notice, /模型审查未能完成：结论无效/u, '通知用结论无效的故障句，不用撤销句');
});

test('决定归属：旧点名核对记录回读——模型自己建议拒绝且核对确认撤销时，模型拒绝结论不再单列，决定来源与规则原因归规则', async () => {
  const { list, detail } = legacyGuardRecord({ modelOutcome: 'deny', rationale: '模型自己给出的拒绝理由', risk: 'high', authorization: 'low' });
  const { listText, detailText } = await mountRecords(list, detail);
  assert.ok(listText.includes('规则拦截'), '列表主位是规则拦截');
  assert.ok(!listText.includes('模型结论：') && !listText.includes('最终审批：'), '旧「模型结论：」「最终审批：」前缀不再出现');
  assert.ok(detailText.includes('规则拦截'), '详情决定来源为规则拦截');
  assert.ok(detailText.includes('保护性拦截'));
  assert.ok(detailText.includes(REVOKED_REASON), '规则原因按理由正文显示');
  assert.ok(!detailText.includes('模型自己给出的拒绝理由'), '规则决定时理由卡显示规则原因，不并列模型理由');
  assert.ok(!detailText.includes('规则原因：') && !detailText.includes('决定方式：'), '不再有旧标签');
});
test('审查视图：装配环节超时结算行——环节与失败类别按服务端 stage/failureCategory 成词', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({
    approvalId: 'apD', callId: 'call_D', toolName: 'pwsh-D', origin: 'main', escalation: 'danger-full-access',
    startedAt: 1_700_000_030_000, endedAt: 1_700_000_030_020, queueMs: null, reviewMs: null, humanWaitMs: null,
    finalOutcome: 'rejected', decisionSource: 'timeout', modelOutcome: 'timeout', actualModel: null, effort: null,
    risk: null, riskSource: null, authorization: null, authorizationSource: null, failureCategory: 'assemble-timeout',
  });
  const detail = traceDetail({
    ...row, stage: 'assembling', failureStage: 'assembling', capture: 'summary',
    rationale: '装配超时：配置读取、审查模型解析或材料装配未在时限内完成', rationaleSource: 'model',
  });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector({ eventNodes: [] }), ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.match(text, /审查故障/, '决定来源为审查故障');
  assert.match(text, /材料准备超时/, '失败类别成词（副行与决定来源格）');
  assert.ok(!text.includes('当前阶段'), '已结束记录无「当前阶段」句');
  assert.match(text, /装配超时/, '理由段携带服务端 rationale');
  const techTree = await openDrawer(view, props, 'drawer.tech');
  assert.equal(techValueOf(techTree, '发生问题的阶段'), '准备材料', '阶段在技术标识抽屉成词');
  assert.ok(!JSON.stringify(techTree).includes('未能完成的原因：材料准备超时'), '旧「标签：值」整句形态不再出现');
});

test('审查视图：status=partial 标注不完整，详情缺段按一级缺省并显示服务端降级码', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'partial', records: [TRACE_ROWS[0]], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'partial', record: TRACE_DETAILS.apA, degraded: 'corrupt-lines' } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listText = JSON.stringify(render(view.component, props));
  assert.match(listText, /只读到了部分内容。/, '列表部分可读必须标注');
  assert.ok(!listText.includes('列表先显示最近的记录'), '旧保留范围说明已删除');
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /只读到了部分内容。/, '详情同样标注部分可读');
  const reasoningText = JSON.stringify(await openDrawer(view, props, 'drawer.reasoning'));
  assert.equal((reasoningText.match(/未能读取此项。/g) ?? []).length, 1, '部分可读时缺段写「未能读取此项。」而不是确认未记录');
  assert.ok(!reasoningText.includes('本次未记录此项。'), '部分可读时不得把缺段说成确定未记录');
  assert.ok(!reasoningText.includes('模型未提供'), '部分可读时不得归模型未提供');
  const techTree = await openDrawer(view, props, 'drawer.tech');
  assert.equal(techValueOf(techTree, '读取降级'), 'corrupt-lines', '顶层降级码原样进技术标识抽屉');
  assert.ok(!JSON.stringify(techTree).includes('缺失或异常情况：'), '旧码表句不再出现');
});

test('审查视图：容量丢弃的详情按 degraded.record-dropped 成词，不显示未知码', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'partial', records: [TRACE_ROWS[0]], hasUnpersisted: false, readState: 'partial', degraded: 'record-dropped' } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'partial', record: TRACE_DETAILS.apA, readState: 'complete', degraded: 'record-dropped', missing: ['settle'] } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listText = JSON.stringify(render(view.component, props));
  assert.match(listText, /只读到了部分内容。/, '列表标注不完整');
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /只读到了部分内容。/, '详情标注部分可读');
  const techTree = await openDrawer(view, props, 'drawer.tech');
  assert.equal(techValueOf(techTree, '读取降级'), 'record-dropped', '降级码原样进技术标识抽屉');
  assert.equal(techValueOf(techTree, '缺失部分'), 'settle', '缺失部分原值');
  assert.ok(!JSON.stringify(techTree).includes('容量不足，部分记录未能保存。'), '旧码表句不出现');
});

test('审查视图：hasUnpersisted 显示未持久化横幅，详情 persisted=false 显示行级标注', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0] }];
  const detail = traceDetail({ ...TRACE_ROWS[0], ...TRACE_DETAILS.apA, persisted: false });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: true } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.match(text, /部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。/, 'hasUnpersisted=true 渲染未保存横幅');
  assert.ok(!text.includes('只读到了部分内容。'), '读取未降级不渲染读取提示');
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /这条记录含尚未写入磁盘的内容。/, '详情 persisted=false 渲染行级标注');

  // 对照：persisted=true 且 hasUnpersisted=false 不渲染任何未持久化提示。
  resetHooks();
  const cleanDetail = traceDetail({ ...TRACE_ROWS[0], ...TRACE_DETAILS.apA, persisted: true });
  const env2 = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: cleanDetail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env2.ctx);
  const view2 = env2.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props2 = { t: reviewT, ...view2.options.inject() };
  render(view2.component, props2);
  await tick();
  await tick();
  hookIndex = 0;
  const cleanText = JSON.stringify(render(view2.component, props2));
  assert.ok(!cleanText.includes('未保存到磁盘'), '已持久化且无写失败：横幅与行级标注都不渲染');
});

test('审查视图：理由来源缺省与 capture 三分派按服务端字段分派', async () => {
  /** 以一份详情渲染一次并返回文本。 */
  const renderOne = async (detail) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [TRACE_ROWS[1]], hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return { view, props, tree: render(view.component, props), text: JSON.stringify(render(view.component, props)) };
  };
  /** 依次展开四个全文抽屉，返回各抽屉里命中句子的总次数。 */
  const drawerCountOf = async (rendered, needle) => {
    let total = 0;
    for (const key of ['drawer.reasoning', 'drawer.input', 'drawer.prompt', 'drawer.output']) {
      const tree = await openDrawer(rendered.view, rendered.props, key);
      total += (JSON.stringify(tree).match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu')) ?? []).length;
    }
    return total;
  };
  // 理由未提供：理由卡写「模型未提供」，不拼「理由来源：模型未提供」。
  const missing = await renderOne(traceDetail({
    ...TRACE_ROWS[1], rationale: undefined, rationaleSource: 'not-provided', capture: 'summary',
  }));
  assert.ok(missing.text.includes('模型未提供'), 'rationale 缺失且来源未提供 → 模型未提供');
  assert.ok(!missing.text.includes('理由来源：模型未提供'), '不再拼「理由来源：模型未提供」');
  // summary 档：四个全文缺段 → 未开启全文采集。
  const summary = await renderOne(traceDetail({ ...TRACE_ROWS[1], capture: 'summary' }));
  assert.equal(await drawerCountOf(summary, '本次未开启全文采集。'), 4, 'summary 档四个抽屉都写未开启全文采集');
  // full 档但全文段缺失：不构成「未开启」证据 → 统一缺省。
  const full = await renderOne(traceDetail({ ...TRACE_ROWS[1], capture: 'full', prompt: 'P' }));
  assert.equal(await drawerCountOf(full, '本次未记录此项。'), 3, 'capture=full 缺段归统一缺省');
  assert.equal(await drawerCountOf(full, '本次未开启全文采集。'), 0, 'capture=full 不得误报未开启全文采集');
  // 旧记录无 capture 字段：同样不冒充未开启。
  const legacy = await renderOne(traceDetail({ ...TRACE_ROWS[1], capture: undefined }));
  assert.equal(await drawerCountOf(legacy, '本次未记录此项。'), 4, 'capture 缺失的全部缺段归统一缺省');
  assert.equal(await drawerCountOf(legacy, '本次未开启全文采集。'), 0);
});

test('审查视图：无 finalOutcome 时主位回退模型结论并附「未记录最终审批结果」', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({
    ...TRACE_ROWS[0], approvalId: 'apD', callId: 'call_D', finalOutcome: null, decisionSource: null, modelOutcome: 'allow',
  });
  const detail = traceDetail({ ...TRACE_DETAILS.apA, ...row });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listText = JSON.stringify(render(view.component, props));
  assert.match(listText, /未结算/, '无 finalOutcome 时主位为未结算徽章');
  assert.match(listText, /本次未记录最终审批结果。/, '行内附缺失说明，不冒充最终批准');
  assert.ok(!listText.includes('最终审批：') && !listText.includes('模型结论：'), '旧主位前缀不再出现');
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /未结算/, '详情行头同样给未结算徽章');
  assert.match(detailText, /本次未记录最终审批结果。/, '详情同样说明结果缺失');
  assert.ok(!detailText.includes('最终审批结果：'), '不再有「最终审批结果：」句');
});

test('历史读取范围不再渲染（design §4.3 技术标识清单）：记录字段保留，详情无旧「已查范围」块（两语）', async () => {
  const sources = [
    { sessionId: 's1', role: 'current', via: 'window', events: 2, seqRange: [0, 2], cutSeq: 2, unscanned: [[1, 2]], hostReason: 'host read failed' },
    { sessionId: 's1', role: 'current', via: 'anchor-scan', events: 3, seqRange: [3, 5], cutSeq: 5, anchorScanReused: true },
  ];
  const record = traceDetail({ approvalId: 'apR', callId: 'call_R', contextSources: sources, capture: 'summary' });
  const zh = await mountReviewDetail({}, { record });
  const text = flatText(findByClass(zh.detailTree, 'dsafm_review_detail'));
  assert.ok(!text.includes('已查范围'), '旧「已查范围」块不再渲染');
  assert.ok(!text.includes('已取事件数'), '旧事件数句不再渲染');
  assert.ok(!text.includes('未查范围'), '旧未查范围句不再渲染');
  assert.equal(text.includes('读取范围：'), false, '不使用未定稿标题');
  assert.deepEqual(record.contextSources, sources, '记录字段保留，界面不再展示');
  const en = await mountReviewDetail({}, { record }, { lang: 'en' });
  const enText = flatText(findByClass(en.detailTree, 'dsafm_review_detail'));
  assert.ok(!enText.includes('Range checked') && !enText.includes('Not checked'), '英文档同样不渲染旧读取范围块');
});

test('读取范围失败不再渲染（design §4.3）：旧块级失败句与插件侧失败文本都不出现，记录字段保留', async () => {
  const record = traceDetail({
    approvalId: 'apR',
    callId: 'call_R',
    contextSources: [{ sessionId: 's1', role: 'current', via: 'window', events: 0, sourceReadState: 'unreadable', error: 'legacy plugin failure' }],
    capture: 'summary',
  });
  const view = await mountReviewDetail({}, { record });
  assert.ok(!view.detailText.includes('未能读取会话材料。'), '旧块级失败句不再渲染');
  assert.ok(!view.detailText.includes('只读到了部分会话材料。'), '旧部分材料句不再渲染');
  assert.ok(!view.detailText.includes('plugin-window-no-progress'), '插件内部失败文本不出现');
  assert.equal(record.contextSources[0].sourceReadState, 'unreadable', '记录字段保留');
});

test('停止原因缺席（design §4.3）：输出抽屉仍显示“未记录停止原因”，闭集外值与缺席同口径', async () => {
  const absent = await mountReviewDetail({}, { record: traceDetail({ approvalId: 'apR', callId: 'call_R', finishReason: undefined, capture: 'summary' }) });
  const absentOut = JSON.stringify(await openDrawer(absent.view, absent.props, 'drawer.output'));
  assert.ok(absentOut.includes('停止原因：未记录停止原因'), '缺席仍保留停止原因行');
  const unknown = await mountReviewDetail({}, { record: traceDetail({ approvalId: 'apR', callId: 'call_R', finishReason: 'timeout', capture: 'summary' }) });
  const unknownOut = JSON.stringify(await openDrawer(unknown.view, unknown.props, 'drawer.output'));
  assert.ok(unknownOut.includes('停止原因：未记录停止原因'), '闭集外值不显示内部码');
  assert.ok(!unknownOut.includes('timeout'), '闭集外值不显示内部代码');
});

/** ISS-562／streamExit 用例共用：按给定列表与详情应答挂审查视图，展开首行后返回列表与详情的 JSON 文本与树。 */
async function mountReviewDetail(listValue, detailValue, { lang = 'zh', keepDetailApprovalId = false } = {}) {
  resetHooks();
  const client = loadClient();
  const row = traceRow({ approvalId: 'apR', callId: 'call_R', toolName: 'pwsh-R', finalOutcome: null, decisionSource: null, modelOutcome: 'allow', ...(listValue && Array.isArray(listValue.records) && listValue.records[0] !== undefined ? listValue.records[0] : {}) });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false, ...listValue } };
      if (endpoint === 'approveForMe/traceRecord') {
        // 给了 record 便以它为准；缺 approvalId 时用展开行补齐（真实服务端详情总带 approvalId）。
        // 展开行 = 首行显示的列表末行：详情归属按它判。
        const list = Array.isArray(listValue?.records) && listValue.records.length > 0 ? listValue.records : [row];
        const firstDisplayed = list[list.length - 1];
        const record = detailValue && detailValue.record && typeof detailValue.record === 'object'
          ? { ...detailValue.record, ...(keepDetailApprovalId === true ? {} : { approvalId: firstDisplayed.approvalId }) }
          : undefined;
        return { ok: true, value: { status: 'ok', record: traceDetail({ ...row }), ...detailValue, ...(record !== undefined ? { record } : {}) } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const dicts = env.dictionaries[0].dicts;
  const t = (key) => dicts[lang][key] ?? key;
  const props = { t, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const listTree = render(view.component, props);
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailTree = render(view.component, props);
  const detailBlock = findByClass(detailTree, 'dsafm_review_detail');
  return { listTree, listText: JSON.stringify(listTree), detailTree, detailText: JSON.stringify(detailTree), blockText: JSON.stringify(detailBlock), view, props, t };
}

/** ISS-713 保存确认假时钟：截获保存确认用的定时器并手工推进。 */
function fakeSaveTimers() {
  const savedSet = globalThis.setTimeout;
  const savedClear = globalThis.clearTimeout;
  let next = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = next;
    next += 1;
    timers.set(id, { fn, ms, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  return {
    count: () => timers.size,
    /** 推进虚拟时间：先执行到期的定时器（只执行一次），再清掉到期项。 */
    advance: (ms) => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        if (timer.ms <= ms) timer.fn(...timer.args);
      }
    },
    restore: () => {
      globalThis.setTimeout = savedSet;
      globalThis.clearTimeout = savedClear;
    },
  };
}

/** ISS-713 用例共用：各类可编辑字段的暂存与期望生效值。 */
const ISS713 = {
  editFallback(root, value) { // 枚举（fallback）
    const field = findAllByClass(root, 'dsafm_field').find((node) => JSON.stringify(node).includes('"approve-for-me-ctl-fallback"'));
    const select = findAllByClass(field, 'dsafm_input').find((node) => node.type === 'select');
    select.props.onChange({ target: { value } });
  },
  editNumber(root, marker, text) { // 数值文本控件（如 reviewer.timeoutMs / concurrency.max）
    const field = findAllByClass(root, 'dsafm_field').find((node) => JSON.stringify(node).includes(marker));
    const input = findAllNodes(field, (node) => node.type === primitivesStub.SettingsValueField)[0];
    input.props.onEdit(text);
  },
  editBool(root, marker, value) { // 布尔下拉（如 concurrency.queueCountsTowardReview）
    const field = findAllByClass(root, 'dsafm_field').find((node) => JSON.stringify(node).includes(marker));
    const select = findAllByClass(field, 'dsafm_input').find((node) => node.type === 'select');
    select.props.onChange({ target: { value } });
  },
};

/**
 * ISS-713 用例共用：挂一份可写设置页并展开卡片。
 * @param {object} [options] - 传给 makeCtx 的选项；snapshot 默认含各字段的用户层覆盖。
 * @returns {Promise<object>} 环境、卡片、props 与最小操作集合。
 */
async function mountIss713(options = {}) {
  resetHooks();
  const client = loadClient();
  const snapshot = options.snapshot ?? {
    status: 'ready',
    value: {
      fallback: 'ask',
      mode: 'rules',
      reviewer: { timeoutMs: 95000, maxTokens: 4000, model: 'zai/glm-5.3' },
      concurrency: { max: 4, models: [{ provider: 'zai', model: 'glm-5.3', max: 4 }], queueCountsTowardReview: true },
      ui: { trace: { maxRecords: 20 } },
    },
    base: { fallback: 'reject', reviewer: { timeoutMs: 60000 } },
    user: {
      fallback: 'ask',
      reviewer: { timeoutMs: 95000 },
      concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 4 }] },
    },
    revision: 1,
    writable: true,
    ...(options.snapshotPatch ?? {}),
  };
  const env = makeCtx({ ...options, snapshot });
  client.apply(env.ctx);
  const registrations = env.registrations.filter((entry) => entry.options.name === 'plugins.bundle.config');
  const card = registrations[registrations.length - 1];
  const dicts = env.dictionaries[env.dictionaries.length - 1].dicts;
  const lang = options.lang ?? 'zh';
  const t = (key) => dicts[lang][key] ?? key;
  const props = { t, scope: env.scope, ...card.options.inject() };
  const renderNow = () => {
    hookIndex = 0;
    return render(card.component, props);
  };
  let current = await expandCard(card.component, props);
  const api = {
    env, card, props, t, dicts, lang, get current() { return current; },
    renderNow,
    /** 重渲染并返回当前树。 */
    draw: () => {
      current = renderNow();
      return current;
    },
    status: () => findAllNodes(current, (node) => node.props?.role === 'status')[0],
    statusText: () => flatText(findAllNodes(current, (node) => node.props?.role === 'status')[0]),
    saveBtn: () => findByClass(current, 'dsafm_save'),
    rereadBtn: () => findAllNodes(current, (node) => node.type === 'button' && node.props?.className === 'dsafm_button' && node.props?.key === 'reread')[0],
    /** 点保存并只推进一次 tick（保存中的界面）。 */
    clickSave: async () => {
      findByClass(current, 'dsafm_save').props.onClick();
      await tick();
      current = renderNow();
    },
    /** 推进一次 tick 并重渲染。 */
    step: async () => {
      await tick();
      current = renderNow();
      return current;
    },
  };
  return api;
}

/** ISS-713：只让 getState 返回指定值，其余 RPC 给空值。 */
const iss713ConfigCall = (value) => async (endpoint) => (
  endpoint === 'approveForMe/getState' ? { ok: true, value } : { ok: true, value: {} }
);

test('ISS-713 保存 10 秒无响应：显示无响应句与重新读取，保存按钮保持保存中…禁用；迟到失败才落成未能保存', async () => {
  const timers = fakeSaveTimers();
  try {
    const h = await mountIss713();
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '发出后立即显示保存中…');
    assert.equal(h.saveBtn().props.disabled, true, '原请求未结算时保存禁用');
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '10 秒无结算显示服务没有响应原句');
    assert.ok(h.rereadBtn() !== undefined, '无响应时提供重新读取');
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '无响应不代表原请求已结算，按钮仍显示保存中…');
    assert.equal(h.saveBtn().props.disabled, true, '写入未结算时保存保持禁用');
    // 原请求迟到拒绝：本地快照未写入，按本批核对后显示未能保存并恢复保存入口。
    gate.resolve(false);
    await h.step();
    assert.ok(h.statusText().includes(h.t('card.failed')), '回读未写入时显示未能保存');
    assert.equal(h.statusText().includes(h.t('save.status.noResponse')), false, '失败结算不叠加无响应句');
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '结算失败后恢复保存入口');
    assert.equal(h.saveBtn().props.disabled, false, '草稿仍在，保存可重试');
  } finally {
    timers.restore();
  }
});

test('ISS-713 无响应后重新读取：configEffective 已等于本批写入时显示已保存，原请求未结算仍禁用保存中…；迟到失败不改状态行', async () => {
  const timers = fakeSaveTimers();
  try {
    let configEffective;
    const h = await mountIss713({
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: configEffective === undefined ? {} : { configEffective } }
        : { ok: true, value: {} }),
    });
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：无响应句在场');
    configEffective = { fallback: 'reject' };
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.saved')), '新鲜生效值确认已写入后显示设置已保存');
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '回读确认生效后原请求即使未结算也立即恢复保存入口');
    assert.equal(h.saveBtn().props.disabled, true, '无后续修改时保存仍置灰');
    gate.resolve(false);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.saved')), '迟到失败不覆盖已确认的设置已保存');
    assert.equal(h.statusText().includes(h.t('card.failed')), false, '迟到失败不落成未能保存');
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '迟到失败保持保存入口');
    assert.equal(h.saveBtn().props.disabled, true, '无后续修改时保存置灰');
  } finally {
    timers.restore();
  }
});

test('ISS-713 快照生效值相符而 configEffective 不符：按尚未生效保留并等新鲜来源追上，不因快照相符提前清', async () => {
  const timers = fakeSaveTimers();
  try {
    let configEffective = { fallback: 'ask' };
    const h = await mountIss713({
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: { configEffective } }
        : { ok: true, value: {} }),
    });
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    // 用户层与快照生效值都已等于本批写入，但新鲜 configEffective 仍是旧值。
    await h.env.pushSnapshot((next) => {
      next.user.fallback = 'reject';
      next.value.fallback = 'reject';
    });
    await h.step();
    await h.step();
    const effectiveLine = h.t('save.status.effectiveMismatch').replace('{field}', h.t('field.fallback'));
    assert.ok(h.statusText().includes(effectiveLine), `快照相符但新鲜来源不符时按尚未生效显示：${h.statusText()}`);
    assert.equal(h.statusText().includes(h.t('save.status.saved')), false, '快照相符不得越过新鲜来源显示已保存');
    assert.ok(h.rereadBtn() !== undefined, '尚未生效时提供重新读取');
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '原请求未结算仍显示保存中…');
    assert.equal(h.saveBtn().props.disabled, true, '原请求未结算保存仍禁用');
    // 下一次核对的新鲜来源追上：重新读取确认已保存，原请求仍未结算。
    configEffective = { fallback: 'reject' };
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.saved')), '新鲜来源追上后显示设置已保存');
    gate.resolve(true);
    await h.step();
    await h.step();
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '迟到成功只恢复保存入口');
  } finally {
    timers.restore();
  }
});

test('ISS-713 configEffective 与 configError 同时在场：客户端不把它用于核对，保持无响应句', async () => {
  const timers = fakeSaveTimers();
  try {
    const h = await mountIss713({
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: { configError: 'config-unreadable', configEffective: { fallback: 'reject' } } }
        : { ok: true, value: {} }),
    });
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：无响应句在场');
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '带 configError 的生效值不用于核对，保持无响应句');
    assert.equal(h.statusText().includes(h.t('save.status.saved')), false, '不得按降级来源确认已保存');
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '原请求未结算仍显示保存中…');
    gate.resolve(false);
    await h.step();
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '结算失败恢复保存入口');
  } finally {
    timers.restore();
  }
});

test('ISS-713 模型对象与两张行表经真实设置页保存后无响应：configEffective 键序、行序不同仍按形状确认', async () => {
  const timers = fakeSaveTimers();
  try {
    const initialRules = [
      { match: { provider: 'deepseek', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' },
    ];
    const initialModels = [{ provider: 'zai', model: 'glm-5.3', max: 2 }];
    let configEffective = {
      reviewer: { model: { model: 'zai/glm-5.3', effort: 'low' }, parentModelRules: initialRules },
      concurrency: { models: initialModels },
    };
    const h = await mountIss713({
      snapshot: {
        status: 'ready',
        value: {
          fallback: 'ask',
          reviewer: { model: { model: 'zai/glm-5.3', effort: 'low' }, parentModelRules: structuredClone(initialRules) },
          concurrency: { models: structuredClone(initialModels) },
        },
        base: {},
        user: {
          fallback: 'ask',
          reviewer: { model: { model: 'zai/glm-5.3', effort: 'low' }, parentModelRules: structuredClone(initialRules) },
          concurrency: { models: structuredClone(initialModels) },
        },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/modelCatalog') {
          return { ok: true, value: { providers: [
            { id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-air' }] },
            { id: 'deepseek', models: [{ id: 'deepseek-chat' }] },
          ] } };
        }
        if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }, { id: 'high' }] } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { configEffective } };
        return { ok: true, value: {} };
      },
    });
    // 默认审查模型对象：模型换新、档位仍为 low。
    findAllByClass(h.current, 'dsafm_model')[0].props.onChange({ target: { value: 'zai/glm-5.3-air' } });
    await h.step();
    await h.step();
    await h.step();
    const mapFieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(h.t('card.field.parentModelRules')));
    findByClass(mapFieldOf(h.current), 'dsafm_map_add').props.onClick();
    await h.step();
    let mapRows = findAllByClass(h.current, 'dsafm_map_row');
    assert.equal(mapRows.length, 2, '父模型规则加到两行');
    findByClass(mapRows[1], 'dsafm_map_scope_mode').props.onChange({ target: { value: 'named' } });
    await h.step();
    mapRows = findAllByClass(h.current, 'dsafm_map_row');
    findByClass(mapRows[1], 'dsafm_map_provider').props.onChange({ target: { value: 'zai' } });
    await h.step();
    mapRows = findAllByClass(h.current, 'dsafm_map_row');
    findByClass(mapRows[1], 'dsafm_map_parent').props.onChange({ target: { value: 'zai/glm-5.3-air' } });
    await h.step();
    mapRows = findAllByClass(h.current, 'dsafm_map_row');
    cellControl(mapRows[1].props.children[2]).props.onChange({ target: { value: 'zai/glm-5.3-air' } });
    await h.step();
    await h.step();
    mapRows = findAllByClass(h.current, 'dsafm_map_row');
    cellControl(mapRows[1].props.children[3]).props.onChange({ target: { value: 'high' } });
    await h.step();
    // 模型并发行表：两行，第二行同时带 provider／model／max。
    const concField = findAllByClass(h.current, 'dsafm_field').find((field) => JSON.stringify(field).includes(h.t('card.field.concurrencyModels')));
    findByClass(concField, 'dsafm_map_add').props.onClick();
    await h.step();
    let concRows = findAllByClass(h.current, 'dsafm_cmap_row');
    assert.equal(concRows.length, 2, '并发行表加到两行');
    cellControl(concRows[1].props.children[0]).props.onChange({ target: { value: 'zai/glm-5.3-air' } });
    await h.step();
    concRows = findAllByClass(h.current, 'dsafm_cmap_row');
    cellControl(concRows[1].props.children[1]).props.onChange({ target: { value: '3' } });
    await h.step();
    assert.equal(h.saveBtn().props.disabled, false, '模型对象、父规则两行与并发行表两行都已暂存');
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：无响应句在场');
    // 同一批写入的另一种键序、行序：对象键序与行序都不应影响形状核对。
    configEffective = {
      concurrency: { models: [
        { max: 3, model: 'glm-5.3-air', provider: 'zai' },
        { max: 2, model: 'glm-5.3', provider: 'zai' },
      ] },
      reviewer: {
        parentModelRules: [
          { effort: 'high', target: { model: 'glm-5.3-air', provider: 'zai' }, match: { model: 'glm-5.3-air', provider: 'zai' } },
          { effort: 'low', target: { model: 'glm-5.3', provider: 'zai' }, match: { model: 'deepseek-chat', provider: 'deepseek' } },
        ],
        model: { effort: 'low', model: 'zai/glm-5.3-air' },
      },
    };
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.saved')), `键序与行序不同仍应确认已保存：${h.statusText()}`);
    assert.equal(h.statusText().includes(h.t('save.status.noResponse')), false, '确认后无响应句清除');
    gate.resolve(true);
  } finally {
    timers.restore();
  }
});

test('ISS-713 无响应后“重新读取”自身失败：显示未能读取设置，保留重新读取与保存中…禁用；再次读取成功后回到无响应句', async () => {
  const timers = fakeSaveTimers();
  try {
    let failNext = false;
    const h = await mountIss713({
      call: async (endpoint) => {
        if (endpoint !== 'approveForMe/getState') return { ok: true, value: {} };
        return failNext ? { ok: false } : { ok: true, value: {} };
      },
    });
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：无响应句在场');
    failNext = true;
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.rereadFailed')), '读取失败显示未能读取设置');
    assert.ok(h.rereadBtn() !== undefined, '读取失败保留重新读取');
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '读取失败不改变原请求未结算的保存中…');
    assert.equal(h.saveBtn().props.disabled, true, '读取失败不恢复保存入口');
    failNext = false;
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '再次读取成功但用户层仍未写入：回到无响应句');
  } finally {
    timers.restore();
  }
});

test('ISS-713 回读确认已保存后用户继续编辑：设置已保存句清除，原请求未结算仍显示保存中…禁用；结算后恢复保存入口', async () => {
  const h = await mountIss713();
  ISS713.editFallback(h.current, 'reject');
  await h.step();
  const gate = deferred();
  h.env.scope.mutate = () => gate.promise;
  await h.clickSave();
  await h.env.pushSnapshot((next) => {
    next.user.fallback = 'reject';
    next.value.fallback = 'reject';
  });
  await h.step();
  await h.step();
  assert.ok(h.statusText().includes(h.t('save.status.saved')), '前置：回读确认设置已保存');
  ISS713.editNumber(h.current, 'approve-for-me-ctl-reviewer-timeoutMs', '99000');
  await h.step();
  await h.step();
  assert.equal(h.statusText().includes(h.t('save.status.saved')), false, '继续编辑清除设置已保存句');
  assert.equal(h.rereadBtn() !== undefined, false, '继续编辑后不提供重新读取');
  assert.equal(h.saveBtn().props.children, h.t('card.save'), '回读确认已保存后保存入口已恢复，新编辑可保存');
  assert.equal(h.saveBtn().props.disabled, false, '新编辑仍在，保存可点');
  gate.resolve(true);
  await h.step();
  await h.step();
  assert.equal(h.saveBtn().props.children, h.t('card.save'), '迟到旧响应不改变保存入口');
  assert.equal(h.saveBtn().props.disabled, false, '迟到旧响应不清新编辑，保存仍可点');
});

test('ISS-713 含 unset 的批次不按 configEffective 确认：用户层未删除覆盖时保持无响应句，失败结算落成未能保存', async () => {
  const timers = fakeSaveTimers();
  try {
    const h = await mountIss713({ call: iss713ConfigCall({ configEffective: { fallback: 'ask', reviewer: { timeoutMs: 60000 } } }) });
    const field = findAllByClass(h.current, 'dsafm_field').find((node) => JSON.stringify(node).includes('"approve-for-me-ctl-reviewer-timeoutMs"'));
    findByClass(field, 'dsafm_reset').props.onClick();
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：无响应句在场');
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), 'unset 用户层仍有覆盖：生效值相同也不能确认已保存');
    assert.equal(h.statusText().includes(h.t('save.status.saved')), false, '不得把 unset 批次误判为已保存');
    gate.resolve(false);
    await h.step();
    assert.ok(h.statusText().includes(h.t('card.failed')), '用户层未删除覆盖，失败结算显示未能保存');
  } finally {
    timers.restore();
  }
});

test('ISS-713 生效值未应用后重新读取：configEffective 与写入相符即改为已保存；迟到失败不改状态行', async () => {
  let configEffective;
  const h = await mountIss713({
    call: async (endpoint) => (endpoint === 'approveForMe/getState'
      ? { ok: true, value: configEffective === undefined ? {} : { configEffective } }
      : { ok: true, value: {} }),
  });
  ISS713.editFallback(h.current, 'reject');
  await h.step();
  const gate = deferred();
  h.env.scope.mutate = () => gate.promise;
  await h.clickSave();
  // 用户层已写、宿主快照生效值仍滞后：快照回读显示尚未生效。
  await h.env.pushSnapshot((next) => {
    next.user.fallback = 'reject';
  });
  await h.step();
  await h.step();
  const effectiveLine = h.t('save.status.effectiveMismatch').replace('{field}', h.t('field.fallback'));
  assert.ok(h.statusText().includes(effectiveLine), `快照生效值不符时显示尚未生效：${h.statusText()}`);
  assert.ok(h.rereadBtn() !== undefined, '尚未生效时提供重新读取');
  // 新鲜生效值已等于写入：configEffective 优先于过期的快照生效值。
  configEffective = { fallback: 'reject' };
  h.rereadBtn().props.onClick();
  await tick();
  await tick();
  h.draw();
  assert.ok(h.statusText().includes(h.t('save.status.saved')), 'configEffective 与写入相符时改为设置已保存');
  assert.equal(h.statusText().includes(effectiveLine), false, '旧快照的尚未生效句被新鲜来源覆盖');
  gate.resolve(false);
  await h.step();
  assert.ok(h.statusText().includes(h.t('save.status.saved')), '迟到失败不覆盖已确认的设置已保存');
  assert.equal(h.statusText().includes(h.t('card.failed')), false, '已确认后迟到失败不显示未能保存');
});

test('ISS-713 确认等待 5 秒后重新读取：configEffective 已等于本批写入时结束确认并显示已保存', async () => {
  const timers = fakeSaveTimers();
  try {
    const h = await mountIss713({ mutateSilent: true, call: iss713ConfigCall({ configEffective: { fallback: 'reject' } }) });
    ISS713.editFallback(h.current, 'reject');
    await h.step();
    await h.clickSave();
    assert.equal(h.saveBtn().props.children, h.t('card.saving'), '前置：确认等待中');
    timers.advance(5000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.unconfirmed')), '前置：超时未确认句在场');
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.ok(h.statusText().includes(h.t('save.status.saved')), '重新读取核对通过后显示设置已保存');
    assert.equal(h.statusText().includes(h.t('save.status.unconfirmed')), false, '未确认句被核对结果替换');
    assert.equal(h.saveBtn().props.children, h.t('card.save'), '确认等待结束，保存入口恢复');
  } finally {
    timers.restore();
  }
});

test('ISS-562 记录三态：readState=partial 时列表标题注明只读到部分内容，无终态只写「无法确认最终审批结果」；complete 才写「本次未记录」', async () => {
  // 对照：整文件读到且无损坏 → 确认未记录。
  const complete = await mountReviewDetail({ readState: 'complete' }, { readState: 'complete', missing: [] });
  assert.ok(!complete.listText.includes('只读到了部分内容。'), 'complete 不标部分内容');
  assert.match(complete.listText, /本次未记录最终审批结果。/, 'complete 且已读到模型行：确认未记录');
  assert.match(complete.detailText, /本次未记录最终审批结果。/, '详情同样显示行内缺失句');
  assert.ok(!complete.listText.includes('无法确认最终审批结果。'), 'complete 不写无法确认');
  // 部分可读：列表与详情都只说无法确认；已读到的行照常显示。
  const partial = await mountReviewDetail({ status: 'partial', readState: 'partial', damagedLines: 2, tornLastLine: true }, { readState: 'partial', damagedLines: 2, tornLastLine: true, missing: ['settle'] });
  assert.ok(partial.listText.includes('只读到了部分内容。'), '列表标题注明只读到部分内容');
  assert.ok(partial.listText.includes('未结算'), '已读到的行照常显示徽章');
  assert.ok(partial.listText.includes('无法确认最终审批结果。'), 'partial 下列表行只写无法确认');
  assert.ok(!partial.listText.includes('本次未记录最终审批结果。'), 'partial 下列表行不写本次未记录');
  assert.ok(partial.detailText.includes('只读到了部分内容。'), '详情另标只读到了部分内容');
  assert.ok(partial.detailText.includes('部分记录行已损坏，其余可读内容仍可查看。'), '有损坏行时按原句说明');
  assert.ok(partial.detailText.includes('最后一条记录不完整。'), '末行不全时按原句说明');
  // status=partial 但 readState 缺席（旧服务端）：沿用 status 推导，仍只写无法确认。
  const legacy = await mountReviewDetail({ status: 'partial' }, { status: 'partial' });
  assert.ok(legacy.listText.includes('无法确认最终审批结果。'), '旧服务端按 status=partial 推导为无法确认');
  assert.ok(legacy.detailText.includes('无法确认最终审批结果。'), '详情行头同样无法确认');
  assert.ok(!legacy.listText.includes('本次未记录最终审批结果。'), '不写确认未记录');
});
test('ISS-562 记录三态：missing 含 settle 进技术标识抽屉；unreadable 进失败态；partial 无损坏行时不显示损坏句；已有终态在三态下照常显示', async () => {
  const missingSettle = await mountReviewDetail({ readState: 'complete' }, { readState: 'complete', missing: ['settle'] });
  assert.ok(missingSettle.listText.includes('本次未记录最终审批结果。'), '列表按自己的 readState=complete 写确认未记录');
  const missingTech = await openDrawer(missingSettle.view, missingSettle.props, 'drawer.tech');
  assert.equal(techValueOf(missingTech, '缺失部分'), 'settle', 'missing 含 settle 时技术标识列出缺失部分');
  // unreadable：详情进失败态（服务端 status=failed），不显示损坏行数。
  const unreadable = await mountReviewDetail({ readState: 'unreadable' }, { status: 'failed', readState: 'unreadable', record: null, reason: 'EIO' });
  assert.ok(unreadable.blockText.includes('未能读取这条记录的详情。'), 'unreadable 详情显示读取失败原句并可重试');
  assert.ok(!unreadable.blockText.includes('部分记录行已损坏'), 'unreadable 不显示损坏行数');
  assert.ok(!unreadable.blockText.includes('本次未记录最终审批结果。'), 'unreadable 详情不写本次未记录');
  // partial 但没有损坏行计数、末行完整：只标部分内容，不写损坏句。
  const cleanPartial = await mountReviewDetail({ status: 'partial', readState: 'partial' }, { readState: 'partial', damagedLines: 0, tornLastLine: false, missing: [] });
  assert.ok(cleanPartial.blockText.includes('只读到了部分内容。'), '仍标部分内容');
  assert.ok(!cleanPartial.blockText.includes('部分记录行已损坏') && !cleanPartial.blockText.includes('最后一条记录不完整'), '无损坏行／末行完整时不写损坏句');
  // 已有终态：三种 readState 下都照常显示结果徽章，不出现任何缺失句。
  for (const readState of ['complete', 'partial', 'unreadable']) {
    resetHooks();
    const client = loadClient();
    const row = traceRow({ approvalId: 'apF', callId: 'call_F', finalOutcome: 'rejected', modelOutcome: 'allow' });
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: readState === 'partial' ? 'partial' : 'ok', records: [row], hasUnpersisted: false, readState } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: traceDetail({ ...row }), readState, missing: [] } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const listText = JSON.stringify(render(view.component, props));
    assert.match(listText, /人工拒绝/, `readState=${readState} 列表照常显示结果徽章`);
    assert.ok(!listText.includes('无法确认最终审批结果') && !listText.includes('本次未记录最终审批结果'), `readState=${readState} 有终态时无缺失句`);
  }
});
test('记录详情 streamExit：按状态显示 §6.4.5 第 584 行原句，无该字段不渲染', async () => {
  // 对照：没有 streamExit（模型流已确认退出）→ 不出现任何退出状态句。
  const none = await mountReviewDetail({}, {});
  assert.ok(!none.blockText.includes('尚未确认模型调用已结束') && !none.blockText.includes('退出时出错') && !none.blockText.includes('请求结束后，模型调用才确认退出'), '无 streamExit 不渲染退出状态句');
  assert.equal(findAllByClass(none.detailTree, 'dsafm_stream_exit').length, 0, '无 streamExit 时不渲染该块');
  // unconfirmed 有等待时长。
  const waited = await mountReviewDetail({}, { record: traceDetail({ finalOutcome: null, modelOutcome: 'allow', streamExit: { status: 'unconfirmed', waitedMs: 1500 } }) });
  assert.ok(waited.blockText.includes('已等待 1500 毫秒，仍未确认模型调用已结束。'), 'unconfirmed 带时长原句');
  assert.ok(!waited.blockText.includes('尚未确认模型调用已结束。'), '有时长不写无时长句');
  // unconfirmed 无等待时长。
  const noWait = await mountReviewDetail({}, { record: traceDetail({ finalOutcome: null, modelOutcome: 'allow', streamExit: { status: 'unconfirmed' } }) });
  assert.ok(noWait.blockText.includes('尚未确认模型调用已结束。'), 'unconfirmed 无时长原句');
  // exited-late；带 error 另加退出报错句。
  const late = await mountReviewDetail({}, { record: traceDetail({ finalOutcome: null, modelOutcome: 'allow', streamExit: { status: 'exited-late', waitedMs: 2300 } }) });
  assert.ok(late.blockText.includes('请求结束后，模型调用才确认退出。'), 'exited-late 原句');
  assert.ok(!late.blockText.includes('已等待'), 'exited-late 不写等待句');
  const errored = await mountReviewDetail({}, { record: traceDetail({ finalOutcome: null, modelOutcome: 'allow', streamExit: { status: 'unconfirmed', waitedMs: 80, error: 'cleanup failed' } }) });
  assert.ok(errored.blockText.includes('已等待 80 毫秒，仍未确认模型调用已结束。'), '状态句照常');
  assert.ok(errored.blockText.includes('模型调用在退出时出错：cleanup failed。'), '带 error 另加 §6.4.5 第 584 行报错句');
  // 英文档取对应原句。
  const en = await mountReviewDetail({}, { record: traceDetail({ finalOutcome: null, modelOutcome: 'allow', streamExit: { status: 'exited-late' } }) }, { lang: 'en' });
  assert.ok(en.blockText.includes('The model call was confirmed to have ended after the request ended.'), '英文原句');
});

test('ISS-622 详情缺字段按事实分句：完整读取才写「本次未记录此项。」，部分可读/坏行/刷新旧详情写「未能读取此项。」并保留已读内容', async () => {
  const row = traceRow({ approvalId: 'ap622', callId: 'call_622', toolName: 'pwsh-622', finalOutcome: 'rejected', modelOutcome: 'allow' });
  const detail = traceDetail({ ...row, capture: 'full', prompt: 'PROMPT-622', rationale: 'R-622', rationaleSource: 'model', schemaVersion: 1, persisted: true });
  /** 按给定详情应答挂一次视图并展开首行，返回视图、props 与当前渲染树。 */
  const mount = async (respond) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return respond();
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return { view, props, tree: () => render(view.component, props) };
  };
  /** 依次展开 input/reasoning/output 三个抽屉，统计命中句子的总次数。 */
  const absentInDrawers = async (mounted, needle) => {
    let total = 0;
    for (const key of ['drawer.reasoning', 'drawer.input', 'drawer.output']) {
      const tree = await openDrawer(mounted.view, mounted.props, key);
      total += (JSON.stringify(tree).match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu')) ?? []).length;
    }
    return total;
  };
  // 完整读取：确认未记录（三次全文缺段）＋已读到的提示词照常显示。
  let mounted = await mount(() => ({ ok: true, value: { status: 'ok', record: detail, readState: 'complete', missing: [] } }));
  let text = JSON.stringify(mounted.tree());
  assert.ok(text.includes('R-622'), '已读到的理由照常保留');
  assert.equal(await absentInDrawers(mounted, '本次未记录此项。'), 3, '完整读取时 input/reasoning/output 缺段为确认未记录');
  assert.equal(await absentInDrawers(mounted, '未能读取此项。'), 0, '完整读取不得写读取不到');
  const promptTree = await openDrawer(mounted.view, mounted.props, 'drawer.prompt');
  assert.ok(JSON.stringify(promptTree).includes('PROMPT-622'), '已读到的提示词照常保留');
  // 部分可读（坏行）：同一份已读内容保留，缺段只说未能读取，不冒充确认未记录。
  mounted = await mount(() => ({ ok: true, value: { status: 'partial', record: detail, readState: 'partial', damagedLines: 2, tornLastLine: true, missing: [] } }));
  text = JSON.stringify(mounted.tree());
  assert.equal(await absentInDrawers(mounted, '未能读取此项。'), 3, '部分可读时缺段写「未能读取此项。」');
  assert.equal(await absentInDrawers(mounted, '本次未记录此项。'), 0, '部分可读时不得把缺段说成确定未记录');
  assert.ok(text.includes('R-622'), '部分可读时已读到的理由保留');
  assert.ok(text.includes('部分记录行已损坏，其余可读内容仍可查看。'), '坏行按 §6.4.5 第 592 行说明');
  // 刷新旧详情：重读失败保留上次内容并标旧，缺段仍只说未能读取。
  let fail = false;
  mounted = await mount(() => (fail
    ? { ok: false, error: { message: 'boom' } }
    : { ok: true, value: { status: 'partial', record: detail, readState: 'partial', damagedLines: 0, tornLastLine: false, missing: [] } }));
  let tree = mounted.tree();
  const reload = findAllByClass(tree, 'dsafm_button').find((node) => flatText(node) === '重新读取');
  assert.ok(reload, '部分可读详情提供重新读取');
  fail = true;
  reload.props.onClick();
  mounted.tree(); // 重渲染触发重拉（替身副作用在渲染期执行）
  await tick();
  await tick();
  hookIndex = 0;
  tree = mounted.tree();
  text = JSON.stringify(tree);
  assert.ok(text.includes(REVIEW_TEXT['view.staleDetail']), '刷新失败保留旧内容并标旧');
  assert.equal(await absentInDrawers(mounted, '未能读取此项。'), 3, '旧详情缺段只说未能读取');
  assert.equal(await absentInDrawers(mounted, '本次未记录此项。'), 0, '旧详情不得把缺段说成确定未记录');
  const stalePrompt = await openDrawer(mounted.view, mounted.props, 'drawer.prompt');
  assert.ok(JSON.stringify(stalePrompt).includes('PROMPT-622'), '旧详情的已读内容保留');
});
test('ISS-623 生成截断与显示裁剪分开：完整生成只有字段标「仅显示部分内容。」，生成截断只在详情整条说明', async () => {
  const row = traceRow({ approvalId: 'ap623', callId: 'call_623', toolName: 'pwsh-623', finalOutcome: 'rejected', modelOutcome: 'allow' });
  /** 挂一次详情并返回视图与 props（全文段在抽屉里，默认收起）。 */
  const mount = async (detailFields) => {
    resetHooks();
    const client = loadClient();
    const detail = traceDetail({ ...row, capture: 'full', rationale: 'R-623', rationaleSource: 'model', schemaVersion: 1, persisted: true, ...detailFields });
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail, readState: 'complete', missing: [] } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return { view, props };
  };
  /** 点开指定抽屉并返回文本与各段标题行。 */
  const drawerOf = async (mounted, key) => {
    const tree = await openDrawer(mounted.view, mounted.props, key);
    return { text: JSON.stringify(tree), sections: findAllByClass(tree, 'dsafm_review_section').map((node) => flatText(node)) };
  };
  // 完整生成＋短显示：只有被裁剪的输出段标「仅显示部分内容。」，不出现生成截断说明。
  const short = await mount({ truncated: false, prompt: 'PROMPT-COMPLETE', output: 'OUTPUT-CLIPPED…' });
  const shortOutput = await drawerOf(short, 'drawer.output');
  const shortPrompt = await drawerOf(short, 'drawer.prompt');
  assert.ok(shortOutput.sections.some((line) => line.includes('输出') && line.includes('仅显示部分内容。')), '存储裁剪后带省略号的字段标「仅显示部分内容。」');
  assert.ok(shortPrompt.sections.some((line) => line.includes('提示词') && !line.includes('仅显示部分内容。')), '完整显示的提示词不标字段裁剪');
  assert.ok(!shortOutput.text.includes('模型达到生成上限，未能给出完整结论。'), '完整生成不说明生成截断');
  // 生成截断＋完整提示：整条说明一次，提示词与输出都完整显示，不按段贴截断标签。
  const truncated = await mount({ truncated: true, prompt: 'PROMPT-FULL-TEXT', output: 'OUTPUT-FULL-TEXT' });
  const truncatedOutput = await drawerOf(truncated, 'drawer.output');
  const truncatedPrompt = await drawerOf(truncated, 'drawer.prompt');
  assert.equal((truncatedOutput.text.match(/模型达到生成上限，未能给出完整结论。/g) ?? []).length, 1, '生成截断只在详情整条说明一次');
  assert.ok(truncatedOutput.sections.every((line) => !line.includes('仅显示部分内容。')), '完整显示的字段不标部分内容');
  assert.ok(truncatedPrompt.sections.every((line) => !line.includes('仅显示部分内容。')), '完整提示词不标部分内容');
  assert.ok(truncatedOutput.sections.every((line) => !line.includes('已截断')) && truncatedPrompt.sections.every((line) => !line.includes('已截断')), '生成截断不按段贴「已截断」');
  assert.ok(truncatedOutput.text.includes('OUTPUT-FULL-TEXT'), '完整输出照常显示');
  assert.ok(truncatedPrompt.text.includes('PROMPT-FULL-TEXT'), '完整提示照常显示');
});
test('审查视图：未知枚举回落原值，顶层 degraded 多值逐码成词（含 entry 前缀族与未知码）', async () => {
  resetHooks();
  const client = loadClient();
  const codes = ['queue-full', 'source-unverified', 'pending-entries-omitted'];
  const row = traceRow({ ...TRACE_ROWS[0], approvalId: 'apX' });
  const detail = traceDetail({
    ...row, rationale: 'r', rationaleSource: 'model', capture: 'summary',
    stage: 'made-up', modelSource: 'made-up-layer', finishReason: 'future-stop',
  });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') {
        return { ok: true, value: { status: 'ok', record: detail, degraded: [...codes, 'entry:tool-call', 'recheck-failed', 'future-degraded-code'].join(',') } };
      }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.match(text, /made-up-layer（含义未知）/, '未知 modelSource 按原值（含义未知）展示');
  assert.ok(!text.includes('当前阶段'), 'stage 字段不再渲染（已结束记录无当前阶段句）');
  const techTree = await openDrawer(view, props, 'drawer.tech');
  const techText = JSON.stringify(techTree);
  assert.equal(
    techValueOf(techTree, '读取降级'),
    [...codes, 'entry:tool-call', 'recheck-failed', 'future-degraded-code'].join(','),
    '顶层 degraded 多值原样列出（含 entry 前缀族与未知码）',
  );
  assert.ok(!techText.includes('缺失或异常情况：'), '旧码表句不出现');
  const outputText = JSON.stringify(await openDrawer(view, props, 'drawer.output'));
  assert.match(outputText, /停止原因：未记录停止原因/);
  assert.ok(!outputText.includes('future-stop'), '闭集外停止原因不显示原码（design §10.5）');
});

test('审查视图 §10.2：degraded=none 表示无标记，不渲染该段', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apN' }];
  const detail = traceDetail({ ...rows[0], rationale: 'r', rationaleSource: 'model', capture: 'summary' });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: args?.approvalId === 'apN' ? detail : null, degraded: 'none' } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(!text.includes('缺失或异常情况'), 'degraded=none（无标记语义，design §8.2）不渲染该 meta 段');
  assert.ok(!text.includes('none（含义未知）'), 'none 不得按未知枚举展示');
});

test('接管审批卡 §10.2：原因子句（含排队超时）与 deny 空理由省略冒号', async () => {
  resetHooks();
  const client = loadClient();
  const dict = {
    'cardstate.waiting': '等待你决定',
    'cardstate.waiting.deny': '模型未允许这项操作。理由：{reason}。',
    'cardstate.waiting.denyNoReason': '模型未允许这项操作，但没有说明原因。',
    'cardstate.waiting.timeout': '自动审查超时，未取得结论。',
    'cardstate.waiting.error': '自动审查未能完成。这不是操作危险的判定。',
    'cardcause.other': '其他通道故障（{v}）',
    ...DOCK_TEXT,
  };
  const renderEntry = async (entry) => {
    resetHooks();
    const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [entry] } }) });
    client.apply(env.ctx);
    const dock = env.registrations.find((item) => item.options.name === 'conversation.input.dock');
    const t = (key) => dict[key] ?? key;
    return JSON.stringify(await renderDock(dock, { sessionId: 's1', t, ...dock.options.inject() }));
  };
  // deny 且理由为空：使用定稿的无理由句，不渲染冒号槽（requirements §6.4.4 第 541 行）。
  const denyEmpty = await renderEntry(dockEntry({ cause: 'deny', reason: '', deadlineAt: null, deadlineKind: null }));
  assert.match(denyEmpty, /模型未允许这项操作，但没有说明原因。/, 'deny 空理由使用定稿无理由句');
  // timeout：定稿句，不带理由位。
  const timeout = await renderEntry(dockEntry({ cause: 'timeout', reason: 'ignored', deadlineAt: null, deadlineKind: null }));
  assert.ok(timeout.includes('需要你决定 · 自动审批未放行'));
  assert.ok(timeout.includes('自动审查超时，未取得结论。'));
  // queue-timeout：排队等待时限到点，按排队环节表述，不冒充审查超时。
  const queueTimeout = await renderEntry(dockEntry({ cause: 'queue-timeout', reason: '', deadlineAt: null, deadlineKind: null }));
  assert.ok(queueTimeout.includes('需要你决定 · 自动审批未放行'));
  assert.ok(queueTimeout.includes('排队时间已到，模型尚未开始审查。'));
  assert.ok(!queueTimeout.includes('自动审查超时'), '排队超时不得误称审查超时');
  // 队列已满：新服务端直接给 cause=queue-full；旧服务端曾归到 queue-timeout，但 limit 仍给出
  // 真实类别 queue-full；必须选「队列已满」句，不折成排队超时（requirements §6.4.4 第 543 行）。
  const queueFull = await renderEntry(dockEntry({
    cause: 'queue-timeout',
    reason: '',
    deadlineAt: null,
    deadlineKind: null,
    limit: { category: 'queue-full', field: 'concurrency.queueMax', adjustable: 'plugin', value: 3, unit: 'count', source: 'unknown', usage: 3, usageUnit: 'count', missing: [] },
  }));
  assert.match(queueFull, /队列已满，本次申请未进入模型审查。/);
  assert.ok(!queueFull.includes('排队时间已到'), '队列已满不得折成排队超时');
  // 用户关闭排队（queueMax=0）：服务端以 cause=queue-timeout、字段 concurrency.queueMax 表示需要排队但被禁用。
  const queueDisabled = await renderEntry(dockEntry({
    cause: 'queue-timeout',
    reason: '',
    deadlineAt: null,
    deadlineKind: null,
    limit: { category: 'queue-timeout', field: 'concurrency.queueMax', adjustable: 'plugin', value: 0, unit: 'count', source: 'unknown', usage: null, usageUnit: 'count', missing: ['usage'] },
  }));
  assert.match(queueDisabled, /申请不能立即开始，当前设置不允许排队。/);
  assert.ok(!queueDisabled.includes('排队时间已到') && !queueDisabled.includes('队列已满'), '关闭排队不得误称队列已满或排队超时');
  // 若服务端直接给出 cause=queue-full，同样选队列已满句。
  const queueFullCause = await renderEntry(dockEntry({ cause: 'queue-full', reason: '', deadlineAt: null, deadlineKind: null }));
  assert.match(queueFullCause, /队列已满，本次申请未进入模型审查。/);
  // 客户端防御（§10.2）：cause 缺失按 error 展示定稿句，不带原因槽。
  const noCause = await renderEntry(dockEntry({ reason: 'boom', deadlineAt: null, deadlineKind: null, cause: undefined }));
  assert.match(noCause, /自动审查未能完成。这不是操作危险的判定。/);
  assert.ok(!noCause.includes('其他通道故障'), 'error 定稿句不追加原因类别');
  assert.ok(!noCause.includes('undefined'));
});

test('接管审批卡 §7.4：倒计时按状态锚定，deadlineKind 与状态矛盾（归一化错误）不得使两类时限互串', async () => {
  resetHooks();
  const client = loadClient();
  const dict = {
    'cardstate.reviewing': '正在审查',
    'cardstate.waiting': '等待你决定',
    'cardstate.waiting.deny': '模型未允许这项操作。理由：{reason}。',
    'cardstate.waiting.denyNoReason': '模型未允许这项操作，但没有说明原因。',
    'cardstate.waiting.error': '自动审查未能完成。这不是操作危险的判定。',
    'countdown.seconds': '等待你决定。若未作答，{n} 秒后自动拒绝。',
    'countdown.review': '正在审查，还剩 {n} 秒',
    'countdown.unlimited': '审查无时限',
    ...DOCK_TEXT,
  };
  const realNow = Date.now;
  const renderEntry = async (entry) => {
    resetHooks();
    const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [entry] } }) });
    client.apply(env.ctx);
    const dock = env.registrations.find((item) => item.options.name === 'conversation.input.dock');
    const t = (key) => dict[key] ?? key;
    return JSON.stringify(await renderDock(dock, { sessionId: 's1', t, ...dock.options.inject() }));
  };
  try {
    Date.now = () => 1_000_000;
    // 矛盾组合一：交人工却标 review 截止 → 按状态取人工语义（自动拒绝倒计时），不得串显审查时限。
    const swappedKind = await renderEntry(dockEntry({ cause: 'error', reason: 'r', deadlineAt: 1_090_000, deadlineKind: 'review' }));
    assert.match(swappedKind, /剩余 90 秒/, 'waiting-human 一律按人工截止渲染自动拒绝倒计时');
    assert.ok(!swappedKind.includes('自动审批审查中') && !swappedKind.includes('还剩'), 'deadlineKind 与状态矛盾时不得串显审查倒计时文案');
    // 矛盾组合二：审查中却标 human 截止 → 按状态取审查语义（审查倒计时），不得串显自动拒绝。
    const swappedKind2 = await renderEntry(dockEntry({ state: 'reviewing', reason: null, deadlineAt: 1_090_000, deadlineKind: 'human' }));
    assert.match(swappedKind2, /自动审批审查中[^]{0,40}还剩 90 秒/, 'reviewing 一律按审查截止渲染审查倒计时');
    assert.ok(!swappedKind2.includes('超时未答将自动拒绝'), 'deadlineKind 与状态矛盾时不得串显自动拒绝倒计时');
    // 常规组合仍按各自语义：reviewing + review + null 截止 → 回退防御（无倒计时、无退役的无时限文案）。
    const noDeadline = await renderEntry(dockEntry({ state: 'reviewing', reason: null, deadlineAt: null, deadlineKind: 'review' }));
    assert.ok(!noDeadline.includes('审查无时限'), '退役文案 countdown.unlimited 不得出现');
    assert.ok(!noDeadline.includes('还剩'), '缺失截止不得渲染倒计时');
  } finally {
    Date.now = realNow;
  }
});

/** 当前字典、等义样本和源文本变异使用同一个登记集与事实检查器。 */
/** 已由 requirements 逐字用例锁定的键：不再套旧事实登记（登记要求「实际使用 {effective}」等旧句事实）。 */
const REQUIREMENTS_EXACT_ONLY = new Set(['composer.title', 'warn.modelIssue.global', 'warn.modelIssue.rule', 'warn.modelIssue.session']);
function dictionaryFactFailures(dicts) {
  return Object.entries(dicts).flatMap(([lang, dict]) => Object.keys(COPY_FACTS)
    .filter((key) => !REQUIREMENTS_EXACT_ONLY.has(key))
    .flatMap((key) => copyFactFailures(key, lang, dict[key]).map((fact) => `${lang}/${key}: ${fact}`)));
}

test('mode 帮助按 §6.4.1 定稿落库，不再走旧事实登记', () => {
  // requirements §6.4.1 第 434 行的定稿把 help.mode 缩短为「关闭后由 DSH 处理新申请…」；
  // 旧自写长句与它的事实登记一并删除，逐字由 §6.4.1 全表用例接管。
  resetHooks();
  const env = makeCtx();
  loadClient().apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  assert.equal(Object.hasOwn(COPY_FACTS, 'help.mode'), false, '旧 help.mode 事实登记已随定稿删除');
  assert.equal(dicts.zh['help.mode'], '关闭后由 DSH 处理新申请。更改模式不会撤回已作出的决定，也不会删除记录或会话的模型选择。');
  assert.equal(dicts.en['help.mode'], 'When off, DSH handles new requests. Changing the mode does not revoke earlier decisions or delete records or session model choices.');
  assert.equal(dicts.zh['hint.mode'], '开启后，符合条件的升权申请由插件先审查，通过后直接执行；关闭则全部交回 DSH 原生审批。');
  assert.equal(dicts.en['hint.mode'], 'When on, eligible escalation requests are reviewed by the plugin first and run directly once approved; when off, DSH handles every approval itself.');
});

/**
 * 变异锚点降级记录表：`from` 是普通措辞定位锚，生产等义改写后可能缺席。
 * 缺席时跳过该条变异并记入记录表（diagnostic 输出可见），不判失败——生产文案本身由
 * copyFactFailures/dictionaryFactFailures 统一事实判据验证，锚点只承担变异定位职责。
 * 使用记录表的块必须断言最低执行数，跳过不得静默。
 */
const anchorLedger = [];
function skipMissingAnchor(t, where, from) {
  anchorLedger.push(`${where}:${from}`);
  t?.diagnostic?.(`变异锚点缺席，跳过：${where}:${from}`);
}

test('mode唯一事实关系：开态两审查义务与关态四事实的独立反转语料各自失败', (t) => {
  // 独立反转语料：整句追加到自备的等义基线上、经 SOURCE 装载走同一 live 检查链。
  // requirements §6.4.1 第 434 行定稿已删除生产 help.mode 的旧事实登记，故基线由本用例
  // 自备（不再以生产文案的字面锚点定位）；反转句覆盖开态两个审查义务、关态新请求接管／
  // 在途中止／已写入撤销与宿主流程受影响。
  const corpus = [
    ['zh', '开启接管后插件不做规则检查。', 'on-rule-check'],
    ['zh', '开启接管后规则检查不执行。', 'on-rule-check'],
    ['zh', '开启接管后插件不做LLM 审查。', 'on-llm-review'],
    ['zh', '开启接管后LLM 审查不执行。', 'on-llm-review'],
    ['zh', '关闭后插件仍接管新的升权请求。', 'off-reversal'],
    ['zh', '关闭时插件正常接管新请求。', 'off-reversal'],
    ['zh', '关闭后已在审查中的请求立即中止。', 'off-inflight-reversal'],
    ['zh', '关闭后排队中的请求被作废。', 'off-inflight-reversal'],
    ['zh', '关闭后已写入的审批策略被撤销。', 'off-persist-reversal'],
    ['zh', '关闭后审查记录被删除。', 'off-persist-reversal'],
    ['zh', '关闭后宿主审批流程受到影响。', 'host-flow-unaffected'],
    ['zh', '关闭后宿主审批流程被改变。', 'host-flow-unaffected'],
    ['en', ' When on, it takes over without the rule check.', 'on-rule-check'],
    ['en', ' When on, it takes over and the rule check is not performed.', 'on-rule-check'],
    ['en', ' When on, it takes over without LLM review.', 'on-llm-review'],
    ['en', ' When on, it takes over and LLM review does not run.', 'on-llm-review'],
    ['en', ' When off, it still takes over new escalation requests.', 'off-reversal'],
    ['en', ' When off, requests already reviewing are cancelled.', 'off-inflight-reversal'],
    ['en', ' When off, written approval policies are revoked.', 'off-persist-reversal'],
  ];
  // 自备基线：携带总开关的全部受测事实（非生产文案）。
  const baseline = {
    zh: '总开关：开启时执行规则检查与模型审查并接管；切换为「不接管审批」后，插件不再处理新的升权请求，它们按宿主原有的审批流程处理；正在审查或还在排队的请求按开始时的规则继续到完成；已写入子会话的审批策略与身份、审查记录与会话模型选择不会被撤销。',
    en: 'Master switch: when on, it runs the rule check and an independent model review as it takes over; when off, the plugin no longer handles new escalation requests — they follow the host\'s original approval flow; requests still reviewing or queued continue under their starting rules until finished; approval policies and identities already written to subagent sessions, review records, and session model choices are not revoked.',
  };
  for (const lang of ['zh', 'en']) {
    assert.deepEqual(checkModeHelpFacts(baseline[lang]), [], `${lang} 自备基线全部事实在场`);
  }
  for (const [lang, denial, id] of corpus) {
    const mutated = baseline[lang] + denial;
    let count = 0;
    const source = SOURCE.replace(/("help\.mode":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (/[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      count++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(count, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    const actual = env.dictionaries[0].dicts[lang]['help.mode'];
    assert.equal(actual, mutated, '反转句确已进入实际加载字典');
    assert.ok(checkModeHelpFacts(actual).includes(id), `${lang}/${id}:${denial}`);
  }
  assert.equal(corpus.length, 19);
  // 等义正例：整条替换为等义改写后，经 live 装载的检查器必须通过。
  const equivalents = baseline;
  for (const lang of ['zh', 'en']) {
    let count = 0;
    const source = SOURCE.replace(/("help\.mode":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (/[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      count++;
      return prefix + JSON.stringify(equivalents[lang]);
    });
    assert.equal(count, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    assert.equal(env.dictionaries[0].dicts[lang]['help.mode'], equivalents[lang], '等义改写实际加载');
    assert.deepEqual(checkModeHelpFacts(equivalents[lang]), [], `${lang} 等义改写事实完整`);
  }
});

test('当前零值提示：直接反转加载副本由同一live检查检出', () => {
  // 人工时限与拒绝规则的定稿事实已由 helper 同步登记；§6.4.1 定稿后
  // injectMaxBytes 的旧登记已删除，这里只保留仍受统一事实判据约束的审查时限。
  for (const [key, replacements] of [
    ['hint.reviewer.timeoutMs', { zh: '审查时限为 0 时不会超时。', en: 'A review time limit of 0 does not time out at all.' }],
  ]) {
    let index = 0;
    const pattern = new RegExp(`("${key.replaceAll('.', '\\.')}":\\s*)"[^"\\r\\n]*"`, 'gu');
    const source = SOURCE.replace(pattern, (whole, prefix) => prefix + JSON.stringify(index++ === 0 ? replacements.zh : replacements.en));
    assert.equal(index, 2, '必须替换两条真实字典定义');
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    for (const lang of ['zh', 'en']) {
      assert.equal(env.dictionaries[0].dicts[lang][key], replacements[lang], '反转值确已加载');
      assert.ok(dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/${key}:`)), '同一live检查必须检出直接反转');
    }
  }
});

test('当前关键正向事实：逐项在真实关系前插不/not必须由live检查检出', (t) => {
  resetHooks();
  const originalEnv = makeCtx();
  loadClient().apply(originalEnv.ctx);
  const dicts = originalEnv.dictionaries[0].dicts;
  const mutations = [
    ['hint.reviewer.timeoutMs', 'zh', '立即超时', '不立即超时'],
    ['hint.reviewer.timeoutMs', 'en', 'times out immediately', 'does not time out immediately'],
  ];
  // requirements §6.4.1 定稿缩短后，旧 parentModelRules / humanCard / injectMaxBytes / tools /
  // reviewer.model 措辞锚已随旧句删除；剩下仍受统一事实判据约束的锚在此逐项执行。
  for (const [key, enFrom] of [
    ['warn.modelIssue.globalUnset', 'separate call'],
    ['warn.modelIssue.followFailed', 'separate review call'],
  ]) {
    mutations.push([key, 'zh', '独立审查', '不独立审查']);
    mutations.push([key, 'en', enFrom, `not a ${enFrom}`]);
  }
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 4; // 现行独立调用事实的两语锚点；旧 followParent/globalUnsetShadowed 已退役
  for (const [key, lang, from, to] of mutations) {
    if (!dicts[lang][key].includes(from)) { skipMissingAnchor(t, `关键正向事实/${lang}/${key}`, from); skippedAnchors++; continue; }
    executed++;
    const mutated = dicts[lang][key].replace(from, to);
    let count = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      count++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(count, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    assert.equal(env.dictionaries[0].dicts[lang][key], mutated, '否定确已进入真实字典');
    assert.ok(dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/${key}:`)), `${key}/${lang} 紧邻否定必须检出`);
  }
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `关键正向事实变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('复合行为事实：独立动作、主体与对象也各自有真实相反值', (t) => {
  const cases = [
    ['help.reviewer.timeoutMs', 'zh', '建议填不小于 10 秒', '可以填任意秒数'],
    ['help.reviewer.timeoutMs', 'en', 'at least 10 seconds is recommended', 'any number of seconds is allowed'],
  ];
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const errors = [];
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 2; // 记录表化保护的措辞锚用例数（本块全部为 B 类；旧定稿锚已随 §6.4.1 删除）
  for (const [key, lang, from, to] of cases) {
    if (!dicts[lang][key].includes(from)) { skipMissingAnchor(t, `复合行为事实/${lang}/${key}`, from); skippedAnchors++; continue; }
    executed++;
    const mutated = dicts[lang][key].replace(from, to);
    let count = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      count++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(count, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    assert.equal(env.dictionaries[0].dicts[lang][key], mutated);
    if (!dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/${key}:`))) errors.push(`${key}/${lang}:${from}→${to}`);
  }
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `复合行为事实变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('只读提示按定稿提供本机入口，预设缺失不附旧版配置说明', () => {
  const env = makeCtx();
  loadClient().apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  assert.equal(zh['card.readonly'], '此页面只读。请在运行 DSH 的设备上打开插件设置。');
  assert.equal(en['card.readonly'], 'This page is read-only. Open plugin settings on the device running DSH.');
  assert.ok(!SOURCE.includes('card.presets.missing.remedy'));
});

test('审查时限帮助零值语义：填 0 立即超时，人工时限退为后台默认不再占页面文案', () => {
  // design §2.1：human.timeoutMs 不占设置页首屏，其帮助/提示键随字段退役；页面只剩单次审查时限。
  resetHooks();
  const env = makeCtx();
  loadClient().apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  assert.equal(zh['field.reviewer.timeoutMs'], '单次审查时限（秒）');
  assert.equal(en['field.reviewer.timeoutMs'], 'Review time limit (seconds)');
  assert.equal(zh['help.reviewer.timeoutMs'], '单次审查共用的总时限，包括准备材料、调查、压缩与重试；重试不会重新计时。建议填不小于 10 秒的正整数。');
  assert.equal(en['help.reviewer.timeoutMs'], 'Total time shared by material preparation, investigation, compression and retries; retries do not restart the timer. Enter a positive whole number of seconds; at least 10 seconds is recommended.');
  assert.equal(zh['hint.reviewer.timeoutMs'], '准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。');
  assert.equal(en['hint.reviewer.timeoutMs'], 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it. 10 seconds or more is recommended.');
  for (const key of ['help.human.timeoutMs', 'hint.human.timeoutMs', 'field.human.timeoutMs']) {
    assert.equal(zh[key], undefined, `退休页面字段文案不得存在（zh）：${key}`);
    assert.equal(en[key], undefined, `退休页面字段文案不得存在（en）：${key}`);
  }
  for (const text of [zh['hint.reviewer.timeoutMs'], zh['help.reviewer.timeoutMs'], en['hint.reviewer.timeoutMs'], en['help.reviewer.timeoutMs']]) {
    assert.ok(!/仅在|只用于|only when|only used/i.test(text), '不把时限说成只用于 fallback=ask');
  }
});

test('字典按职责保护：稳定名称精确、普通说明事实与占位符', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, '中英字典必须同键成对');
  for (const key of zhKeys) {
    const names = (text) => [...text.matchAll(/\{([a-zA-Z][\w]*)\}/gu)].map((hit) => hit[1]).sort();
    assert.deepEqual(names(zh[key]), names(en[key]), `${key} 两语占位符名称与次数一致`);
  }
  // 状态条（§6.4 审批卡状态条）：旧 cardstate.reviewing / cardstate.waiting 已退役。
  assert.equal(zh['cardline.reviewing'], '自动审批审查中 · {model} · 还剩 {s} 秒');
  assert.equal(zh['cardline.handoff'], '需要你决定 · 自动审批未放行');
  assert.equal(zh['cardstate.reviewing'], undefined);
  assert.equal(zh['cardstate.waiting'], undefined);
  // 退役键零残留（design §7.5）：countdown.unlimited 与 warn.noLimit 属退役分支的键，不得在册。
  assert.equal(zh['countdown.unlimited'], undefined);
  assert.equal(en['countdown.unlimited'], undefined);
  assert.equal(zh['warn.noLimit'], undefined);
  assert.equal(en['warn.noLimit'], undefined);
  // 列表双标注主槽与回退（§8.5.1）。
  // 列表结果徽章七枚与回退（§6.4 审查记录结果徽章）；旧 list.outcome/list.decision 已退役。
  assert.equal(zh['list.outcome'], undefined);
  assert.equal(zh['list.decision'], undefined);
  assert.equal(zh['badge.allow'], '允许');
  assert.equal(zh['badge.modelDeny'], '模型拒绝');
  assert.equal(zh['badge.rule'], '规则拦截');
  assert.equal(zh['badge.failed'], '审查故障');
  assert.equal(zh['badge.humanAllow'], '人工允许');
  assert.equal(zh['badge.humanDeny'], '人工拒绝');
  assert.equal(zh['badge.cancelled'], '已取消');
  assert.equal(zh['view.noOutcome'], '本次未记录最终审批结果。');
  // 说明入口（requirements §6.4.2）。
  assert.equal(zh['help.expand'], '说明');
  assert.equal(zh['help.collapse'], '收起说明');
  assert.equal(en['help.expand'], 'Help');
  assert.equal(en['help.collapse'], 'Hide help');
  // 术语定稿抽查（§7.2.2）：执行助手模型/推理强度/自动选择/已单独设置。
  assert.equal(zh['card.map.parent'], '执行助手模型');
  assert.equal(zh['card.map.col.effort'], '推理强度');
  assert.equal(zh['effort.default'], '自动（模型默认）');
  assert.equal(en['effort.default'], 'Auto (model default)');
  assert.equal(zh['card.override'], '已单独设置');
  assert.equal(en['card.override'], 'Custom setting');
  assert.equal(zh['card.resetField'], '恢复默认');
  assert.equal(en['card.resetField'], 'Restore default');
  // 缺段五键与枚举回退（§8.5.1）。
  for (const key of ['absent.noContext', 'absent.noProbes', 'absent.modelNotProvided', 'absent.notFullCapture', 'absent.unknown']) {
    assert.ok(zh[key], `缺段键应在场：${key}`);
    assert.ok(en[key], `缺段键中英成对：${key}`);
  }
  assert.equal(zh['enum.unknown'], '{v}（含义未知）');
  assert.equal(en['enum.unknown'], '{v} (unrecognized value)');
  // 详情段定稿名（§8.5.1）与保留范围（§8.5）。
  assert.equal(zh['detail.outcome'], '最终审批结果');
  assert.equal(zh['detail.decision'], '模型结论');
  assert.equal(zh['detail.effort'], '推理强度');
  assert.equal(zh['detail.decisionSource'], '决定方式');
  assert.equal(zh['detail.usage'], '实际用量');
  assert.equal(zh['view.retention'], undefined, 'view.retention 已随旧审查页布局退役');

  // 名称和枚举按职责精确保护，普通说明不属于名称。
  const STABLE_NAMES = [
    ["source.rule", "专项规则", "Special rule"],
    ["source.custom", "自定义规则", "Custom rule"],
    ["source.hard", "专项规则", "Special rule"],
    ["source.llm", "审查模型", "Review model"],
    ["source.human", "人工作答", "Manual answer"],
    ["source.timeout", "超时", "Timeout"],
    ["source.gateway", "人工通道已关闭", "Manual channel closed"],
    ["source.signal", "原请求已取消", "Original request cancelled"],
    ["source.error", "审批故障", "Approval failure"],
    ["origin.main", "主会话", "Main session"],
    ["origin.subagent", "委派子代理", "Delegated agent"],
    ["decision.allow", "建议允许", "Allow"],
    ["decision.allowed-once", "允许一次", "Allowed once"],
    ["decision.deny", "建议拒绝", "Deny"],
    ["decision.rejected", "已拒绝", "Rejected"],
    ["decision.timed-out", "已超时", "Timed out"],
    ["decision.error", "失败", "Failed"],
    ["decision.cancelled", "已取消", "Cancelled"],
    ["decision.unavailable", "不可用", "Unavailable"],
    ["card.presets.label", "接管预设", "Takeover presets"],
    ["card.field.defaultModel", "默认审查模型", "Default review model"],
    ["card.field.parentModelRules", "按执行模型匹配审查模型", "Match review model by acting model"],
    ["card.map.col.scope", "作用范围", "Scope"],
    ["card.map.col.parent", "执行助手模型", "Assistant model"],
    ["card.map.parent", "执行助手模型", "Assistant model"],
    ["card.map.col.reviewer", "审查模型", "Review model"],
    ["card.map.col.effort", "推理强度", "Reasoning effort"],
    ["card.map.placeholder.parent", "执行助手模型 ID", "Assistant model ID"],
    ["card.map.placeholder.provider", "供应商 ID", "Provider ID"],
    ["card.map.backToList", "返回列表选择", "Choose from list"],
    ["option.scope.any", "任意供应商", "Any provider"],
    ["option.scope.named", "指定供应商", "Specific provider"],
    ["field.language.ui", "界面与理由语言", "UI and rationale language"],
    ["field.reviewer.timeoutMs", "单次审查时限（秒）", "Review time limit (seconds)"],
    ["field.allowEscalationTo", "最高可批权限", "Maximum approvable permission"],
    ["field.fallback", "自动审查未允许时", "When automatic review does not approve"],
    ["option.fallback.ask", "交给人工决定", "Ask for a manual decision"],
    ["field.ui.inject", "给执行助手的审批通知", "Approval notices for the assistant"],
    ["option.ui.inject.all", "允许、拒绝、超时和故障", "Approvals, denials, timeouts, and failures"],
    ["option.ui.inject.reject", "仅拒绝、超时和故障", "Denials, timeouts, and failures only"],
    ["option.ui.inject.off", "不发送", "Do not send"],
    ["card.override", "已单独设置", "Custom setting"],
    ["effort.default", "自动（模型默认）", "Auto (model default)"],
    ["composer.fallbackBadge", "已回退", "Fallback"],
    ["composer.label", "审查模型", "Review model"],
    ["composer.restoreDefault", "恢复默认（跟随当前执行模型）", "Restore default (follow acting model)"],
    ["detail.outcome", "最终审批结果", "Final approval outcome"],
    ["detail.decision", "模型结论", "Model review result"],
    ["detail.effort", "推理强度", "Reasoning effort"],
    // 评分投影来源区分／风险规则矛盾否决／送审保护来源措辞新键成对定稿：来源注记、模型原建议、非通道否决与发出状态（6.4.3 批准原文）。
    ["score.note.model", "模型提供", "Reported by the model"],
    ["score.note.pluginDefault", "模型未提供；旧版插件补写", "Not provided by the model; filled in by an earlier plugin version"],
    ["score.note.missing", "模型未提供", "Not provided by the model"],
    ["score.note.invalid", "模型给出的值无效", "Invalid value from the model"],
    ["dock.commandEnded", "这次审批已结束，全文已不可用。", "This approval has ended and its full text is no longer available."],
    ["dock.commandUnavailable", "暂时无法取得这次申请的全文。", "The full text of this request is unavailable."],
    ["dock.answerFailed", "答复未能提交。请先确认申请仍待答，再重试。", "Your answer could not be submitted. Check that the request is still pending before trying again."],
    ["dock.answerInvalid", "这次申请已不能作答。", "This request can no longer accept an answer."],
    ["dock.ended", "这次审批已结束。", "This approval has ended."],
    ["dock.stop.reject", "要阻止这次操作，请在审批结束前选择「拒绝」。", "To stop this action, select Reject before approval finishes."],
    ["dock.stop.host", "要取消原申请，请使用 DSH 的取消操作并确认结果。发送消息不会取消申请。", "To cancel the original request, use DSH’s cancel action and check the result. Sending a message does not cancel the request."],
    ["detail.degraded", "缺失或异常情况", "Missing information or errors"],
    ["detail.reasoning", "模型返回的推理文本", "Reasoning returned by the model"],
    ["view.noOutcome", "本次未记录最终审批结果。", "No final approval outcome was recorded."],
    ["view.reasonDefaulted", "模型未提供判断理由。", "The model did not report a rationale."],
    ["view.count", "共 {n} 条", "{n} records in total"],
    ["view.count.one", "共 {n} 条", "{n} record in total"],
    ["view.count.loaded", "已加载 {n} 条", "{n} records loaded"],
    ["view.count.loaded.one", "已加载 {n} 条", "{n} record loaded"],
    ["view.loadEarlier", "加载更早记录", "Load earlier records"],
    ["view.loadingEarlier", "正在读取更早的记录…", "Loading earlier records…"],
    ["view.loadEarlierFailed", "未能读取更早的记录。已显示的记录仍可查看。", "Could not load earlier records. Records already shown are still available."],
    ["view.retryLoadEarlier", "重新读取更早的记录", "Retry loading earlier records"],
    ["view.earliest", "已到最早的记录。", "Reached the earliest record."],
    ["detail.showSaved", "展开已保存的内容", "Show saved text"],
    ["detail.showMore", "继续查看", "Show more"],
    ["detail.collapse", "收起", "Collapse"],
    ["detail.showSaved.field", "展开「{field}」已保存的内容", "Show saved text for {field}"],
    ["detail.showMore.field", "继续查看「{field}」", "Show more of {field}"],
    ["detail.collapse.field", "收起「{field}」", "Collapse {field}"],
    ["detail.loadingMore", "正在读取后续内容…", "Loading more text…"],
    ["detail.moreFailed", "没能读取后续内容。已显示的部分仍可查看。", "Could not load more text. You can still read the part already shown."],
    ["detail.retryMore", "重新读取后续内容", "Retry loading more text"],
    ["detail.allShown", "已显示这项记录中可读取的全部内容。", "All available saved text is shown."],
    ["detail.savedPart", "当时只保存了部分内容。", "Only part of the text was saved."],
    ["detail.removed", "这部分记录已清理。", "This part of the record has been removed."],
    ["detail.noPermission", "当前没有权限读取这部分记录。", "You do not have permission to read this part of the record."],
    ["detail.unknownComplete", "无法确认当时是否保存了完整内容。", "It is unclear whether the full text was saved."],
    ["absent.noContext", "未读取会话上下文。", "No session context was read."],
    ["absent.noProbes", "本次没有调用调查工具。", "No investigation tools were called."],
    ["absent.modelNotProvided", "模型未提供", "Not provided by the model"],
    ["absent.notFullCapture", "本次未开启全文采集。", "Full-text capture was off for this request."],
    ["absent.unknown", "本次未记录此项。", "This item was not recorded."],
    ["absent.unreadable", "未能读取此项。", "This item could not be read."],
    ["detail.decisionSource", "决定方式", "Decision made by"],
    ["detail.actualModel", "实际调用的模型", "Model actually used"],
    ["detail.requestedModel", "请求的模型", "Requested model"],
    ["detail.usage", "实际用量", "Reported usage"],
    ["detail.investigation", "调查摘要", "Investigation summary"],
    ["detail.finishReason", "停止原因", "Finish reason"],
    ["detail.failureCategory", "未能完成的原因", "Reason review did not finish"],
    ["detail.failureStage", "发生问题的阶段", "Affected stage"],
    ["detail.reviewFailureCategory", "自动审查未能完成的原因", "Reason automatic review did not finish"],
    ["detail.reviewFailureStage", "自动审查发生问题的阶段", "Affected stage of automatic review"],
    ["detail.reviewFailureLimit", "自动审查未能完成时的限制", "Limits in effect when automatic review did not finish"],
    ["detail.capture", "记录内容", "Record contents"],
    ["detail.persisted", "是否已存盘", "Saved to disk"],
    ["detail.recordedAt", "记录时间", "Recorded at"],
    ["detail.schemaVersion", "记录格式版本", "Record format version"],
    ["detail.rationale", "判断理由", "Rationale"],
    ["detail.rationaleSource", "理由来源", "Rationale source"],
    ["detail.riskSource", "风险等级来源", "Risk level source"],
    ["detail.authorization", "授权程度", "Authorization level"],
    ["detail.authorizationSource", "授权判断来源", "Authorization source"],
    ["source.model", "审查模型", "Review model"],
    ["source.failure", "审批故障", "Approval failure"],
    ["source.unknown", "未知", "Unknown"],
    ["capture.off", "不采详情", "Details off"],
    ["capture.summary", "摘要", "Summary"],
    ["capture.full", "全文", "Full text"],
    ["finishReason.stop", "已正常结束", "Completed normally"],
    ["usage.inputTokens", "输入：{n} token", "Input tokens: {n}"],
    ["view.unpersistedTag", "未保存到磁盘", "Not saved to disk"],
    ["pending.runtimeUnavailable", "审批服务尚未就绪，暂时无法显示待答申请。", "The approval service is not ready. Pending requests cannot be shown yet."],
    ["pending.reason", "原因：{v}", "Reason: {v}"],
    ["field.trigger.subagents", "自动审批子代理的提权申请", "Auto-approve delegated agent escalations"],
    ["option.trigger.subagents.review", "开启", "On"],
    ["option.trigger.subagents.skip", "关闭", "Off"],
    ["layer.session", "本会话选择", "Session choice"],
    ["layer.parent-map", "执行助手模型规则", "Assistant model rule"],
    ["layer.global", "全局默认", "Global default"],
    ["layer.follow-parent", "跟随执行助手的模型", "Follow the assistant’s model"],
    ["layer.unavailable", "没有可用的审查模型", "No review model available"],
    ["degraded.command", "无法辨认本次操作。", "The requested action could not be identified."],
    ["degraded.cwd", "工作目录未知。", "The working directory is unknown."],
    ["degraded.session-cwd", "工作目录未知。", "The working directory is unknown."],
    ["degraded.transcript", "未能读取会话材料。", "Session material could not be read."],
    ["degraded.transcript-read-failed", "未能读取会话材料。", "Session material could not be read."],
    ["degraded.transcript-truncated", "只读到了部分会话材料。", "Only part of the session material was read."],
    ["degraded.entry", "这条材料只保留了一部分。", "Only part of this item was kept."],
    ["degraded.all", "模型没有给出结论。", "The model returned no decision."],
    ["degraded.output-truncated", "未能收全模型回复。", "The full model reply was not received."],
    ["degraded.output-empty", "模型没有给出结论。", "The model returned no decision."],
    ["degraded.superseded", "这次申请已有最终决定。", "This request already has a final decision."],
    ["degraded.queue-overflow", "队列已满（queue-overflow）", "Queue full (queue-overflow)"],
    ["degraded.queue-timeout", "排队超时（queue-timeout）", "Queue wait timeout (queue-timeout)"],
    ["degraded.breaker-open", "旧版处于冷却期，本次没有启动审查。", "The older version was in cooldown; this review did not start."],
    ["degraded.inject-fail", "通知未送达执行助手。", "The notice did not reach the assistant."],
    ["degraded.entries-omitted", "旧记录省略了部分{item}。", "Some {item} are omitted in the older record."],
    ["degraded.transcript-disabled", "旧版按当时的设置关闭了这项读取。", "The older version’s settings disabled this read."],
    ["degraded.trusted-entries-omitted", "旧记录省略了部分{item}。", "Some {item} are omitted in the older record."],
    ["degraded.trusted-entry", "这条材料只保留了一部分。", "Only part of this item was kept."],
    ["degraded.trusted-bytes-truncated", "旧记录省略了部分{item}。", "Some {item} are omitted in the older record."],
    ["degraded.trusted-disabled", "旧版按当时的设置关闭了这项读取。", "The older version’s settings disabled this read."],
    ["degraded.backfill-failed", "旧版补读历史失败。", "The older version could not retrieve earlier history."],
    ["backfill.none", "旧版没有启动历史补读。", "The older version did not request earlier history."],
    ["backfill.ok", "旧版已补读历史。", "The older version retrieved earlier history."],
    ["backfill.no-match", "旧版在已查范围内没有找到可信消息。", "No trusted message was found in the range checked by the older version."],
    ["backfill.failed", "旧版补读历史失败。", "The older version could not retrieve earlier history."],
    ["backfill.exhausted", "旧版达到当时的用量上限：{item}。", "The older version reached its limit for {item}."],
    ["backfill.disabled", "旧版按当时的设置关闭了这项读取。", "The older version’s settings disabled this read."],
    ["backfill.omittedNone", "未省略。", "Nothing was omitted."],
    ["backfill.rangeKnown", "省略的事件序号：{range}", "Omitted event numbers: {range}"],
    ["backfill.rangeUnknown", "无法确认省略了哪一段。", "The omitted range could not be confirmed."],
    ["enum.unknown", "{v}（含义未知）", "{v} (unrecognized value)"],
    ["composer.title", "为本会话选择审查模型。根会话的选择也适用于没有单独选择的委派子代理。", "Choose a review model for this session. A root session’s choice also applies to delegated agents without their own choice."],
    ["composer.actualModel", "实际使用：{model}", "Model used: {model}"],
    ["composer.actualUnknown", "尚不能确定实际模型。", "The model in use could not be confirmed."],
    ["composer.source", "来源：{source}", "Source: {source}"],
    ["composer.currentSource", "当前：{source}", "Current: {source}"],
    ["composer.unspecified", "未指定", "Not specified"],
    ["composer.catalogFailed", "未能读取模型目录。请检查模型服务后重试。", "Could not load the model catalog. Check the model service and try again."],
    ["composer.failed", "未能更改本会话的审查模型。", "Could not change this session’s review model."],
    ["warn.modelIssue.global", "默认审查模型不可用：{reason}。", "The default review model is unavailable: {reason}."],
    ["warn.modelIssue.rule", "规则所选模型不可用：{reason}。", "The model selected by this rule is unavailable: {reason}."],
    ["warn.modelIssue.session", "本会话所选的 {model} 不可用：{reason}。", "The model selected for this session, {model}, is unavailable: {reason}."],
    ["warn.modelIssue.fallback", "改用 {model}（{source}）。", "Using {model} instead ({source})."],
    ["warn.modelIssue.noFallback", "没有其他可用的审查模型。", "No other review model is available."],
    ["dock.action.program", "程序内容", "Program text"],
    ["dock.action.arguments", "操作参数", "Action arguments"],
    ["dock.action.reason", "申请理由", "Reason for the request"],
    ["dock.aria.card", "{action}：等待审批", "{action}: waiting for approval"],
    ["dock.aria.expand", "展开{action}的全文", "Expand full text for {action}"],
    ["dock.aria.collapse", "收起{action}的全文", "Collapse full text for {action}"],
    ["dock.aria.reject", "拒绝{action}", "Reject {action}"],
    ["dock.aria.allowOnce", "仅本次允许{action}", "Allow {action} once"],
    ["cardstate.waiting.risk", "模型指出风险：{reason}", "The model identified a risk: {reason}"],
    ["cardstate.waiting.authorization", "授权没有覆盖：{scope}", "Authorization does not cover: {scope}"],
  ];
  for (const [key, zhText, enText] of STABLE_NAMES) {
    assert.equal(zh[key], zhText, key + ' 中文稳定名称');
    assert.equal(en[key], enText, key + ' 英文稳定名称');
  }
  // 排队/队列句按 requirements §6.4.4 第 542–543 行定稿：排队时限到点、队列已满与关闭排队三句分开，
  // 不互相折用；协议码 queue-timeout 的精确保护由 degraded.queue-timeout 行与 pending cause 枚举测试承担。
  for (const [lang, dict] of [['zh', zh], ['en', en]]) {
    assert.equal(dict['cardstate.waiting.queueTimeout'], lang === 'zh' ? '排队时间已到，模型尚未开始审查。' : 'The queue wait expired before model review began.');
    assert.equal(dict['cardstate.waiting.queueFull'], lang === 'zh' ? '队列已满，本次申请未进入模型审查。' : 'The queue is full. This request did not reach model review.');
    assert.equal(dict['cardstate.waiting.queueDisabled'], lang === 'zh' ? '申请不能立即开始，当前设置不允许排队。' : 'The request could not start immediately and queueing is disabled.');
    assert.equal(dict['cardstate.waiting.assembleTimeout'], lang === 'zh' ? '准备材料超时，模型尚未开始审查。' : 'Preparing the material timed out before model review began.');
  }
  assert.deepEqual(dictionaryFactFailures({ zh, en }), [], '当前两语字典的全部登记事实都受测');
  // requirements §6.4.1 定稿已把 maxTokens 的风险长句（含防拆连接符）换成
  // 「模型可能来不及给出结论」，旧显示保护断言随旧句删除；token 显示保护由 copy-facts
  // 自备语料用例继续覆盖。
  // 「补取」术语防拆（DOC-V01）：可信上下文与补取各说明句内嵌 \u2060，删除后语义事实仍在。
  // 上下文可信补取字段已随 evidence 组退役，术语防拆断言不再适用。
});

test('审查视图：详情匹配 PTC 子调用行；生成截断按记录级说明；拿不到 useTrajectory 时只列已知值', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apP', callId: 'call_ptc', finalOutcome: 'allowed-once', truncated: true, queueMs: 100, reviewMs: 100, startedAt: 1_700_000_009_500, endedAt: 1_700_000_009_850, decision: null, outcome: 'rejected', source: 'llm', reason: '危险写入', subject: null }];
  const detail = { ...rows[0], humanWaitMs: 0, prompt: 'P2' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const propsSub = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, propsSub);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, propsSub), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, propsSub);
  await tick();
  await tick();
  hookIndex = 0;
  const subText = JSON.stringify(render(view.component, propsSub));
  // 匹配的是 subCalls 里的结算子调用（callTime→time = 1500ms）。Z＝起止差 350ms
  //（在场分段 100+100+0=350ms——装配段计入审批一侧，design §8.5），Y = 1150ms
  //（formatMillis 一位小数 → 1.1 s），差值标为估算（requirements §6.4.5 第 576 行）。
  assert.match(subText, /工具总耗时：1\.5 s · 业务工具执行（估算）：1\.1 s/);
  assert.ok(!subText.includes('审批耗时：'), '第二行不重复审批耗时');
  const outputText = JSON.stringify(await openDrawer(view, propsSub, 'drawer.output'));
  assert.match(outputText, /模型达到生成上限，未能给出完整结论。/, 'truncated=true 时在输出抽屉按记录级说明生成截断');
  assert.ok(!outputText.includes('已截断') && !subText.includes('已截断'), '完整显示的提示词不得被贴「已截断」');

  // 没有 useTrajectory（旧宿主）：只列已知值，不猜 X，也不崩。
  resetHooks();
  const env2 = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env2.ctx);
  const view2 = env2.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props2 = { t: reviewT, ...view2.options.inject() };
  render(view2.component, props2);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view2.component, props2), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view2.component, props2);
  await tick();
  await tick();
  hookIndex = 0;
  const text2 = JSON.stringify(render(view2.component, props2));
  assert.match(text2, /审批总计 0\.35 s/);
  assert.equal(text2.includes('审批耗时：'), false, '拿不到轨迹时不重复审批总计');
  assert.ok(!text2.includes('工具总耗时'), '拿不到轨迹时不显示总时长');
});

test('耗时对照：同调用且总时长确含审批才显示执行耗时估算；负差/未知/不可关联只列已知值', async () => {
  /** 按一条记录、详情与轨迹快照挂记录视图并展开首行，返回整页文本。 */
  const mount = async ({ row, detail, snapshot }) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail, readState: 'complete', missing: [] } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject(), ...(snapshot === undefined ? {} : { useTrajectory: (selector) => selector(snapshot) }) };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return JSON.stringify(render(view.component, props));
  };
  const toolRowOf = (callId, callTime, time) => ({ kind: 'tool-result', callId, callTime, time, subCalls: [] });
  // 正例：同一调用、轨迹总时长区间覆盖审批，差值标为估算。
  const positiveRow = traceRow({ approvalId: 'apD9', callId: 'call_A', finalOutcome: 'allowed-once' });
  const positive = await mount({
    row: positiveRow,
    detail: traceDetail({ ...positiveRow, humanWaitMs: 400 }),
    snapshot: TRAJECTORY_SNAPSHOT,
  });
  assert.match(positive, /工具总耗时：5\.0 s · 业务工具执行（估算）：2\.5 s/, '差值标「业务工具执行（估算）」');
  assert.ok(!positive.includes('审批耗时：'), '审批耗时已由第一行给出');
  // D9：最终审批不是 allowed-once（操作未执行）时，即使总时长与审批可关联也不给执行耗时估算。
  const rejectedRow = traceRow({ approvalId: 'apD9R', callId: 'call_A', finalOutcome: 'rejected' });
  const rejected = await mount({
    row: rejectedRow,
    detail: traceDetail({ ...rejectedRow, humanWaitMs: 400 }),
    snapshot: TRAJECTORY_SNAPSHOT,
  });
  assert.match(rejected, /工具总耗时：5\.0 s/);
  assert.ok(!rejected.includes('审批耗时：'), '拒绝分支同样不重复审批耗时');
  assert.ok(!rejected.includes('业务工具执行（估算）'), '最终审批拒绝时不显示执行耗时估算');
  // 反例一：轨迹总时长小于审批时长（负差）——不显示执行耗时 0，只列已知值与无法确认句。
  const negative = await mount({
    row: traceRow({ approvalId: 'apD9N', callId: 'call_N', startedAt: 1_699_999_999_000, endedAt: 1_700_000_003_000, queueMs: 500, reviewMs: 1000, humanWaitMs: null }),
    detail: traceDetail({ ...traceRow({ approvalId: 'apD9N', callId: 'call_N', startedAt: 1_699_999_999_000, endedAt: 1_700_000_003_000, queueMs: 500, reviewMs: 1000, humanWaitMs: null }) }),
    snapshot: { eventNodes: [toolRowOf('call_N', 1_700_000_000_000, 1_700_000_003_000)] },
  });
  assert.match(negative, /工具总耗时：3\.0 s · 无法确认业务工具的执行时长。/, '负差只列已知值');
  assert.ok(!negative.includes('业务工具执行（估算）'), '负差不得显示估算执行耗时');
  assert.ok(!negative.includes('执行 0 毫秒'), '负差不得把执行耗时显示为 0');
  // 反例二：审批缺起止且无分段——不补 0，头部与对照都不显示审批耗时。
  const unknownApprovalRow = traceRow({
    approvalId: 'apD9U', callId: 'call_U', startedAt: null, endedAt: null, queueMs: null, reviewMs: null, humanWaitMs: null,
  });
  const unknown = await mount({
    row: unknownApprovalRow,
    detail: traceDetail({ ...unknownApprovalRow }),
    snapshot: { eventNodes: [toolRowOf('call_U', 1_700_000_000_000, 1_700_000_005_000)] },
  });
  assert.ok(!unknown.includes('审批耗时'), '审批耗时未知时不显示（不补 0）');
  assert.match(unknown, /工具总耗时：5\.0 s · 无法确认业务工具的执行时长。/, '审批未知时只列已知的工具总时长');
  // 反例三：轨迹总时长不覆盖审批区间（不可关联）——不拿相减结果当执行耗时。
  const notCoveringRow = traceRow({
    approvalId: 'apD9C', callId: 'call_C', startedAt: 1_700_000_000_000, endedAt: 1_700_000_003_000, queueMs: 1000, reviewMs: 2000, humanWaitMs: null,
  });
  const notCovering = await mount({
    row: notCoveringRow,
    detail: traceDetail({ ...notCoveringRow }),
    snapshot: { eventNodes: [toolRowOf('call_C', 1_700_000_004_000, 1_700_000_009_000)] },
  });
  assert.match(notCovering, /工具总耗时：5\.0 s · 无法确认业务工具的执行时长。/, '不覆盖审批时只列已知值');
  assert.ok(!notCovering.includes('业务工具执行（估算）'), '不可关联时不得给估算');
  // 反例四：审批开始早于工具调用、结束落在调用区间内——只与调用末段重叠，审批区间未被完整包含，不相减。
  const startedEarlier = traceRow({
    approvalId: 'apD9E', callId: 'call_E', startedAt: 1_699_999_998_000, endedAt: 1_700_000_002_500, queueMs: 500, reviewMs: 1000, humanWaitMs: null,
  });
  const early = await mount({
    row: startedEarlier,
    detail: traceDetail({ ...startedEarlier }),
    snapshot: { eventNodes: [toolRowOf('call_E', 1_700_000_000_000, 1_700_000_005_000)] },
  });
  assert.match(early, /工具总耗时：5\.0 s · 无法确认业务工具的执行时长。/, '只覆盖审批末段的调用区间不得用于相减');
  assert.ok(!early.includes('业务工具执行（估算）'), '审批区间不完整落在调用内时不得给估算');
  // 反例五：只有分段、没有起止——分段之和不是完整审批跨度，不显示为审批耗时。
  const partialRow = traceRow({
    approvalId: 'apD9P', callId: 'call_P', startedAt: null, endedAt: null, queueMs: 500, reviewMs: 1000, humanWaitMs: 400,
  });
  const partialText = await mount({
    row: partialRow,
    detail: traceDetail({ ...partialRow }),
    snapshot: { eventNodes: [toolRowOf('call_P', 1_700_000_000_000, 1_700_000_005_000)] },
  });
  assert.ok(!partialText.includes('审批耗时'), '起止缺失时不以阶段之和冒充完整审批时长');
  assert.match(partialText, /工具总耗时：5\.0 s · 无法确认业务工具的执行时长。/);
});

test('设置分组开合：点击组头展开对应面板、再点收起；开合不清草稿与保存计划', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', language: { ui: 'auto' } },
      base: { fallback: 'reject' },
      user: { fallback: 'ask' },
      revision: 2,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  // 默认仅核心组展开；点开记录组：该组面板解除 hidden，核心组仍展开。
  const heads = findAllByClass(tree, 'dsafm_group_head');
  const recordsHead = heads.find((node) => node.props.children === 'group.records');
  assert.ok(recordsHead, '记录组头应在场');
  assert.equal(recordsHead.type, 'button', '组头保持原生 button');
  const recordsPanel = () => findAllByClass(tree, 'dsafm_group_panel').find((node) => node.props.id === 'dsafm-group-records');
  assert.equal(recordsPanel().props.hidden, true, '展开前 hidden');
  recordsHead.props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_group_head').find((node) => node.props.children === 'group.records').props['aria-expanded'], true, 'aria-expanded 随开合');
  assert.equal(recordsPanel().props.hidden, false, '展开后面板可见');
  assert.equal(findAllByClass(tree, 'dsafm_group_panel').filter((node) => node.props.hidden !== false).length, 2, '其余两组仍收起（核心组默认展开）');
  // 组内字段在场且可编辑：language.ui 切到 en 只暂存，保存可点。
  const uiField = findAllByClass(tree, 'dsafm_field').find((field) => field.props.id === 'approve-for-me-field-language-ui');
  assert.ok(uiField, '记录组语言字段在场');
  const uiSelect = findAllByClass(uiField, 'dsafm_input').find((node) => node.type === 'select');
  uiSelect.props.onChange({ target: { value: 'en' } });
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '组内改动使保存可点（草稿在场）');
  // 开合其他组（安全组）不清 language 草稿；再收起记录组同样不清草稿。
  const safetyHead = findAllByClass(tree, 'dsafm_group_head').find((node) => node.props.children === 'group.safety');
  safetyHead.props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '开合其他组不清草稿（纯展示状态）');
  findAllByClass(tree, 'dsafm_group_head').find((node) => node.props.children === 'group.records').props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '收起所在组不清草稿');
  assert.equal(env.writes.length, 0, '开合不写库');
});

test('设置表单恒渲染：无折叠头、无分区标题，字段与唯一保存首屏在场', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { trigger: { presets: ['auto-approve', 'read-only'] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  // 不传 view（bundle 槽的现实形态）：容器是 div.dsafm_form，进入即完整表单（首次 getState 返回后）。
  const form = await expandCard(card.component, props);
  const root = findNode(form, 'div');
  assert.equal(root.props.className, 'dsafm_form', '容器应为 div.dsafm_form');
  const flat = JSON.stringify(form);
  // 无折叠头（下拉基元自带 aria-expanded，不在此断言）。
  assert.equal(flat.includes('dsafm_head'), false, '渲染树无折叠头类 dsafm_head');
  assert.equal(flat.includes('dsafm_card'), false, '渲染树无折叠外壳类 dsafm_card');
  // 设置表单不渲染分区标题；唯一保存按钮首屏在场且初始置灰；全局重置不渲染。
  assert.equal(flat.includes('card.section.'), false, '不得出现分区标题');
  assert.notEqual(flat.indexOf('card.save'), -1, '保存控件应首屏在场');
  assert.equal(flat.includes('card.resetAll'), false, '不得出现重置控件');
  assert.equal(findByClass(form, 'dsafm_save').props.disabled, true, '初始无改动时保存置灰');
  // 无 summary 分支：即便宿主传入 view:'summary' 也渲完整表单，不出现一行摘要键。
  hookIndex = 0;
  const asSummary = render(card.component, { ...props, view: 'summary' });
  const flatSummary = JSON.stringify(asSummary);
  assert.equal(flatSummary.indexOf('card.summary.presets'), -1, '不得引用 card.summary.presets');
  assert.notEqual(flatSummary.indexOf('card.save'), -1, 'view:summary 同样渲完整表单');
});

test('写入被宿主拒绝（mutate 解析 false）时显示失败、保留暂存，不报已保存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ mutateRejects: true });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const expanded = await expandCard(card.component, props);
  // 改一个枚举字段（mode）并保存：控制器返回 false → 失败相位 + 错误文案，暂存保留。
  const modeSelect = findAllByClass(expanded, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
  assert.ok(modeSelect, '应渲染 mode 字段控件');
  assert.equal(modeSelect.props.value, '', '初始未设置');
  modeSelect.props.onChange({ target: { value: 'rules' } });
  hookIndex = 0;
  const withDraft = render(card.component, props);
  const saveButton = findByClass(withDraft, 'dsafm_save');
  assert.ok(saveButton, '应渲染保存按钮');
  assert.equal(saveButton.props.disabled, false, '有改动时保存可点');
  await saveButton.props.onClick();
  await tick();
  hookIndex = 0;
  const afterTree = render(card.component, props);
  const after = JSON.stringify(afterTree);
  assert.match(after, /card\.failed/, '应显示失败文案');
  assert.equal(after.includes('save.status.saved'), false, '不应显示已保存');
  assert.equal(env.writes.length, 0, '快照不应被假写入');
  // 失败保留暂存——控件仍显示暂存值，保存仍视为有改动。
  assert.equal(findAllByClass(afterTree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode').props.value, 'rules', '失败后暂存值应保留');
  assert.equal(findByClass(afterTree, 'dsafm_save').props.disabled, false, '失败后保存仍可重试');
  assert.match(flatText(findByClass(afterTree, 'dsafm_failed')), /card\.failed/, '失败文案用唯一状态行容器');
});

test('恢复默认：只暂存回退值、保存才落 unset', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', mode: 'off', reviewer: { timeoutMs: 95000 } },
      base: { fallback: 'reject', reviewer: { timeoutMs: 60000 } },
      user: { fallback: 'ask', mode: 'off', reviewer: { timeoutMs: 95000 } },
      revision: 3,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 三个覆盖字段都显示覆盖状态：自绘覆盖组（fallback/mode/reviewer.timeoutMs）各有
  // 「已单独设置＋恢复默认」；数字字段的输入仍走官方组件（标签行外置）。
  const resetButtons = findAllByClass(tree, 'dsafm_reset');
  assert.equal(resetButtons.length, 3, `自绘覆盖字段应各有恢复默认，实际 ${resetButtons.length}`);
  const numberMarker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.ok(numberMarker, 'reviewer.timeoutMs 应走官方数字字段');
  assert.equal(numberMarker.props.overridden, undefined, '官方组件不收 overridden（覆盖组由外壳自绘）');
  assert.equal(numberMarker.props.resetLabel, undefined, '官方组件不收 resetLabel');
  assert.equal(numberMarker.props.onReset, undefined, '官方组件不收 onReset（恢复默认走外壳按钮）');
  assert.equal(numberMarker.props.label, undefined, '官方组件不收 label（标签行由外壳承载）');
  assert.equal(numberMarker.props.text, '95', '官方组件的显示文本是生效值秒数');
  // 覆盖标记计数：胶囊 Tag 恰好 3 个（自绘覆盖组含数字字段），官方组件不收覆盖组 props。
  const tags = findAllNodes(tree, (node) => node.type === primitivesStub.Tag && node.props.children === 'card.override');
  assert.equal(tags.length, 3, '已单独设置胶囊应恰好 3 个（fallback/mode/reviewer.timeoutMs）');
  const overriddenMarkers = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField && node.props.overridden === true);
  assert.equal(overriddenMarkers.length, 0, '官方数字字段不带覆盖状态');

  // 点 fallback 的「恢复默认」：控件立即显示组合层默认值 reject，但没写库。
  const fields = findAllByClass(tree, 'dsafm_field');
  const fallbackField = fields.find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  assert.ok(fallbackField, 'fallback 字段壳应在场');
  const fallbackReset = findByClass(fallbackField, 'dsafm_reset');
  fallbackReset.props.onClick();
  await tick();
  hookIndex = 0;
  const staged = render(card.component, props);
  const stagedField = findAllByClass(staged, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  const stagedSelect = findAllByClass(stagedField, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(stagedSelect.props.value, 'reject', '恢复默认后控件应立即显示组合层默认值');
  assert.equal(JSON.stringify(stagedField).includes('card.override'), true, '暂存 clear 未落库、用户层键仍在——胶囊保留，保存 unset 后才消失（requirements §6.1）');
  assert.equal(env.writes.length, 0, '恢复默认不应写库（保存才落 unset）');

  // 保存：写入 unset（用户层键消失才是真回退）。
  const save = findByClass(staged, 'dsafm_save');
  assert.equal(save.props.disabled, false, '回退是有效改动');
  save.props.onClick();
  await tick();
  const unsets = env.writes.filter((op) => op.op === 'unset' && op.path.join('.') === 'fallback');
  assert.equal(unsets.length, 1, '保存应落 unset');
});

test('恢复默认后用户层已删除但原值仍生效：保留草稿直到继承值生效', async () => {
  resetHooks();
  const env = makeCtx({ unsetLag: true, snapshot: { status: 'ready', writable: true, revision: 1,
    value: { fallback: 'ask' }, user: { fallback: 'ask' }, base: { fallback: 'reject' } } });
  loadClient().apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const draw = () => render(card.component, props);
  const tree = await expandCard(card.component, props);
  findByClass(tree, 'dsafm_reset').props.onClick();
  findByClass(draw(), 'dsafm_save').props.onClick();
  await tick();
  draw();
  assert.match(flatText(draw()), /save.status.effectiveMismatch/);
  await env.pushSnapshot(() => {});
  draw();
  assert.match(flatText(draw()), /save.status.effectiveMismatch/);
  await env.pushSnapshot((next) => { next.value.fallback = 'reject'; });
  draw();
  assert.doesNotMatch(flatText(draw()), /save.status.effectiveMismatch/);
  assert.equal(env.writes.length, 1);
});

test('恢复默认确认成功（design B §7 回读确认）：用户层键删除后胶囊消失、草稿清空、无失败文案', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: { fallback: 'reject' },
      user: { fallback: 'ask' },
      revision: 3,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  assert.equal(JSON.stringify(fieldOf(tree)).includes('card.override'), true, '保存前用户层键在场——胶囊显示');
  findByClass(fieldOf(tree), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props); // 确认回读通过后清理（替身需再渲染一轮进闭包）。
  const after = fieldOf(current);
  assert.equal(JSON.stringify(after).includes('card.override'), false, '用户层键已删除（回读证实）——确认成功后胶囊消失');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '确认成功后草稿清空、保存置灰');
  assert.equal(JSON.stringify(current).includes('card.failed'), false, '无失败文案');
  assert.equal(JSON.stringify(current).includes('save.status.unreset'), false, '无未完全恢复说明');
});

test('恢复默认确认失败对照（design B §7 宿主写回继承值）：覆盖标记与草稿保留、说明未完全恢复', async () => {
  resetHooks();
  const client = loadClient();
  // unsetRewrite='inherited'：宿主把单个字段的 unset 改写为继承值——用户层路径仍在（覆盖未移除）。
  const env = makeCtx({
    unsetRewrite: 'inherited',
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: { fallback: 'reject' },
      user: { fallback: 'ask' },
      revision: 3,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  assert.equal(JSON.stringify(fieldOf(tree)).includes('card.override'), true, '保存前覆盖标记在场');
  findByClass(fieldOf(tree), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props); // 确认 effect 判定进闭包。
  const after = fieldOf(current);
  // 用户层路径仍在（宿主写回继承值）：不凭 accepted/同值撤除覆盖标记（design B §7）。
  assert.equal(JSON.stringify(after).includes('card.override'), true, '覆盖标记保留——用户层路径仍在');
  assert.equal(JSON.stringify(current).includes('save.status.unreset'), true, '显示未完全恢复说明（原继承值固定＋宿主逐字段删除限制）');
  assert.equal(JSON.stringify(current).includes('card.failed'), false, '未完全恢复不写成保存失败');
  // 草稿保留（clear 暂存仍在）：恢复默认按钮仍在场、保存按钮可点（可重试）。
  assert.equal(findByClass(after, 'dsafm_reset') !== undefined, true, '失败后仍可再次操作');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '草稿保留——保存可重试');
  // 组合层生效值＝宿主写回的继承值：控件显示回落新快照的 reject。
  const select = findAllByClass(after, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(select.props.value, 'reject', '生效值回落宿主写回的继承值（快照回读）');
});

test('保存按钮启用条件：数字字段暂存非法文本阻止保存、改回合法即恢复（requirements §6.1）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const timeoutMarker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.ok(timeoutMarker, 'reviewer.timeoutMs 应走官方数字字段');
  assert.equal(timeoutMarker.props.invalid, false, '初始无非法');
  // 暂存非数字文本：官方组件收到 invalid=true，保存被 blocked，写入零调用。
  timeoutMarker.props.onEdit('abc');
  await tick();
  hookIndex = 0;
  const invalidTree = render(card.component, props);
  const invalidMarker = findAllNodes(invalidTree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.equal(invalidMarker.props.invalid, true, '非法暂存应标记 invalid');
  assert.equal(invalidMarker.props.invalidLabel, 'validate.seconds', '秒字段非法文案走 validate.seconds 字典键（design §2.2）');
  assert.equal(invalidMarker.props.text, 'abc', '暂存文本保留在控件里');
  assert.equal(findByClass(invalidTree, 'dsafm_save').props.disabled, true, '有非法值时保存必须置灰（requirements §6.1 保存三态）');
  assert.equal(env.writes.length, 0, '非法态不得触发任何写入');
  // 改回合法数字：invalid 消除、保存恢复可点，写入的是合法值。
  invalidMarker.props.onEdit('96');
  await tick();
  hookIndex = 0;
  const fixedTree = render(card.component, props);
  const fixedMarker = findAllNodes(fixedTree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.equal(fixedMarker.props.invalid, false, '改回合法后 invalid 消除');
  assert.equal(findByClass(fixedTree, 'dsafm_save').props.disabled, false, '合法改动保存可点');
  const save = findByClass(fixedTree, 'dsafm_save');
  save.props.onClick();
  await tick();
  const setOp = env.writes.find((op) => op.op === 'set' && op.path.join('.') === 'reviewer.timeoutMs');
  assert.equal(setOp?.value, 96000, '保存应写入数字值（不是文本）');
});

test('恢复默认的无操作路径：无用户层键时 clear 不产生写入（官方语义）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 先暂存一个改动（mode=off）：暂存写入让覆盖组出现，但用户层并没有这个键。
  const modeSelect = findAllByClass(tree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
  modeSelect.props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  const stagedTree = render(card.component, props);
  const stagedField = findAllByClass(stagedTree, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-mode"'));
  const stagedReset = findByClass(stagedField, 'dsafm_reset');
  assert.ok(stagedReset, '暂存写入的字段应出现恢复默认');
  // 胶囊只随用户层在场（requirements §6.1）：暂存写入不产生「已单独设置」；
  // 「恢复默认」按钮因暂存条目在场（丢弃草稿的通路），二者各自独立判定。
  assert.equal(JSON.stringify(stagedField).includes('card.override'), false, '暂存写入但用户层无键——不显示已单独设置');
  // 点「恢复默认」：用户层本无键 → clear 是无操作 → 保存回到置灰，零写入。
  stagedReset.props.onClick();
  await tick();
  hookIndex = 0;
  const noopTree = render(card.component, props);
  assert.equal(findByClass(noopTree, 'dsafm_save').props.disabled, true, 'clear 无用户键＝无有效改动，保存应置灰');
  assert.equal(env.writes.length, 0, '无操作路径不得产生写入');
  const noopSelect = findAllByClass(noopTree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
  assert.equal(noopSelect.props.value, '', '显示回到组合层默认（未设置）');
});

test('秒输入：生效值以秒显示，输入即秒并保存写毫秒；主动输入 0 或被拦下', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 300000 } },
      base: { reviewer: { timeoutMs: 90000 } },
      user: { reviewer: { timeoutMs: 300000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const markerOf = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  const marker = markerOf(tree);
  assert.ok(marker, '审查时限走官方数字字段');
  assert.equal(marker.props.text, '300', '生效值 300000 毫秒显示为 300 秒');
  assert.equal(marker.props.invalid, false, '未改动时不报非法');
  assert.equal(marker.props.hint, 'hint.reviewer.timeoutMs', '官方字段承载常驻提示（hint 建议不小于 10 秒）');
  // 输入 90 秒：合法，保存写 90000 毫秒。
  marker.props.onEdit('90');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  assert.equal(markerOf(current).props.text, '90', '输入即秒草稿');
  assert.equal(markerOf(current).props.invalid, false);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '合法改动可保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const setOp = env.writes.find((op) => op.op === 'set' && op.path.join('.') === 'reviewer.timeoutMs');
  assert.equal(setOp?.value, 90000, '保存写入毫秒 90000');
  // 主动输入 0 / 负数 / 小数：validate.seconds 拦下并禁用保存，不写库。
  const env2 = makeCtx({ snapshot: { status: 'ready', value: { reviewer: { timeoutMs: 300000 } }, base: {}, user: { reviewer: { timeoutMs: 300000 } }, revision: 1, writable: true } });
  resetHooks();
  client.apply(env2.ctx);
  const card2 = env2.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props2 = { t: (key) => key, scope: env2.scope, ...card2.options.inject() };
  let tree2 = await expandCard(card2.component, props2);
  for (const bad of ['0', '-1', '1.5', 'abc']) {
    hookIndex = 0;
    tree2 = render(card2.component, props2);
    const m = markerOf(tree2);
    if (m.props.text !== bad) {
      m.props.onEdit(bad);
      await tick();
      hookIndex = 0;
      tree2 = render(card2.component, props2);
    }
    assert.equal(markerOf(tree2).props.invalid, true, `主动输入 ${bad} 应判非法`);
    assert.equal(markerOf(tree2).props.invalidLabel, 'validate.seconds', `${bad} 的校验文案走 validate.seconds`);
    assert.equal(findByClass(tree2, 'dsafm_save').props.disabled, true, `${bad} 时保存禁用`);
  }
  assert.equal(env2.writes.length, 0, '非法秒数不触发写入');
  // 清空：合法，保存计划走 unset。
  hookIndex = 0;
  tree2 = render(card2.component, props2);
  markerOf(tree2).props.onEdit('');
  await tick();
  hookIndex = 0;
  tree2 = render(card2.component, props2);
  assert.equal(markerOf(tree2).props.invalid, false, '清空不报非法（恢复默认）');
  assert.equal(findByClass(tree2, 'dsafm_save').props.disabled, false, '清空是有效改动');
  findByClass(tree2, 'dsafm_save').props.onClick();
  await tick();
  assert.equal(env2.writes.some((op) => op.op === 'unset' && op.path.join('.') === 'reviewer.timeoutMs'), true, '清空保存写 unset');
});

test('生效值为 0：输入框显示 0 与「0 秒＝立即超时」提示，未改动不阻塞其他字段保存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 0 } },
      base: { reviewer: { timeoutMs: 90000 } },
      user: { reviewer: { timeoutMs: 0 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.ok(marker, '审查时限数字字段在场');
  assert.equal(marker.props.text, '0', '存量 0 原样显示 0');
  assert.equal(marker.props.invalid, false, '存量 0 未改动不判非法');
  assert.equal(JSON.stringify(tree).includes(dicts.zh['hint.timeoutZero']), true, '显示「0 秒＝立即超时」句');
  assert.ok(flatText(findAllByClass(findAllByClass(tree, 'dsafm_field').find((f) => f.props.id === 'approve-for-me-field-reviewer-timeoutMs'), 'dsafm_f_hint')[0]).includes(dicts.zh['hint.timeoutZero']), '提示文本取 hint.timeoutZero 定稿句');
  assert.equal(findAllByClass(tree, 'dsafm_sec_warn').length, 0, '不再渲染旧秒数读数提醒');
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '初始无改动保存置灰');
  // 改其他字段（fallback）：保存可点，保存计划只有 fallback，不被存量 0 卡住。
  const fallbackSelect = findAllByClass(tree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-fallback');
  fallbackSelect.props.onChange({ target: { value: 'ask' } });
  await tick();
  hookIndex = 0;
  const current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '存量 0 未改动不阻塞其他字段保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  assert.deepEqual(env.writes.map(({ op, path, value }) => [op, path.join('.'), value]), [['set', 'fallback', 'ask']], '只保存被改动的 fallback');
  // 主动把 0 输入为改动：判非法并拦保存。
  hookIndex = 0;
  let again = render(card.component, props);
  const m2 = findAllNodes(again, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  m2.props.onEdit('0');
  await tick();
  hookIndex = 0;
  again = render(card.component, props);
  assert.equal(findAllNodes(again, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs').props.invalid, true, '主动输入 0 判非法');
  assert.equal(findByClass(again, 'dsafm_save').props.disabled, true, '主动 0 阻止保存');
});

test('秒输入提示与占位：hint 建议不小于 10 秒、validate.seconds 下限 1 秒，旧秒数读数行零残留', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  assert.equal(dicts.zh['validate.seconds'], '请输入不小于 1 的秒数（建议不小于 10 秒）。');
  assert.equal(dicts.en['validate.seconds'], 'Enter a whole number of seconds, at least 1 (10 or more recommended).');
  assert.equal(dicts.zh['hint.reviewer.timeoutMs'], '准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。');
  assert.equal(dicts.en['hint.reviewer.timeoutMs'], 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it. 10 seconds or more is recommended.');
  assert.equal(dicts.zh['hint.timeoutZero'], '0 秒＝立即超时。');
  assert.equal(dicts.en['hint.timeoutZero'], '0 s = time out immediately.');
  assert.equal(dicts.zh['field.reviewer.timeoutMs'], '单次审查时限（秒）');
  assert.equal(dicts.en['field.reviewer.timeoutMs'], 'Review time limit (seconds)');
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.ok(marker, '审查时限数字字段在场');
  assert.equal(JSON.stringify(tree).includes('dsafm_sec_'), false, '旧秒数读数类（dsafm_sec_*）零残留');
  assert.equal(JSON.stringify(tree).includes('dsafm_f_sec'), false, '旧秒数读数行零残留');
});

test('秒输入恢复默认：按组合层默认换算秒显示，保存写 unset', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 300000 } },
      base: { reviewer: { timeoutMs: 90000 } },
      user: { reviewer: { timeoutMs: 300000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const timeoutField = findAllByClass(tree, 'dsafm_field').find((field) => field.props.id === 'approve-for-me-field-reviewer-timeoutMs');
  assert.ok(timeoutField, 'reviewer.timeoutMs 字段壳在场');
  findByClass(timeoutField, 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  const reset = render(card.component, props);
  const markerOf = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  assert.equal(markerOf(reset).props.text, '90', '恢复默认后控件显示组合层默认 90000 毫秒＝90 秒');
  assert.equal(findByClass(reset, 'dsafm_save').props.disabled, false, '恢复默认是有效改动');
  assert.equal(env.writes.length, 0, '恢复默认只暂存，不写库');
  findByClass(reset, 'dsafm_save').props.onClick();
  await tick();
  const unsets = env.writes.filter((op) => op.op === 'unset' && op.path.join('.') === 'reviewer.timeoutMs');
  assert.equal(unsets.length, 1, '恢复默认保存写 unset');
});

test('秒输入只属审查时限：三个数字字段中仅审查时限按秒换算，上限字段原样显示且无旧读数类', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 90000 }, concurrency: { max: 4 }, ui: { trace: { diskKeepSessions: 7 } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const markers = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField);
  assert.equal(markers.length, 3, '数字字段恰 3 个（审查时限、全局并发上限、保留已结束会话数）');
  const byId = (id) => markers.find((node) => node.props.id === `approve-for-me-ctl-${id}`);
  assert.equal(byId('reviewer-timeoutMs').props.text, '90', '审查时限 90000 毫秒显示为 90 秒');
  assert.equal(byId('concurrency-max').props.text, '4', '全局并发上限原样显示 4（不换算）');
  assert.equal(byId('ui-trace-diskKeepSessions').props.text, '7', '保留已结束会话数原样显示 7（不换算）');
  assert.equal(byId('concurrency-max').props.placeholder, 'option.blankUnlimited', '并发上限清空后占位为「留空表示不限」');
  assert.equal(byId('ui-trace-diskKeepSessions').props.placeholder, 'option.unlimited', '保留会话数字段占位为「不限」');
  assert.equal(byId('reviewer-timeoutMs').props.placeholder, undefined, '秒字段没有不限占位');
  assert.equal(JSON.stringify(tree).includes('dsafm_sec_'), false, '旧秒数读数类零残留');
  assert.equal(findAllByClass(tree, 'dsafm_f_sec').length, 0, '旧读数行零残留');
});

test('设置页默认值呈现：并发上限缺省直接填 4、默认不贴来源行，显式清空后才显示留空占位', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { fallback: 'ask' }, base: {}, user: {}, revision: 1, writable: true },
    call: async (endpoint) => endpoint === 'approveForMe/getState'
      ? { ok: true, value: { configSources: { 'concurrency.max': 'plugin-default', 'reviewer.timeoutMs': 'plugin-default' } } }
      : { ok: true, value: {} },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const marker = () => findAllNodes(render(card.component, props), (node) => node.type === primitivesStub.SettingsValueField && node.props.id === 'approve-for-me-ctl-concurrency-max')[0];
  hookIndex = 0;
  assert.equal(marker().props.text, '4', '缺省并发上限填默认 4，不显示空白/不限');
  assert.equal(marker().props.placeholder, dicts.zh['option.blankUnlimited'], '清空占位为「留空表示不限」');
  assert.equal(flatText(tree).includes(dicts.zh['source.plugin-default']), false, '默认状态不逐项贴来源：插件默认值');
  const fieldOfMarker = findAllByClass(tree, 'dsafm_field').find((field) => JSON.stringify(field).includes('approve-for-me-ctl-concurrency-max'));
  assert.equal(flatText(findByClass(fieldOfMarker, 'dsafm_f_source')), '', '默认来源行留空（CSS 隐藏），不占屏幕');
  findByClass(tree, 'dsafm_clear_unlimited').props.onClick();
  hookIndex = 0;
  const cleared = marker();
  assert.equal(cleared.props.text, '', '显式清空后输入框为空');
  assert.equal(cleared.props.placeholder, dicts.zh['option.blankUnlimited'], '清空后显示占位提示');
});

test('中英字典整表键集奇偶：zh 与 en 键集排序后相等（requirements §5.4，秒数键入册）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const zhKeys = Object.keys(dicts.zh).sort();
  const enKeys = Object.keys(dicts.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh/en 字典键集必须一一对应（删任一侧一键即红）');
  for (const key of ['cardline.reviewing', 'cardline.queued', 'cardline.handoff', 'view.filter.all', 'drawer.tech', 'validate.seconds']) {
    assert.ok(zhKeys.includes(key), `zh 侧应有键 ${key}`);
    assert.ok(typeof dicts.zh[key] === 'string' && dicts.zh[key].length > 0, `zh.${key} 应有非空文案`);
    assert.ok(typeof dicts.en[key] === 'string' && dicts.en[key].length > 0, `en.${key} 应有非空文案`);
  }
});

test('字典 §7.5：降级生产码集与审批卡安全边界说明两语逐键成对（含义非空、原码随行、不落未知回落）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  // §8.2 补登码（design §7.5 命名空间分列）：此前降级串面缺词条的 12 稳定码＋待处理两键。
  const degradedCodes = [
    'source-unverified', 'turn-unverified', 'workspace-unavailable', 'root-changed', 'root-rejected',
    'history-partial', 'delegation-brief', 'fixed-version-unavailable', 'pending-unavailable',
    'material-scope-incomplete', 'external-condition-unverified', 'authorization-basis-missing',
    'pending-entries-omitted', 'pending-entry',
  ];
  for (const code of degradedCodes) {
    const key = `degraded.${code}`;
    const zh = dicts.zh[key];
    const en = dicts.en[key];
    assert.ok(typeof zh === 'string' && zh.length > 0, `zh 应有词条 ${key}`);
    assert.ok(typeof en === 'string' && en.length > 0, `en 应有词条 ${key}`);
    // 定稿句只写含义；原码由详情按 `{label}（{code}）` 随技术信息附在句后（多值渲染用例覆盖）。
    assert.equal(zh.includes('含义未知'), false, `zh.${key} 不得是未知回落`);
    assert.equal(en.toLowerCase().includes('unknown meaning'), false, `en.${key} 不得是未知回落`);
    assert.notEqual(zh, en, `${key} 两语应为不同文案`);
  }
  // 审批卡待答/全文/终态/答复两语成对（requirements §6.4.4）：全文不可取与已确证结束分开，
  // 停止步骤按实际可用的操作分句；旧「后发消息不改变判断」一类断言必须删除且不以同义句复活。
  for (const key of ['dock.commandPreview', 'dock.commandLoading', 'dock.commandMissing', 'dock.commandReadFailed', 'dock.commandUnavailable', 'dock.commandEnded', 'dock.reloadFull', 'dock.ended', 'dock.statusUnknown', 'dock.answerInvalid', 'dock.answerFailed', 'dock.stop.reject', 'dock.stop.host']) {
    assert.ok(typeof dicts.zh[key] === 'string' && dicts.zh[key].length > 0, `zh 应有键 ${key}`);
    assert.ok(typeof dicts.en[key] === 'string' && dicts.en[key].length > 0, `en 应有键 ${key}`);
    assert.notEqual(dicts.zh[key], dicts.en[key], `${key} 两语应为不同文案`);
  }
  for (const key of ['dock.notice.queued', 'dock.notice.fixed', 'dock.notice.unreviewed', 'dock.notice.stop', 'dock.notice.sealing']) {
    assert.equal(key in dicts.zh, false, `旧规则说明键 ${key} 必须删除（不以同义说法复活）`);
    assert.equal(key in dicts.en, false, `旧规则说明键 ${key} 必须删除（不以同义说法复活）`);
  }
  for (const text of [dicts.zh['dock.commandEnded'], dicts.zh['dock.commandUnavailable']]) {
    assert.equal(/不改变本次自动判断|此后发送|仍会影响本次判断/.test(text), false, '不再写旧材料固定规则');
  }
  assert.ok(dicts.zh['dock.commandEnded'].includes('已结束'), '已确证结束句点明结束');
  assert.ok(dicts.zh['dock.commandEnded'].includes('全文已不可用'), '已确证结束句说明全文不可用');
  assert.ok(dicts.zh['dock.commandUnavailable'].includes('暂时无法取得'), '未证结束写暂时无法取得，不写结束');
  assert.equal(dicts.zh['dock.commandUnavailable'].includes('已结束'), false, '暂不可取不得写成已结束');
  assert.ok(dicts.zh['dock.stop.reject'].includes('「拒绝」'), '可作答时停止步骤给卡片「拒绝」');
  assert.ok(dicts.zh['dock.stop.host'].includes('发送消息不会取消申请'), '仅宿主可取消时说明发送消息不取消申请（排队消息不是急停）');
  assert.ok(dicts.en['dock.commandEnded'].includes('has ended'), 'en 已结束句点明结束');
  assert.ok(dicts.en['dock.commandUnavailable'].includes('unavailable'), 'en 暂不可取单独成句');
  assert.ok(dicts.en['dock.stop.reject'].includes('Reject'), 'en 停止步骤列 Reject');
  assert.ok(dicts.en['dock.stop.host'].includes('does not cancel'), 'en 宿主取消步骤说明发送消息不取消');
  // 上下文可信补取的 D3 两层裁剪字段已随 evidence 组退役。
});

test('离开页面丢弃暂存：重挂载后读快照旧值、保存回到置灰', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const modeSelect = findAllByClass(tree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
  modeSelect.props.onChange({ target: { value: 'rules' } });
  await tick();
  assert.equal(env.writes.length, 0, '编辑只暂存');
  // 模拟卸载重挂（离开页面再回来）：钩子存储清空＝组件状态归零，只剩快照。
  resetHooks();
  const reopened = await expandCard(card.component, props);
  const reopenedSelect = findAllByClass(reopened, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
  assert.equal(reopenedSelect.props.value, '', '重开后应读快照旧值（未设置）');
  assert.equal(findByClass(reopened, 'dsafm_save').props.disabled, true, '重开后保存应回到置灰');
});

test('静态扫描：退役文案与失效令牌零命中、外壳类退役', async () => {
  const client = loadClient();
  assert.ok(client, '模块应可加载');
  // 源码零命中：全局重置、当前生效值行、问号图标（变异验证：加回任一即红）。
  assert.equal(SOURCE.includes('重置全部覆盖'), false, '源码不得含「重置全部覆盖」');
  assert.equal(SOURCE.includes('当前生效值'), false, '源码不得含「当前生效值」');
  assert.equal(SOURCE.includes('QuestionIcon'), false, '自造问号图标零命中');
  assert.equal(SOURCE.includes('Tooltip'), false, '悬停 Tooltip 零命中（帮助为点击内联展开）');
  assert.equal(SOURCE.includes('dsafm_row'), false, '横排行容器类零命中');
  assert.equal(SOURCE.includes('dsafm_section'), false, '分区标题类零命中');
  assert.equal(SOURCE.includes('dsafm_divider'), false, '分区线类零命中');
  assert.equal(SOURCE.includes('dsafm_actions'), false, '旧操作区类零命中');
  // 无渲染点的字典键零命中：行级校验由必填／判重防线承担，该键不再被取用——双语言一并删除。
  assert.equal(SOURCE.includes('card.edir.badWorkspace'), false, '无渲染点字典键 card.edir.badWorkspace 应删除');
  // 退役键名零命中（design §7.4.1 缺席不推版本；显示改走 absent.unrecordedUnknown／binding.quoteUnrecorded）。
  assert.equal(SOURCE.includes('absent.legacyProjection'), false, '退役键 absent.legacyProjection 应删除');
  assert.equal(SOURCE.includes('binding.quoteLegacy'), false, '退役键 binding.quoteLegacy 应删除');
  // 零值与裁剪事实合同反例（design §7.2.2，加回任一即红）：帮助与常驻说明
  // 不得保留与当前实现相反的旧表述。
  assert.equal(SOURCE.includes('不是关闭整个采集'), false, '旧表述反例：「不是关闭整个采集」不得回潮（maxEntries=0 联动关闭采集）');
  assert.equal(SOURCE.includes('does not disable collection as a whole'), false, '英文旧表述反例不得回潮');
  assert.equal(SOURCE.includes('仍先入队'), false, '旧表述反例：排队时限 0 同步结算、不建排队项，不得写「仍先入队」');
  assert.equal(SOURCE.includes('still enters the queue'), false, '排队零值英文旧表述不得回潮');
  assert.equal(SOURCE.includes('从最旧整条截断'), false, '旧表述反例：执行总量按拼接后首尾截断，不得写「从最旧整条截断」');
  assert.equal(SOURCE.includes('超出截断保留头部'), false, '旧表述反例：单条超预算保留首尾，不得写「只保留头部」');
  // 缺失不冒充版本断言（design §7.4.1）。
  assert.equal(SOURCE.includes('早于本投影上线'), false, '旧表述反例：「早于本投影上线」版本断言不得回潮');
  assert.equal(SOURCE.includes('predates the projection'), false, '英文版本断言旧表述不得回潮');
  // 设置帮助事实边界（design §7.2）：不含内部实验与批准进度字样。
  assert.equal(SOURCE.includes('已批准默认'), false, '帮助反例：「已批准默认」不得出现在帮助');
  assert.equal(SOURCE.includes('approved default'), false, '英文「approved default」不得出现在帮助');
  assert.equal(SOURCE.includes('候选缺省'), false, '帮助反例：「候选缺省」不得出现');
  assert.equal(SOURCE.includes('candidate default'), false, '英文「candidate default」不得出现');
  assert.equal(SOURCE.includes('对照组'), false, '帮助反例：「对照组」不得出现');
  assert.equal(SOURCE.includes('control group'), false, '英文「control group」不得出现');
  // 交付 CSS 串对宿主令牌表不存在的别名零命中——反例集里含不存在的失效名，
  // 保留作负向样本（加回任一即红），检出依据是它们不在现行令牌表中。
  for (const token of ['--dsw-alias-state-warning-primary', '--dsw-alias-label-error', '--dsw-alias-bg-layer-4']) {
    assert.equal(SOURCE.includes(token), false, `失效令牌零命中：${token}`);
  }
  // 警示色使用现行别名 state-warn-primary。
  assert.ok(SOURCE.includes('--dsw-alias-state-warn-primary'), '警示色应使用现行别名');
  // 卡片外观（源码侧）：.dsafm_form 不声明 border/radius/底色。
  const formRule = /\.dsafm_form\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(formRule.length > 0, '应有 .dsafm_form 规则');
  assert.equal(/border(?!-top)/u.test(formRule), false, '.dsafm_form 不带边框');
  assert.equal(formRule.includes('border-radius'), false, '.dsafm_form 不带圆角');
  assert.equal(formRule.includes('background'), false, '.dsafm_form 不带成片底色');
  // 窄内容区（ISS-648）：布局按表单容器宽度切换，不只看视口——侧栏展开时窗口未必窄，内容区已经很窄。
  assert.ok(formRule.includes('container-type:inline-size'), '.dsafm_form 应为宽度容器');
  assert.ok(formRule.includes('container-name:dsafm'), '.dsafm_form 应有容器名');
  const resetRule = /\.dsafm_reset\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(resetRule.includes('white-space:nowrap'), '恢复默认整词不拆');
  assert.ok(SOURCE.includes('@container dsafm (max-width:440px){'), '应有一条按表单容器宽度的窄布局规则');
  for (const fragment of ['.dsafm_ctl{flex-direction:column}', '.dsafm_ctl>*{width:100%}', '.dsafm_map_row,.dsafm_cmap_row{grid-template-columns:minmax(0,1fr)}', '.dsafm_f_head{flex-wrap:wrap}']) {
    assert.ok(SOURCE.includes(fragment), `窄容器规则缺片段：${fragment}`);
  }
  assert.ok(SOURCE.includes('.dsafm_save{white-space:nowrap}'), '保存按钮整词不拆');
  // 官方规格落点：34px 输入、说明按钮 24×24 最小命中区（文字按钮，内容可撑大）、保存按钮实心与置灰透明度。
  assert.ok(SOURCE.includes('height:34px'), '输入应取官方 34px 规格');
  assert.ok(SOURCE.includes('min-width:24px;min-height:24px'), '帮助按钮应为 24×24 最小命中区（design §10.2）');
  assert.ok(SOURCE.includes('.dsafm_save:disabled{opacity:.4'), '保存置灰应为官方 opacity .4');
  // 说明按钮（§10.2）：文字按钮继承字体、次级标签色，悬停/展开与聚焦可见（双主题走语义别名）。
  const helpBtnRule = /\.dsafm_helpbtn\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(helpBtnRule.length > 0, '应有 .dsafm_helpbtn 规则');
  assert.equal(/min-width:24px;min-height:24px/.test(helpBtnRule), true, '命中区 24×24');
  assert.equal(helpBtnRule.includes('color:var(--dsw-alias-label-secondary)'), true, '静息态用次级标签色');
  assert.equal(helpBtnRule.includes('font-family:inherit;font-size:12px'), true, '文字随表单字体');
  assert.ok(SOURCE.includes(".dsafm_helpbtn:hover,.dsafm_helpbtn[aria-expanded='true']{color:var(--dsw-alias-label-primary)}"), '悬停/展开转主标签色');
  assert.ok(SOURCE.includes('.dsafm_helpbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)'), '键盘聚焦轮廓用品牌色');
  // 渐进式披露组头（design B §1）：此前只有类名、无样式。整行可点、展开/收起指示与焦点环必须在
  // 交付 CSS 串里；Tab/Enter 仍由原生 button 提供，样式不改行为。
  const groupHeadRule = /\.dsafm_group_head\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(groupHeadRule.length > 0, '应有 .dsafm_group_head 规则');
  assert.equal(groupHeadRule.includes('width:100%'), true, '组头占满整行');
  assert.equal(groupHeadRule.includes('cursor:pointer'), true, '组头呈可点击形态');
  assert.equal(groupHeadRule.includes('justify-content:flex-start'), true, '箭头和标题靠左（requirements §6.1）');
  assert.ok(SOURCE.includes(".dsafm_group_head::before{content:'▼'"), '方向指示在标题左侧');
  assert.ok(SOURCE.includes(".dsafm_group_head[aria-expanded='false']::before{transform:rotate(-90deg)}"), '收起状态有方向指示');
  assert.ok(SOURCE.includes('.dsafm_group_head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)'), '组头键盘焦点环用品牌色');
  // 数字字段承载规则（design §10.2）：归零官方根内边距＋收起空标签行两条 numhost 规则在场；
  // 旧分隔线选择器组零命中；字段通用行不再挂文字说明按钮（requirements §6.5），资料用途问号入口只在 INV-10 两处。
  assert.ok(SOURCE.includes('.dsafm_numhost > div{padding:0}'), 'numhost 承载规则一：官方根内边距归零');
  assert.ok(SOURCE.includes('.dsafm_numhost > div > div:first-child{display:none}'), 'numhost 承载规则二：收起官方空标签行');
  assert.equal(SOURCE.includes('.dsafm_f_sec + div:not(.dsafm_field)'), false, '旧分隔线选择器一应零命中');
  assert.equal(SOURCE.includes('.dsafm_f_help + div:not(.dsafm_field)'), false, '旧分隔线选择器二应零命中');
  assert.equal(SOURCE.includes('dsafm_f_help'), false, '字段通用行不再挂文字说明按钮（requirements §6.5）');
  assert.ok(SOURCE.includes('dsafm_helpbtn dsafm_datause_help'), '资料用途问号入口保留（design §10.2 INV-10）');
  assert.ok(SOURCE.includes('.dsafm_field + .dsafm_field{border-top:.5px solid var(--dsw-alias-border-l2)}'), '字段间分隔线统一为 .dsafm_field + .dsafm_field');
  // 醒目提示行分主题取色（design §7.2.0）：浅色取插件内深琥珀 #92400e——requirements §6.5 的 ≥4.5:1 优先于
  // 宿主 warn-label 令牌取值（浅色 amber-600 #dd8629 对 warn-tertiary #fef5e7 仅 2.585:1；宿主静态令牌族
  // 无 amber-800）；深色按宿主 body[data-ds-dark-theme] 机制回 warn-label；背景两主题不动。
  const warnlineRule = /\.dsafm_warnline\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(warnlineRule.length > 0, '应有 .dsafm_warnline 规则');
  assert.equal(warnlineRule.includes('background:var(--dsw-alias-state-warn-tertiary)'), true, '行背景两主题均取 warn-tertiary');
  assert.equal(warnlineRule.includes('color:#92400e'), true, '浅色文字取深琥珀 #92400e（对 #fef5e7 约 6.6:1，requirements §6.5）');
  // 提示行几何构成断言（design §7.3.2 窄幅带登记条）：盒下限 50px＝内边距 20＋图标 12＋间距 6＋
  // 一字宽约 12，内边距与间距来自本规则；overflow-wrap:anywhere 是避让条「收窄断行、不外扩」的机制依据。
  assert.equal(warnlineRule.includes('padding:6px 10px'), true, '提示行内边距定稿 6px 10px（盒下限构成项）');
  assert.equal(warnlineRule.includes('gap:6px'), true, '提示行图标与文字间距 6px（盒下限构成项）');
  assert.equal(warnlineRule.includes('overflow-wrap:anywhere'), true, '提示行逐字断行机制（避让条收窄依据）');
  assert.ok(SOURCE.includes('.dsafm_warnline svg{flex:none;color:#92400e}'), '浅色图标与文字同取深琥珀');
  assert.ok(
    SOURCE.includes('body[data-ds-dark-theme] .dsafm_warnline,body[data-ds-dark-theme] .dsafm_warnline svg{color:var(--dsw-alias-state-warn-label)}'),
    '深色按宿主 data-ds-dark-theme 机制回 warn-label（design §7.2.0 分主题定稿）',
  );
  // 退役文案防回潮（§10.2 退役键零命中判据）：旧键与旧话术在源码零命中。
  for (const word of ['cardstate.timeout', 'cardstate.denied', 'detail.notCaptured', 'detail.absent', '跟随模型默认', '上面两级']) {
    assert.equal(SOURCE.includes(word), false, `退役字样零命中：${word}`);
  }
});

test('接管审批卡 §7.4.1：原因原文映射到显示类别，前缀不显示，deny 理由按原文', async () => {
  resetHooks();
  const client = loadClient();
  const dict = {
    'cardstate.waiting': '等待你决定',
    'cardstate.waiting.deny': '模型未允许这项操作。理由：{reason}。',
    'cardstate.waiting.denyNoReason': '模型未允许这项操作，但没有说明原因。',
    'cardstate.waiting.timeout': '自动审查超时，未取得结论。',
    'cardstate.waiting.error': '自动审查未能完成。这不是操作危险的判定。',
    'cardcause.modelUnavailable': '审查模型不可用（model unavailable）',
    'cardcause.outputInvalid': '输出无有效结论（{v}）',
    'cardcause.other': '其他通道故障（{v}）',
    'cardcause.timeout': '审查超时（review timeout）',
    'degraded.queue-overflow': '队列已满（queue-overflow）',
    'degraded.breaker-open': '冷却中未执行（breaker-open）',
    'degraded.output-empty': '空输出（output-empty）',
    'degraded.output-truncated': '输出截断（output-truncated）',
    ...DOCK_TEXT,
  };
  const renderEntry = async (entry) => {
    resetHooks();
    const env = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [entry] } }) });
    client.apply(env.ctx);
    const dock = env.registrations.find((item) => item.options.name === 'conversation.input.dock');
    const t = (key) => dict[key] ?? key;
    return JSON.stringify(await renderDock(dock, { sessionId: 's1', t, ...dock.options.inject() }));
  };
  const make = (cause, reason) => dockEntry({ cause, reason, deadlineAt: null, deadlineKind: null });
  const mapped = [
    ['model unavailable', '审查模型不可用（model unavailable）'],
    ['审查未执行：queue-overflow', '队列已满（queue-overflow）'],
    ['审查未执行：breaker-open（冷却中，拒绝密集或故障密集）', '冷却中未执行（breaker-open）'],
    // en 档判定侧自产说明（需求 §5.4：调度类说明随 language.agent 渲染）：同一类别、前缀同样剥离。
    ['review not run: queue-overflow', '队列已满（queue-overflow）'],
    ['review not run: breaker-open (cooldown active after a dense run of denials or failures)', '冷却中未执行（breaker-open）'],
    ['empty payload', '空输出（output-empty）'],
    ['output truncated', '输出截断（output-truncated）'],
    ['not valid JSON', '输出无有效结论（not valid JSON）'],
    ['invalid outcome: deny', '输出无有效结论（invalid outcome: deny）'],
    ['attempt 2/2: model unavailable', '审查模型不可用（model unavailable）'],
    ['boom', '其他通道故障（boom）'],
  ];
  for (const [reason] of mapped) {
    const text = await renderEntry(make('error', reason));
    assert.ok(text.includes('自动审查未能完成。这不是操作危险的判定。'), `${reason} 卡片显示 §6.4 故障定稿句`);
    assert.ok(!text.includes('审查未执行：'), `${reason} 不应把固定前缀带进界面`);
    assert.ok(!text.includes('review not run: '), `${reason} 不应把英文前缀带进界面`);
    assert.ok(!text.includes('attempt '), `${reason} 不应把重试前缀带进界面`);
    assert.ok(!text.includes('其他通道故障') && !text.includes('队列已满') && !text.includes('冷却中未执行'), `${reason} 卡片不追加原因类别`);
  }
  // 原值为空：仍是同一故障定稿句，不渲染空括号。
  const emptyReason = await renderEntry(make('error', ''));
  assert.ok(emptyReason.includes('自动审查未能完成。这不是操作危险的判定。'));
  assert.ok(!emptyReason.includes('其他通道故障'), 'error 定稿句不带原因类别');
  assert.ok(!emptyReason.includes('其他通道故障（）'), '空原值不得渲染空括号');
  // 英文界面：故障定稿句取英文键。
  resetHooks();
  const enEnv = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [make('error', 'model unavailable')] } }) });
  client.apply(enEnv.ctx);
  const enDock = enEnv.registrations.find((item) => item.options.name === 'conversation.input.dock');
  const enDict = enEnv.dictionaries[0].dicts.en;
  const enText = JSON.stringify(await renderDock(enDock, { sessionId: 's1', t: (key) => enDict[key] ?? key, ...enDock.options.inject() }));
  assert.ok(enText.includes("Automatic review could not finish. This is not a determination that the action is unsafe."), '英文界面显示英文故障定稿句');
  assert.ok(!enText.includes('Reviewer model unavailable'), '英文故障卡不追加原因类别');
  assert.ok(!enText.includes('审查模型不可用'), '英文界面不得混入中文类别名');
  // deny 的模型理由按原文显示，不套类别。
  const denyReason = await renderEntry(make('deny', 'boom'));
  assert.match(denyReason, /模型未允许这项操作。理由：boom。/);
  assert.ok(!denyReason.includes('其他通道故障'), 'deny 理由不得被套成通道故障');
});

test('接管审批卡 §5.4：强制语言档优先于宿主 t（language.ui=en 时卡片为英文）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry({ cause: 'error', reason: 'model unavailable', deadlineAt: null, deadlineKind: null })] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((item) => item.options.name === 'conversation.input.dock');
  const dicts = env.dictionaries[0].dicts;
  const hostT = (key) => dicts.zh[key] ?? key;
  // 宿主 t 为中文（auto 行为），useNsT 走强制英文档；注入顺序保证 useNsT 覆盖槽位默认值。
  const props = { sessionId: 's1', ...dock.options.inject(), t: hostT, useNsT: () => (key) => dicts.en[key] ?? key };
  // 槽位必须注入 useNsT，卡片才能在强制语言档下取到插件字典；手写桩只保证本用例可判别。
  assert.equal(typeof dock.options.inject().useNsT, 'function', '接管审批卡槽位应注入 useNsT');
  const text = JSON.stringify(await renderDock(dock, props));
  assert.match(text, /Your decision needed · Not auto-approved/, '强制英文档时卡片状态句为英文');
  assert.ok(text.includes('Automatic review could not finish. This is not a determination that the action is unsafe.'), '强制英文档时故障定稿句为英文');
  assert.ok(!text.includes('等待你决定'), '强制英文档不得混入中文卡片文案');
});

test('审查视图：理由按 rationale 与 rationaleSource 显示，协议回落值本地化，未知来源声明未知', async () => {
  /** 以一份详情渲染一次并返回文本。 */
  const renderDetail = async (overrides) => {
    resetHooks();
    const client = loadClient();
    const row = traceRow({ approvalId: 'apR', callId: 'call_R', toolName: 'pwsh-R' });
    const detail = traceDetail({ ...row, rationaleSource: 'model', capture: 'summary', ...overrides });
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const props = { t: reviewT, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return JSON.stringify(render(view.component, props));
  };
  const provided = await renderDetail({ rationale: '自定义理由原文', rationaleSource: 'model' });
  assert.match(provided, /模型判断理由[\s\S]*自定义理由原文/, '服务端 rationale 原样显示在模型判断理由段');
  assert.ok(!provided.includes('理由来源：模型提供'), '来源为模型时不拼「理由来源：模型提供」');
  const missing = await renderDetail({ rationale: undefined, rationaleSource: 'not-provided' });
  assert.ok(missing.includes('模型未提供'), 'rationaleSource=not-provided 时缺段说明模型未提供');
  assert.ok(!missing.includes('理由来源：模型未提供'), '不再拼「理由来源：模型未提供」');
  const defaulted = await renderDetail({ rationale: DEFAULT_RATIONALE, rationaleSource: 'model' });
  assert.match(defaulted, /模型未提供/, '协议回落值按界面语言改写');
  assert.ok(!defaulted.includes('模型未提供判断理由。'), '旧「模型未提供判断理由。」句不再出现');
  assert.ok(!defaulted.includes(DEFAULT_RATIONALE), '中文界面不得出现英文回落行');
  const unknown = await renderDetail({ rationale: '理由原文', rationaleSource: 'future-source' });
  assert.match(unknown, /future-source（含义未知）/, '未知来源保留原值并声明未知');
  assert.ok(!unknown.includes('理由来源：future-source'), '不再拼「理由来源：」前缀');
  assert.ok(!unknown.includes('模型未提供'), '有原文不写模型未提供');
});

test('审查视图详情：本次审查允许读取共享盘只取记录保存的当次取值（技术标识抽屉「是／否／未记录」），两语取自真实字典，列表不加这一项', async () => {
  // 三条记录：当次允许、当次不允许、旧记录没有这个字段（该字段进入记录之前的版本写出的行不带 shareReads）。
  const rows = [
    traceRow({ approvalId: 'apOn', callId: 'call_on', toolName: 'pwsh-on', toolArgsSummary: 'pwsh -c npm test', requestReason: 'run tests' }),
    traceRow({ approvalId: 'apOff', callId: 'call_off', toolName: 'pwsh-off', toolArgsSummary: 'pwsh -c npm test', requestReason: 'run tests' }),
    traceRow({ approvalId: 'apOld', callId: 'call_old', toolName: 'pwsh-old', toolArgsSummary: 'pwsh -c npm test', requestReason: 'run tests' }),
  ];
  const details = {
    apOn: traceDetail({ ...rows[0], shareReads: true }),
    apOff: traceDetail({ ...rows[1], shareReads: false }),
    apOld: traceDetail({ ...rows[2] }),
  };
  assert.equal(Object.hasOwn(details.apOld, 'shareReads'), false, '旧记录的详情确实没有这个字段');
  const listHasRows = (text) => ['pwsh-on', 'pwsh-off', 'pwsh-old'].every((toolName) => text.includes(toolName));
  /** 文本片段在一段文本里出现的次数。 */
  const countIn = (text, needle) => text.split(needle).length - 1;
  /** 一行行头的指纹：行头节点去掉 aria-expanded 属性后的序列化结果。展开一行只应改这个属性。 */
  const headFingerprintOf = (item) => {
    const head = findByClass(item, 'dsafm_review_head');
    const props = { ...head.props };
    delete props['aria-expanded'];
    return JSON.stringify({ type: head.type, props });
  };
  /**
   * 展开一行后的三条守卫，对应「列表不加这一列或图标」：标签在整棵渲染树里恰好出现一次（只在详情里）；
   * 行头文本里没有这一项；行头不因展开而变（没有多出文字、列或图标）。
   * @param {{text: string, headText: string, headUnchanged: boolean}} opened - open() 的结果。
   * @param {string} label - 这个标签的原文。
   * @param {string} featureWords - 这项功能的特征词，行头里不该出现。
   * @param {string} what - 断言失败时说明是哪一种情形。
   */
  const onlyInDetail = (opened, label, featureWords, what) => {
    assert.equal(countIn(opened.text, label), 1, `${what}：展开后整棵渲染树里这个标签恰好出现一次，只在详情里`);
    assert.equal(opened.headText.includes(featureWords), false, `${what}：行头（含已展开那一行）不出现这一项`);
    assert.equal(opened.headUnchanged, true, `${what}：展开只改行头的展开状态，行头里没有多出文字、列或图标`);
  };

  /**
   * 用真实的 ReviewView 组件和真实字典渲染审查视图。
   * @param {object} options
   * @param {'zh'|'en'} options.lang - 中文经宿主 t（auto 档）直查真实 zh 字典；英文由插件强制语言档（language.ui=en）经槽位注入的 useNsT 直查真实 en 字典。
   * @param {object[]} options.rows - 列表行。
   * @param {Object<string, object>} options.details - 按审批 id 给的详情。
   * @param {object} [options.config] - 当前生效配置，用来切换当前开关。
   * @returns {Promise<{dicts: object, listText: string, open: (approvalId: string) => Promise<{text: string, techTree: object, headText: string, headUnchanged: boolean}>}>}
   */
  const renderView = async ({ lang, rows: viewRows, details: viewDetails, config = {} }) => {
    resetHooks();
    const client = loadClient();
    const value = lang === 'en' ? { language: { ui: 'en' }, ...config } : config;
    const env = makeCtx({
      snapshot: { status: 'ready', value: structuredClone(value), base: {}, user: structuredClone(value), revision: 1, writable: true },
      currentSession: 's1',
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: viewRows, hasUnpersisted: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: viewDetails[args?.approvalId] ?? null } };
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    // 宿主 t 一律给中文（auto 行为）：中文用例由此取真实 zh 字典；英文用例靠槽位注入的 useNsT 按强制语言档改取真实 en 字典。
    const props = { t: (key) => dicts.zh[key] ?? key, ...view.options.inject() };
    assert.equal(typeof props.useNsT, 'function', '审查视图槽位应注入 useNsT');
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const listTree = render(view.component, props);
    const listText = JSON.stringify(listTree);
    // 展开前各行行头的指纹，按审批 id 给出。
    const headsBefore = new Map(findAllByClass(listTree, 'dsafm_review_item').map((item) => [item.props.key, headFingerprintOf(item)]));
    const open = async (approvalId) => {
      hookIndex = 0;
      // 行的 key（审批 id）挂在外层 dsafm_review_item 上，表头按钮在它里面。
      const item = findAllByClass(render(view.component, props), 'dsafm_review_item').find((node) => node.props.key === approvalId);
      assert.ok(item, `列表里应有 ${approvalId} 这一行`);
      findByClass(item, 'dsafm_review_head').props.onClick();
      hookIndex = 0;
      render(view.component, props);
      await tick();
      await tick();
      hookIndex = 0;
      const tree = render(view.component, props);
      const openedItem = findAllByClass(tree, 'dsafm_review_item').find((node) => node.props.key === approvalId);
      const headText = findAllByClass(tree, 'dsafm_review_head').map((node) => JSON.stringify(node)).join(' ');
      const headUnchanged = headFingerprintOf(openedItem) === headsBefore.get(approvalId);
      const techTree = await openDrawer(view, props, 'drawer.tech');
      return { text: JSON.stringify(techTree), techTree, headText, headUnchanged };
    };
    return { dicts, listText, open };
  };

  // 中文：标签与三种取值都取自真实 zh 字典。
  const zh = await renderView({ lang: 'zh', rows, details });
  assert.equal(zh.dicts.zh['detail.shareReads'], '本次审查允许读取共享盘');
  assert.equal(zh.dicts.zh['shareReads.allowed'], '是');
  assert.equal(zh.dicts.zh['shareReads.disallowed'], '否');
  assert.equal(zh.dicts.zh['shareReads.notRecorded'], '未记录');
  assert.ok(listHasRows(zh.listText), '列表渲染了这三行');
  assert.equal(zh.listText.includes('本次审查允许读取共享盘'), false, '列表不加这一项');
  assert.equal(zh.listText.includes('共享盘'), false, '列表行不出现共享盘字样');
  const zhLabel = '本次审查允许读取共享盘';
  const zhOn = await zh.open('apOn');
  assert.equal(techValueOf(zhOn.techTree, zhLabel), '是', '当次允许显示「是」');
  assert.ok(zhOn.text.includes('工作目录') && zhOn.text.includes('D:/project') && zhOn.text.includes('call_on'), '同一详情里其余字段照常显示');
  onlyInDetail(zhOn, zhLabel, '共享盘', '中文，当次允许');
  const zhOff = await zh.open('apOff');
  assert.equal(techValueOf(zhOff.techTree, zhLabel), '否', '当次不允许显示「否」');
  assert.equal(techValueOf(zhOff.techTree, zhLabel) === '是', false, '换行后不残留上一条的取值');
  onlyInDetail(zhOff, zhLabel, '共享盘', '中文，当次不允许');
  const zhOld = await zh.open('apOld');
  assert.equal(techValueOf(zhOld.techTree, zhLabel), '未记录', '旧记录没有这个字段显示「未记录」');
  assert.equal(techValueOf(zhOld.techTree, zhLabel) === '否', false, '没有这个值不推断为关闭');
  onlyInDetail(zhOld, zhLabel, '共享盘', '中文，旧记录');

  // 英文：强制语言档经槽位注入的 useNsT 取真实 en 字典。
  const en = await renderView({ lang: 'en', rows, details });
  const enLabel = 'Share reads allowed in this review';
  assert.equal(en.dicts.en['detail.shareReads'], enLabel);
  assert.equal(en.dicts.en['shareReads.allowed'], 'Yes');
  assert.equal(en.dicts.en['shareReads.disallowed'], 'No');
  assert.equal(en.dicts.en['shareReads.notRecorded'], 'Not recorded');
  assert.ok(listHasRows(en.listText), '英文列表渲染了这三行');
  assert.equal(en.listText.includes(enLabel), false, '英文列表同样不加这一项');
  const enOn = await en.open('apOn');
  assert.equal(techValueOf(enOn.techTree, enLabel), 'Yes', '当次允许显示 Yes');
  assert.equal(enOn.text.includes(zhLabel), false, '强制英文档不混入中文标签');
  assert.ok(enOn.text.includes(en.dicts.en['detail.callId']) && enOn.text.includes('call_on'), '强制英文档下其余标签同样取自真实 en 字典');
  onlyInDetail(enOn, enLabel, 'Share reads', '英文，当次允许');
  const enOff = await en.open('apOff');
  assert.equal(techValueOf(enOff.techTree, enLabel), 'No', '当次不允许显示 No');
  onlyInDetail(enOff, enLabel, 'Share reads', '英文，当次不允许');
  const enOld = await en.open('apOld');
  assert.equal(techValueOf(enOld.techTree, enLabel), 'Not recorded', '旧记录显示 Not recorded');
  onlyInDetail(enOld, enLabel, 'Share reads', '英文，旧记录');

  // 当前开关与记录取值相反：显示仍取这条记录保存的当次取值，不读当前开关。
  const nowOff = await renderView({ lang: 'zh', rows: [rows[0]], details, config: { reviewer: { allowShareReads: false } } });
  assert.equal(techValueOf((await nowOff.open('apOn')).techTree, zhLabel), '是', '当前开关已关，当次允许的记录仍显示「是」');
  const nowOn = await renderView({ lang: 'zh', rows: [rows[1]], details, config: { reviewer: { allowShareReads: true } } });
  assert.equal(techValueOf((await nowOn.open('apOff')).techTree, zhLabel), '否', '当前开关已开，当次不允许的记录仍显示「否」');

  // 取值异常：显示「未记录」，不报错，其余内容照常显示。
  for (const [label, shareReads] of [['null（当时配置读不到）', null], ['字符串 "true"', 'true'], ['数字 1', 1], ['空对象', {}]]) {
    const odd = await renderView({ lang: 'zh', rows: [rows[0]], details: { apOn: traceDetail({ ...rows[0], shareReads }) } });
    const opened = await odd.open('apOn');
    assert.equal(techValueOf(opened.techTree, zhLabel), '未记录', `${label}：显示「未记录」`);
    assert.ok(opened.text.includes('工作目录') && opened.text.includes('D:/project') && opened.text.includes('call_on'), `${label}：其余字段照常显示`);
  }
  // 更早的旧版本记录（没有 schemaVersion，带旧版本标记）同样没有这个字段。
  const legacyView = await renderView({ lang: 'zh', rows: [{ ...rows[2], legacy: true }], details: { apOld: traceDetail({ ...rows[2], schemaVersion: undefined, legacy: true }) } });
  const legacyOpened = await legacyView.open('apOld');
  assert.equal(techValueOf(legacyOpened.techTree, zhLabel), '未记录', '旧版本记录显示「未记录」');
});
test('触发器样式 §7.3.2：两段规则在场、固定宽度上限与旧类名零残留', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('.dsafm_seat_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '缺模型段规则');
  assert.ok(source.includes('.dsafm_seat_effort{flex:none;white-space:nowrap}'), '缺档位段规则');
  assert.ok(source.includes('.dsafm_seat_pending{flex:0 1 auto;min-width:0;font-size:11px;color:#92400e;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '待生效提示段缺收缩规则或既有属性');
  assert.ok(source.includes('.dsafm_badge{flex:none;display:inline-flex;align-items:center;font-size:11px;line-height:16px;padding:1px 7px;border-radius:8px;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}'), '通用徽标缺收缩、字号或中性主题色规则（§7.3.2 回退徽标与记录页徽章共用）');
  assert.ok(source.includes('.dsafm_seatwrap>*{min-width:0;max-width:100%}'), '分置提示包裹层的直接子元素缺收缩规则');
  const WARNLINE_AVOID_RULE = '.dsafm_seatwrap .dsafm_warnline,.dsafm_seatwrap .dsafm_noteline{margin-left:78px}';
  assert.ok(source.includes('"' + WARNLINE_AVOID_RULE + '"'), '避让规则缺定稿形态（design §7.3.2 避让条，全视口恒定——不设窄幅媒体门槛；中性来源行同样避让）');
  // 反向断言（design §10.2 / §7.3.2 窄幅带登记条）：不设窄幅媒体分支。①全文无 319.98px；
  // ②结构断言——任何媒体查询都不得再作用于 .dsafm_warnline（避让已改无条件规则，媒体分支
  // 零残留；按块配对扫描、大小写不敏感）；③任何位置（媒体块内外）不得有把提示行左边距归零
  // 的规则——命中选择器名档（选择器名含 warnline，含属性选择器写法）与选择器结构档（选择器
  // 名含 seatwrap 而不含 warnline）两种口径，取值含字面 0 与 initial/unset/revert。
  assert.ok(!source.includes('319.98px'), '不得出现 319.98px 窄幅媒体条件（窄幅带为登记局限，不做 CSS 修正）');
  assert.ok(!source.includes('1279.98px'), '旧 1280 窄幅门槛零残留（媒体条件不得回潮）');
  const mediaHeads = [...source.matchAll(/@media([^{]+)\{/gi)];
  let warnMediaCount = 0;
  const mediaSpans = [];
  for (const m of mediaHeads) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') depth -= 1;
      i += 1;
    }
    const body = source.slice(m.index + m[0].length, i - 1);
    mediaSpans.push([m.index, i]);
    if (body.includes('.dsafm_warnline')) {
      warnMediaCount += 1;
    }
  }
  assert.equal(warnMediaCount, 0, `作用于 .dsafm_warnline 的媒体查询应零条——避让为无条件规则（实际 ${warnMediaCount}）`);
  // 已知边界（记录级）：①简写位置语义不建模——`margin:0 10px` 误红、`margin:10px 0` 漏，
  // `margin:auto` 语境依赖不判（本仓库不用这些写法，保守侧接受）；②片段命中不覆盖——
  // `[class^="dsafm_warn"]`、`[class*="seat"]` 这类截断子串写法不命中（放宽到 warn/seat 会
  // 误伤，登记为边界）；③包裹层 padding/宽度改动不在本断言职责内。
  // 取值口径：margin 族出现 0/initial/unset/revert/负值/calc(/var( 即判可疑（initial/unset/
  // revert 在 margin 上计算值均为 0）；`all:unset/initial/revert` 会连带还原左边距，同判。
  // 位移口径：left/right/inset*/translate/transform/direction/writing-mode/text-indent 在提示行
  // 相关规则上出现即判——它们能不动 margin 达成同样的左移效果（text-indent 移的是行内文字）。
  // 剥壳：at-rule 头（@media/@supports/@layer/@container，大小写不敏感）连同其 "{" 剥掉
  // （循环处理嵌套），媒体/条件块内层规则因此逐条暴露给平铺扫描；落单的 "}" 只起分隔作用。
  const flattenAtRules = (cssText) => {
    let out = cssText;
    let prev;
    do {
      prev = out;
      out = out.replace(/@(?:media|supports|layer|container)[^{]*\{/giu, '');
    } while (out !== prev);
    return out;
  };
  const RE_MARGIN_SUSPECT = /(?:^|;)\s*margin(?:-(?:left|inline-start|inline))?\s*:\s*(?:0(?![.\d])(?!\s*auto)|initial|unset|revert|-[.\d]|calc\(|var\()/u;
  const RE_MARGIN_LEFT_MUST_78 = /(?:^|;)\s*margin-(?:left|inline-start|inline)\s*:(?!\s*78px)/u;
  const RE_ALL_UNSET = /(?:^|;)\s*all\s*:\s*(?:unset|initial|revert)/u;
  const RE_SHIFT_PROPS = /(?:^|;)\s*(?:left|right|inset|inset-inline-start|inset-inline-end|inset-inline|translate|transform|direction|writing-mode|text-indent)\s*:/u;
  const marginZeroRules = [];
  const ruleViolation = (selector, decls) => marginZeroRules.push(`${selector.trim().split('\n').pop()}{${decls}}`);
  for (const s of flattenAtRules(source).matchAll(/([^{}]*)\{([^}]*)\}/g)) {
    const selector = s[1];
    const decls = s[2];
    if (!/warnline|seatwrap/u.test(selector)) continue;
    if (/warnline/u.test(selector)) {
      // 选择器名档命中（含 [class~=…]/[class*=…] 属性写法按子串命中）：左边距要么不声明、要么恰 78px
      if (RE_MARGIN_SUSPECT.test(decls) || RE_MARGIN_LEFT_MUST_78.test(decls) || RE_ALL_UNSET.test(decls) || RE_SHIFT_PROPS.test(decls)) {
        ruleViolation(selector, decls);
      }
    } else if (RE_MARGIN_SUSPECT.test(decls) || RE_ALL_UNSET.test(decls) || RE_SHIFT_PROPS.test(decls)) {
      // 选择器结构档命中：.dsafm_seatwrap 后代/子代选择器捕获提示行，margin 禁零/负/函数式、位移属性禁用
      ruleViolation(selector, decls);
    }
  }
  // 顶层（媒体块外）名档或结构式规则声明 margin-left 必须恰为 78px：平铺扫描已拦非 78px
  // 取值，这里对原文本再扫一遍限定位置口径（避让已改无条件规则，顶层 78px 即定稿形态）。
  for (const s of source.matchAll(/([^{}]*)\{([^}]*)\}/g)) {
    if (!/warnline|seatwrap/u.test(s[1])) continue;
    if (RE_MARGIN_LEFT_MUST_78.test(s[2])) ruleViolation(s[1], s[2]);
  }
  let warnRuleOutsideMedia = 0;
  for (const s of source.matchAll(/\.dsafm_warnline\{/g)) {
    if (!mediaSpans.some(([a, b]) => s.index >= a && s.index < b)) warnRuleOutsideMedia += 1;
  }
  assert.ok(warnRuleOutsideMedia >= 1, `媒体块外应有 .dsafm_warnline 基础规则（实际 ${warnRuleOutsideMedia} 条，防零命中静默通过）`);
  assert.equal(marginZeroRules.length, 0, `任何位置（含 at-rule 块内）提示行相关规则不得归零/负值/函数式左边距、位移左移或 all 还原；左边距取值只许 78px（实际 ${marginZeroRules.length} 条：${JSON.stringify(marginZeroRules.slice(0, 4))}）`);
  assert.ok(source.includes('.dsafm_seatwrap{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0;flex:1 1 0;max-width:100%}'), '分置提示包裹层缺定稿规则（纵向排列、可收缩并让出宿主模式控件宽度）');
  assert.ok(source.includes('.dsafm_state{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-weight:500;word-break:normal;overflow-wrap:break-word}'), '状态行缺按词换行规则');
  assert.ok(source.includes('cursor:pointer;min-width:0;max-width:min(100%, calc(100vw - 156px))}'), '触发器缺宽度上限（窄视口收缩）');
  assert.ok(!source.includes('cursor:pointer;min-width:0;max-width:100%}'), '旧上限写法不得残留');
  assert.ok(!source.includes('dsafm_seat_name'), '旧类名不得残留');
  assert.ok(!source.includes('max-width:160px'), '固定宽度上限不得残留');
  assert.ok(source.includes('.dsafm_chevron{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}'), '公共箭头规则应保持不变');
});

// ── 冷却徽标（需求增补 H5／design §7.3.3／§12.3） ─────────────────────────────

/** composer 挂点行的第二个孩子＝冷却徽标元素（children[0] 是模型控件本体）。 */
function badgeElementOf(tree) {
  const row = findByClass(tree, 'dsafm_breakrow');
  if (!row) return undefined;
  return row.props.children[1];
}

/** 冷却徽标用例的 getState 替身值：接管会话、有效默认模型。 */
function activeReviewValue() {
  return {
    found: true,
    active: true,
    preset: 'auto-approve',
    sessionModel: null,
    sessionEffort: '',
    globalDefault: 'zai/glm-5.3',
    globalEffort: '',
    modelIssues: [],
    effective: 'zai/glm-5.3',
    effectiveEffort: '',
    layer: 'global',
  };
}

/** 逐范围冷却明细（design §12.3）：范围键、打开时刻、打开代次、本次期限与剩余；完整打开
 * 标识按服务端口径由范围键与代次派生（测试只需可原样回传，不校验哈希）。 */
function scopeDetail(scope, generation, remainingMs) {
  return {
    scope,
    openedAt: 1000 + generation,
    generation,
    cooldownMs: 600000,
    remainingMs,
    identity: `opening-${scope}-${generation}`,
  };
}

/** 组装 breakerState 值（打开时带 scopes；affected 按需附，缺省＝旧宿主聚合形状）。
 * `coreEpoch` 是快照所属调度核心代次：新服务端恒带，解除时原样提交（缺省值 7 供断言复用）。 */
function breakerValue(scopes, affected, coreEpoch = 7) {
  if (scopes.length === 0) {
    return {
      open: false,
      openedAt: null,
      cooldownMs: 600000,
      remainingMs: 0,
      coreEpoch,
      ...(affected === undefined ? {} : { affected }),
    };
  }
  const earliest = scopes.reduce((left, right) => (left.openedAt <= right.openedAt ? left : right), scopes[0]);
  const longest = scopes.reduce((left, right) => (left.remainingMs >= right.remainingMs ? left : right), scopes[0]);
  return {
    open: true,
    openedAt: earliest.openedAt,
    cooldownMs: longest.cooldownMs,
    remainingMs: longest.remainingMs,
    coreEpoch,
    scopes: scopes.map((entry) => ({ ...entry })),
    ...(affected === undefined ? {} : { affected }),
  };
}

/** 字段壳在渲染树中的位置（按字段壳 JSON 中的标记定位）。 */
function fieldIndexOf(tree, marker) {
  return findAllByClass(tree, 'dsafm_field').findIndex((field) => JSON.stringify(field).includes(marker));
}

/** 模型并发映射表的字段壳（行编辑全部限定在其内，避免误中父模型映射的同名按钮）。 */
function concFieldOf(node) {
  return findAllByClass(node, 'dsafm_field').find((field) => JSON.stringify(field).includes('card.field.concurrencyModels'));
}

test('并发设置：并发组内表序与同任务并发开关——全局上限→开关→父模型映射→模型限速，开启显示风险块与数字校验', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { concurrency: { max: 4 } }, base: {}, user: {}, revision: 1, writable: true },
    call: async (endpoint) => (endpoint === 'approveForMe/modelCatalog' ? { ok: true, value: { providers: [] } } : { ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  // 组序：核心→安全→并发→记录；并发组内顺序：全局上限→同任务并发→父模型映射→模型限速。
  const heads = findAllByClass(tree, 'dsafm_group_head').map((head) => head.props.children);
  assert.ok(heads.indexOf('group.concurrency') > heads.indexOf('group.safety') && heads.indexOf('group.concurrency') < heads.indexOf('group.records'), '并发组位于安全组与记录组之间');
  const ordered = ['field.concurrency.max', 'field.concurrency.perTask', 'card.field.parentModelRules', 'card.field.concurrencyModels'];
  let cursor = -1;
  for (const key of ordered) {
    const at = fieldIndexOf(tree, key);
    assert.ok(at >= 0, `字段 ${key} 应在场`);
    assert.ok(at > cursor, `字段 ${key} 应位于前一项之后（组内表序）`);
    cursor = at;
  }
  for (const retired of ['concurrency-perSession', 'concurrency-queueMax', 'concurrency-queueTimeoutMs', 'concurrency-queueCountsTowardReview']) {
    assert.equal(JSON.stringify(tree).includes(`approve-for-me-ctl-${retired}`), false, `退役控件 ${retired} 不得渲染`);
  }
  assert.ok(JSON.stringify(tree).includes('approve-for-me-ctl-concurrency-max'), '全局上限数字字段在场');
  // 派生开关：初始关闭（perTask 默认 1），无风险块、无并发数输入。
  let toggle = findByClass(tree, 'dsafm_switch');
  assert.ok(toggle, '同任务并发开关在场');
  assert.equal(toggle.props.role, 'switch');
  assert.equal(toggle.props['aria-checked'], false, '默认串行＝关闭');
  assert.equal(toggle.props.children, 'card.bool.off');
  assert.equal(JSON.stringify(tree).includes('risk.taskConcurrency.title'), false, '关闭时不渲染风险块');
  assert.equal(findAllByClass(tree, 'dsafm_input').some((node) => node.props['aria-label'] === 'field.concurrency.perTaskCount'), false, '关闭时无并发数输入');
  // 开启：暂存 2，出现风险块三句与并发数输入。
  toggle.props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  toggle = findByClass(tree, 'dsafm_switch');
  assert.equal(toggle.props['aria-checked'], true, '点开关后暂存为开启');
  assert.equal(toggle.props.children, 'card.bool.on');
  for (const key of ['risk.taskConcurrency.title', 'risk.taskConcurrency.order', 'risk.taskConcurrency.duplicate']) {
    assert.ok(JSON.stringify(tree).includes(key), `开启时风险块包含 ${key}`);
  }
  let countInput = findAllByClass(tree, 'dsafm_input').find((node) => node.props['aria-label'] === 'field.concurrency.perTaskCount');
  assert.ok(countInput, '开启后出现单个任务最多同时审查数输入');
  assert.equal(countInput.props.value, '2', '开启默认暂存 2');
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '开启是有效改动');
  // 数字改为 1：低于 2 → validate.positiveInt 拦下保存。
  countInput.props.onChange({ target: { value: '1' } });
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '并发数 1 非法阻止保存');
  assert.ok(findAllByClass(tree, 'dsafm_field_error').some((node) => flatText(node).includes('validate.positiveInt')), '并发数 1 提示不小于 2 的整数');
  // 改为 3：合法，保存写 concurrency.perTask=3。
  countInput = findAllByClass(tree, 'dsafm_input').find((node) => node.props['aria-label'] === 'field.concurrency.perTaskCount');
  countInput.props.onChange({ target: { value: '3' } });
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '合法并发数可保存');
  findByClass(tree, 'dsafm_save').props.onClick();
  await tick();
  const op = env.writes.find((item) => item.path.join('.') === 'concurrency.perTask');
  assert.equal(op?.value, 3, '保存写入并发数 3');
  // 关闭开关：暂存 1；风险块撤下。
  hookIndex = 0;
  tree = render(card.component, props);
  findByClass(tree, 'dsafm_switch').props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_switch').props['aria-checked'], false, '关闭后暂存 1');
  assert.equal(JSON.stringify(tree).includes('risk.taskConcurrency.title'), false, '关闭后风险块撤下');
});

test('模型并发映射表：行编辑与保存计划（set 全量／无改动置灰／未选模型行不入计划）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 2 }] } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-air' }] }] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, '种子行无改动保存置灰');
  // 现有行渲染：模型下拉取目录值、上限为文本 '2'。
  assert.equal(findAllByClass(tree, 'dsafm_cmap_row').length, 1, '种子一行渲染');
  const row = findAllByClass(tree, 'dsafm_cmap_row')[0];
  // 行的直接孩子是两个单元格（列名＋控件）与删除键（design §10.2）；上限输入经单元格取。
  const maxInput = cellControl(row.props.children[1]);
  assert.equal(maxInput.props.value, '2', '上限以文本承载种子值');

  // 加一行：从目录选模型 + 填上限 → 保存落 set 全量（两行）。
  findByClass(concFieldOf(tree), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let rows = findAllByClass(current, 'dsafm_cmap_row');
  assert.equal(rows.length, 2, '加行后两行');
  const modelSelect = cellControl(rows[1].props.children[0]);
  assert.equal(modelSelect.type, 'select', '未进自定义形态时模型列是目录下拉');
  modelSelect.props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  rows = findAllByClass(current, 'dsafm_cmap_row');
  cellControl(rows[1].props.children[1]).props.onChange({ target: { value: '3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '有效行编辑是有效改动');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 1, '保存恰一条并发映射写入');
  assert.equal(ops[0].op, 'set');
  assert.deepEqual(
    ops[0].value,
    [
      { provider: 'zai', model: 'glm-5.3', max: 2 },
      { provider: 'zai', model: 'glm-5.3-air', max: 3 },
    ],
    'set 写入全量行（修剪后的持久化形状）',
  );
  // 设置写入形状契约：客户端写出的并发映射行必须直接通过服务端 schema 与生效校验。
  const savedConc = normalizeConfig(Config({ concurrency: { models: ops[0].value } }));
  assert.deepEqual(validateEffectiveConfig(savedConc), [], '客户端写出的并发映射行与服务端 schema 同形');

  // 未选模型的行不入保存计划：再加一行留空 → 保存写值不含空行、且不因此置灰。
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(concFieldOf(current), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_cmap_row').length, 3, '空行在场编辑');
  assert.ok(JSON.stringify(current).includes('card.cmap.incomplete'), '空模型行有「保存时不保留」说明（挂在行网格外側的行提示）');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '空行不构成新改动（保存回到置灰——它不入计划）');
});

test('模型并发映射表：行级校验阻止保存——路由不可解析、上限非法、路由判重、清空即删行', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { concurrency: {} }, base: {}, user: {}, revision: 1, writable: true },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 行一：目录选 zai/glm-5.3、上限留空 → 上限必填非法。
  findByClass(concFieldOf(tree), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let rows = findAllByClass(current, 'dsafm_cmap_row');
  cellControl(rows[0].props.children[0]).props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '已选模型上限留空阻止保存');
  assert.ok(JSON.stringify(current).includes('validate.positiveInt'), '留空提示正整数 ≥1');
  // 上限输入 0：非法；输入 1：合法。
  hookIndex = 0;
  current = render(card.component, props);
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[0].props.children[1]).props.onChange({ target: { value: '0' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '上限 0 非法阻止保存');
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[0].props.children[1]).props.onChange({ target: { value: '1' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '合法上限恢复可保存');
  // 加行二选同一模型 → 判重提示、保存置灰。
  findByClass(concFieldOf(current), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0]).props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[1].props.children[1]).props.onChange({ target: { value: '2' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.cmap.duplicate'), '同路由两行应提示判重');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '判重草稿禁止保存');
  // 行二切自定义输入并键入无斜杠路由 → badRoute；改成内斜杠完整路由 → 合法、可保存。
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0]).props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const customCell = cellControl(findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0]);
  assert.equal(customCell.type, 'div', '自定义形态单元格是堆叠容器');
  customCell.props.children.find((child) => child?.type === 'input').props.onChange({ target: { value: 'no-slash' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.cmap.badRoute'), '无斜杠路由应提示不可解析');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '路由不可解析阻止保存');
  const customNow = cellControl(findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0]);
  customNow.props.children.find((child) => child?.type === 'input').props.onChange({ target: { value: 'openrouter/a/b' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.doesNotMatch(JSON.stringify(current), /card\.cmap\.(badRoute|badMax|duplicate)/u, '修正后行级错误清空');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '合法草稿恢复保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  let ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 1);
  assert.deepEqual(
    ops[0].value,
    [
      { provider: 'zai', model: 'glm-5.3', max: 1 },
      { provider: 'openrouter', model: 'a/b', max: 2 },
    ],
    '内斜杠路由整段保留（模型 id 含斜杠）',
  );
  const savedConc = normalizeConfig(Config({ concurrency: { models: ops[0].value } }));
  assert.deepEqual(validateEffectiveConfig(savedConc), [], '内斜杠路由按首个斜杠拆 provider 后仍通过服务端校验');
  // 清空某格上限＝删除该行（不写 null/""）：清空第一行上限 → 行数减一，保存写剩余一行。
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_cmap_row').length, 2, '保存后仍两行');
  cellControl(findAllByClass(current, 'dsafm_cmap_row')[0].props.children[1]).props.onChange({ target: { value: '' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_cmap_row').length, 1, '清空上限即删除该行');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '删行是有效改动');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[1].value, [{ provider: 'openrouter', model: 'a/b', max: 2 }], '保存写删行后的整表');
  assert.equal(ops[1].value.some((row) => row.max === '' || row.max === null), false, '删除行不写 null/空串');
});

test('模型并发映射表：恢复默认暂存整表 clear、工作副本回种子；删除行同样走保存计划', async () => {
  resetHooks();
  const client = loadClient();
  const makeEnv = () =>
    makeCtx({
      snapshot: {
        status: 'ready',
        value: { concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 4 }] } },
        base: { concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 2 }] } },
        user: { concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 4 }] } },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/modelCatalog') {
          return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        }
        return { ok: true, value: {} };
      },
    });

  // 场景一（删除行）：种子一行，删行后保存落 set 空表。
  const envDel = makeEnv();
  client.apply(envDel.ctx);
  const card = envDel.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: envDel.scope, rpcCall: envDel.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_cmap_row').length, 1);
  assert.equal(cellControl(findAllByClass(tree, 'dsafm_cmap_row')[0].props.children[1]).props.value, '4', '显示组合层种子（用户层覆盖）');
  findByClass(concFieldOf(tree), 'dsafm_map_del').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_cmap_row').length, 0, '删行后空表');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '删行是有效改动');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const setOps = envDel.writes.filter((op) => op.path.join('.') === 'concurrency.models' && op.op === 'set');
  assert.equal(setOps.length, 1, '删行保存恰一条 set');
  assert.deepEqual(setOps[0].value, [], '空表全量写入');

  // 场景二（恢复默认）：clear 暂存不落库，工作副本回落组合层默认；保存落 unset。
  resetHooks();
  const env = makeEnv();
  client.apply(env.ctx);
  const card2 = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props2 = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree2 = await expandCard(card2.component, props2);
  const reset = findByClass(tree2, 'dsafm_reset');
  assert.ok(reset, '用户层带键应带恢复默认');
  reset.props.onClick();
  await tick();
  assert.equal(env.writes.length, 0, '恢复默认只暂存不写库');
  hookIndex = 0;
  let after = render(card2.component, props2);
  assert.equal(cellControl(findAllByClass(after, 'dsafm_cmap_row')[0].props.children[1]).props.value, '2', 'clear 后回落组合层默认行');
  assert.equal(findByClass(after, 'dsafm_save').props.disabled, false, 'clear 是有效改动');
  findByClass(after, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 1, '保存恰一条写入');
  assert.equal(ops[0].op, 'unset', 'clear 暂存保存落 unset（回到跟随默认）');
});

test('保存确认超时（设置保存生效层核对超时可见＋能重新读取）：宿主收单不推快照 → 5 秒后离开保存中、专用说明与重新读取在场、保存保持禁用；补推新快照后核对通过', async () => {
  resetHooks();
  const client = loadClient();
  let silent = true;
  const env = makeCtx({
    get mutateSilent() { return silent; },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 暂存一个合法改动（fallback 行选择新值）并保存。
  const fieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  const selectOf = (root) => findAllByClass(fieldOf(root), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.saving'), true, '收单后进入保存中');
  // 5 秒超时（设置保存生效层核对主诉形态不该永远「保存中」）。
  await new Promise((resolve) => setTimeout(resolve, 5200));
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.status.unconfirmed'), true, '超时说明在场（可读、不伪装成功）');
  // 超时说明是「已提交待确认」，不带 card.failed（保存失败）前缀——组合不自相矛盾。
  assert.equal(/card\.failed[^"]*save\.status\.unconfirmed/u.test(text), false, '超时说明不与保存失败前缀拼接');
  assert.equal(text.includes('save.reread'), true, '提供重新读取入口');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '确认仍在等待——保存保持禁用，不重复提交');
  // 补推新快照（宿主迟到写入）：确认 effect 核对通过，回到正常态。
  silent = false;
  const rereadButton = findAllNodes(current, (node) => typeof node.props?.onClick === 'function' && JSON.stringify(node.props?.children ?? '').includes('save.reread'))[0];
  assert.ok(rereadButton, '重新读取按钮可定位');
  assert.equal(rereadButton.props.key, 'reread', '重新读取按钮键稳定（重渲染不换身份）');
  // 经 reread 动作拉取控制器快照——替身下 scope.getSnapshot 返回同一对象（未推）时核对不触发；
  // 这里直接模拟控制器推送（订阅监听器路径），验证迟到快照照常核对通过。
  await env.pushOps([{ op: 'set', path: ['fallback'], value: 'reject' }]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const afterText = JSON.stringify(current);
  assert.equal(afterText.includes('save.status.unconfirmed'), false, '新快照核对通过后超时说明消失');
  assert.equal(afterText.includes('save.status.saved'), true, '改为已保存');
  assert.equal(afterText.includes('card.saving'), false, '不再停留保存中');
});

test('【设置保存生效层核对】生效层核对：用户层相符但生效值未应用 → 专用说明（不与用户层不符混同）、失败态、草稿保留', async () => {
  resetHooks();
  const client = loadClient();
  // 生效层滞后形态：宿主收单并把用户层写入，但推送快照的生效层仍持旧值（物化滞后）。
  // 初始生效层带旧值（ask）——生效层该路径在场，滞后才构成「未应用」。
  const env = makeCtx({
    effectiveLag: true,
    snapshot: { status: 'ready', value: { fallback: 'ask' }, base: {}, user: {}, revision: 1, writable: true },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  // 暂存合法改动（fallback 行选择新值）并保存。
  const fieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-fallback"'));
  const selectOf = (root) => findAllByClass(fieldOf(root), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(env.writes.length, 1, '保存已提交（收单）');
  assert.equal(text.includes('save.status.effectiveMismatch'), true, '生效层不符的专用说明在场');
  assert.equal(text.includes('save.status.mismatch'), false, '不误用「回读与写入不符」（用户层已相符）');
  assert.equal(text.includes('card.saving'), false, '核对已落定，不停留保存中');
  // 生效层不符后确认已清但待复核在场——「重新读取」按钮须继续显示（说明文字承诺
  // 可点「重新读取」核对），晚到快照自动重核（不要求用户重复提交）。
  const rereadBtn = findAllNodes(current, (node) => typeof node.props?.onClick === 'function' && JSON.stringify(node.props?.children ?? '').includes('save.reread'))[0];
  assert.ok(rereadBtn, '生效层待复核时重新读取按钮在场');
  // 迟到生效（宿主物化追上）：推送带新生效值的新快照——自动重核通过，失败态清空。
  env.setEffectiveLag(false);
  await env.pushOps([{ op: 'set', path: ['fallback'], value: 'reject' }]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const afterText = JSON.stringify(current);
  assert.equal(afterText.includes('save.status.effectiveMismatch'), false, '生效值追上后专用说明消失（自动重核通过）');
  assert.equal(afterText.includes('save.reread'), false, '待复核退出后按钮不再显示');
});

test('默认审查模型（reviewer.model）生效层不符时，{field} 显示可见名称而不是内部路径', async () => {
  resetHooks();
  const client = loadClient();
  // 默认审查模型由模型行单独渲染，不在 FIELDS 清单里；生效层滞后时说明句仍须写出可见名称。
  const env = makeCtx({
    effectiveLag: true,
    snapshot: { status: 'ready', value: { reviewer: { model: 'zai/glm-5.3' } }, base: {}, user: {}, revision: 1, writable: true },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-air' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const modelSelectOf = (root) => findAllByClass(root, 'dsafm_model').find((node) => node.props.id === 'approve-for-me-ctl-reviewer-model');
  assert.ok(modelSelectOf(tree), '默认审查模型行在场');
  modelSelectOf(tree).props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(env.writes.some((op) => op.path.join('.') === 'reviewer.model'), '保存已写入默认审查模型');
  const text = flatText(current);
  // 需求 §6.1 第 513 行原句在 {field} 后带一个空格；这里只核对填进去的是可见名称。
  assert.ok(text.includes('默认审查模型 已写入配置，但尚未生效。请重新读取。'), `说明句用可见名称：${text.slice(-600)}`);
  assert.equal(text.includes('reviewer.model'), false, '不把内部路径写给用户');
});

test('混合批的 unset 回退不自动判成功；晚到成功不抹掉等待期间的新编辑', async () => {
  resetHooks();
  const client = loadClient();
  // 混合批（set fallback＋unset reviewer.timeoutMs）保存后生效层滞后 → 待复核在场；随后
  // 宿主把 unset 改写回继承值（用户层键再出现）——自动重核不得据此判成功（旧实现跳过
  // unset 核对，混合批后来的 unset 回写被误判追上）。对照：真正全部追上时成功清理，但
  // 等待期间用户的新编辑（草稿代次已变）不被晚到的旧批成功抹掉。
  const env = makeCtx({
    effectiveLag: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', reviewer: { timeoutMs: 95000 } },
      base: { fallback: 'reject', reviewer: { timeoutMs: 60000 } },
      user: { fallback: 'ask', reviewer: { timeoutMs: 95000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  // 暂存混合批：fallback 选择新值（set）＋ timeoutMs 恢复默认（unset）。
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(fieldOf(current, '"approve-for-me-ctl-reviewer-timeoutMs"'), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const opsWritten = env.writes.filter((op) => op.path?.[0] === 'fallback' || op.path?.[0] === 'reviewer');
  assert.ok(opsWritten.some((op) => op.op === 'set' && op.path.join('.') === 'fallback'), '混合批含 set fallback');
  assert.ok(opsWritten.some((op) => op.op === 'unset' && op.path.join('.') === 'reviewer.timeoutMs'), '混合批含 unset timeoutMs');
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '生效层滞后：待复核在场（unset 已应用＝纯生效层不符）');
  // 第二推：生效值追上，但 unset 的用户层键被宿主改写回来（继承值形态）——不得判成功。
  env.setEffectiveLag(false);
  await env.pushOps([
    { op: 'set', path: ['fallback'], value: 'reject' },
    { op: 'set', path: ['reviewer', 'timeoutMs'], value: 95000 },
  ]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  let regressedText = JSON.stringify(current);
  assert.equal(regressedText.includes('save.reread'), true, 'unset 被改写回继承值：不自动判成功，重新读取仍在场');
  assert.equal(regressedText.includes('save.status.effectiveMismatch'), true, '失败说明保留（未冒称成功）');
  // 第三推：真正全部追上（unset 生效：用户层键删除）。但在此之前用户已继续编辑（fallback
  // 暂存改为 ask）——晚到的旧批成功只退出待复核，不清等待期间的新草稿。
  selectOf(current).props.onChange({ target: { value: 'ask' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await env.pushOps([
    { op: 'set', path: ['fallback'], value: 'reject' },
    { op: 'unset', path: ['reviewer', 'timeoutMs'] },
  ]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const finalText = JSON.stringify(current);
  assert.equal(finalText.includes('save.reread'), false, '用户编辑已作废旧确认与待复核；晚到旧批不冒充本批成功');
  assert.equal(finalText.includes('save.status.effectiveMismatch'), false, '编辑清除了针对旧票据的未生效说明');
  assert.equal(selectOf(current).props.value, 'ask', '等待期间的新编辑保留（晚到旧批成功不抹掉草稿——代次守卫）');
});

test('生效值不符后编辑：旧确认作废，不显示保存失败句、保存可再点（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    effectiveLag: true,
    snapshot: { status: 'ready', value: { fallback: 'ask' }, base: {}, user: {}, revision: 1, writable: true },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '前置：生效值不符说明在场');
  // 改另一个字段：旧确认针对旧草稿，必须整张作废。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('card.failed'), false, '编辑后不得落入保存失败状态');
  assert.equal(text.includes('save.status.effectiveMismatch'), false, '旧确认说明清除');
  const statusNode = findAllNodes(current, (node) => node.props?.role === 'status')[0];
  assert.equal(flatText(statusNode), 'card.unsavedcard.leaveWarning', '状态行只余未保存与离开提示，不残留旧事实');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '编辑后保存恢复可点');
});

test('未确认超时后编辑：不显示保存失败句、保存恢复可点（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ mutateSilent: true });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await new Promise((resolve) => setTimeout(resolve, 5200));
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.unconfirmed'), true, '前置：超时说明在场');
  // 超时后用户改另一个字段：未确认说明针对旧草稿，必须作废；phase 同步退出失败态。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('card.failed'), false, '编辑后不得显示保存失败句');
  assert.equal(text.includes('save.status.unconfirmed'), false, '未确认说明清除');
  const statusNode = findAllNodes(current, (node) => node.props?.role === 'status')[0];
  assert.equal(flatText(statusNode), 'card.unsavedcard.leaveWarning', '状态行只余未保存与离开提示，不残留旧事实');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '编辑后保存恢复可点');
});

test('保存请求在途时编辑：晚到成功不显示已保存且新草稿保留（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  // 保存请求在途（宿主收单尚未回推）时继续编辑另一个字段——草稿代次已变。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(env.writes.length, 1, '前置：保存已收单（仅 fallback set；mode 是收单后的新编辑）');
  assert.equal(text.includes('save.status.saved'), false, '晚到成功不得在仍有新草稿时显示「设置已保存。」');
  assert.equal(text.includes('card.failed'), false, '也不得显示保存失败');
  assert.equal(text.includes('save.status.unconfirmed'), false, '不显示未确认');
  const modeSelect = selectOf(current, '"approve-for-me-ctl-mode"');
  assert.equal(modeSelect.props.value, 'off', '等待期间的新编辑保留');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '新草稿仍可保存');
});

test('确认等待中编辑：退出 saving 不卡死，宿主再推快照后仍可保存（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ mutateSilent: true });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.saving'), true, '前置：确认等待中（saving）');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '前置：确认期间保存置灰');
  // 5 秒超时前编辑：confirming 被作废，phase 必须同步退出 saving，否则按钮永久卡死。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.saving'), false, '编辑后退出 saving');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '编辑后保存恢复可点');
  // 宿主再推快照：旧确认票据已作废，不得冒出已保存/未确认/失败。
  await env.pushSnapshot((next) => {
    next.user.fallback = 'reject';
    next.value.fallback = 'reject';
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.status.saved'), false, '旧批晚到快照不冒充已保存');
  assert.equal(text.includes('save.status.unconfirmed'), false, '不显示未确认');
  assert.equal(text.includes('card.failed'), false, '不显示保存失败');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '新草稿仍可保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  assert.equal(env.writes.length, 2, '宿主推送后仍能再次提交保存');
});

test('mutate 在途编辑：保持保存中不并发提交，旧批回包不冒充已保存/不清新草稿（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  const gates = [];
  // 手摇 mutate：回包前不推快照，逐个放行，模拟传输在途与旧批回包。
  env.scope.mutate = (ops) => {
    for (const op of ops) env.writes.push(op);
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  assert.equal(gates.length, 1, '前置：mutate #1 已在途');
  assert.equal(env.writes.length, 1, '前置：只写出 fallback');
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.saving'), true, '前置：保存中');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '前置：保存中置灰');
  // mutate 仍在途时编辑：不得退出 saving，也不得允许第二个并发保存。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.saving'), true, '在途编辑仍保持保存中');
  const saveWhileInFlight = findByClass(current, 'dsafm_save');
  assert.equal(saveWhileInFlight.props.disabled, true, '在途期间保存保持置灰');
  saveWhileInFlight.props.onClick();
  assert.equal(gates.length, 1, '在途期间不得发出第二个 mutate');
  assert.equal(env.writes.length, 1, '在途期间不得并发提交');
  // 旧批回包 true：代次已变，不得建立确认、不得写 saved、不得清新草稿。
  gates[0].resolve(true);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  let text = JSON.stringify(current);
  assert.equal(text.includes('save.status.saved'), false, '旧批回包不显示已保存');
  assert.equal(text.includes('save.status.unconfirmed'), false, '旧批不进入确认等待（无未确认提示）');
  assert.equal(text.includes('card.failed'), false, '旧批不显示保存失败');
  assert.equal(selectOf(current, '"approve-for-me-ctl-mode"').props.value, 'off', '新草稿保留');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '旧批落定后新草稿可保存');
  // 旧批晚到快照（只含 fallback，不含 mode）：不得变灰、不得弹未确认。
  await env.pushSnapshot((next) => {
    next.user.fallback = 'reject';
    next.value.fallback = 'reject';
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  text = JSON.stringify(current);
  assert.equal(text.includes('save.status.saved'), false, '旧批晚到快照不冒充已保存');
  assert.equal(text.includes('save.status.unconfirmed'), false, '旧批晚到快照不弹未确认');
  assert.equal(selectOf(current, '"approve-for-me-ctl-mode"').props.value, 'off', '新草稿仍保留');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '新草稿未被变灰');
  // 新草稿再保存：只带 mode，不再重复 fallback。
  findByClass(current, 'dsafm_save').props.onClick();
  assert.equal(gates.length, 2, '旧批落定后允许下一批');
  assert.equal(env.writes.length, 2, '第二批只写 mode');
  assert.equal(env.writes[1].op, 'set');
  assert.deepEqual(env.writes[1].path, ['mode'], '第二批不重写旧批已应用的 fallback');
  gates[1].resolve(true);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await env.pushOps([{ op: 'set', path: ['mode'], value: 'off' }]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), true, '第二批回读确认后显示已保存');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '确认成功后回到置灰');
});

test('保存成功显示设置已保存；保存前/保存中不显示、编辑后清除；页脚恰一个状态行（design §2.3/§2.6）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  const statusNodes = (root) => findAllNodes(root, (node) => node.props?.role === 'status');
  let current = tree;
  assert.equal(statusNodes(current).length, 1, '页脚恰一个 role=status');
  assert.equal(statusNodes(current)[0].props.key, 'status', '状态行键稳定');
  assert.equal(flatText(statusNodes(current)[0]), '', '保存前不显示状态句');
  assert.equal(findByClass(current, 'dsafm_save').props.key, 'save', '保存按钮键稳定');
  selectOf(current, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), false, '保存前不显示已保存');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '有改动时保存可点');
  findByClass(current, 'dsafm_save').props.onClick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), false, '保存中不显示已保存');
  assert.equal(JSON.stringify(current).includes('card.saving'), true, '保存中显示进行态');
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), true, '核对通过后显示已保存');
  assert.equal(statusNodes(current).length, 1, '成功态仍恰一个状态行');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '成功后无改动，保存置灰');
  // 开合说明只是展示状态，不得清掉已保存说明。
  findAllByClass(current, 'dsafm_helpbtn')[0].props.onClick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), true, '开合说明不清除已保存说明');
  assert.equal(statusNodes(current).length, 1, '开合说明后仍恰一个状态行');
  // 再编辑：已保存事实针对旧草稿，立即清除。
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.saved'), false, '编辑后已保存说明清除');
  assert.equal(flatText(statusNodes(current)[0]), 'card.unsavedcard.leaveWarning', '状态行只剩未保存与离开提示');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '新草稿可保存');
});

test('混合回读事实只显示最靠前的一种：用户层不符优先，生效值不符与未恢复继承不叠加（ISS-561）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', mode: 'rules', reviewer: { timeoutMs: 95000 } },
      base: { fallback: 'ask', mode: 'rules' },
      user: { reviewer: { timeoutMs: 95000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(fieldOf(current, '"approve-for-me-ctl-reviewer-timeoutMs"'), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  selectOf(current, '"approve-for-me-ctl-mode"').props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  // 一批同时命中三类事实：fallback 用户层未落；mode 用户层已落但生效值仍旧；timeoutMs unset 未删除用户层键。
  await env.pushSnapshot((next) => {
    next.user.fallback = 'ask';
    next.user.mode = 'off';
    next.user.reviewer.timeoutMs = 95000;
    next.value.mode = 'rules';
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const status = findAllNodes(current, (node) => node.props?.role === 'status');
  assert.equal(status.length, 1, '混合事实仍只有一个状态行');
  const text = flatText(status[0]);
  assert.ok(text.includes('save.status.mismatch'), `用户层不符句在场：${text}`);
  assert.equal(text.includes('save.status.effectiveMismatch'), false, '生效值不符句不叠加（只显示最靠前的一种）');
  assert.equal(text.includes('save.status.unreset'), false, '未恢复继承句不叠加（只显示最靠前的一种）');
  // 规则 3：混合批没有可自动重核的票据（pendingVerify 为 null），不提供点了无效果的「重新读取」。
  assert.equal(findAllNodes(current, (node) => node.props?.key === 'reread').length, 0, '混合批不显示无票据的重新读取按钮');
});

test('save.status.* 中英字典与 requirements §6.4.2 第 512–514 行逐字一致', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const expected = {
    zh: {
      'save.status.saved': '设置已保存。',
      'save.status.unconfirmed': '保存请求已提交，尚未确认生效。请重新读取设置。',
      'save.status.mismatch': '读回的设置与修改不符：{field}。草稿已保留。',
      'save.status.effectiveMismatch': '{field} 已写入配置，但尚未生效。请重新读取。',
      'save.status.unreset': '{field} 仍有单独设置，尚未恢复继承。',
      'save.status.unresetNext': '请通过 DSH 配置移除此字段的覆盖。其他字段不需要改动。',
    },
    en: {
      'save.status.saved': 'Settings saved.',
      'save.status.unconfirmed': 'The save request was submitted, but the change has not been confirmed. Reload settings.',
      'save.status.mismatch': 'The saved value differs from your edit: {field}. Your draft has been kept.',
      'save.status.effectiveMismatch': '{field} was saved but is not yet in effect. Reload settings.',
      'save.status.unreset': '{field} still has a custom setting and is not inheriting its value.',
      'save.status.unresetNext': 'Remove this field’s override in DSH configuration. Leave other fields unchanged.',
    },
  };
  for (const lang of ['zh', 'en']) {
    for (const [key, value] of Object.entries(expected[lang])) {
      assert.equal(dicts[lang][key], value, `${lang} 的 ${key} 必须逐字取需求原文`);
    }
  }
});

test('mismatch 的 {field} 显示可见名称，不显示内部路径', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: { status: 'ready', value: { fallback: 'ask' }, base: {}, user: {}, revision: 1, writable: true },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root, marker) => findAllByClass(fieldOf(root, marker), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree, '"approve-for-me-ctl-fallback"').props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await env.pushSnapshot((next) => {
    next.user.fallback = 'ask';
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const status = findAllNodes(current, (node) => node.props?.role === 'status')[0];
  const text = flatText(status);
  const expected = `${dicts.zh['card.unsaved']}${dicts.zh['card.leaveWarning']}${dicts.zh['save.status.mismatch'].replace('{field}', dicts.zh['field.fallback'])}`;
  assert.equal(text, expected, '用户层不符句用字段可见名称填实');
  assert.equal(text.includes('{field}'), false, '占位符必须填实');
  assert.equal(text.includes('fallback'), false, '不显示内部路径');
});

test('定向复核：从未物化的派生字段缺席不卡死混合批——真实字段追上即整体成功（两路同一 helper）', async () => {
  // 混合批：set fallback（生效层曾物化、滞后）＋ set reviewer.timeoutMs（生效层从未物化
  // 的派生字段——保存前后快照 value 都无该路径）。旧实现自动重核对缺席一律判未追上：
  // fallback 追上后整批仍被派生字段卡死（重新读取永在）。修复后按参照快照定宽严：参照
  //（保存时）亦缺席＝派生字段不判——fallback 追上即整体成功。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    effectiveLag: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  const timeoutInput = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  timeoutInput(tree).props.onEdit('60');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '真实字段滞后：待复核在场');
  // 追上推送：fallback 生效层物化为 reject（派生字段依旧缺席——它是派生的，不因保存物化）。
  env.setEffectiveLag(false);
  await env.pushOps([{ op: 'set', path: ['fallback'], value: 'reject' }]);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const afterText = JSON.stringify(current);
  assert.equal(afterText.includes('save.reread'), false, '真实字段追上＋派生字段不判：待复核退出（不被缺席卡死）');
  assert.equal(afterText.includes('save.status.effectiveMismatch'), false, '失败说明清除');
});

test('定向复核：曾物化的字段首读即消失＝未追上（确认路径同判，不再无条件放过）', async () => {
  // 保存时快照 value 里在场的路径（reviewer.timeoutMs＝95000）在回读快照里消失（宿主
  // 回退/移除）：旧实现确认路径对生效层缺席一律不判——首读消失被误判成功。修复后与自动
  // 重核同判：参照在场＋现行缺席＝未追上，进待复核并点名该路径。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    effectiveLag: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', reviewer: { timeoutMs: 95000 } },
      base: {},
      user: { reviewer: { timeoutMs: 95000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  // 同批恢复默认：unset reviewer.timeoutMs——宿主删除两层键且 base 无继承值（value 层
  // 随即缺席，而保存时参照快照里它在场）。
  findByClass(fieldOf(current, '"approve-for-me-ctl-reviewer-timeoutMs"'), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.status.effectiveMismatch'), true, '生效层不符说明在场');
  assert.equal(text.includes('reviewer.timeoutMs'), true, '首读即消失的曾物化路径被点名（确认路径不再无条件放过）');
});

test('定向复核：保存时缺席→首读物化错误→重核又缺席＝未追上（观察面不因参照缺席而宽容）', async () => {
  // 路径在保存时快照缺席（按参照判会当作「从未物化的派生字段」）、
  // 首次回读物化为**错误值**（进待复核）、随后快照又把它删掉——确认时**见过**物化不符的
  // 路径记入观察面（effObservedPaths），重核对它恒按严格口径：曾物化而后缺席＝回退＝未
  // 追上，不得退回「从未物化」的宽容判定放行整批。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  const timeoutInput = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  timeoutInput(tree).props.onEdit('60');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  // 首读：用户层两路径已写、生效层 fallback 仍持旧值（不符）、reviewer.timeoutMs 物化为
  // 错误值 999999（保存时参照缺席——进观察面，不按派生字段放过）。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.fallback = 'reject';
    snapshot.user.reviewer = { timeoutMs: 60000 };
    snapshot.value.fallback = 'ask';
    snapshot.value.reviewer = { timeoutMs: 999999 };
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '首读物化错误：待复核在场');
  // 重核：fallback 追上、reviewer.timeoutMs 又消失（回退）——观察面严格口径＝未追上。
  await env.pushSnapshot((snapshot) => {
    snapshot.value.fallback = 'reject';
    delete snapshot.value.reviewer;
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.reread'), true, '曾物化后消失不判成功——重新读取仍在场（观察面严格口径）');
  assert.equal(text.includes('save.status.effectiveMismatch'), true, '失败说明保留');
});

test('定向复核·多轮：重核轮首次见到物化错误的路径并入观察面——再缺席同样判未追上', async () => {
  // 第四反例：effObservedPaths 只记首次不符项时，另一字段在**后续重核轮**才物化为错误
  // 值、再消失，会按「从未物化」放过。修复后观察面只增不减：每轮重核见到的不符路径
  // 并入票据，再缺席一律按严格口径。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  const timeoutInput = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  timeoutInput(tree).props.onEdit('60');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  // 首读：fallback 生效层滞后（不符）；reviewer.timeoutMs 生效层物化**正确**值（未进
  // 观察面）。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.fallback = 'reject';
    snapshot.user.reviewer = { timeoutMs: 60000 };
    snapshot.value.fallback = 'ask';
    snapshot.value.reviewer = { timeoutMs: 60000 };
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '首读：fallback 滞后，待复核在场');
  // 第二推：fallback 追上，但 reviewer.timeoutMs 物化为**错误值**（本轮首次见到）。
  await env.pushSnapshot((snapshot) => {
    snapshot.value.fallback = 'reject';
    snapshot.value.reviewer = { timeoutMs: 999999 };
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.reread'), true, '第二推：timeoutMs 物化错误，仍待复核');
  // 第三推：timeoutMs 又消失（回退）——观察面已并入该路径，按严格口径判未追上。
  await env.pushSnapshot((snapshot) => {
    delete snapshot.value.reviewer;
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.reread'), true, '重核轮见过的物化错误再缺席：未追上（观察面累加）');
  assert.equal(text.includes('save.status.effectiveMismatch'), true, '失败说明保留');
});

test('定向复核·第五反例：首读物化正确的路径后消失同样未追上（观察面记所有已物化路径）', async () => {
  // B 保存时缺席、复核期间首次物化为**正确**值（A 仍错→整批继续等待），下一推 B 消失而
  // A 追上——只累加不符项时 B 被当派生忽略、误确认整批成功。修复后观察面记所有已物化
  // 路径：B 再缺席＝回退＝未追上。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  const timeoutInput = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  timeoutInput(tree).props.onEdit('60');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  // 首读：fallback 滞后；B（timeoutMs）物化**正确**值 60000。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.fallback = 'reject';
    snapshot.user.reviewer = { timeoutMs: 60000 };
    snapshot.value.fallback = 'ask';
    snapshot.value.reviewer = { timeoutMs: 60000 };
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '首读：fallback 滞后，待复核在场');
  // 第二推：fallback 追上，B 消失（回退）。
  await env.pushSnapshot((snapshot) => {
    snapshot.value.fallback = 'reject';
    delete snapshot.value.reviewer;
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.reread'), true, '首读物化正确的 B 后消失：未追上（观察面记所有已物化路径）');
  assert.equal(text.includes('save.status.effectiveMismatch'), true, '失败说明保留');
});

test('定向复核·第六反例：用户层暂不符帧里首次物化的路径同样进观察面（观测先于用户层比对）', async () => {
  // 待复核期间外部写使 B 用户层暂不符、该帧 B 生效层首次物化；下一帧用户层恢复、B 生效
  // 值缺席、A 追上——若物化观测只在用户层相符分支里记录，B 被当从未物化而误清批。
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    mutateSilent: true,
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask' },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const fieldOf = (root, marker) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(marker));
  const selectOf = (root) => findAllByClass(fieldOf(root, '"approve-for-me-ctl-fallback"'), 'dsafm_input').find((node) => node.type === 'select');
  const timeoutInput = (root) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  selectOf(tree).props.onChange({ target: { value: 'reject' } });
  timeoutInput(tree).props.onEdit('60');
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  // 首读：A（fallback）滞后、B 生效层缺席——待复核。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.fallback = 'reject';
    snapshot.user.reviewer = { timeoutMs: 60000 };
    snapshot.value.fallback = 'ask';
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.status.effectiveMismatch'), true, '首读：A 滞后，待复核在场');
  // 第二推：外部写使 B 用户层暂不符（改成 30000）、B 生效层本帧**首次物化**；A 仍滞后。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.reviewer = { timeoutMs: 30000 };
    snapshot.value.reviewer = { timeoutMs: 60000 };
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('save.reread'), true, '第二推：B 用户层不符＋A 滞后，待复核继续');
  // 第三推：B 用户层恢复（60000）、B 生效值消失、A 追上——B 曾物化，按严格口径判未追上。
  await env.pushSnapshot((snapshot) => {
    snapshot.user.reviewer = { timeoutMs: 60000 };
    snapshot.value.fallback = 'reject';
    delete snapshot.value.reviewer;
  });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const text = JSON.stringify(current);
  assert.equal(text.includes('save.reread'), true, '用户层暂不符帧里首次物化的 B 后消失：未追上（观测先于用户层比对）');
});

test('审查视图首读状态（审查视图读取状态/requirements §7.3:788）：status=failed/partial 且无记录时不显示 0 条与空列表，成功空列表才显示', async () => {
  const client = loadClient();
  /** 以服务端 status 拉一次列表并返回渲染文本与中文词典（每次重置钩子与上一实例的副作用）。 */
  const renderList = async (status) => {
    resetHooks();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') {
          return {
            ok: true,
            value: {
              status,
              records: [],
              hasUnpersisted: false,
              ...(status === 'ok' ? {} : { reason: status === 'failed' ? 'read-failed' : 'corrupt-lines' }),
            },
          };
        }
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
    const zh = env.dictionaries[0].dicts.zh;
    const props = { t: (key) => zh[key] ?? key, ...view.options.inject() };
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return { text: JSON.stringify(render(view.component, props)), zh };
  };

  const failed = await renderList('failed');
  assert.ok(!failed.text.includes('共 0 条'), '读取失败不得显示「共 0 条」');
  assert.ok(!failed.text.includes(failed.zh['view.empty']), '读取失败不得显示空列表文案');
  assert.ok(failed.text.includes(failed.zh['view.readFailedEmpty']), '读取失败原因保留；无上次结果时明确显示读取失败，不冒充空列表');

  const partial = await renderList('partial');
  assert.ok(!partial.text.includes('共 0 条'), '部分可读不得显示「共 0 条」');
  assert.ok(!partial.text.includes(partial.zh['view.empty']), '部分可读不得声称已确认为空');
  assert.ok(partial.text.includes(partial.zh['view.partial']), '部分可读标注不完整');

  const empty = await renderList('ok');
  assert.ok(empty.text.includes('共 0 条'), '成功读到空列表才显示 0 条');
  assert.ok(empty.text.includes(empty.zh['view.empty']), '成功读到空列表显示空文案');
  assert.ok(!empty.text.includes(empty.zh['view.readFailedEmpty']), '成功空列表不得显示读取失败');
});

// ── W8：设置八组、§6.4 定稿文案与退役面 ─────────────────────────────────────

test('设置页恰四个折叠组，顺序与 requirements §6.1/design §2.1 一致且无退役组', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, ...card.options.inject() });
  const heads = findAllByClass(tree, 'dsafm_group_head');
  assert.deepEqual(
    heads.map((head) => head.props.children),
    ['group.core', 'group.safety', 'group.concurrency', 'group.records'],
    '四组顺序固定',
  );
  const serialized = JSON.stringify(tree);
  for (const retired of ['group.basic', 'group.scope', 'group.modelRules', 'group.privacy', 'group.manual', 'group.queue', 'group.language', 'group.evidence', 'group.reviewProtection', 'group.modelUsage', 'card.field.extraDirectories', 'field.reviewProtection', 'field.evidence', 'field.authorization', 'field.reviewer.toolTimeoutMs', 'field.reviewer.maxTokens', 'field.reviewer.temperature', 'field.reviewer.interpreterHints', 'field.ui.trace.maxRecords', 'field.ui.trace.maxBytes', 'field.ui.injectMaxBytes', 'field.ui.trace.legacyRow', 'field.ui.trace.turnSummary', 'field.ui.humanCardDuringReview', 'field.language.agent']) {
    assert.equal(serialized.includes(retired), false, `退役键/组不得回潮：${retired}`);
  }
  assert.equal(findAllByClass(tree, 'dsafm_group').length, 4, '恰四个折叠组');
});

test('设置页收起摘要（requirements §6.1）：四组各一行只读生效值摘要，草稿不改变摘要，不改保存计划', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: {
          mode: 'rules',
          reviewer: { model: 'zai/glm-5.3', allowShareReads: false },
          rules: { h2Mode: 'strict' },
          trigger: { subagents: 'review' },
          ui: { cardStyleDuringReview: 'compact', trace: { capture: 'summary', diskKeepSessions: 5 } },
          concurrency: { max: 2, perTask: 1 },
          language: { ui: 'auto' },
        },
        base: {},
        user: {},
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { active: true, blockedBy: null, takeover: { active: true, blocked: false, reason: null }, platform: 'win32', modelIssues: [] } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: { state: 'unknown', terminal: true } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts[lang];
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const groupOf = (root, id) => findAllByClass(root, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === `dsafm-group-${id}`);
    const summaryText = (root, id) => {
      const summary = findAllByClass(groupOf(root, id), 'dsafm_group_summary')[0];
      return summary === undefined ? null : flatText(summary);
    };
    const fill = (text, vars) => {
      let out = text;
      for (const [name, val] of Object.entries(vars)) out = out.replace(`{${name}}`, val);
      return out;
    };
    // 核心组：自动审批开启、模型、时限（默认 180 秒）。
    assert.equal(summaryText(tree, 'core'), fill(dicts['summary.core'], {
      on: dicts['summary.on'],
      model: 'zai/glm-5.3',
      limit: fill(dicts['summary.core.limit'], { n: '180' }),
    }), `${lang}：核心组摘要逐项填写生效值`);
    // 安全组：H2 严格、共享盘关闭、卡片简洁、子代理审查。
    assert.equal(summaryText(tree, 'safety'), fill(dicts['summary.safety'], {
      h2: dicts['summary.safety.h2Strict'],
      share: dicts['summary.off'],
      card: dicts['summary.safety.cardCompact'],
      subagent: dicts['summary.safety.subagentReview'],
    }), `${lang}：安全组摘要`);
    // 并发组：全局上限 2、同任务串行、规则 0 条、限速 0 条。
    assert.equal(summaryText(tree, 'concurrency'), fill(dicts['summary.concurrency'], {
      max: '2',
      task: dicts['summary.concurrency.serial'],
      rules: '0',
      limits: '0',
    }), `${lang}：并发组摘要`);
    // 记录组：跟随 DSH、摘要、保留 5。
    assert.equal(summaryText(tree, 'records'), fill(dicts['summary.records'], {
      lang: dicts['summary.records.langAuto'],
      capture: dicts['summary.records.captureSummary'],
      keep: '5',
    }), `${lang}：记录组摘要`);
    // 草稿改动不改变摘要（只读生效值）：把 mode 暂存为 off。
    const modeSelect = findAllByClass(tree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
    modeSelect.props.onChange({ target: { value: 'off' } });
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(summaryText(tree, 'core'), fill(dicts['summary.core'], {
      on: dicts['summary.on'],
      model: 'zai/glm-5.3',
      limit: fill(dicts['summary.core.limit'], { n: '180' }),
    }), `${lang}：草稿不改变核心摘要（仍读生效值）`);
    assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, `${lang}：草稿仍可保存`);
    // 展开组不产生额外摘要、不重复渲染。
    findByClass(groupOf(tree, 'safety'), 'dsafm_group_head').props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(findAllByClass(tree, 'dsafm_group_summary').length, 4, `${lang}：四组各恰一行摘要`);
    assert.equal(env.writes.length, 0, `${lang}：摘要与开合不写库`);
  }
});

test('设置页组详情在强制中文与英文下完整渲染：四组问号入口与记录组说明在场，不出现退役键名', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { language: { ui: lang } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { active: false, blockedBy: 'mode-off', modelIssues: [] } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: { state: 'unknown', terminal: true } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts[lang];
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const groupButtons = findAllByClass(tree, 'dsafm_helpbtn').filter((button) => String(button.props.className).includes('dsafm_group_help'));
    assert.equal(groupButtons.length, 4, `${lang}：四组各有一个问号入口`);
    for (const button of groupButtons) button.props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const groupOf = (id) => findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === `dsafm-group-${id}`);
    const records = groupOf('records');
    const recordsText = flatText(findByClass(records, 'dsafm_helpregion'));
    assert.ok(recordsText.includes(dicts['field.ui.trace.diskKeepSessions']), `${lang}：记录组字段名按当前语言显示`);
    assert.ok(recordsText.includes(dicts['help.ui.trace.diskKeepSessions']), `${lang}：记录组字段说明按当前语言显示`);
    const safety = groupOf('safety');
    const safetyText = flatText(findByClass(safety, 'dsafm_helpregion'));
    assert.ok(safetyText.includes(dicts['help.rules.h2Mode']), `${lang}：安全组包含 H2 说明`);
    assert.ok(safetyText.includes(dicts['help.trigger.presets']), `${lang}：安全组包含预设说明`);
    const coreText = flatText(findByClass(groupOf('core'), 'dsafm_helpregion'));
    assert.ok(coreText.includes(dicts['help.reviewer.model']), `${lang}：核心组包含模型选择说明`);
    for (const text of [recordsText, safetyText, coreText]) {
      assert.equal(text.includes('reviewer.temperature'), false, `${lang}：不显示退役字段键名`);
      assert.equal(text.includes('ui.trace.maxRecords'), false, `${lang}：不显示退役记录字段键名`);
    }
  }
});

test('设置页摘要取生效值与默认：默认配置逐项成句；配置受阻与首读失败时整页阻断，不渲染表单或保存入口', async () => {
  const setup = async ({ value = {}, getState, getStateFailure = false, mode = 'rules' } = {}) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode, ...value }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return getStateFailure ? { ok: false, error: 'failed' } : { ok: true, value: getState };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: { state: 'unknown', terminal: true } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    const groupOf = (id) => findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === `dsafm-group-${id}`);
    const summaryOf = (id) => {
      const summary = findAllByClass(groupOf(id), 'dsafm_group_summary')[0];
      return summary === undefined ? null : flatText(summary);
    };
    const hasText = (text) => flatText(tree).includes(text);
    return { dicts, summaryOf, groupOf, tree, card, props, hasText };
  };
  // 默认配置：四组摘要按默认生效值成句，不把缺失键显示成空白。
  let view = await setup({ getState: { takeover: { active: false, blocked: false, reason: null }, modelIssues: [] } });
  assert.ok(view.summaryOf('core').includes(view.dicts['summary.on']), '默认核心摘要显示开启');
  assert.ok(view.summaryOf('core').includes(view.dicts['summary.core.modelFollow']), '默认核心摘要显示跟随执行模型');
  assert.ok(view.summaryOf('core').includes('180'), '默认核心摘要显示线性默认时限 180 秒');
  assert.ok(view.summaryOf('safety').includes(view.dicts['summary.safety.h2Strict']), '默认安全摘要 H2 严格');
  assert.equal(view.summaryOf('safety').includes(view.dicts['summary.off']), true, '默认共享盘读取关闭');
  assert.ok(view.summaryOf('concurrency').includes('4'), '默认并发摘要全局上限 4');
  assert.ok(view.summaryOf('concurrency').includes(view.dicts['summary.concurrency.serial']), '默认并发摘要同任务串行');
  assert.equal(view.summaryOf('records').includes(view.dicts['option.unlimited']), true, '默认记录摘要保留会话不限');
  // 模式关闭：核心摘要显示关闭。
  view = await setup({ mode: 'off', getState: { takeover: { active: false, blocked: false, reason: null }, modelIssues: [] } });
  assert.ok(view.summaryOf('core').includes(view.dicts['summary.off']), '模式关闭时核心摘要显示关闭');
  // 配置里 enabled=false：核心组顶部显示只读句。
  view = await setup({ value: { enabled: false }, getState: { takeover: { active: false, blocked: false, reason: null }, modelIssues: [] } });
  assert.ok(view.hasText(view.dicts['summary.enabled.off']), '生效 enabled=false 时显示只读句');
  // 配置受阻（takeover blocked config-blocked）：整页阻断，不渲染四组/保存，只留接管状态短句、安装行与重新读取。
  view = await setup({ value: { concurrency: { max: 2 } }, getState: { active: false, blockedBy: 'config-blocked', takeover: { active: false, blocked: true, reason: 'config-blocked' }, modelIssues: [] } });
  assert.equal(findAllByClass(view.tree, 'dsafm_group').length, 0, '配置受阻时不渲染四组');
  assert.equal(findAllByClass(view.tree, 'dsafm_save').length, 0, '配置受阻时没有保存入口');
  assert.ok(view.hasText(view.dicts['configError.title']), '配置受阻时显示只读配置错误块标题');
  assert.ok(view.hasText(view.dicts['summary.takeover.blocked']), '配置受阻时显示插件配置无效短句');
  assert.ok(view.hasText(view.dicts['save.reread']), '配置受阻时保留重新读取');
  // getState.configError 带路径：显示只读配置错误块与恢复办法（configFix.concurrency.max）。
  view = await setup({ getState: { active: false, modelIssues: [], configError: 'concurrency.max must be at least 1' } });
  assert.equal(findAllByClass(view.tree, 'dsafm_group').length, 0, 'configError 时不渲染表单');
  assert.equal(findAllByClass(view.tree, 'dsafm_save').length, 0, 'configError 时没有保存入口');
  const configText = flatText(view.tree);
  assert.ok(configText.includes('concurrency.max'), '配置错误块列出字段路径');
  assert.ok(configText.includes(view.dicts['configFix.concurrency.max']), '配置错误块给出 concurrency.max 恢复办法');
  assert.equal(configText.includes('configError.other'), false, '已知路径不用通用句代替');
  // 首次 getState 失败：不渲染空表单，显示无法确认安装状态并提供重新读取。
  view = await setup({ getStateFailure: true });
  assert.equal(findAllByClass(view.tree, 'dsafm_group').length, 0, '首读失败时不渲染空表单');
  assert.ok(view.hasText(view.dicts['install.unknown']), '首读失败显示无法确认安装状态');
  assert.ok(view.hasText(view.dicts['save.reread']), '提供重新读取入口');
  // 旧服务端没有 takeover：表单照常渲染，四组摘要在场。
  view = await setup({ getState: { active: true, blockedBy: null, modelIssues: [] } });
  assert.equal(findAllByClass(view.tree, 'dsafm_group').length, 4, '旧服务端仍渲染四组');
  assert.ok(view.summaryOf('core').includes(view.dicts['summary.on']), '摘要按生效值显示');
});

test('设置页来源行：逐字段取 getState.configSources，null 或缺键写「来源未知」', async () => {
  const setup = async (configSources) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules' }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return { ok: true, value: { active: true, blockedBy: null, modelIssues: [], configSources } };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: { state: 'unknown', terminal: true } };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    return { dicts, tree };
  };
  const sourceOfField = (root, fieldId) => {
    const field = findAllByClass(root, 'dsafm_field').find((node) => node.props.id === `approve-for-me-field-${fieldId}`);
    assert.ok(field !== undefined, `字段 ${fieldId} 在场`);
    const line = findByClass(field, 'dsafm_f_source');
    assert.ok(line !== undefined, `字段 ${fieldId} 有来源行`);
    return flatText(line);
  };
  let view = await setup({ mode: 'user-setting' });
  assert.equal(sourceOfField(view.tree, 'mode'), '来源：用户设置', '已知字段来源按 configSources 显示');
  view = await setup({ 'reviewer.allowShareReads': 'host-config' });
  assert.equal(sourceOfField(view.tree, 'reviewer-allowShareReads'), '来源：DSH 配置', '逐字段取对应路径的来源');
  view = await setup(null);
  assert.equal(sourceOfField(view.tree, 'mode'), '来源：来源未知', 'configSources 为 null 时写来源未知');
  view = await setup({});
  assert.equal(sourceOfField(view.tree, 'mode'), '来源：来源未知', '缺该字段键时写来源未知');
});

/** 安装说明用例共用：按给定的 `approveForMe/getState` 结果挂设置卡（安装状态只经 `getState.install` 下发）。 */
function mountInstallCard(getStateValue = {}) {
  const client = loadClient();
  const env = makeCtx({
    call: async (endpoint) => (endpoint === 'approveForMe/getState' ? { ok: true, value: getStateValue } : { ok: true, value: {} }),
  });
  client.apply(env.ctx);
  return { env, card: env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config') };
}

test('设置页表单兄弟节点带稳定 key：组外提示增减不改变字段与分组身份（焦点错位缺陷的回归锁）', async () => {
  // 背景：.dsafm_form 的子节点里，组外提示（outsideNotices）只在首组收起时渲染。展开首组后它消失，
  // 其后兄弟整体前移一位——React 对无 key 的兄弟按位置复用 DOM 节点，被点的标题节点内容被换写成
  // 下一组标题，document.activeElement 跟着错位；收起后焦点掉到 body。
  // 本替身不做 React 协调，证明不了真浏览器的焦点行为；但能锁住修复的结构前提——.dsafm_form 的直接
  // 子节点中，凡不属于"数量可变的提示行"的都必须带稳定 key（八个分组、页脚，以及在场时的安装说明块），
  // 且 key 在同一次渲染内唯一；组外提示的 key 按字段命名。
  // 去掉 client.js 里任一固定兄弟的 key，本用例即红（变异验证过）。
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, ...card.options.inject() });
  const form = findAllByClass(tree, 'dsafm_form')[0];
  assert.ok(form, '设置表单应在场');
  // 组外提示（dsafm_out_*）是数量可变的兄弟；八个分组与页脚都排在它之后。
  // 默认态（无风险）组外提示本身可能为 0——本用例核的是"其后的兄弟都有 key"，与提示数无关。
  // 逐个核：字段外壳（dsafm_field）与分组（dsafm_group）必须带 key，且 key 与其 id/面板 id 一致。
  const fields = findAllByClass(tree, 'dsafm_field');
  const groups = findAllByClass(tree, 'dsafm_group');
  assert.equal(fields.length, 19, '字段外壳应 19 个');
  assert.equal(groups.length, 4, '分组应 4 个');
  for (const field of fields) {
    const id = String(field.props.id ?? '');
    assert.match(id, /^approve-for-me-field-(.+)$/u, `字段外壳应带 id（实得 ${JSON.stringify(id)}）`);
    assert.equal(field.props.key, `field:${RegExp.$1}`, `字段外壳 key 应为 field:<路径>（与 id 同源；实得 ${JSON.stringify(field.props.key)}）`);
  }
  for (const group of groups) {
    const head = findByClass(group, 'dsafm_group_head');
    const panel = findByClass(group, 'dsafm_group_panel');
    const panelId = String(head?.props?.['aria-controls'] ?? panel?.props?.id ?? '');
    assert.match(panelId, /^dsafm-group-(.+)$/u, `分组应带 aria-controls/id（实得 ${JSON.stringify(panelId)}）`);
    assert.equal(group.props.key, `group:${RegExp.$1}`, `分组 key 应为 group:<组 id>（实得 ${JSON.stringify(group.props.key)}）`);
  }
  // 唯一性：同一次渲染内 key 不得重复（重复 key 在 React 里按位置退化，等于没加）。
  const keys = [...fields, ...groups].map((node) => node.props.key);
  assert.equal(new Set(keys).size, keys.length, '字段与分组的 key 不得重复');
  // 不变量（与注释一致）：.dsafm_form 的每个直接子节点，除了"数量可变"的提示行（只读横幅、
  // 全局模型警告、组外提示），都必须带稳定 key——含安装说明块（单例：在场时就是固定节点）。
  // 可变提示自身的 key 另核：组外提示按「字段:级别:字段内序号」命名，
  // 别的字段的提示增减不会让这一条的 DOM 被顶替；全局警告与只读横幅没有可聚焦子节点，不要求 key。
  const audit = (label, form) => {
    const directChildren = form.props.children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
    const VARIABLE_PREFIXES = ['dsafm_readonly', 'dsafm_warn', 'dsafm_out_'];
    const fixed = [];
    const variable = [];
    for (const child of directChildren) {
      const cls = typeof child?.props?.className === 'string' ? child.props.className : '';
      assert.ok(cls.length > 0, `${label}：表单直接子节点应带 className（实得 ${JSON.stringify(child)}）`);
      (VARIABLE_PREFIXES.some((prefix) => cls.startsWith(prefix)) ? variable : fixed).push(child);
    }
    const classCounts = {};
    for (const child of fixed) classCounts[child.props.className] = (classCounts[child.props.className] ?? 0) + 1;
    for (const node of fixed) {
      assert.equal(typeof node.props.key, 'string', `${label}：表单直接子节点 ${node.props.className} 必须带字符串 key（实得 ${JSON.stringify(node.props.key)}）`);
      assert.ok(node.props.key.length > 0, `${label}：表单直接子节点 ${node.props.className} 的 key 不得为空串`);
    }
    // 固定兄弟的 key 与字段/分组 key 同处一个 key 空间，一并核唯一。
    const allKeys = fixed.map((node) => node.props.key);
    assert.equal(new Set(allKeys).size, allKeys.length, `${label}：表单全部固定子节点的 key 不得重复`);
    // 组外提示：key 形态固定，且不与固定兄弟冲突。
    for (const node of variable.filter((entry) => String(entry.props.className).startsWith('dsafm_out_'))) {
      assert.match(String(node.props.key), /^notice:[\w.-]+:\w+:\d+$/u, `${label}：组外提示 key 应为 notice:<字段>:<级别>:<字段内序号>（实得 ${JSON.stringify(node.props.key)}）`);
      assert.equal(allKeys.includes(node.props.key), false, `${label}：组外提示的 key 不得与固定兄弟冲突：${node.props.key}`);
    }
    return { fixed, variable, classCounts };
  };
  const quiet = audit('默认态', form);
  assert.deepEqual(
    quiet.classCounts,
    { dsafm_group: 4, dsafm_footer: 1 },
    '默认态固定兄弟的类别与数量：四分组、页脚',
  );
  const quietCore = findAllByClass(form, 'dsafm_group').find((group) => JSON.stringify(group).includes('dsafm-group-core'));
  assert.equal(findAllByClass(quietCore, 'dsafm_datause').length, 0, '资料使用说明不再常驻模型行下');
  assert.equal(findAllByClass(quietCore, 'dsafm_datause_help').length, 1, '资料使用说明保留模型行问号入口');
  assert.equal(quiet.fixed.find((node) => node.props.className === 'dsafm_footer')?.props.key, 'footer', '页脚 key');
  // 安装说明在场时（本地文件服务不可用）：安装块是固定兄弟、必须带 key，且不与页脚等冲突；
  // 文件服务提示行在安装块内部，不另起固定兄弟。
  resetHooks();
  const fsDown = mountInstallCard({ install: { status: 'complete', fileService: { status: 'unavailable', code: 'FS_UNAVAILABLE' } } });
  const withFsDown = await expandCard(fsDown.card.component, { t: (key) => key, scope: fsDown.env.scope, ...fsDown.card.options.inject() });
  const fsDownForm = findAllByClass(withFsDown, 'dsafm_form')[0];
  assert.ok(fsDownForm, '文件服务不可用态设置表单应在场');
  const fsDownAudit = audit('文件服务不可用态', fsDownForm);
  const fsNotice = fsDownAudit.fixed.find((node) => String(node.props.className).includes('dsafm_install_notice'));
  assert.ok(fsNotice, '文件服务不可用态应渲染安装说明块，且归固定兄弟');
  assert.equal(fsNotice.props.key, 'install', '安装说明块 key 应为 install');
  assert.deepEqual(
    fsDownAudit.fixed.filter((node) => String(node.props.className).includes('dsafm_install_notice')).map((node) => node.props.key),
    ['install'],
    '文件服务提示行与安装状态块同在一个安装说明块内，不另起固定兄弟',
  );
  assert.equal(
    new Set(fsDownAudit.fixed.map((node) => node.props.key)).size,
    fsDownAudit.fixed.length,
    '文件服务不可用态全部固定子节点 key 唯一',
  );
  // 安装失败态：同一返回点、同一个 key，只有提示文字、没有可聚焦子节点——
  // 此前没有回归锁（去掉它的 key 全绿）。
  resetHooks();
  const broken = mountInstallCard({ install: { status: 'failed', reason: 'host guard failed' } });
  const withBroken = await expandCard(broken.card.component, { t: (key) => key, scope: broken.env.scope, ...broken.card.options.inject() });
  const brokenForm = findAllByClass(withBroken, 'dsafm_form')[0];
  assert.ok(brokenForm, '安装失败态设置表单应在场');
  const brokenAudit = audit('安装失败态', brokenForm);
  const brokenNotice = brokenAudit.fixed.find((node) => String(node.props.className).includes('dsafm_install_notice'));
  assert.ok(brokenNotice, '安装失败态应渲染安装说明块，且归固定兄弟');
  assert.equal(brokenNotice.props.key, 'install', '安装失败态的安装说明块 key 应为 install');
  assert.equal(findAllNodes(brokenNotice, (node) => node.type === 'button')[0], undefined, '该态没有按钮——它需要 key 是因为它与全局警告相邻，不是因为有可聚焦子节点');
});

test('requirements §6.4 总表定稿文案逐项落库（中英，动态占位符只换名字）', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  const row = (key) => copyRowOf('6.4', new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u'));
  const plain = (text) => text.replace(/\*\*/gu, '');
  let r = row('默认模型空白项');
  assert.equal(zh['card.unset'], plain(r.zh[0]), 'zh card.unset 取总表「默认模型空白项」');
  assert.equal(en['card.unset'], plain(r.en[0]), 'en card.unset 取总表「默认模型空白项」');
  r = row('选模处资料说明');
  assert.equal(zh['datause.recommend'] + zh['datause.body'], plain(r.zh[0]), 'zh 选模处资料说明两句');
  assert.equal(`${en['datause.recommend']} ${en['datause.body']}`, plain(r.en[0]), 'en 选模处资料说明两句');
  r = row('子代理开关名称与说明');
  assert.equal(zh['field.trigger.subagents'], plain(r.zh[0]), 'zh 子代理开关名称');
  assert.equal(zh['hint.trigger.subagents'], r.zh[1], 'zh 子代理开关说明');
  assert.equal(en['field.trigger.subagents'], plain(r.en[0]), 'en 子代理开关名称');
  assert.equal(en['hint.trigger.subagents'], r.en[1], 'en 子代理开关说明');
  r = row('H2 两档名称');
  assert.equal(zh['option.rules.h2Mode.strict'], r.zh[0], 'zh H2 严格档');
  assert.equal(zh['option.rules.h2Mode.recurse-and-autovar'], r.zh[1], 'zh H2 实验档');
  assert.equal(en['option.rules.h2Mode.strict'], r.en[0], 'en H2 严格档');
  assert.equal(en['option.rules.h2Mode.recurse-and-autovar'], r.en[1], 'en H2 实验档');
  r = row('共享盘读取说明');
  assert.equal(zh['field.reviewer.allowShareReads'], plain(r.zh[0]), 'zh 共享盘开关名称');
  assert.equal(zh['hint.reviewer.allowShareReads'], r.zh[1], 'zh 共享盘开关说明');
  assert.equal(en['field.reviewer.allowShareReads'], plain(r.en[0]), 'en 共享盘开关名称');
  assert.equal(en['hint.reviewer.allowShareReads'], r.en[1], 'en 共享盘开关说明');
  r = row('同任务并发实验风险提醒');
  assert.equal(zh['risk.taskConcurrency.title'], plain(r.zh[0]), 'zh 并发风险标题');
  assert.equal(zh['risk.taskConcurrency.order'], plain(r.zh[1]).replace(/^- /u, ''), 'zh 并发风险第一句');
  assert.equal(zh['risk.taskConcurrency.duplicate'], plain(r.zh[2]).replace(/^- /u, ''), 'zh 并发风险第二句');
  assert.equal(en['risk.taskConcurrency.title'], plain(r.en[0]), 'en 并发风险标题');
  assert.equal(en['risk.taskConcurrency.order'], plain(r.en[1]).replace(/^- /u, ''), 'en 并发风险第一句');
  assert.equal(en['risk.taskConcurrency.duplicate'], plain(r.en[2]).replace(/^- /u, ''), 'en 并发风险第二句');
  r = row('审批卡状态条（审查中 / 排队中 / 转人工）');
  assert.deepEqual([zh['cardline.reviewing'], zh['cardline.queued'], zh['cardline.handoff']], r.zh, 'zh 审批卡状态条三句');
  assert.deepEqual([en['cardline.reviewing'], en['cardline.queued'], en['cardline.handoff']], r.en, 'en 审批卡状态条三句');
  r = row('审批卡抢答展开按钮');
  assert.equal(zh['dock.takeover'], plain(r.zh[0]), 'zh 抢答展开按钮');
  assert.equal(en['dock.takeover'], plain(r.en[0]), 'en 抢答展开按钮');
  r = row('审查记录筛选胶囊');
  assert.deepEqual([zh['view.filter.all'], zh['view.filter.denied'], zh['view.filter.human']], r.zh[0].split(' / '), 'zh 筛选胶囊三枚');
  assert.deepEqual([en['view.filter.all'], en['view.filter.denied'], en['view.filter.human']], r.en[0].split(' / '), 'en 筛选胶囊三枚');
  r = row('审查记录结果徽章');
  assert.deepEqual([zh['badge.allow'], zh['badge.modelDeny'], zh['badge.rule'], zh['badge.failed'], zh['badge.humanAllow'], zh['badge.humanDeny'], zh['badge.cancelled']], r.zh[0].split(' / '), 'zh 结果徽章七枚');
  assert.deepEqual([en['badge.allow'], en['badge.modelDeny'], en['badge.rule'], en['badge.failed'], en['badge.humanAllow'], en['badge.humanDeny'], en['badge.cancelled']], r.en[0].split(' / '), 'en 结果徽章七枚');
  r = row('上游限流提示（429 重试后仍受限）');
  assert.equal(zh['cardstate.waiting.providerRateLimited'], plain(r.zh[0]), 'zh 上游限流提示');
  assert.equal(en['cardstate.waiting.providerRateLimited'], plain(r.en[0]), 'en 上游限流提示');
  // 动态占位符名称与定稿句一致。
  for (const [key, srcZh, srcEn] of [
    ['cardline.reviewing', zh['cardline.reviewing'], zh['cardline.reviewing']],
    ['cardstate.waiting.providerRateLimited', zh['cardstate.waiting.providerRateLimited'], en['cardstate.waiting.providerRateLimited']],
  ]) {
    assert.deepEqual(placeholdersOf(srcZh), placeholdersOf(srcEn), `${key} 占位符一致`);
  }
});

test('记录视图的链接标签来源：合并项中文取需求负责人的决定原文、英文是实现方译文，旧记录的文件分类标签是设计建议句', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  // 这几句都不在需求 §6.4 的定稿文案里（design §4.3、15.1 第 17 项），所以不列入上一条用例：
  // - 合并项的中文是需求负责人 2026-12-06 决定的原文，需求“跳过原因”一行尚待据此改写；
  // - 合并项的英文由实现方给出，待需求负责人定稿；
  // - 旧记录的文件分类标签只用于 alpha.6 及更早版本的记录，两语都是设计的建议句，待定稿。
  // 定稿改词时同步这里的期望文字；标签实际显示成什么由“跳过的链接”三个用例核对。
  assert.equal(zh['invest.skip.symlinksSkipped'], '跳过的链接（未检查目标）', '合并项中文：需求负责人决定的原文');
  assert.equal(en['invest.skip.symlinksSkipped'], 'Skipped links (targets not checked)', '合并项英文：实现方译文，待需求负责人定稿');
  assert.equal(zh['invest.skip.symlinkFilesSkipped'], '未跟随的链接文件', '旧记录文件分类中文：设计建议句，待定稿');
  assert.equal(en['invest.skip.symlinkFilesSkipped'], 'Linked files not followed', '旧记录文件分类英文：设计建议句，待定稿');
});

test('requirements §6.2 新增键中英成对且退役键零残留', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  const added = [
    'group.core', 'group.safety', 'group.concurrency', 'group.records',
    'summary.core', 'summary.safety', 'summary.concurrency', 'summary.records', 'summary.enabled.off',
    'field.mode', 'field.rules.h2Mode', 'option.rules.h2Mode.strict', 'option.rules.h2Mode.recurse-and-autovar',
    'field.ui.cardStyleDuringReview', 'option.ui.cardStyleDuringReview.compact', 'option.ui.cardStyleDuringReview.expanded',
    'field.concurrency.perTask', 'field.concurrency.perTaskCount', 'field.language.ui', 'field.ui.trace.diskKeepSessions', 'field.ui.trace.ownView',
    'option.unlimited', 'option.safety.advanced', 'option.concurrency.modelRules', 'option.concurrency.rateLimits',
    'tag.experimental', 'tag.subagent', 'hint.timeoutZero',
    'configFix.concurrency.max', 'configFix.concurrency.models.max',
    'card.save', 'card.clearUnlimited', 'action.copy', 'action.copied',
    'validate.positiveInt', 'validate.seconds', 'validate.unlimited', 'validate.rowMaxRequired',
    'view.filter.all', 'view.filter.denied', 'view.filter.human',
    'badge.allow', 'badge.modelDeny', 'badge.rule', 'badge.failed', 'badge.humanAllow', 'badge.humanDeny', 'badge.cancelled',
    'cardline.reviewing', 'cardline.queued', 'cardline.handoff',
    'dock.takeover', 'cardstate.waiting.providerRateLimited',
    'composer.restoreDefault', 'effort.default',
  ];
  for (const key of added) {
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh 应有非空键 ${key}`);
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en 应有非空键 ${key}`);
  }
  const retired = [
    'view.retention', 'view.approvalEnded', 'view.stillAnswerable', 'detail.stage',
    'group.basic', 'group.basic.hint', 'group.scope', 'group.scope.hint', 'group.modelRules', 'group.modelRules.hint',
    'group.privacy', 'group.privacy.hint', 'group.manual', 'group.manual.hint', 'group.queue', 'group.queue.hint', 'group.language', 'group.language.hint',
    'card.resetAll', 'card.section.trigger', 'card.section.model', 'card.section.advanced',
    'countdown.review', 'countdown.seconds', 'cardstate.reviewingQueued', 'cardstate.reviewingAssembling', 'cardstate.waiting',
    'composer.followGlobal', 'composer.followGlobalShort', 'shareReads.driveTypesUnavailable', 'risk.disk.none', 'risk.disk.afterSave',
  ];
  for (const key of retired) {
    assert.equal(zh[key], undefined, `zh 退役键不得存在：${key}`);
    assert.equal(en[key], undefined, `en 退役键不得存在：${key}`);
  }
  assert.equal(Object.keys(zh).sort().length, Object.keys(en).sort().length, 'zh 与 en 键数相等');
});

test('设置页字段字典齐备：新 FIELDS 字段的 field/hint/help 中英成对，旧字段键零残留', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  // 新设计 FIELDS 的配置路径（普通行 + 专用控件）。
  const paths = [
    'mode', 'fallback', 'reviewer.timeoutMs', 'rules.h2Mode', 'reviewer.allowShareReads', 'ui.cardStyleDuringReview', 'trigger.subagents',
    'allowEscalationTo', 'concurrency.max', 'language.ui', 'ui.inject', 'ui.trace.capture', 'ui.trace.diskKeepSessions', 'ui.trace.ownView',
    'reviewer.model', 'trigger.presets', 'reviewer.parentModelRules', 'concurrency.models', 'concurrency.perTask',
  ];
  for (const path of paths) {
    assert.ok(typeof zh[`hint.${path}`] === 'string' && zh[`hint.${path}`].length > 0, `zh hint.${path} 应在场`);
    assert.ok(typeof en[`hint.${path}`] === 'string' && en[`hint.${path}`].length > 0, `en hint.${path} 应在场`);
    assert.ok(typeof zh[`help.${path}`] === 'string' && zh[`help.${path}`].length > 0, `zh help.${path} 应在场`);
    assert.ok(typeof en[`help.${path}`] === 'string' && en[`help.${path}`].length > 0, `en help.${path} 应在场`);
  }
  const retiredFields = ['trigger.unknown', 'trigger.auditEverySkip', 'unknownSubject',
    'ui.humanCardDuringReview', 'human.timeoutMs', 'human.timeoutFrom', 'concurrency.perSession', 'concurrency.queueMax',
    'concurrency.queueTimeoutMs', 'concurrency.queueCountsTowardReview', 'ui.trace.turnSummary', 'ui.trace.legacyRow', 'ui.trace.maxRecords',
    'ui.trace.maxBytes', 'ui.injectMaxBytes', 'language.agent', 'language.prompt', 'reviewer.maxTokens', 'reviewer.temperature',
    'reviewer.interpreterHints', 'reviewer.reusePastAnalyses'];
  for (const path of retiredFields) {
    for (const prefix of ['field.', 'hint.', 'help.']) {
      assert.equal(zh[`${prefix}${path}`], undefined, `zh 退役键不得存在：${prefix}${path}`);
      assert.equal(en[`${prefix}${path}`], undefined, `en 退役键不得存在：${prefix}${path}`);
    }
  }
  // 关键新标签逐字。
  assert.equal(zh['field.mode'], '启用自动审批');
  assert.equal(zh['field.reviewer.timeoutMs'], '单次审查时限（秒）');
  assert.equal(zh['field.language.ui'], '界面与理由语言');
  assert.equal(zh['field.ui.trace.diskKeepSessions'], '保留已结束会话数');
  assert.equal(zh['field.ui.trace.ownView'], '显示审查记录页');
  assert.equal(en['field.mode'], 'Enable auto approval');
  assert.equal(en['field.reviewer.timeoutMs'], 'Review time limit (seconds)');
  assert.equal(en['field.language.ui'], 'UI and rationale language');
  assert.equal(en['field.ui.trace.diskKeepSessions'], 'Finished sessions to keep');
  assert.equal(en['field.ui.trace.ownView'], 'Show review records tab');
});
test('磁盘保留按新语义：diskKeepSessions 留空显示「不限」且提示留空不自动删除；diskMaxBytes 不进页面、无双零风险句', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { ui: { trace: { diskKeepSessions: '', diskMaxBytes: 0 } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  assert.equal(dicts.zh['hint.ui.trace.diskKeepSessions'], '留空表示不自动删除。');
  assert.equal(dicts.en['hint.ui.trace.diskKeepSessions'], 'Leave blank for no automatic deletion.');
  assert.equal(dicts.zh['option.unlimited'], '不限');
  assert.equal(dicts.en['option.unlimited'], 'Unlimited');
  assert.equal(dicts.zh['help.ui.trace.diskKeepSessions'].includes('不保留'), false, '帮助不写不保留');
  assert.equal(dicts.zh['help.ui.trace.diskKeepSessions'].includes('不设上限'), false, '帮助不写不设上限');
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  for (const lang of ['zh', 'en']) {
    hookIndex = 0;
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    const text = JSON.stringify(tree);
    assert.equal(text.includes('risk.disk.none'), false, '不再显示双零磁盘风险句');
    const keep = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-ui-trace-diskKeepSessions')[0];
    assert.ok(keep, '保留已结束会话数字段在场');
    assert.equal(keep.props.text, '', '留空按不限显示');
    assert.equal(keep.props.placeholder, dicts[lang]['option.unlimited'], '占位显示「不限」');
    assert.equal(keep.props.hint, dicts[lang]['hint.ui.trace.diskKeepSessions'], '常驻提示为留空不自动删除');
    assert.equal(findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-ui-trace-diskMaxBytes').length, 0, 'diskMaxBytes 不在页面');
    assert.equal(text.includes('ui.trace.diskMaxBytes'), false, '页面无 diskMaxBytes 键');
  }
});

test('设置风险提示逐字取 §6.4 新键：全文采集与扩大接管分行显示、风险图标与字段/组外切换定位（中英）', async () => {
  assert.ok(SOURCE.includes('.dsafm_f_warn.dsafm_riskline{'), '字段内风险行有独立样式');
  assert.ok(SOURCE.includes('border-left:3px solid var(--dsw-alias-state-warn-secondary)'), '风险行有侧边强调线');
  assert.ok(SOURCE.includes('background:var(--dsw-alias-state-warn-tertiary)'), '风险行有随主题调整的淡色背景');
  assert.ok(SOURCE.includes('.dsafm_out_risk{'), '组外风险有独立样式');
  assert.ok(SOURCE.includes('.dsafm_out_fault{'), '组外故障有独立样式而非错误样式');
  assert.match(SOURCE, /\.dsafm_locate\{[^}]*min-height:24px;min-width:24px/u);
  const mount = async (lang, value) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value, base: { mode: 'rules' }, user: value, revision: 1, writable: true },
      call: async (endpoint) => ({ ok: true, value: endpoint.endsWith('presetCatalog') ? { presets: [{ id: 'extra', label: 'extra' }] } : {} }),
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    return { tree, dicts: dicts[lang], card, props };
  };
  const fieldOfId = (root, id) => findAllByClass(root, 'dsafm_field')
    .find((field) => JSON.stringify(field).includes(`"${id}"`));
  const renderWith = (view) => {
    hookIndex = 0;
    return render(view.card.component, view.props);
  };
  for (const lang of ['zh', 'en']) {
    // 当前全文记录：状态短语与共同后果是两个分行文本，组外风险带「查看记录设置」定位。
    let view = await mount(lang, { mode: 'off', ui: { trace: { capture: 'full' } } });
    let notice = findAllByClass(view.tree, 'dsafm_out_risk').find((node) => flatText(node).includes(view.dicts['risk.capture.current']));
    assert.ok(notice, `${lang} 当前全文记录风险在记录组收起时于组外可见`);
    assert.equal(findAllNodes(notice, (node) => node.type === primitivesStub.IconWarningTriangleOutlineRegular).length, 1, `${lang} 风险使用黄色警示三角图标`);
    const runningParts = findAllByClass(notice, 'dsafm_riskpart').map((part) => flatText(part));
    assert.deepEqual(runningParts, [view.dicts['risk.capture.current'], view.dicts['risk.capture.risk']], `${lang} 当前全文记录的两句分行逐字显示`);
    assert.equal(flatText(findByClass(notice, 'dsafm_locate')), view.dicts['risk.records.view'], `${lang} 记录风险定位按钮原文`);
    // 展开记录组后风险移到字段旁，仍有风险样式与图标，且组外不重复。
    const recordsGroup = findAllByClass(view.tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-records');
    findByClass(recordsGroup, 'dsafm_group_head').props.onClick();
    let tree = renderWith(view);
    const captureField = fieldOfId(tree, 'approve-for-me-ctl-ui-trace-capture');
    const fieldWarn = findAllByClass(captureField, 'dsafm_f_warn')[0];
    assert.ok(fieldWarn && String(fieldWarn.props.className).includes('dsafm_riskline'), `${lang} 字段旁风险行沿用风险样式`);
    assert.equal(findAllNodes(fieldWarn, (node) => node.type === primitivesStub.IconWarningTriangleOutlineRegular).length, 1, `${lang} 字段旁风险行带警示图标`);
    assert.equal(findAllByClass(tree, 'dsafm_out_risk').some((node) => flatText(node).includes(view.dicts['risk.capture.current'])), false, `${lang} 展开后组外不重复当前全文记录风险`);
    // 保存后改为全文：显示「保存后将开始保存全文记录。」与共同后果。
    view = await mount(lang, { mode: 'off', ui: { trace: { capture: 'summary' } } });
    const captureSelect = findAllByClass(fieldOfId(view.tree, 'approve-for-me-ctl-ui-trace-capture'), 'dsafm_input').find((node) => node.type === 'select');
    captureSelect.props.onChange({ target: { value: 'full' } });
    await tick();
    tree = renderWith(view);
    notice = findAllByClass(tree, 'dsafm_out_risk').find((node) => flatText(node).includes(view.dicts['risk.capture.full']));
    assert.ok(notice, `${lang} 保存后将开始全文记录的风险可见`);
    assert.deepEqual(findAllByClass(notice, 'dsafm_riskpart').map((part) => flatText(part)), [view.dicts['risk.capture.full'], view.dicts['risk.capture.risk']], `${lang} 保存后全文记录的两句分行逐字显示`);
    // 保存后扩大接管范围：核心组默认展开，风险行挂在模式字段旁；收起核心组后显示在组外并带定位。
    view = await mount(lang, { mode: 'off', ui: { trace: { capture: 'summary' } } });
    const modeSelect = findAllByClass(fieldOfId(view.tree, 'approve-for-me-ctl-mode'), 'dsafm_input').find((node) => node.type === 'select');
    modeSelect.props.onChange({ target: { value: 'rules' } });
    await tick();
    tree = renderWith(view);
    const modeField = fieldOfId(tree, 'approve-for-me-ctl-mode');
    assert.ok(findAllByClass(modeField, 'dsafm_f_warn').some((node) => flatText(node).includes(view.dicts['risk.takeover.expanded'])), `${lang} 保存后扩大接管范围的风险在模式字段旁可见`);
    findByClass(findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-core'), 'dsafm_group_head').props.onClick();
    tree = renderWith(view);
    notice = findAllByClass(tree, 'dsafm_out_risk').find((node) => flatText(node).includes(view.dicts['risk.takeover.expanded']));
    assert.ok(notice, `${lang} 收起核心组后扩大接管风险在组外可见`);
    assert.equal(flatText(findByClass(notice, 'dsafm_locate')), view.dicts['summary.takeover.scope'], `${lang} 接管风险带查看接管范围定位`);
    findByClass(findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-core'), 'dsafm_group_head').props.onClick();
    tree = renderWith(view);
    // 无关时限错误不能抹掉接管风险。
    const expanded = () => JSON.stringify(renderWith(view)).includes(view.dicts['risk.takeover.expanded']);
    findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)[0].props.onEdit('-1');
    assert.ok(expanded(), '无关时限错误不能抹掉接管风险');
    // 清除 off 后继承 rules：仍显示扩大接管风险。
    modeSelect.props.onChange({ target: { value: '' } });
    assert.ok(expanded(), '清除 off 后继承 rules');
    // 仍关闭接管时新增预设不会扩大范围。
    view = await mount(lang, { mode: 'off', trigger: { presets: [] } });
    findByClass(view.tree, 'dsafm_picker').props.onClick();
    const picker = fieldOfId(renderWith(view), 'approve-for-me-ctl-trigger-presets');
    findAllNodes(picker, (node) => node.props?.type === 'checkbox')[0].props.onChange();
    assert.equal(expanded(), false, '仍关闭接管时新增预设不会扩大范围');
  }
});

test('同页恢复：按 effect 依赖重读目录，轮询更新占用且不覆盖未保存设置', async () => {
  const originalEffect = reactStub.useEffect;
  const interval = globalThis.setInterval;
  const cancel = globalThis.clearInterval;
  try {
    for (const entry of ['composer', 'reread']) {
      resetHooks();
      const effects = [];
      let cursor = 0;
      reactStub.useEffect = (fn, deps) => {
        const index = cursor++;
        const previous = effects[index];
        if (deps && previous?.deps?.length === deps.length && deps.every((v, i) => Object.is(v, previous.deps[i]))) return;
        previous?.cleanup?.();
        effects[index] = { deps, cleanup: fn() };
      };
      const timers = new Set();
      globalThis.setInterval = (fn, delay) => { if (delay === 10000) timers.add(fn); return fn; };
      globalThis.clearInterval = (fn) => timers.delete(fn);
      let invalid = true;
      let occupied = 2;
      let catalogReads = 0;
      const env = makeCtx({ currentSession: 's1', snapshot: { status: 'ready', value: { mode: 'rules' }, base: {}, user: {}, revision: 1, writable: true },
        call: async (name) => {
          if (name === 'approveForMe/getState') return { ok: true, value: {
            ...getStateResult({ active: !invalid, blockedBy: invalid ? 'config-blocked' : null }),
            takeover: { active: !invalid, blocked: invalid },
            install: invalid ? { status: 'failed', reason: 'config-invalid', detail: 'PRIVATE MESSAGE' } : { status: 'complete' },
            triggerPresets: null, savedAutoListed: invalid, concurrency: { unconfirmedStreams: occupied },
          } };
          if (name === 'approveForMe/modelCatalog' && !invalid) {
            catalogReads++;
            return { ok: true, value: { providers: [{ id: 'p', models: [{ id: 'restored' }] }] } };
          }
          return { ok: false };
        },
      });
      loadClient().apply(env.ctx);
      const composer = entry === 'composer';
      const slot = env.registrations.find((item) => item.options.name === (composer ? 'conversation.input.left' : 'plugins.bundle.config'));
      const props = { t: (key) => env.dictionaries[0].dicts.en[key] ?? key, scope: env.scope, ...slot.options.inject() };
      const draw = () => { cursor = 0; return render(slot.component, props); };
      const settle = async () => { draw(); await tick(); draw(); await tick(); return draw(); };
      const poll = () => { assert.ok(timers.size); for (const fn of timers) fn(); };
      let tree = await settle();
      if (!composer) {
        const warning = findByClass(tree, 'dsafm_auto_notice');
        assert.match(flatText(warning), /trigger\.presets/u);
        assert.match(flatText(warning), /cannot change it here/u);
        assert.equal(findAllNodes(warning, (node) => node.type === 'button').length, 0);
        assert.doesNotMatch(flatText(tree), /PRIVATE MESSAGE|No reason provided/u);
        assert.ok(findByClass(tree, 'dsafm_health'));
      }
      invalid = false;
      if (entry === 'reread') findAllNodes(tree, (node) => node.type === 'button')[0].props.onClick();
      else poll();
      tree = await settle();
      assert.equal(catalogReads, 1, entry);
      if (composer) {
        const menu = findNode(tree, primitivesStub.Menu);
        assert.equal(menu.props.anchor.props.disabled, false);
        assert.ok(menu.props.items.some((item) => item.id === 'p/restored'));
      } else {
        const mode = (view) => findAllByClass(view, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
        mode(tree).props.onChange({ target: { value: 'off' } });
        assert.ok(findByClass(tree, 'dsafm_health'));
        occupied = 0;
        await env.pushSnapshot(() => {});
        tree = await settle();
        assert.equal(findAllByClass(tree, 'dsafm_health').length, 0);
        assert.equal(mode(tree).props.value, 'off');
        assert.equal(catalogReads, 1);
      }
      for (const effect of effects) effect.cleanup?.();
    }
  } finally {
    reactStub.useEffect = originalEffect;
    globalThis.setInterval = interval;
    globalThis.clearInterval = cancel;
    resetHooks();
  }
});

test('配置整体无效：设置页显示只读配置错误块与恢复办法、健康行与接管短句，不渲染四组表单或保存入口', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules' }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: { takeover: { active: false, blocked: true, reason: 'config-blocked' }, install: { status: 'failed', reason: 'config-invalid', detail: 'concurrency.models[1].max' }, concurrency: { unconfirmedStreams: 3, routeSuspended: [{ provider: 'p', model: 'stuck', unconfirmedOutstanding: 3 }], streamSuspendThreshold: 2, globalReserved: 1 } } }
        : { ok: true, value: {} }),
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    assert.equal(findAllByClass(tree, 'dsafm_group').length, 0, `${lang} 不渲染四组表单与组摘要`);
    assert.equal(findAllByClass(tree, 'dsafm_auto_notice').length, 0, `${lang} 不渲染 auto 警示`);
    assert.equal(findAllByClass(tree, 'dsafm_save').length, 0, `${lang} 没有保存按钮`);
    const block = findByClass(tree, 'dsafm_config_error');
    assert.ok(block, `${lang} 显示只读配置错误块`);
    assert.equal(block.props.role, 'alert', `${lang} 错误块为 alert`);
    const text = flatText(block);
    assert.ok(text.includes(dicts[lang]['configError.title']), `${lang} 显示配置错误标题`);
    assert.ok(text.includes('concurrency.models[1].max'), `${lang} 列出字段路径`);
    assert.ok(text.includes(dicts[lang]['configFix.concurrency.models.max']), `${lang} 给出模型限速行恢复办法`);
    assert.equal(text.includes(dicts[lang]['configError.other']), false, `${lang} 已知路径不用通用句`);
    const health = flatText(findByClass(tree, 'dsafm_health'));
    assert.match(health, /p\/stuck/u);
    assert.match(health, /3/u);
    assert.match(health, /1/u);
    assert.equal(findAllByClass(tree, 'dsafm_form_blocked').length, 1, `${lang} 阻断页`);
  }
});

test('ISS-612 安装详情：本地文件服务不可用时显示需求原句，install.status 仍可为 complete，且不提供补装或恢复按钮', async () => {
  const sentence = 'DSH 暂时不能为审查读取本地文件。请联系管理员检查文件服务。';
  const sentenceEn = 'DSH cannot currently read local files for review. Ask your administrator to check the file service.';
  const unavailable = { status: 'complete', fileService: { status: 'unavailable', code: 'FS_UNAVAILABLE' } };
  /** 按语言渲染已挂载的安装说明设置卡，返回树、JSON 文本与安装说明块。 */
  const renderInstallCard = async (mount, lang = 'zh') => {
    const dicts = mount.env.dictionaries[0].dicts;
    const tree = await expandCard(mount.card.component, { t: (key) => dicts[lang][key] ?? key, scope: mount.env.scope, ...mount.card.options.inject() });
    return { tree, text: JSON.stringify(tree), notices: findAllByClass(tree, 'dsafm_install_notice') };
  };
  const hintLines = (notice) => findAllByClass(notice, 'dsafm_f_hint').map((node) => node.props.children);
  // ① 安装完整＋文件服务不可用：只有一行实际影响，不带任何按钮、不写成安装未完成。
  resetHooks();
  const fsDown = mountInstallCard({ install: unavailable });
  const { zh, en } = fsDown.env.dictionaries[0].dicts;
  assert.equal(zh['install.fileServiceUnavailable'], sentence, 'zh 字典为需求 §6.4.3 原句');
  assert.equal(en['install.fileServiceUnavailable'], sentenceEn, 'en 字典为需求 §6.4.3 英文原句');
  let rendered = await renderInstallCard(fsDown, 'zh');
  assert.equal(rendered.notices.length, 1, '安装说明块在场');
  assert.deepEqual(hintLines(rendered.notices[0]), [sentence], '安装完成时只显示文件服务一行');
  assert.equal(findAllByClass(rendered.notices[0], 'dsafm_fileservice_hint').length, 1, '文件服务提示单独成行');
  assert.equal(findAllNodes(rendered.notices[0], (node) => node.type === 'button').length, 0, '不提供补装或恢复按钮');
  assert.ok(!rendered.text.includes('安装尚未完成') && !rendered.text.includes('插件未能加载') && !rendered.text.includes('无法确认安装状态'), '不把 complete 写成安装未完成、失败或未知');
  rendered = await renderInstallCard(fsDown, 'en');
  assert.ok(rendered.text.includes(sentenceEn), '英文档显示对应英文原句');
  assert.ok(!rendered.text.includes('Installation is not complete') && !rendered.text.includes('The plugin could not load'), '英文档同样不写成安装未完成或失败');
  // ② 安装未完成：只显示「安装尚未完成。」（design §10.2/需求 §6.4.3），不拼原因，不提供补装或恢复按钮。
  resetHooks();
  rendered = await renderInstallCard(mountInstallCard({ install: { status: 'incomplete', reason: 'host guard pending' } }));
  assert.equal(rendered.notices.length, 1, 'incomplete 显示安装说明块');
  assert.deepEqual(hintLines(rendered.notices[0]), ['安装尚未完成。'], 'incomplete 只显示状态句，不拼原因');
  assert.equal(findAllNodes(rendered.notices[0], (node) => node.type === 'button').length, 0, '不提供补装或恢复按钮');
  resetHooks();
  rendered = await renderInstallCard(mountInstallCard({ install: { status: 'incomplete' } }));
  assert.deepEqual(hintLines(rendered.notices[0]), ['安装尚未完成。'], '没有 reason 时只显示状态句');
  // ③ 安装失败：显示「插件未能加载。」。
  resetHooks();
  rendered = await renderInstallCard(mountInstallCard({ install: { status: 'failed', reason: 'host guard failed' } }));
  assert.deepEqual(hintLines(rendered.notices[0]), ['插件未能加载。'], '不显示内部错误原文');
  // ⑤ 宿主启动后才启用（成功响应带 install.status='restart-required'）：明确说明刚从停用状态
  // 重新启用需重启 DSH，阻断可编辑表单，不写成“安装尚未完成”、加载失败或旧预设修复句。
  resetHooks();
  const restart = mountInstallCard({ install: { status: 'restart-required', reason: 'enabled-after-host-start' } });
  assert.equal(restart.env.dictionaries[0].dicts.zh['restartRequired.service'],
    '插件刚从停用状态重新启用，需要重启 DSH 后生效。请先保存工作，再重启 DSH 并重新打开插件设置。', '重启说明取明确重启用原文');
  for (const lang of ['zh', 'en']) {
    const mount = { ...restart, env: restart.env };
    const view = await expandCard(mount.card.component, { t: (key) => mount.env.dictionaries[0].dicts[lang][key] ?? key, scope: mount.env.scope, ...mount.card.options.inject() });
    const notice = findAllByClass(view, 'dsafm_install_notice')[0];
    assert.ok(notice, `${lang} 显示安装说明块`);
    const text = flatText(notice);
    assert.ok(text.includes(mount.env.dictionaries[0].dicts[lang]['restartRequired.service']), `${lang} 显示明确重启用重启要求`);
    assert.equal(text.includes(mount.env.dictionaries[0].dicts[lang]['presetRepair.restart']), false, `${lang} 不混用旧预设修复重启文案`);
    assert.equal(text.includes(mount.env.dictionaries[0].dicts[lang]['install.unknown']), false, `${lang} 已知待重启不写成无法确认安装状态`);
    assert.ok(!text.includes('安装尚未完成') && !text.includes('Installation is not complete'), `${lang} 不写成安装未完成`);
    assert.ok(!text.includes('插件未能加载') && !text.includes('The plugin could not load'), `${lang} 不写成加载失败`);
    assert.equal(findAllByClass(view, 'dsafm_form_blocked').length, 1, `${lang} 阻断旧表单`);
    assert.equal(findAllNodes(view, (node) => node.type === primitivesStub.SettingsValueField).length, 0, `${lang} 不提供可编辑表单`);
    assert.equal(findAllNodes(notice, (node) => node.type === 'button').length, 0, `${lang} 不提供未验证的恢复按钮`);
  }
  // ④ available／unknown／没有 fileService 字段：正常环境不提示文件服务问题。
  for (const install of [{ status: 'complete', fileService: { status: 'available' } }, { status: 'complete', fileService: { status: 'unknown' } }, { status: 'complete' }]) {
    resetHooks();
    rendered = await renderInstallCard(mountInstallCard({ install }));
    assert.equal(rendered.notices.length, 0, `install=${JSON.stringify(install)} 不显示安装说明`);
    assert.equal(rendered.text.includes('DSH 暂时不能为审查读取本地文件'), false, `install=${JSON.stringify(install)} 不出现原句`);
  }
  // ⑤ getState 没有 install 字段（旧服务端）：什么都不显示。
  resetHooks();
  rendered = await renderInstallCard(mountInstallCard({}));
  assert.equal(rendered.notices.length, 0, '没有 install 字段时不显示安装说明');
  assert.equal(rendered.text.includes('DSH 暂时不能为审查读取本地文件'), false, '没有 install 字段时不出现原句');
});

test('委派子代理接管方式设置（trigger.subagents）：两种取值成对显示并可保存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { trigger: { subagents: 'review' } }, base: {}, user: {}, revision: 1, writable: true },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  const select = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-trigger-subagents')[0];
  assert.ok(select, '委派子代理接管方式字段在场');
  assert.equal(select.props.value, 'review', '回显当前生效值');
  const optionTexts = (select.props.children ?? []).map((option) => option.props?.children);
  assert.deepEqual(optionTexts, ['未设置，沿用默认值', '开启', '关闭'], '默认项与两取值按字典文案成对显示');
  assert.ok(JSON.stringify(tree).includes('自动审批子代理的提权申请'), '字段标签在场');
  select.props.onChange({ target: { value: 'skip' } });
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  findAllByClass(tree, 'dsafm_save')[0].props.onClick();
  await tick();
  await tick();
  const written = env.writes.filter((op) => op.path.join('.') === 'trigger.subagents');
  assert.equal(written.length, 1, '保存写 trigger.subagents');
  assert.equal(written[0].value, 'skip', '保存新取值');
});

test('记录保留上限按新语义（design §2.3）：diskMaxBytes 不进页面，diskKeepSessions 留空显示「不限」且无旧双零风险句', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { ui: { trace: { diskKeepSessions: 0, diskMaxBytes: 0 } } }, base: {}, user: {}, revision: 1, writable: true },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() });
  const text = JSON.stringify(tree);
  assert.equal(text.includes('risk.disk.none'), false, '不再显示双零磁盘增长风险句');
  assert.equal(text.includes('diskMaxBytes'), false, 'diskMaxBytes 不在页面');
  const keep = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-ctl-ui-trace-diskKeepSessions')[0];
  assert.ok(keep, '保留已结束会话数字段仍在场');
  assert.equal(keep.props.placeholder, dicts.zh['option.unlimited'], '占位显示「不限」');
  assert.equal(keep.props.hint, dicts.zh['hint.ui.trace.diskKeepSessions'], '常驻提示为留空不自动删除');
});

test('英文界面的内置自动审批预设：中文默认名与说明按界面语言本地化，用户覆盖项保持原值', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: { trigger: { presets: ['auto-approve'] } }, base: {}, user: {}, revision: 1, writable: true },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/presetCatalog') {
        return {
          ok: true,
          value: {
            presets: [
              { id: 'auto-approve', label: '自动审批', description: '由审查模型决定', isDefault: true },
              { id: 'workspace-write', label: 'workspace-write', description: '', isDefault: false },
            ],
            configured: ['auto-approve'],
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.en[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const text = JSON.stringify(tree);
  assert.match(text, /Auto approval/, '内置中文默认名在英文界面本地化');
  assert.ok(!text.includes('自动审批'), '英文界面不露出中文内置名');
  findByClass(tree, 'dsafm_picker').props.onClick();
  hookIndex = 0;
  const openText = JSON.stringify(render(card.component, props));
  assert.ok(openText.includes('由审查模型决定'), '用户覆盖的说明保持原值，不按语言改写');
});

test('审查视图 §10.5（新设计）：详情不再查询 pendingState，不渲染「仍可作答/审批已结束」入口；无终态显示未结算徽章', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({ approvalId: 'apLive', callId: 'call_Live', toolName: 'pwsh-Live', finalOutcome: null, decisionSource: null, modelOutcome: null });
  const detail = traceDetail({ ...row, rationale: 'r', rationaleSource: 'model', capture: 'summary' });
  let pendingCalls = 0;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: detail } };
      if (endpoint === 'approveForMe/pendingState') { pendingCalls += 1; return { ok: true, value: { status: 'ok', entries: [], revision: 1 } }; }
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.equal(pendingCalls, 0, '记录页不再查询 pendingState');
  assert.ok(text.includes(REVIEW_TEXT['badge.unsettled']), '无终态记录显示未结算徽章');
  assert.equal(text.includes('view.stillAnswerable'), false, '不再渲染仍可作答入口');
  assert.equal(text.includes('view.approvalEnded'), false, '不再渲染审批已结束句');
});

test('退役 RPC 在客户端不再出现（design §12.3；不新造未定义端点）', () => {
  // 0.3.0 适配移除版本间迁移功能（requirements §5.3.1）：迁移状态与数据发送接受两个 RPC 一并退役。
  const retired = [
    'reviewProtectionState',
    'answerReviewEvidence',
    'reviewEvidenceState',
    'reviewEvidenceWatch',
    'subscribeReviewEvidence',
    'breakerState',
    'clearBreaker',
    'migrationState',
    'acceptDataSending',
  ];
  for (const endpoint of retired) {
    assert.equal(SOURCE.includes(`approveForMe/${endpoint}`), false, `退役 RPC 不得回潮：${endpoint}`);
  }
  for (const endpoint of ['getState', 'setSessionModel', 'modelEfforts', 'modelCatalog', 'pendingState', 'answerPending', 'pendingSessions', 'presetCatalog', 'traceRecords', 'traceRecord', 'pendingCommand']) {
    assert.ok(SOURCE.includes(`approveForMe/${endpoint}`), `保留的 RPC 仍须使用：${endpoint}`);
  }
});

test('首屏与设置页定稿句：核心字段名称、常驻说明与资料用途逐字落库（中英）', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  const pairs = [
    ['field.mode', '启用自动审批', 'Enable auto approval'],
    ['field.reviewer.timeoutMs', '单次审查时限（秒）', 'Review time limit (seconds)'],
    ['hint.reviewer.timeoutMs', '准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。', 'Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it. 10 seconds or more is recommended.'],
    ['field.fallback', '自动审查未允许时', 'When automatic review does not approve'],
    ['hint.fallback', '有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。', 'Some requests are denied directly, for example when they match a denial rule. Those requests don’t go to manual approval, and neither do requests the plugin handles for delegated agents.'],
    ['field.language.ui', '界面与理由语言', 'UI and rationale language'],
    ['hint.language.ui', '选择插件设置、审批卡和记录使用的语言。', 'Choose the language for settings, approval cards, and records.'],
    ['field.concurrency.max', '全局同时审查上限', 'Global concurrent review limit'],
    ['hint.concurrency.max', '留空表示不限。提高上限会立即唤醒排队的申请；降低不中断正在进行的审查。', 'Leave blank for no limit. Raising the limit wakes queued requests at once; lowering it does not interrupt active reviews.'],
    ['hint.ui.trace.capture', '默认保存摘要。选择全文可能在本机保存私人资料。', 'Summaries are saved by default. Full capture may store private information locally.'],
    ['hint.ui.trace.ownView', '打开记录页时按需读取历史记录。', 'History loads on demand when you open the records view.'],
    ['datause.title', '审查会使用哪些资料', 'What information is used for review'],
    ['datause.recommend', '建议选用能读懂长对话与脚本的模型（如 DeepSeek V4.1 Flash、GLM-5.4）。', 'Choose a model that handles long conversations and scripts well (e.g., DeepSeek V4.1 Flash, GLM-5.4).'],
    ['datause.body', '送审时会把判断所需的命令、相关对话和文件内容发给所选模型服务，启用前请确认所选服务适合处理这些资料。', 'Relevant commands, conversation history, and files are sent to the selected review service.'],
  ];
  for (const [key, expectedZh, expectedEn] of pairs) {
    assert.equal(zh[key], expectedZh, `zh ${key} 逐字`);
    assert.equal(en[key], expectedEn, `en ${key} 逐字`);
  }
});

test('设置页数字校验提示：秒字段下限 1 秒、上限字段下限 1（清空表示不限），闭组组外同步，留空允许', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { reviewer: { timeoutMs: 180000 }, concurrency: { max: 2 } },
        base: {},
        user: {},
        revision: 1,
        writable: true,
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const t = (key) => dicts[lang][key] ?? key;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const fieldOf = (root, id) =>
      findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField).find((node) => node.props.id === id);
    const secondsMessage = t('validate.seconds');
    const positiveMessage = t('validate.positiveInt').replace('{min}', '1');
    // 秒字段：0、负数、小数、非数字都报 validate.seconds（不小于 1 秒）并禁用保存。
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs').props.onEdit(bad);
      await tick();
      hookIndex = 0;
      tree = render(card.component, props);
      const marker = fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs');
      assert.equal(marker.props.invalid, true, `${lang} 秒字段 ${bad} 判非法`);
      assert.equal(marker.props.invalidLabel, secondsMessage, `${lang} 秒字段 ${bad} 报错取 validate.seconds`);
      assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, `${lang} 非法秒值阻止保存`);
    }
    fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs').props.onEdit('180');
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    // 上限字段在默认收起的并发组内：负数、小数、非数字报 validate.positiveInt 且组外同步显示。
    for (const bad of ['-1', '2.5', 'abc']) {
      fieldOf(tree, 'approve-for-me-ctl-concurrency-max').props.onEdit(bad);
      await tick();
      hookIndex = 0;
      tree = render(card.component, props);
      const marker = fieldOf(tree, 'approve-for-me-ctl-concurrency-max');
      assert.equal(marker.props.invalid, true, `${lang} 上限字段 ${bad} 判非法`);
      assert.equal(marker.props.invalidLabel, positiveMessage, `${lang} 上限字段 ${bad} 报错取 validate.positiveInt`);
      assert.ok(findAllByClass(tree, 'dsafm_out_notice').some((node) => flatText(node).includes(positiveMessage)), `${lang} 闭组组外提示显示同一句`);
    }
    // 上限字段清空：合法，显式写 ""（不限）且保存可点；恢复默认是另一个动作。
    fieldOf(tree, 'approve-for-me-ctl-concurrency-max').props.onEdit('');
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    const clearMarker = fieldOf(tree, 'approve-for-me-ctl-concurrency-max');
    assert.equal(clearMarker.props.text, '', '清空后输入为空');
    assert.equal(clearMarker.props.invalid, false, `${lang} 上限字段留空合法`);
    assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, '清空不限是有效改动');
  }
});

test('设置页恢复默认按钮带字段级 aria-label（requirements §6.4.2，中英）', async () => {
  for (const [lang, expectedByField, visibleText] of [
    [
      'zh',
      [
        ['approve-for-me-field-reviewer-model', '默认审查模型：恢复默认'],
        ['approve-for-me-field-reviewer-timeoutMs', '单次审查时限（秒）：恢复默认'],
        ['approve-for-me-field-fallback', '自动审查未允许时：恢复默认'],
        ['approve-for-me-field-concurrency-models', '按模型单独限速：恢复默认'],
      ],
      '恢复默认',
    ],
    [
      'en',
      [
        ['approve-for-me-field-reviewer-model', 'Restore the default for Default review model'],
        ['approve-for-me-field-reviewer-timeoutMs', 'Restore the default for Review time limit (seconds)'],
        ['approve-for-me-field-fallback', 'Restore the default for When automatic review does not approve'],
        ['approve-for-me-field-concurrency-models', 'Restore the default for Rate-limit individual models'],
      ],
      'Restore default',
    ],
  ]) {
    resetHooks();
    const client = loadClient();
    const userOverrides = {
      reviewer: { model: 'zai/glm-5.3', timeoutMs: 90000 },
      fallback: 'ask',
      concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 2 }] },
    };
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: userOverrides,
        base: {},
        user: userOverrides,
        revision: 1,
        writable: true,
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    const fields = findAllByClass(tree, 'dsafm_field');
    for (const [fieldId, expectedAria] of expectedByField) {
      const field = fields.find((node) => node.props.id === fieldId);
      assert.ok(field, `${lang} 字段 ${fieldId} 应在场`);
      const resetButton = findByClass(field, 'dsafm_reset');
      assert.ok(resetButton, `${lang} 字段 ${fieldId} 应有恢复默认按钮`);
      assert.equal(resetButton.props.children, visibleText, `${lang} 按钮可见文字保持不变`);
      assert.equal(resetButton.props['aria-label'], expectedAria, `${lang} 字段 ${fieldId} 恢复默认按钮无障碍名`);
    }
  }
});

test('模型并发表列名与上限输入无障碍名按 requirements §6.4.2 第 517 行（中英）', async () => {
  for (const [lang, expectedCols, expectedMaxLabel] of [
    ['zh', ['审查模型', '并发上限', '操作'], '并发上限'],
    ['en', ['Review model', 'Concurrency limit', 'Actions'], 'Concurrency limit'],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 3 }] } },
        base: {},
        user: {},
        revision: 1,
        writable: true,
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    const head = findByClass(tree, 'dsafm_cmap_head');
    assert.ok(head, `${lang} 模型并发表头应在场`);
    assert.deepEqual(
      (head.props.children ?? []).map((cell) => cell.props.children),
      expectedCols,
      `${lang} 模型并发表列名应匹配第 517 行原文`,
    );
    // 上限输入的名称不再来自独立 aria-label，而是经 aria-labelledby 指向同单元格列名（design §10.2）。
    const maxInput = cellControl(findAllByClass(tree, 'dsafm_cmap_row')[0].props.children[1]);
    assert.equal(maxInput.props['aria-label'], undefined, `${lang} 并发表上限输入不再带独立 aria-label`);
    assert.equal(accessibleName(tree, maxInput), expectedMaxLabel, `${lang} 并发表上限输入可访问名称应为并发上限`);
  }
});

function narrowRowsEnv() {
  return makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        reviewer: {
          parentModelRules: [{ match: { provider: 'deepseek', model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }, { match: { provider: null, model: 'deepseek-chat' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }],
        },
        concurrency: { models: [{ provider: 'zai', model: 'glm-5.3', max: 3 }] },
      },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
}

test('规则表每行四个单元格各带列名，两语逐字等于 requirements 第 579 行；删除按钮无列名，列名不是行的直接子节点（design §10.2）', async () => {
  for (const [lang, expected] of [
    ['zh', ['作用范围', '执行助手模型', '审查模型', '推理强度']],
    ['en', ['Scope', 'Assistant model', 'Review model', 'Reasoning effort']],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = narrowRowsEnv();
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    const head = findByClass(tree, 'dsafm_map_head');
    assert.ok(head, `${lang} 宽容器下表头仍在场`);
    assert.deepEqual(head.props.children.map((cell) => cell.props.children), [...expected, dicts[lang]['card.map.col.action']], `${lang} 表头五列顺序不变`);
    const rows = findAllByClass(tree, 'dsafm_map_row');
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const cells = findAllByClass(row, 'dsafm_cell');
      assert.equal(cells.length, 4, `${lang} 每行四个单元格`);
      assert.deepEqual(cells.map((cell) => cell.props.children[0].props.children), expected, `${lang} 列名文字逐字等于第 579 行，顺序同表头`);
      assert.deepEqual(cells.map((cell) => cell.props.children[0].props.className), ['dsafm_cell_label', 'dsafm_cell_label', 'dsafm_cell_label', 'dsafm_cell_label']);
      for (const cell of cells) {
        assert.equal(typeof cell.props.children[0].props.id, 'string', `${lang} 列名元素带 id`);
        assert.ok(cell.props.children[0].props.id.length > 0);
      }
      // 行的直接子节点仍是五个：四个单元格＋删除键；删除键自带文字、没有列名。
      const direct = row.props.children.filter(Boolean);
      assert.equal(direct.length, 5, `${lang} 列名不新增行的直接子节点`);
      assert.deepEqual(direct.slice(0, 4).map((node) => node.props.className), ['dsafm_cell', 'dsafm_cell', 'dsafm_cell', 'dsafm_cell']);
      assert.equal(direct[4].props.className, 'dsafm_button dsafm_map_del');
      assert.equal(findAllByClass(direct[4], 'dsafm_cell_label').length, 0, `${lang} 删除按钮所在位置没有列名`);
      assert.equal(direct[4].props.children, dicts[lang]['card.map.remove']);
    }
    // 指定供应商的行：作用范围单元格内匹配范围下拉与供应商下拉共用同一个列名。
    const namedRow = rows.find((row) => findByClass(row, 'dsafm_map_provider'));
    assert.ok(namedRow, `${lang} 应有指定供应商的行`);
    const scopeCell = findAllByClass(namedRow, 'dsafm_cell')[0];
    assert.equal(findAllByClass(scopeCell, 'dsafm_cell_label').length, 1, `${lang} 作用范围单元格只一个列名`);
    assert.ok(findByClass(scopeCell, 'dsafm_map_scope_mode') && findByClass(scopeCell, 'dsafm_map_provider'), `${lang} 两个控件同在一个单元格`);
  }
});

test('并发表每行两个单元格各带列名（审查模型／并发上限，两语逐字等于第 579 行）；删除按钮无列名（design §10.2）', async () => {
  for (const [lang, expected] of [
    ['zh', ['审查模型', '并发上限']],
    ['en', ['Review model', 'Concurrency limit']],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = narrowRowsEnv();
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    // 用真实字典渲染，字段壳按当前语言的字段名定位（concFieldOf 按键名定位，只适用于 t 回键的用例）。
    const cmapFieldOf = (root) => findAllByClass(root, 'dsafm_field').find((field) => JSON.stringify(field).includes(dicts[lang]['card.field.concurrencyModels']));
    findByClass(cmapFieldOf(tree), 'dsafm_map_add').props.onClick();
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.ok(findByClass(tree, 'dsafm_cmap_head'), `${lang} 宽容器下并发表头仍在场`);
    const rows = findAllByClass(tree, 'dsafm_cmap_row');
    assert.equal(rows.length, 2, `${lang} 种子行＋新增空行`);
    for (const row of rows) {
      const cells = findAllByClass(row, 'dsafm_cell');
      assert.equal(cells.length, 2, `${lang} 每行两个单元格`);
      assert.deepEqual(cells.map((cell) => cell.props.children[0].props.children), expected, `${lang} 列名文字逐字等于第 579 行`);
      assert.deepEqual(cells.map((cell) => cell.props.children[0].props.className), ['dsafm_cell_label', 'dsafm_cell_label']);
      const direct = row.props.children.filter(Boolean);
      assert.equal(direct.length, 3, `${lang} 行的直接子节点是两个单元格＋删除键`);
      assert.equal(direct[2].props.className, 'dsafm_button dsafm_map_del');
      assert.equal(findAllByClass(direct[2], 'dsafm_cell_label').length, 0, `${lang} 删除按钮所在位置没有列名`);
    }
  }
});

test('规则表与并发行的行控件可访问名称按多行模板带行号，删除按钮带行号，单行不带行号（design §10.2，requirements 601）', async () => {
  for (const [lang, names] of [
    ['zh', { scope: '作用范围', parent: '执行助手模型', reviewer: '审查模型', effort: '推理强度', model: '审查模型', max: '并发上限', back: '返回列表选择', remove: '删除' }],
    ['en', { scope: 'Scope', parent: 'Assistant model', reviewer: 'Review model', effort: 'Reasoning effort', model: 'Review model', max: 'Concurrency limit', back: 'Choose from list', remove: 'Remove' }],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = narrowRowsEnv();
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const rowField = (rowNumber, field) => (lang === 'zh' ? `第 ${rowNumber} 行：${field}` : `Row ${rowNumber}: ${field}`);
    const removeRow = (rowNumber) => (lang === 'zh' ? `删除第 ${rowNumber} 行` : `Remove row ${rowNumber}`);
    // 列名所引用的元素必须是同一单元格内的列名元素；多行时控件改用带行号的可访问名称。
    const assertNamedByOwnCell = (root, row, control, expectedName) => {
      assert.equal(accessibleName(root, control), expectedName, `${lang} 控件可访问名称应为带行号的列名`);
      if (control.props['aria-label'] !== undefined) {
        assert.equal(control.props['aria-label'], expectedName, `${lang} 多行名称取模板`);
      } else {
        const cell = findAllByClass(row, 'dsafm_cell').find((entry) => findAllNodes(entry, (node) => node === control).length > 0);
        assert.ok(cell, `${lang} 控件应在一个单元格内`);
        assert.ok(findAllByClass(cell, 'dsafm_cell_label').some((label) => label.props.id === control.props['aria-labelledby']), `${lang} 控件引用的列名须在同一单元格`);
      }
    };
    const ruleRows = findAllByClass(tree, 'dsafm_map_row');
    const rowNumberOf = (row) => ruleRows.indexOf(row) + 1;
    const namedRow = ruleRows.find((row) => findByClass(row, 'dsafm_map_provider'));
    assert.ok(namedRow);
    assert.ok(ruleRows.length > 1, `${lang} 规则表为多行`);
    const namedNo = rowNumberOf(namedRow);
    // 此前没有可访问名称的四个下拉：作用范围、供应商、执行助手模型、审查模型；推理强度改为与列名同源。
    assertNamedByOwnCell(tree, namedRow, findByClass(namedRow, 'dsafm_map_scope_mode'), rowField(namedNo, names.scope));
    assertNamedByOwnCell(tree, namedRow, findByClass(namedRow, 'dsafm_map_provider'), rowField(namedNo, dicts[lang]['card.map.placeholder.provider']));
    assertNamedByOwnCell(tree, namedRow, findByClass(namedRow, 'dsafm_map_parent'), rowField(namedNo, names.parent));
    assertNamedByOwnCell(tree, namedRow, findByClass(namedRow, 'dsafm_model'), rowField(namedNo, names.reviewer));
    assertNamedByOwnCell(tree, namedRow, findByClass(namedRow, 'dsafm_effort'), rowField(namedNo, names.effort));
    for (const row of ruleRows) {
      const remove = findByClass(row, 'dsafm_map_del');
      assert.equal(remove.props['aria-labelledby'], undefined, `${lang} 删除按钮不被列名覆盖`);
      assert.equal(remove.props.children, names.remove, `${lang} 删除按钮可见文字保持「删除」`);
      assert.equal(accessibleName(tree, remove), removeRow(rowNumberOf(row)));
    }
    // 并发行：模型下拉与上限输入经列名取名，不再有独立 aria-label。
    const cmapRow = findAllByClass(tree, 'dsafm_cmap_row')[0];
    assertNamedByOwnCell(tree, cmapRow, cellControl(cmapRow.props.children[0]), names.model);
    assertNamedByOwnCell(tree, cmapRow, cellControl(cmapRow.props.children[1]), names.max);
    findByClass(namedRow, 'dsafm_map_parent').props.onChange({ target: { value: '__custom__' } });
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    const customRow = findAllByClass(tree, 'dsafm_map_row').find((row) => findByClass(row, 'dsafm_map_custom'));
    const customNo = findAllByClass(tree, 'dsafm_map_row').indexOf(customRow) + 1;
    assertNamedByOwnCell(tree, customRow, findAllByClass(findByClass(customRow, 'dsafm_map_custom'), 'dsafm_map_parent').find((node) => node.type === 'input'), rowField(customNo, names.parent));
    const back = findByClass(customRow, 'dsafm_map_back');
    assert.equal(back.props['aria-labelledby'], undefined, `${lang} 返回按钮不被列名覆盖`);
    assert.equal(accessibleName(tree, back), rowField(customNo, names.parent + ' ' + names.back));
    cellControl(findAllByClass(tree, 'dsafm_cmap_row')[0].props.children[0]).props.onChange({ target: { value: '__custom__' } });
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    const cmapCustomRow = findAllByClass(tree, 'dsafm_cmap_row')[0];
    assertNamedByOwnCell(tree, cmapCustomRow, findAllByClass(findByClass(cmapCustomRow, 'dsafm_map_custom'), 'dsafm_input').find((node) => node.type === 'input'), names.model);
    assert.equal(accessibleName(tree, findByClass(cmapCustomRow, 'dsafm_map_back')), names.back);
  }
});

/** 取 at-rule 块正文：从 head 之后的 `{` 起数花括号配对到块尾。 */
function atRuleBody(source, head) {
  const at = source.indexOf(head);
  assert.ok(at !== -1, `应有规则 ${head}`);
  let depth = 1;
  let i = at + head.length;
  while (i < source.length && depth > 0) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') depth -= 1;
    i += 1;
  }
  return source.slice(at + head.length, i - 1);
}

test('规则表与并发表的窄布局样式（design §10.2）：宽容器下列名视觉隐藏；窄容器下列名可见、行收单列、相邻行外壳画随主题分隔线；按视口的备用规则已删除', () => {
  // 宽容器（默认规则）：列名 12px、次级标签色（浅色三级标签色对白底仅 3.71:1，requirements §6.5 不达标），视觉隐藏但不移出可访问树。
  const labelRule = /\.dsafm_cell_label\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  for (const fragment of ['font-size:12px', 'color:var(--dsw-alias-label-secondary)', 'position:absolute', 'width:1px', 'height:1px', 'overflow:hidden', 'clip:rect(0,0,0,0)']) {
    assert.ok(labelRule.includes(fragment), `.dsafm_cell_label 规则应含 ${fragment}`);
  }
  assert.equal(labelRule.includes('display:none'), false, '列名不得用 display:none 隐藏——读屏仍须经 aria-labelledby 读到');
  const cellRule = /\.dsafm_cell\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  for (const fragment of ['display:grid', 'grid-template-columns:minmax(0,1fr)', 'gap:4px', 'min-width:0']) {
    assert.ok(cellRule.includes(fragment), `.dsafm_cell 规则应含 ${fragment}（列名在上、控件在下）`);
  }
  // 窄容器：列名恢复可见且允许换行；表头隐藏、行收单列；相邻行外壳之间一条随主题的细边线。
  const narrow = atRuleBody(SOURCE, '@container dsafm (max-width:440px)');
  for (const fragment of [
    '.dsafm_map_head,.dsafm_cmap_head{display:none}',
    '.dsafm_map_row,.dsafm_cmap_row{grid-template-columns:minmax(0,1fr)}',
    '.dsafm_cell_label{position:static;width:auto;height:auto;margin:0;overflow:visible;clip:auto;white-space:normal}',
    '.dsafm_map_rowwrap + .dsafm_map_rowwrap{margin-top:4px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2)}',
  ]) {
    assert.ok(narrow.includes(fragment), `窄容器规则缺片段：${fragment}`);
  }
  assert.equal(/\.dsafm_cell_label\{[^}]*text-overflow:ellipsis/u.test(narrow), false, '窄容器列名不加省略号');
  // 行分隔只在窄容器规则内；宽容器的行外壳不带边线。
  const wrapRule = /\.dsafm_map_rowwrap\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.equal(wrapRule.includes('border'), false, '宽容器下不画行分隔线');
  // 按视口的备用规则已删除（宿主 0.3.0 设置页自身依赖容器查询；保留会另定一套断点行为并在 440–520px 容器带重现 ISS-675）。
  assert.equal(SOURCE.includes('@media (max-width:520px)'), false, '不应再有按视口的窄布局备用规则');
});

test('推理强度独立名称、常驻短句与核心组详情入口（中英）', async () => {
  for (const [lang, effortName] of [
    ['zh', '推理强度'],
    ['en', 'Reasoning effort'],
  ]) {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { reviewer: { model: { model: 'zai/glm-5.3', effort: 'low' } } },
        base: {},
        user: {},
        revision: 1,
        writable: true,
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    const modelFieldOf = (root) => findAllByClass(root, 'dsafm_field').find((node) => node.props.id === 'approve-for-me-field-reviewer-model');
    assert.equal(findByClass(modelFieldOf(tree), 'dsafm_effort_label').props.children, effortName);
    assert.equal(findByClass(modelFieldOf(tree), 'dsafm_effort').props['aria-describedby'], 'approve-for-me-hint-reviewer-effort');
    const modelHelpButtons = findAllByClass(modelFieldOf(tree), 'dsafm_helpbtn');
    assert.equal(modelHelpButtons.length, 1, `${lang} 模型行只有资料用途问号，不再有文字说明按钮`);
    assert.equal(modelHelpButtons.some((button) => String(button.props.className).includes('dsafm_f_help')), false, `${lang} 模型行没有文字说明按钮`);
    assert.equal(findAllByClass(modelFieldOf(tree), 'dsafm_f_helpregion').length, 0, `${lang} 模型行没有字段内说明区`);
    const modelDatause = modelHelpButtons.find((button) => button.props['aria-controls'] === 'approve-for-me-datause-model');
    assert.ok(modelDatause, `${lang} 模型行保留资料用途问号入口`);
    assert.equal(
      modelDatause.props['aria-label'],
      lang === 'zh' ? `${dicts[lang]['card.field.defaultModel']}：说明` : `Help for ${dicts[lang]['card.field.defaultModel']}`,
      `${lang} 问号无障碍名按本行字段名取「{field}：说明」`,
    );

    // 核心组详情同时容纳默认审查模型与推理强度两条说明，按字段名称排列。
    const coreGroupOf = (root) => findAllByClass(root, 'dsafm_group').find((group) => JSON.stringify(group).includes('dsafm-group-core'));
    findByClass(coreGroupOf(tree), 'dsafm_group_help').props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const region = findAllByClass(coreGroupOf(tree), 'dsafm_helpregion').find((node) => node.props.id === 'dsafm-group-help-core');
    assert.ok(region, `${lang} 核心设置组详情应展开`);
    const text = flatText(region);
    assert.ok(text.includes(dicts[lang]['help.reviewer.model']), `${lang} 组详情包含默认审查模型说明`);
    assert.ok(text.includes(dicts[lang]['help.effort']), `${lang} 组详情包含推理强度说明`);
    assert.ok(text.includes(dicts[lang]['card.field.defaultModel']) && text.includes(effortName), `${lang} 组详情按字段名称列出两条`);
    assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, `${lang} 开合组详情不影响保存状态`);
  }
});

// ───────── 名单含官方 `auto`（requirements §6.1 第 396 行、§6.2 第 406 行、§6.4 第 609–610 行；design §10.2） ─────────

/** 已保存的接管名单含 auto 时的 getState 返回；readable=false 时目录不可读。 */
function stateWithAutoInList({ readable = true, presets = ['auto-approve', 'auto'] } = {}) {
  return {
    active: false,
    blockedBy: 'official-auto',
    // 全局接管状态按 configHealth 折算（配置有效即 active）；official-auto 是会话级 blockedBy，不进 takeover.reason。
    takeover: { active: true, blocked: false, reason: null },
    platform: 'win32',
    modelIssues: [],
    triggerPresets: {
      list: presets,
      readable,
      catalog: readable
        ? {
            names: ['auto-approve', 'workspace-write', 'auto'],
            presets: [
              { id: 'auto-approve', label: '自动审批', description: '', isDefault: true, isAuto: false, sandbox: 'workspace-write', approval: 'ask' },
              { id: 'auto', label: 'auto', description: '', isDefault: false, isAuto: true, sandbox: 'danger-full-access', approval: 'ask' },
            ],
          }
        : null,
    },
  };
}

/** 挂设置卡：快照 trigger.presets 与 getState.triggerPresets.list 同步，便于核对“只看生效层”。 */
async function mountAutoCard({ saved = ['auto-approve', 'auto'], stateOverrides = {}, writable = true } = {}) {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { mode: 'rules', trigger: { presets: saved } },
      base: {},
      user: { trigger: { presets: saved } },
      revision: 1,
      writable,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...stateWithAutoInList(), ...stateOverrides } };
      if (endpoint === 'approveForMe/presetCatalog') {
        return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: saved } };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  return env;
}

test('名单含官方 auto：安全组收起时组标题下显示黄色短提示，组内显示原句、定位与移除入口（两语）', async () => {
  for (const lang of ['zh', 'en']) {
    const env = await mountAutoCard();
    const dicts = env.dictionaries[0].dicts[lang];
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    const safetyGroup = findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
    assert.ok(safetyGroup, `${lang} 安全组应在场`);
    const panel = safetyGroup.props.children.find((node) => node?.props?.id === 'dsafm-group-safety');
    assert.equal(panel.props.hidden, true, `${lang} 安全组初始收起`);
    // 收起时组标题下可见黄色短提示（可点击定位）。
    const short = findByClass(safetyGroup, 'dsafm_auto_short');
    assert.ok(short, `${lang} 收起时组标题下黄色短提示在场`);
    assert.match(String(short.props.className), /dsafm_locate/u, `${lang} 短提示是定位按钮`);
    assert.ok(flatText(short).includes(dicts['summary.autoInList']), `${lang} 短提示文案`);
    // 组内警示：黄色风险行、警示三角、原句与定位/移除两个入口。
    const notice = findByClass(panel, 'dsafm_auto_notice');
    assert.ok(notice, `${lang} 组内 auto 警示在场`);
    assert.ok(notice.props.className.includes('dsafm_f_warn') && notice.props.className.includes('dsafm_riskline'), `${lang} 用黄色警示行样式`);
    assert.equal(notice.props.children[0]?.type, primitivesStub.IconWarningTriangleOutlineRegular, `${lang} 带醒目警示图标`);
    const parts = findAllByClass(notice, 'dsafm_riskpart').map((node) => flatText(node));
    assert.deepEqual(parts, [dicts['risk.autoInList']], `${lang} 原句逐字等于字典`);
    assert.equal(parts[0], lang === 'zh' ? '接管名单里有官方自动审查（auto）。本插件不会接管该预设。请从名单中移除 auto 并保存。' : 'The list includes the official Auto preset (auto). This plugin never handles that preset. Remove auto from the list and save.');
    const buttons = findAllByClass(notice, 'dsafm_locate');
    assert.equal(buttons.length, 2, `${lang} 提供定位与移除两个按钮`);
    assert.equal(flatText(buttons[0]), dicts['summary.takeover.scope'], `${lang} 定位按钮文案为“查看接管范围”`);
    assert.equal(flatText(buttons[1]), dicts['risk.autoInList.remove'], `${lang} 移除按钮文案为“移除该项”`);
    assert.equal(buttons[1].props.disabled, false, `${lang} 可写时移除可用`);
    // 展开安全组后短提示消失，组内警示仍在。
    findByClass(safetyGroup, 'dsafm_group_head').props.onClick();
    hookIndex = 0;
    const openTree = render(card.component, props);
    const openGroup = findAllByClass(openTree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
    assert.equal(findByClass(openGroup, 'dsafm_auto_short'), undefined, `${lang} 展开后不再显示组标题短提示`);
    assert.ok(findByClass(openGroup, 'dsafm_auto_notice'), `${lang} 展开后组内警示不消失`);
    assert.equal(findByClass(openGroup, 'dsafm_auto_notice').props.className.includes('dsafm_riskline'), true);
  }
});

test('名单不含 auto 时不显示警示；目录里有 auto 也不算（只看已保存的生效层名单）', async () => {
  const env = await mountAutoCard({ saved: ['auto-approve'], stateOverrides: { triggerPresets: { list: ['auto-approve'], readable: true, catalog: { names: ['auto-approve', 'auto'], presets: [{ id: 'auto-approve', label: '自动审批', description: '', isDefault: true, isAuto: false }] } } } });
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_auto_notice').length, 0, '名单不含 auto 时无警示');
  assert.equal(JSON.stringify(tree).includes('risk.autoInList'), false, '不出现原句键');
});

test('“移除该项”只暂存从草稿里去掉 auto、其他项不动、不写库；保存并回读确认生效层不含 auto 后才撤下警示', async () => {
  resetHooks();
  const client = loadClient();
  // 已保存的生效层名单（getState 的回答来源）：保存前含 auto，保存成功后按写入结果不含 auto。
  let listNow = ['workspace-write', 'auto', 'auto-approve'];
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { mode: 'rules', trigger: { presets: listNow } },
      base: {},
      user: { trigger: { presets: listNow } },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...stateWithAutoInList({ presets: listNow }), blockedBy: listNow.includes('auto') ? 'official-auto' : null } };
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: listNow } };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  const removeButton = findAllByClass(findByClass(tree, 'dsafm_auto_notice'), 'dsafm_locate')[1];
  removeButton.props.onClick();
  await tick();
  assert.equal(env.writes.length, 0, '移除只暂存，不写库');
  hookIndex = 0;
  tree = render(card.component, props);
  // 暂存后保存可点；警示仍在（尚未保存并回读确认）。
  const save = findByClass(tree, 'dsafm_save');
  assert.equal(save.props.disabled, false, '暂存移除后保存可点');
  assert.ok(findByClass(tree, 'dsafm_auto_notice'), '尚未保存时警示不撤下');
  // 多选控件里的暂存名单：auto 已去掉，其他两项保留。
  const picker = findByClass(tree, 'dsafm_picker');
  assert.ok(JSON.stringify(picker.props.children).includes('workspace-write') && JSON.stringify(picker.props.children).includes('自动审批'), '其他有效项保留');
  assert.equal(JSON.stringify(picker.props.children).includes('官方自动审查'), false, '暂存名单里不再有 auto');
  // 保存：写入去掉 auto 的名单；宿主推新快照（revision+1）后 getState 重取，回读不含 auto，警示撤下。
  save.props.onClick();
  await tick();
  await tick();
  const written = env.writes.filter((op) => op.path.join('.') === 'trigger.presets');
  assert.equal(written.length, 1, '保存写一次 trigger.presets');
  assert.deepEqual([...written[0].value].sort(), ['auto-approve', 'workspace-write'], '写入名单只去掉 auto，其他项原样');
  // 生效层已按写入更新（服务端读的就是宿主生效配置）。
  listNow = ['auto-approve', 'workspace-write'];
  hookIndex = 0;
  tree = render(card.component, props);
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  assert.equal(findAllByClass(tree, 'dsafm_auto_notice').length, 0, '保存并回读确认生效层不含 auto 后撤下警示');
});

test('“移除该项”在别的字段草稿非法时仍只改名单：保留名单里已暂存的新增项并去掉 auto，非法字段原样保留且仍不可保存；草稿合法时行为不变', async () => {
  for (const { label, poison } of [{ label: '草稿合法', poison: false }, { label: '审查时限草稿非法', poison: true }]) {
    resetHooks();
    const client = loadClient();
    // 已保存名单只有 auto；用户先在多选里暂存新增 auto-approve（未保存）。
    const saved = ['auto'];
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { mode: 'rules', trigger: { presets: saved } },
        base: {},
        user: { trigger: { presets: saved } },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...stateWithAutoInList({ presets: saved }), blockedBy: 'official-auto' } };
        if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: saved } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const autoLabel = dicts['preset.officialAuto.label'];
    const approveLabel = dicts['preset.builtin.auto-approve.label'];
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
    const fieldOf = (root, id) => findAllNodes(root, (node) => node.type === primitivesStub.SettingsValueField).find((node) => node.props.id === id);
    const summaryOf = (root) => flatText(findByClass(root, 'dsafm_picker_text'));
    const countOf = (root) => flatText(findByClass(root, 'dsafm_picker_meta'));
    let tree = await expandCard(card.component, props);
    assert.equal(summaryOf(tree), autoLabel, `${label}：初始名单只有 auto`);
    // 多选里勾选 auto-approve：只暂存，不写库。
    findByClass(tree, 'dsafm_picker').props.onClick();
    hookIndex = 0;
    tree = render(card.component, props);
    const approveOption = findAllByClass(tree, 'dsafm_option').find((node) => JSON.stringify(node).includes(approveLabel));
    assert.ok(approveOption, `${label}：多选里有 auto-approve 一行`);
    findByClass(approveOption, 'dsafm_check').props.onChange();
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(summaryOf(tree), `${autoLabel}、${approveLabel}`, `${label}：名单草稿含 auto 与新增的 auto-approve`);
    assert.equal(countOf(tree), dicts['card.presets.count'].replace('{n}', '2'), `${label}：名单计数为 2`);
    assert.equal(env.writes.length, 0, `${label}：勾选只暂存`);
    if (poison) {
      // 把另一个字段（基本设置组里的审查时限）改成非法值：整体草稿非法，保存置灰。
      fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs').props.onEdit('abc');
      await tick();
      hookIndex = 0;
      tree = render(card.component, props);
      assert.equal(fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs').props.invalid, true, `${label}：审查时限草稿已非法`);
      assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, `${label}：非法草稿阻止保存`);
    }
    // 点“移除该项”：名单草稿只剩新增的 auto-approve——已暂存的新增项不丢，auto 去掉。
    findAllByClass(findByClass(tree, 'dsafm_auto_notice'), 'dsafm_locate')[1].props.onClick();
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(summaryOf(tree), approveLabel, `${label}：移除后名单草稿只剩 auto-approve`);
    assert.equal(countOf(tree), dicts['card.presets.count'].replace('{n}', '1'), `${label}：名单计数为 1`);
    assert.equal(JSON.stringify(findByClass(tree, 'dsafm_picker')).includes(autoLabel), false, `${label}：名单草稿里不再有 auto`);
    assert.equal(env.writes.length, 0, `${label}：移除只暂存，不写库`);
    if (poison) {
      // 非法字段的草稿原样保留，整体草稿仍不可保存——移除 auto 不替用户修正别的字段。
      assert.equal(fieldOf(tree, 'approve-for-me-ctl-reviewer-timeoutMs').props.text, 'abc', `${label}：非法字段的草稿原样保留`);
      assert.equal(findByClass(tree, 'dsafm_save').props.disabled, true, `${label}：移除 auto 不会让非法草稿变得可保存`);
    } else {
      assert.equal(findByClass(tree, 'dsafm_save').props.disabled, false, `${label}：草稿合法时移除后可保存`);
    }
    assert.ok(findByClass(tree, 'dsafm_auto_notice'), `${label}：尚未保存并回读确认，警示不撤下`);
  }
});

test('“查看接管范围”打开安全组并定位到名单字段；目录不可读时警示附带目录读取故障句；不可写时移除置灰', async () => {
  const env = await mountAutoCard({ writable: false, stateOverrides: { triggerPresets: { ...stateWithAutoInList({ readable: false }).triggerPresets } } });
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  const notice = findByClass(tree, 'dsafm_auto_notice');
  const parts = findAllByClass(notice, 'dsafm_riskpart').map((node) => flatText(node));
  assert.deepEqual(parts, [dicts['risk.autoInList'], dicts['card.presets.unavailable']], '目录不可读时多一句目录读取故障句');
  const [locate, remove] = findAllByClass(notice, 'dsafm_locate');
  assert.equal(remove.props.disabled, true, '不可写时移除置灰');
  locate.props.onClick();
  hookIndex = 0;
  tree = render(card.component, props);
  const safetyGroup = findAllByClass(tree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
  const panel = safetyGroup.props.children.find((node) => node?.props?.id === 'dsafm-group-safety');
  assert.equal(panel.props.hidden, false, '定位后安全组展开');
  assert.ok(findByClass(panel, 'dsafm_picker'), '名单字段在场');
  assert.equal(findByClass(panel, 'dsafm_picker').props.id, 'approve-for-me-ctl-trigger-presets', '定位目标就是名单字段的控件');
});

test('多选下拉：目录里的官方 auto 不作为可新增选项；已保存名单含 auto 时才列出该行并标“官方自动审查，不接管”，取消勾选即暂存移除', async () => {
  const env = await mountAutoCard({ saved: ['auto'] });
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  const trigger = findByClass(tree, 'dsafm_picker');
  trigger.props.onClick();
  hookIndex = 0;
  let open = render(card.component, props);
  const options = findAllByClass(open, 'dsafm_option');
  // 目录有 auto-approve 与 auto 两行，但 auto 只因已在名单里才列出：选项共 2 行，其中一行是 auto。
  const autoOption = options.find((node) => JSON.stringify(node).includes('官方自动审查'));
  assert.ok(autoOption, '已在名单里的 auto 可见并带标记');
  assert.equal(JSON.stringify(autoOption).includes('官方自动审查（auto）'), true, '名称按需求第 594 行');
  assert.equal(JSON.stringify(autoOption).includes('不由本插件接管。'), false, '不另加同义说明');
  assert.equal(flatText(findByClass(autoOption, 'dsafm_tag_auto')), '本插件不接管', '标记文字按需求第 594 行');
  // 取消勾选 auto → 暂存空名单，不写库。
  findByClass(autoOption, 'dsafm_check').props.onChange();
  await tick();
  assert.equal(env.writes.length, 0, '取消勾选只暂存');
  hookIndex = 0;
  open = render(card.component, props);
  const after = findAllByClass(open, 'dsafm_option');
  assert.equal(after.find((node) => JSON.stringify(node).includes('官方自动审查')), undefined, '暂存名单不含 auto 时不再列出 auto 行');
  assert.equal(after.length, 1, '只剩目录里的 auto-approve 一行');
  // 名单不含 auto 的新用户：目录里即使有 auto，也不作为可新增选项。
  const env2 = await mountAutoCard({ saved: ['auto-approve'] });
  const card2 = env2.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props2 = { t: (key) => dicts[key] ?? key, scope: env2.scope, rpcCall: env2.rpcCall, ...card2.options.inject() };
  env2.ctx.rpcCall = async (endpoint) => {
    if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...stateWithAutoInList({ presets: ['auto-approve'] }), blockedBy: null } };
    if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: ['auto-approve'] } };
    if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
    return { ok: true, value: {} };
  };
  props2.rpcCall = env2.ctx.rpcCall;
  let tree2 = await expandCard(card2.component, props2);
  findByClass(tree2, 'dsafm_picker').props.onClick();
  hookIndex = 0;
  const open2 = render(card2.component, props2);
  const options2 = findAllByClass(open2, 'dsafm_option');
  assert.equal(options2.length, 1, '目录里的 auto 不作为可新增选项');
  assert.equal(JSON.stringify(open2).includes('官方自动审查'), false, '没有 auto 标记');
});

test('composer：名单含 auto 且当前会话用官方 auto 时，在下拉框旁显示 §6.4 第 610 行原句与设置入口，下拉框禁用不可操作', async () => {
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const opened = [];
    const env = mountComposer({ state: { ...getStateResult({ active: false, blockedBy: 'official-auto', preset: 'auto' }), triggerPresets: stateWithAutoInList().triggerPresets } });
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const dicts = env.dictionaries[0].dicts;
    const props = { t: (key) => dicts[lang][key] ?? key, ...dropdown.options.inject(), openSettings: () => opened.push(lang) };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(dropdown.component, props);
    const text = JSON.stringify(tree);
    const expected = lang === 'zh' ? '当前使用官方自动审查（auto），本插件不生效。' : 'Official Auto (auto) is active. This plugin is inactive in this session.';
    assert.ok(text.includes(expected), `${lang} 显示 §6.4 第 610 行原句`);
    assert.equal(text.includes('插件配置无效'), false, `${lang} 不混入配置阻断句`);
    const warnRow = findByClass(tree, 'dsafm_official_auto');
    assert.ok(warnRow, `${lang} 提醒行在场`);
    assert.equal(warnRow.props.role, 'status', `${lang} 提醒不依赖悬停`);
    assert.equal(warnRow.props.children[0]?.type, primitivesStub.IconWarningOutlineRegular, `${lang} 带醒目图标`);
    // 提醒句是提醒行里的 span 文本（不是整树子串匹配）。
    const warnSpans = findAllByClass(warnRow, 'dsafm_riskpart').length > 0 ? findAllByClass(warnRow, 'dsafm_riskpart') : warnRow.props.children.filter((node) => node?.type === 'span');
    assert.equal(flatText(warnSpans[0]), expected, `${lang} 提醒行 span 文本逐字等于原句`);
    // 下拉框在场但禁用，点击不打开菜单。座位是 Menu 的 anchor（替身不把 anchor 渲染进树）。
    const menu = findNode(tree, primitivesStub.Menu);
    const seat = menu?.props?.anchor;
    assert.ok(seat, `${lang} 下拉框座位在场（不是隐藏）`);
    assert.equal(seat.props.className, 'dsafm_seat');
    assert.equal(seat.props.disabled, true, `${lang} 下拉框不可操作`);
    assert.equal(seat.props['aria-expanded'], false, `${lang} 初始未展开`);
    // 禁用座位的悬停提示与读屏名称也用“本插件不生效”句，不冒充“将独立调用 {model} 审查”（design §10.3）。
    assert.equal(seat.props.title, expected, `${lang} 座位 title 用不生效句`);
    assert.ok(String(seat.props['aria-label']).includes(expected), `${lang} 座位 aria-label 用不生效句`);
    assert.equal(String(seat.props['aria-label']).includes(dicts[lang]['composer.takeoverNext']?.replace('{model}', '').slice(0, 6) ?? '§§'), false, `${lang} aria-label 不含接管句`);
    // 点击不改变 open：以“点击前后的 aria-expanded 一致”判定，不依赖替身里 open 的具体值
    //（同文件其他用例留下的轮询定时器可能改写共享 hookStates）。
    seat.props.onClick();
    hookIndex = 0;
    const afterClick = render(dropdown.component, props);
    assert.equal(findNode(afterClick, primitivesStub.Menu)?.props?.anchor?.props?.['aria-expanded'], false, `${lang} 点击不打开菜单`);
    // 设置入口按钮：有可用入口时提供。
    const settings = findByClass(warnRow, 'dsafm_official_auto_settings');
    assert.ok(settings, `${lang} 有可用入口时提供设置按钮`);
    assert.equal(flatText(settings), dicts[lang]['composer.openSettings'], `${lang} 按钮文案`);
    settings.props.onClick();
    assert.deepEqual(opened, [lang], `${lang} 点击打开插件设置`);
  }
});

test('composer：官方 auto 提醒的“打开插件设置”定位到接管名单字段——设置页挂载后安全组展开、名单字段在场，定位请求一次性取走且不写配置', async () => {
  resetHooks();
  const client = loadClient();
  const saved = ['auto-approve', 'auto'];
  const env = makeCtx({
    currentSession: 's1',
    snapshot: {
      status: 'ready',
      value: { mode: 'rules', trigger: { presets: saved } },
      base: {},
      user: { trigger: { presets: saved } },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...getStateResult({ active: false, blockedBy: 'official-auto', preset: 'auto' }), triggerPresets: stateWithAutoInList().triggerPresets } };
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: saved } };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  assert.equal(card.options.inject().takeLocateField(), null, '点击前没有定位请求');
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const realInject = dropdown.options.inject();
  const requested = [];
  const props = { t: (key) => dicts[key] ?? key, ...realInject, openSettings: (fieldId) => { requested.push(fieldId); realInject.openSettings(fieldId); } };
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  findByClass(tree, 'dsafm_official_auto_settings').props.onClick();
  assert.equal(env.writes.length, 0, '登记定位不写配置');
  // 设置页挂载：安全组展开、名单字段在场；定位请求一次性取走，不写配置。
  resetHooks();
  const cardProps = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  const cardTree = await expandCard(card.component, cardProps);
  const safetyGroup = findAllByClass(cardTree, 'dsafm_group').find((group) => findByClass(group, 'dsafm_group_head')?.props?.['aria-controls'] === 'dsafm-group-safety');
  assert.ok(safetyGroup, '安全组在场');
  const panel = safetyGroup.props.children.find((node) => node?.props?.id === 'dsafm-group-safety');
  assert.equal(panel.props.hidden, false, '设置页挂载后安全组已展开');
  assert.equal(findByClass(panel, 'dsafm_picker').props.id, 'approve-for-me-ctl-trigger-presets', '定位目标就是名单字段的控件');
  assert.equal(card.options.inject().takeLocateField(), null, '定位请求一次性取走');
  assert.equal(env.writes.length, 0, '定位不触发保存');
  assert.deepEqual(requested, ['trigger.presets'], '点击打开设置时登记的定位目标是接管名单字段');
});

test('composer：官方 auto 提醒只在名单同时含 auto 时显示——切到其他预设或名单不含 auto 即消失；没有 openSettings 时不显示按钮', async () => {
  // ① 名单不含 auto：blockedBy=official-auto 也不显示提醒（只隐藏控件）。
  resetHooks();
  let env = mountComposer({ state: { ...getStateResult({ active: false, blockedBy: 'official-auto', preset: 'auto' }), triggerPresets: stateWithAutoInList({ presets: ['auto-approve'] }).triggerPresets } });
  let rendered = await renderComposer(env);
  assert.equal(JSON.stringify(rendered.tree).includes('当前使用官方自动审查'), false, '名单不含 auto 时不显示提醒');
  assert.equal(rendered.menu, undefined, '仍隐藏控件');
  // ② 名单含 auto 但当前会话用其他预设：正常显示控件，无提醒。
  resetHooks();
  env = mountComposer({ state: { ...getStateResult({ active: true, blockedBy: null, preset: 'auto-approve' }), triggerPresets: stateWithAutoInList().triggerPresets } });
  rendered = await renderComposer(env);
  assert.ok(rendered.seat, '其他预设照常显示控件');
  assert.equal(JSON.stringify(rendered.tree).includes('当前使用官方自动审查'), false, '切到其他预设提醒消失');
  assert.equal(rendered.seat.props.disabled, false, '下拉框可操作');
  // ③ 旧服务端没有 triggerPresets 字段：不猜名单，不显示提醒。
  resetHooks();
  env = mountComposer({ state: { ...getStateResult({ active: false, blockedBy: 'official-auto', preset: 'auto' }), triggerPresets: undefined } });
  rendered = await renderComposer(env);
  assert.equal(JSON.stringify(rendered.tree).includes('当前使用官方自动审查'), false, '无 triggerPresets 时不猜名单');
  // ④ 有提醒但没有 openSettings 入口：仍显示提醒句，不显示按钮。
  resetHooks();
  env = mountComposer({ state: { ...getStateResult({ active: false, blockedBy: 'official-auto', preset: 'auto' }), triggerPresets: stateWithAutoInList().triggerPresets } });
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const dicts = env.dictionaries[0].dicts.zh;
  const props = { t: (key) => dicts[key] ?? key, ...dropdown.options.inject() };
  delete props.openSettings;
  render(dropdown.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const tree = render(dropdown.component, props);
  assert.ok(JSON.stringify(tree).includes('当前使用官方自动审查'), '提醒句仍在');
  assert.equal(findAllByClass(tree, 'dsafm_official_auto_settings').length, 0, '没有入口时不显示按钮');
});

test('composer：名单是否含 auto 进刷新签名——blockedBy/preset/active 都不变、只有名单变时提醒随之消失（本会话使用官方 auto）', async () => {
  resetHooks();
  const client = loadClient();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  globalThis.clearInterval = (entry) => {
    if (entry !== undefined) entry.cleared = true;
  };
  try {
    let list = ['auto-approve', 'auto'];
    // 配置无效时不下发生效名单；只改变已保存名单中的 auto。
    const env = makeCtx({
      currentSession: 'sub',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return {
            ok: true,
            value: {
              ...getStateResult({ active: false, blockedBy: 'mode-off', preset: null }),
              triggerPresets: null, currentOfficialAuto: true, savedAutoListed: list.includes('auto'),
            },
          };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = { t: (key) => dicts.zh[key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    assert.ok(JSON.stringify(render(dropdown.component, props)).includes('当前使用官方自动审查'), '名单含 auto 时显示提醒');

    // 仅名单变化：轮询不得被签名去重吞掉，提醒应消失（requirements §6.2 第 406 行“没有这项配置冲突时不显示”）。
    list = ['auto-approve'];
    const poll = timers.find((entry) => entry.ms === 10000);
    assert.ok(poll, '应存在 10 s 回退轮询');
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    const rerendered = render(dropdown.component, props);
    assert.equal(JSON.stringify(rerendered).includes('当前使用官方自动审查'), false, '名单移除 auto 后提醒消失，不保留旧提醒');
    assert.equal(findNode(rerendered, primitivesStub.Menu), undefined, 'blockedBy=official-auto 且名单不含 auto：回到只隐藏控件');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('设置页：保存被宿主拒绝（不推新快照）时 auto 警示保留，不因草稿已去掉 auto 而提前撤下', async () => {
  resetHooks();
  const client = loadClient();
  const saved = ['auto-approve', 'auto'];
  const env = makeCtx({
    mutateRejects: true,
    snapshot: {
      status: 'ready',
      value: { mode: 'rules', trigger: { presets: saved } },
      base: {},
      user: { trigger: { presets: saved } },
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { ...stateWithAutoInList({ presets: saved }), blockedBy: 'official-auto' } };
      if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: saved } };
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts.zh;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
  let tree = await expandCard(card.component, props);
  findAllByClass(findByClass(tree, 'dsafm_auto_notice'), 'dsafm_locate')[1].props.onClick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  findByClass(tree, 'dsafm_save').props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  await tick();
  hookIndex = 0;
  tree = render(card.component, props);
  // 宿主拒绝：快照 revision 不变，getState 不重取，生效层仍含 auto → 警示保留；草稿里的移除仍在。
  assert.ok(findByClass(tree, 'dsafm_auto_notice'), '保存被拒时警示保留');
  assert.equal(findByClass(tree, 'dsafm_auto_notice').props.className.includes('dsafm_riskline'), true);
  assert.equal(JSON.stringify(findByClass(tree, 'dsafm_picker').props.children).includes('官方自动审查'), false, '草稿里的移除不丢');
});

// ───────── auto 警示的数据来源口径：重取失败保留上次名单、auto 不计入缺席预设（requirements §6.1 第 396 行；design §10.2） ─────────

/** getState 的两种失败形态：RPC 拒绝（ok!==true）与传输异常（Promise 拒绝）。 */
const getStateFailures = [
  { label: 'RPC 拒绝', failWith: () => ({ ok: false }) },
  { label: '传输异常', failWith: () => { throw new Error('bridge down'); } },
];

test('设置页：重取 getState 失败时保留上一次取得的名单，auto 警示不消失；下次成功取得不含 auto 的名单后才撤下', async () => {
  for (const { label, failWith } of getStateFailures) {
    resetHooks();
    const client = loadClient();
    // 服务端形态：'auto'＝生效层名单含 auto；'fail'＝getState 失败；'clean'＝生效层名单已不含 auto。
    let phase = 'auto';
    const getStateCalls = [];
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { mode: 'rules', trigger: { presets: ['auto-approve', 'auto'] } },
        base: {},
        user: { trigger: { presets: ['auto-approve', 'auto'] } },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          getStateCalls.push(phase);
          if (phase === 'fail') return failWith();
          const list = phase === 'auto' ? ['auto-approve', 'auto'] : ['auto-approve'];
          return { ok: true, value: { ...stateWithAutoInList({ presets: list }), blockedBy: phase === 'auto' ? 'official-auto' : null } };
        }
        if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: ['auto-approve', 'auto'] } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    assert.ok(findByClass(tree, 'dsafm_auto_notice'), `${label}：名单含 auto 时警示在场`);
    // 设置页打开期间宿主推新修订（如保存了别的字段），而这次 getState 失败：名单保留上次快照，警示仍在。
    phase = 'fail';
    await env.pushSnapshot(() => {});
    hookIndex = 0;
    tree = render(card.component, props);
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(getStateCalls.includes('fail'), true, `${label}：失败期间确实重取过 getState`);
    assert.ok(findByClass(tree, 'dsafm_auto_notice'), `${label}：重取失败后警示仍在，不因读不到而消失`);
    assert.equal(findByClass(tree, 'dsafm_auto_notice').props.className.includes('dsafm_riskline'), true, `${label}：仍是黄色警示行`);
    // 之后成功取得不含 auto 的名单（保存移除并回读）：警示撤下。
    phase = 'clean';
    await env.pushSnapshot((next) => {
      next.value.trigger.presets = ['auto-approve'];
      next.user.trigger.presets = ['auto-approve'];
    });
    hookIndex = 0;
    tree = render(card.component, props);
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    await tick();
    hookIndex = 0;
    tree = render(card.component, props);
    assert.equal(findAllByClass(tree, 'dsafm_auto_notice').length, 0, `${label}：成功回读确认生效层不含 auto 后撤下警示`);
  }
});

test('设置页：首次 getState 就失败时从未取得名单，不凭空显示 auto 警示——已保存名单含 auto 也不猜', async () => {
  for (const { label, failWith } of getStateFailures) {
    resetHooks();
    const client = loadClient();
    const saved = ['auto-approve', 'auto'];
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { mode: 'rules', trigger: { presets: saved } },
        base: {},
        user: { trigger: { presets: saved } },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return failWith();
        if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: stateWithAutoInList().triggerPresets.catalog.presets, configured: saved } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    assert.equal(findAllByClass(tree, 'dsafm_auto_notice').length, 0, `${label}：从未取得名单时不显示警示`);
    assert.equal(JSON.stringify(tree).includes(dicts['risk.autoInList']), false, `${label}：不出现警示原句`);
  }
});

test('名单含 auto 而宿主目录没有 auto（官方自动审查未启用）：组收起时不报“缺席预设”故障，由 auto 警示统一解释；名单另有真正缺席的预设时故障提示照常只列该项', async () => {
  const autoApproveRow = { id: 'auto-approve', label: '自动审批', description: '', isDefault: true, isAuto: false, sandbox: 'workspace-write', approval: 'ask' };
  const mount = async (saved) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: {
        status: 'ready',
        value: { mode: 'rules', trigger: { presets: saved } },
        base: {},
        user: { trigger: { presets: saved } },
        revision: 1,
        writable: true,
      },
      call: async (endpoint) => {
        // getState 的名单按生效层回显；presetCatalog 的目录只有 auto-approve——宿主未提供官方 auto。
        if (endpoint === 'approveForMe/getState') {
          return { ok: true, value: { ...stateWithAutoInList(), triggerPresets: { list: saved, readable: true, catalog: { names: ['auto-approve'], presets: [autoApproveRow] } }, blockedBy: 'official-auto' } };
        }
        if (endpoint === 'approveForMe/presetCatalog') return { ok: true, value: { presets: [autoApproveRow], configured: saved } };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, rpcCall: env.rpcCall, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    return { tree, dicts };
  };
  const missingFaultsIn = (view) => findAllByClass(view.tree, 'dsafm_out_fault').filter((node) => flatText(node).includes(view.dicts['card.presets.missing'].replace('{preset}', 'ghost')));
  const missingPrefix = (view) => view.dicts['card.presets.missing'].split('{preset}')[0];
  // ① 名单含 auto、目录没有 auto：auto 不算缺席，组外无故障提示；黄色警示在场统一解释。
  let view = await mount(['auto-approve', 'auto']);
  assert.equal(missingFaultsIn(view).length, 0, 'auto 不计入缺席预设，组外不报故障');
  assert.equal(JSON.stringify(view.tree).includes(missingPrefix(view)), false, '整棵树没有“缺席预设”文案');
  assert.ok(findByClass(view.tree, 'dsafm_auto_notice'), 'auto 警示在场，统一解释这一项');
  // ② 名单另有真正缺席的 ghost：故障提示照常出现在组外，且只列 ghost。
  view = await mount(['auto-approve', 'auto', 'ghost']);
  const faults = missingFaultsIn(view);
  assert.equal(faults.length, 1, '真正缺席的预设仍在组外报故障');
  assert.equal(flatText(findByClass(faults[0], 'dsafm_out_text')), view.dicts['card.presets.missing'].replace('{preset}', 'ghost'), '缺席清单只列 ghost，不含 auto');
  assert.ok(findByClass(view.tree, 'dsafm_auto_notice'), 'auto 警示同时在场');
});

test('安装状态与首读：loading/incomplete/failed（缺原因）/unknown/getState 失败按 design §10.2 选句，阻断页除重新读取外无操作', async () => {
  const mountInstall = async (install, { failGetState = false } = {}) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules' }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          if (failGetState) return { ok: false, error: 'bridge down' };
          return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install } };
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
    const tree = await expandCard(card.component, props);
    return { tree, text: flatText(tree), dicts: dicts.zh };
  };
  // 首次读取悬置：显示加载句，不空渲染表单也不显示保存入口。
  resetHooks();
  {
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules' }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => (endpoint === 'approveForMe/getState' ? new Promise(() => {}) : { ok: true, value: {} }),
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
    render(card.component, props);
    await tick();
    hookIndex = 0;
    const tree = render(card.component, props);
    const text = flatText(tree);
    assert.ok(text.includes(dicts.zh['install.loading']), 'loading 显示正在读取安装状态…');
    assert.equal(findAllByClass(tree, 'dsafm_group').length, 0, 'loading 不渲染空表单');
    assert.equal(findAllByClass(tree, 'dsafm_save').length, 0, 'loading 无保存入口');
  }
  // incomplete：状态句＋正常可编辑表单。
  const incomplete = await mountInstall({ status: 'incomplete' });
  assert.ok(incomplete.text.includes('安装尚未完成。'), 'incomplete 显示状态句');
  assert.equal(findAllByClass(incomplete.tree, 'dsafm_group').length, 4, 'incomplete 仍渲染四组表单');
  assert.equal(findAllByClass(incomplete.tree, 'dsafm_form_blocked').length, 0, 'incomplete 不是阻断页');
  // failed 缺 detail 时只报安装状态，不补原因。
  const failed = await mountInstall({ status: 'failed', reason: 'unavailable' });
  assert.ok(failed.text.includes('插件未能加载。'), 'failed 显示插件未能加载');
  assert.ok(!failed.text.includes('未提供原因。'), '缺原因时不补句');
  assert.equal(findAllByClass(failed.tree, 'dsafm_group').length, 0, 'failed 不渲染表单');
  assert.equal(findAllByClass(failed.tree, 'dsafm_save').length, 0, 'failed 无保存入口');
  const reread = findAllNodes(failed.tree, (node) => node.type === 'button').find((node) => flatText(node) === failed.dicts['save.reread']);
  assert.ok(reread, 'failed 提供重新读取');
  // unknown 与首读 RPC 失败：无法确认安装状态＋重新读取。
  for (const options of [{ install: { status: 'unknown' } }, { failGetState: true }]) {
    const view = await mountInstall(options.install, { failGetState: options.failGetState === true });
    assert.ok(view.text.includes('无法确认安装状态。'), '无法确认时显示安装状态未知句');
    assert.equal(findAllByClass(view.tree, 'dsafm_group').length, 0, '未知状态不渲染表单');
    assert.ok(findAllNodes(view.tree, (node) => node.type === 'button').some((node) => flatText(node) === view.dicts['save.reread']), '未知状态提供重新读取');
  }
});

test('离开确认与保存区：仅草稿有差异时注册 beforeunload，页面持续显示未保存与离开丢失句；保存失败保留草稿与监听', async () => {
  const run = async ({ mutateRejects = false } = {}) => {
    resetHooks();
    const added = [];
    const removed = [];
    const client = loadClient(SOURCE, {
      addEventListener: (type, fn) => { if (type === 'beforeunload') added.push(fn); },
      removeEventListener: (type, fn) => { if (type === 'beforeunload') removed.push(fn); },
    });
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules', human: { timeoutMs: 300000 } }, base: {}, user: {}, revision: 1, writable: true },
      mutateRejects,
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } } } }
        : { ok: true, value: {} }),
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject() };
    let tree = await expandCard(card.component, props);
    assert.equal(added.length, 0, '无修改不注册 beforeunload');
    const input = findAllByClass(tree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode');
    assert.ok(input, '启用自动审批输入在场');
    input.props.onChange({ target: { value: 'off' } });
    hookIndex = 0;
    tree = render(card.component, props);
    assert.ok(flatText(tree).includes(dicts['card.unsaved']), '页面持续显示有未保存的修改');
    assert.ok(flatText(tree).includes(dicts['card.leaveWarning']), '页面持续显示离开丢失句');
    assert.ok(added.length >= 1, '有草稿差异时注册 beforeunload');
    let prevented = false;
    const result = added[0]({ preventDefault: () => { prevented = true; }, returnValue: 'keep' });
    assert.equal(prevented, true, 'beforeunload 处理器阻止默认行为');
    assert.equal(result, '', 'beforeunload 处理器返回空串兼容宿主');
    if (mutateRejects) {
      const save = findByClass(tree, 'dsafm_save');
      assert.equal(save.props.disabled, false, '有草稿且合法时保存可用');
      save.props.onClick();
      await tick();
      await tick();
      await tick();
      hookIndex = 0;
      const after = render(card.component, props);
      assert.ok(flatText(after).includes(dicts['card.unsaved']), '保存失败保留草稿');
      assert.ok(flatText(after).includes(dicts['card.leaveWarning']), '保存失败后离开丢失句仍在');
      assert.ok(added.length > 0 && removed.length === 0, '保存失败仍保留离开确认');
    } else {
      const save = findByClass(tree, 'dsafm_save');
      save.props.onClick();
      await tick();
      await tick();
      await tick();
      hookIndex = 0;
      const after = render(card.component, props);
      assert.equal(flatText(after).includes(dicts['card.unsaved']), false, '保存成功后未保存提示消失');
      cleanupEffects();
      assert.ok(removed.some((login) => added.includes(login)), '保存成功后清理离开确认监听');
    }
  };
  await run();
  await run({ mutateRejects: true });
});

test('模型提示：熔断原因带计数、回退与实际来源成句、全局默认自身熔断与跟随执行模型熔断用专用句，恢复条件含阈值', async () => {
  const mountState = async (state) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: state };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-9' }, { id: 'glm-5.3' }] }] } };
        if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    return { env, rendered: await renderComposer(env) };
  };
  const base = getStateResult({ active: true, blockedBy: null });
  // 会话所选路由被熔断，确有回退：原因短语 + 改用实际路由（来源） + 恢复条件（阈值取 set 值）。
  const sessionFallback = await mountState({
    ...base,
    sessionModel: 'zai/glm-9',
    effective: 'zai/glm-5.3',
    layer: 'global',
    modelIssues: [{ scope: 'session', configured: 'zai/glm-9', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3', reason: 'route-suspended' }],
    concurrency: { unconfirmedStreams: 3, streamSuspendThreshold: 3, routeSuspended: [{ provider: 'zai', model: 'glm-9', unconfirmedOutstanding: 3 }] },
  });
  let text = flatText(sessionFallback.rendered.tree);
  assert.ok(text.includes('本会话所选的 zai/glm-9 不可用：仍有 3 个模型调用未确认退出，已暂停发起审查。'), '不可用原因用熔断短语并带计数');
  assert.ok(text.includes('改用 zai/glm-5.3（全局默认）。'), '回退句填实际 provider/model 与实际来源');
  assert.ok(text.includes('未确认的模型调用减少到低于 3 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。'), '恢复条件阈值取 streamSuspendThreshold');
  assert.ok(findAllByClass(sessionFallback.rendered.seat, 'dsafm_badge').some((node) => flatText(node) === '已回退'), '回退标识在场');
  // 全局默认自身被熔断且无其他模型：专用句 + 恢复条件，不追加普通无回退句。
  const globalSuspended = await mountState({
    ...base,
    sessionModel: null,
    effective: '',
    effectiveEffort: '',
    layer: 'unavailable',
    globalDefault: 'zai/glm-9',
    modelIssues: [{ scope: 'global', configured: 'zai/glm-9', effectiveLayer: 'unavailable', effectiveModel: '', reason: 'route-suspended' }],
    concurrency: { unconfirmedStreams: 2, streamSuspendThreshold: 2, routeSuspended: [{ provider: 'zai', model: 'glm-9', unconfirmedOutstanding: 2 }] },
  });
  text = flatText(globalSuspended.rendered.tree);
  assert.ok(text.includes('默认审查模型不可用，本次没有其他可用模型。'), '全局默认自身熔断用专用句');
  assert.equal(text.includes('没有其他可用的审查模型。'), false, '不重复普通无回退句');
  assert.ok(text.includes('未确认的模型调用减少到低于 2 个后自动恢复原选择'), '恢复条件句按默认阈值 2 出现');
  // 本就跟随执行模型而被熔断：专用句 + 恢复条件，不追加普通无回退句。
  const followSuspended = await mountState({
    ...base,
    sessionModel: null,
    effective: '',
    effectiveEffort: '',
    layer: 'follow-parent',
    globalDefault: '',
    modelIssues: [{ scope: 'global', configured: '', effectiveLayer: 'unavailable', effectiveModel: '', reason: 'route-suspended' }],
    concurrency: { unconfirmedStreams: 2, streamSuspendThreshold: 2, routeSuspended: [] },
  });
  text = flatText(followSuspended.rendered.tree);
  assert.ok(text.includes('无法用执行助手当前的模型发起独立审查。'), '跟随执行模型熔断用专用句');
  assert.equal(text.includes('没有其他可用的审查模型。'), false, '跟随熔断不重复普通无回退句');
  assert.ok(text.includes('未确认的模型调用减少到低于 2 个后自动恢复原选择'), '跟随熔断恢复条件句仍出现');
});

test('会话选择文件故障行与回退去向：unreadable/damaged/corrupt 三态显示故障句，选择层按不可读处理并照常显示实际接收方与来源', async () => {
  const mountState = async (state) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') return { ok: true, value: state };
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    return renderComposer(env);
  };
  const base = getStateResult({ active: true, blockedBy: null, sessionModel: null, layer: 'global', effective: 'zai/glm-5.3' });
  const unreadable = await mountState({
    ...base,
    sessionStoreState: 'unreadable',
    modelIssues: [{ scope: 'session', configured: '', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3', reason: '未能读取会话的审查模型选择。请检查本地存储。' }],
  });
  let text = flatText(unreadable.tree);
  assert.ok(text.includes('未能读取会话的审查模型选择。请检查本地存储。'), '读取失败故障句');
  assert.ok(text.includes('来源：全局默认'), '故障回退时显示实际来源');
  assert.ok(findAllByClass(unreadable.seat, 'dsafm_badge').some((node) => flatText(node) === '已回退'), '回退标识在场');
  assert.ok(flatText(unreadable.seat).includes('zai/glm-5.3'), '仍显示实际生效模型');
  const damaged = await mountState({
    ...base,
    sessionStoreState: 'damaged',
    modelIssues: [{ scope: 'session', configured: '', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3', reason: '部分会话的审查模型选择已损坏。' }],
  });
  text = flatText(damaged.tree);
  assert.ok(text.includes('部分会话的审查模型选择已损坏。下次保存前，插件会先备份原文件。'), '部分损坏首句');
  assert.ok(text.includes('请重新选择本会话的审查模型。'), '部分损坏次句');
  const corrupt = await mountState({
    ...base,
    sessionStoreState: 'corrupt',
    modelIssues: [{ scope: 'session', configured: '', effectiveLayer: 'global', effectiveModel: 'zai/glm-5.3', reason: '会话模型选择文件已损坏。' }],
  });
  text = flatText(corrupt.tree);
  assert.ok(text.includes('会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。'), '整文件损坏句');
});

test('设置页资料用途说明默认收取：模型行保留问号入口，展开后显示中英两语同一段资料说明', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        mode: 'rules',
        reviewer: {
          model: 'zai/glm-5.3',
          parentModelRules: [{ match: { provider: 'zai' }, target: { provider: 'zai', model: 'glm-5.3' }, effort: 'low' }],
        },
      },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } }, concurrency: { unconfirmedStreams: 1, streamSuspendThreshold: 2, routeSuspended: [{ provider: 'zai', model: 'glm-5.3', unconfirmedOutstanding: 1 }] } } };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    // 资料用途说明移入模型行问号展开区：默认不占页面，点击问号后才显示定稿两句。
    assert.equal(findAllByClass(tree, 'dsafm_datause_body').length, 0, `${lang} 资料说明默认不常驻`);
    assert.equal(JSON.stringify(tree).includes(dicts[lang]['datause.body']), false, `${lang} 收起时不重复显示送审资料告知`);
    findByClass(tree, 'dsafm_datause_help').props.onClick();
    hookIndex = 0;
    const opened = render(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
    const bodies = findAllByClass(opened, 'dsafm_datause_body').map(flatText);
    assert.ok(bodies.includes(dicts[lang]['datause.recommend']), `${lang} 展开后显示推荐句`);
    assert.ok(bodies.includes(dicts[lang]['datause.body']), `${lang} 展开后显示送审资料告知句`);
    assert.ok(findByClass(opened, 'dsafm_datause_region'), `${lang} 问号展开显示资料说明块`);
  }
  // 健康行与 auto 警示在组收起时仍可见：健康行渲染在表单顶部（组外），与分组折叠无关。
  const zhTree = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() });
  const health = findByClass(zhTree, 'dsafm_health');
  assert.ok(health, '健康行在场且位于组外');
  assert.ok(flatText(health).includes('仍有 1 个模型调用未确认退出。'), '健康行显示未确认数');
  assert.ok(flatText(health).includes('未确认的模型调用减少到低于 2 个后自动恢复；若一直未减少到该数量，需重启 DSH。'), '健康行附恢复条件');
});

test('设置页健康行保留位：停用实例留下的在途审查另成一行，{n} 取 globalReserved，上限句只出现一次，全为 0 时隐藏，分组收起时可见', async () => {
  const mountSettings = async (concurrency) => {
    resetHooks();
    const client = loadClient();
    const env = makeCtx({
      snapshot: { status: 'ready', value: { mode: 'rules', reviewer: { model: 'zai/glm-5.3' } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          return { ok: true, value: { takeover: { active: true, blocked: false, reason: null }, modelIssues: [], install: { status: 'complete', fileService: { status: 'available' } }, concurrency } };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts;
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const renderLang = async (lang) => {
      resetHooks();
      const tree = await expandCard(card.component, { t: (key) => dicts[lang][key] ?? key, scope: env.scope, ...card.options.inject() });
      const health = findByClass(tree, 'dsafm_health');
      return { tree, health };
    };
    return { renderLang, dicts };
  };
  const ZH_LIMIT = '供应商实际处理的请求数可能暂时超过你设置的上限。';
  const ZH_RESERVED = '仍有 2 个停用前开始的审查尚未结束，占用着并发名额。';
  const ZH_RESERVED_HINT = '尚未确认后台工作已结束。确认结束后会自动释放名额。若长时间没有变化，请联系 DSH 管理员核实。';
  const countOf = (text, needle) => text.split(needle).length - 1;

  // 1. N=0、无熔断、有保留位：只显示保留位行，不追加供应商超限句或重启提示；{n} 取 globalReserved（不是 reservedSlots 之和 3）。
  const { renderLang, dicts } = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 2 }, { provider: 'zai', model: 'glm-9', count: 1 }], globalReserved: 2,
  });
  let rendered = await renderLang('zh');
  assert.ok(rendered.health, '健康行在表单顶部（组外）可见');
  assert.ok(findByClass(rendered.health, 'dsafm_health_reserved'), '保留位行渲染在健康区（分组收起时仍可见）');
  let lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, [ZH_RESERVED], 'N=0 且无持位原因分类时只显示保留位行');
  assert.equal(lines.includes('仍有 0 个模型调用未确认退出。'), false, 'N=0 不显示未确认计数行');
  assert.equal(lines.includes('未确认的模型调用减少到低于 2 个后自动恢复'), false, '无熔断不显示熔断恢复条件');
  assert.equal(countOf(flatText(rendered.tree), ZH_LIMIT), 0, '仅有保留位不追加供应商超限句');
  // 读屏：保留位行是普通段落文本，与相邻健康行一起可读；没有新的 aria 标签。
  const reservedNode = findByClass(rendered.health, 'dsafm_health_reserved');
  assert.equal(reservedNode.type, 'p', '保留位行是普通段落');
  assert.equal(reservedNode.props.role, undefined, '不加 role');
  assert.equal(reservedNode.props['aria-label'], undefined, '不加 aria-label');
  assert.equal(reservedNode.props['aria-live'], undefined, '不加 aria-live');

  // 2. 服务端没有 globalReserved：{n} 按 reservedSlots[].count 求和。
  const summed = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 2 }, { provider: 'zai', model: 'glm-9', count: 1 }],
  });
  rendered = await summed.renderLang('zh');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, ['仍有 3 个停用前开始的审查尚未结束，占用着并发名额。'], '无 globalReserved 时按 count 求和');

  // 3. N>0 且有保留位：上限句跟在未确认计数行后只出现一次，保留位行之后不再重复；保留位行在熔断行与恢复条件之后。
  const both = await mountSettings({
    unconfirmedStreams: 1, unconfirmedStreamsOverflowed: 0, streamSuspendThreshold: 2,
    routeSuspended: [{ provider: 'zai', model: 'glm-9', unconfirmedOutstanding: 2 }],
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 1 }], globalReserved: 1,
  });
  rendered = await both.renderLang('zh');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, [
    '仍有 1 个模型调用未确认退出。',
    ZH_LIMIT,
    'zai/glm-9：已暂停发起审查（仍有 2 个模型调用未确认退出）',
    '未确认的模型调用减少到低于 2 个后自动恢复；若一直未减少到该数量，需重启 DSH。',
    '仍有 1 个停用前开始的审查尚未结束，占用着并发名额。',
  ], 'N>0 时上限句只跟在未确认计数行后，保留位行在熔断行与恢复条件之后');
  assert.equal(countOf(flatText(rendered.tree), ZH_LIMIT), 1, 'N>0 时上限句不因保留位行重复');

  // 3b. N 缺失（服务端没有给 unconfirmedStreams）+ 有熔断 + 有保留位：上限句由熔断分支追加一次，保留位行之后不再重复。
  const noTotal = await mountSettings({
    streamSuspendThreshold: 2,
    routeSuspended: [{ provider: 'zai', model: 'glm-9', unconfirmedOutstanding: 2 }],
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 1 }], globalReserved: 1,
  });
  rendered = await noTotal.renderLang('zh');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, [
    'zai/glm-9：已暂停发起审查（仍有 2 个模型调用未确认退出）',
    '未确认的模型调用减少到低于 2 个后自动恢复；若一直未减少到该数量，需重启 DSH。',
    ZH_LIMIT,
    '仍有 1 个停用前开始的审查尚未结束，占用着并发名额。',
  ], 'N 缺失时上限句跟在熔断恢复条件后一次，保留位行后不重复');

  // 4. 全为 0：保留位行、上限句都不显示；健康行整体不渲染（N=0 且无保留位时不显示上限句）。
  const none = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [], globalReserved: 0,
  });
  rendered = await none.renderLang('zh');
  assert.equal(rendered.health, undefined, 'N=0、无熔断、无保留位时没有健康行');
  assert.equal(flatText(rendered.tree).includes(ZH_LIMIT), false, 'N=0 且无保留位时不显示上限句');
  assert.equal(flatText(rendered.tree).includes('停用前开始的审查'), false, 'reservedSlots 全为 0 时保留位行隐藏');

  // 5. reservedSlots 条目 count 为 0 或形状不对时不计入；globalReserved 为 0 时回退到求和。
  const zeroCount = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 0 }, { provider: 'zai', model: 'glm-9' }, null], globalReserved: 0,
  });
  rendered = await zeroCount.renderLang('zh');
  assert.equal(rendered.health, undefined, 'count 为 0 与形状不对的条目不触发保留位行');

  // 6. 英文一次：{n} 取 globalReserved，仅有保留位时只显示保留位句。
  rendered = await renderLang('en');
  assert.ok(findByClass(rendered.health, 'dsafm_health_reserved'), '英文保留位行在健康区可见');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, [
    '2 reviews started before the plugin was stopped have not yet finished and still occupy concurrency slots.',
  ], '英文仅有保留位时只显示保留位句');

  // 7. 按 reasonCounts 区分：仅 model-wait 只显示保留位行；有非模型持位原因才追加建议句。
  const modelOnly = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 1, reasonCounts: { 'model-wait': 1, investigation: 0, 'host-read': 0, 'other-work': 0 } }], globalReserved: 1,
  });
  rendered = await modelOnly.renderLang('zh');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, ['仍有 1 个停用前开始的审查尚未结束，占用着并发名额。'], '仅 model-wait 不追加非模型建议句');
  const nonModel = await mountSettings({
    unconfirmedStreams: 0, unconfirmedStreamsOverflowed: 0, routeSuspended: [], streamSuspendThreshold: 2,
    reservedSlots: [{ provider: 'zai', model: 'glm-5.3', count: 1, reasonCounts: { 'model-wait': 0, investigation: 1, 'host-read': 0, 'other-work': 0 } }], globalReserved: 1,
  });
  rendered = await nonModel.renderLang('zh');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, ['仍有 1 个停用前开始的审查尚未结束，占用着并发名额。', ZH_RESERVED_HINT], '非模型持位原因追加建议句，不提示重启恢复模型路由');
  assert.equal(countOf(flatText(rendered.tree), ZH_LIMIT), 0, '仅有保留位与非模型工作时不追加供应商超限句');
  rendered = await nonModel.renderLang('en');
  lines = findAllByClass(rendered.health, 'dsafm_health_line').map(flatText);
  assert.deepEqual(lines, [
    '1 reviews started before the plugin was stopped have not yet finished and still occupy concurrency slots.',
    'The background work has not been confirmed to have ended. Its slots will be released once it ends. If this persists, ask your DSH administrator to check.',
  ], '英文非模型持位原因同样追加建议句');
  for (const key of ['health.reservedTotal', 'health.reservedRecovery']) assert.ok(dicts.en[key], `字典缺 ${key}`);
});

test('记录详情（v7/v8）：模型来源与回退原因、无回退实际写无、理由保存截断独立显示', async () => {
  // 展开首行按列表行 approvalId 拉详情；mountReviewDetail 返回的详情以行 apR 构造，
  // 这里用同一行覆盖字段，避免详情与展开行错配。
  const detail = await mountReviewDetail(
    {},
    {
      record: traceDetail({
        toolName: 'run_code',
        actualProvider: null,
        actualModel: null,
        requestedProvider: 'zai',
        requestedModel: 'glm-9',
        fallbackReason: 'route-suspended',
        fallbackRecovery: 'unconfirmed-exit-or-host-restart',
        modelSource: 'follow-parent',
        rationaleTruncated: true,
        truncated: false,
      }),
    },
  );
  assert.ok(detail.blockText.includes('原选 zai/glm-9，route-suspended'), '显示原选路由与记录保存的回退原因');
  assert.ok(detail.blockText.includes('模型选择来源') === false && detail.blockText.includes('跟随执行助手的模型'), '来源按实际层显示');
  assert.ok(detail.blockText.includes('无'), '无回退接收方时实际路由写「无」');
  assert.ok(!detail.blockText.includes('请求的模型：'), '不再有旧「请求的模型：」整行');
  assert.ok(detail.blockText.includes('仅保存了部分判断理由。'), '理由保存截断独立显示');
  assert.ok(!detail.blockText.includes('模型达到生成上限，未能给出完整结论。'), '不把理由保存截断写成生成上限');
  // 旧记录缺 fallbackRecovery 时不补造恢复条件行（该行已随新详情布局退役）。
  const old = await mountReviewDetail({}, {
    record: traceDetail({ fallbackReason: 'route-suspended', fallbackRecovery: null, streamSuspendThreshold: 3 }),
  });
  assert.ok(!old.blockText.includes('恢复条件：'), '没有 fallbackRecovery 时不显示恢复条件');
  assert.ok(!old.blockText.includes('检查范围'), '检查范围行已随新详情布局退役');
});
test('审查视图分页：触底加载更早记录、逐页去重、已加载数与已知总数分列，读到最早一条即停', async () => {
  resetHooks();
  const client = loadClient();
  const rows = Array.from({ length: 25 }, (_, index) => traceRow({
    approvalId: `page${index + 1}`,
    callId: `call_page${index + 1}`,
    toolName: `T${index + 1}`,
  }));
  const pageOf = (from, to) => rows.slice(from - 1, to);
  const calls = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      if (endpoint === 'approveForMe/traceRecords') {
        calls.push(args?.cursor ?? null);
        if (args?.cursor === undefined) return { ok: true, value: { status: 'ok', records: pageOf(21, 25), hasUnpersisted: false, hasMore: true, cursor: 'p2', readState: 'complete' } };
        if (args.cursor === 'p2') return { ok: true, value: { status: 'ok', records: pageOf(16, 20), hasUnpersisted: false, hasMore: true, cursor: 'p3', readState: 'complete' } };
        if (args.cursor === 'p3') return { ok: true, value: { status: 'ok', records: pageOf(11, 15), hasUnpersisted: false, hasMore: true, cursor: 'p4', readState: 'complete' } };
        if (args.cursor === 'p4') return { ok: true, value: { status: 'ok', records: pageOf(6, 10), hasUnpersisted: false, hasMore: true, cursor: 'p5', readState: 'complete' } };
        return { ok: true, value: { status: 'ok', records: pageOf(1, 5), hasUnpersisted: false, hasMore: false, cursor: null, readState: 'complete' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  const buttonByText = (tree, text) => findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === text)[0];
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  let text = JSON.stringify(tree);
  assert.ok(text.includes('已加载 5 条'), '总数未知时只报已加载数');
  assert.ok(text.includes('加载更早记录'));
  assert.ok(!text.includes('共 25 条'), '未读到最早前不冒充已知总数');
  for (let page = 0; page < 4; page += 1) {
    buttonByText(tree, '加载更早记录').props.onClick();
    hookIndex = 0;
    tree = render(view.component, props);
    assert.ok(JSON.stringify(tree).includes('正在读取更早的记录…'), '读取期间给出进行中说明');
    await tick();
    await tick();
    hookIndex = 0;
    tree = render(view.component, props);
    text = JSON.stringify(tree);
  }
  assert.deepEqual(calls, [null, 'p2', 'p3', 'p4', 'p5'], '只按服务端游标逐页读取');
  assert.ok(text.includes('共 25 条'), '读到最早后报已知总数');
  assert.ok(text.includes('已到最早的记录。'), '已核实读到最早一条');
  assert.equal(buttonByText(tree, '加载更早记录'), undefined, '没有更早记录时不显示假翻页按钮');
  const toolOrder = ['T25', 'T20', 'T16', 'T11', 'T6', 'T1'].map((tool) => text.indexOf(`\"${tool}\"`));
  assert.ok(toolOrder.every((at, index) => at >= 0 && (index === 0 || at > toolOrder[index - 1])), '新记录在前，逐页向更早连续排列');
});

test('审查视图关闭：先读显示状态，不为隐藏视图读取历史；保留旧视图也不读', async () => {
  resetHooks();
  const client = loadClient();
  let listReads = 0;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: false, turnSummary: true } } };
      if (endpoint === 'approveForMe/traceRecords') {
        listReads += 1;
        return { ok: true, value: { status: 'ok', records: [], hasUnpersisted: false } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes(REVIEW_TEXT['view.disabled']), '关闭态只说明视图已关闭');
  assert.equal(listReads, 0, '关闭时不读取历史列表');
  // 宿主保留旧视图再渲染一次（切会话、刷新或重连的等价形态）仍不得读历史。
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes(REVIEW_TEXT['view.disabled']));
  assert.equal(listReads, 0, '保留的旧视图也不得重新读取历史');
});

test('审查详情无权读取：按事实说明无权限，不给无效重试，不显示正文', async () => {
  resetHooks();
  const client = loadClient();
  const row = traceRow({ approvalId: 'apDenied', callId: 'call_D', toolName: 'pwsh-D' });
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'failed', record: null, reason: 'not-authorized', permissionDenied: true, fieldState: 'no-permission' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const text = JSON.stringify(tree);
  assert.ok(text.includes(REVIEW_TEXT['detail.noPermission']), '无权读取按事实说明');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['view.retry']).length, 0, '无权限不给无效重试');
});

test('长详情原地展开与续读：预览→展开→继续→全部显示，失败保留已显示文本', async () => {
  resetHooks();
  const client = loadClient();
  const preview = 'A'.repeat(512);
  const first = 'B'.repeat(4096);
  const second = 'C'.repeat(4392);
  const row = traceRow({ approvalId: 'apLong', callId: 'call_L', toolName: 'pwsh-L' });
  const detail = traceDetail({
    approvalId: 'apLong',
    callId: 'call_L',
    rationale: '理由',
    prompt: preview,
    fields: [{ field: 'prompt', version: 'v1', totalChars: 9000, previewChars: 512, savedPart: false, unknownComplete: false }],
  });
  let segmentCalls = 0;
  let failNext = false;
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'full', ownView: true, turnSummary: true } } };
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: [row], hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') {
        if (args?.field !== 'prompt') return { ok: true, value: { status: 'ok', record: detail, fields: detail.fields } };
        segmentCalls += 1;
        if (failNext) {
          failNext = false;
          return { ok: false, error: { code: 'gateway/internal', message: 'read interrupted', details: {} } };
        }
        if (args.offset === 512) return { ok: true, value: { status: 'ok', record: null, segment: { field: 'prompt', offset: 512, nextOffset: 4608, text: first, totalChars: 9000, complete: false, version: 'v1', savedPart: false, unknownComplete: false }, fieldState: 'more' } };
        return { ok: true, value: { status: 'ok', record: null, segment: { field: 'prompt', offset: 4608, nextOffset: 9000, text: second, totalChars: 9000, complete: true, version: 'v1', savedPart: false, unknownComplete: false }, fieldState: 'complete' } };
      }
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  findAllByClass(tree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const promptTab = findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['drawer.prompt'])[0];
  assert.ok(promptTab, '第三层抽屉默认收起：系统提示词抽屉标签在场');
  promptTab.props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  const savedButton = () => findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['detail.showSaved'])[0];
  assert.ok(savedButton(), '长字段先给预览并给展开入口');
  savedButton().props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes(REVIEW_TEXT['detail.loadingMore']), '读取后续时说明正在读取');
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes(first), '展开后读到下一段');
  const more = findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['detail.showMore'])[0];
  assert.ok(more, '还有未读内容时给继续查看入口');
  // 下一段读取失败：保留已显示的预览与上一段，提示失败并允许重试同一位置。
  failNext = true;
  more.props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  assert.ok(JSON.stringify(tree).includes(REVIEW_TEXT['detail.moreFailed']), '段读取失败说明已显示部分仍可查看');
  assert.ok(JSON.stringify(tree).includes(preview), '失败保留已显示的预览');
  assert.ok(JSON.stringify(tree).includes(first), '失败保留已显示的上一段');
  const retry = findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['detail.retryMore'])[0];
  assert.ok(retry, '读取后续失败可重试');
  failNext = false;
  retry.props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const textNode = findAllByClass(tree, 'dsafm_review_text').find((node) => typeof node.props?.children === 'string' && node.props.children.startsWith('A'.repeat(16)));
  assert.equal(textNode?.props?.children, preview + first + second, '展开后显示已保存的全部内容（预览与续读连续拼接）');
  assert.ok(JSON.stringify(tree).includes(REVIEW_TEXT['detail.allShown']), '读完声明已显示全部可读内容');
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && String(node.props?.children ?? '') === REVIEW_TEXT['detail.showMore']).length, 0, '读完不再提供继续查看');
  assert.ok(JSON.stringify(tree).includes(REVIEW_TEXT['detail.collapse']), '展开态可收起');
  assert.equal(segmentCalls, 3, '读取三段：首段成功、失败重试同一位置一次、末段成功');
});

test('ISS-728：人工拒绝归入「仅拒绝与故障」，方向键切换后焦点跟随选中页签', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [
    traceRow({ approvalId: 'apHd', callId: 'cHd', toolName: 'pwsh', finalOutcome: 'rejected', decisionSource: 'human' }),
    traceRow({ approvalId: 'apHa', callId: 'cHa', toolName: 'edit', finalOutcome: 'allowed-once', decisionSource: 'human' }),
    traceRow({ approvalId: 'apMd', callId: 'cMd', toolName: 'pwsh', finalOutcome: 'rejected', decisionSource: 'model' }),
  ];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { status: 'ok', records: rows, hasUnpersisted: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { status: 'ok', record: null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, ...view.options.inject() };
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  let tree = render(view.component, props);
  const tab = (id) => findAllByClass(tree, 'dsafm_filter').find((node) => node.props.children === id);
  tab('仅拒绝与故障').props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  const deniedText = JSON.stringify(tree);
  assert.match(deniedText, /人工拒绝/, '人工拒绝进入拒绝筛选');
  assert.match(deniedText, /模型拒绝/, '模型拒绝仍在拒绝筛选');
  assert.match(deniedText, /共 2 条/, '人工允许不进入拒绝筛选');
  assert.equal(deniedText.includes('人工允许'), false, '人工允许被过滤');
  const filterIndex = findAllByClass(tree, 'dsafm_filter').findIndex((node) => node.props['aria-selected'] === true);
  assert.equal(filterIndex, 1, '当前选中「仅拒绝与故障」');
  const focused = [];
  const filters = findAllByClass(tree, 'dsafm_review_filters')[0];
  filters.props.onKeyDown({
    key: 'ArrowRight',
    preventDefault: () => {},
    currentTarget: { querySelectorAll: () => [0, 1, 2].map((index) => ({ focus: () => focused.push(index) })) },
  });
  assert.deepEqual(focused, [2], '方向键切到下一筛选后焦点跟到该页签');
  hookIndex = 0;
  tree = render(view.component, props);
  const tabs = findAllByClass(tree, 'dsafm_filter');
  assert.equal(tabs[2].props['aria-selected'], true, '选中态与焦点目标一致');
  assert.equal(tabs.map((node) => node.props.tabIndex).join(','), '-1,-1,0', '只有选中项进入 Tab 顺序');
  tabs[2].props.onClick();
  hookIndex = 0;
  tree = render(view.component, props);
  const humanText = JSON.stringify(tree);
  assert.match(humanText, /人工拒绝/, '人工拒绝同时保留在人工筛选');
  assert.match(humanText, /人工允许/, '人工允许在人工筛选');
  assert.equal(humanText.includes('模型拒绝'), false, '人工筛选不含模型拒绝');
  assert.match(humanText, /共 2 条/, '人工筛选共两条人工决定');
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /dsafm_review_bar\{[^}]*app-region:no-drag/u, '审查顶栏避开宿主拖拽热区');
});

test('ISS-682、卡片细节：转人工单图标、窄屏模型与倒计时分开显示、执行目录仅在工具另设时显示', async () => {
  resetHooks();
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.equal(source.includes('dsafm_dock_strip::before'), false, '转人工顶条不再额外叠加第二个图标');
  assert.match(source, /dsafm_dock_cmdwrap>\.dsafm_button\{[^}]*padding:/u, '展开参数后的收起按钮补足内边距');
  const human = mountLimitDock({ entries: [dockEntry({
    cause: 'deny', reason: 'r', cwd: 'D:\\tool-other', sessionCwd: 'D:\\session', toolName: 'write', actionKind: 'arguments', command: '{"file_path":"rel.txt"}',
  })] });
  let rendered = await renderDockDict(human.env, 's1');
  const strip = findByClass(rendered.tree, 'dsafm_dock_strip');
  assert.equal(findAllByClass(strip, 'dsafm_dot').length, 1, '转人工顶条只保留一个状态图标');
  const stripRule = source.match(/\.dsafm_dock_strip\{[^}]*\}/u)?.[0] ?? '';
  assert.match(stripRule, /color:var\(--dsafm-warn-text\)/u, '转人工顶条用可变高对比警示文字色');
  assert.match(rendered.text, /执行目录/u, '工具另设目录时显示执行目录');
  assert.match(rendered.text, /D:\\\\tool-other/u, '显示工具实际执行目录');
  resetHooks();
  const same = mountLimitDock({ entries: [dockEntry({
    cause: 'deny', reason: 'r', cwd: 'D:\\session', sessionCwd: 'D:\\session', toolName: 'write', actionKind: 'arguments', command: '{"file_path":"rel.txt"}',
  })] });
  rendered = await renderDockDict(same.env, 's1');
  assert.equal(rendered.text.includes('执行目录'), false, '与会话目录相同时不重复显示执行目录');
  resetHooks();
  const reviewing = mountLimitDock({ entries: [dockEntry({
    state: 'reviewing', stage: 'reviewing', cause: null, reason: '', deadlineAt: Date.now() + 60_000, remainingMs: 12_000,
    model: { provider: 'zai', model: 'glm-5.3-very-long-model-name' }, toolName: 'write', actionKind: 'arguments', command: '{"x":1}',
  })] });
  rendered = await renderDockDict(reviewing.env, 's1');
  const compact = findByClass(rendered.tree, 'dsafm_compact_bar');
  assert.ok(compact, '简洁状态条在场');
  assert.equal(findAllByClass(compact, 'dsafm_compact_model').length, 1, '模型名独立成段以便先压缩');
  assert.match(flatText(findByClass(compact, 'dsafm_compact_model')), /glm-5\.3-very-long-model-name/u);
  assert.match(flatText(findByClass(compact, 'dsafm_compact_remaining')), /还剩 \d+ 秒/u, '剩余秒数独立成段，不被模型名截掉');
  assert.match(source, /\.dsafm_compact_model\{[^}]*text-overflow:ellipsis/u, '窄屏先省略模型名');
  assert.match(source, /\.dsafm_compact_remaining\{[^}]*flex:none/u, '倒计时保持完整不收缩');
});

test('ISS-715：详情按完整动作展开与复制，超长截断/脱敏失败明确标注', async () => {
  const row = traceRow({ approvalId: 'apFull', callId: 'cFull', toolName: 'write', finalOutcome: 'allowed-once', decisionSource: 'model' });
  const tail = 'TAIL_MARKER_AFTER_240';
  const full = JSON.stringify({ file_path: 'D:\\out\\report.txt', content: `${'A'.repeat(260)}${tail}` }, null, 2);
  const record = traceDetail({
    ...row, toolArgsSummary: `${'A'.repeat(240)}…`, toolArgsFull: full, actionKind: 'arguments', capture: 'summary',
  });
  const mounted = await mountReviewDetail({ records: [row] }, { record });
  assert.equal(JSON.stringify(mounted.detailTree).includes(tail), false, '默认折叠时只显示摘要');
  const expand = findAllByClass(mounted.detailTree, 'dsafm_cmdbox_wrap')[0];
  const expandButton = findAllByClass(expand, 'dsafm_button')[0];
  assert.ok(expandButton, '详情提供展开完整参数入口');
  expandButton.props.onClick();
  hookIndex = 0;
  const opened = render(mounted.view.component, mounted.props);
  assert.ok(JSON.stringify(opened).includes(tail), '展开后显示完整参数尾部');
  const copyButton = findAllByClass(opened, 'dsafm_copybtn')[0];
  assert.ok(copyButton, '完整参数可复制');
  const truncated = traceDetail({ ...record, toolArgsTruncated: true });
  const clipped = await mountReviewDetail({ records: [row] }, { record: truncated });
  assert.match(clipped.detailText, /完整参数超过记录上限，已截断/u, '截断时明确标注');
});

test('次要文字对比度：关联命令/操作参数/申请理由与设置页说明用浅色实际 token 计算达到 4.5:1，深色不退化', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  // 宿主 design-platform.css 的实际 token 值（浅色 label-secondary=neutral-bluish-700、
  // label-tertiary=neutral-bluish-600；深色 label-secondary=neutral-bluish-300）。
  const LIGHT_SECONDARY = [97, 102, 107];
  const LIGHT_TERTIARY = [129, 133, 140];
  const DARK_SECONDARY = [207, 211, 214];
  const LIGHT_BG_LAYER_2 = [255, 255, 255];
  const LIGHT_BG_MODULE = [245, 246, 247];
  const DARK_BG_LAYER_2 = [44, 44, 46];
  const DARK_BG_LAYER_3 = [53, 54, 56];
  const channel = (value) => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  const contrast = (foreground, background) => {
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  const ruleOf = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const match = source.match(new RegExp(`\\.${escaped}\\{([^}]*)\\}`, 'u'));
    assert.ok(match, `${selector} 规则在场`);
    return match[1];
  };
  assert.ok(contrast(LIGHT_SECONDARY, LIGHT_BG_LAYER_2) >= 4.5, '浅色次级 token 在白底达到 4.5:1');
  assert.ok(contrast(LIGHT_SECONDARY, LIGHT_BG_MODULE) >= 4.5, '浅色次级 token 在模块底达到 4.5:1');
  assert.ok(contrast(DARK_SECONDARY, DARK_BG_LAYER_2) >= 4.5, '深色次级 token 在层二底达到 4.5:1');
  assert.ok(contrast(DARK_SECONDARY, DARK_BG_LAYER_3) >= 4.5, '深色次级 token 在层三底达到 4.5:1');
  assert.ok(contrast(LIGHT_TERTIARY, LIGHT_BG_LAYER_2) < 4.5, '浅色旧三级 token 确实不达 4.5:1（不能继续用于正文小字）');
  for (const selector of ['dsafm_dock_cmdlabel', 'dsafm_dock_reason', 'dsafm_dock_reasonlabel', 'dsafm_readonly', 'dsafm_rp_state', 'dsafm_hint', 'dsafm_picker_meta', 'dsafm_option_sub', 'dsafm_f_hint', 'dsafm_cmdbox_note', 'dsafm_dock_cmdmissing', 'dsafm_dock_cmdissue_ended', 'dsafm_dock_stale', 'dsafm_limit_action', 'dsafm_dock_notice', 'dsafm_review_count', 'dsafm_review_absent', 'dsafm_review_hint']) {
    assert.ok(ruleOf(selector).includes('color:var(--dsw-alias-label-secondary)'), `${selector} 使用达标次级 token（浅色 ≥4.5，深色 normal）`);
  }
  assert.ok(source.includes('#approve-for-me-ctl-reviewer-timeoutMs-message,#approve-for-me-ctl-concurrency-max-message{color:var(--dsw-alias-label-secondary)}'), '两处宿主数字字段提示定向改用达标次级 token（仅此两处，保留宿主 .hint 类不动）');
  assert.ok(contrast(LIGHT_TERTIARY, LIGHT_BG_LAYER_2) < 4.5 && contrast(LIGHT_SECONDARY, LIGHT_BG_LAYER_2) >= 4.5, '宿主旧 hint 三级 token 不达 4.5，改用次级 token 达标');
});

test('窄屏选模触发器：保留模型与档位结构供窄容器隐藏前缀和模型默认括号，菜单当前来源两语一致', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true,
            active: true,
            preset: 'auto-approve',
            sessionModel: null,
            sessionEffort: '',
            globalDefault: 'zai/glm-5.3',
            globalEffort: '',
            modelIssues: [],
            effective: 'zai/glm-5.3',
            effectiveEffort: '',
            layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const mount = async (dict) => {
    resetHooks();
    const props = { t: (key) => dict[key] ?? key, ...dropdown.options.inject() };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return render(dropdown.component, props);
  };
  const zhTree = await mount(dicts.zh);
  const zhWrap = findByClass(zhTree, 'dsafm_seatwrap');
  const zhSeat = findNode(zhTree, primitivesStub.Menu).props.anchor;
  assert.equal(flatText(findByClass(zhSeat, 'dsafm_seat_prefix')), '审查模型：', '前缀独立成段供窄容器隐藏');
  assert.equal(flatText(findByClass(zhSeat, 'dsafm_seat_model')), '审查模型：zai/glm-5.3', '宽屏模型段仍含完整前缀');
  assert.equal(flatText(findByClass(zhSeat, 'dsafm_seat_effort_suffix')), '（模型默认）', '默认括号独立成段供窄容器隐藏');
  assert.equal(flatText(findByClass(zhSeat, 'dsafm_seat_effort')), ' · 自动（模型默认）', '宽屏档位段保持完整默认文案');
  const zhSource = findNode(zhWrap, primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.equal(zhSource.text, dicts.zh['composer.currentSource'].replace('{source}', dicts.zh['layer.global']), '菜单顶部标签项按宿主 MenuLabel 契约以 text 显示当前实际来源');
  assert.equal(zhSource.label, undefined, '标签项不写宿主不识别的 label 字段');
  const enTree = await mount(dicts.en);
  const enSeat = findNode(enTree, primitivesStub.Menu).props.anchor;
  assert.equal(flatText(findByClass(enSeat, 'dsafm_seat_prefix')), 'Review model: ', '英文前缀独立成段');
  assert.equal(flatText(findByClass(enSeat, 'dsafm_seat_model')), 'Review model: zai/glm-5.3');
  assert.equal(flatText(findByClass(enSeat, 'dsafm_seat_effort_suffix')), ' (model default)', '英文默认括号独立成段');
  assert.equal(flatText(findByClass(enSeat, 'dsafm_seat_effort')), ' · Auto (model default)', '英文宽屏档位段完整');
  const enSource = findNode(findByClass(enTree, 'dsafm_seatwrap'), primitivesStub.Menu).props.items.find((item) => item.id === '__source_note__');
  assert.equal(enSource.text, dicts.en['composer.currentSource'].replace('{source}', dicts.en['layer.global']), '英文菜单顶部当前来源');
  assert.equal(enSource.label, undefined, '英文标签项同样只用 text');
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.equal(source.includes('@container dsafmseat'), false, '不再用座位自身容器查询判断窄屏');
  assert.equal(source.includes('.dsafm_seatwrap{container-type:inline-size;container-name:dsafmseat}'), false, '包裹层不设尺寸容器，避免 flex 子项塌缩');
  assert.ok(source.includes('"@media (width < 520px){.dsafm_seat_prefix,.dsafm_seat_effort_suffix{display:none}}"'), '视口 <520px 隐藏前缀与模型默认括号，保留模型名');
  assert.ok(source.includes('.dsafm_seatwrap{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0;flex:1 1 0;max-width:100%}'), '座位包裹层作为 flex 项占用剩余宽度并允许收缩');
  assert.ok(source.includes('"div:has(> [data-slot=\\"conversation.input.left\\"] .dsafm_seatwrap){flex:1 1 0;min-width:0}"'), '宿主工具行容器占剩余宽度并允许收缩，右侧模型/发送不被挤到第二行');
  assert.ok(source.includes('.dsafm_seat{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:none;border-radius:14px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer;min-width:0;max-width:min(100%, calc(100vw - 156px))}'), '座位宽度受包裹层与视口上限约束');
  assert.ok(source.includes('.dsafm_seat_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '模型段可收缩并省略自身文本');
  assert.ok(source.includes('.dsafm_compact_sep{margin:0 4px}'), '紧凑状态条分隔点两侧留 4px');
});

test('ISS-713 保存延迟期间手动重新读取确认生效：立即显示新值与摘要，迟到旧响应不覆盖新草稿', async () => {
  const timers = fakeSaveTimers();
  try {
    let configEffective;
    const h = await mountIss713({
      call: async (endpoint) => (endpoint === 'approveForMe/getState'
        ? { ok: true, value: configEffective === undefined ? {} : { configEffective } }
        : { ok: true, value: {} }),
    });
    const field = () => findAllNodes(h.current, (node) => node.type === primitivesStub.SettingsValueField && node.props.id === 'approve-for-me-ctl-concurrency-max')[0];
    const summaries = () => findAllByClass(h.current, 'dsafm_group_summary').map(flatText).join(' | ');
    const maxPrefix = h.t('summary.concurrency').split('{max}')[0];
    assert.equal(field().props.text, '4', '初始输入框为旧值 4');
    ISS713.editNumber(h.current, 'approve-for-me-ctl-concurrency-max', '9');
    await h.step();
    const gate = deferred();
    h.env.scope.mutate = () => gate.promise;
    await h.clickSave();
    timers.advance(10000);
    await h.step();
    assert.ok(h.statusText().includes(h.t('save.status.noResponse')), '前置：保存响应延迟显示无响应句');
    configEffective = { concurrency: { max: 9 } };
    h.rereadBtn().props.onClick();
    await tick();
    await tick();
    h.draw();
    assert.equal(field().props.text, '9', '重新读取确认生效后输入框立即显示新值');
    assert.ok(summaries().includes(`${maxPrefix}9`), '重新读取确认生效后摘要立即显示生效值');
    assert.ok(h.statusText().includes(h.t('save.status.saved')), '确认生效后显示已保存');
    ISS713.editNumber(h.current, 'approve-for-me-ctl-concurrency-max', '12');
    await h.step();
    assert.equal(field().props.text, '12', '确认后新草稿显示 12');
    gate.resolve(true);
    await h.step();
    await h.step();
    assert.equal(field().props.text, '12', '迟到旧响应不覆盖新草稿');
    assert.ok(summaries().includes(`${maxPrefix}9`), '摘要保持已确认生效值 9，不因新草稿或迟到旧响应回滚');
  } finally {
    timers.restore();
  }
});

test('ISS-702 服务未加载：识别真实错误对象/抛出文本，设置页、composer 与待审批卡显示明确重启提示，普通读取失败不误报', async () => {
  const serviceUnavailable = { ok: false, error: { code: 'gateway/service-unavailable', message: 'Service "approveForMe" is not available', details: [] } };
  const definitionUnavailable = { ok: false, error: { code: 'gateway/definition-unavailable', message: 'Fiber service definition unavailable', details: [{ reason: 'not ready' }] } };
  const unavailableString = 'approveForMe/getState: {"code":"gateway/service-unavailable","message":"Service \\"approveForMe\\" is not available"}';
  const notFoundText = '"not found" is not valid JSON';
  const mountSettings = async ({ lang = 'zh', getState, presetCatalog, firstStateValue } = {}) => {
    resetHooks();
    const client = loadClient();
    let stateCalls = 0;
    const env = makeCtx({
      snapshot: { status: 'ready', value: { language: { ui: 'zh' } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          stateCalls += 1;
          if (typeof getState === 'function') return getState(stateCalls);
          if (getState !== undefined) return getState;
          return { ok: true, value: firstStateValue ?? {} };
        }
        if (endpoint === 'approveForMe/presetCatalog') {
          if (typeof presetCatalog === 'function') return presetCatalog(stateCalls);
          if (presetCatalog !== undefined) return presetCatalog;
          return { ok: true, value: { presets: [] } };
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts[lang];
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const props = { t: (key) => dicts[key] ?? key, scope: env.scope, ...card.options.inject(), useNsT: undefined };
    const tree = await expandCard(card.component, props);
    const draw = async () => {
      const next = await expandCard(card.component, props);
      return { tree: next, text: flatText(next) };
    };
    return { dicts, tree, text: flatText(tree), stateCalls, draw };
  };
  for (const lang of ['zh', 'en']) {
    const hit = await mountSettings({ lang, getState: serviceUnavailable });
    assert.ok(hit.text.includes(hit.dicts['install.unknown']), `${lang}：保留无法确认安装状态`);
    assert.ok(hit.text.includes(hit.dicts['restartRequired.service']), `${lang}：真实错误对象命中明确重启提示`);
    assert.equal(hit.text.includes(hit.dicts['presetRepair.restart']), false, `${lang}：不混用旧预设修复重启文案`);
    assert.equal(findAllByClass(hit.tree, 'dsafm_form_blocked').length, 1, `${lang}：阻断旧表单`);
    assert.equal(findAllNodes(hit.tree, (node) => node.type === primitivesStub.SettingsValueField).length, 0, `${lang}：不显示可编辑表单冒充可用`);
  }
  for (const [name, getState] of [
    ['旧字符串形态', unavailableString],
    ['definition-unavailable 对象', definitionUnavailable],
    ['嵌套 value.error 对象', { ok: false, error: { code: 'gateway/service-unavailable', name: 'gateway' } }],
    ['抛出 not found JSON 文本', () => { throw new SyntaxError(notFoundText); }],
    ['抛出仅 code 标识的错误对象', () => {
      const failure = new Error('request failed before response');
      failure.code = 'gateway/service-unavailable';
      throw failure;
    }],
  ]) {
    const hit = await mountSettings({ getState });
    assert.ok(hit.text.includes(hit.dicts['restartRequired.service']), `${name}：命中明确重启提示`);
    assert.ok(hit.text.includes(hit.dicts['install.unknown']), `${name}：保留无法确认安装状态`);
  }
  const restartInstall = { install: { status: 'restart-required', reason: 'enabled-after-host-start', fileService: { status: 'available' } }, active: false, blockedBy: 'preset-not-listed', preset: 'workspace-write' };
  for (const lang of ['zh', 'en']) {
    const hit = await mountSettings({ lang, getState: { ok: true, value: restartInstall } });
    assert.ok(hit.text.includes(hit.dicts['restartRequired.service']), `${lang}：成功响应带待重启安装态显示明确重启用提示`);
    assert.equal(hit.text.includes(hit.dicts['presetRepair.restart']), false, `${lang}：不混用旧预设修复重启文案`);
    assert.equal(hit.text.includes(hit.dicts['install.unknown']), false, `${lang}：已知待重启不写成无法确认安装状态`);
    assert.equal(findAllByClass(hit.tree, 'dsafm_form_blocked').length, 1, `${lang}：待重启阻断可编辑表单`);
    assert.equal(findAllNodes(hit.tree, (node) => node.type === primitivesStub.SettingsValueField).length, 0, `${lang}：不显示可编辑表单冒充可用`);
  }
  const restartThenFailed = await mountSettings({
    getState: (call) => call === 1 ? { ok: true, value: restartInstall } : 'failed',
  });
  const restartThenReread = findAllNodes(restartThenFailed.tree, (node) => node.type === 'button' && node.props?.key === 'reread')[0];
  assert.ok(restartThenReread, '已知待重启页面提供重新读取入口');
  restartThenReread.props.onClick();
  await tick();
  await tick();
  await tick();
  const restartAfterFailure = await restartThenFailed.draw();
  assert.ok(restartAfterFailure.text.includes(restartThenFailed.dicts['restartRequired.service']), '已知待重启后普通读取失败仍显示明确重启用提示');
  assert.equal(restartAfterFailure.text.includes(restartThenFailed.dicts['presetRepair.restart']), false, '已知待重启后普通读取失败不退回旧重启文案');
  assert.equal(findAllByClass(restartAfterFailure.tree, 'dsafm_form_blocked').length, 1, '已知待重启后普通读取失败仍阻断旧表单');
  assert.equal(findAllNodes(restartAfterFailure.tree, (node) => node.type === primitivesStub.SettingsValueField).length, 0, '已知待重启后普通读取失败不重显可编辑控件');
  const presetFailed = await mountSettings({ getState: { ok: true, value: {} }, presetCatalog: serviceUnavailable });
  assert.ok(presetFailed.text.includes(presetFailed.dicts['restartRequired.service']), '预设目录读取命中服务未就绪同样显示重启提示');
  assert.equal(findAllNodes(presetFailed.tree, (node) => node.type === primitivesStub.SettingsValueField).length, 0, '预设目录失败时阻断旧表单');
  const presetGeneric = await mountSettings({ getState: { ok: true, value: {} }, presetCatalog: { ok: false, error: { code: 'other/failure', message: 'failed' } } });
  assert.equal(presetGeneric.text.includes(presetGeneric.dicts['restartRequired.service']), false, '预设目录普通失败不误报重启');
  const previouslyLoaded = await mountSettings({
    getState: (call) => call === 1 ? { ok: true, value: { install: { status: 'complete' }, active: true, preset: 'auto-approve' } } : serviceUnavailable,
  });
  assert.ok(previouslyLoaded.text.includes(previouslyLoaded.dicts['restartRequired.service']), '此前读取成功过、随后命中服务未就绪仍显示明确重启提示');
  assert.equal(findAllByClass(previouslyLoaded.tree, 'dsafm_form_blocked').length, 1, '已加载过的旧表单也被阻断');
  assert.equal(findAllNodes(previouslyLoaded.tree, (node) => node.type === primitivesStub.SettingsValueField).length, 0, '不重显旧设置控件');
  const generic = await mountSettings({ getState: 'failed' });
  assert.ok(generic.text.includes(generic.dicts['install.unknown']), '普通失败仍显示无法确认安装状态');
  assert.equal(generic.text.includes(generic.dicts['restartRequired.service']), false, '普通失败不误报需重启');
  const mountComposer = async (getState) => {
    resetHooks();
    const client = loadClient();
    const projection = { currentValue: '', options: [] };
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/getState') {
          try {
            return typeof getState === 'function' ? getState() : getState;
          } catch (failure) {
            throw failure;
          }
        }
        if (endpoint === 'approveForMe/modelCatalog') return { ok: true, value: { providers: [] } };
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dicts = env.dictionaries[0].dicts.zh;
    const dropdown = env.registrations.find((entry) => entry.options.name === 'conversation.input.left');
    const props = {
      t: (key) => dicts[key] ?? key,
      useProjection: (key) => (key === 'permissions' ? projection : undefined),
      ...dropdown.options.inject(),
    };
    render(dropdown.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    const tree = render(dropdown.component, props);
    const refreshByPermission = async (value) => {
      projection.currentValue = value;
      hookIndex = 0;
      render(dropdown.component, props);
      await tick();
      await tick();
      hookIndex = 0;
      return render(dropdown.component, props);
    };
    return { dicts, tree, refreshByPermission };
  };
  for (const [name, getState] of [
    ['对象错误', serviceUnavailable],
    ['旧字符串形态', unavailableString],
    ['抛出 not found JSON 文本', () => { throw new SyntaxError(notFoundText); }],
    ['抛出仅 code 标识的错误对象', () => {
      const failure = new Error('request failed before response');
      failure.code = 'gateway/service-unavailable';
      throw failure;
    }],
  ]) {
    const composerHit = await mountComposer(getState);
    assert.ok(flatText(findByClass(composerHit.tree, 'dsafm_seatwrap')).includes(composerHit.dicts['restartRequired.service']), `composer ${name}命中重启提示`);
  }
  let composerPhase = 'restart';
  const composerRestartInstall = await mountComposer(() => (composerPhase === 'restart'
    ? { ok: true, value: restartInstall }
    : { ok: false, error: { code: 'internal/boom', message: 'failed' } }));
  assert.ok(flatText(findByClass(composerRestartInstall.tree, 'dsafm_seatwrap')).includes(composerRestartInstall.dicts['restartRequired.service']), 'composer 成功响应带待重启安装态显示明确重启用提示');
  assert.equal(findByClass(composerRestartInstall.tree, 'dsafm_seat'), undefined, 'composer 待重启不显示可用座位');
  composerPhase = 'failed';
  const composerAfterFailure = await composerRestartInstall.refreshByPermission('workspace-write');
  assert.ok(flatText(findByClass(composerAfterFailure, 'dsafm_seatwrap')).includes(composerRestartInstall.dicts['restartRequired.service']), 'composer 已知待重启后普通失败仍显示重启提示');
  assert.equal(findByClass(composerAfterFailure, 'dsafm_seat'), undefined, 'composer 已知待重启后普通失败不重显旧座位');
  let composerRecoverPhase = 'restart';
  const composerRestartRecover = await mountComposer(() => (composerRecoverPhase === 'restart'
    ? { ok: true, value: restartInstall }
    : { ok: true, value: { install: { status: 'complete' }, active: true, preset: 'workspace-write', effective: 'p/reviewer' } }));
  assert.ok(flatText(findByClass(composerRestartRecover.tree, 'dsafm_seatwrap')).includes(composerRestartRecover.dicts['restartRequired.service']), 'composer 待重启初态显示重启提示');
  composerRecoverPhase = 'normal';
  const composerRecovered = await composerRestartRecover.refreshByPermission('workspace-write');
  assert.equal(JSON.stringify(composerRecovered).includes(composerRestartRecover.dicts['restartRequired.service']), false, 'composer 成功读到正常状态后清除重启提示');
  assert.ok(JSON.stringify(composerRecovered).includes('"dsafm_seat"'), 'composer 成功读到正常状态后恢复可用座位');
  const composerGeneric = await mountComposer('failed');
  assert.equal(findByClass(composerGeneric.tree, 'dsafm_seatwrap'), undefined, 'composer 普通失败不显示重启提示');
  const mountDock = async (pendingState, secondPendingState) => {
    resetHooks();
    const client = loadClient();
    let calls = 0;
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/pendingState') {
          calls += 1;
          const next = calls >= 2 && secondPendingState !== undefined ? secondPendingState : pendingState;
          return typeof next === 'function' ? next() : next;
        }
        return { ok: true, value: {} };
      },
    });
    client.apply(env.ctx);
    const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
    const props = { sessionId: 's1', measureCommandOverflow: () => false, t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    if (secondPendingState === undefined) return renderDock(dock, props);
    render(dock.component, props);
    await tick();
    render(dock.component, props);
    await tick();
    return render(dock.component, props);
  };
  const dockRestart = await mountDock(serviceUnavailable);
  assert.ok(JSON.stringify(dockRestart).includes(DOCK_TEXT['restartRequired.service']), '待审批卡真实服务错误对象显示重启提示');
  assert.equal(JSON.stringify(dockRestart).includes(DOCK_TEXT['dock.initialReadFailed']), false, '服务未就绪不误显普通读取失败文案');
  const dockNotFound = await mountDock(() => { throw new Error(notFoundText); });
  assert.ok(JSON.stringify(dockNotFound).includes(DOCK_TEXT['restartRequired.service']), '待审批卡抛出 not found JSON 也命中重启提示');
  const dockCodeObject = await mountDock(() => {
    const failure = new Error('request failed before response');
    failure.code = 'gateway/service-unavailable';
    throw failure;
  });
  assert.ok(JSON.stringify(dockCodeObject).includes(DOCK_TEXT['restartRequired.service']), '待审批卡抛出仅 code 标识的错误对象也命中重启提示');
  const dockKnownRestart = await mountDock(
    serviceUnavailable,
    { ok: false, error: { code: 'internal/boom', message: 'failed' } },
  );
  assert.ok(JSON.stringify(dockKnownRestart).includes(DOCK_TEXT['restartRequired.service']), '已知服务未就绪后普通失败仍保留待审批卡重启提示');
  assert.equal(JSON.stringify(dockKnownRestart).includes(DOCK_TEXT['dock.initialReadFailed']), false, '已知待重启后普通失败不退回普通读取失败文案');
  const dockKnownRestartThrow = await mountDock(
    serviceUnavailable,
    () => { throw new Error('network transport failed'); },
  );
  assert.ok(JSON.stringify(dockKnownRestartThrow).includes(DOCK_TEXT['restartRequired.service']), '已知服务未就绪后普通抛出异常仍保留待审批卡重启提示');
  assert.equal(JSON.stringify(dockKnownRestartThrow).includes(DOCK_TEXT['dock.initialReadFailed']), false, '已知待重启后普通抛出异常不退回普通读取失败文案');
  const dockKnownRestartStatusFailed = await mountDock(
    serviceUnavailable,
    { ok: true, value: { status: 'failed', entries: [], revision: 0, reason: 'runtime-unavailable' } },
  );
  assert.ok(JSON.stringify(dockKnownRestartStatusFailed).includes(DOCK_TEXT['restartRequired.service']), '已知服务未就绪后 ok 响应 status=failed 仍保留待审批卡重启提示');
  assert.equal(JSON.stringify(dockKnownRestartStatusFailed).includes(DOCK_TEXT['dock.initialReadFailed']), false, '已知待重启后读失败响应不退回普通读取失败文案');
  const dockGeneric = await mountDock({ ok: false, error: { code: 'internal/boom', message: 'failed' } });
  assert.ok(JSON.stringify(dockGeneric).includes(DOCK_TEXT['dock.initialReadFailed']), '待审批卡普通读取失败沿用原提示');
  assert.equal(JSON.stringify(dockGeneric).includes(DOCK_TEXT['restartRequired.service']), false, '待审批卡普通失败不误报重启');
  const dockPreviouslyLoaded = await mountDock(
    { ok: true, value: { entries: [dockEntry()] } },
    serviceUnavailable,
  );
  const previouslyText = JSON.stringify(dockPreviouslyLoaded);
  assert.ok(previouslyText.includes(DOCK_TEXT['restartRequired.service']), '此前已加载过待审条目、随后命中服务未就绪也显示重启提示');
  assert.equal(findAllByClass(dockPreviouslyLoaded, 'dsafm_dock_card').length, 0, '服务未就绪时不继续把旧待审条目显示为可用');
});
