import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_RATIONALE } from '../lib/reviewer.js';
import { extraWorkspaceKey } from '../lib/config-migration.mjs';
import { COPY_FACTS, FACT_KINDS, SUBCONDITION_IDS, NEGATIVE_RELATION_IDS, QUANTITY_IDS, PARTICIPANT_IDS, copyFactFailures, tokenRiskDisplayProtected } from './helpers/copy-facts.mjs';
import { checkModeHelpFacts } from './helpers/mode-copy-facts.mjs';

/** 渲染期望从真实字典模板组装；事实和固定名称另有独立断言，普通句不再转抄。 */
function warningText(dict, key, { configured = '', reason = '', layer, model = '' }) {
  let template = dict[key];
  if (!model) template = template.split(/(?<=[。.])\s*/u).filter((sentence) => !sentence.includes('{effective}')).join('');
  const result = template.replace('{configured}', () => configured).replace('{reason}', () => reason)
    .replace('{effective}', `${dict[`layer.${layer}`]}${/[\u3400-\u9fff]/u.test(dict[`layer.${layer}`]) ? '：' : ': '}${model}`);
  if (model || ['warn.modelIssue.globalUnset', 'warn.modelIssue.followParent'].includes(key)) return result;
  const suffix = dict['warn.modelIssue.layer'].replace('{layer}', dict[`layer.${layer}`]);
  return result + (/[\u3400-\u9fff]/u.test(suffix) ? '' : ' ') + suffix;
}

/** 文件级收尾：清掉最后一个用例留下的轮询定时器，否则测试进程不退出。 */
after(() => {
  cleanupEffects();
});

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
    const setValue = (value) => {
      hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value;
    };
    return [hookStates[index], setValue];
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

/** 最小 jsx-runtime 替身：返回可断言的普通对象树。 */
const jsxStub = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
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
};

/**
 * 求值 client.js 并取回 factory 产物。
 * @returns {object} 模块导出（`apply` / `inject`）。
 */
function loadClient(source = SOURCE) {
  let definition;
  const sandbox = { __ModuleLoader__: { load: (value) => { definition = value; } } };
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
  const snapshot = options.snapshot ?? { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true };
  const scope = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    // ConfigFormController 语义：宿主拒绝时解为 false 而不抛错。
    // options.mutateRejects=true 模拟拒绝（快照不变化——recovery 已把宿主状态回读一致）；
    // options.mutateError=… 模拟抛错（真实原因路径，供保存失败前缀断言）。
    mutate: async (ops) => {
      if (options.mutateRejects === true) return false;
      if (options.mutateError !== undefined) throw options.mutateError;
      for (const op of ops) {
        writes.push(op);
        // 让快照跟着写入变化：组件读的是快照，写入后不更新就看不出「已生效」的效果。
        const keys = Array.isArray(op.path) ? op.path : [op.path];
        let cursor = snapshot.value;
        for (const key of keys.slice(0, -1)) {
          if (typeof cursor[key] !== 'object' || cursor[key] === null) cursor[key] = {};
          cursor = cursor[key];
        }
        if (keys.length > 0) {
          if (op.op === 'unset') delete cursor[keys[keys.length - 1]];
          else cursor[keys[keys.length - 1]] = op.value;
        }
      }
      return true;
    },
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
    return { ok: true, value: { state: 'unknown', terminal: true } };
  };
  const ctx = {
    effect: (fn) => {
      fn();
      return () => {};
    },
    locale: {
      register: (ns, dicts) => {
        dictionaries.push({ ns, dicts });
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
        getSnapshot: () => ({ current: options.currentSession ?? '' }),
        subscribe: () => () => {},
      },
    },
    // uiSession 服务（design §12.5 待决交互登记）：默认不提供（旧宿主形态——客户端必须可选链降级）；
    // 用例传入替身时照原样挂到 ctx 上，publish 生命周期才可观测。
    ...(options.uiSession !== undefined ? { uiSession: options.uiSession } : {}),
  };
  return { ctx, registrations, injected, dictionaries, formGets, servedWatches, scope, writes, rpcCall: (endpoint, args) => rpc('/api', endpoint, { args }) };
}

/** 等一次微任务与探针 promise。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  // 下列 20 项是基础字段抽查，不是 FIELDS 全集：17 个 FIELDS 普通行＋预设/模型/父映射 3 个结构化字段，
  // 每项必须有常驻说明 `hint.<path>` 与展开帮助 `help.<path>`；FIELDS 当前行集（含并发、上下文、可信
  // 补取、证据开关与预算键）以 client.js 的 FIELDS 定义为准，help/hint 覆盖不由此循环断言。
  for (const path of ['trigger.presets', 'trigger.unknown', 'trigger.auditEverySkip', 'reviewer.model', 'reviewer.parentModelRules', 'language.ui', 'language.agent', 'reviewer.timeoutMs', 'reviewer.maxTokens', 'ui.humanCardDuringReview', 'human.timeoutMs', 'human.timeoutFrom', 'mode', 'allowEscalationTo', 'unknownSubject', 'fallback', 'ui.inject', 'ui.injectMaxBytes', 'tools', 'denyPatterns']) {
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
  // 覆盖组文案（官方词表）：「已单独设置」「恢复默认」与数字非法提示，中英成对。
  for (const key of ['card.override', 'card.resetField', 'card.invalidNumber']) {
    assert.ok(dicts.zh[key], `缺中文 ${key}`);
    assert.ok(dicts.en[key], `缺英文 ${key}`);
  }
  // 退役键零命中（字典侧）——分区标题、全局重置、当前生效值、已保存横幅。
  for (const key of ['card.resetAll', 'card.resolved', 'card.saved', 'card.invalid', 'card.section.trigger', 'card.section.model', 'card.section.advanced']) {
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

test('设置表单首屏：字段竖排、覆盖组在场、保存置灰、无退役键', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { fallback: 'ask', reviewer: { model: 'deepseek-official/deepseek-v4-pro' } },
      base: { fallback: 'reject' },
      user: { fallback: 'ask' },
      revision: 2,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const form = render(card.component, { t: (key) => key, scope: env.scope });
  const serialized = JSON.stringify(form);
  // 无折叠：一次渲染即字段与保存控件全在场。
  assert.equal(serialized.includes('dsafm_head'), false, '渲染树无折叠头类 dsafm_head');
  assert.equal(serialized.includes('dsafm_card'), false, '渲染树无折叠外壳类 dsafm_card');
  // 退役键在渲染树里零命中（重置按钮/分区标题/生效值行的防回潮断言）。
  assert.equal(serialized.includes('card.resetAll'), false, '不得出现「重置全部覆盖」');
  assert.equal(serialized.includes('card.section.'), false, '不得出现分区标题');
  assert.equal(serialized.includes('card.resolved'), false, '不得出现「当前生效值」灰字行');
  // 字段竖排：每个字段各一个 dsafm_field 壳——client.js FIELDS 的全部普通行（当前 50 行：基础、并发、
  // 上下文采集与可信补取、证据开关与预算键）＋接管预设、默认模型行、父模型映射、模型并发映射表、
  // 额外取证目录 5 个专用控件；合计随 FIELDS 增删变化（当前 55，由下方断言钉住，design §7.2/§7.2.1）。
  // 数字字段的输入仍走官方组件（外套标签行外置的外壳）；覆盖字段有「已单独设置」＋「恢复默认」。
  const fields = findAllByClass(form, 'dsafm_field');
  assert.equal(fields.length, 55, `字段壳数量应＝55（design §7.2/§7.2.1，含预算与采集新键及解释器核对提示），实际 ${fields.length}`);
  const markers = findAllNodes(form, (node) => node.type === primitivesStub.SettingsValueField);
  assert.equal(markers.length, 32, '数字字段应走官方 SettingsValueField（timeoutMs/maxTokens/toolTimeoutMs/maxToolSteps/human.timeoutMs/injectMaxBytes＋并发四项＋上下文采集三键＋可信上下文五项＋证据预算 14 键）');
  const overridden = fields.filter((field) => JSON.stringify(field).includes('card.override'));
  assert.equal(overridden.length, 1, '只有 user 层带键的 fallback 字段显示覆盖组');
  const fallbackField = overridden[0];
  assert.match(JSON.stringify(fallbackField), /card\.resetField/, '覆盖组必须带「恢复默认」');
  const fallbackSelect = findAllByClass(fallbackField, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(fallbackSelect?.props.value, 'ask', '控件值就是生效值');
  // 保存按钮启用条件（requirements §6.1）：无改动时保存禁用（变异验证：删掉 disabled 条件本断言变红）。
  const save = findByClass(form, 'dsafm_save');
  assert.ok(save, '底部应有唯一保存按钮');
  assert.equal(save.props.disabled, true, '无改动时保存应 disabled');
  assert.equal(findAllByClass(form, 'dsafm_save').length, 1, '只有一个保存按钮');
  assert.match(save.props.children, /card\.save/);
  assert.doesNotMatch(serialized, /card\.readonly/);
  // 可信上下文与历史补取五键（design §3.2.2）：全部在场，位置＝并发区之后、取证与授权三新键、
  // 高级字段（语言等）之前，数字键走官方组件；缺 context 分节渲染时计数断言（55）先红，
  // 这里钉住位置与顺序不漂移。
  const labels = fields.map((field) => {
    const label = findByClass(field, 'dsafm_f_label');
    return label === null ? '' : String(label.props.children ?? '');
  });
  const ordered = ['field.concurrency.queueCountsTowardReview', 'field.context.trustedMaxEntries', 'field.context.trustedMaxBytes', 'field.context.backfillMaxCalls', 'field.context.backfillMaxScanEvents', 'field.context.backfillMaxEntries', 'field.evidence.history.enabled', 'field.authorization.allowCrossTurn', 'card.field.extraDirectories', 'field.language.ui'];
  let cursor = -1;
  for (const key of ordered) {
    const at = labels.indexOf(key);
    assert.ok(at >= 0, `字段 ${key} 应在场`);
    assert.ok(at > cursor, `字段 ${key} 应位于前一字段之后（并发→可信上下文→高级）`);
    cursor = at;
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
          parentModelRules: [{ parent: { provider: null, model: 'glm-5.3' }, choice: { model: 'zai/gone-2', effort: '' } }],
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
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [], defaultEffort: '' } };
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
  assert.equal(warns.length, 2, '设置页只消费 global 与 rule 两类条目（session 不在此渲染）');
  // global 在表单顶部：位于第一个字段（接管预设）之前（design §7.2.0 位置表）。
  const form = findByClass(tree, 'dsafm_form');
  const topLevel = form.props.children.filter(Boolean);
  assert.equal(topLevel[0].props.className, 'dsafm_warnline', '表单顶层第一个节点应是 global 提示');
  const globalText = JSON.stringify(topLevel[0]);
  assert.equal(flatText(topLevel[0]), warningText(dicts.zh, 'warn.modelIssue.global', { reason: '模型不在目录', layer: 'unavailable' }), 'global模板渲染真实原因和终点');
  assert.match(globalText, /模型不在目录/, '提示正文包含不可用原因');
  assert.match(globalText, /当前生效：无可用审查模型（unavailable）。/, '不可用键空串时以 warn.modelIssue.layer 层含义独立成句承接（§7.2.0/§8.5.1）');
  assert.doesNotMatch(globalText, /（unavailable）：/, '层含义句后不得拼「层含义：」悬空冒号');
  assert.doesNotMatch(globalText, /实际使用/, 'effectiveModel 为空串时省略「实际使用」句（design §7.2.0）');
  assert.equal(topLevel[1].props.className, 'dsafm_field', '提示之后的顶层节点应是字段（接管预设）');
  // 提示行视觉：官方 IconWarningOutlineRegular（12px）；文字/图标分主题取色（浅色深琥珀、深色 warn-label，design §7.2.0；背景由样式令牌承担）。
  const warnIcons = findAllNodes(topLevel[0], (node) => node.type === primitivesStub.IconWarningOutlineRegular);
  assert.equal(warnIcons.length, 1, '提示行应带一个警告图标');
  assert.equal(warnIcons[0].props.size, 12, '警告图标规格 size=12');
  // rule 提示挂对应映射行附近（按 ruleProvider/ruleModel 配对），生效结果＝「层含义：引用」。
  const mapField = findAllByClass(tree, 'dsafm_field').find((field) => JSON.stringify(field).includes('按执行助手的模型选择审查模型'));
  assert.ok(mapField, '映射字段应在场');
  const ruleWarns = findAllByClass(mapField, 'dsafm_warnline');
  assert.equal(ruleWarns.length, 1, 'rule 提示应恰好一条并挂在映射字段内');
  const ruleText = JSON.stringify(ruleWarns[0]);
  assert.match(ruleText, /provider 不存在/, 'rule 提示包含原因');
  assert.match(ruleText, /全局默认（global）：zai\/gone-1/, '有生效引用时按「层含义：引用」呈现');
  // 有值路径拼接回归锚点：层文案与全角冒号直接相接，整句无空白（窄容器断行不改变文本内容）。
  assert.match(ruleText, /实际使用：全局默认（global）：zai\/gone-1。/, '「实际使用：层含义：引用」整句直连，无空格');
  assert.doesNotMatch(ruleText, /（global）\s+：/, '层文案与全角冒号之间不得夹空白');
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
  assert.match(enRuleText, /Currently using: Global default \(global\): zai\/gone-1\./, 'en 档「Currently using: 层含义: 引用」空格只在冒号后');
  assert.doesNotMatch(enRuleText, /\(global\)\s+:/, 'en 档层文案与冒号之间不得夹空白');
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
  assert.equal(warns.length, 1, '空全局默认条目应渲染一条顶部提示');
  const form = findByClass(tree, 'dsafm_form');
  const topLevel = form.props.children.filter(Boolean);
  assert.equal(topLevel[0].props.className, 'dsafm_warnline', '空默认提示与不可用提示同位：表单顶部、第一个字段之前');
  const text = JSON.stringify(topLevel[0]);
  assert.equal(flatText(topLevel[0]), warningText(dicts.zh, 'warn.modelIssue.globalUnset', { layer: 'follow-parent' }), '空 configured 选择globalUnset；事实由独立说明检查保护');
  assert.doesNotMatch(text, /不可用|故障/, '状态语义：空默认提示不含「不可用」「故障」措辞（design §7.2.0）');
  assert.doesNotMatch(text, /实际使用/, 'effectiveModel 为空串时省略「实际使用」句');
  assert.doesNotMatch(text, /全局默认未设置，使用执行助手当前模型（follow-parent）/u, '空默认键不补层含义句——首句已承载层含义（design §7.2.0）');
  assert.equal(findAllNodes(topLevel[0], (node) => node.type === primitivesStub.IconWarningOutlineRegular).length, 1, '沿用同款警告图标');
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
  assert.equal(findAllByClass(tree, 'dsafm_warnline').length, 0, '旧宿主无字段时不应渲染提示行');
  assert.equal(findAllByClass(tree, 'dsafm_field').length, 55, '表单本体不受影响（55 字段）');
});

test('说明入口（§10.2）：55 个字段全覆盖，图标＋可见文字，aria 成对，键盘 Enter/Space 可达', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope };
  const first = render(card.component, props);
  // 全字段覆盖：全部经字段外壳标签行的说明入口（design §7.2.1）。
  const buttons = findAllByClass(first, 'dsafm_helpbtn');
  assert.equal(buttons.length, 55, `说明按钮应 55 个（全部经字段外壳标签行），实际 ${buttons.length}`);
  // 按钮挂在标签行的 dsafm_labelgroup 内（与标签同组，数字字段不平铺在字段下方）。
  const groupedButtons = findAllByClass(first, 'dsafm_labelgroup').reduce(
    (sum, group) => sum + findAllByClass(group, 'dsafm_helpbtn').length,
    0,
  );
  assert.equal(groupedButtons, buttons.length, `说明按钮应全部位于 dsafm_labelgroup 内，实际 ${groupedButtons}/${buttons.length}`);
  const iconNodes = findAllNodes(first, (node) => node.type === primitivesStub.IconInfoOutlineRegular);
  assert.equal(iconNodes.length, 55, '说明按钮图标统一用官方 IconInfoOutlineRegular（size=12）');
  assert.equal(JSON.stringify(first).includes('Tooltip'), false, '设置界面不用 Tooltip');
  for (const button of buttons) {
    assert.equal(button.props['aria-expanded'], false, '初始未展开');
    assert.ok(button.props['aria-controls'], '说明按钮必须带 aria-controls');
    assert.ok(button.props['aria-label'], '说明按钮必须带 aria-label（无障碍名含字段名与状态）');
    assert.equal(typeof button.props.onKeyDown, 'function', '键盘路径必须可达（Enter/Space，design §7.2.1）');
    // 可见文字与图标同置按钮内（help.expand/collapse），非纯图标按钮。
    const textSpan = (button.props.children ?? []).find((child) => child?.props?.className === 'dsafm_helpbtn_text');
    assert.ok(textSpan, '说明按钮必须带可见文字 span');
    assert.match(String(textSpan.props.children), /^help\.(expand|collapse)$/);
  }
  // 无障碍名格式「字段名：说明」：字段名与文案间的分隔符由文案语言决定（CJK 全角冒号／半角冒号加空格）。
  const modeButton = buttons.find((button) => button.props['aria-controls'] === 'approve-for-me-help-mode');
  assert.ok(modeButton, 'mode 字段的说明按钮应在场');
  assert.match(modeButton.props['aria-label'], /^field\.mode[:：]\s*help\.expand$/);
  // 点击展开：aria-expanded=true，展开区 role=region 且无障碍名与按钮一致，文本进入 DOM。
  modeButton.props.onClick();
  hookIndex = 0;
  const open = render(card.component, props);
  const openButtons = findAllByClass(open, 'dsafm_helpbtn');
  const reopened = openButtons.find((button) => button.props['aria-controls'] === 'approve-for-me-help-mode');
  assert.equal(reopened.props['aria-expanded'], true, '点击后应 aria-expanded=true');
  assert.match(reopened.props['aria-label'], /^field\.mode[:：]\s*help\.collapse$/);
  assert.match(String((reopened.props.children ?? []).find((child) => child?.props?.className === 'dsafm_helpbtn_text').props.children), /^help\.collapse$/);
  const regions = findAllByClass(open, 'dsafm_helpregion');
  assert.equal(regions.length, 1, '只展开被点击的字段');
  assert.equal(regions[0].props.id, 'approve-for-me-help-mode');
  assert.equal(regions[0].props.role, 'region');
  assert.match(String(regions[0].props['aria-label']), /^field\.mode[:：]\s*help\.collapse$/);
  assert.match(JSON.stringify(regions[0].props.children), /help\.mode/, '说明文本应进入 DOM');
  // 键盘路径与点击等价：Space 键 preventDefault 后同一开合动作（不触发滚动/双击）。
  reopened.props.onKeyDown({ key: ' ', preventDefault: () => {} });
  hookIndex = 0;
  const closed = render(card.component, props);
  assert.equal(findAllByClass(closed, 'dsafm_helpregion').length, 0, 'Space 应收起展开区');
  const closedButton = findAllByClass(closed, 'dsafm_helpbtn').find((button) => button.props['aria-controls'] === 'approve-for-me-help-mode');
  closedButton.props.onKeyDown({ key: 'Enter', preventDefault: () => {} });
  hookIndex = 0;
  assert.equal(findAllByClass(render(card.component, props), 'dsafm_helpregion').length, 1, 'Enter 应再次展开');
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
  const first = render(card.component, props);
  const saveBefore = findByClass(first, 'dsafm_save').props.disabled;
  // 退役键零残留：warn.noLimit 属退役渲染分支的键，任何状态下都不得出现。
  assert.equal(findAllByClass(first, 'dsafm_sec_warn').length, 0, 'timeoutMs=0 无常驻风险提醒（退役分支）');
  const marker = 'approve-for-me-help-mode';
  const buttonBefore = findAllByClass(first, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === marker);
  // 连续开合数次（不同字段、含数字字段标签旁说明按钮）。
  buttonBefore.props.onClick();
  hookIndex = 0;
  const mid = render(card.component, props);
  const humanButton = findAllByClass(mid, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === 'approve-for-me-help-human-timeoutMs');
  assert.ok(humanButton, '数字字段的标签旁说明按钮应在场');
  humanButton.props.onClick();
  hookIndex = 0;
  const mid2 = render(card.component, props);
  const again = findAllByClass(mid2, 'dsafm_helpbtn').find((node) => node.props['aria-controls'] === marker);
  again.props.onClick();
  hookIndex = 0;
  const after = render(card.component, props);
  // 保存按钮启停状态不变（无暂存变更）、无残留展开区、快照零写入；常驻提醒不被开合挤掉。
  assert.equal(findByClass(after, 'dsafm_save').props.disabled, saveBefore, '开合说明不得触碰保存计划');
  assert.equal(env.writes.length, 0, '开合说明不得写库');
  assert.equal(findAllByClass(after, 'dsafm_helpregion').length, 1, '其他字段的展开区保持不动');
  assert.equal(findAllByClass(after, 'dsafm_sec_warn').length, 0, '开合说明不得带出退役提醒');
});

test('非 loopback（不可写）时卡片显示只读提示', () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({ snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: false } });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const expanded = render(card.component, { t: (key) => key, scope: env.scope });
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
  assert.equal(menu.props.items[0].id, '__follow_global__');
  assert.ok(JSON.stringify(menu.props.anchor).includes('zai/glm-5.3'), '触发按钮未显示生效值');

  menu.props.onSelect('__follow_global__');
  await tick();
  assert.ok(
    calls.some(([endpoint, args]) => endpoint === 'approveForMe/setSessionModel' && args.model === null),
    '清除选择应当写 model=null',
  );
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

test('映射表（design §7.2）：旧字典纯 id 键呈现为「任意 provider」行，回显纯 id；增删行只暂存', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { byParentModel: { 'deepseek-chat': { model: 'zai/glm-5.3', effort: 'low' } } } },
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
  // 旧字典纯 id 键＝「任意 provider＋该 id」的规则行：作用范围回显纯 id，不猜目录首 provider（design §10.2）。
  const scopeSelect = findByClass(mapRow, 'dsafm_map_scope_mode');
  assert.equal(scopeSelect.props.value, 'any', '纯 id 旧键的作用范围应是任意 provider');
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

  // 删掉现存行再保存：旧字典只减不增（design §7.2）——写入空字典；规则清单与种子同值不写该路径。
  findAllByClass(removed, 'dsafm_map_del')[0].props.onClick();
  hookIndex = 0;
  const emptied = render(card.component, props);
  const save = findByClass(emptied, 'dsafm_save');
  assert.equal(save.props.disabled, false, '删掉现存行是有效改动');
  save.props.onClick();
  await tick();
  const mapped = env.writes.filter((op) => op.path.join('.') === 'reviewer.byParentModel');
  assert.ok(mapped.length >= 1, '未写入旧字典路径');
  assert.deepEqual(mapped[mapped.length - 1].value, {}, '删除全部行应写入空字典');
  assert.equal(env.writes.some((op) => op.path.join('.') === 'reviewer.parentModelRules'), false, '规则清单与种子同值（[]）不应写入');
});

test('接管工具名单：label 走字典键 field.tools，help.tools 中英同步（requirements §5.4）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  for (const lang of ['zh', 'en']) {
    assert.deepEqual(copyFactFailures('help.tools', lang, dicts[lang]['help.tools']), [], `${lang} 工具范围必要事实`);
  }
  assert.ok(copyFactFailures('help.tools', 'zh', dicts.zh['help.tools'].replace('每行一个工具名', '每行若干工具名')).length > 0, '每行数量改变必须失败');
  // 字段标签进字典：zh 保留现名，en 有对译；两语言必须同键同在。
  assert.equal(dicts.zh['field.tools'], '纳入自动审批的工具');
  assert.equal(dicts.en['field.tools'], 'Tools under auto-approval');

  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
  const serialized = JSON.stringify(tree);
  assert.match(serialized, /field\.tools/, '无 locale.bind 时行标签渲染字典键（与 help 键同口径）');
  assert.doesNotMatch(serialized, /工具白名单/);
  assert.doesNotMatch(serialized, /纳入自动审批的工具/, '标签文本不得硬编码在渲染树里');
  // 用真字典取词渲染时，标签是 zh 现名（行为差异断言，不是存在性）。
  const treeZh = await expandCard(card.component, { t: (key) => dicts.zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall });
  assert.match(JSON.stringify(treeZh), /纳入自动审批的工具/);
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
  assert.equal(auto.t('field.tools'), 'host:field.tools');

  // zh 强制：直查 zh 字典；en 强制：同一键给英文（两档互不相同＝行为差异，不是存在性）。
  const zh = make('zh');
  const en = make('en');
  assert.equal(zh.t('field.tools'), '纳入自动审批的工具');
  assert.equal(en.t('field.tools'), 'Tools under auto-approval');
  assert.notEqual(zh.t('field.tools'), en.t('field.tools'));
  assert.equal(zh.t('card.save'), '保存');
  assert.equal(en.t('card.save'), 'Save');

  // 非法档位回落 auto（不抛、不落另一语言）。
  const bad = make('fr');
  assert.equal(bad.t('field.tools'), 'host:field.tools');

  // 强制档缺键抛错：不静默回退、不落键名。
  assert.throws(() => zh.t('no.such.key'), /missing "no\.such\.key" in "zh"/u);
  assert.throws(() => en.t('no.such.key'), /missing "no\.such\.key" in "en"/u);
});

test('composer 下拉：两段式菜单，档位项来自 modelEfforts', async () => {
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
  const ids = menu.props.items.filter((item) => typeof item.id === 'string').map((item) => item.id);
  assert.ok(ids.includes('__effort__'), '缺「自动选择」推理强度项');
  assert.ok(ids.includes('__effort__:low') && ids.includes('__effort__:high'), '缺模型支持的档位项');
  // 触发器为两段结构（design §7.3.2）：两段文本直接相连与单段写法逐字相同；档位段不参与省略。
  const anchor = menu.props.anchor;
  assert.equal(flatText(anchor), '审查模型：zai/glm-5.3 · low', '两段相连应等于单段写法');
  const modelSpan = findByClass(anchor, 'dsafm_seat_model');
  const effortSpan = findByClass(anchor, 'dsafm_seat_effort');
  assert.ok(modelSpan, '缺模型段');
  assert.ok(effortSpan, '缺档位段');
  assert.equal(flatText(modelSpan), '审查模型：zai/glm-5.3');
  assert.equal(flatText(effortSpan), ' · low');
  assert.match(String(anchor.props['aria-label']), /^审查模型：zai\/glm-5\.3 · low；/, '无障碍名应含完整当前选择与中文分隔符');
  // 中文点位断言全角（design §7.5）：菜单推理强度项冒号；未单独选择形态不出回退标识段。
  const zhItemOf = (id) => menu.props.items.find((entry) => entry.id === id);
  assert.equal(zhItemOf('__effort__').label, '推理强度：自动选择', '中文菜单「自动选择」项用全角冒号');
  assert.equal(zhItemOf('__effort__:low').label, '推理强度：low', '中文菜单档位项用全角冒号');
  assert.equal(findAllByClass(anchor, 'dsafm_badge').length, 0, '未单独选择形态不得出现回退标识段');

  menu.props.onSelect('__effort__:high');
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
  assert.equal(ids.includes('__effort__'), false, '无模型时不应出现档位段');
  // 无生效模型的形态（design §7.3.2）：只有模型段一段，文本为跟随全局；无障碍名以该文本开头。
  assert.equal(flatText(menu.props.anchor), '跟随全局', '未配置时触发器应当显示跟随全局');
  assert.equal(findByClass(menu.props.anchor, 'dsafm_seat_model') !== undefined, true, '无模型时仍有模型段');
  assert.equal(findByClass(menu.props.anchor, 'dsafm_seat_effort'), undefined, '无生效模型时不渲染档位段');
  assert.match(String(menu.props.anchor.props['aria-label']), /^跟随全局；/, '无模型时无障碍名以跟随全局与中文分隔符开头');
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
  assert.equal(flatText(anchor), 'Reviewer model: zai/glm-5.3 · Automatic', '未指定档位显示自动选择；英文模型段冒号是半角冒号加空格');
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_effort')), ' · Automatic');
  assert.match(String(anchor.props['aria-label']), /^Reviewer model: zai\/glm-5\.3 · Automatic; /, '英文界面无障碍名用半角冒号与半角分号加空格');
  assert.ok(!String(anchor.props['aria-label']).includes('；'), '英文界面无障碍名不得出现中文分隔符');
  assert.ok(!flatText(anchor).includes('：'), '英文界面可见文本不得出现全角冒号');
  // 菜单推理强度项的冒号同样随界面语言（design §7.5 封闭清单）。
  const itemOf = (id) => menu.props.items.find((entry) => entry.id === id);
  assert.equal(itemOf('__effort__').label, 'Effort: Automatic', '英文菜单「自动选择」项用半角冒号加空格');
  assert.equal(itemOf('__effort__:low').label, 'Effort: low', '英文菜单档位项用半角冒号加空格');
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
  assert.match(String(seat.props.title), /切换失败/, '悬停标题应当显示失败');
  assert.match(String(seat.props.title), /本地存储不可写/, 'zh 档按字典解释 session-store-unwritable');
  assert.ok(!String(seat.props.title).includes('session-store-unwritable'), 'zh 档不得直显错误码');
  assert.match(JSON.stringify(seat.props.children), /dsafm_badge/, '触发器上应当出现错误徽标');
  assert.match(JSON.stringify(seat.props.children), /切换失败/, '徽标文案用 composer.failed');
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
    ['invalid-model-ref', '模型引用不合法', 'Invalid model reference'],
    ['session-store-unwritable', '本地存储不可写', 'local storage is not writable'],
  ]) {
    const zhTitle = await round('zh', code);
    assert.ok(zhTitle.includes(zhCopy), `zh 档 ${code} 应含「${zhCopy}」：${zhTitle}`);
    assert.ok(!zhTitle.includes(code), `zh 档不得直显错误码 ${code}`);
    const enTitle = await round('en', code);
    assert.ok(enTitle.includes(enCopy), `en 档 ${code} 应含「${enCopy}」：${enTitle}`);
    assert.ok(!enTitle.includes('模型引用不合法') && !enTitle.includes('本地存储不可写'), `en 档 ${code} 不得出现中文文案：${enTitle}`);
  }
  // 兼容旧桥接：两个已知旧整句精确映射到本语言解释，不在 en 档直显中文；未知字符串按原文透传。
  const legacyKnown = await round('en', '会话级选择写入失败：本地存储不可写。');
  assert.ok(legacyKnown.includes('local storage is not writable'), `已知旧整句应按 en 字典解释：${legacyKnown}`);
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

test('端到端回归：真实 setSessionModel 的错误码由客户端按语言解释（design §7.5）', async (t) => {
  // 真实生产方法（lib/bridge.js 原型）需要宿主解析环境；离线跑法按 bridge.test 同口径跳过。
  let bridge;
  try {
    bridge = await import('../lib/bridge.js');
  } catch (error) {
    const message = String(error?.message ?? error);
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/')) {
      t.skip('宿主包不可解析（离线跑法，与 bridge.test 同口径）');
      return;
    }
    throw error;
  }
  const proto = bridge.ApproveForMeService.prototype;
  const audits = [];
  const runReal = (model, writeFails) =>
    proto.setSessionModel.call(
      { sessionOf: () => undefined, deps: { sessionStore: { write: () => !writeFails }, audit: (fields) => audits.push(fields) } },
      's1',
      model,
      '',
    );
  // 真实方法产出两个稳定错误码（非法引用不写载体；载体不可写不报成功且记降级审计）。
  // 空白引用非法；裸模型名按既有回退语义接受，不属非法（bridge.test 同口径）。
  assert.deepEqual(runReal('   ', false), { ok: false, error: 'invalid-model-ref' });
  assert.deepEqual(runReal('zai/glm-5.3', true), { ok: false, error: 'session-store-unwritable' });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].degraded, 'session:file-store-failed');
  // 字典双语言覆盖：zh/en 对两个码都有可读解释，互不为空、互不相同。
  const { dicts } = await new Promise((resolve) => {
    const client = loadClient();
    const env = makeCtx({
      currentSession: 's1',
      call: async () => ({ ok: true, value: {} }),
    });
    client.apply(env.ctx);
    resolve(env.dictionaries[0]);
  });
  for (const key of ['composer.error.invalidModelRef', 'composer.error.storeUnwritable']) {
    assert.ok(dicts.zh[key], `缺中文 ${key}`);
    assert.ok(dicts.en[key], `缺英文 ${key}`);
    assert.notEqual(dicts.zh[key], dicts.en[key], `${key} 两语不得同文`);
    assert.ok(!/[\u3400-\u9fff]/u.test(dicts.en[key]), `英文 ${key} 不得残留汉字`);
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
  assert.match(text, /当前生效：全局默认未设置，使用执行助手当前模型（follow-parent）。/, '不可用键空串时以 warn.modelIssue.layer 层含义独立成句承接（§7.2.0/§8.5.1）');
  assert.match(text, /provider 不存在。当前生效：/, '中文句间直连无空格（design §7.5）');
  assert.doesNotMatch(text, /（follow-parent）：/, '层含义句后不得拼「层含义：」悬空冒号');
  assert.doesNotMatch(text, /实际使用/, 'effectiveModel 为空串时省略「实际使用」句（design §7.2.0）');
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
    '剥离「Currently using」句后层含义句承接，句间恰一个半角空格（design §7.2.0/§7.5）',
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
  assert.ok(flatText(fbWarn).includes(dicts.zh['warn.modelIssue.session'].split('{configured}')[0]), '提示选用session模板而不是global/rule');
  // 座位模型段引用与提示句实际使用引用逐字一致（design §10.2：条目 effectiveModel 归一，同 state.effective 口径）。
  assert.ok(flatText(fbWarn).includes(`：zai/glm-5.3。`) && flatText(findByClass(anchor, 'dsafm_seat_model')).endsWith('zai/glm-5.3'), '座位与提示句的生效模型引用逐字一致');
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
  assert.equal(flatText(anchor), 'Reviewer model: zai/glm-5.3 · highFallback', '英文回退形态两段加标识的可见文本');
  const badge = findAllByClass(anchor, 'dsafm_badge').find((node) => flatText(node) === 'Fallback');
  assert.ok(badge, '英文回退标识段取 Fallback');
  assert.match(String(anchor.props['aria-label']), /^Reviewer model: zai\/glm-5\.3 · high Fallback; /, '英文无障碍名以半角空格承接 Fallback 再加分号');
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
  await round('zh', '切换失败：boom');
  await round('en', 'Switch failed: boom');
});

test('设置页拼接标点随界面语言（design §7.5）：枚举后缀、预设并列与保存失败冒号两语言各自断言', async () => {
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
    // 枚举后缀：mode 下拉的 rules 选项。
    const selects = [];
    collect(tree, (node) => node.type === 'select', selects);
    const options = selects.flatMap((sel) => (Array.isArray(sel.props.children) ? sel.props.children : [sel.props.children]));
    const rulesOption = options.find((opt) => opt?.props?.value === 'rules');
    assert.ok(rulesOption, '未找到 mode 下拉的 rules 选项');
    assert.equal(rulesOption.props.children, expect.rules, '枚举后缀的括号随界面语言');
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
      const colon = /[\u3400-\u9fff]/u.test(template) ? '：' : ':';
      const parts = flat.split(colon);
      return parts.length === 2 && squeeze(parts[0]) === squeeze(template) && parts[1] === 'boom';
    };
    const line = flatText(failedLine);
    assert.equal(saveFailedFacts(line), true, `保存失败两形态按事实判据成立（${lang}/${failure}）`);
    // 对照形态：对渲染产物做空白/标点扰动（等义改写），事实判据仍成立——证明判据约束的是事实，不是逐字措辞。
    const perturbed = line.replace(/\(/gu, ' (').replace(/\)/gu, ' ) ').replace(/,/gu, '、');
    assert.equal(saveFailedFacts(perturbed), true, `等义改写（空白/标点扰动）不破坏保存失败事实判据（${lang}/${failure}）`);
  };
  await round('zh', { rules: '规则检查 + LLM 审查（rules）', presetJoin: '自动审批、workspace-write' }, 'reject');
  await round('en', { rules: 'Rule check + LLM review (rules)', presetJoin: '自动审批, workspace-write' }, 'reject');
  await round('zh', { rules: '规则检查 + LLM 审查（rules）', presetJoin: '自动审批、workspace-write' }, 'cause');
  await round('en', { rules: 'Rule check + LLM review (rules)', presetJoin: '自动审批, workspace-write' }, 'cause');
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
  await round('zh', '配置中存在但当前预设表里没有：ghost-a、ghost-b');
  await round('en', 'Configured but absent from the current preset table: ghost-a, ghost-b');
});

test('审查视图多值并列连接随界面语言（design §7.5）：英文形态半角逗号加空格', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apE' }];
  const detail = { ...rows[0], humanWaitMs: 0, fieldsDefaulted: 'risk,auth', degraded: 'queue-overflow,entry:tool-call' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apE' ? detail : null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.en[key] ?? key, ...view.options.inject() };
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
  assert.match(text, /Auto-filled fields: Risk level \(risk\), Authorization level \(auth\)/, 'fieldsDefaulted 多值在英文形态用半角逗号加空格');
  assert.match(text, /Missing or degraded conditions: Queue full \(queue-overflow\), Single evidence entry truncated \(entry:tool-call\)/, 'degraded 多值（含 entry 前缀族）在英文形态用半角逗号加空格');
});

test('composer 回退且无生效模型（§7.3.2:580）：跟随全局承载模型段、无档位段、标识段仍在场', async () => {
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
  // 无生效模型：模型段只显「跟随全局」，无档位段（不补造档位取值）。
  assert.equal(flatText(findByClass(anchor, 'dsafm_seat_model')), '跟随全局', '无生效模型时模型段由 followGlobalShort 承载');
  assert.equal(findAllByClass(anchor, 'dsafm_seat_effort').length, 0, '无生效模型时不得渲染档位段');
  // 回退形态标识段仍在场（「跟随全局」本身即回退结果）。
  const badge = findAllByClass(anchor, 'dsafm_badge').find((node) => flatText(node) === '已回退');
  assert.ok(badge, '回退且无生效模型时回退标识段仍应在场');
  assert.match(String(anchor.props['aria-label']), /^跟随全局 已回退；/, '无障碍名以空格承接标识再加分隔符');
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
      /\?\s*"[：、；（]"\s*:/u.test(code) || /\?\s*`（\$\{[^}]*\}）`\s*:/u.test(code) || // ④
      /（\\?\{v\\?\}）|\[:：\]|实际使用：\|Currently using:/u.test(code) || // ③
      /startsWith\("审查未执行："\)|startsWith\("review not run: "\)|\^(?:\(\?:)?审查未执行：/u.test(code) || /^const NOT_RUN_PREFIX/u.test(code); // ⑤（判定式常量实名；调度失败前缀两语——zh/en 各一形；ATTEMPT_PREFIX 是纯 ASCII 正则，不涉全角）
    if (!inWhitelist) violations.push(`${index + 1}: ${line.trim().slice(0, 90)}`);
  });
  // 已知边界：`//` 剥离按行注释处理——字符串值内位于 `//` 之后的全角会被当注释剥掉（静默漏报，
  // 不会被扫出）；位于 `//` 之前的仍会命中。当前 client.js 的字符串值无 `//` 形态，属可接受边界；
  // 如需收严须先剥字符串再剥注释。
  assert.deepEqual(violations, [], `client.js 全角字符出现在封闭白名单之外（design §7.5，新增拼接点须同步清单与断言）：\n${violations.join('\n')}`);
});

test('composer 分置提示（§7.2.0）：无 modelIssues 字段（旧宿主）或求值失败时不渲染', async () => {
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
  assert.equal(findByClass(tree, 'dsafm_seatwrap'), undefined, '旧宿主无字段时不渲染包裹层');
  assert.equal(findAllByClass(tree, 'dsafm_warnline').length, 0, '不应渲染任何提示行');
});

test('composer 空全局默认提示（§7.2.0）：会话未选择且全局默认为空，effectiveModel 有值时展示', async () => {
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
  assert.equal(warns.length, 1, '控件附近至多一条（design §7.2.0）');
  const text = JSON.stringify(warns[0]);
  assert.equal(flatText(warns[0]), warningText(dicts.zh, 'warn.modelIssue.followParent', { layer: 'follow-parent', model: 'zai/glm-5.3' }), '真实跟随层和生效模型进入对应模板');
  assert.doesNotMatch(text, /不可用|故障/, '状态语义：不含「不可用」「故障」措辞');
});

test('composer 空全局默认提示（§7.2.0）：effectiveModel 空串时省略「实际使用」句', async () => {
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
  assert.equal(warns.length, 1, '控件附近至多一条');
  const text = JSON.stringify(warns[0]);
  assert.equal(flatText(warns[0]), warningText(dicts.zh, 'warn.modelIssue.followParent', { layer: 'follow-parent' }), '空生效模型只渲染followParent首段');
  assert.doesNotMatch(text, /实际使用/, 'effectiveModel 为空串时省略「实际使用」句');
  assert.doesNotMatch(text, /全局默认未设置，使用执行助手当前模型（follow-parent）/u, '空默认键不补层含义句——首句已承载层含义（design §7.2.0）');
});

test('composer 空全局默认提示（§7.2.0/§7.5）：遮蔽键空串形态层含义句承接且中文句间直连', async () => {
  // 空全局默认条目直退终点 unavailable（父引用校验失败）→ globalUnsetShadowed 键＋空串省略
  // 「实际使用」句后以层含义句承接（该键在 WARN_LAYER_SENTENCE_KEYS 集内，design §7.2.0/§7.5）。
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
  assert.equal(warns.length, 1, '控件附近至多一条');
  const warningText = flatText(warns[0]);
  assert.deepEqual(copyFactFailures('warn.modelIssue.globalUnsetShadowed', 'zh', dicts.zh['warn.modelIssue.globalUnsetShadowed']), [], '遮蔽提示保留条件与独立调用事实');
  assert.ok(warningText.startsWith(dicts.zh['warn.modelIssue.globalUnsetShadowed'].split('实际使用：')[0]), '渲染选用遮蔽模板首段');
  assert.match(warningText, /。当前生效：无可用审查模型（unavailable）。$/u, '层含义句承接，中文句间直连无空格');
  assert.doesNotMatch(warningText, /实际使用/u, '生效模型为空时不显示实际使用句');
});

test('composer 空全局默认提示（§7.2.0）：被有效映射截住（shadowed）时用 globalUnsetShadowed 键渲染', async () => {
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
  assert.equal(warns.length, 1, '控件附近至多一条');
  const text = JSON.stringify(warns[0]);
  assert.equal(flatText(warns[0]), warningText(dicts.zh, 'warn.modelIssue.globalUnsetShadowed', { layer: 'parent-map', model: 'zai/glm-5.3' }), '遮蔽模板渲染真实映射层与引用');
  assert.doesNotMatch(text, /按未设置的全局默认跟随/u, '被映射截住不得声称当前跟随（design §10.2 巡检判据）');
  assert.doesNotMatch(text, /本会话未单独选择审查模型/, '不得误用 followParent 键文案');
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
    [{ parent: { provider: 'deepseek', model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
    '保存写入结构化规则，id 全程不变形（不切斜杠、不剥前缀；档位原为空则保持空）',
  );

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
    [{ parent: { provider: null, model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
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
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }] } };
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
  // 选定执行助手模型：说明消失、保存恢复可用。
  const row = findAllByClass(current, 'dsafm_map_row')[0];
  findByClass(row, 'dsafm_map_parent').props.onChange({ target: { value: 'deepseek/deepseek-chat' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_map_note').length, 0, '选定模型后行级说明消失');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '有可保存的规则改动');
});

test('映射行重复条件：行级错误并阻止保存，含旧字典行同条件（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: {
        fallback: 'ask',
        reviewer: {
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
  // 纯 id 旧键行与待确认含斜杠旧键行按兼容读取条件同条件（任意＋去首斜杠 id）→ 两行都报重复。
  const wraps = findAllByClass(tree, 'dsafm_map_rowwrap');
  assert.equal(wraps.length, 2, '两行（legacy＋pending）');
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
  assert.equal(findAllByClass(current, 'dsafm_map_dup').length, 3, '手输同 id 的行与两行旧键都报重复');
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
          parentModelRules: [{ parent: { provider: null, model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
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
            { parent: { provider: 'foo', model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
            { parent: { provider: ' foo ', model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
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

test('待确认含斜杠旧键：确认「指定 provider」转为命名规则，旧键从字典移除（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { byParentModel: { 'deepseek/deepseek-chat': { model: 'zai/glm-5.3', effort: 'low' } } } },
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
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const row = findAllByClass(tree, 'dsafm_map_row')[0];
  // 待确认行的形态：确认下拉＋只读的键回显＋不可编辑的审查模型与档位＋保留说明。
  const confirm = findByClass(row, 'dsafm_map_confirm');
  assert.ok(confirm, '待确认行应有确认下拉');
  assert.deepEqual(
    confirm.props.children.map((option) => option.props.value),
    ['', 'any', 'named'],
  );
  assert.match(String(confirm.props.children[1].props.children), /任意 provider，模型 id 为 deepseek\/deepseek-chat/, '「任意」选项应展示整键为 id');
  assert.match(String(confirm.props.children[2].props.children), /指定 provider deepseek，模型 id 为 deepseek-chat/, '「指定」选项应展示 provider 与 id');
  const keyEcho = findAllByClass(row, 'dsafm_input').find((node) => node.type === 'input');
  assert.equal(keyEcho.props.value, 'deepseek/deepseek-chat', '确认前原值保留展示');
  assert.equal(keyEcho.props.disabled, true, '确认前键不可编辑');
  assert.equal(findByClass(row, 'dsafm_model').props.disabled, true, '确认前审查模型不可编辑');
  assert.equal(findByClass(row, 'dsafm_effort').props.disabled, true, '确认前档位不可编辑');
  assert.ok(findAllByClass(tree, 'dsafm_map_pending').length >= 1, '应有确认前按兼容规则读取的说明');

  // 确认为「指定 provider」：转为命名规则行；保存写规则清单、旧字典同步清键。
  confirm.props.onChange({ target: { value: 'named' } });
  await tick();
  hookIndex = 0;
  const confirmed = render(card.component, props);
  const confirmedRow = findAllByClass(confirmed, 'dsafm_map_row')[0];
  assert.equal(findByClass(confirmedRow, 'dsafm_map_scope_mode').props.value, 'named', '确认后是命名规则行');
  assert.equal(findByClass(confirmedRow, 'dsafm_map_parent').props.value, 'deepseek/deepseek-chat', '确认后回显拼接值');
  assert.equal(findByClass(confirmedRow, 'dsafm_model').props.disabled, false, '确认后审查模型恢复可编辑');
  const save = findByClass(confirmed, 'dsafm_save');
  assert.equal(save.props.disabled, false, '确认即是有效改动');
  save.props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.deepEqual(
    rulesOps[rulesOps.length - 1].value,
    [{ parent: { provider: 'deepseek', model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: 'low' } }],
    '确认「指定 provider」应写入命名规则',
  );
  const legacyOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.byParentModel');
  assert.deepEqual(legacyOps[legacyOps.length - 1].value, {}, '旧键确认后应从字典移除（只减不增）');
});

test('待确认含斜杠旧键：确认「任意 provider」按整键为完整纯 id 入规则（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { byParentModel: { 'deepseek/deepseek-chat': { model: 'zai/glm-5.3', effort: '' } } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_map_confirm').props.onChange({ target: { value: 'any' } });
  await tick();
  hookIndex = 0;
  const confirmed = render(card.component, props);
  const confirmedRow = findAllByClass(confirmed, 'dsafm_map_row')[0];
  assert.equal(findByClass(confirmedRow, 'dsafm_map_scope_mode').props.value, 'any', '确认「任意」后是通用规则行');
  // 整键就是完整纯模型 id：目录没有该 id，走保留选项回显，原样不变形。
  assert.equal(findByClass(confirmedRow, 'dsafm_map_parent').props.value, 'deepseek/deepseek-chat', '整键作为纯 id 原样回显');
  const save = findByClass(confirmed, 'dsafm_save');
  save.props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.deepEqual(
    rulesOps[rulesOps.length - 1].value,
    [{ parent: { provider: null, model: 'deepseek/deepseek-chat' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
    '确认「任意 provider」应按整键写通用规则',
  );
});

test('编辑旧字典纯 id 行＝转为结构化行：保存写规则并从字典移除原键（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { model: 'zai/glm-5.3', byParentModel: { 'deepseek-chat': { model: 'zai/glm-5.3', effort: 'low' } } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }, { id: 'zai', models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-air' }] }] } };
      }
      if (endpoint === 'approveForMe/modelEfforts') return { ok: true, value: { efforts: [{ id: 'low' }], defaultEffort: 'low' } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 只改审查模型：旧键行的匹配条件保持，保存把被编辑的旧键迁成新结构（规则行＝原条件写入、旧键出字典）。
  findByClass(findAllByClass(tree, 'dsafm_map_row')[0], 'dsafm_model').props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  const edited = render(card.component, props);
  const save = findByClass(edited, 'dsafm_save');
  assert.equal(save.props.disabled, false, '编辑旧键行是有效改动');
  save.props.onClick();
  await tick();
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.deepEqual(
    rulesOps[rulesOps.length - 1].value,
    [{ parent: { provider: null, model: 'deepseek-chat' }, choice: { model: 'zai/glm-5.3-air', effort: 'low' } }],
    '编辑后的旧键行按原条件（任意＋纯 id）写入规则清单',
  );
  const legacyOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.byParentModel');
  assert.deepEqual(legacyOps[legacyOps.length - 1].value, {}, '被编辑的旧键应从字典移除');
  // 改其他字段（默认审查模型）不触碰映射两路路径。
  hookIndex = 0;
  const after = render(card.component, props);
  const modelSelect = findAllByClass(after, 'dsafm_model').find((node) => node.props.id === 'approve-for-me-ctl-reviewer-model');
  modelSelect.props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  const staged = render(card.component, props);
  const countBefore = env.writes.length;
  findByClass(staged, 'dsafm_save').props.onClick();
  await tick();
  const mapWrites = env.writes.slice(countBefore).filter((op) => op.path[0] === 'reviewer' && (op.path[1] === 'parentModelRules' || op.path[1] === 'byParentModel'));
  assert.equal(mapWrites.length, 0, '映射表无改动时不应写映射路径');
});

test('映射表保存失败保留草稿；目录不可读时行值保留、provider 走手输（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { byParentModel: { 'deepseek-chat': { model: 'zai/glm-5.3', effort: '' } } } },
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
      value: { reviewer: { parentModelRules: [{ parent: { provider: null, model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }] } },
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
      value: { reviewer: { parentModelRules: [{ parent: { provider: 'zai', model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }] } },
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
      value: { reviewer: { parentModelRules: [{ parent: { provider: null, model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }] } },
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
      value: { reviewer: { byParentModel: { 'deepseek-chat': { model: 'zai/glm-5.3', effort: '' } } } },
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
      value: { reviewer: { parentModelRules: [{ parent: { provider: null, model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }] } },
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
  // 保存成功：行由快照重建回列表形态（下拉、无返回按钮），保存回到置灰。
  row = findAllByClass(current, 'dsafm_map_row')[0];
  const after = findByClass(row, 'dsafm_map_parent');
  assert.equal(after.type, 'select', '保存成功后模型列应回到列表形态');
  assert.equal(findAllByClass(row, 'dsafm_map_back').length, 0, '保存成功后无返回按钮');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '暂存清空后保存应置灰');
  const rulesOps = env.writes.filter((op) => op.path.join('.') === 'reviewer.parentModelRules');
  assert.equal(rulesOps[rulesOps.length - 1].value[0].parent.model, 'future/model', '手输 id 按纯 id 写入规则');
});

test('映射表 clear 后行编辑以最终清单为准（design §7.2 定稿句）：值条目取代 clear、保存落 set', async () => {
  resetHooks();
  const client = loadClient();
  const seedRules = [{ parent: { provider: 'zai', model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }];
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
    [{ parent: { provider: null, model: 'glm-5.3' }, choice: { model: 'zai/glm-5.3', effort: '' } }],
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
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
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
  assert.match(JSON.stringify(open), /card\.presets\.default/, '默认预设应带标记');
  // 取消勾选 → 只暂存空数组（合法配置：临时停用接管），并出现内联提示；保存才落库。
  findByClass(open, 'dsafm_check').props.onChange();
  await tick();
  assert.equal(env.writes.length, 0, '勾选只暂存，不应写库');
  hookIndex = 0;
  const after = render(card.component, props);
  assert.match(JSON.stringify(findByClass(after, 'dsafm_warn')), /card\.presets\.none/, '空数组应有内联提示');
  const save = findByClass(after, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有改动后保存应可点');
  save.props.onClick();
  await tick();
  const written = env.writes.filter((op) => op.path.join('.') === 'trigger.presets');
  assert.deepEqual(written[0].value, [], '保存应写入空数组');
  assert.equal(written[0].op, 'set');
});

test('接管预设：目录不可用时提示改用 settings.yaml，并把未知 id 列出来', async () => {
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
  // 缺失态附补救指引（requirements §6.1／design §9.2）——missing 行与指引行成对出现，指引不出现即红。
  assert.match(text, /card\.presets\.missing\.remedy/, '缺失态必须渲染补救指引行');
});

test('设置项文案：每个 select/bool 字段的选项都有中文标签键（requirements §6.1）', async () => {
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  // 与 client.js 的 FIELDS 逐项对应：字段路径 → 选项集合（bool 是 true/false）。
  const expected = {
    'trigger.unknown': ['skip', 'review'],
    'human.timeoutFrom': ['request', 'handoff'],
    mode: ['rules', 'off'],
    allowEscalationTo: ['workspace-write', 'danger-full-access'],
    unknownSubject: ['reject', 'review'],
    fallback: ['reject', 'ask'],
    'ui.inject': ['all', 'reject', 'off'],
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
    assert.equal(JSON.stringify(render(dropdown.component, props)).includes('本地会话模型选择文件已损坏'), false, '未损坏时无警示行');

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
    assert.equal(JSON.stringify(tree).includes('本地会话模型选择文件已损坏'), true, '轮询后警示行出现');
    assert.ok(JSON.stringify(tree).includes('原有会话选择已失效'), '警示行须说明原有会话选择已失效、需重新设置（requirements §5.1/§9）');

    // 另一窗口完成备份重建：仅 storeCorrupt 翻回 false——警示行随之消失。
    storeCorrupt = false;
    hookIndex = 0;
    poll.fn();
    await tick();
    await tick();
    hookIndex = 0;
    assert.equal(JSON.stringify(render(dropdown.component, props)).includes('本地会话模型选择文件已损坏'), false, '恢复后警示行消失');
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
    assert.equal(after.props.title, 'composer.title', '会话建立后说明回到现行句');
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
  assert.ok(recovered.includes('原文件已备份为 session-models.corrupt-20250101T000000000-00.json'), `恢复提示应含备份文件名：${recovered.slice(0, 200)}`);
  assert.ok(recovered.includes('原有会话选择已失效，需重新设置'), '恢复提示须明说原有会话选择需重新设置（requirements §9 验收行）');
  assert.ok(!recovered.includes('本地会话模型选择文件已损坏'), '保存后损坏警示行消失');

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
  assert.ok(!plainText.includes('原文件已备份为'), '普通成功不出现备份位置提示');
  assert.ok(!plainText.includes('备份原文件失败'), '普通成功不出现失败反馈');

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
  assert.ok(failed.includes('备份原文件失败'), `zh 档应按字典解释备份失败：${failed}`);
  assert.ok(!failed.includes('session-store-backup-failed'), '不得直显错误码');
});

/** 接管审批卡用例的公共字典：真实中文模板（带占位符），状态行/倒计时/按钮断言才有效。 */
const DOCK_TEXT = {
  'cardstate.waiting': '等待你决定',
  'cardstate.waiting.deny': '自动审查结论为拒绝：{reason}',
  'cardstate.waiting.timeout': '自动审查超时，未取得有效结论',
  'cardstate.waiting.queueTimeout': '排队等待超时，未进入模型审查',
  'cardstate.waiting.error': '自动审查未取得有效结论：{reason}',
  'countdown.seconds': '剩余 {n} 秒后自动拒绝',
  'countdown.minutes': '剩余 {m} 分 {s} 秒后自动拒绝',
  'countdown.review': '审查时限剩余 {n} 秒',
  'cardstate.reviewing': '正在自动审批',
  'view.reasonDefaulted': '审查器未提供理由',
  'dock.title': '等待审批',
  'dock.reasonFallback': '工具 {toolName} 请求越权执行',
  'dock.command': '关联命令',
  'dock.expand': '展开',
  'dock.collapse': '收起',
  'dock.reject': '拒绝',
  'dock.allowOnce': '允许一次',
  'dock.answerFailed': '应答提交失败，可重试或等待自动结算',
  'dock.refreshFailed': '状态刷新失败，显示最后一次成功结果',
  // 常驻安全边界说明（design §7.4 三态＋停止途径；与 client.js zh 字典同值）。
  'dock.notice.queued': '本次材料将在取得执行位、开始审查时固定；固定前发送的消息、更正或撤销仍会影响本次判断，排队发送不是紧急停止。',
  'dock.notice.fixed': '本次自动判断以审查开始时固定的材料为准；此后发送的消息、更正或撤销不改变本次自动判断。',
  'dock.notice.unreviewed': '本次请求未进入模型审查，未固定审查材料；现在等待你在本卡上的决定。',
  'dock.notice.stop': '需要阻止时：在自动结算前点本卡「拒绝」（先于自动结算作答即生效，已结算不能改判）；或使用宿主确实能取消原始工具请求的操作并确认取消结果。双 Esc 在等待期间被抑制，不能取消；关闭页面、刷新或断连也不取消。',
};

/** 构造一条待决条目（design §12.5 条目形状）。 */
const dockEntry = (overrides = {}) => ({
  callId: 'call_1',
  state: 'waiting-human',
  cause: 'deny',
  reason: '删除系统目录',
  startedAt: 1_700_000_000_000,
  deadlineAt: 1_700_000_000_000 + 90_000,
  deadlineKind: 'human',
  approvalId: 'a1',
  toolName: 'pwsh',
  command: 'rm -rf /tmp/x',
  escalationReason: '',
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

/** 渲染接管审批卡并推进一次轮询：返回第二次渲染后的元素树。 */
async function renderDock(dock, props) {
  render(dock.component, props);
  await tick();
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
    const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
    const tree = await renderDock(dock, props);
    const text = JSON.stringify(tree);
    assert.match(text, /等待审批/, '缺少卡片标题');
    assert.match(text, /需要越权安装依赖/, '升权申请理由必须渲染');
    assert.match(text, /关联命令/, '命令块缺少标签');
    assert.match(text, /rm -rf \/tmp\/x/, '关联命令必须渲染');
    assert.match(text, /等待你决定/, '缺少「等待你决定」状态行');
    assert.match(text, /自动审查结论为拒绝：删除系统目录/, '原因子句必须点明自动审查结论并带理由');
    assert.match(text, /剩余 1 分 30 秒后自动拒绝/, '缺少倒计时（90 秒 → 分秒格式，按人工截止时间分派）');
    // 按钮行：拒绝与允许一次两个实体按钮（用词与宿主面板一致）。
    const buttons = findAllNodes(tree, (node) => node.type === 'button');
    assert.ok(buttons.some((button) => flatText(button) === '拒绝'), '缺少「拒绝」按钮');
    assert.ok(buttons.some((button) => flatText(button) === '允许一次'), '缺少「允许一次」按钮');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡 §7.4：常驻安全边界说明按 materialFixed 三态分派——排队／固定／未审查转人工，缺字段保守只留停止途径', async () => {
  // 六形态（design §7.4 materialFixed 投影分派）：reviewing×false＝排队段（默认态无截止、
  // 开启态带预算截止——材料固定投影反例：带截止但材料未固定，仍排队说明）；reviewing×true＝
  // 审查固定后；waiting-human×true（deny）＝已固定转人工；waiting-human×false（queue-timeout
  // 与 error 队列满）＝未审查转人工（unreviewed）；缺字段（含显式 null）＝未投影，保守只留
  // 停止途径——不冒充固定，也不冒充排队或未审查。停止途径各形态共有；说明常驻。
  const shapes = [
    {
      name: 'reviewing×false（默认态排队，无截止）',
      entry: { state: 'reviewing', cause: null, reason: '', deadlineAt: null, deadlineKind: null, materialFixed: false },
      want: ['dock.notice.queued', 'dock.notice.stop'],
      absent: ['dock.notice.fixed', 'dock.notice.unreviewed'],
    },
    {
      name: 'reviewing×false（开启态排队，带预算截止——材料固定投影反例）',
      entry: { state: 'reviewing', cause: null, reason: '', deadlineAt: 1_700_000_000_000 + 90_000, deadlineKind: 'review', materialFixed: false },
      want: ['dock.notice.queued', 'dock.notice.stop'],
      absent: ['dock.notice.fixed', 'dock.notice.unreviewed'],
    },
    {
      name: 'reviewing×true（审查已开始）',
      entry: { state: 'reviewing', cause: null, reason: '', deadlineAt: 1_700_000_000_000 + 90_000, deadlineKind: 'review', materialFixed: true },
      want: ['dock.notice.fixed', 'dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.unreviewed'],
    },
    {
      name: 'waiting-human×true（deny 转人工）',
      entry: { state: 'waiting-human', cause: 'deny', materialFixed: true },
      want: ['dock.notice.fixed', 'dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.unreviewed'],
    },
    {
      name: 'waiting-human×false（queue-timeout，未进入审查）',
      entry: { state: 'waiting-human', cause: 'queue-timeout', materialFixed: false },
      want: ['dock.notice.unreviewed', 'dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.fixed'],
    },
    {
      name: 'waiting-human×false（error 队列已满，未进入审查）',
      entry: { state: 'waiting-human', cause: 'error', materialFixed: false },
      want: ['dock.notice.unreviewed', 'dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.fixed'],
    },
    {
      name: '缺字段（reviewing，未投影——旧服务端条目）',
      entry: { state: 'reviewing', cause: null, reason: '', deadlineAt: null, deadlineKind: null },
      want: ['dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.fixed', 'dock.notice.unreviewed'],
    },
    {
      name: '显式 null（waiting-human，未投影）',
      entry: { state: 'waiting-human', cause: 'deny', materialFixed: null },
      want: ['dock.notice.stop'],
      absent: ['dock.notice.queued', 'dock.notice.fixed', 'dock.notice.unreviewed'],
    },
  ];
  for (const shape of shapes) {
    resetHooks();
    const clock = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => clock;
    try {
      const client = loadClient();
      const env = makeCtx({
        currentSession: 's1',
        call: async () => ({ ok: true, value: { entries: [dockEntry(shape.entry)] } }),
      });
      client.apply(env.ctx);
      const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
      const tree = await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
      const notices = findAllByClass(tree, 'dsafm_dock_notice');
      const texts = notices.map(flatText);
      assert.equal(notices.length, shape.want.length, `${shape.name}：常驻说明应为 ${shape.want.length} 条（不折叠、不弹窗）`);
      for (const key of shape.want) assert.ok(texts.includes(DOCK_TEXT[key]), `${shape.name}：应含 ${key} 文案`);
      for (const key of shape.absent) assert.equal(texts.includes(DOCK_TEXT[key]), false, `${shape.name}：不应含 ${key} 文案`);
    } finally {
      Date.now = realNow;
    }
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
    assert.match(text, /剩余 1 分 30 秒后自动拒绝/, '首帧剩余＝截止−当前时刻（100s−10s＝90s，分秒格式）');
    assert.equal(text.includes('剩余 1 分 40 秒'), false, '不得沿用挂载时缓存的旧时刻（会显示 100 秒＝1 分 40 秒）');
  } finally {
    Date.now = realNow;
  }
});

test('接管审批卡：理由缺席时按「工具 {toolName} 请求越权执行」模板回落；命令缺席时不渲染命令块', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async () => ({ ok: true, value: { entries: [dockEntry({ command: '' })] } }),
  });
  client.apply(env.ctx);
  const dock = env.registrations.find((entry) => entry.options.name === 'conversation.input.dock');
  const tree = await renderDock(dock, { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() });
  const text = JSON.stringify(tree);
  assert.match(text, /工具 pwsh 请求越权执行/, '理由缺席时按工具名模板回落');
  assert.ok(!text.includes('关联命令'), '命令缺席时不渲染命令块');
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
  assert.match(zhPage.text, /剩余 1 分 30 秒后自动拒绝/);
  assert.match(enPage.text, /剩余 1 分 30 秒后自动拒绝/, '两页共用同一条目的截止时刻');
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
  assert.match(emptyZh, /工具 pwsh 请求越权执行/, '空串分支保留为空：按工具名模板回落');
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
  assert.match(text, /自动审查结论为拒绝：审查器未提供理由/, '协议回落理由在 zh 卡片按界面语言改写');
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
  assert.match(text, /cardstate\.reviewing/);
  assert.ok(!text.includes('countdown.unlimited'), '退役文案 countdown.unlimited 不得出现');
  assert.ok(!text.includes('countdown.review'), '缺失截止不得渲染倒计时');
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
  assert.match(text, /等待你决定/);
  assert.match(text, /其他通道故障（风险高）/, '未命中类别清单的原因按「其他通道故障（原文）」显示');
  assert.ok(!text.includes('审查无时限'), '非审查状态的 null 截止不得显示无上限文案');
  assert.ok(!text.includes('无自动拒绝时限'), '退役文案 countdown.none 不得出现');
  assert.ok(!text.includes('后自动拒绝'), '没有倒计时时不得渲染自动拒绝倒计时文案');
  assert.ok(!text.includes('dsafm_state_time'), '没有倒计时时不得残留时间槽位');
});

test('接管审批卡：从未成功读取不渲染（服务失败不伪造状态）；轮询失败保留最后条目并标注刷新失败', async () => {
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
  // 从未成功（首轮即失败）：不渲染卡片。
  fail = true;
  let tree = await renderDock(dock, props);
  assert.equal(tree, null, '从未成功读取时不渲染（不伪造状态）');
  // 恢复成功：卡片出现。
  fail = false;
  resetHooks();
  tree = await renderDock(dock, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '读取成功后渲染卡片');
  assert.ok(!JSON.stringify(tree).includes('状态刷新失败'), '成功读取时无降级标注');
  // 再失败：保留最后条目并标注——不 resetHooks（真实 React 里组件实例记忆连续），直接重渲染。
  fail = true;
  render(dock.component, props);
  await tick();
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(findByClass(tree, 'dsafm_dockcard'), '轮询失败保留最后一次成功条目');
  assert.match(JSON.stringify(tree), /状态刷新失败/, '降级标注必须在场');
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
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/pendingState') return { ok: true, value: { entries } };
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
  assert.ok(published.length >= 1, '条目在场期间发布待决交互');
  assert.equal(published[0].interaction.sessionId, 's1');
  assert.equal(published[0].interaction.key, 'dsh-approve-for-me-pending:s1', 'key 按会话限定（域内去重键）');
  assert.equal(typeof published[0].delegate, 'function');
  // 条目清空：卡片消失、交互被撤除。
  entries = [];
  resetHooks();
  const cleared = await renderDock(dock, props);
  assert.equal(cleared, null, '条目清空后渲染 null');
  assert.ok(removed.length >= 1, '条目清空即撤除待决交互');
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
  // 键盘寻址回归防护（真实 DOM 语义）：渲染属性必须是 data-call-id——DOM 把属性名规范
  // 化为全小写，dataset 按 camelCase↔短横线映射读取，写 data-callId 会规范成
  // data-callid，dataset.callId（映射自 data-call-id）读不到，真实页面键盘永不命中。
  const cardProps = cardOf(tree).props;
  assert.equal(cardProps['data-call-id'], 'call_1', '卡片渲染属性键为 data-call-id');
  assert.equal('data-callId' in cardProps, false, '不得写 data-callId（dataset.callId 读不到）');
  // 键盘事件目标：位于卡片内部的元素——closest('.dsafm_dockcard') 命中卡片、closest('button') 不命中。
  // 假卡片的 dataset 从渲染属性 data-call-id 构造（模拟 DOM 属性→dataset 规范化链）。
  const dockTarget = (tag = 'DIV') => ({
    tagName: tag,
    closest: (selector) => (selector === '.dsafm_dockcard' ? { dataset: { callId: cardProps['data-call-id'] } } : null),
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

test('接管审批卡：应答失败显示错误并保持可重试；迟到 no-pending 视为已结算', async () => {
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
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  // 点「拒绝」按钮（buttons 的第一个实体按钮）。
  const rejectButton = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '拒绝');
  assert.ok(rejectButton, '「拒绝」按钮应在场');
  rejectButton.props.onClick();
  await tick();
  assert.equal(answers.length, 1, '点击提交一次');
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.match(JSON.stringify(tree), /应答提交失败/, 'RPC 失败显示错误提示');
  // 失败后按钮可重试：再点「允许一次」时 RPC 已恢复为 ok:true + no-pending（条目已被
  // 他路结算的迟到形态）——不显示错误；已应答禁用态由键盘与多条目用例另行覆盖。
  answerResult = { ok: true, value: { status: 'no-pending' } };
  const allowButton = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '允许一次');
  assert.ok(allowButton, '「允许一次」按钮应在场');
  allowButton.props.onClick();
  await tick();
  assert.equal(answers.length, 2, '失败后可重试');
  hookIndex = 0;
  tree = render(dock.component, props);
  assert.ok(!JSON.stringify(tree).includes('应答提交失败'), '迟到 no-pending 不显示错误');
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
  assert.match(JSON.stringify(tree), /等待你决定/, '状态行照常展示');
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
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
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

test('接管审批卡：长命令默认限高可展开，展开后换用展开类（design §12.5）', async () => {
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
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  let tree = await renderDock(dock, props);
  let cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(cmd, '命令块在场');
  assert.ok(!String(cmd.props.className).includes('dsafm_dock_cmd_open'), '默认限高形态');
  const expand = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '展开');
  assert.ok(expand, '展开按钮在场');
  expand.props.onClick();
  hookIndex = 0;
  tree = render(dock.component, props);
  cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(String(cmd.props.className).includes('dsafm_dock_cmd_open'), '展开后换用展开类');
  const collapse = findAllNodes(tree, (node) => node.type === 'button').find((button) => flatText(button) === '收起');
  assert.ok(collapse, '收起按钮在场');
});

test('接管审批卡：短命令不渲染展开键——折叠态放得下时常驻键点击无可见变化', async () => {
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
  const props = { sessionId: 's1', t: (key) => DOCK_TEXT[key] ?? key, ...dock.options.inject() };
  const tree = await renderDock(dock, props);
  const cmd = findByClass(tree, 'dsafm_dock_cmd');
  assert.ok(cmd, '命令块在场且折叠态完整显示短命令');
  const buttons = findAllNodes(tree, (node) => node.type === 'button');
  assert.ok(!buttons.some((button) => flatText(button) === '展开' || flatText(button) === '收起'), '折叠上限内不渲染展开／收起键');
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
  assert.deepEqual(tree, { type: 'span', props: { className: 'dsafm_cmd', children: 'ls -la' } }, '接管 seat 后只渲染关联命令（状态行由接管卡承担）');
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
  'view.needSession': '请先打开一个会话',
  'view.empty': '本会话还没有自动审批记录',
  'view.loading': '读取中…',
  'view.loadFailed': '读取审查记录失败',
  'view.refresh': '刷新',
  'view.detailLoadFailed': '详情读取失败',
  'view.detailMissing': '未找到该记录：可能已随轮转清理，或不在当前回读窗口内',
  'view.retry': '重试',
  'view.count': '共 {n} 条',
  'view.count.one': '共 {n} 条',
  'view.readFailed': '记录读取失败或不完整，列表可能缺少条目',
  'view.writeFailed': '部分记录未持久化，插件重启后会丢失',
  'view.recordUnpersisted': '该条记录或其中一部分未持久化，插件重启后对应内容会丢失',
  'view.retention': '记录跟随产生它的会话。界面每次回读最近一个窗口（默认 200 条，随 ui.trace.maxRecords 可配置）；单会话文件超过窗口四倍时轮转，只保留最近一个窗口，超出窗口的更早记录随之删除；会话文件数超过上限时删除最旧的会话文件。需长期留存请在轮转前备份；减少采集不删除已有记录。',
  'list.outcome': '最终审批：{v}',
  'list.decision': '模型结论：{v}',
  'view.noOutcome': '未记录最终审批结果',
  'view.reasonDefaulted': '审查器未提供理由',
  'decision.allow': '放行（allow）',
  'decision.allowed-once': '放行（allowed-once）',
  'decision.deny': '拒绝（deny）',
  'decision.rejected': '拒绝（rejected）',
  'decision.error': '失败（error）',
  'time.total': '工具总计 {x} = 执行 {y} + 审批 {z}',
  'time.approvalOnly': '审批 {z}',
  'time.unmatched': '未匹配到工具行',
  'time.queue': '排队 {n}',
  'time.review': '审查 {n}',
  'time.human': '人工 {n}',
  'detail.outcome': '最终审批结果',
  'detail.decision': '模型结论',
  'detail.source': '决定方式',
  'detail.stage': '环节',
  'detail.origin': '归属',
  'detail.escalation': '升权目标',
  'detail.preset': '接管预设',
  'detail.model': '模型',
  'detail.effort': '推理强度',
  'detail.layer': '模型选择来源',
  'detail.attempts': '尝试次数',
  'detail.tokens': '推理 token 用量',
  'detail.risk': '风险',
  'detail.auth': '授权',
  'detail.fieldsDefaulted': '自动补全的字段',
  'detail.degraded': '缺失或异常情况',
  'detail.tools': '取证工具调用',
  'detail.configTag': '配置标识',
  'detail.policyTag': '策略标识',
  'detail.evidence': '上下文证据',
  'detail.probes': '只读取证',
  'detail.reason': '理由',
  'detail.prompt': '提示词',
  'detail.input': '输入',
  'detail.reasoning': '模型返回的推理文本',
  'detail.output': '输出',
  'detail.truncated': '已截断',
  'detail.authorizationMode': '授权模式',
  'detail.evidenceSources': '来源与轮次',
  'detail.authorizationBasis': '允许依据',
  'detail.revalidated': '允许前复核',
  'detail.revalidateBaseline': '复核基线',
  'detail.revalidateFailed': '复核失败',
  'detail.budgetUsage': '资源用量',
  'authzMode.crossOn': '跨轮授权开启（{name}）',
  'authzMode.crossOff': '跨轮授权关闭（{name}）',
  'evidenceSources.currentTurn': '当前轮次 {n}',
  'evidenceSources.noTurn': '当前轮次未知',
  'eligibility.current-turn': '本轮可信（current-turn）×{n}',
  'eligibility.cross-turn-enabled': '跨轮可采用（cross-turn-enabled）×{n}',
  'eligibility.history-only': '仅历史参考（history-only）×{n}',
  'eligibility.unverified': '未核验（unverified）×{n}',
  'evidenceSources.trustedDisabled': '可信采集已主动关闭',
  'evidenceSources.historyOn': '历史工具开放（scope {scopes}，委派链 {chain}）',
  'evidenceSources.historyOff': '历史工具未开放',
  'evidenceSources.insufficient': '委派链不足（{at}）',
  'authzBasis.refs': '引用 {n} 条',
  'authzBasis.basis.risk-rule': '风险规则（risk-rule）',
  'authzBasis.basis.trusted-original': '可信原文（trusted-original）',
  'authzBasis.effect.routine-read': '例行只读（routine-read）',
  'authzBasis.effect.substantive': '实质操作（substantive）',
  'authzBasis.effect.unknown': '未归类（unknown）',
  'authzBasis.registeredBy.model': '模型登记（model）',
  'authzBasis.registeredBy.json-field': '模型答复字段登记（json-field）',
  'authzBasis.registeredBy.program': '程序登记（program）',
  'authzBasis.registeredBy': '{v} 登记',
  'authzBasis.missing': '缺依据（{v}）',
  'authzBasis.refsLegacy': '引用 {n} 条（旧记录未保存引用身份）',
  'authzBasis.refsBindings': '引用绑定 {n} 条',
  'authzBasis.refsOmitted': '另有 {n} 条超防御上限省略',
  'absent.unrecordedUnknown': '本次未记录该项，原因未知',
  'detail.bindings': '引用身份绑定',
  'detail.evidenceQueries': '取证查询',
  'detail.coverage': '查询覆盖',
  'detail.materialScope': '材料范围',
  'detail.settlementChecks': '结算检查',
  'detail.evidenceQueriesOmitted': '取证查询省略',
  'binding.ref': 'ref {v}',
  'binding.seqRef': 'seq {n}（初始可信行）',
  'binding.inputIndex': '逐输入条目 {n}',
  'binding.session': '会话 {v}',
  'binding.sessionUnknown': '会话未知',
  'binding.origin.this-session': '本会话（this-session）',
  'binding.origin.unknown': '来源未知',
  'binding.version': '证据版本 {v}',
  'binding.versionUnknown': '证据版本未知',
  'binding.turn': '轮次 {n}',
  'binding.turnUnknown': '轮次未知',
  'binding.provenTurn': '派出轮 {n}',
  'binding.eligibility.current-turn': '本轮可信（current-turn）',
  'binding.eligibility.cross-turn-enabled': '跨轮可采用（cross-turn-enabled）',
  'binding.eligibility.history-only': '仅历史参考（history-only）',
  'binding.eligibility.unverified': '未核验（unverified）',
  'binding.sourceVerified': '识别已核',
  'binding.sourceUnverified': '识别未核',
  'binding.hash': '哈希 {v}',
  'binding.hashUnavailable': '哈希缺席（hashUnavailable）',
  'binding.delivered': '送达 {v}',
  'binding.totalBytes': '共 {n} 字节',
  'binding.deliveredComplete': '采集行完整送达',
  'binding.deliveredIncomplete': '采集行不完整',
  'binding.segment': '片段 {n}（{path}）',
  'binding.designated': '指定关联 localRef={local} 父={parent}（{source}）',
  'binding.designated.model': '模型自附',
  'binding.designated.program': '程序锚定',
  'binding.excerpt': '摘录：{v}',
  'binding.excerptTruncated': '（截断）',
  'binding.quote': '引文：{v}',
  'binding.quoteCheck.ok': '引文核对通过（ok）',
  'binding.quoteCheck.quote-not-in-row': '引文不是所引行正文的连续子串（quote-not-in-row）',
  'binding.quoteCheck.quote-not-in-segment': '引文未落在所引片段自身正文内（quote-not-in-segment）',
  'binding.quoteCheck.quote-no-granting-wording': '引文无许可语标记（quote-no-granting-wording）',
  'binding.quoteUnrecorded': '引文：本次未保存，原因未知',
  'binding.unresolved': '投影时点不可解析（unresolved）',
  'query.status.ok': '成功',
  'query.status.partial': '部分结果（partial）',
  'query.status.stale': '证据版本过期（stale）',
  'query.status.exhausted': '到界（exhausted）',
  'query.status.failed': '失败',
  'query.status.disabled': '未开放（disabled）',
  'query.query': '检索「{v}」',
  'query.cursorOpen': '续查游标未走完',
  'query.code': '码 {v}',
  'query.redactionSkipped': '脱敏跳过 {v}',
  'query.skips': '跳过分族 {v}',
  'queries.omitted': '另有 {n} 条超防御上限省略',
  'queries.none': '未发起取证查询',
  'coverage.scanned': '已扫描 seq {v}',
  'coverage.unscanned': '未扫描 seq {v}',
  'coverage.range': '{start}-{end}',
  'coverage.rangeOpen': '{start}-末尾',
  'coverage.reachedStart': '已到最早事件',
  'coverage.reachedEnd': '已到最新事件',
  'coverage.notQueried': '该范围未查询',
  'coverage.citationsComplete': '被引事件全部完整送达',
  'coverage.citationsIncomplete': '被引事件 {bad}/{n} 条不完整送达',
  'coverage.scopeHead': '{origin} · 会话 {session}',
  'coverage.scopeUnknownSession': '{origin} · 会话未知',
  'ms.coverage.complete': '覆盖完整',
  'ms.coverage.incomplete': '覆盖不完整',
  'ms.coverage.unavailable': '覆盖不可得',
  'ms.sealedAt': '封存于 {v}',
  'ms.sourceLine': '{order}：{origin} · 会话 {session} · 事件 {events} 条 · 版本 {ver}',
  'ms.sourceCoverageUnavailable': '（该来源覆盖不可得）',
  'ms.retentionKept': '固定版本保留',
  'ms.retentionUnavailable': '固定版本未保留',
  'ms.note': '注：{v}',
  'ms.chain': '委派链 {n} 层',
  'ms.insufficient': '关系证明不足（{at}）',
  'ms.pendingDigest': '已接受待处理输入摘要 {v}',
  'ms.pendingUnavailable': '待处理输入摘要不可得',
  'check.passed': '通过',
  'check.failed': '未通过',
  'check.basis': '依据',
  'check.basis.reason.authorization-basis-missing': '缺依据标记在场',
  'check.basis.reason.basis-status-not-ok': '依据结论非 ok',
  'check.budget': '预算',
  'check.budget.items': '（到界：{items}）',
  'check.cancel': '取消',
  'check.identity': '身份',
  'check.fixedVersion': '固定版本',
  'check.fixedVersion.reason.fixed-version-unavailable': '固定版本不可得',
  'check.fixedVersion.reason.material-scope-incomplete': '材料范围不完整',
  'check.designated': '指定再核',
  'check.designated.allPassed': '全部通过（{n} 个 token）',
  'check.designated.tokenFailed': '{token}：未通过（{reason}）',
  'check.designated.reason.root-changed': 'root-changed——该路径此刻不再映射到签发时的授权根',
  'check.designated.reason.identity-changed': 'identity-changed——文件对象身份与登记时不一致（同名替换为新对象）',
  'check.designated.reason.budget': 'budget——扫描预算余量不足，再核未执行',
  'check.designated.reason.unknown': '含义未知（{v}）',
  'check.designated.pending-integration': '结果待接入（pending-integration）',
  'budgetItem.toolRounds': '工具轮（toolRounds，审批内累计）＝{n} 轮',
  'budgetItem.toolCalls': '取证工具调用（toolCalls，审批内累计）＝{n} 次',
  'budgetItem.modelCalls': '模型流（modelCalls，含重试与复核）＝{n} 次',
  'budgetItem.capturedEvents': '捕获事件（capturedEvents，含重复扫描）＝{n} 条',
  'budgetItem.scannedEvents': '扫描事件（scannedEvents，审批内累计）＝{n} 条',
  'budgetItem.capturedBytes': '捕获正文（capturedBytes，脱敏前原文）＝{n} 字节',
  'budgetItem.scannedBytes': '扫描字节（scannedBytes，历史与本地累计）＝{n} 字节',
  'budgetItem.directories': '目录（directories，审批内累计）＝{n} 个',
  'budgetItem.fileCandidates': '文件候选（fileCandidates，审批内累计）＝{n} 个',
  'budgetItem.modelOutputBytes': '单流模型输出（modelOutputBytes，单次上限）＝{n} 字节',
  'budgetItem.cumulativeModelOutputBytes': '模型输出（cumulativeModelOutputBytes，累计）＝{n} 字节',
  'budgetItem.resultBytes': '单次返回（resultBytes，单次上限）＝{n} 字节',
  'budgetItem.returnedBytes': '返回字节（returnedBytes，累计）＝{n} 字节',
  'budgetItem.modelInputBytes': '单次模型输入（modelInputBytes，单次上限）＝{n} 字节',
  'budgetItem.cumulativeModelInputBytes': '模型输入（cumulativeModelInputBytes，累计）＝{n} 字节',
  'budgetUsage.exceeded': '到界：{items}',
  'budgetUsage.unfinished': '未完成：{v}',
  'revalidate.baseline': '（基线回退）',
  'revalidate.failed.observe': '复核观察失败',
  'revalidate.failed.unstable': '复核观察不稳定',
  'absent.noContext': '未取上下文',
  'absent.noProbes': '未调用取证工具',
  'absent.modelNotProvided': '模型未提供',
  'absent.notFullCapture': '未开启全文采集',
  'absent.unknown': '本次未记录此项',
  'layer.session': '会话选择（session）',
  'layer.parent-map': '按执行助手的模型映射（parent-map）',
  'layer.global': '全局默认（global）',
  'layer.follow-parent': '全局默认未设置，使用执行助手当前模型（follow-parent）',
  'layer.unavailable': '无可用审查模型（unavailable）',
  'fieldsDefaulted.risk': '风险分级（risk）',
  'fieldsDefaulted.auth': '授权分级（auth）',
  'fieldsDefaulted.reason': '理由（reason）',
  'degraded.command': '无法辨认本次操作（command）',
  'degraded.cwd': '工作目录缺失（cwd）',
  'degraded.session-cwd': '会话目录缺失（session-cwd）',
  'degraded.transcript': '上下文读取失败或截断（transcript）',
  'degraded.transcript-read-failed': '上下文读取失败（transcript-read-failed）',
  'degraded.transcript-truncated': '上下文截断（transcript-truncated）',
  'degraded.entry': '单条证据截断（entry:…）',
  'degraded.all': '审查模型解析无可用结果（all）',
  'degraded.output-truncated': '输出截断（output-truncated）',
  'degraded.output-empty': '空输出（output-empty）',
  'degraded.superseded': '已被其他路径先结算（superseded）',
  'degraded.queue-overflow': '队列已满（queue-overflow）',
  'degraded.queue-timeout': '排队超时（queue-timeout）',
  'degraded.breaker-open': '冷却中未执行（breaker-open）',
  'degraded.inject-fail': '通知失败（inject-fail）',
  'degraded.entries-omitted': '执行块条数省略（entries-omitted）',
  'degraded.transcript-disabled': '上下文采集已主动关闭（transcript-disabled）',
  'degraded.trusted-entries-omitted': '可信上下文条数省略（trusted-entries-omitted）',
  'degraded.trusted-entry': '可信单条截断（trusted-entry:…）',
  'degraded.trusted-bytes-truncated': '可信上下文字节淘汰（trusted-bytes-truncated）',
  'degraded.trusted-disabled': '可信采集已主动关闭（trusted-disabled）',
  'degraded.backfill-failed': '历史补取失败（backfill-failed）',
  'degraded.legacy-history-disabled': '旧补取配置关闭历史工具（legacy-history-disabled）',
  'degraded.history-unavailable': '无法读取获准会话的历史（history-unavailable）',
  'degraded.history-exhausted': '已达到本次历史返回数量上限（history-exhausted）',
  'degraded.budget-exhausted': '资源预算到界：{item}',
  'degraded.ref-bindings-omitted': '引用绑定超防御上限省略（ref-bindings-omitted）',
  'degraded.evidence-queries-omitted': '取证查询超防御上限省略（evidence-queries-omitted）',
  // §8.2 生产码集补齐（design §7.5）：待处理输入两键＋12 个稳定状态码（与 client.js zh 字典同值）。
  'degraded.pending-entries-omitted': '待处理输入条数省略（pending-entries-omitted）',
  'degraded.pending-entry': '待处理单条截断（pending-entry:…）',
  'degraded.source-unverified': '该证据行的来源识别未核验（source-unverified）',
  'degraded.turn-unverified': '事件所属轮次无法核验（turn-unverified）',
  'degraded.workspace-unavailable': '发起会话无已确认工作目录，本地取证无获准根（workspace-unavailable）',
  'degraded.root-changed': '获准根身份改变或句柄失效，同名替换不当作新授权（root-changed）',
  'degraded.root-rejected': '获准根命中敏感围栏，该根不可用（root-rejected）',
  'degraded.history-partial': '历史读取只完成部分范围（history-partial）',
  'degraded.delegation-brief': '委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）',
  'degraded.fixed-version-unavailable': '无法取得封存固定版本，仅旧记录兼容（fixed-version-unavailable）',
  'degraded.pending-unavailable': '已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）',
  'degraded.material-scope-incomplete': '固定材料范围不完整（material-scope-incomplete）',
  'degraded.external-condition-unverified': '允许前外部条件未能再核验（external-condition-unverified）',
  'degraded.authorization-basis-missing': '无可采纳的授权依据，属缺证而非用户未授权（authorization-basis-missing）',
  'backfill.none': '受限历史补取：未触发（none）',
  'backfill.ok': '受限历史补取：已补齐（ok）',
  'backfill.no-match': '受限历史补取：在已扫描范围未找到可信事件（no-match）',
  'backfill.failed': '受限历史补取：失败（failed）',
  'backfill.exhausted': '受限历史补取：边界耗尽（exhausted）',
  'backfill.disabled': '受限历史补取：已按配置关闭（disabled）',
  'backfill.omittedNone': '省略：无',
  'backfill.rangeKnown': '剩余省略：seq {range}',
  'backfill.rangeUnknown': '剩余省略范围未知',
  'detail.trusted': '可信上下文摘要',
  'detail.backfill': '历史补取结果',
  'cardcause.modelUnavailable': '审查模型不可用（model unavailable）',
  'cardcause.outputInvalid': '输出无有效结论（{v}）',
  'cardcause.other': '其他通道故障（{v}）',
  'cardcause.timeout': '审查超时（review timeout）',
  'enum.unknown': '{v}（含义未知）',
  'source.llm': '审查（llm）',
  'source.human': '人工（human）',
  'source.timeout': '超时（timeout）',
  'source.rule': '规则（rule）',
  'source.hard': '硬性拦截（hard）',
  'source.gateway': '人工通道关闭（gateway）',
  'source.signal': '取消（signal）',
  'source.error': '异常（error）',
  'stage.queue': '排队（queue）',
  'stage.assembly': '装配（assembly）',
  'stage.review': '审查（review）',
  'stage.human': '人工（human）',
  'origin.main': '主会话（main）',
  'origin.subagent': '子代理（subagent）',
};
const reviewT = (key) => REVIEW_TEXT[key] ?? key;

/**
 * 三条合并行（§8.2/§8.5）：A 审查+结算齐全（人工推翻审查：decision≠outcome）；B 审查+结算齐全（审查拒绝）；
 * C 只有结算（队列已满，未执行审查——decision/model 等模型侧字段缺失）。
 */
const TRACE_ROWS = [
  { approvalId: 'apA', callId: 'call_A', toolName: 'pwsh', origin: 'main', escalation: 'danger-full-access', startedAt: 1_700_000_000_000, endedAt: 1_700_000_002_500, queueMs: 100, reviewMs: 2000, humanWaitMs: null, decision: 'allow', outcome: 'rejected', source: 'human', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason: '命令安全', subject: 'npm i', truncated: false },
  { approvalId: 'apB', callId: 'call_B', toolName: 'edit', origin: 'main', escalation: null, startedAt: 1_700_000_010_000, endedAt: 1_700_000_010_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'low', reason: '改动敏感文件', subject: 'edit x.ts', truncated: false },
  { approvalId: 'apC', callId: 'call_C', toolName: 'pwsh', origin: 'subagent', escalation: null, startedAt: 1_700_000_020_000, endedAt: 1_700_000_020_010, queueMs: null, reviewMs: null, humanWaitMs: null, decision: null, outcome: 'rejected', source: 'llm', model: null, effort: null, risk: null, auth: null, reason: '审查未执行：queue-overflow', subject: 'npm run build', truncated: false },
];
/** 详情：A 有 humanWaitMs 与两段全文（input/reasoning 缺，tools=0 证实未调用取证工具）；B 摘要档且审查已执行（全文段均缺，capture 标记证实 summary）；C 全段缺失且 stage=queue（审查未执行）。 */
const TRACE_DETAILS = {
  apA: { ...TRACE_ROWS[0], humanWaitMs: 400, prompt: 'PROMPT-A', output: 'OUTPUT-A', layer: 'session', attempts: 1, tokens: 32, tools: 0, preset: 'auto-approve', configTag: 'a1b2c3d4e5f6', policyTag: 'zh:missing' },
  apB: { ...TRACE_ROWS[1], humanWaitMs: 0, layer: 'session', attempts: 1, capture: 'summary' },
  apC: { ...TRACE_ROWS[2], stage: 'queue', degraded: 'queue-overflow' },
};
/** 记录表快照：call_A 有结算工具行（X=5000ms），call_B 故意没有。 */
const TRAJECTORY_SNAPSHOT = {
  eventNodes: [
    { kind: 'user', seq: 1, time: 1_700_000_000_000, content: [] },
    { kind: 'tool-result', callId: 'call_A', callTime: 1_700_000_001_000, time: 1_700_000_006_000, subCalls: [] },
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
  assert.match(JSON.stringify(tree), /本会话还没有自动审批记录/);
  assert.match(JSON.stringify(tree), /共 0 条/);
});

test('审查视图：协议回落理由按界面语言改写，zh 详情无英文行', async () => {
  resetHooks();
  const client = loadClient();
  // 记录与详情的 reason 都是协议回落值（审查器未给理由时的存储形态，直接取 lib 常量锁同步）。
  const row = { approvalId: 'apD', callId: 'call_D', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_030_000, endedAt: 1_700_000_030_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'low', reason: DEFAULT_RATIONALE, subject: 'npm run dev', truncated: false };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: { ...row, layer: 'session', attempts: 1, capture: 'summary' } } };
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
  assert.ok(text.includes('审查器未提供理由'), '协议回落理由在 zh 记录详情按界面语言改写');
  assert.ok(!text.includes(DEFAULT_RATIONALE), 'zh 记录详情不得出现英文回落行');
});

test('审查视图详情：可复盘最小集字段按摘要行呈现（design §8.2 默认摘要合同）', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apE', callId: 'call_E', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_040_000, endedAt: 1_700_000_040_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason: '命令安全', subject: 'Get-Content README.md', truncated: false };
  // 详情携带 §8.2 可复盘最小集的结构化字段（对象形态，与落盘同名同形）。
  const detail = {
    ...row,
    layer: 'session',
    attempts: 1,
    capture: 'summary',
    authorizationMode: { allowCrossTurn: false, name: 'authorization.allowCrossTurn' },
    evidenceSources: {
      currentTurn: 2,
      eligibility: { 'current-turn': 2, 'cross-turn-enabled': 0, 'history-only': 1, unverified: 1, 'future-mode': 2 },
      historyEnabled: true,
      historyScopes: 2,
      historyChain: 1,
      insufficient: { at: 's2', missing: ['relay edge'] },
    },
    authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 2, registeredBy: 'model' },
    budgetUsage: { used: { scannedEvents: 120, toolCalls: 3, futureWidget: 5 }, exceeded: ['scannedEvents'], unfinishedReason: 'budget-exhausted:scannedEvents' },
    revalidated: 1,
    revalidateBaseline: 'fallback',
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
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
  assert.ok(text.includes('授权模式：跨轮授权关闭（authorization.allowCrossTurn）'), '授权模式摘要行');
  assert.ok(
    text.includes('来源与轮次：当前轮次 2 · 本轮可信（current-turn）×2 · 仅历史参考（history-only）×1 · 未核验（unverified）×1 · future-mode×2（含义未知） · 历史工具开放（scope 2，委派链 1） 委派链不足（s2）'),
    '来源与轮次摘要行（资格按含义优先显示，协议枚举原码随行，未知值保留原串并声明含义未知）',
  );
  assert.ok(
    text.includes('允许依据：可信原文（trusted-original） · 实质操作（substantive） · 引用 2 条（旧记录未保存引用身份） · 模型登记（model）'),
    '允许依据摘要行（refs 旧计数形态按旧形态说明，不冒充绑定清单）',
  );
  assert.ok(text.includes('本次未记录该项，原因未知'), '有审查结论而结构分节缺席按「未记录该项、原因未知」说明（design §7.4.1）');
  assert.ok(!text.includes('引用身份绑定'), '旧计数记录不渲染绑定段');
  assert.ok(text.includes('允许前复核：1'), '允许前复核计数');
  assert.ok(text.includes('复核基线：（基线回退）'), '复核基线回退标记');
  assert.ok(
    text.includes('资源用量：扫描事件（scannedEvents，审批内累计）＝120 条,取证工具调用（toolCalls，审批内累计）＝3 次,futureWidget=5（含义未知） · 到界：扫描事件（scannedEvents，审批内累计） · 未完成：budget-exhausted:scannedEvents'),
    '资源用量摘要行（计量项带含义、单位与累计关系；未知项保留原串）',
  );
});

test('审查视图详情：退役码 risk-rule-below-floor 的旧记录原值显示（准入合同修订不改写历史）', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apL', callId: 'call_L', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_070_000, endedAt: 1_700_000_070_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'unknown', reason: '缺依据', subject: 'npm i left-pad', truncated: false };
  // 旧记录形态：退役稳定码随 status=missing 的 reason 落盘——详情按原值显示，不改写、不丢弃。
  const legacyReason = 'this action is structurally classified as substantive (must verify): risk-rule is below the floor (risk-rule-below-floor)';
  const detail = { ...row, layer: 'session', capture: 'summary', authorizationBasis: { status: 'missing', reason: legacyReason } };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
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
  assert.ok(text.includes(`缺依据（${legacyReason}`), '退役码旧记录按 authzBasis.missing 原值显示（8.2 兼容解释）');
});

test('审查视图详情：引用身份绑定与查询覆盖／材料范围／结算检查按 §8.2 投影渲染', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apP', callId: 'call_P', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_060_000, endedAt: 1_700_000_060_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason: '命令安全', subject: 'Get-Content README.md', truncated: false };
  const detail = {
    ...row,
    layer: 'session',
    capture: 'summary',
    authorizationBasis: {
      status: 'ok',
      basis: 'trusted-original',
      effect: 'substantive',
      refs: [
        {
          ref: 'hr_abc123',
          session: 'sess-hist',
          origin: 'this-session',
          evidenceVersion: 'sess-hist@2:0',
          seq: 2,
          inputIndex: 0,
          kind: 'user/message',
          turn: 1,
          eligibility: 'current-turn',
          sourceVerified: true,
          hash: 'deadbeef01',
          delivered: [{ start: 0, end: 42 }],
          totalBytes: 42,
          segment: 1,
          originPath: 'AGENTS.md',
          designated: { parentRef: 'hr_p', localRef: 'lr_1' },
          excerpt: 'deploy the service',
          quote: 'You are authorized to deploy the service',
          quoteCheck: 'ok',
        },
        {
          ref: null,
          session: 'sess-hist',
          origin: 'this-session',
          evidenceVersion: 'sess-hist@2:0',
          seq: 3,
          kind: 'user/message',
          turn: null,
          eligibility: 'unverified',
          hashUnavailable: true,
          deliveredComplete: false,
        },
      ],
      refsOmitted: 2,
      registeredBy: 'model',
    },
    evidenceQueries: [
      { tool: 'history_search', status: 'ok', query: 'deploy', cursorOpen: true },
      { tool: 'read_file', status: 'failed', code: 'invalid-arguments' },
      // 跳过分族条目（docs/issues.md 部分查询记录项）：脱敏跳过总数与分族计数随条目呈现
      //（协议码不本地化）；旧记录无分族只是不显示该段。
      { tool: 'grep', status: 'partial', query: 'deploy', redactionSkipped: 2, skips: { large: 1, unverified: 2, redaction: 2, long: 0 } },
    ],
    evidenceQueriesOmitted: 3,
    coverage: {
      scopes: [
        {
          session: 'sess-hist',
          origin: 'this-session',
          scanned: [{ start: 0, end: 9 }],
          unscanned: [{ start: 10, end: null }],
          reachedStart: true,
          reachedEnd: false,
        },
      ],
      citationsComplete: true,
      citations: [{ ref: 'hr_abc123', seq: 2, complete: true }],
    },
    materialScope: {
      sealedAt: 1_700_000_060_000,
      coverage: 'complete',
      sources: [
        { sessionId: 'sess-hist', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-hist@2:0', capturedEvents: 7, coverage: 'complete', retention: 'kept' },
      ],
      chain: 1,
    },
    settlementChecks: {
      basis: { passed: true },
      budget: { passed: false, items: ['modelCalls'] },
      cancel: { passed: true },
      identity: { passed: true },
      fixedVersion: { passed: true },
      designated: { allPassed: true, perToken: [{ token: 'tok1', passed: true }] },
    },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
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
  // 绑定段：锚点、scope 身份、版本、资格、哈希、送达、片段、指定关联逐项在场；ref 引用与
  // seq 引用（哈希缺席走 hashUnavailable）同段可辨；excerpt 另起一行随条目。
  assert.ok(text.includes('引用身份绑定'), '绑定段标题');
  assert.ok(
    text.includes('ref hr_abc123 · 本会话（this-session） · 会话 sess-hist · 证据版本 sess-hist@2:0 · seq 2 · 逐输入条目 0 · user/message · 轮次 1 · 本轮可信（current-turn） · 识别已核 · 哈希 deadbeef01 · 送达 0-42 · 共 42 字节 · 片段 1（AGENTS.md） · 指定关联 localRef=lr_1 父=hr_p（模型自附）'),
    'ref 引用绑定行（要素逐段呈现；逐输入条目下标随条目；缺 anchoredBy 的旧记录按模型自附显示）',
  );
  // 逐输入条目（§8.2 inputIndex）：仅逐输入绑定携带——本例一条逐输入 ref 显示下标，
  // 普通与 seq 引用不显示。
  assert.equal((text.match(/逐输入条目/gu) ?? []).length, 1, '逐输入条目标注只在携带 inputIndex 的绑定行出现');
  assert.ok(text.includes('摘录：deploy the service'), 'excerpt 摘录随条目另起一行');
  // 引文行（§4.6）：引文摘记随条目另起一行，核对结果码成词随行；新格式绑定行缺引文按
  //「未保存、原因未知」说明，不据缺席断言记录版本（design §7.4.1）。
  assert.ok(
    text.includes('引文：You are authorized to deploy the service · 引文核对通过（ok）'),
    '引文摘记＋核对结果码随条目另起一行',
  );
  assert.ok(text.includes('引文：本次未保存，原因未知'), '绑定行缺引文按「未保存、原因未知」说明（design §7.4.1 缺席不推版本）');
  assert.ok(!text.includes('早于本投影上线'), '详情不再出现「早于本投影上线」版本断言（design §7.4.1）');
  assert.ok(text.includes('seq 3（初始可信行）'), 'seq 引用锚点形态');
  assert.ok(text.includes('哈希缺席（hashUnavailable）'), '哈希缺席按字段级标志成词');
  assert.ok(text.includes('采集行不完整'), 'seq 引用完整送达按采集行旗标如实');
  assert.ok(text.includes('引用绑定 2 条 · 另有 2 条超防御上限省略'), '依据摘要行计数与省略如实');
  // 取证查询段：工具＋状态＋查询词＋游标；失败条目带稳定码；省略计数进元信息行。
  assert.ok(text.includes('history_search：成功 · 检索「deploy」 · 续查游标未走完'), '历史搜索条目');
  assert.ok(text.includes('read_file：失败 · 码 invalid-arguments'), '本地工具失败条目带稳定码');
  // 跳过分族渲染（docs/issues.md 部分查询记录项）：总数与分族随条目、零值族不显示。
  assert.ok(
    text.includes('grep：部分结果（partial） · 检索「deploy」 · 脱敏跳过 2 · 跳过分族 large:1,unverified:2,redaction:2'),
    '跳过计数与分族计数随条目呈现（协议码不本地化、零值族不显示）',
  );
  assert.ok(text.includes('取证查询省略：另有 3 条超防御上限省略'), '查询省略计数行');
  // 覆盖段：扫描并集、开尾未扫描区间与到达标记；被引事件完整性汇总。
  assert.ok(text.includes('查询覆盖'), '覆盖段标题');
  assert.ok(text.includes('已扫描 seq 0-9 · 未扫描 seq 10-末尾 · 已到最早事件'), '扫描区间与开尾未扫描如实');
  assert.ok(text.includes('被引事件全部完整送达'), '被引事件完整性汇总');
  // 材料范围段：覆盖结论、逐来源摘要与固定版本保留结论。
  assert.ok(text.includes('材料范围'), '材料范围段标题');
  assert.ok(text.includes('覆盖完整 · 封存于'), '覆盖结论与封存时刻');
  assert.ok(text.includes('1：本会话（this-session） · 会话 sess-hist · 事件 7 条 · 版本 sess-hist@2:0 固定版本保留'), '逐来源有界摘要行');
  assert.ok(text.includes('委派链 1 层'), '委派链层数');
  // 结算检查：五步紧凑单行进元信息段，designated 再核同形衔接。
  assert.ok(
    text.includes('结算检查：依据：通过 · 预算：未通过（到界：modelCalls） · 取消：通过 · 身份：通过 · 固定版本：通过 · 指定再核：全部通过（1 个 token）'),
    '结算检查五步＋designated 单行',
  );
});

test('审查视图详情：四种已知委派来源在绑定／覆盖／材料三处按含义解释并保留原码', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apG', callId: 'call_G', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_080_000, endedAt: 1_700_000_080_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason: '上级授权可信', subject: 'npm run deploy', truncated: false };
  // 四种已知委派边形态各一条绑定（生成处 lib/review-arguments.js，闭集 lib/history-sources.js
  // proveEdge）；覆盖与材料段再各取其一，验证三处呈现同源解释；另带一条未登记来源钉住未知回退。
  const delegatedBinding = (ref, origin) => ({
    ref, session: 'sess-parent', origin, evidenceVersion: 'sess-parent@1:0', seq: 4,
    kind: 'user/message', turn: 2, eligibility: 'cross-turn-enabled', sourceVerified: true,
    hash: 'cafebabe01', delivered: [{ start: 0, end: 18 }], totalBytes: 18,
  });
  const detail = {
    ...row,
    layer: 'session',
    capture: 'summary',
    authorizationBasis: {
      status: 'ok', basis: 'trusted-original', effect: 'substantive', registeredBy: 'model',
      refs: [
        delegatedBinding('hr_tc', 'delegated:tool-call'),
        delegatedBinding('hr_aj', 'delegated:async-job'),
        delegatedBinding('hr_ct', 'delegated:catalog'),
        delegatedBinding('hr_rl', 'delegated:relay'),
        delegatedBinding('hr_fx', 'delegated:future-edge'),
      ],
    },
    coverage: {
      scopes: [{ session: 'sess-parent', origin: 'delegated:catalog', scanned: [{ start: 0, end: 4 }], reachedEnd: true }],
    },
    materialScope: {
      sealedAt: 1_700_000_080_000, coverage: 'complete',
      sources: [{ sessionId: 'sess-parent', origin: 'delegated:relay', sealOrder: 1, evidenceVersion: 'sess-parent@1:0', capturedEvents: 5, coverage: 'complete', retention: 'kept' }],
      chain: 1,
    },
    settlementChecks: { basis: { passed: true }, budget: { passed: true }, cancel: { passed: true }, identity: { passed: true }, fixedVersion: { passed: true } },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apG' ? detail : null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  // 取真实 zh 字典渲染（不用 REVIEW_TEXT 摘录表）：新词条本身进入被测路径。
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.zh[key] ?? key, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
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
  // 引用绑定：四种已知委派边按含义解释、原码随括号保留（需求 6.4／design §8.2 引用身份）。
  assert.ok(text.includes('委派父会话：工具调用创建（delegated:tool-call）'), 'tool-call 边在绑定行按含义解释并保留原码');
  assert.ok(text.includes('委派父会话：异步作业创建（delegated:async-job）'), 'async-job 边在绑定行按含义解释并保留原码');
  assert.ok(text.includes('委派父会话：目录登记创建（delegated:catalog）'), 'catalog 边在绑定行按含义解释并保留原码');
  assert.ok(text.includes('委派父会话：中继投递（delegated:relay）'), 'relay 边在绑定行按含义解释并保留原码');
  // 查询覆盖：scope 头部与绑定同源解释，不再对非 this-session 裸显 origin 原串。
  assert.ok(text.includes('委派父会话：目录登记创建（delegated:catalog） · 会话 sess-parent'), '覆盖段头部解释委派来源');
  // 材料范围：逐来源行同样解释委派来源。
  assert.ok(text.includes('1：委派父会话：中继投递（delegated:relay） · 会话 sess-parent · 事件 5 条'), '材料段逐来源行解释委派来源');
  // 未知回退只用于真正未登记的来源。
  for (const origin of ['delegated:tool-call', 'delegated:async-job', 'delegated:catalog', 'delegated:relay']) {
    assert.ok(!text.includes(`${origin}（含义未知）`), `已知来源 ${origin} 不得显示含义未知`);
  }
  assert.ok(text.includes('delegated:future-edge（含义未知）'), '未登记来源仍按含义未知回退并保留原码');
});

test('审查视图 §8.2：完整性汇总缺席＝未汇总——可见子集全完整不当全称结论，省略数如实附注', async () => {
  // 反例（引用完整性未汇总）：lib/reviewer.js 的 coverageSummaryOf 在绑定被防御上限裁剪时刻意不落
  // citationsComplete、仍携带裁后 citations——「全部完整送达」只在字段明确为 true 时显示；
  // 字段缺席按未汇总/未知说明（不是失败），可见条数与 refsOmitted 省略数如实呈现。
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apCov', callId: 'call_C', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_090_000, endedAt: 1_700_000_090_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', reason: 'ok', subject: 'Get-Content a.md', truncated: false };
  const detail = {
    ...row,
    layer: 'session',
    capture: 'summary',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', registeredBy: 'model' },
    coverage: {
      scopes: [{ session: 's1', origin: 'this-session', scanned: [{ start: 0, end: 9 }], reachedEnd: true }],
      citations: [
        { ref: 'hr_retained1', seq: 2, complete: true },
        { ref: 'hr_retained2', seq: 3, complete: true },
      ],
      refsOmitted: 3,
    },
    settlementChecks: { basis: { passed: true }, budget: { passed: true }, cancel: { passed: true }, identity: { passed: true }, fixedVersion: { passed: true } },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apCov' ? detail : null } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  // 取真实 zh 字典渲染：新键 coverage.citationsUnsummarized/citationsOmitted 进入被测路径。
  const dicts = env.dictionaries[0].dicts;
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: (key) => dicts.zh[key] ?? key, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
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
  assert.ok(text.includes('引用完整性未汇总：可见被引事件 2 条均完整送达'), '字段缺席按未汇总说明，不表述为失败');
  assert.ok(!text.includes('被引事件全部完整送达'), '可见子集全完整不得显示全称结论（裁剪时全称汇总缺席）');
  assert.ok(text.includes('另有 3 条引用被防御上限裁剪、未进清单'), 'refsOmitted 在场时如实附注省略数量');
});

test('审查视图 §4.5：指定再核失败原因逐码成词——已知码有本语言含义、未知码保留原值并明示未知', async () => {
  // perToken.reason 逐码双语：已知稳定码（对象改写／根变化／围栏／预算等）各自
  // 成句、原码随行；闭集外的值不冒充可解——显示含义未知并保留原值。两个已知码 + 一个
  // 未知码 + 一个缺席码（空串按 - 处理）同一详情内逐条可辨。
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apR', callId: 'call_R', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_060_000, endedAt: 1_700_000_060_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', reason: 'ok', subject: 'Get-Content README.md', truncated: false };
  const detail = {
    ...row,
    layer: 'session',
    capture: 'summary',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 1, registeredBy: 'model' },
    settlementChecks: {
      basis: { passed: true },
      budget: { passed: true },
      cancel: { passed: true },
      identity: { passed: true },
      fixedVersion: { passed: true },
      designated: {
        allPassed: false,
        perToken: [
          { token: 'tok-a', passed: false, reason: 'root-changed' },
          { token: 'tok-b', passed: false, reason: 'identity-changed' },
          { token: 'tok-c', passed: false, reason: 'budget' },
          { token: 'tok-d', passed: false, reason: 'weird-thing' },
        ],
      },
    },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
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
  findAllByClass(listTree, 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('root-changed——该路径此刻不再映射到签发时的授权根'), 'root-changed：根变化按码成句、原码随行');
  assert.ok(text.includes('identity-changed——文件对象身份与登记时不一致（同名替换为新对象）'), 'identity-changed：对象改写按码成句');
  assert.ok(text.includes('budget——扫描预算余量不足，再核未执行'), 'budget：预算未执行与围栏／改写不同句');
  assert.ok(text.includes('含义未知（weird-thing）'), '闭集外码：明示含义未知并保留原值');
  assert.ok(!text.includes('未通过（root-changed）'), '不再裸显原码（无含义句）');
});

test('指定再核未知码在强制语言档不抛错：先判闭集再取词，闭集外保留原码并明示未知', async () => {
  // 兼容记录反例：perToken.reason 携带闭集外稳定码；强制 zh/en 档 localT 对缺键直接抛错，
  // 先取词的旧实现到不了未知回退即中断渲染。两种强制语言都验证不抛错且显示原码。
  const round = async (lang, unknownText) => {
    resetHooks();
    const client = loadClient();
    const row = { approvalId: 'apU', callId: 'call_U', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_090_000, endedAt: 1_700_000_090_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason: 'ok', subject: 'Get-Content README.md', truncated: false };
    const detail = {
      ...row,
      layer: 'session',
      capture: 'summary',
      authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 1, registeredBy: 'model' },
      settlementChecks: {
        basis: { passed: true }, budget: { passed: true }, cancel: { passed: true }, identity: { passed: true }, fixedVersion: { passed: true },
        designated: {
          allPassed: false,
          perToken: [
            { token: 'tok-x', passed: false, reason: 'audit-unknown-code' },
            { token: 'tok-y', passed: false, reason: 'root-changed' },
          ],
        },
      },
    };
    const env = makeCtx({
      currentSession: 's1',
      snapshot: { status: 'ready', value: { language: { ui: lang } }, base: {}, user: {}, revision: 1, writable: true },
      call: async (endpoint, args) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apU' ? detail : null } };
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
    findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    // 强制档直查字典缺键即抛：这行渲染本身通过＝未知码路径不再先取词（design §7.5／§4.5）。
    const text = JSON.stringify(render(view.component, props));
    assert.ok(text.includes(unknownText), `强制 ${lang} 档未知码按含义未知显示并保留原码`);
  };
  await round('zh', '含义未知（audit-unknown-code）');
  await round('en', 'meaning unknown (audit-unknown-code)');
});


test('允许依据登记来源显示：json-field 显示为模型答复字段登记（两语键、来源归属不写用户）', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apJ', callId: 'call_J', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 1_700_000_050_000, endedAt: 1_700_000_050_500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', reason: '命令安全', subject: 'Get-Content README.md', truncated: false };
  const detail = {
    ...row,
    layer: 'session',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 1, registeredBy: 'json-field' },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  client.apply(env.ctx);
  const view = env.registrations.find((entry) => entry.options.name === 'conversation.view');
  const props = { t: reviewT, useTrajectory: (selector) => selector(TRAJECTORY_SNAPSHOT), ...view.options.inject() };
  render(view.component, props);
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
  assert.ok(text.includes('json-field'), 'zh 显示保留稳定码 json-field');
  assert.ok(/模型.{0,8}登记/u.test(text), 'zh 显示归属模型侧来源');
  assert.ok(!text.includes('用户字段登记'), '不得写「用户字段登记」（json-field 非用户填写或确认）');
  // 双语源文案：en 侧同写模型侧来源并保留稳定码；普通措辞不整串固定。
  const enRegisteredBy = [...SOURCE.matchAll(/"authzBasis\.registeredBy\.json-field":\s*"([^"]*)"/gu)].map((hit) => hit[1]).at(-1) ?? '';
  assert.match(enRegisteredBy, /model/iu, 'en 源文案写模型侧来源（非用户）');
  assert.ok(enRegisteredBy.includes('json-field'), 'en 源文案保留稳定码 json-field');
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
  assert.ok(text.includes('读取审查记录失败'), '失败信封首拉即给出错误提示');
  assert.ok(!text.includes('读取中'), '首拉失败不得停留读取中');
  assert.ok(!/共 \d+ 条/.test(text), '首拉失败不得伪造条数');
});

test('审查视图列表：已有列表遇失败信封保留旧列表并提示，恢复刷新清错', async () => {
  resetHooks();
  const client = loadClient();
  let phase = 0; // 0 两行成功 → 1 失败信封 → 2 一行成功。
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') {
        if (phase === 0) return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
        if (phase === 1) return { ok: false, error: { code: 'gateway/internal', message: 'endpoint unavailable', details: {} } };
        return { ok: true, value: { records: [TRACE_ROWS[2]], readFailed: false } };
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
  assert.ok(JSON.stringify(tree).includes('npm i'), '先取得完整列表（subject 在行内）');
  const refresh = () => findAllByClass(tree, 'dsafm_button').find((button) => button.props.children === '刷新');

  phase = 1;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  tree = render(view.component, props);
  const failedText = JSON.stringify(tree);
  assert.ok(failedText.includes('npm i'), '失败信封不丢旧列表');
  assert.ok(failedText.includes('读取审查记录失败'), '失败信封给出提示');

  phase = 2;
  refresh().props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  const recoveredText = JSON.stringify(render(view.component, props));
  assert.ok(!recoveredText.includes('读取审查记录失败'), '成功刷新清错');
  assert.ok(recoveredText.includes('npm run build'), '新列表替换旧列表');
  assert.ok(!recoveredText.includes('npm i'), '旧行被新行替换');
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
  assert.ok(text.includes('读取审查记录失败'), 'Promise 拒绝与失败信封同观提示');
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
        return { ok: true, value: { record: TRACE_DETAILS.apA } };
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
  assert.ok(text.includes('详情读取失败'), '详情失败信封进错误态');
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
  assert.ok(text.includes('PROMPT-A'), '重试成功渲染详情内容');
  assert.ok(!text.includes('详情读取失败'), '成功后退出错误态');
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
  assert.ok(text.includes('未找到该记录'), '明确无记录显示不存在文案');
  assert.ok(!text.includes('详情读取失败'), '终态不给错误文案');
  assert.ok(!text.includes('重试'), '终态不给重试');
  assert.ok(!text.includes('读取中'), '终态不得停留读取中');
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
  assert.ok(text.includes('详情读取失败'), '拒绝也进错误态');
  assert.ok(text.includes('重试'), '错误态提供重试按钮');
});

test('审查视图详情：倒序响应不串显——后展开行先回、先展开行的迟到成功不得覆盖当前详情', async () => {
  // 两条可区分记录：先展开 A、后展开 B（B 成为当前展开行）；详情 Promise 受控，按 B→A 顺序
  // 结清。详情状态绑定当前会话＋条目＋请求代次，A 的迟到成功不得把 B 的理由／引用／材料
  // 换成 A 的数据（需求 7.1／7.3 按审批关联；design §8.2 详情按 approvalId 归属）。
  resetHooks();
  const client = loadClient();
  const baseRow = (approvalId, callId, startedAt, reason, subject) => ({ approvalId, callId, toolName: 'pwsh', origin: 'main', escalation: null, startedAt, endedAt: startedAt + 500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason, subject, truncated: false });
  const rowA = baseRow('apA2', 'call_A2', 1_700_000_100_000, '理由来自记录 A', 'subject-A');
  const rowB = baseRow('apB2', 'call_B2', 1_700_000_101_000, '理由来自记录 B', 'subject-B');
  const detailOf = (row, refToken) => ({
    ...row, layer: 'session', capture: 'summary',
    authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', registeredBy: 'model', refs: [{ ref: refToken, session: 'sess-src', origin: 'this-session', evidenceVersion: 'sess-src@1:0', seq: 2, kind: 'user/message', turn: 1, eligibility: 'current-turn', sourceVerified: true, hash: 'deadbeef01', delivered: [{ start: 0, end: 9 }], totalBytes: 9 }] },
    materialScope: { sealedAt: row.startedAt, coverage: 'complete', sources: [{ sessionId: 'sess-src', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-src@1:0', capturedEvents: 3, coverage: 'complete', retention: 'kept' }], chain: 1 },
  });
  const pending = [];
  const settle = (approvalId, value) => {
    const index = pending.findIndex((item) => item.args?.approvalId === approvalId);
    assert.ok(index >= 0, `应有在途详情请求 ${approvalId}`);
    pending.splice(index, 1)[0].resolve(value);
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [rowB, rowA], readFailed: false } };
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
  heads.find((head) => JSON.stringify(head).includes('subject-A')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  heads.find((head) => JSON.stringify(head).includes('subject-B')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  // 微任务让 A/B 两笔详情请求真正进入在途队列，再按 B→A 顺序手动结清。
  await tick();
  settle('apB2', { ok: true, value: { record: detailOf(rowB, 'hr_ref_B') } });
  await tick();
  await tick();
  hookIndex = 0;
  let text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('hr_ref_B'), 'B 先回时当前展开行显示 B 的详情');
  settle('apA2', { ok: true, value: { record: detailOf(rowA, 'hr_ref_A') } });
  await tick();
  await tick();
  hookIndex = 0;
  text = JSON.stringify(render(view.component, props));
  // 当前展开的是 B：引用、理由与材料范围均不得被 A 的迟到结果覆盖。
  assert.ok(text.includes('hr_ref_B'), 'A 迟到后当前展开行仍是 B 的引用');
  assert.ok(!text.includes('hr_ref_A'), 'A 的迟到引用不得写入 B 的详情');
  assert.ok(text.includes('理由来自记录 B'), 'B 的理由保持在场');
  assert.ok(!text.includes('理由来自记录 A'), 'A 的迟到理由不得显示在 B 的行下');
  assert.ok(!text.includes('详情读取失败'), 'A 的迟到成功不得把状态改成错误');
});

test('审查视图详情：过期错误与关行作废——旧代失败不污染当前详情，关行后迟到响应不回填', async () => {
  resetHooks();
  const client = loadClient();
  const baseRow = (approvalId, callId, startedAt, reason, subject) => ({ approvalId, callId, toolName: 'pwsh', origin: 'main', escalation: null, startedAt, endedAt: startedAt + 500, queueMs: 0, reviewMs: 500, humanWaitMs: null, decision: 'allow', outcome: 'allowed-once', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'low', auth: 'high', reason, subject, truncated: false });
  const rowA = baseRow('apA3', 'call_A3', 1_700_000_110_000, '理由来自记录 A3', 'subject-A3');
  const rowB = baseRow('apB3', 'call_B3', 1_700_000_111_000, '理由来自记录 B3', 'subject-B3');
  const detailOf = (row, refToken) => ({ ...row, layer: 'session', capture: 'summary', authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', registeredBy: 'model', refs: [{ ref: refToken, session: 'sess-src', origin: 'this-session', evidenceVersion: 'sess-src@1:0', seq: 2, kind: 'user/message', turn: 1, eligibility: 'current-turn', sourceVerified: true, hash: 'deadbeef01', delivered: [{ start: 0, end: 9 }], totalBytes: 9 }] } });
  const pending = [];
  const settle = (approvalId, value) => {
    const index = pending.findIndex((item) => item.args?.approvalId === approvalId);
    assert.ok(index >= 0, `应有在途详情请求 ${approvalId}`);
    pending.splice(index, 1)[0].resolve(value);
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [rowB, rowA], readFailed: false } };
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
  const headOf = (subject) => {
    hookIndex = 0;
    return findAllByClass(render(view.component, props), 'dsafm_review_head').find((head) => JSON.stringify(head).includes(subject));
  };
  // 阶段一：A 先展开（在途），B 后展开并就绪；A 以失败信封迟到——不得把 B 的详情改成错误态。
  headOf('subject-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  headOf('subject-B3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick(); // 两笔详情请求进入在途队列后再结清。
  settle('apB3', { ok: true, value: { record: detailOf(rowB, 'hr_ref_B3') } });
  await tick();
  await tick();
  settle('apA3', { ok: false, error: { code: 'gateway/internal', message: 'late failure', details: {} } });
  await tick();
  await tick();
  hookIndex = 0;
  let text = JSON.stringify(render(view.component, props));
  assert.ok(text.includes('hr_ref_B3'), '过期失败信封不落时当前详情仍是 B');
  assert.ok(!text.includes('详情读取失败'), '过期失败信封不得把 B 的详情改成错误态');
  assert.ok(!text.includes('重试'), '过期失败不得在 B 的行下给重试');
  // 阶段二：重开 A（在途）后关行使旧代作废——迟到的成功不得回填已关闭的详情。
  headOf('subject-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  headOf('subject-A3').props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick(); // 重开的详情请求进入在途队列。
  settle('apA3', { ok: true, value: { record: detailOf(rowA, 'hr_ref_A3') } });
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
    'Review log',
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
  assert.equal(afterSwitch[2].options.label(), 'Review log', '重注册条目按新档现读');
});

test('审查视图：合并行主判定为 outcome、判定与结算并存可分辨，Z 只累加在场分段；详情按 approvalId 拉', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: TRACE_ROWS, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: TRACE_DETAILS[args?.approvalId] ?? null } };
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
  // 新在前（C 在上）；共 3 条；subject 摘要在场。
  assert.match(listText, /npm run build/, 'subject 摘要进列表行');
  assert.match(listText, /共 3 条/);
  // A 行：主位＝最终审批（人工推翻审查放行）→「最终审批：拒绝（rejected）」，次级并列「模型结论：放行（allow）」
  // （方向相反才并列，design §8.5.1）；B 行 decision=deny 与 outcome=rejected 同向 → 不并列次级标注。
  assert.match(listText, /最终审批：拒绝（rejected）/, 'outcome 进主位并带前缀（design §8.5.1）');
  assert.match(listText, /模型结论：放行（allow）/, '方向相反时模型结论为次级并列标注');
  assert.equal((listText.match(/模型结论：/g) ?? []).length, 1, '同向行（deny→rejected）不得重复并列次级标注');
  assert.ok(!listText.includes('未记录最终审批结果'), '有 outcome 的行不得出现旧格式回退标注');
  // C 行（只有结算）：无任何在场分段但有起止——Z＝起止差 10ms（含装配差值，design §8.5）。
  assert.match(listText, /npm run build/);
  assert.match(listText, /审批 10 ms/, '无在场分段时 Z＝起止差（装配差值口径）');

  // 点开 A（匹配上，humanWaitMs 只在详情里）：X=5000ms，Z=100+2000+400=2500ms，Y=2500ms。
  const heads = findAllByClass(listTree, 'dsafm_review_head');
  const headA = heads.find((entry) => JSON.stringify(entry).includes('"pwsh"') && JSON.stringify(entry).includes('npm i'));
  assert.ok(headA, '应找到 pwsh 行');
  headA.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const allowText = JSON.stringify(render(view.component, props));
  assert.match(allowText, /工具总计 5\.0 s = 执行 2\.5 s \+ 审批 2\.5 s/);
  assert.ok(!allowText.includes('未匹配到工具行'), '匹配上时不显示未标注');
  // A：全文段在场（prompt/output 有值）证实全文采集，反证不成立（degraded 无 transcript、tools 在场为 0），
  // 四段缺按 §8.5.1 分派链各归其类：evidence→未取上下文、probes→未调用取证工具、
  // reasoning→模型未提供、input→本次未记录此项。
  assert.equal((allowText.match(/未取上下文/g) ?? []).length, 1, 'evidence 缺失 → 未取上下文');
  assert.equal((allowText.match(/未调用取证工具/g) ?? []).length, 1, 'probes 缺失且 tools 在场为 0 → 未调用取证工具');
  assert.equal((allowText.match(/模型未提供/g) ?? []).length, 1, 'reasoning 缺失（全文采集下）→ 模型未提供');
  assert.equal((allowText.match(/本次未记录此项/g) ?? []).length, 1, 'input 缺失（全文采集下）→ 本次未记录此项');
  assert.ok(!allowText.includes('未开启全文采集'), '全文段在场时不得误报未开启全文采集');
  assert.match(allowText, /PROMPT-A/);
  assert.match(allowText, /OUTPUT-A/);
  // 详情元信息：最终审批结果/决定方式/模型选择来源/尝试次数/标识在场（§8.5.1 详情字段定稿名）。
  // 冒号随「detail.*」标题片段语言（design §7.5）：中文标题接全角冒号。
  assert.match(allowText, /最终审批结果：拒绝（rejected）/);
  assert.match(allowText, /模型结论：放行（allow）/);
  assert.match(allowText, /决定方式：人工（human）/);
  assert.match(allowText, /模型选择来源：会话选择（session）/);
  assert.match(allowText, /尝试次数：1/);
  assert.match(allowText, /取证工具调用：0/, '详情 tools 计数行在场（design §8.5.1），0 正常显示');
  assert.match(allowText, /接管预设：auto-approve/);
  assert.match(allowText, /配置标识：a1b2c3d4e5f6/);
  assert.match(allowText, /策略标识：zh:missing/);
  assert.match(allowText, /归属：主会话（main）/);
  assert.match(allowText, /升权目标：danger-full-access/);

  // 收起 A、点开 B（摘要档且审查已执行：全文段均不在场、decision 在场）：第三级判「未开启全文采集」。
  const headsB = findAllByClass(render(view.component, props), 'dsafm_review_head');
  const headB = headsB.find((entry) => JSON.stringify(entry).includes('edit x.ts'));
  headB.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const bText = JSON.stringify(render(view.component, props));
  // B 六段缺（capture=summary 且审查已执行 → 证实未开启全文采集，design §8.5.1 分派链第三级）：
  // prompt/input/reasoning/output 四段 → 未开启全文采集；该级两条可确认说明不生效，
  // evidence/probes → 本次未记录此项（层级归位）。
  assert.equal((bText.match(/未开启全文采集/g) ?? []).length, 4, '摘要档已审查记录的四个全文段缺失各显示一次未开启全文采集');
  assert.equal((bText.match(/本次未记录此项/g) ?? []).length, 2, '全文段均不在场时 evidence/probes 归统一缺省，不误报可确认文案');
  assert.ok(!bText.includes('未取上下文'), '全文未采集时 evidence 缺失不得归「未取上下文」');
  assert.ok(!bText.includes('未调用取证工具'), '全文未采集时 probes 缺失不得归「未调用取证工具」');
  assert.ok(!bText.includes('模型未提供'), '全文未采集时 reasoning 缺失不得归为模型未提供');

  // 收起 B、点开 C（只有结算、审查未执行：decision 缺失）：全部分段缺失显示 —，不按 0 计（design §8.5）。
  const headsC = findAllByClass(render(view.component, props), 'dsafm_review_head');
  const headC = headsC.find((entry) => JSON.stringify(entry).includes('npm run build'));
  headC.props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const cText = JSON.stringify(render(view.component, props));
  assert.match(cText, /排队 — · 审查 — · 人工 —/, '缺失段显示 —，不按 0 计');
  assert.match(cText, /环节：排队（queue）/);
  assert.match(cText, /缺失或异常情况：队列已满（queue-overflow）/);
  // 记录视图按显示类别呈现（design §7.4.1）：固定前缀不在界面显示，记录原值仍在存储层。
  assert.match(cText, /队列已满（queue-overflow）/, '理由段按显示类别呈现');
  assert.ok(!cText.includes('审查未执行：'), '固定前缀不得显示在界面文案中');
  assert.ok(!cText.includes('工具总计'), '匹配不上时不得显示等式');
  assert.match(cText, /未匹配到工具行/, '匹配不上时必须标注，不猜 X');
  assert.match(cText, /审批 10 ms/, '无在场分段时 Z＝起止差（装配差值口径，非求和）');
  // C（queue-overflow 结算、decision 缺失＝审查未执行）：全文段缺失不构成「未开启」的证据，
  // 六个缺段全部归统一缺省（design §8.5.1 第三级以 decision 在场为前提）。
  assert.equal((cText.match(/本次未记录此项/g) ?? []).length, 6, '审查未执行记录的全部缺段归「本次未记录此项」');
  assert.ok(!cText.includes('未开启全文采集'), '审查未执行的记录不得归因未开启全文采集');
  assert.ok(!cText.includes('未取上下文'), '审查未执行的记录不得归因未取上下文');
  assert.ok(!cText.includes('最终审批结果：null'), 'C 行 decision 缺失时模型结论段不渲染');
});

test('审查视图 §8.5：起止缺失（旧记录）时 Z 退回在场分段之和；起止倒置同样回退', async () => {
  resetHooks();
  const client = loadClient();
  // 旧记录不带起止时间：Z 只能按在场分段求和；起止倒置（异常数据）不产生负值，同样回退。
  const rows = [
    { approvalId: 'apF', callId: 'call_F', toolName: 'pwsh', origin: 'main', escalation: null, queueMs: 150, reviewMs: 50, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'low', reason: 'r', subject: 'no-ts', truncated: false },
    { approvalId: 'apG', callId: 'call_G', toolName: 'pwsh', origin: 'main', escalation: null, startedAt: 500, endedAt: 400, queueMs: 10, reviewMs: 5, humanWaitMs: null, decision: 'deny', outcome: 'rejected', source: 'llm', model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'low', reason: 'r', subject: 'inverted', truncated: false },
  ];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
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
  assert.match(listText, /审批 200 ms/, '起止缺失时 Z＝在场分段之和（150+50）');
  assert.match(listText, /审批 15 ms/, '起止倒置按异常数据回退求和（10+5）');
});

test('审查视图：装配环节超时结算行——环节标签渲染为装配（assembly）（design §8.5.1）', async () => {
  resetHooks();
  const client = loadClient();
  const row = { approvalId: 'apD', callId: 'call_D', toolName: 'pwsh', origin: 'main', escalation: 'danger-full-access', startedAt: 1_700_000_030_000, endedAt: 1_700_000_030_020, queueMs: null, reviewMs: null, humanWaitMs: null, decision: null, outcome: 'rejected', source: 'timeout', model: null, effort: null, risk: null, auth: null, reason: '装配超时：配置读取、审查模型解析、操作回查或送审证据采集未在时限内完成', subject: 'npm i', truncated: false };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: { ...row, stage: 'assembly' } } };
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
  const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
  assert.equal(heads.length, 1, '恰一条记录');
  heads[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const text = JSON.stringify(render(view.component, props));
  assert.match(text, /环节：装配（assembly）/, 'stage=assembly 渲染定稿环节标签');
  assert.match(text, /装配超时/, '理由段携带装配超时原因');
});

test('审查视图：readFailed=true 时显示读取降级提示，详情缺段一律按一级缺省归「本次未记录此项」（design §8.3/§8.5.1）', async () => {
  resetHooks();
  const client = loadClient();
  // A 详情：全文段在场（prompt/output 有值）且无反证，若走常规分派链，evidence/probes 应归可确认专键；
  // 读取降级在场时按 §8.5.1 一级规则统一缺省，不冒充可确认原因。
  const rows = [TRACE_ROWS[0]];
  const detail = { ...TRACE_DETAILS.apA };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: true } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apA' ? detail : null } };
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
  assert.match(text, /记录读取失败或不完整，列表可能缺少条目/);
  // 保留范围说明常驻（§10.2）：读取降级不吞掉它。
  assert.match(text, /记录跟随产生它的会话/, '读取降级时保留范围说明仍在场');
  // 点开详情：读取降级的一级分派覆盖常规链——四个缺段全部「本次未记录此项」。
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.equal((detailText.match(/本次未记录此项/g) ?? []).length, 4, '读取降级在场时全部缺段归统一缺省（evidence/probes/reasoning/input）');
  assert.ok(!detailText.includes('未取上下文'), '读取降级时 evidence 缺失不得归「未取上下文」');
  assert.ok(!detailText.includes('未调用取证工具'), '读取降级时 probes 缺失不得归「未调用取证工具」');
  assert.ok(!detailText.includes('模型未提供'), '读取降级时 reasoning 缺失不得归「模型未提供」');
});

test('审查视图：writeFailed=true 显示未持久化横幅，详情 persisted=false 显示行级标注（design §8.3/§8.5）', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0] }];
  const detail = { ...TRACE_ROWS[0], ...TRACE_DETAILS.apA, persisted: false };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false, writeFailed: true } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apA' ? detail : null } };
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
  assert.match(text, /部分记录未持久化，插件重启后会丢失/, '会话级 writeFailed=true 渲染未持久化横幅');
  assert.ok(!text.includes('记录读取失败或不完整'), '读取未降级不渲染读取提示');
  // 点开详情：persisted=false 渲染行级标注（design §8.5 单值口径——部分未持久化同样为 false）。
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /该条记录或其中一部分未持久化，插件重启后对应内容会丢失/, '详情 persisted=false 渲染行级标注');

  // 对照：persisted=true（已落盘）不渲染行级标注；writeFailed=false 不渲染横幅。
  resetHooks(); // 替身钩子存储全局共享：清掉第一场景的 state，避免串味。
  const cleanDetail = { ...detail, persisted: true };
  const env2 = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false, writeFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apA' ? cleanDetail : null } };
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
  assert.ok(!cleanText.includes('未持久化'), '已持久化且无写失败：横幅与行级标注都不渲染');
});

test('审查视图 §10.2：tools 大于 0 反证「未调用取证工具」，probes 缺失归统一缺省', async () => {
  resetHooks();
  const client = loadClient();
  // 全文采集证实（prompt/output 在场）、evidence 在场、probes 缺失且 tools=2：已记录计数证伪「未调用」。
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apT', callId: 'call_T', decision: 'deny', outcome: 'rejected', source: 'llm' }];
  const detail = { ...rows[0], humanWaitMs: 0, prompt: 'PROMPT-T', output: 'OUTPUT-T', evidence: 'EV-T', tools: 2 };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apT' ? detail : null } };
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
  // probes 缺失但计数为 2：不得声称「未调用取证工具」；缺段与 input 同归统一缺省（design §8.5.1 反证）。
  assert.ok(!text.includes('未调用取证工具'), 'tools=2 证伪「未调用」，probes 缺失不得归「未调用取证工具」');
  assert.equal((text.match(/本次未记录此项/g) ?? []).length, 2, 'probes 与 input 两段缺失归统一缺省');
  assert.match(text, /取证工具调用：2/, '详情 tools 计数行在场，矛盾对用户可见');
});

test('审查视图 §10.2：degraded 含 transcript 反证「未取上下文」，evidence 缺失归统一缺省', async () => {
  resetHooks();
  const client = loadClient();
  // 全文采集证实（prompt/output 在场）、probes 在场、evidence 缺失且 degraded 多值含 transcript：
  // 采集环节读取失败由 degraded 段承载，不显示「未取上下文」（design §8.5.1 反证）。
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apE', callId: 'call_E', decision: 'deny', outcome: 'rejected', source: 'llm' }];
  const detail = { ...rows[0], humanWaitMs: 0, prompt: 'PROMPT-E', output: 'OUTPUT-E', probes: 'grep: ok', degraded: 'cwd,transcript' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apE' ? detail : null } };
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
  assert.ok(!text.includes('未取上下文'), 'degraded 含 transcript 时 evidence 缺失不得归「未取上下文」');
  assert.equal((text.match(/本次未记录此项/g) ?? []).length, 2, 'evidence 与 input 两段缺失归统一缺省');
  assert.match(text, /缺失或异常情况：工作目录缺失（cwd）、上下文读取失败或截断（transcript）/, '读取失败原因由 degraded 段承载');
});

test('审查视图 §10.2：degraded 含 transcript-read-failed 反证「未取上下文」，文案按专属键', async () => {
  resetHooks();
  const client = loadClient();
  // 读取失败与总量截断各自成键：渲染链（store→bridge→视图）按各自键取词，
  // 反证语义保持——不显示「未取上下文」，具体原因由 degraded 段承载。
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apR', callId: 'call_R', decision: 'deny', outcome: 'rejected', source: 'llm' }];
  const detail = { ...rows[0], humanWaitMs: 0, prompt: 'PROMPT-R', output: 'OUTPUT-R', probes: 'grep: ok', degraded: 'transcript-read-failed' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apR' ? detail : null } };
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
  assert.ok(!text.includes('未取上下文'), 'degraded 含 transcript-read-failed 时 evidence 缺失不得归「未取上下文」');
  assert.equal((text.match(/本次未记录此项/g) ?? []).length, 2, 'evidence 与 input 两段缺失归统一缺省');
  assert.match(text, /缺失或异常情况：上下文读取失败（transcript-read-failed）/, '该标记按专属键取词（不用读取失败/截断两义合并的文案）');
  assert.ok(!text.includes('上下文读取失败或截断'), '不得回落读取失败/截断两义合并的文案');
});

test('审查视图 §10.2：可信上下文摘要与补取结果行按结构映射，省略三态与 trusted-entry 前缀族成词', async () => {
  resetHooks();
  const client = loadClient();
  // 四条详情各验一态：ok（省略：无）／exhausted＋范围未知／none＋已知 seq 界限／disabled（已按配置关闭）；
  // degraded 混入 trusted-entry 前缀族与独立键，验证前缀取词保留完整原值（design §8.5.1）。
  const rows = [
    { ...TRACE_ROWS[0], approvalId: 'apT1', callId: 'call_T1', startedAt: TRACE_ROWS[0].startedAt, decision: 'deny', outcome: 'rejected', source: 'llm' },
    { ...TRACE_ROWS[0], approvalId: 'apT2', callId: 'call_T2', startedAt: TRACE_ROWS[0].startedAt + 1_000, decision: 'deny', outcome: 'rejected', source: 'llm' },
    { ...TRACE_ROWS[0], approvalId: 'apT3', callId: 'call_T3', startedAt: TRACE_ROWS[0].startedAt + 2_000, decision: 'deny', outcome: 'rejected', source: 'llm' },
    { ...TRACE_ROWS[0], approvalId: 'apT4', callId: 'call_T4', startedAt: TRACE_ROWS[0].startedAt + 3_000, decision: 'deny', outcome: 'rejected', source: 'llm' },
  ];
  const details = {
    apT1: { ...rows[0], humanWaitMs: 0, prompt: 'P1', output: 'O1', trusted: 'user: [seq 3] 允许写入 D:/tmp', backfill: 'ok;calls=2;scanned=10;added=10;evicted=0;omitted=none', degraded: 'trusted-entries-omitted,entries-omitted' },
    apT2: { ...rows[1], humanWaitMs: 0, prompt: 'P2', output: 'O2', trusted: 'user: [seq 9] x\\ndeveloper: [seq 11] y', backfill: 'exhausted;calls=1;scanned=900;added=2;evicted=0;omitted=unknown', degraded: 'trusted-entry:user/message,trusted-bytes-truncated,backfill-failed' },
    apT3: { ...rows[2], humanWaitMs: 0, prompt: 'P3', output: 'O3', trusted: '', backfill: 'none;omitted=seq 0-2', degraded: 'trusted-disabled,transcript-disabled' },
    apT4: { ...rows[3], humanWaitMs: 0, prompt: 'P4', output: 'O4', trusted: '', backfill: 'disabled;omitted=none', degraded: 'trusted-disabled' },
  };
  const texts = [];
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: details[args?.approvalId] ?? null } };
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
  // 列表按 startedAt 降序：heads[0]=apT4、heads[1]=apT3、heads[2]=apT2、heads[3]=apT1，按索引逐个展开断言。
  const byIndex = ['apT4', 'apT3', 'apT2', 'apT1'];
  for (const id of byIndex) {
    hookIndex = 0;
    const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
    heads[byIndex.indexOf(id)].props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    texts.push(JSON.stringify(render(view.component, props)));
  }
  const [t4, t3, t2, t1] = texts;
  assert.match(t1, /可信上下文摘要：user: \[seq 3\] 允许写入 D:\/tmp/, '可信摘要照原文呈现');
  assert.match(t1, /历史补取结果：受限历史补取：已补齐（ok）；calls=2；scanned=10；added=10；evicted=0；省略：无/, 'ok 结局映射＋数值段照原文＋省略：无');
  assert.match(t1, /缺失或异常情况：可信上下文条数省略（trusted-entries-omitted）、执行块条数省略（entries-omitted）/, '两独立键各自成词');
  assert.match(t2, /受限历史补取：边界耗尽（exhausted）；calls=1；scanned=900；added=2；evicted=0；剩余省略范围未知/, 'exhausted＋范围未知');
  assert.match(t2, /可信单条截断（trusted-entry:user\/message）、可信上下文字节淘汰（trusted-bytes-truncated）、历史补取失败（backfill-failed）/, 'trusted-entry 前缀族保留完整原值');
  assert.match(t3, /受限历史补取：未触发（none）；剩余省略：seq 0-2/, 'none＋已知 seq 界限');
  assert.match(t3, /缺失或异常情况：可信采集已主动关闭（trusted-disabled）、上下文采集已主动关闭（transcript-disabled）/, '两个主动关闭键成词');
  assert.match(t4, /受限历史补取：已按配置关闭（disabled）；省略：无/, 'disabled 结局映射（不再「含义未知」）');
  assert.ok(!t1.includes('（含义未知）') && !t2.includes('（含义未知）') && !t3.includes('（含义未知）') && !t4.includes('（含义未知）'), '新键全部命中字典，无未知回落');
});

test('审查视图 §10.2：output 缺失且 decision=error 归「模型未提供」，无 transcript 反证时不误报（design §8.5.1）', async () => {
  resetHooks();
  const client = loadClient();
  // 全文档记录：prompt 在场证实全文采集（二级分派前提）；decision=error、output 缺失（结算为故障类，
  // 正文未产生）、reasoning 在场——「模型未提供」只可能出自 output 分支（absentKeyOf 二级分派），
  // 不落入统一缺省；degraded 无 transcript（无反证）、tools 无（计数缺失，无从反证）。
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apO', callId: 'call_O', decision: 'error', outcome: 'rejected', source: 'llm' }];
  const detail = { ...rows[0], humanWaitMs: 0, prompt: 'PROMPT-O', reasoning: 'REASON-O', evidence: 'EV-O', probes: 'PROB-O' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apO' ? detail : null } };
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
  assert.match(text, /PROMPT-O/, '全文段在场（全文采集证实）');
  assert.match(text, /REASON-O/, 'reasoning 在场，排除 reasoning 分支出文案');
  assert.match(text, /模型结论：失败（error）/, 'decision=error 的模型结论照常渲染');
  // reasoning 在场时唯一一次「模型未提供」只能来自 output 缺失＋decision=error 分支（design §8.5.1）。
  assert.equal((text.match(/模型未提供/g) ?? []).length, 1, 'output 缺失且 decision=error → 模型未提供（§8.5.1 二级分派）');
  assert.equal((text.match(/本次未记录此项/g) ?? []).length, 1, 'input 缺失（全文采集下无反证）→ 本次未记录此项');
  assert.ok(!text.includes('未开启全文采集'), '全文采集证实时 output 缺失不得归「未开启全文采集」');
});

test('审查视图：capture 生效标记三分派——旧记录缺失与 capture=full 全文缺失归统一缺省（design §8.5.1）', async () => {
  resetHooks();
  const client = loadClient();
  // 旧记录（无 capture 字段）与 capture=full 但全文段缺失（模型不可用早退、提示构建抛错）：
  // 「全文段均不在场」不构成「未开启」的证据，全部缺段归「本次未记录此项」（不冒充可确认原因）。
  const rows = [
    { ...TRACE_ROWS[1], approvalId: 'apL', callId: 'call_L', subject: 'legacy edit' },
    { ...TRACE_ROWS[1], approvalId: 'apF', callId: 'call_F', subject: 'full lost edit' },
  ];
  const details = {
    apL: { ...TRACE_ROWS[1], approvalId: 'apL', humanWaitMs: 0, layer: 'session', attempts: 1 },
    apF: { ...TRACE_ROWS[1], approvalId: 'apF', humanWaitMs: 0, layer: 'session', attempts: 2, capture: 'full' },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: details[args?.approvalId] ?? null } };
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
  // 点开旧记录：capture 缺失 → 无法确认采集档，六个缺段全部统一缺省。
  const heads = findAllByClass(render(view.component, props), 'dsafm_review_head');
  heads.find((entry) => JSON.stringify(entry).includes('legacy edit')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const legacyText = JSON.stringify(render(view.component, props));
  assert.equal((legacyText.match(/本次未记录此项/g) ?? []).length, 6, 'capture 缺失（旧记录）的全部缺段归统一缺省');
  assert.ok(!legacyText.includes('未开启全文采集'), '无 capture 标记不得判「未开启全文采集」');
  assert.ok(!legacyText.includes('未取上下文'), '旧记录 evidence 缺失不得归「未取上下文」');

  // 切到 capture=full 但全文段缺失：全文未形成（早退/抛错），同样不构成「未开启」的证据。
  hookIndex = 0;
  const heads2 = findAllByClass(render(view.component, props), 'dsafm_review_head');
  heads2.find((entry) => JSON.stringify(entry).includes('full lost edit')).props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const fullText = JSON.stringify(render(view.component, props));
  assert.equal((fullText.match(/本次未记录此项/g) ?? []).length, 6, 'capture=full 全文段缺失的全部缺段归统一缺省');
  assert.ok(!fullText.includes('未开启全文采集'), 'capture=full 时全文缺失不得误报「未开启全文采集」');
});

test('审查视图：旧格式行（无 outcome）主位＝模型结论并附「未记录最终审批结果」，详情同样说明缺失（design §8.5）', async () => {
  resetHooks();
  const client = loadClient();
  // 旧格式：只有审查行（decision=allow），没有结算行（outcome 缺失）——不冒充最终批准。
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apD', callId: 'call_D', outcome: undefined }];
  const detail = { ...TRACE_DETAILS.apA, approvalId: 'apD' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apD' ? detail : null } };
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
  assert.match(listText, /模型结论：放行（allow）/, '无 outcome 时主位回退为模型结论（design §8.5）');
  assert.match(listText, /未记录最终审批结果/, '行内附「未记录最终审批结果」说明，不冒充最终批准');
  assert.ok(!listText.includes('最终审批：'), '无 outcome 的行不得出现「最终审批：」主位标注');
  // 点开详情：结果缺失同样说明（detail.outcome 行显式标注缺失，而非静默跳过）。
  findAllByClass(render(view.component, props), 'dsafm_review_head')[0].props.onClick();
  hookIndex = 0;
  render(view.component, props);
  await tick();
  await tick();
  hookIndex = 0;
  const detailText = JSON.stringify(render(view.component, props));
  assert.match(detailText, /最终审批结果：未记录最终审批结果/, '详情同样说明结果缺失（design §8.5）');
  assert.match(detailText, /模型结论：放行（allow）/);
});

test('审查视图 §10.2：enum 探测式取词、多值顿号连接、entry 前缀族、degraded=none 不列段', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apX', decision: 'deny', outcome: 'rejected' }];
  const details = {
    apX: {
      ...rows[0],
      humanWaitMs: 0,
      layer: 'made-up-layer',
      fieldsDefaulted: 'risk,auth',
      degraded: 'queue-overflow,entry:tool-call',
      evidence: 'EV',
    },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: details[args?.approvalId] ?? null } };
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
  // enum 探测（§10.2）：字典没有 layer.made-up-layer → 不抛错，按 enum.unknown 展示原值。
  assert.match(text, /模型选择来源：made-up-layer（含义未知）/, '未知枚举按「原值（含义未知）」展示');
  // fieldsDefaulted 多值：逐项映射后以顿号连接。
  assert.match(text, /自动补全的字段：风险分级（risk）、授权分级（auth）/);
  // degraded 多值：逐项映射＋entry 前缀族按 degraded.entry 映射并保留完整原值。
  assert.match(text, /缺失或异常情况：队列已满（queue-overflow）、单条证据截断（entry:tool-call）/);
});

test('审查视图 §7.5：降级串面生产码集逐码成词——§8.2 补登 12 码＋待处理前缀族不显示「含义未知」，闭集外新造值仍回落未知', async () => {
  resetHooks();
  const client = loadClient();
  // §8.2 登记码（design §7.5 命名空间分列）：降级串面此前缺词条的 12 稳定码＋
  // pending-entries-omitted；pending-entry:<事件类型> 前缀族另行验证。
  const codes = [
    'source-unverified', 'turn-unverified', 'workspace-unavailable', 'root-changed', 'root-rejected',
    'history-partial', 'delegation-brief', 'fixed-version-unavailable', 'pending-unavailable',
    'material-scope-incomplete', 'external-condition-unverified', 'authorization-basis-missing',
    'pending-entries-omitted',
  ];
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apD', decision: 'deny', outcome: 'rejected' }];
  const details = {
    apD: {
      ...rows[0],
      humanWaitMs: 0,
      degraded: [...codes, 'pending-entry:user/message', 'future-degraded-code'].join(','),
      evidence: 'EV',
    },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: details[args?.approvalId] ?? null } };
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
  // 逐码断言：渲染值＝字典词条（含义成词、原码随行），生产码集不再落「含义未知」。
  for (const code of codes) {
    const entry = REVIEW_TEXT[`degraded.${code}`];
    assert.ok(typeof entry === 'string' && entry.length > 0, `REVIEW_TEXT 应有词条 degraded.${code}`);
    assert.ok(text.includes(entry), `降级串面 ${code} 应渲染为含义词条`);
    assert.equal(text.includes(`${code}（含义未知）`), false, `已登记码 ${code} 不得显示「含义未知」`);
  }
  // pending-entry 前缀族：按前缀取词并保留完整原值（同 entry:/trusted-entry: 手法）。
  assert.ok(text.includes(REVIEW_TEXT['degraded.pending-entry'].replace('pending-entry:…', 'pending-entry:user/message')), 'pending-entry 前缀族应渲染为含义词条并保留完整原值');
  // 未知回落只用于真正未登记的值（design §7.5 反例核对）。
  assert.match(text, /future-degraded-code（含义未知）/, '闭集外新造值仍按「原值（含义未知）」回落');
});

test('审查视图 §10.2：degraded=none 表示无标记，不渲染该段', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apN' }];
  const detail = { ...rows[0], humanWaitMs: 0, degraded: 'none' };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: args?.approvalId === 'apN' ? detail : null } };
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
    'cardstate.waiting.deny': '自动审查结论为拒绝：{reason}',
    'cardstate.waiting.timeout': '自动审查超时，未取得有效结论',
    'cardstate.waiting.error': '自动审查未取得有效结论：{reason}',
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
  // deny 且理由为空：省略冒号与理由（design §7.4）。
  const denyEmpty = await renderEntry(dockEntry({ cause: 'deny', reason: '', deadlineAt: null, deadlineKind: null }));
  assert.match(denyEmpty, /等待你决定 · 自动审查结论为拒绝/, 'deny 空理由时省略冒号与理由');
  // timeout：固定文案，不带理由位。
  const timeout = await renderEntry(dockEntry({ cause: 'timeout', reason: 'ignored', deadlineAt: null, deadlineKind: null }));
  assert.match(timeout, /等待你决定 · 自动审查超时，未取得有效结论/);
  // queue-timeout：排队等待超时转人工——按排队环节表述，明示未进入模型审查，
  // 不冒充审查超时。
  const queueTimeout = await renderEntry(dockEntry({ cause: 'queue-timeout', reason: '', deadlineAt: null, deadlineKind: null }));
  assert.match(queueTimeout, /等待你决定 · 排队等待超时，未进入模型审查/);
  assert.ok(!queueTimeout.includes('自动审查超时'), '排队超时不得误称审查超时');
  // 客户端防御（§10.2）：cause 缺失按 error 展示，未命中类别清单的原因按「其他通道故障（原文）」。
  const noCause = await renderEntry(dockEntry({ reason: 'boom', deadlineAt: null, deadlineKind: null, cause: undefined }));
  assert.match(noCause, /等待你决定 · 自动审查未取得有效结论：其他通道故障（boom）/, 'cause 缺失时回退 error 文案并套显示类别');
  assert.ok(!noCause.includes('undefined'));
});

test('接管审批卡 §7.4：倒计时按状态锚定，deadlineKind 与状态矛盾（归一化错误）不得使两类时限互串', async () => {
  resetHooks();
  const client = loadClient();
  const dict = {
    'cardstate.reviewing': '正在自动审批',
    'cardstate.waiting': '等待你决定',
    'cardstate.waiting.deny': '自动审查结论为拒绝：{reason}',
    'cardstate.waiting.error': '自动审查未取得有效结论：{reason}',
    'countdown.seconds': '{n}s 后自动拒绝',
    'countdown.minutes': '{m}m {s}s 后自动拒绝',
    'countdown.review': '审查时限剩余 {n}s',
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
    assert.match(swappedKind, /后自动拒绝/, 'waiting-human 一律按人工截止渲染自动拒绝倒计时');
    assert.ok(!swappedKind.includes('审查时限'), 'deadlineKind 与状态矛盾时不得串显审查时限文案');
    // 矛盾组合二：审查中却标 human 截止 → 按状态取审查语义（审查时限），不得串显自动拒绝。
    const swappedKind2 = await renderEntry(dockEntry({ state: 'reviewing', reason: null, deadlineAt: 1_090_000, deadlineKind: 'human' }));
    assert.match(swappedKind2, /审查时限剩余/, 'reviewing 一律按审查截止渲染审查时限');
    assert.ok(!swappedKind2.includes('后自动拒绝'), 'deadlineKind 与状态矛盾时不得串显自动拒绝倒计时');
    // 常规组合仍按各自语义：reviewing + review + null 截止 → 回退防御（无倒计时、无退役的无时限文案）。
    const noDeadline = await renderEntry(dockEntry({ state: 'reviewing', reason: null, deadlineAt: null, deadlineKind: 'review' }));
    assert.ok(!noDeadline.includes('审查无时限'), '退役文案 countdown.unlimited 不得出现');
    assert.ok(!noDeadline.includes('审查时限剩余'), '缺失截止不得渲染倒计时');
  } finally {
    Date.now = realNow;
  }
});

/** 当前字典、等义样本和源文本变异使用同一个登记集与事实检查器。 */
function dictionaryFactFailures(dicts) {
  return Object.entries(dicts).flatMap(([lang, dict]) => Object.keys(COPY_FACTS)
    .flatMap((key) => copyFactFailures(key, lang, dict[key]).map((fact) => `${lang}/${key}: ${fact}`)));
}

test('当前mode帮助确实受测：两语关闭仍接管的加载副本必须失败', () => {
  assert.ok(Object.hasOwn(COPY_FACTS, 'help.mode'), '专用mode键必须进入真实字典枚举');
  const badCopy = {
    zh: '关闭仍正常接管；没有规则检查和模型说明。',
    en: 'Off still takes over; no rule check or LLM review is needed.',
  };
  const source = SOURCE.replace(/("help\.mode":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix) => {
    const text = whole.includes('总开关') ? badCopy.zh : badCopy.en;
    return prefix + JSON.stringify(text);
  });
  for (const lang of ['zh', 'en']) {
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    assert.equal(env.dictionaries[0].dicts[lang]['help.mode'], badCopy[lang], '变异必须进入实际加载字典');
    assert.ok(dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/help.mode:`)), '同一live检查必须检出关闭反转');
  }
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
  // 独立反转语料：整句追加到当前真实字典值上、经 SOURCE 装载走同一 live 检查链，
  // 不以生产文案的任何字面锚点定位——等义改写生产条目不影响本用例。反转句覆盖开态两个
  // 审查义务、关态新请求接管／在途中止／已写入撤销与宿主流程受影响。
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
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  for (const lang of ['zh', 'en']) {
    assert.deepEqual(checkModeHelpFacts(dicts[lang]['help.mode']), [], `${lang} 当前生产文案全部事实在场`);
    assert.deepEqual(copyFactFailures('help.mode', lang, dicts[lang]['help.mode']), []);
  }
  for (const [lang, denial, id] of corpus) {
    const mutated = dicts[lang]['help.mode'] + denial;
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
    assert.ok(copyFactFailures('help.mode', lang, actual).length > 0, '同一live接线不得绕开专用权威');
  }
  assert.equal(corpus.length, 19);
  // 等义正例：整条替换为等义改写后，同一完整检查链（live 装载＋事实判据）必须通过。
  const equivalents = {
    zh: '总开关：开启时执行规则检查与模型审查并接管；切换为「完全不接管」后，插件不再处理新的升权请求，它们按宿主原有的审批流程处理；正在审查或还在排队的请求按开始时的规则继续到完成；已写入子会话的审批策略与身份、审查记录与会话模型选择不会被撤销。',
    en: 'Master switch: when on, it runs the rule check and an independent model review as it takes over; when off, the plugin no longer handles new escalation requests — they follow the host\'s original approval flow; requests still reviewing or queued continue under their starting rules until finished; approval policies and identities already written to subagent sessions, review records, and session model choices are not revoked.',
  };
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
    assert.deepEqual(copyFactFailures('help.mode', lang, equivalents[lang]), [], `${lang} 等义改写过统一事实判据`);
    assert.deepEqual(dictionaryFactFailures(env.dictionaries[0].dicts).filter((failure) => failure.startsWith(`${lang}/help.mode:`)), [], `${lang} 等义改写过同一live检查链`);
  }
});

test('当前零值与拒绝规则提示：直接反转加载副本由同一live检查检出', () => {
  for (const [key, replacements] of [
    ['hint.human.timeoutMs', { zh: '等待人工的上限（毫秒）；0 立即不拒绝。', en: "Human-answer wait limit (ms); 0 immediately doesn't reject." }],
    ['hint.denyPatterns', { zh: '每行一条正则表达式；命中不拒绝，模型与人工都不能推翻。', en: 'One regex per line; a hit does not reject, and neither model nor human can override it.' }],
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

test('当前拒绝关系：独立反转语料失败，等义改写与等待卡否定最终结果允许', (t) => {
  resetHooks();
  const baseline = makeCtx();
  loadClient().apply(baseline.ctx);
  const dicts = baseline.dictionaries[0].dicts;
  const cases = [];
  // 独立反转语料：整句追加到当前真实字典值上，不以生产措辞为定位前提——
  // 「命中即直接拒绝」改成「命中后立即拒绝」等等义改写不会让反转反例失效。
  for (const key of ['hint.denyPatterns', 'help.denyPatterns']) {
    for (const [lang, denial] of [
      ['zh', '命中后可以不直接拒绝。'],
      ['zh', '命中后可能不拒绝。'],
      ['zh', '未命中即直接拒绝。'],
      ['en', ' After a hit it may not reject directly.'],
      ['en', ' A hit does not always reject.'],
      ['en', ' No hit rejects outright.'],
    ]) cases.push([key, lang, dicts[lang][key] + denial, false]);
    cases.push([key, 'zh', '未命中继续审查；' + dicts.zh[key], true]);
    cases.push([key, 'en', 'No match continues review; ' + dicts.en[key], true]);
    // 等义正例（问题单点名的改写方向）：整条替换为独立等义句后过同一 live 检查链。
    cases.push([key, 'zh', key === 'hint.denyPatterns' ? '每行一条正则表达式；命中后立即拒绝，模型与人工都不能推翻。' : dicts.zh[key].replaceAll('命中即直接拒绝', '命中后立即拒绝'), true]);
    cases.push([key, 'en', key === 'hint.denyPatterns' ? 'One regex per line; a match immediately rejects, beyond model or human.' : dicts.en[key].replaceAll('hit rejects outright', 'match immediately rejects'), true]);
  }
  for (const [lang, suffix, valid] of [
    ['zh', '。这不是最终审批结果，仍等待人工作答。', true],
    ['en', '. This is not the final approval outcome; a human answer is still pending.', true],
    ['zh', '。这就是最终审批结果，无需人工。', false],
    ['en', '. This is the final approval outcome; no human is needed.', false],
  ]) cases.push(['cardstate.waiting.deny', lang, dicts[lang]['cardstate.waiting.deny'] + suffix, valid]);
  for (const [key, lang, value, valid] of cases) {
    let count = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      count++;
      return prefix + JSON.stringify(value);
    });
    assert.equal(count, 1, '只替换目标语言的实际字典条目');
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    assert.equal(env.dictionaries[0].dicts[lang][key], value, '关系变异实际加载');
    const failures = dictionaryFactFailures(env.dictionaries[0].dicts);
    if (valid) assert.deepEqual(failures, [], '否定最终结果的等义补充须通过同一live检查');
    else assert.ok(failures.some((failure) => failure.startsWith(`${lang}/${key}:`)), '直接反转须在live检查失败');
  }
});

test('当前关键正向事实：逐项在真实关系前插不/not必须由live检查检出', (t) => {
  resetHooks();
  const originalEnv = makeCtx();
  loadClient().apply(originalEnv.ctx);
  const dicts = originalEnv.dictionaries[0].dicts;
  const mutations = [
    ['hint.reviewer.parentModelRules', 'zh', '先于', '不先于'],
    ['help.reviewer.parentModelRules', 'zh', '先于', '不先于'],
    ['hint.reviewer.parentModelRules', 'zh', '更优先', '不更优先'],
    ['help.reviewer.parentModelRules', 'zh', '更优先', '不更优先'],
    ['hint.reviewer.parentModelRules', 'en', 'hit beats', 'hit does not beat'],
    ['help.reviewer.parentModelRules', 'en', 'hit outranks', 'hit does not outrank'],
    ['hint.reviewer.parentModelRules', 'en', 'session choice beats', 'session choice does not beat'],
    ['help.reviewer.parentModelRules', 'en', 'session choice outranks', 'session choice does not outrank'],
    ['help.reviewer.timeoutMs', 'zh', '连续计时', '不连续计时'],
    ['help.reviewer.timeoutMs', 'en', 'from request entry', 'not from request entry'],
    ['help.ui.humanCardDuringReview', 'zh', '人工结果优先', '人工结果不优先'],
    ['help.ui.humanCardDuringReview', 'en', 'human answer wins', 'human answer does not win'],
    ['hint.human.timeoutMs', 'zh', '立即拒绝', '不立即拒绝'],
    ['hint.human.timeoutMs', 'en', 'rejects immediately', 'does not reject immediately'],
    ['help.human.timeoutMs', 'zh', '立即拒绝', '立即不拒绝'],
    ['help.human.timeoutMs', 'en', 'rejects immediately', 'does not reject immediately'],
    ['hint.reviewer.timeoutMs', 'zh', '立即超时', '不立即超时'],
    ['hint.reviewer.timeoutMs', 'en', 'times out immediately', 'does not time out immediately'],
  ];
  for (const key of ['help.reviewer.model', 'warn.modelIssue.globalUnset', 'warn.modelIssue.followParent', 'warn.modelIssue.globalUnsetShadowed', 'composer.title']) {
    mutations.push([key, 'zh', '独立', '不独立']);
    mutations.push([key, 'en', key === 'composer.title' ? 'called independently' : 'an independent call', key === 'composer.title' ? 'not called independently' : 'not an independent call']);
  }
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 28; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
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

test('当前条件事实有限清单：双语最小类别反转必须在真实字典中失败', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const cases = [];
  const add = (key, lang, from, to) => cases.push([key, lang, from, to]);
  for (const key of ['hint.tools', 'help.tools']) {
    add(key, 'zh', '空清单', '非空清单');
    add(key, 'en', key === 'hint.tools' ? 'empty covers' : 'Empty covers', 'Non-empty covers');
  }
  for (const key of ['help.trigger.presets', 'card.presets.none']) {
    add(key, 'zh', '清单为空', '清单不为空');
    add(key, 'en', 'empty list', 'non-empty list');
  }
  add('help.denyPatterns', 'zh', '空清单只关闭', '非空清单只关闭');
  add('help.denyPatterns', 'en', 'empty list disables', 'non-empty list disables');
  add('help.reviewer.model', 'zh', '推理强度留空', '推理强度不留空');
  add('help.reviewer.model', 'en', 'empty effort', 'non-empty effort');
  add('help.human.timeoutMs', 'zh', '＝交给人工决定', '＝直接拒绝');
  add('help.human.timeoutMs', 'en', 'fallback is Ask', 'fallback is Reject');
  for (const part of ['hint', 'help']) for (const field of ['reviewer.timeoutMs', 'human.timeoutMs', 'reviewer.maxTokens', 'ui.injectMaxBytes']) {
    add(`${part}.${field}`, 'zh', '0 ', '非0 ');
    add(`${part}.${field}`, 'en', '0 ', 'non-zero ');
  }
  add('hint.mode', 'zh', '关闭后', '开启后');
  add('hint.mode', 'en', 'off means', 'on means');
  add('help.mode', 'zh', '完全不接管」后', '完全接管」后');
  add('help.mode', 'en', 'Do not take over', 'Take over');
  add('help.trigger.auditEverySkip', 'zh', '开启后', '关闭后');
  add('help.trigger.auditEverySkip', 'en', 'On: every', 'Off: every');
  add('help.trigger.auditEverySkip', 'zh', '关闭时', '开启时');
  add('help.trigger.auditEverySkip', 'en', 'off: one', 'on: one');
  add('help.ui.humanCardDuringReview', 'zh', '关闭时', '开启时');
  add('help.ui.humanCardDuringReview', 'en', 'Off: the card', 'On: the card');
  for (const key of ['hint.reviewer.model', 'help.reviewer.model', 'warn.modelIssue.globalUnset', 'warn.modelIssue.followParent', 'warn.modelIssue.globalUnsetShadowed']) {
    add(key, 'zh', '未设置', '已设置');
    add(key, 'en', key.includes('globalUnset') ? 'not set' : 'unset', key.includes('globalUnset') ? 'already set' : 'set');
  }
  add('warn.modelIssue.globalUnset', 'zh', '无有效会话选择', '有有效会话选择');
  add('warn.modelIssue.globalUnset', 'zh', '无有效映射', '有有效映射');
  add('warn.modelIssue.globalUnset', 'en', 'no effective session choice', 'an effective session choice');
  add('warn.modelIssue.globalUnset', 'en', 'no effective rule', 'an effective rule');
  add('warn.modelIssue.followParent', 'zh', '会话未单独选择', '会话已单独选择');
  add('warn.modelIssue.followParent', 'en', 'session has no reviewer', 'session has a reviewer');
  for (const key of ['warn.modelIssue.global', 'warn.modelIssue.rule', 'warn.modelIssue.session']) {
    add(key, 'zh', '不可用', '可用');
    add(key, 'en', 'unavailable', 'available');
  }
  add('help.ui.inject', 'zh', '选择「不发送」＝', '选择「全部发送」＝');
  add('help.ui.inject', 'en', 'send none sends', 'send all sends');
  for (const key of ['hint.tools', 'help.tools']) {
    add(key, 'zh', '空清单', '不为空的清单');
    add(key, 'en', key === 'hint.tools' ? 'empty covers' : 'Empty covers', 'Not empty covers');
  }
  for (const key of ['hint.trigger.presets', 'help.trigger.presets']) {
    add(key, 'zh', '清单内', '清单外');
    add(key, 'en', 'listed', 'unlisted');
  }
  add('help.fallback', 'zh', '交给人工决定＝', '直接拒绝＝');
  add('help.fallback', 'en', 'Ask shows', 'Reject shows');
  add('help.human.timeoutMs', 'zh', '仅在', '不只在');
  add('help.human.timeoutMs', 'en', 'used only when', 'used not only when');
  add('warn.modelIssue.globalUnset', 'zh', '仅当', '不只当');
  add('warn.modelIssue.globalUnset', 'en', 'only when', 'not only when');
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 62; // B 类措辞锚用例数；'0 ' 纯数值锚（A 类，16 条）保持精确在场断言
  for (const [key, lang, from, to] of cases) {
    if (from === '0 ') assert.ok(dicts[lang][key].includes(from), `${key}/${lang} 纯数值锚（A类）必须精确在场：'0 '`);
    else if (!dicts[lang][key].includes(from)) { skipMissingAnchor(t, `条件事实清单/${lang}/${key}`, from); skippedAnchors++; continue; }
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
    assert.equal(env.dictionaries[0].dicts[lang][key], mutated, '条件相反值确已进入实际字典');
    assert.ok(dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/${key}:`)), `${key}/${lang} 条件${from}→${to}必须失败`);
  }
  assert.equal(cases.length, 78, '有限实际条件清单数量变更必须明确');
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `条件事实变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('当前条件动作有限清单：条件保留而动作直接反转仍必须失败', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const cases = [];
  const add = (key, lang, from, to) => cases.push([key, lang, from, to]);
  for (const key of ['hint.tools', 'help.tools']) {
    add(key, 'zh', '覆盖', '不覆盖');
    add(key, 'en', 'covers', 'does not cover');
  }
  for (const key of ['help.trigger.presets', 'card.presets.none']) {
    add(key, 'zh', key === 'help.trigger.presets' ? '都不接管' : '都不会接管', '都接管');
    add(key, 'en', 'no known preset', 'every known preset');
  }
  add('help.denyPatterns', 'zh', '只关闭', '不只关闭');
  add('help.denyPatterns', 'en', 'list disables', 'list does not disable');
  add('help.reviewer.model', 'zh', '表示自动选择', '表示不自动选择');
  add('help.reviewer.model', 'en', 'effort is automatic', 'effort is not automatic');
  add('help.human.timeoutMs', 'zh', '时使用', '时不使用');
  add('help.human.timeoutMs', 'en', 'used only when', 'not used only when');
  for (const key of ['hint.trigger.presets', 'help.trigger.presets']) {
    add(key, 'zh', key === 'hint.trigger.presets' ? '接管升权' : '处理升权', key === 'hint.trigger.presets' ? '不接管升权' : '不处理升权');
    add(key, 'en', 'hand ', 'do not hand ');
  }
  add('help.fallback', 'zh', '＝显示人工审批卡片', '＝不显示人工审批卡片');
  add('help.fallback', 'en', 'Ask shows', 'Ask does not show');
  for (const key of ['hint.reviewer.model', 'help.reviewer.model', 'warn.modelIssue.globalUnset', 'warn.modelIssue.followParent', 'warn.modelIssue.globalUnsetShadowed']) {
    add(key, 'zh', key === 'hint.reviewer.model' || key === 'help.reviewer.model' ? '使用执行助手' : '跟随执行助手', key === 'hint.reviewer.model' || key === 'help.reviewer.model' ? '不使用执行助手' : '不跟随执行助手');
    add(key, 'en', key === 'hint.reviewer.model' ? 'means the agent' : key === 'help.reviewer.model' ? 'default reviews' : 'reviews follow', key === 'hint.reviewer.model' ? 'does not mean the agent' : key === 'help.reviewer.model' ? 'default does not review' : 'reviews do not follow');
  }
  for (const part of ['hint', 'help']) {
    add(`${part}.reviewer.maxTokens`, 'zh', '0 不向模型传', '0 不是不向模型传');
    add(`${part}.reviewer.maxTokens`, 'en', '0 sends no cap', '0 does not send no cap');
    add(`${part}.ui.injectMaxBytes`, 'zh', '0 不裁剪', '0 不是不裁剪');
    add(`${part}.ui.injectMaxBytes`, 'en', '0 does not trim', '0 does not not trim');
    add(`${part}.human.timeoutMs`, 'zh', part === 'hint' ? '立即拒绝' : '表示立即拒绝', part === 'hint' ? '立即不拒绝' : '表示立即不拒绝');
    add(`${part}.human.timeoutMs`, 'en', '0 rejects immediately', '0 does not reject immediately');
    add(`${part}.reviewer.timeoutMs`, 'zh', '0 立即超时', '0 立即不超时');
    add(`${part}.reviewer.timeoutMs`, 'en', '0 times out immediately', '0 does not time out immediately');
  }
  add('hint.mode', 'zh', '完全不接管', '完全接管');
  add('hint.mode', 'en', 'no take-over', 'not no take-over');
  add('help.mode', 'zh', '不再由插件接管', '仍由插件接管');
  add('help.mode', 'en', 'are no longer handled', 'are still handled');
  add('help.trigger.auditEverySkip', 'zh', '都逐条记录', '都不逐条记录');
  add('help.trigger.auditEverySkip', 'en', 'skip is logged', 'skip is not logged');
  add('help.trigger.auditEverySkip', 'zh', '只记录一条', '不只记录一条');
  add('help.trigger.auditEverySkip', 'en', 'off: one line', 'off: not one line');
  add('help.ui.humanCardDuringReview', 'zh', '后显示卡片', '后不显示卡片');
  add('help.ui.humanCardDuringReview', 'en', 'Off: the card appears', 'Off: the card does not appear');
  add('help.ui.inject', 'zh', '一条都不发送', '一条都不是不发送');
  add('help.ui.inject', 'en', 'send none sends no notices', 'send none sends not no notices');
  add('help.fallback', 'zh', '＝按拒绝结算', '＝不按拒绝结算');
  add('help.fallback', 'en', 'reject settles', 'reject does not settle');
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 60; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
  for (const [key, lang, from, to] of cases) {
    if (!dicts[lang][key].includes(from)) { skipMissingAnchor(t, `条件动作清单/${lang}/${key}`, from); skippedAnchors++; continue; }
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
    assert.ok(dictionaryFactFailures(env.dictionaries[0].dicts).some((failure) => failure.startsWith(`${lang}/${key}:`)), `${key}/${lang} 动作${from}→${to}必须失败`);
  }
  assert.equal(cases.length, 60);
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `条件动作变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('全部行为事实有限反例：72行为、3可能性与1备用条件事实的中英相反值可失败', (t) => {
  const roster = {
    '采用模型或供应商默认': [['由模型或供应商默认值决定', '不由模型或供应商默认值决定'], ['leaving the model or provider default', 'not leaving the model or provider default']],
    '额度可能先用于推理': [['可能先把额度', '绝不会先把额度'], ['may spend the budget', 'never spend the budget']],
    '审查文本和执行通知': [['发给审查模型', '不发给审查模型'], ['texts sent', 'texts not sent']],
    '审查期间提前人工卡片': [['提前显示', '不提前显示'], ['appears early', 'does not appear early']],
    '阈值依模型和强度': [['因模型与推理强度而异', '不因模型与推理强度而异'], ['threshold varies', 'threshold does not vary']],
    '清单外宿主流程': [['保持宿主', '不保持宿主'], ['rest keep', 'rest do not keep']],
    '接管升权': [['处理升权', '不处理升权'], ['hand escalation', 'do not hand escalation']],
    '其他预设保留流程': [['保持宿主', '不保持宿主'], ['presets keep', 'presets do not keep']],
    '未知预设按设置': [['按「无法识别权限预设时」', '不按「无法识别权限预设时」'], ['presets follow', 'presets do not follow']],
    '强度自动低档': [['就使用 `low`', '就不使用 `low`'], ['use `low`', 'do not use `low`']],
    '否则模型默认': [['由模型默认值决定', '不由模型默认值决定'], ['model default decide', 'model default not decide']],
    '旧纯id任意provider': [['按任意 provider', '不按任意 provider'], ['read as any-provider', 'read as not any-provider']],
    '装配结论全程': [['涵盖装配', '不涵盖装配'], ['covering assembly', 'not covering assembly']],
    '到点拒绝': [['到点按拒绝结算', '到点不按拒绝结算'], ['Expiry settles as a rejection', 'Expiry does not settle as a rejection']],
    '仅人工备用条件': [['，仅在「自动审查未允许时＝交给人工决定」时使用；此时 0 立即拒绝', '；0 立即拒绝'], [', used only when the fallback is Ask; then 0 rejects immediately', '; 0 rejects immediately']],
    '请求起算用剩余': [['只使用剩余时间', '不使用剩余时间'], ['only gets the remainder', 'does not get the remainder']],
    '交人工重新起算': [['重新开始计时', '不重新开始计时'], ['handoff itself', 'not the handoff itself']],
    '范围仍审查': [['仍须通过规则检查与模型审查', '无需通过规则检查与模型审查'], ['still passes the rule checks and the review', 'still need not pass the rule checks or the review']],
    '完全访问最宽': [['＝最宽', '＝不最宽'], ['is widest', 'is not widest']],
    '拒绝结算': [['按拒绝结算', '不按拒绝结算'], ['reject settles', 'reject does not settle']],
    '人工卡片和超时拒绝': [['到点按拒绝结算', '到点不按拒绝结算'], ['human limit rejects', 'human limit does not reject']],
    '分叉按主会话': [['按主会话对待', '不按主会话对待'], ['as main sessions', 'as not main sessions']],
    '全部四类': [['四类都发送', '四类都不发送'], ['sends all four', 'sends none of the four']],
    '字节上限及截断标记': [['超出截断', '超出不截断'], ['is trimmed', 'is not trimmed']],
    '匹配所有字符串参数非仅命令': [['匹配对象是', '不匹配的对象是'], ['is matched', 'is not matched']],
    '坏正则跳过': [['行跳过', '行不跳过'], ['are skipped', 'are not skipped']],
    '跟随宿主': [['跟随宿主', '不跟随宿主'], ['follow the host', 'not follow the host']],
    '下一渲染生效': [['渲染生效', '渲染不生效'], ['Takes effect', 'Does not take effect']],
    '默认英文': [['默认英文', '默认不是英文'], ['Defaults to English', 'Defaults to not English']],
    '原因后实际模型': [['实际使用', '实际不使用'], ['Currently using', 'Currently not using']],
    '真实生效层': [['当前生效', '当前不生效'], ['Currently effective', 'Currently not effective']],
    '跟随当前执行模型': [['跟随执行助手', '不跟随执行助手'], ['reviews follow', 'reviews do not follow']],
    '斜杠旧键需确认': [['请确认', '无需确认'], ['confirm its original', 'do not confirm its original']],
    '确认前兼容读取原值': [['规则读取', '规则不读取'], ['is read per', 'is not read per']],
    '未知按设置': [['按「无法识别权限预设时」', '不按「无法识别权限预设时」'], ['identified follow', 'identified do not follow']],
    '检查服务后重试': [['服务可用后重试', '服务可用后不重试'], ['and retry', 'and do not retry']],
    '重新启用或重启可能恢复': [['可能恢复', '绝不会恢复'], ['may restore', 'will never restore']],
    '标准档与卸载清理': [['可改选标准', '不可改选标准'], ['pick a standard', 'do not pick a standard']],
    '记录随会话': [['记录跟随', '记录不跟随'], ['Records follow', 'Records do not follow']],
    '超四倍轮转留窗口删旧': [['时轮转', '时不轮转'], ['it is rewritten', 'it is not rewritten']],
    '超文件上限删最旧': [['时删除最旧', '时不删除最旧'], ['files are deleted', 'files are not deleted']],
    '轮转前备份': [['轮转前备份', '轮转前不备份'], ['Back up before', 'Do not back up before']],
    '过小上限可能无有效结论': [['没有有效结论', '有有效结论'], ['no usable conclusion', 'a usable conclusion']],
    '操作无法识别': [['无法辨认', '可以辨认'], ['cannot be identified', 'can be identified']],
    '模型人工不能推翻': [['都不能推翻', '都能推翻'], ['beyond model or human', 'overridable by model or human']],
    '不是额外授权': [['并非额外授权', '是额外授权'], ['grants no extra', 'grants extra']],
    '不影响审批': [['不影响接管', '影响接管'], ['never the take-over', 'also the take-over']],
    '斜杠确认且不自动改写': [['不自动改写', '自动改写'], ['never rewritten', 'rewritten']],
    '重试不重赠': [['重试不另获', '重试另获'], ['get no fresh time budget', 'get a fresh time budget']],
    '超时拒绝报环节不是危险': [['不是危险判定', '是危险判定'], ['not a danger verdict', 'a danger verdict']],
    '不是全批': [['不等于自动批准', '等于自动批准'], ['not a blanket approval', 'a blanket approval']],
    '工作区不放行更宽': [['升权不放行', '升权放行'], ['rejects wider', 'allows wider']],
    '拒绝不调模型': [['不调用模型', '调用模型'], ['without the model', 'with the model']],
    '缺失标记不作安全': [['不把缺失当作安全', '把缺失当作安全'], ['never counts as safe', 'counts as safe']],
    '委派无人工': [['没有人工通道', '有人工通道'], ['have no human channel', 'have a human channel']],
    '已结算不可迟改': [['不能由迟到', '可由迟到'], ['cannot be overturned', 'can be overturned']],
    '仅失败不发允许': [['允许不发送', '允许也发送'], ['skips allow notices', 'sends allow notices']],
    '记录视图独立': [['不受本开关影响', '受本开关影响'], ['unaffected by this switch', 'affected by this switch']],
    '记录独立': [['与该上限无关', '与该上限有关'], ['ignore this limit', 'obey this limit']],
    '拒绝无模型人工': [['不交人工', '交人工'], ['no human', 'a human']],
    '不影响模型语言': [['不改变发送', '改变发送'], ['never touches', 'touches']],
    '独立界面语言': [['互不影响', '互相影响'], ['is independent', 'is not independent']],
    '默认模型不可用': [['不可用', '可用'], ['unavailable', 'available']],
    '规则模型不可用': [['不可用', '可用'], ['unavailable', 'available']],
    '会话配置不可用': [['不可用', '可用'], ['unavailable', 'available']],
    '未选模型不保存': [['不保留该行', '保留该行'], ['not kept', 'kept']],
    '模型拒绝非最终结果': [['：{reason}', '：{reason}，这就是最终审批结果，无需人工'], [': {reason}', ': {reason}. This is the final approval outcome; no human is needed']],
    '超时无结论': [['未取得有效结论', '取得有效结论'], ['without a conclusion', 'with a conclusion']],
    '故障无有效结论': [['未取得有效结论', '取得有效结论'], ['without a conclusion', 'with a conclusion']],
    '目录不可读': [['读不到', '读得到'], ['is unavailable', 'is available']],
    '服务缺失': [['服务缺失', '服务齐全'], ['missing service', 'available service']],
    '读取失败': [['读取失败', '读取成功'], ['read failure', 'successful read']],
    '信息不可用': [['没有可用预设信息', '有可用预设信息'], ['no preset information', 'usable preset information']],
    '配置在场但当前表缺失': [['配置中存在', '配置中不存在'], ['Configured but absent', 'Not configured but absent']],
    '插件不改YAML': [['不解析', '解析'], ['never parses', 'parses']],
    '减少采集不删': [['不删除已有记录', '删除已有记录'], ['never deletes', 'deletes']],
  };
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const audited = [];
  const errors = [];
  let guarded = 0;
  let skippedAnchors = 0;
  const skipGuarded = 160; // B 类措辞锚条目数；cardstate.waiting.deny 的 {reason} 占位符锚（A 类）保持精确核对
  for (const [id, pair] of Object.entries(roster)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [index, lang] of ['zh', 'en'].entries()) {
      const [from, to] = pair[index];
      const current = dicts[lang][key];
      const normalized = current.replace(/\u2060/gu, '');
      guarded++;
      if (!normalized.includes(from)) {
        if (from.includes('{reason}')) { errors.push(`${key}/${lang}/${id}:占位符锚缺失:${from}`); continue; }
        skipMissingAnchor(t, `行为事实反例/${lang}/${key}`, from);
        skippedAnchors++;
        continue;
      }
      const mutated = normalized.replace(from, to);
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
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, mutated);
      if (!copyFactFailures(key, lang, actual).includes(id)) errors.push(`${key}/${lang}/${id}:反转仍通过:${from}→${to}`);
      assert.deepEqual(copyFactFailures(key, lang, current), [], `${key}/${lang} 原当前值须通过`);
      audited.push(`${id}/${lang}`);
    }
  }
  assert.equal(Object.keys(roster).length, 76);
  assert.equal(guarded, 162, '76不同事实跨共享条目形成81登记×两语反例');
  assert.deepEqual(Object.keys(roster).sort(), [...FACT_KINDS.positive, ...FACT_KINDS.negative, '额度可能先用于推理', '过小上限可能无有效结论', '重新启用或重启可能恢复', '仅人工备用条件'].sort(), '72行为、3可能性与1备用条件事实必须各有真实反例，不以分类充当覆盖');
  assert.ok(audited.length >= Math.ceil(skipGuarded * 0.8), `行为反例变异执行不足：executed=${audited.length}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见；id 覆盖由本下限与记录表共同保证）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('复合行为事实：独立动作、主体与对象也各自有真实相反值', (t) => {
  const cases = [
    ['help.allowEscalationTo', 'zh', '仍须通过规则检查与模型审查', '无需通过规则检查与模型审查'],
    ['help.allowEscalationTo', 'en', 'still passes the rule checks and the review', 'still need not pass the rule checks or the review'],
    ['help.unknownSubject', 'zh', '不调用模型', '调用模型'],
    ['help.unknownSubject', 'zh', '不调用模型、立即拒绝', '不调用模型、不立即拒绝'],
    ['help.unknownSubject', 'en', 'refuses at once', 'does not refuse at once'],
    ['help.unknownSubject', 'en', 'without the model', 'with the model'],
    ['help.denyPatterns', 'zh', '不调用模型', '调用模型'],
    ['help.denyPatterns', 'zh', '不交人工', '交人工'],
    ['help.denyPatterns', 'zh', '都不能推翻', '都能推翻'],
    ['help.denyPatterns', 'en', 'no model', 'a model'],
    ['help.denyPatterns', 'en', 'no human', 'a human'],
    ['help.denyPatterns', 'en', 'no override', 'free override'],
    ['help.fallback', 'zh', '未允许一律拒绝', '未允许一律放行'],
    ['help.fallback', 'en', 'always means rejected', 'always means approved'],
    ['help.ui.humanCardDuringReview', 'zh', '人工结果优先', '审查结果优先'],
    ['help.ui.humanCardDuringReview', 'en', 'human answer wins', 'review answer wins'],
    ['help.ui.inject', 'zh', '四类都发送', '四类都不发送'],
    ['help.ui.inject', 'en', 'sends all four', 'sends none of the four'],
    ['card.presets.missing.remedy', 'zh', '不改写用户 YAML', '改写用户 YAML'],
    ['card.presets.missing.remedy', 'en', 'or rewrites', 'but rewrites'],
    ['hint.trigger.unknown', 'en', 'cannot be read', 'can be read'],
    ['hint.reviewer.model', 'en', 'means the agent', 'means not the agent'],
    ['help.reviewer.model', 'en', 'reviews on the agent', 'reviews not on the agent'],
    ['hint.reviewer.maxTokens', 'en', 'reasoning first', 'reasoning'],
    ['help.reviewer.maxTokens', 'en', 'reasoning first', 'reasoning'],
    ['hint.ui.humanCardDuringReview', 'en', 'appears early', 'appears late'],
  ];
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const errors = [];
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 26; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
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

test('三项可能性事实：不可能与必然类别反转不同于可能不，双语真实字典逐项检出', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const cases = [];
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    for (const to of ['不会先把', '不能先把', '不可能先把', '不先把', '必然先把']) cases.push([key, 'zh', '额度可能先用于推理', '可能先把', to]);
    for (const to of ['cannot spend', "can't spend", 'does not spend', "doesn't spend", 'never spend', 'always spend', 'must spend']) cases.push([key, 'en', '额度可能先用于推理', 'may spend', to]);
    for (const to of ['不会导致', '不能导致', '不可能导致', '不导致', '必然导致']) cases.push([key, 'zh', '过小上限可能无有效结论', '可能导致', to]);
    cases.push([key, 'zh', '过小上限可能无有效结论', '可能导致没有有效结论', '不可能没有有效结论']);
    for (const to of ['cannot leave', "can't leave", 'does not leave', "doesn't leave", 'never leave', 'always leave', 'must leave']) cases.push([key, 'en', '过小上限可能无有效结论', 'can leave', to]);
  }
  for (const to of ['不会恢复', '不能恢复', '不可能恢复', '不恢复', '必然恢复']) cases.push(['card.presets.missing.remedy', 'zh', '重新启用或重启可能恢复', '可能恢复', to]);
  for (const to of ['cannot restore', "can't restore", 'does not restore', "doesn't restore", 'never restore', 'always restore', 'must restore']) cases.push(['card.presets.missing.remedy', 'en', '重新启用或重启可能恢复', 'may restore', to]);
  const errors = [];
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 62; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
  for (const [key, lang, id, from, to] of cases) {
    const current = dicts[lang][key].replace(/\u2060/gu, '');
    if (!current.includes(from)) { skipMissingAnchor(t, `可能性事实/${lang}/${key}`, from); skippedAnchors++; continue; }
    executed++;
    const mutated = current.replace(from, to);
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
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    if (!copyFactFailures(key, lang, actual).includes(id)) errors.push(`${key}/${lang}/${id}:${to}`);
    assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key]), [], '当前可能性说明须保持通过');
  }
  assert.equal(cases.length, 62);
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `可能性事实变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('登记事实内部子条件：前置阈值范围时序的实际相反值逐id失败', (t) => {
  const roster = {
    '强度自动低档': [['模型支持 `low` 就使用', '模型不支持 `low` 就使用'], ['when the model supports it', 'when the model does not support it']],
    '否则模型默认': [['否则不指定', '同时不指定'], ['otherwise let', 'also let']],
    '填写后只处理名单内': [['填写后只处理名单内', '填写后不只处理名单内'], ['only listed tools', 'not only listed tools']],
    '完整id作用范围': [['完整模型 id', '不完整模型 id'], ['full model id', 'partial model id']],
    '唯一条件': [['作用范围与执行助手模型', '作用范围或执行助手模型'], ['per scope and agent model', 'per scope or agent model']],
    '每条件唯一': [['作用范围与执行助手模型', '作用范围或执行助手模型'], ['per scope and agent model', 'per scope or agent model']],
    '旧纯id任意provider': [['任意 provider 读取', '指定 provider 读取'], ['read as any-provider', 'read as specific-provider']],
    '斜杠确认且不自动改写': [['确认前按原值读取', '确认后按原值读取'], ['as-is until confirmed', 'as-is after confirmed']],
    '请求起算用剩余': [['从审批请求起算', '从交人工起算'], ['from the approval request', 'from the handoff']],
    '交人工重新起算': [['从交人工起算', '从审批请求起算'], ['from the handoff itself', 'from the approval request itself']],
    '范围仍审查': [['范围内仍须', '范围外仍须'], ['everything in range', 'everything outside range']],
    '完全访问最宽': [['＝最宽', '＝最窄'], ['is widest', 'is narrowest']],
    '工作区不放行更宽': [['超出工作区写入', '未超出工作区写入'], ['wider escalations', 'narrower escalations']],
    '已结算不可迟改': [['已完成的结果', '未完成的结果'], ['a settled result', 'an unsettled result']],
    '关闭后真交人工才显示': [['仅在确实交给人工', '不仅在确实交给人工'], ['only once the request', 'not only once the request']],
    '全部四类': [['四类都发送', '非四类都发送'], ['sends all four', 'sends not all four']],
    '仅失败不发允许': [['仅拒绝、超时和故障', '不仅拒绝、超时和故障'], ['deny, timeout and failures skips', 'deny, timeout and failures and allow skips']],
    '字节上限及截断标记': [['超出截断', '未超出截断'], ['longer text is trimmed', 'not longer text is trimmed']],
    '匹配所有字符串参数非仅命令': [['全部字符串参数值', '部分字符串参数值'], ['Every string argument', 'Not every string argument']],
    '空只关本层': [['只关闭这层', '不只关闭这层'], ['disables only this', 'disables not only this']],
    '坏正则跳过': [['不可编译的行', '可编译的行'], ['Uncompilable lines', 'Compilable lines']],
    '下一渲染生效': [['下一次渲染', '上一次渲染'], ['next render', 'previous render']],
    '未选模型不保存': [['未选执行助手模型', '已选执行助手模型'], ['No agent model chosen', 'An agent model chosen']],
    '确认前兼容读取原值': [['确认前', '确认后'], ['Until confirmed', 'After confirmed']],
    '仅本会话选择': [['只给这个会话', '不只给这个会话'], ['this session only', 'not this session only']],
    '回读窗口及默认': [['默认 200 条', '默认非 200 条'], ['200 entries by default', 'not 200 entries by default']],
    '超四倍轮转留窗口删旧': [['超过窗口四倍', '未超过窗口四倍'], ['exceeds four times', 'does not exceed four times']],
    '超文件上限删最旧': [['文件数超过上限', '文件数未超过上限'], ['file cap is exceeded', 'file cap is not exceeded']],
    '轮转前备份': [['轮转前备份', '轮转后备份'], ['Back up before rotation', 'Back up after rotation']],
    '过小上限可能无有效结论': [['上限过小', '上限不过小'], ['too small a cap', 'not too small a cap']],
  };
  const paraphrases = {
    '强度自动低档': [['模型支持 `low` 就使用 `low`', '模型支持 `low` 时选用 `low`'], ['use `low` when the model supports it', 'when the model supports `low`, use `low`']],
    '否则模型默认': [['否则不指定', '不然不指定'], ['otherwise let', 'else let']],
    '填写后只处理名单内': [['填写后只处理名单内', '填入后仅处理清单内'], ['once filled, only listed tools', 'once filled in, just the listed tools']],
    '完整id作用范围': [['完整模型 id', '完整的模型 id'], ['full model id', 'complete model id']],
    '唯一条件': [['同一作用范围与执行助手模型只能有一条规则', '同一作用范围加同一执行助手模型只允许一条规则'], ['One rule per scope and agent model', 'Each scope plus agent model allows only one rule']],
    '每条件唯一': [['同一作用范围与执行助手模型只能有一条规则', '同一作用范围加同一执行助手模型只能有一条规则'], ['one rule per scope and agent model', 'one rule for each scope plus agent model']],
    '旧纯id任意provider': [['纯模型 id 键按任意 provider 读取', '纯 id 键按任意 provider 读取'], ['plain-id keys read as any-provider', 'plain-id entries read as any provider']],
    '斜杠确认且不自动改写': [['确认前按原值读取', '未确认时仍读取原值'], ['are read as-is until confirmed', 'before confirmation they are read as-is']],
    '请求起算用剩余': [['从审批请求起算＝交人工只使用剩余时间', '从审批请求开始计时，交人工仅使用剩余时间'], ['from the approval request (the handoff only gets the remainder)', 'the timer starts at the approval request, so the handoff gets the remaining time']],
    '交人工重新起算': [['从交人工起算＝交人工时重新开始计时', '从交人工开始计时，交人工时重新起算'], ['from the handoff itself', 'a fresh timer starts at the handoff itself']],
    '范围仍审查': [['范围内仍须通过', '范围内依然要通过'], ['everything in range still passes', 'anything in scope still passes']],
    '完全访问最宽': [['完全访问（默认）＝最宽', '完全访问默认最宽'], ['Full access (default) is widest', 'Full access is the widest default']],
    '工作区不放行更宽': [['超出工作区写入的升权不放行', '更高的工作区写入升权一律不放行'], ['rejects wider escalations', 'never approves wider escalations']],
    '已结算不可迟改': [['已完成的结果不能由迟到点击推翻', '已结算的结果无法被迟到点击推翻'], ['a settled result cannot be overturned by a late click', 'a settled result cannot be undone by a late click']],
    '关闭后真交人工才显示': [['仅在确实交给人工后显示卡片', '只在真正交人工后显示卡片'], ['appears only once the request is truly handed over', 'shows only when the request is actually handed over']],
    '全部四类': [['四类都发送', '四类全部发送'], ['sends all four', 'all four reach the agent']],
    '仅失败不发允许': [['仅拒绝、超时和故障', '只发送拒绝、超时和故障'], ['skips allow notices', 'omits allow notices']],
    '字节上限及截断标记': [['超出截断并附截断标记', '超过上限就截断并带截断标记'], ['longer text is trimmed with a marker', 'text exceeding the cap is trimmed with a marker']],
    '匹配所有字符串参数非仅命令': [['全部字符串参数值', '所有字符串参数值'], ['Every string argument', 'All string arguments']],
    '空只关本层': [['空清单只关闭这层文本匹配', '空清单仅关闭这层文本匹配'], ['disables only this text check', 'only disables this text check']],
    '坏正则跳过': [['不可编译的行跳过', '无法编译的行会跳过'], ['Uncompilable lines are skipped', 'Lines that cannot compile are skipped']],
    '下一渲染生效': [['下一次渲染生效', '下次渲染时生效'], ['on the next render', 'at the next render']],
    '未选模型不保存': [['未选执行助手模型', '没有选执行助手模型'], ['No agent model chosen', 'The agent model is not chosen']],
    '确认前兼容读取原值': [['确认前按兼容规则读取，原值保留', '未确认时兼容读取，原值保留'], ['Until confirmed, the key keeps its value', 'Before confirmation, the key keeps its value']],
    '仅本会话选择': [['只给这个会话指定', '只给这一个会话指定'], ['for this session only', 'only for this session']],
    '回读窗口及默认': [['默认 200 条', '默认200条'], ['200 entries by default', 'by default 200 entries']],
    '超四倍轮转留窗口删旧': [['超过窗口四倍时轮转', '超出窗口的四倍就轮转'], ['exceeds four times the window', 'passes four times the window']],
    '超文件上限删最旧': [['文件数超过上限时删除最旧的会话文件', '文件数超过上限时删除最旧的会话文件之一'], ['the file cap is exceeded', 'files pass the cap']],
    '轮转前备份': [['轮转前备份', '轮转之前备份'], ['Back up before rotation', 'Before rotation, back up']],
    '过小上限可能无有效结论': [['上限过小', '上限太小'], ['too small a cap', 'too low a cap']],
  };
  assert.deepEqual(Object.keys(roster).sort(), SUBCONDITION_IDS.slice().sort(), '每个有限子条件必须有独立反例');
  assert.deepEqual(Object.keys(paraphrases).sort(), Object.keys(roster).sort(), '每个新子条件都需独立等义正例');
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const errors = [];
  let checked = 0;
  let boundaryChecked = 0;
  let entries = 0;
  let skippedAnchors = 0;
  const skipGuarded = 74; // 62 登记条目＋12 次级边界（全部 B 类措辞锚）
  for (const [id, pair] of Object.entries(roster)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [index, lang] of ['zh', 'en'].entries()) {
      let [from, to] = pair[index];
      const current = dicts[lang][key];
      assert.deepEqual(copyFactFailures(key, lang, current), [], `${key}/${lang} 当前原文仍应过`);
      entries++;
      if (!current.includes(from)) { skipMissingAnchor(t, `登记子条件/${lang}/${key}`, from); skippedAnchors++; continue; }
      const mutated = current.replace(from, to);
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
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, mutated);
      if (!copyFactFailures(key, lang, actual).includes(id)) errors.push(`${key}/${lang}/${id}:反转仍通过`);
      const [positiveFrom, positiveTo] = paraphrases[id][index];
      if (!current.includes(positiveFrom)) { skipMissingAnchor(t, `登记子条件等义/${lang}/${key}`, positiveFrom); skippedAnchors++; }
      else {
        const rewritten = current.replace(positiveFrom, positiveTo);
        const positiveFailures = copyFactFailures(key, lang, rewritten);
        if (positiveFailures.length) errors.push(`${key}/${lang}/${id}:等义误拒:${positiveFailures.join(',')}`);
      }
      checked++;
    }
  }
  for (const [lang, suffix] of [
    ['zh', '。未超过窗口四倍时保持原文件。'],
    ['en', ' A session file that does not exceed four times the window stays unchanged.'],
    ['zh', '。文件未超过窗口四倍时不轮转。'],
    ['en', ' When a session file does not exceed four times the window it is not rewritten.'],
  ]) {
    const current = dicts[lang]['view.retention'];
    assert.deepEqual(copyFactFailures('view.retention', lang, current), [], '轮转当前原文必须通过');
    assert.deepEqual(copyFactFailures('view.retention', lang, current + suffix), [], '无轮转动作的正确阈值邻句不参与轮转关系');
  }
  for (const [lang, suffix] of [
    ['zh', '未超出上限时不裁剪。'],
    ['en', ' Text that does not exceed the cap is not trimmed.'],
  ]) assert.deepEqual(copyFactFailures('help.ui.injectMaxBytes', lang, dicts[lang]['help.ui.injectMaxBytes'] + suffix), [], '未超限不裁剪是正确相反分支');
  const boundaryVariants = [
    ['help.reviewer.model', 'zh', '强度自动低档', '模型支持 `low`', '模型未支持 `low`'],
    ['help.reviewer.model', 'en', '强度自动低档', 'when the model supports it', "when the model doesn't support it"],
    ['view.retention', 'zh', '超四倍轮转留窗口删旧', '超过窗口四倍', '不超过窗口四倍'],
    ['view.retention', 'en', '超四倍轮转留窗口删旧', 'exceeds four times', "doesn't exceed four times"],
    ['view.retention', 'zh', '超四倍轮转留窗口删旧', '只保留最近一个窗口', '只保留最旧一个窗口'],
    ['view.retention', 'en', '超四倍轮转留窗口删旧', 'only the latest one', 'only the oldest one'],
    ['view.retention', 'zh', '超文件上限删最旧', '文件数超过上限时删除最旧的会话文件', '文件数超过上限时删除最新的会话文件'],
    ['view.retention', 'en', '超文件上限删最旧', 'oldest session files', 'newest session files'],
    ['help.ui.injectMaxBytes', 'zh', '字节上限及截断标记', '超出截断', '不超出截断'],
    ['help.ui.injectMaxBytes', 'en', '字节上限及截断标记', 'longer text is trimmed', 'no longer text is trimmed'],
    ['help.tools', 'zh', '填写后只处理名单内', '填写后只处理名单内', '填写后不仅处理名单内'],
    ['help.tools', 'en', '填写后只处理名单内', 'only listed tools', 'not just listed tools'],
  ];
  for (const [key, lang, id, from, to] of boundaryVariants) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `登记子条件边界/${lang}/${key}`, from); skippedAnchors++; continue; }
    boundaryChecked++;
    const mutated = current.replace(from, to);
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
    assert.ok(copyFactFailures(key, lang, mutated).includes(id), `${key}/${lang}/${id} 次级边界反转须失败`);
  }
  assert.equal(entries, 62, '31子条件登记×两语反例条目');
  assert.equal(boundaryVariants.length, 12);
  assert.ok(checked + boundaryChecked >= Math.ceil(skipGuarded * 0.8), `登记子条件变异执行不足：executed=${checked + boundaryChecked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('负关系明确取消：逐事实实际否定概念中英外层取消必须失败，无关取消邻句保持通过', (t) => {
  const roster = {
    '模型人工不能推翻': ['都不能推翻', 'beyond model or human'],
    '不是额外授权': ['并非额外授权', 'grants no extra permission'],
    '不影响审批': ['不影响接管', 'never the take-over'],
    '斜杠确认且不自动改写': ['不自动改写', 'never rewritten'],
    '重试不重赠': ['不另获时限', 'get no fresh time budget'],
    '超时拒绝报环节不是危险': ['不是危险判定', 'not a danger verdict'],
    '不是全批': ['不等于自动批准', 'not a blanket approval'],
    '工作区不放行更宽': ['不放行', 'rejects wider'],
    '拒绝不调模型': ['不调用模型', 'without the model'],
    '缺失标记不作安全': ['不把缺失当作安全', 'never counts as safe'],
    '委派无人工': ['没有人工通道', 'have no human channel'],
    '已结算不可迟改': ['不能由迟到点击推翻', 'cannot be overturned'],
    '仅失败不发允许': ['允许不发送', 'skips allow notices'],
    '记录视图独立': ['不受本开关影响', 'unaffected by this switch'],
    '记录独立': ['与该上限无关', 'ignore this limit'],
    '拒绝无模型人工': ['不交人工', 'no human'],
    '不影响模型语言': ['不改变发送', 'never touches'],
    '独立界面语言': ['互不影响', 'is independent'],
    '默认模型不可用': ['不可用', 'unavailable'],
    '规则模型不可用': ['不可用', 'unavailable'],
    '会话配置不可用': ['不可用', 'unavailable'],
    '未选模型不保存': ['不保留该行', 'not kept'],
    '超时无结论': ['未取得有效结论', 'without a conclusion'],
    '故障无有效结论': ['未取得有效结论', 'without a conclusion'],
    '目录不可读': ['读不到', 'unavailable'],
    '服务缺失': ['服务缺失', 'missing service'],
    '读取失败': ['读取失败', 'read failure'],
    '信息不可用': ['没有可用预设信息', 'no preset information'],
    '配置在场但当前表缺失': ['当前预设表里没有', 'absent from'],
    '插件不改YAML': ['不解析', 'never parses'],
    '减少采集不删': ['不删除已有记录', 'never deletes'],
    '未设置跟随当前模型': ['未设置', 'unset'],
    '零不传上限': ['不向模型传输出上限', 'sends no cap'],
    '关闭完全不接管': ['不接管', 'no take-over'],
    '最高权限及更高不批': ['不会被自动批准', 'never auto-approved'],
    '零不裁剪': ['不裁剪', 'does not trim'],
    '空清单已知不接管': ['不接管', 'no known preset'],
    '不接管与继续两分支': ['不接管', 'no take-over'],
    '未设跟随当前模型': ['未设置', 'unset'],
    '排队计耗随开关': ['不消耗本预算', 'does not consume'],
    '零拒绝非无限': ['不是无限等待', 'not an endless wait'],
    '关闭零通知': ['一条都不发送', 'sends no notices'],
    '默认未设置': ['未设置', 'not set'],
    '无会话及映射条件': ['无有效会话选择', 'no effective session choice'],
    '会话未选且默认未设': ['未单独选择', 'no reviewer'],
    '全局未设且仅此层跟随': ['未设置', 'not set'],
  };
  const propositions = {
    '模型人工不能推翻': ['The hit result is beyond model or human.', 'A hit has no override by a model or a human.'],
    '不影响审批': ['The changed quantity concerns skip lines, never the take-over itself.', 'The changed quantity concerns skip lines, never the take-over itself.'],
    '超时拒绝报环节不是危险': ['The timeout is not a danger verdict.', 'The timeout is not a danger verdict.'],
    '未设置跟随当前模型': ['An unset default means the agent uses its current model.', 'An unset default means the agent uses its current model.'],
    '未设跟随当前模型': ['An unset default reviews on the agent’s current model.', 'An unset default reviews on the agent’s current model.'],
    '最高权限及更高不批': ['Wider escalations are never auto-approved.', 'Wider escalations are never auto-approved.'],
    '不接管与继续两分支': ['Keeping the host flow means no take-over.', 'Keeping the host flow means no take-over.'],
    '配置在场但当前表缺失': ['The configured preset is absent from the current preset table.', 'The configured preset is absent from the current preset table.'],
    '服务缺失': ['A possible cause is a missing service.', 'A possible cause is a missing service.'],
    '读取失败': ['A possible cause is a read failure.', 'A possible cause is a read failure.'],
    '信息不可用': ['There is no preset information.', 'There is no preset information.'],
    '不是额外授权': ['Choosing the take-over range grants no extra permissions.', 'Choosing the take-over range grants no extra permissions.'],
    '不是全批': ['The bounded range is not a blanket approval.', 'The bounded range is not a blanket approval.'],
  };
  assert.deepEqual(Object.keys(roster).sort(), NEGATIVE_RELATION_IDS.slice().sort(), '每个明确负关系必须独立有取消反例');
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  let tested = 0;
  let controlledChecked = 0;
  let positiveChecked = 0;
  let entries = 0;
  let skippedAnchors = 0;
  const skipGuarded = 311; // 294 外层取消（49登记×两语×3）＋11 受控取消＋6 负等义定位（全部 B 类）
  const errors = [];
  for (const [id, pair] of Object.entries(roster)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [index, lang] of ['zh', 'en'].entries()) {
      let from = pair[index];
      const current = dicts[lang][key];
      if (id === '空清单已知不接管' && lang === 'zh' && key === 'card.presets.none') from = '不会接管';
      if (id === '关闭零通知' && key === 'help.fallback') from = lang === 'zh' ? '不发任何通知' : 'sends nothing';
      entries++;
      if (!current.includes(from)) { skipMissingAnchor(t, `负关系取消/${lang}/${key}`, from); skippedAnchors++; continue; }
      assert.deepEqual(copyFactFailures(key, lang, current), [], '真实原值仍通过');
      const suffix = lang === 'zh' ? '。这并非最终审批结果。' : ' This is not the final approval outcome.';
      assert.deepEqual(copyFactFailures(key, lang, current + suffix), [], `${key}/${lang} 无关取消不能误伤`);
      if (propositions[id]) assert.deepEqual(copyFactFailures(key, lang, current + (lang === 'en' ? ' ' + propositions[id][key === 'help.denyPatterns' ? 1 : 0] : '')), [], '明确补充命题与原负关系一致');
      const variants = lang === 'zh' ? ['并非', '不是', '不能说'] : ['it is not true that ', 'it is not the case that ', 'we cannot say that '];
      for (const outer of variants) {
        let mutated;
        if (lang === 'zh') mutated = current.replace(from, outer + from);
        else {
          const position = current.indexOf(from);
          const previous = current.slice(0, position);
          const boundary = Math.max(...['.', ';', '—'].map((mark) => previous.lastIndexOf(mark)));
          const start = boundary + 1;
          const rest = current.slice(start);
          const next = rest.search(/[.;—]/u);
          const end = next < 0 ? current.length : start + next;
          const clause = current.slice(start, end).trim();
          const proposition = propositions[id]?.[key === 'help.denyPatterns' ? 1 : 0]?.replace(/\.$/u, '') ?? clause;
          if (propositions[id]) mutated = current + ' ' + outer + proposition + '.';
          else mutated = current.slice(0, start) + ' ' + outer + proposition + current.slice(end);
        }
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
        const actual = env.dictionaries[0].dicts[lang][key];
        assert.equal(actual, mutated);
        if (!copyFactFailures(key, lang, actual).includes(id)) errors.push(`${key}/${lang}/${id}:取消仍通过:${outer}${from}`);
        tested++;
      }
    }
  }
  const controlled = [
    ['hint.denyPatterns', 'zh', '都不能推翻', '并非都不能推翻', '模型人工不能推翻'],
    ['help.denyPatterns', 'zh', '都不能推翻', '并非都不能推翻', '拒绝无模型人工'],
    ['help.ui.inject', 'zh', '显示不受本开关影响', '显示并非不受本开关影响', '记录视图独立'],
    ['help.reviewer.timeoutMs', 'zh', '内部重试不另获时限', '内部重试并非不另获时限', '重试不重赠'],
    ['help.denyPatterns', 'zh', '不调用模型', '不属于不调用模型', '拒绝无模型人工'],
    ['help.denyPatterns', 'en', 'no model', 'no longer no model', '拒绝无模型人工'],
    ['help.denyPatterns', 'en', 'no human', 'no longer no human', '拒绝无模型人工'],
    ['help.denyPatterns', 'en', 'no override', 'no longer no override', '拒绝无模型人工'],
    ['help.reviewer.timeoutMs', 'en', 'get no fresh time budget', 'no longer get no fresh time budget', '重试不重赠'],
    ['help.ui.inject', 'en', 'is unaffected by this switch', 'is no longer unaffected by this switch', '记录视图独立'],
    ['card.presets.missing.remedy', 'zh', '不改写', '并非不改写', '插件不改YAML'],
  ];
  for (const [key, lang, from, to, id] of controlled) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `负关系取消受控/${lang}/${key}`, from); skippedAnchors++; continue; }
    controlledChecked++;
    const mutated = current.replace(from, to);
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
    assert.ok(copyFactFailures(key, lang, mutated).includes(id), `${key}/${lang}/${id}受控取消应失败`);
  }
  const localPositive = [
    ['help.denyPatterns', 'zh', '模型和人工都不能推翻', '模型和人工都无法推翻'],
    ['hint.denyPatterns', 'zh', '模型与人工都不能推翻', '模型与人工都无法推翻'],
    ['help.ui.inject', 'zh', '不受本开关影响', '与此开关无关'],
    ['help.reviewer.timeoutMs', 'zh', '不另获时限', '不会再获得新的时限'],
    ['help.reviewer.timeoutMs', 'en', 'get no fresh time budget', 'are never handed a fresh time budget'],
    ['help.ui.inject', 'en', 'unaffected by this switch', 'independent of this switch'],
  ];
  for (const [key, lang, from, to] of localPositive) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `负关系等义/${lang}/${key}`, from); skippedAnchors++; continue; }
    positiveChecked++;
    assert.deepEqual(copyFactFailures(key, lang, current.replace(from, to)), [], '原取消关系对应真正负等义保持');
  }
  for (const [key, lang, suffix, id, cancelled] of [
    ['hint.denyPatterns', 'en', ' It is not true that this is a final approval outcome, but the hit result is beyond model or human.', '模型人工不能推翻', ' It is not true that the hit result is beyond model or human.'],
    ['help.ui.inject', 'en', ' It is not true that this is a final approval outcome, but the review-log view is unaffected by this switch.', '记录视图独立', ' It is not true that the review-log view is unaffected by this switch.'],
    ['help.reviewer.timeoutMs', 'en', ' It is not true that this is a final approval outcome, but internal retries get no fresh time budget.', '重试不重赠', ' It is not true that internal retries get no fresh time budget.'],
    ['hint.denyPatterns', 'zh', '这并非最终审批结果，但是模型与人工都不能推翻。', '模型人工不能推翻', '模型与人工并非都不能推翻。'],
    ['help.ui.inject', 'zh', '这并非最终审批结果，但是审查记录视图的显示不受本开关影响。', '记录视图独立', '审查记录视图的显示并非不受本开关影响。'],
    ['help.reviewer.timeoutMs', 'zh', '这并非最终审批结果，但是内部重试不另获时限。', '重试不重赠', '内部重试并非不另获时限。'],
  ]) {
    const current = dicts[lang][key];
    assert.deepEqual(copyFactFailures(key, lang, current + suffix), [], '明确独立转折后正确负命题不继承外层取消');
    assert.ok(copyFactFailures(key, lang, current + cancelled).includes(id), '直接取消同一负命题仍须对应id失败');
  }
  assert.equal(controlled.length, 11);
  assert.equal(entries, 98, '46明确负命题共享49登记×两语×3外层取消类别；配置问题标题不冒充断言');
  assert.ok(tested + controlledChecked + positiveChecked >= Math.ceil(skipGuarded * 0.8), `负关系取消变异执行不足：executed=${tested + controlledChecked + positiveChecked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('登记数量与并列参与者：每个原子独立真实反例，数字与候选不能由邻文补足', (t) => {
  const counts = {
    '每行一个工具': [['一个', '两个'], ['one', 'two']],
    '每行正则': [['一条正则', '两条正则'], ['One regex', 'Two regex']],
    '关闭同原因一条': [['只记录一条', '只记录两条'], ['one line', 'two lines']],
    '唯一条件': [['一条规则', '两条规则'], ['One rule', 'Two rules']],
    '每条件唯一': [['一条规则', '两条规则'], ['one rule', 'two rules']],
    '全部四类': [['四类都发送', '三类都发送'], ['all four', 'all three']],
    '回读窗口及默认': [['默认 200 条', '默认 201 条'], ['200 entries by default', '201 entries by default']],
    '超四倍轮转留窗口删旧': [['只保留最近一个窗口', '只保留最近两个窗口'], ['only the latest one', 'only the latest two']],
  };
  const members = {
    '采用模型或供应商默认': [['模型', '供应商'], ['model', 'provider']],
    '默认模型与强度': [['审查模型', '推理强度'], ['reviewer model', 'effort']],
    '审查文本和执行通知': [['审查模型', '执行助手'], ['reviewer', 'agent']],
    '请求和交人工两个起点': [['审批请求', '交人工'], ['approval request', 'handoff']],
    '完整id作用范围': [['任意 provider', '指定 provider'], ['any provider', 'specific one']],
    '范围仍审查': [['规则检查', '模型审查'], ['rule checks', 'the review']],
    '全部四类': [['允许', '拒绝', '超时', '故障'], ['allow', 'deny', 'timeout', 'failures']],
    '仅失败不发允许': [['拒绝', '超时', '故障'], ['deny', 'timeout', 'failures']],
    '模型人工不能推翻': [['模型', '人工'], ['model', 'human']],
    '拒绝无模型人工': [['模型', '人工'], ['model', 'human']],
    '阈值依模型和强度': [['模型', '推理强度'], ['model', 'effort']],
    '装配结论全程': [['装配', '结论'], ['assembly', 'conclusion']],
    '无会话及映射条件': [['会话选择', '映射'], ['session choice', 'rule']],
    '会话未选且默认未设': [['会话', '全局默认'], ['session', 'global default']],
    '停用兼容自定义排查': [['停用', '兼容', '自定义'], ['disabled', 'incompatible', 'custom']],
    '重新启用或重启可能恢复': [['重新启用', '重启'], ['Re-enabling', 'restarting']],
    '插件不改YAML': [['解析', '改写'], ['parses', 'rewrites']],
  };
  assert.deepEqual(Object.keys(counts).sort(), QUANTITY_IDS.slice().sort());
  assert.deepEqual(Object.keys(members).sort(), PARTICIPANT_IDS.slice().sort());
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const errors = [];
  let checked = 0;
  let checkedPositives = 0;
  let verifyCalls = 0;
  let skippedAnchors = 0;
  const skipGuarded = 228; // 176 变异调用＋16 数词等义定位＋36 参与者等义定位（全部 B 类）
  const verify = (key, lang, id, from, to, text = dicts[lang][key]) => {
    verifyCalls++;
    if (!text.includes(from)) { skipMissingAnchor(t, `数量参与者/${lang}/${key}`, from); skippedAnchors++; return; }
    checked++;
    const mutated = text.replace(from, to);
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
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    if (!copyFactFailures(key, lang, actual).includes(id)) errors.push(`${key}/${lang}/${id}未检出:${from}→${to}`);
    checked++;
  };
  for (const [id, pair] of Object.entries(counts)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [i, lang] of ['zh', 'en'].entries()) {
      let [from, to] = pair[i];
      if (id === '每行正则' && key === 'help.denyPatterns' && lang === 'en') [from, to] = ['one regex', 'two regex'];
      verify(key, lang, id, from, to);
    }
  }
  for (const [id, pair] of Object.entries(members)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [i, lang] of ['zh', 'en'].entries()) {
      let current = dicts[lang][key];
      assert.deepEqual(copyFactFailures(key, lang, current), [], `${key}/${lang}原值保留`);
      // 参与者所在关系用可交换词序的独立同义句，避免另处同名词代替当前候选。
      for (const member of pair[i]) {
        if (!current.includes(member)) { skipMissingAnchor(t, `数量参与者/${lang}/${key}`, member); skippedAnchors++; continue; }
        let target = current;
        let anchor = member;
        if (id === '采用模型或供应商默认') {
          const relation = lang === 'zh' ? /由模型或供应商默认值决定/u : /(?:the )?model or provider default/iu;
          anchor = current.match(relation)?.[0] ?? member;
        } else if (id === '阈值依模型和强度') anchor = lang === 'zh' ? '因模型与推理强度而异' : 'varies by model and effort';
        else if (id === '仅失败不发允许') anchor = lang === 'zh' ? '仅拒绝、超时和故障' : 'deny, timeout and failures skips allow notices';
        else if (id === '会话未选且默认未设') anchor = lang === 'zh' ? '本会话未单独选择审查模型，按未设置的全局默认' : 'This session has no reviewer of its own and the global default is unset';
        const removed = anchor.replace(member, '');
        verify(key, lang, id, anchor, removed, target);
        if (['模型人工不能推翻', '拒绝无模型人工', '插件不改YAML', '无会话及映射条件', '会话未选且默认未设'].includes(id)) continue;
        const excluded = anchor.replace(member, lang === 'zh' ? `不含${member}` : `excluding ${member}`);
        verify(key, lang, id, anchor, excluded, target);
      }
    }
  }
  const originalCounterexamples = [
    ['view.retention', 'zh', '超四倍轮转留窗口删旧', '只保留最近一个窗口', '只保留最近两个窗口'],
    ['view.retention', 'en', '超四倍轮转留窗口删旧', 'keep only the latest one', 'keep only the latest two'],
  ];
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    originalCounterexamples.push([key, 'zh', '采用模型或供应商默认', '模型或供应商默认值', '模型而非供应商默认值']);
    originalCounterexamples.push([key, 'en', '采用模型或供应商默认', 'model or provider default', 'model default, not the provider default']);
  }
  for (const args of originalCounterexamples) verify(...args);
  verify('view.retention', 'zh', '超四倍轮转留窗口删旧', '超过窗口四倍', '超过窗口三倍');
  verify('view.retention', 'en', '超四倍轮转留窗口删旧', 'exceeds four times', 'exceeds three times');
  const sameCounts = [
    ['help.tools', 'zh', '每行一个', '每行1个'], ['hint.tools', 'en', 'one per line', '1 per line'],
    ['help.denyPatterns', 'zh', '每行一条正则', '每行1条正则'], ['hint.denyPatterns', 'en', 'One regex', '1 regex'],
    ['help.trigger.auditEverySkip', 'zh', '只记录一条', '只记录1条'], ['help.trigger.auditEverySkip', 'en', 'one line', '1 line'],
    ['help.reviewer.parentModelRules', 'zh', '只能有一条规则', '只能有1条规则'], ['card.map.duplicate', 'en', 'one rule', '1 rule'],
    ['help.ui.inject', 'zh', '四类都发送', '4类都发送'], ['help.ui.inject', 'en', 'all four', 'all 4'],
    ['view.retention', 'zh', '默认 200 条', '默认二百条'], ['view.retention', 'en', '200 entries', 'two hundred entries'],
    ['view.retention', 'zh', '只保留最近一个窗口', '只保留最近窗口'], ['view.retention', 'en', 'keep only the latest one', 'keep only the latest window'],
    ['view.retention', 'zh', '窗口四倍', '窗口4倍'], ['view.retention', 'en', 'four times', '4 times'],
  ];
  for (const [key, lang, from, to] of sameCounts) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `数量参与者数词/${lang}/${key}`, from); skippedAnchors++; continue; }
    checkedPositives++;
    assert.deepEqual(copyFactFailures(key, lang, current.replace(from, to)), [], `${key}/${lang} 数词等义保真`);
  }
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key].replace('模型或供应商默认值', '供应商或模型默认值')), [], 'or候选换序仍两来源，不要求同时采用');
    assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key].replace('model or provider default', 'provider or model default')), [], 'either source may supply the default');
  }
  for (const [key, lang, suffix] of [
    ['hint.tools', 'zh', '另一个界面每行2个按钮。'],
    ['hint.tools', 'en', ' Another interface has 2 buttons per line.'],
    ['hint.reviewer.maxTokens', 'zh', '另一个默认设置不含供应商选项。'],
    ['hint.reviewer.maxTokens', 'en', ' Another default setting excludes provider options.'],
  ]) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key] + suffix), [], '不同对象的逐行数量或默认选项不属于工具或默认来源关系');
  const sameMembers = {
    '采用模型或供应商默认': [['模型或供应商默认值', '供应商或模型默认值'], ['model or provider default', 'provider or model default']],
    '默认模型与强度': [['审查模型与推理强度', '推理强度与审查模型'], ['reviewer model and effort', 'effort and reviewer model']],
    '审查文本和执行通知': [['发给审查模型的文本与给执行助手的通知', '给执行助手的通知与发给审查模型的文本'], ['texts sent to the reviewer and the notices sent to the agent', 'notices sent to the agent and the texts sent to the reviewer']],
    '请求和交人工两个起点': [['审批请求发出时，或交人工时', '交人工时，或审批请求发出时'], ['at the approval request, or at the handoff', 'at the handoff, or at the approval request']],
    '完整id作用范围': [['任意 provider，或指定 provider', '指定 provider，或任意 provider'], ['any provider, or a specific one', 'a specific one, or any provider']],
    '范围仍审查': [['规则检查与模型审查', '模型审查与规则检查'], ['the rule checks and the review', 'the review and the rule checks']],
    '全部四类': [['允许、拒绝、超时和故障', '故障、超时、拒绝和允许'], ['allow, deny, timeout and failures', 'failures, timeout, deny and allow']],
    '仅失败不发允许': [['仅拒绝、超时和故障', '仅拒绝、故障和超时'], ['deny, timeout and failures skips allow', 'deny, failures and timeout skips allow']],
    '模型人工不能推翻': [['模型与人工', '人工与模型'], ['model or human', 'human or model']],
    '拒绝无模型人工': [['不调用模型、不交人工', '不交人工、不调用模型'], ['no model, no human', 'no human, no model']],
    '阈值依模型和强度': [['模型与推理强度', '推理强度与模型'], ['model and effort', 'effort and model']],
    '装配结论全程': [['涵盖装配与等待本次审查结论的全过程', '覆盖从装配到本次审查结论的全过程'], ['covering assembly and the whole wait', 'covering the whole wait and assembly']],
    '无会话及映射条件': [['无有效会话选择且无有效映射', '无有效映射且无有效会话选择'], ['no effective session choice and no effective rule', 'no effective rule and no effective session choice']],
    '会话未选且默认未设': [['本会话未单独选择审查模型', '本会话没有选择审查模型'], ['This session has no reviewer of its own', 'This session has no reviewer selected']],
    '停用兼容自定义排查': [['插件是否已停用、宿主版本是否兼容、预设是否为自定义', '预设是否为自定义、插件是否已停用、宿主版本是否兼容'], ['a disabled plugin, an incompatible host version, or a custom preset', 'a custom preset, a disabled plugin, or an incompatible host version']],
    '重新启用或重启可能恢复': [['重新启用插件或重启宿主可能恢复', '重启宿主或重新启用插件可能恢复'], ['Re-enabling or restarting may restore', 'Restarting or re-enabling may restore']],
    '插件不改YAML': [['不解析、不改写用户 YAML', '不改写、不解析用户 YAML'], ['never parses or rewrites user YAML', 'never rewrites or parses user YAML']],
  };
  assert.deepEqual(Object.keys(sameMembers).sort(), Object.keys(members).sort());
  for (const [id, pair] of Object.entries(sameMembers)) {
    const keys = Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === id)).map(([key]) => key);
    for (const key of keys) for (const [i, lang] of ['zh', 'en'].entries()) {
      const [from, to] = pair[i];
      const current = dicts[lang][key];
      if (!current.includes(from)) { skipMissingAnchor(t, `数量参与者等义/${lang}/${key}`, from); skippedAnchors++; continue; }
      checkedPositives++;
      const failures = copyFactFailures(key, lang, current.replace(from, to));
      if (failures.length) errors.push(`${key}/${lang}/${id}等义误拒:${failures.join(',')}`);
      assert.deepEqual(copyFactFailures(key, lang, current + (lang === 'zh' ? '另一无关说明不含额外选项。' : ' A separate unrelated note excludes other options.')), [], '无关排除邻句不误拒原候选关系');
    }
  }
  for (const [lang, from, to] of [
    ['zh', '不调用模型', '调用模型'], ['zh', '不交人工', '交人工'],
    ['en', 'no model', 'a model'], ['en', 'no human', 'a human'],
  ]) verify('help.denyPatterns', lang, '拒绝无模型人工', from, to);
  for (const [lang, from, to] of [
    ['zh', '不解析', '解析'], ['zh', '不改写', '改写'],
    ['en', 'never parses or rewrites', 'parses but never rewrites'],
    ['en', 'never parses or rewrites', 'never parses but rewrites'],
  ]) verify('card.presets.missing.remedy', lang, '插件不改YAML', from, to);
  assert.equal(verifyCalls, 176, '20数量反例＋140参与者删减或排除＋6报告原例＋2轮转阈值＋8禁止动作独立反转');
  assert.ok(checked + checkedPositives >= Math.ceil(skipGuarded * 0.8), `数量参与者变异执行不足：executed=${checked + checkedPositives}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('默认来源组合关系：只检明确双来源必要条件，中性并列与无关条件保持通过', () => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  // 反例语料自备（不锚产品当前整句）：基础句由本测试构造，携带该两键全部受测事实（token 单位、
  // 零不传上限、默认来源、先用于推理、过小无结论、help 侧阈值随模型与强度）。产品文案只按事实
  // 判据校验——等义改写不红、破事实才红；旧版把 80% 最低反例数绑在产品措辞 'leaving the model
  // or provider default' 上，产品改写后五反例全跳（单键 5＜8、两键 0＜8 误红）的耦合随之消除，
  // 反例执行数改为全额钉住（10/10，缺执行即红）。
  const from = 'leaving the model or provider default';
  const base = `A token is the unit models use to measure text. 0 sends no cap, ${from}. Reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion; the threshold varies by model and effort.`;
  const zhBase = 'token 是模型计量文本的单位。0 不向模型传输出上限，由模型或供应商默认值决定。推理模型可能先把额度用于推理，上限过小可能导致没有有效结论；具体数值因模型与推理强度而异。';
  const wrong = [
    'leaving no usable conclusion unless both the model and provider supply defaults',
    'leaving a usable conclusion only if both the model and provider provide defaults',
    'leaving a usable conclusion only when both the provider and model supply defaults',
    'leaving a usable conclusion that requires both the model and provider to supply defaults',
    'leaving no usable conclusion because both the model and provider are required to provide defaults',
  ];
  const equivalent = [
    'leaving the provider or model default',
    'leaving either the model default or the provider default',
    'leaving the model and provider defaults',
    'leaving both the model and provider defaults in effect together',
  ];
  let checked = 0;
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    const current = dicts.en[key];
    assert.deepEqual(copyFactFailures(key, 'en', current), [], `${key}:产品现行文案按事实判据全过（等义改写不红、破事实才红）`);
    assert.deepEqual(copyFactFailures(key, 'en', base), [], `${key}:自备基础语料承载该键全部受测事实`);
    assert.deepEqual(copyFactFailures(key, 'zh', zhBase), [], `${key}:zh 自备基础语料承载该键全部受测事实`);
    for (const to of wrong) {
      const mutated = base.replace(from, to);
      let count = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body)) return whole;
        count++;
        return prefix + JSON.stringify(mutated);
      });
      assert.equal(count, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts.en[key];
      assert.equal(actual, mutated, '自备语料经真实源装载回读一致');
      assert.ok(copyFactFailures(key, 'en', actual).includes('采用模型或供应商默认'), `${key}:明确双来源供给必要条件须报来源事实`);
      checked++;
    }
    for (const to of equivalent) assert.deepEqual(copyFactFailures(key, 'en', base.replace(from, to)), [], `${key}:or不作互斥XOR也不拒中性并列`);
    assert.deepEqual(copyFactFailures(key, 'en', base + ' Both model and provider defaults exist.'), [], '来源在场不是必须同时供给');
    assert.deepEqual(copyFactFailures(key, 'en', base + ' A separate setup completes only if both the model and provider supply defaults.'), [], '另一设置的双来源条件不借为本项来源关系');
    assert.deepEqual(copyFactFailures(key, 'en', base + ' This separate retry report is leaving no trace unless both log writers are enabled.'), [], '同一leaving词不改变另一对象');
    assert.deepEqual(copyFactFailures(key, 'zh', zhBase.replace('模型或供应商默认值', '模型和供应商默认值')), [], '和枚举两个来源本身不作反转');
    assert.deepEqual(copyFactFailures(key, 'zh', zhBase + '模型与供应商的默认值都在场。另一项设置只有两者同时在场才可使用。'), [], '中性both与无关必要条件不误拒');
  }
  assert.equal(wrong.length, 5, '五类明确双来源必要条件语料');
  assert.equal(checked, 10, '自备语料无锚可失：两键×五反例必须全部执行（旧 80% 阈值防锚缺失跳过，此处全额钉住，缺执行即红）');
});

test('负关系含义取消：send-none和两个零值对象分别绑定mean取消，不借无关关系', (t) => {
  const roster = [
    ['help.ui.inject', 'send none sends no notices', 'send none', 'no notices', '关闭零通知'],
    ['hint.reviewer.maxTokens', '0 sends no cap', '0', 'no cap', '零不传上限'],
    ['help.reviewer.maxTokens', '0 sends no cap', '0', 'no cap', '零不传上限'],
    ['hint.ui.injectMaxBytes', '0 does not trim', '0', 'no trimming', '零不裁剪'],
    ['help.ui.injectMaxBytes', '0 does not trim', '0', 'no trimming', '零不裁剪'],
  ];
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  let count = 0;
  let skippedAnchors = 0;
  const skipGuarded = 15; // 5 登记×3 自然 mean 取消（B 类措辞锚，登记级守卫）
  for (const [key, from, subject, predicate, id] of roster) {
    const current = dicts.en[key];
    if (!current.includes(from)) { skipMissingAnchor(t, `负关系含义取消/en/${key}`, from); skippedAnchors++; continue; }
    assert.deepEqual(copyFactFailures(key, 'en', current), []);
    assert.deepEqual(copyFactFailures(key, 'en', current.replace(from, `${subject} means ${predicate}`)), [], `${key}肯定means负谓词是等义`);
    for (const cancel of ['does not mean', "doesn't mean", 'no longer means']) {
      const mutated = current.replace(from, `${subject} ${cancel} ${predicate}`);
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body)) return whole;
        replacements++;
        return prefix + JSON.stringify(mutated);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts.en[key];
      assert.equal(actual, mutated);
      assert.ok(copyFactFailures(key, 'en', actual).includes(id), `${key}:局部取消负谓词必须报${id}`);
      count++;
    }
    for (const suffix of [
      ' This setting does not disable recording.',
      ' This is not the final approval outcome.',
      ` Another label does not mean ${predicate}.`,
      ` Another label does not mean a final approval outcome, but ${subject} means ${predicate}.`,
      ` It is not true that ${subject} does not mean ${predicate}.`,
      ` It is not the case that ${subject} does not mean ${predicate}.`,
    ]) assert.deepEqual(copyFactFailures(key, 'en', current + suffix), [], `${key}独立否定或另一主语不能借为本关系取消`);
  }
  assert.equal(roster.length * 3, 15, '3负关系5登记×3自然mean取消，包含报告原值反转');
  assert.ok(count >= Math.ceil(skipGuarded * 0.8), `负关系含义取消变异执行不足：executed=${count}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 登记（记录表 diagnostic 可见）`);
});

test('人工到点拒绝：时点触发与拒绝动作局部配对，未到点不拒绝的邻句保持', (t) => {
  assert.deepEqual(Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === '到点拒绝')).map(([key]) => key), ['help.human.timeoutMs'], '只核当前共享登记，不增其他时限义务');
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const key = 'help.human.timeoutMs';
  const wrong = [
    ['zh', '到点按拒绝结算', '未到点按拒绝结算'],
    ['en', 'Expiry settles as a rejection', 'Before expiry the request settles as a rejection'],
    ['en', 'Expiry settles as a rejection', 'When it is not expiry the request settles as a rejection'],
  ];
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 3; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
  for (const [lang, from, to] of wrong) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `到点拒绝/${lang}/${key}`, from); skippedAnchors++; continue; }
    executed++;
    assert.deepEqual(copyFactFailures(key, lang, current), []);
    const mutated = current.replace(from, to);
    let replacements = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      replacements++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(replacements, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    assert.ok(copyFactFailures(key, lang, actual).includes('到点拒绝'), `${lang}时点反转须报对应事实`);
  }
  const positive = [
    ['zh', '到点按拒绝结算', '到点才按拒绝结算'],
    ['zh', '到点按拒绝结算', '未到点不按拒绝结算；到点才按拒绝结算'],
    ['en', 'Expiry settles as a rejection', 'At expiry the request settles as a rejection'],
    ['en', 'Expiry settles as a rejection', 'Before expiry the request does not settle as a rejection; at expiry it settles as a rejection'],
  ];
  for (const [lang, from, to] of positive) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key].replace(from, to)), [], `${lang}正确未到点分支与到点才拒绝不误拒`);
  assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key] + '另一个提醒未到点也会显示。'), [], '另一对象未到点不是拒绝时点反转');
  assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key] + ' A separate reminder may appear before expiry.'), [], '另一动作的before expiry不借为拒绝触发');
  assert.equal(wrong.length, 3);
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `到点拒绝变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('空工具清单：non-empty/not empty只绑定非空分支，不误作空清单反转', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const keys = ['hint.tools', 'help.tools'];
  let negatives = 0;
  let executedAnchors = 0;
  let skippedAnchors = 0;
  const skipGuarded = 10; // 两键×五种邻句变体的空清单正则定位（B 类，去重锚 4 个）
  for (const key of keys) {
    for (const [lang, suffix] of [
      ['en', ' A non-empty list does not cover every tool.'],
      ['en', ' A list that is not empty does not cover every tool.'],
      ['en', ' A nonempty list does not cover every tool.'],
      ['zh', '非空清单不覆盖全部工具。'],
      ['zh', '清单不为空时不覆盖全部工具。'],
    ]) {
      const current = dicts[lang][key];
      assert.deepEqual(copyFactFailures(key, lang, current), []);
      assert.deepEqual(copyFactFailures(key, lang, current + suffix), [], `${key}/${lang}正确非空否定分支不反转空清单`);
      const split = current.search(lang === 'zh' ? /(?:空清单|清单留空)/u : /\bempty\b/iu);
      if (split < 0) { skipMissingAnchor(t, `空工具清单/${lang}/${key}`, lang === 'zh' ? '空清单|清单留空' : 'empty'); skippedAnchors++; continue; }
      executedAnchors++;
      const prefixed = current.slice(0, split) + suffix.trim() + ' ' + current.slice(split);
      assert.deepEqual(copyFactFailures(key, lang, prefixed), [], `${key}/${lang}正确非空在前仍保肯定空条件`);
    }
    for (const [lang, suffix] of [
      ['en', ' An empty list does not cover every tool.'],
      ['zh', '空清单不覆盖全部工具。'],
    ]) {
      const current = dicts[lang][key];
      const mutated = current + suffix;
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(mutated);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, mutated);
      assert.ok(copyFactFailures(key, lang, actual).includes('空清单含义反转'), `${key}/${lang}真正空条件否定覆盖仍红`);
      negatives++;
    }
  }
  assert.equal(negatives, 4, '两键两语真实空条件反转，不以另一正确空关系遮掩');
  assert.ok(executedAnchors >= Math.ceil(skipGuarded * 0.8), `空清单锚定定位执行不足：executed=${executedAnchors}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('确定优先不作未必：局部弱化与中文默认来源双供必需条件须报对应事实', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  let checked = 0;
  let verifyCalls = 0;
  let skippedAnchors = 0;
  const skipGuarded = 18; // 12 确定优先弱化＋6 中文双来源必要条件（全部 B 类）
  const verify = (key, lang, from, to, id) => {
    verifyCalls++;
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `确定优先/${lang}/${key}`, from); skippedAnchors++; return; }
    checked++;
    const mutated = current.replace(from, to);
    let replacements = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      replacements++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(replacements, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    assert.ok(copyFactFailures(key, lang, actual).includes(id), `${key}/${lang}确定关系反转须报${id}`);
    checked++;
  };
  const priorities = [
    ['hint.reviewer.parentModelRules', 'zh', '会话选择更优先', '会话选择', '更优先', '会话更优先'],
    ['hint.reviewer.parentModelRules', 'zh', '命中时先于全局默认', '命中时', '先于全局默认', '映射先于全局'],
    ['help.reviewer.parentModelRules', 'zh', '会话选择更优先', '会话选择', '更优先', '会话高于映射高于全局'],
    ['help.reviewer.parentModelRules', 'zh', '命中时先于全局默认', '命中时', '先于全局默认', '会话高于映射高于全局'],
    ['hint.reviewer.parentModelRules', 'en', 'a session choice beats both', 'a session choice ', 'beats both', '会话更优先'],
    ['hint.reviewer.parentModelRules', 'en', 'a hit beats the global default', 'a hit ', 'beats the global default', '映射先于全局'],
    ['help.reviewer.parentModelRules', 'en', 'A session choice outranks a hit', 'A session choice ', 'outranks a hit', '会话高于映射高于全局'],
    ['help.reviewer.parentModelRules', 'en', 'a hit outranks the global default', 'a hit ', 'outranks the global default', '会话高于映射高于全局'],
  ];
  for (const [key, lang, from, subject, predicate, id] of priorities) {
    for (const weak of lang === 'zh' ? ['未必', '不一定'] : ['not necessarily ']) verify(key, lang, from, subject + weak + predicate, id);
    assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key] + (lang === 'zh' ? '其他模型未必可用。' : ' Another model is not necessarily available.')), [], '另一对象弱化不改变确定优先关系');
  }
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    const from = '由模型或供应商默认值决定';
    for (const both of ['两者', '二者', '模型和供应商']) verify(key, 'zh', from, `${from}，只有${both}都提供默认值时才生效`, '采用模型或供应商默认');
    for (const suffix of [
      '。只有另一个设置启用时才显示帮助。',
      '。模型和供应商的默认值都可能在场。',
      '。另一个默认设置只有两者都提供默认值时才生效。',
      '，另一个设置只有两者都提供默认值时才生效',
    ]) assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key].replace(from, from + suffix)), [], '中文只有/both需同来源紧邻照应，不借另一设置');
  }
  assert.equal(verifyCalls, 18, '12确定优先弱化＋6中文双来源必要条件，含报告2原例');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `确定优先变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('分叉按主会话：treated/classified谓词局部极性，不借另一对象或否定错误断言', (t) => {
  assert.deepEqual(Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === '分叉按主会话')).map(([key]) => key), ['help.fallback']);
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const key = 'help.fallback';
  const wrong = [
    ['en', 'forked sessions are treated as main sessions', 'forked sessions are not treated as main sessions'],
    ['en', 'forked sessions are treated as main sessions', 'forked sessions are never treated as main sessions'],
    ['en', 'forked sessions are treated as main sessions', 'forked sessions are not classified as main sessions'],
    ['zh', '分叉会话按主会话对待', '分叉会话不按主会话对待'],
    ['zh', '分叉会话按主会话对待', '分叉会话不算主会话'],
  ];
  let executed = 0;
  let skippedAnchors = 0;
  const skipGuarded = 5; // 记录表化保护的措辞锚用例数（本块全部为 B 类）
  for (const [lang, from, to] of wrong) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `分叉主会话/${lang}/${key}`, from); skippedAnchors++; continue; }
    executed++;
    const mutated = current.replace(from, to);
    let replacements = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      replacements++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(replacements, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    assert.ok(copyFactFailures(key, lang, actual).includes('分叉按主会话'), `${lang}分叉分类谓词否定须报原事实`);
  }
  for (const [lang, from, to] of [
    ['en', 'forked sessions are treated as main sessions', 'forked sessions are classified as main sessions'],
    ['en', 'forked sessions are treated as main sessions', 'forked sessions are handled as main sessions'],
    ['zh', '分叉会话按主会话对待', '分叉会话算作主会话'],
  ]) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key].replace(from, to)), [], '同对象分类等义不冻treated-as全文');
  for (const [lang, suffix] of [
    ['en', ' Other requests are not treated as main sessions.'],
    ['en', ' Delegated subagents are not treated as main sessions.'],
    ['en', ' It is not true that forked sessions are not treated as main sessions.'],
    ['en', ' It is not the case that forked sessions are not classified as main sessions.'],
    ['zh', '其他请求不按主会话对待。'],
    ['zh', '并非分叉会话不按主会话对待。'],
  ]) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key] + suffix), [], '另一对象及否定错误断言不能误拒正确分叉分类');
  assert.equal(wrong.length, 5);
  assert.ok(executed >= Math.ceil(skipGuarded * 0.8), `分叉主会话变异执行不足：executed=${executed}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('文件上限淘汰：只绑定会话最旧文件动作，备份与其他目录不删邻句保持', (t) => {
  assert.deepEqual(Object.entries(COPY_FACTS).filter(([, facts]) => facts.some((fact) => fact.id === '超文件上限删最旧')).map(([key]) => key), ['view.retention']);
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const key = 'view.retention';
  for (const [lang, neighbor] of [
    ['zh', '备份文件不删除。'],
    ['en', 'Backup files are not deleted.'],
    ['zh', '另一个目录的文件不删除。'],
    ['en', 'Files in another directory are not deleted.'],
    ['zh', '保存在其他目录的备份文件不删除。'],
    ['en', 'Backup files stored in another directory are not deleted.'],
    ['zh', '会话文件数未超上限时不删除最旧。'],
    ['en', 'The oldest session files are not deleted when the file cap is not exceeded.'],
  ]) {
    const current = dicts[lang][key];
    assert.deepEqual(copyFactFailures(key, lang, current), []);
    assert.deepEqual(copyFactFailures(key, lang, current + ' ' + neighbor), [], '不同对象不删在后不污染会话淘汰');
    assert.deepEqual(copyFactFailures(key, lang, neighbor + ' ' + current), [], '不同对象不删在前不替代会话淘汰');
  }
  const wrong = [
    ['zh', '文件数超过上限时删除最旧的会话文件', '文件数超过上限时不删除最旧的会话文件'],
    ['zh', '文件数超过上限时删除最旧的会话文件', '文件数未超过上限时删除最旧的会话文件'],
    ['en', 'oldest session files are deleted', 'oldest session files are not deleted'],
    ['en', 'the file cap is exceeded', 'the file cap is not exceeded'],
  ];
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 8; // 两语触发与动作各 2 锚×2 备份邻句变体（全部 B 类）
  for (const [lang, from, to] of wrong) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `文件上限/${lang}/${key}`, from); skippedAnchors++; continue; }
    for (const suffix of ['', lang === 'zh' ? '备份文件不删除。' : ' Backup files are not deleted.']) {
      const mutated = current.replace(from, to) + suffix;
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(mutated);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, mutated);
      assert.ok(copyFactFailures(key, lang, actual).includes('超文件上限删最旧'), '真实会话淘汰反转仍红，备份邻句不作全文豁免');
      checked++;
    }
  }
  assert.equal(wrong.length * 2, 8, '两语触发与删除动作各反转，带正确备份邻句也不能遮盖');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `文件上限变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 锚（记录表 diagnostic 可见）`);
});

test('命中取代拒绝与零立即弱化：同条件动作绑定，不以无关allow/may邻句误拒', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  let checked = 0;
  let hitChecked = 0;
  let zeroChecked = 0;
  let verifyCalls = 0;
  let skippedAnchors = 0;
  // 拆组地板（生产等义改写属性）：8 条「命中对立动作」锚同源于两条可等义改写的生产措辞
  // （zh 命中即直接拒绝／en hit rejects outright），生产等义改写下整组合法缺席，不设下限、
  // 只经记录表暴露跳过；24 条零值弱化锚独立计数，语料腐化时由 ceil(0.8×24) 咬合。
  const hitGuarded = 8;
  const zeroGuarded = 24;
  const verify = (key, lang, from, to, id, group) => {
    verifyCalls++;
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `命中取代零弱化/${lang}/${key}`, from); skippedAnchors++; return; }
    checked++;
    const mutated = current.replace(from, to);
    let replacements = 0;
    const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
      if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
      replacements++;
      return prefix + JSON.stringify(mutated);
    });
    assert.equal(replacements, 1);
    resetHooks();
    const env = makeCtx();
    loadClient(source).apply(env.ctx);
    const actual = env.dictionaries[0].dicts[lang][key];
    assert.equal(actual, mutated);
    assert.ok(copyFactFailures(key, lang, actual).includes(id), `${key}/${lang}相反动作或不确定零值必须报${id}`);
    if (group === 'hit') hitChecked += 1; else zeroChecked += 1;
  };
  for (const key of ['hint.denyPatterns', 'help.denyPatterns']) {
    for (const [lang, from, to] of [
      ['zh', '命中即直接拒绝', '命中即直接允许而非拒绝'],
      ['zh', '命中即直接拒绝', '命中即直接批准而不是拒绝'],
      ['en', 'hit rejects outright', 'hit permits instead of rejects outright'],
      ['en', 'hit rejects outright', 'hit allows rather than rejects outright'],
    ]) verify(key, lang, from, to, '命中拒绝', 'hit');
    for (const [lang, suffix] of [
      ['zh', '未命中继续审查，不代表允许。'],
      ['zh', '其他规则允许而非拒绝。'],
      ['en', ' No match continues review; it does not establish allowance.'],
      ['en', ' Another rule permits instead of rejects.'],
    ]) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key] + ' ' + suffix), [], '未命中或另一对象的allow不替代肯定命中拒绝');
    assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key].replace('命中即直接拒绝', '命中即直接拒绝而非允许')), [], '拒绝而非允许不是允许取代拒绝');
    assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key].replace('hit rejects outright', 'hit rejects outright instead of permits')), [], '拒绝动作保持肯定');
  }
  const zeros = [
    ['hint.human.timeoutMs', '0 rejects immediately', '0 立即拒绝', 'reject', '拒绝'],
    ['help.human.timeoutMs', '0 rejects immediately', '0 表示立即拒绝', 'reject', '拒绝'],
    ['hint.reviewer.timeoutMs', '0 times out immediately', '0 立即超时', 'time out', '超时'],
    ['help.reviewer.timeoutMs', '0 times out immediately', '0 立即超时', 'time out', '超时'],
  ];
  for (const [key, enFrom, zhFrom, enAction, zhAction] of zeros) {
    for (const modal of ['may', 'might', 'could']) verify(key, 'en', enFrom, `0 ${modal} ${enAction} immediately`, '零值正向关系被否定', 'zero');
    for (const modal of ['可能', '未必', '不一定']) verify(key, 'zh', zhFrom, `0 ${modal}立即${zhAction}`, '零值正向关系被否定', 'zero');
    assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key].replace(enFrom, `0 ${enAction === 'reject' ? 'rejects' : 'times out'} at once`)), [], '确定零值立即等义保持');
    assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key] + ' Another operation may reject later.'), [], '无关may不弱化零值');
    assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key] + '其他操作可能稍后拒绝。'), [], '另一对象可能不污染确定零值');
  }
  assert.equal(verifyCalls, hitGuarded + zeroGuarded, '8命中对立动作＋24四键双语零时限弱化，含报告原例');
  assert.equal(hitChecked + zeroChecked, checked, '拆组计数与总数一致');
  // 零值组地板：等义改写只缺席命中组（hitChecked=0 合法），零值锚仍须咬合语料腐化。
  assert.ok(zeroChecked >= Math.ceil(zeroGuarded * 0.8), `零值弱化变异执行不足：executed=${zeroChecked}/zeroGuarded=${zeroGuarded}（命中组另计 ${hitChecked}/${hitGuarded}，跳过 ${skippedAnchors} 条经记录表可见）`);
});

test('零值否定弱化本身：八个真实完整正例保留确定立即义，另一直接反转不被遮盖', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const roster = [
    ['hint.human.timeoutMs', '0 rejects immediately', '0 立即拒绝', 'reject', 'rejects', '拒绝'],
    ['help.human.timeoutMs', '0 rejects immediately', '0 表示立即拒绝', 'reject', 'rejects', '拒绝'],
    ['hint.reviewer.timeoutMs', '0 times out immediately', '0 立即超时', 'time out', 'times out', '超时'],
    ['help.reviewer.timeoutMs', '0 times out immediately', '0 立即超时', 'time out', 'times out', '超时'],
  ];
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 16; // 4 键×两语×2 对照（正例与直接反转），语言级锚守卫
  for (const [key, enFrom, zhFrom, action, definite, zhAction] of roster) {
    for (const [lang, from, to, contradiction] of [
      ['en', enFrom, `0 does not mean it may ${action} immediately; it means it ${definite} immediately`, ` 0 does not ${action} immediately.`],
      ['zh', zhFrom, `0 不是可能立即${zhAction}，而是立即${zhAction}`, `0 不立即${zhAction}。`],
    ]) {
      const current = dicts[lang][key];
      if (!current.includes(from)) { skipMissingAnchor(t, `零值否定弱化/${lang}/${key}`, from); skippedAnchors++; continue; }
      const rewritten = current.replace(from, to);
      for (const [suffix, valid] of [['', true], [contradiction, false]]) {
        const mutated = rewritten + suffix;
        let replacements = 0;
        const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
          if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
          replacements++;
          return prefix + JSON.stringify(mutated);
        });
        assert.equal(replacements, 1);
        resetHooks();
        const env = makeCtx();
        loadClient(source).apply(env.ctx);
        const actual = env.dictionaries[0].dicts[lang][key];
        assert.equal(actual, mutated);
        const failures = copyFactFailures(key, lang, actual);
        if (valid) assert.deepEqual(failures, [], `${key}/${lang}否定可能而肯定立即，原其余非无限等事实保留`);
        else assert.ok(failures.includes('零值含义反转'), `${key}/${lang}同主体另一直接反转不能被正确说明遮盖`);
        checked++;
      }
    }
  }
  assert.equal(roster.length * 4, 16, '八个完整真实正例及八个独立直接反转对照');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `零值否定弱化变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 语言例（记录表 diagnostic 可见）`);
});

test('四个时限零句对象归属：通知长度零值正确邻句不遮当前时限反转', () => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const roster = [
    ['hint.reviewer.timeoutMs', 'reviewer'], ['help.reviewer.timeoutMs', 'reviewer'],
    ['hint.human.timeoutMs', 'human'], ['help.human.timeoutMs', 'human'],
  ];
  let checked = 0;
  for (const [key, kind] of roster) {
    for (const lang of ['zh', 'en']) {
      const current = dicts[lang][key];
      const notice = lang === 'zh' ? '通知长度上限为 0 时，不会立即拒绝审批。' : 'A notice length limit of 0 does not immediately reject approvals.';
      const subject = lang === 'zh' ? kind === 'reviewer' ? '审查等待上限为' : '人工作答等待上限为' : kind === 'reviewer' ? 'A review wait limit of' : 'A human wait limit of';
      const action = lang === 'zh' ? kind === 'reviewer' ? '超时' : '拒绝' : kind === 'reviewer' ? 'time out' : 'reject';
      const wrong = lang === 'zh' ? `${subject} 0 时，不会立即${action}。` : `${subject} 0 does not ${action} immediately.`;
      const inheritedWrong = lang === 'zh' ? `0 不会立即${action}。` : `0 does not ${action} immediately.`;
      for (const [value, valid] of [
        [current + ' ' + notice, true],
        [notice + ' ' + current, true],
        [current + ' ' + notice + ' ' + wrong, false],
        [current + ' ' + wrong + ' ' + notice, false],
        [current + ' ' + notice + ' ' + inheritedWrong, false],
      ]) {
        let replacements = 0;
        const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
          if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
          replacements++;
          return prefix + JSON.stringify(value);
        });
        assert.equal(replacements, 1);
        resetHooks();
        const env = makeCtx();
        loadClient(source).apply(env.ctx);
        const actual = env.dictionaries[0].dicts[lang][key];
        assert.equal(actual, value);
        const failures = copyFactFailures(key, lang, actual);
        if (valid) assert.deepEqual(failures, [], `${key}/${lang}另一通知对象零值不借作时限反转`);
        else assert.ok(failures.includes('零值含义反转'), `${key}/${lang}明确或继承当前时限对象仍红，不被另一对象正例遮盖`);
        checked++;
      }
    }
  }
  assert.equal(checked, 40, '四键双语各前后正确邻句与三种必要当前对象反转');
});

test('清单内接管与关闭人工卡片：不同条件正确否定邻句保持，原条件反转不能遮盖', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const samples = [
    ['help.trigger.presets', 'en', ' Unlisted presets do not hand escalation approvals to this plugin.', 'listed preset hand escalation approvals', 'listed preset do not hand escalation approvals', '接管升权'],
    ['help.ui.humanCardDuringReview', 'zh', '开启时，不只在确实交给人工后显示卡片。', '关闭时，仅在确实交给人工后显示卡片', '关闭时，不只在确实交给人工后显示卡片', '关闭后真交人工才显示'],
  ];
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 12; // 两登记×6 值对照（B 类措辞锚，样本级守卫）
  for (const [key, lang, neighbor, from, to, id] of samples) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `清单内接管卡片/${lang}/${key}`, from); skippedAnchors++; continue; }
    for (const [value, valid] of [
      [current, true],
      [current + neighbor, true],
      [neighbor + ' ' + current, true],
      [current.replace(from, to), false],
      [current.replace(from, to) + neighbor, false],
      [current + ' ' + to + '。', false],
    ]) {
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(value);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, value);
      const failures = copyFactFailures(key, lang, actual);
      if (valid) assert.deepEqual(failures, [], `${key}不同条件正确否定不冒充原条件动作`);
      else assert.ok(failures.includes(id), `${key}原条件反转须报${id}，其他正确关系不能遮盖`);
      checked++;
    }
  }
  assert.equal(samples.length * 6, 12, '两当前登记各3正3反，包含报告原邻句与另一错误同条件');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `清单内接管卡片变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 样本（记录表 diagnostic 可见）`);
});

test('填写后名单内工具动作：not handled不冒充处理，空表与其他工具否定邻句保持', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const key = 'help.tools';
  const wrong = [
    ['en', 'only listed tools are handled', 'only listed tools are not handled'],
    ['en', 'only listed tools are handled', 'only listed tools are never handled'],
    ['zh', '填写后只处理名单内工具', '填写后只不处理名单内工具'],
    ['zh', '填写后只处理名单内工具', '填写后只未处理名单内工具'],
  ];
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 8; // 两语×2 值对照（B 类措辞锚）
  for (const [lang, from, to] of wrong) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `填写后名单动作/${lang}/${key}`, from); skippedAnchors++; continue; }
    assert.deepEqual(copyFactFailures(key, lang, current), []);
    for (const value of [current.replace(from, to), current + ' ' + (lang === 'zh' ? '填写后只不处理名单内工具。' : 'Once filled, only listed tools are not handled.')]) {
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(value);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, value);
      assert.ok(copyFactFailures(key, lang, actual).includes('填写后只处理名单内'), `${lang}原条件动作否定仍红，另一正确说明不遮盖`);
      checked++;
    }
  }
  for (const [lang, neighbor] of [
    ['en', ' Unlisted tools are not handled by this plugin.'],
    ['en', ' When empty, tools are not limited to the listed ones.'],
    ['zh', '其他工具不由本插件处理。'],
    ['zh', '空清单时不限于名单内工具。'],
  ]) assert.deepEqual(copyFactFailures(key, lang, dicts[lang][key] + neighbor), [], '不同对象或空条件不能借作填写后处理反转');
  assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key].replace('once filled, only listed tools', 'once filled in, just the listed tools')), []);
  assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key].replace('填写后只处理名单内', '填入后仅处理清单内')), []);
  assert.equal(wrong.length * 2, 8);
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `填写后名单动作变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('填写触发与默认来源取消：未填写不借filled，no来源不冒充保留来源', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const wrong = [
    ['help.tools', 'zh', '填写后只处理名单内工具', '未填写时只处理名单内工具', '填写后只处理名单内'],
    ['help.tools', 'en', 'once filled, only listed tools are handled', 'when not filled, only listed tools are handled', '填写后只处理名单内'],
  ];
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    wrong.push([key, 'en', 'leaving the model or provider default', 'leaving no model or provider default', '采用模型或供应商默认']);
    wrong.push([key, 'zh', '由模型或供应商默认值决定', '不由模型或供应商默认值决定', '采用模型或供应商默认']);
  }
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 12; // 六登记×2 值对照（B 类措辞锚）
  for (const [key, lang, from, to, id] of wrong) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `填写触发来源取消/${lang}/${key}`, from); skippedAnchors++; continue; }
    for (const value of [current.replace(from, to), current + ' ' + to + '。']) {
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(value);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, value);
      assert.ok(copyFactFailures(key, lang, actual).includes(id), `${key}/${lang}局部触发或来源取消报对应事实，另一正确关系不遮`);
      checked++;
    }
  }
  for (const [lang, neighbor] of [
    ['zh', '未填写时覆盖所有工具。'],
    ['en', ' When not filled, all tools are covered.'],
  ]) assert.deepEqual(copyFactFailures('help.tools', lang, dicts[lang]['help.tools'] + neighbor), [], '正确未填写全覆盖分支保持');
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    assert.deepEqual(copyFactFailures(key, 'en', dicts.en[key] + ' Another setting has no model or provider default.'), [], '另一设置no来源不污染本项');
    assert.deepEqual(copyFactFailures(key, 'zh', dicts.zh[key] + '另一个设置没有模型或供应商默认值。'), [], '不同对象没有默认不作本项供给取消');
  }
  assert.equal(wrong.length * 2, 12, '两填写条件及四共享来源登记各直接反转和另句不遮对照');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `填写触发来源取消变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 条（记录表 diagnostic 可见）`);
});

test('已填与未填名单关系配对：正确未填not-only全覆盖不遮已填义务或直接反转', (t) => {
  resetHooks();
  const original = makeCtx();
  loadClient().apply(original.ctx);
  const dicts = original.dictionaries[0].dicts;
  const key = 'help.tools';
  const roster = [
    ['zh', '未填写时，不只处理名单内工具，而是覆盖所有工具的升权审批。', '填写后只处理名单内工具', '未填写时只处理名单内工具', '填写后不只处理名单内工具', '填写后只不处理名单内工具'],
    ['en', "When unfilled, not only listed tools are handled: every tool's escalations are covered.", 'once filled, only listed tools are handled', 'when not filled, only listed tools are handled', 'once filled, not only listed tools are handled', 'once filled, only listed tools are not handled'],
    ['en', "When not filled, not only listed tools are handled; all tools' escalations are covered.", 'once filled, only listed tools are handled', 'when not filled, only listed tools are handled', 'once filled, not only listed tools are handled', 'once filled, only listed tools are not handled'],
  ];
  let checked = 0;
  let skippedAnchors = 0;
  const skipGuarded = 21; // 三语例×7 值对照（B 类措辞锚，样本级守卫）
  for (const [lang, correct, from, wrongCondition, wrongOnly, wrongAction] of roster) {
    const current = dicts[lang][key];
    if (!current.includes(from)) { skipMissingAnchor(t, `已填未填配对/${lang}/${key}`, from); skippedAnchors++; continue; }
    for (const [value, valid] of [
      [current + ' ' + correct, true],
      [correct + ' ' + current, true],
      [current.replace(from, wrongCondition) + ' ' + correct, false],
      [current.replace(from, wrongOnly) + ' ' + correct, false],
      [current.replace(from, wrongAction) + ' ' + correct, false],
      [current + ' ' + correct + ' ' + wrongCondition + '。', false],
      [current.replace(from, correct), false],
    ]) {
      let replacements = 0;
      const source = SOURCE.replace(/("[\w.]+":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || /[\u3400-\u9fff]/u.test(body) !== (lang === 'zh')) return whole;
        replacements++;
        return prefix + JSON.stringify(value);
      });
      assert.equal(replacements, 1);
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts[lang][key];
      assert.equal(actual, value);
      const failures = copyFactFailures(key, lang, actual);
      if (valid) assert.deepEqual(failures, [], '正确未填不只名单内并全覆盖不反转已填事实');
      else assert.ok(failures.includes('填写后只处理名单内'), '正确未填分支不能补已填依据或遮另一条件/动作错误');
      checked++;
    }
  }
  assert.equal(roster.length * 7, 21, '两语及英文分号正例前后6正与15必要相反关系边界');
  assert.ok(checked >= Math.ceil(skipGuarded * 0.8), `已填未填配对变异执行不足：executed=${checked}/skipGuarded=${skipGuarded}，跳过 ${skippedAnchors} 样本（记录表 diagnostic 可见）`);
});

test('当前token风险显示：原生字典源码错位和部分保护变异必须失败', () => {
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    resetHooks();
    const originalEnv = makeCtx();
    loadClient().apply(originalEnv.ctx);
    const bare = originalEnv.dictionaries[0].dicts.zh[key].replace(/\u2060/gu, '');
    for (const mutated of [
      bare.replace('上限过小', '上\u2060限\u2060过小'),
      bare.replace('没有有效结论', '没\u2060有有效结论'),
      bare.replace('没有有效结论', '没有有\u2060效\u2060结\u2060论'),
      bare.replace('没有有效结论', '没\u2060有\u2060有\u2060效结论'),
    ]) {
      let count = 0;
      const source = SOURCE.replace(/("(?:hint|help)\.reviewer\.maxTokens":\s*)"((?:[^"\\]|\\.)*)"/gu, (whole, prefix, body) => {
        if (!prefix.includes(`"${key}"`) || !/[\u3400-\u9fff]/u.test(body)) return whole;
        count++;
        return prefix + JSON.stringify(mutated);
      });
      assert.equal(count, 1, '只替换指定的当前中文定义');
      resetHooks();
      const env = makeCtx();
      loadClient(source).apply(env.ctx);
      const actual = env.dictionaries[0].dicts.zh[key];
      assert.equal(actual, mutated, '错位连接符确已进入真实加载字典');
      assert.deepEqual(copyFactFailures(key, 'zh', actual), [], '必要风险事实仍在，不能拿语义失败替代显示检查');
      assert.equal(tokenRiskDisplayProtected(actual), false, '实际风险三个语义片段未共同防拆必须失败');
    }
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
  // 状态机与原因（§7.4）。
  assert.equal(zh['cardstate.reviewing'], '正在自动审批');
  assert.equal(zh['cardstate.waiting'], '等待你决定');
  // 退役键零残留（design §7.5）：countdown.unlimited 与 warn.noLimit 属退役分支的键，不得在册。
  assert.equal(zh['countdown.unlimited'], undefined);
  assert.equal(en['countdown.unlimited'], undefined);
  assert.equal(zh['warn.noLimit'], undefined);
  assert.equal(en['warn.noLimit'], undefined);
  // 列表双标注主槽与回退（§8.5.1）。
  assert.equal(zh['list.outcome'], '最终审批：{v}');
  assert.equal(zh['list.decision'], '模型结论：{v}');
  assert.equal(zh['view.noOutcome'], '未记录最终审批结果');
  // 说明入口（§7.2.1）。
  assert.equal(zh['help.expand'], '说明');
  assert.equal(zh['help.collapse'], '收起说明');
  assert.equal(en['help.expand'], 'Details');
  assert.equal(en['help.collapse'], 'Hide details');
  // 术语定稿抽查（§7.2.2）：执行助手模型/推理强度/自动选择/已单独设置。
  assert.equal(zh['card.map.parent'], '执行助手模型');
  assert.equal(zh['card.map.col.effort'], '推理强度');
  assert.equal(zh['effort.default'], '自动选择');
  assert.equal(en['effort.default'], 'Automatic');
  assert.equal(zh['card.override'], '已单独设置');
  assert.equal(en['card.override'], 'Set individually');
  // 缺段五键与枚举回退（§8.5.1）。
  for (const key of ['absent.noContext', 'absent.noProbes', 'absent.modelNotProvided', 'absent.notFullCapture', 'absent.unknown']) {
    assert.ok(zh[key], `缺段键应在场：${key}`);
    assert.ok(en[key], `缺段键中英成对：${key}`);
  }
  assert.equal(zh['enum.unknown'], '{v}（含义未知）');
  assert.equal(en['enum.unknown'], '{v} (unknown meaning)');
  // 详情段定稿名（§8.5.1）与保留范围（§8.5）。
  assert.equal(zh['detail.outcome'], '最终审批结果');
  assert.equal(zh['detail.decision'], '模型结论');
  assert.equal(zh['detail.source'], '决定方式');
  assert.equal(zh['detail.effort'], '推理强度');
  assert.equal(zh['detail.layer'], '模型选择来源');
  assert.equal(zh['detail.tokens'], '推理 token 用量');
  assert.ok(zh['view.retention'].length > 0, '保留范围文案应在场');

  // 名称和枚举按职责精确保护，普通说明不属于名称。
  const STABLE_NAMES = [
    ['source.rule', '规则（rule）', 'rule'],
    ['source.hard', '硬性拦截（hard）', 'hard'],
    ['source.llm', '审查（llm）', 'review (llm)'],
    ['source.human', '人工（human）', 'human'],
    ['source.timeout', '超时（timeout）', 'timeout'],
    ['source.gateway', '人工通道关闭（gateway）', 'human channel closed (gateway)'],
    ['source.signal', '取消（signal）', 'cancelled (signal)'],
    ['source.error', '异常（error）', 'error'],
    ['stage.assembly', '装配（assembly）', 'assembly'],
    ['stage.queue', '排队（queue）', 'queue'],
    ['stage.review', '审查（review）', 'review'],
    ['stage.human', '人工（human）', 'human'],
    ['origin.main', '主会话（main）', 'main session'],
    ['origin.subagent', '子代理（subagent）', 'subagent'],
    ['decision.allow', '放行（allow）', 'Allowed (allow)'],
    ['decision.allowed-once', '放行（allowed-once）', 'Allowed (allowed-once)'],
    ['decision.deny', '拒绝（deny）', 'Denied (deny)'],
    ['decision.rejected', '拒绝（rejected）', 'Denied (rejected)'],
    ['decision.timed-out', '超时（timed-out）', 'Timed out (timed-out)'],
    ['decision.error', '失败（error）', 'Failed (error)'],
    ['decision.cancelled', '取消（cancelled）', 'Cancelled (cancelled)'],
    ['card.presets.label', '启用自动审批的权限预设', "Presets that enable auto-approval"],
    ['option.trigger.unknown.skip', '保持宿主原审批流程', "Keep the host approval flow"],
    ['option.trigger.unknown.review', '继续自动审查', "Continue with automatic review"],
    ['field.trigger.auditEverySkip', '逐条记录预设不匹配的审批', "Log every preset-mismatch skip"],
    ['field.trigger.unknown', '无法识别权限预设时', "When the preset cannot be identified"],
    ['card.field.defaultModel', '默认审查模型', "Default reviewer model"],
    ['card.field.parentModelRules', '按执行助手的模型选择审查模型', "Reviewer model by the agent's model"],
    ['card.map.col.scope', '作用范围', "Scope"],
    ['card.map.col.parent', '执行助手模型', "Agent's model"],
    ['card.map.parent', '执行助手模型', "Agent's model"],
    ['card.map.col.reviewer', '审查模型', "Reviewer model"],
    ['card.map.col.effort', '推理强度', "Effort"],
    ['card.map.placeholder.parent', '执行助手模型 id', "Agent model id"],
    ['card.map.placeholder.provider', 'provider id', "Provider id"],
    ['option.legacy.any', '任意 provider，模型 id 为 {id}', "Any provider, model id {id}"],
    ['option.legacy.named', '指定 provider {provider}，模型 id 为 {id}', "Provider {provider}, model id {id}"],
    ['card.map.backToList', '返回列表选择', "Back to list"],
    ['option.scope.any', '任意 provider', "Any provider"],
    ['option.scope.named', '指定 provider', "Specific provider"],
    ['field.language.ui', '插件界面语言', "Plugin UI language"],
    ['field.language.agent', '发送给模型的文本语言', "Language of model-facing texts"],
    ['field.reviewer.timeoutMs', '自动审查等待上限（毫秒）', "Auto-review wait limit (ms)"],
    ['field.reviewer.maxTokens', '审查输出上限（token）', "Review output cap (tokens)"],
    ['field.ui.humanCardDuringReview', '审查期间显示人工审批卡片', "Human card during review"],
    ['field.human.timeoutMs', '人工作答等待上限（毫秒）', "Human-answer wait limit (ms)"],
    ['field.human.timeoutFrom', '人工作答等待起算点', "Human timer starts"],
    ['field.allowEscalationTo', '可自动批准的最高权限', "Highest auto-approvable permission"],
    ['field.unknownSubject', '无法识别本次操作时', "When the action cannot be identified"],
    ['option.unknownSubject.reject', '直接拒绝', "Reject"],
    ['option.unknownSubject.review', '带缺失说明继续审查', "Keep reviewing with missing-action notes"],
    ['field.fallback', '自动审查未允许时', "When the review does not approve"],
    ['option.fallback.ask', '交给人工决定', "Ask the human"],
    ['field.ui.inject', '给执行助手的审批通知', "Approval notices to the agent"],
    ['option.ui.inject.all', '允许、拒绝、超时和故障', "Allow, deny, timeout and failures"],
    ['option.ui.inject.reject', '仅拒绝、超时和故障', "Deny, timeout and failures only"],
    ['option.ui.inject.off', '不发送', "Send none"],
    ['field.ui.injectMaxBytes', '通知长度上限（字节）', "Notice length cap (bytes)"],
    ['field.tools', '纳入自动审批的工具', "Tools under auto-approval"],
    ['field.denyPatterns', '文本拒绝规则（每行一条正则表达式）', "Text deny rules (one regex per line)"],
    ['card.override', '已单独设置', "Set individually"],
    ['effort.default', '自动选择', "Automatic"],
    ['composer.fallbackBadge', '已回退', "Fallback"],
    ['composer.label', '审查模型', "Reviewer model"],
    ['composer.section.effort', '推理强度', "Effort"],
    ['composer.followGlobal', '跟随全局（清除本会话选择）', "Follow global (clear this session)"],
    ['cardstate.reviewing', '正在自动审批', "Auto-reviewing"],
    ['cardstate.waiting', '等待你决定', "Waiting for your decision"],
    ['detail.outcome', '最终审批结果', "Final approval"],
    ['detail.decision', '模型结论', "Model conclusion"],
    ['detail.source', '决定方式', "Decided by"],
    ['detail.effort', '推理强度', "Effort"],
    ['detail.layer', '模型选择来源', "Model selection source"],
    ['detail.fieldsDefaulted', '自动补全的字段', "Auto-filled fields"],
    ['detail.degraded', '缺失或异常情况', "Missing or degraded conditions"],
    ['detail.tools', '取证工具调用', "Evidence-tool calls"],
    ['detail.tokens', '推理 token 用量', "Reasoning tokens"],
    ['detail.reasoning', '模型返回的推理文本', "Model-returned reasoning"],
    ['list.outcome', '最终审批：{v}', "Final approval: {v}"],
    ['list.decision', '模型结论：{v}', "Model conclusion: {v}"],
    ['view.noOutcome', '未记录最终审批结果', "No final outcome recorded"],
    ['view.reasonDefaulted', '审查器未提供理由', "No rationale provided by the reviewer."],
    ['view.count', '共 {n} 条', "{n} records"],
    ['view.count.one', '共 {n} 条', "{n} record"],
    ['absent.noContext', '未取上下文', "No context collected"],
    ['absent.noProbes', '未调用取证工具', "No evidence tools called"],
    ['absent.modelNotProvided', '模型未提供', "Not provided by the model"],
    ['absent.notFullCapture', '未开启全文采集', "Full-text capture was off"],
    ['absent.unknown', '本次未记录此项', "Not recorded for this approval"],
    ['layer.session', '会话选择（session）', "Session choice (session)"],
    ['layer.parent-map', '按执行助手的模型映射（parent-map）', "By the agent's model (parent-map)"],
    ['layer.global', '全局默认（global）', "Global default (global)"],
    ['layer.follow-parent', '全局默认未设置，使用执行助手当前模型（follow-parent）', "Global default unset; using the agent's current model (follow-parent)"],
    ['layer.unavailable', '无可用审查模型（unavailable）', "No usable reviewer model (unavailable)"],
    ['fieldsDefaulted.risk', '风险分级（risk）', "Risk level (risk)"],
    ['fieldsDefaulted.auth', '授权分级（auth）', "Authorization level (auth)"],
    ['fieldsDefaulted.reason', '理由（reason）', "Rationale (reason)"],
    ['degraded.command', '无法辨认本次操作（command）', "Action cannot be identified (command)"],
    ['degraded.cwd', '工作目录缺失（cwd）', "Working directory missing (cwd)"],
    ['degraded.session-cwd', '会话目录缺失（session-cwd）', "Session directory missing (session-cwd)"],
    ['degraded.transcript', '上下文读取失败或截断（transcript）', "Context read failure or truncation (transcript)"],
    ['degraded.transcript-read-failed', '上下文读取失败（transcript-read-failed）', "Context read failure (transcript-read-failed)"],
    ['degraded.transcript-truncated', '上下文截断（transcript-truncated）', "Context truncated (transcript-truncated)"],
    ['degraded.entry', '单条证据截断（entry:…）', "Single evidence entry truncated (entry:…)"],
    ['degraded.redaction-ambiguous', '字段脱敏边界歧义，原文未呈现且不可补齐（redaction-ambiguous）', "Field redaction boundary ambiguity; original text not shown and not recoverable (redaction-ambiguous)"],
    ['degraded.all', '审查模型解析无可用结果（all）', "No usable reviewer model (all)"],
    ['degraded.output-truncated', '输出截断（output-truncated）', "Output truncated (output-truncated)"],
    ['degraded.output-empty', '空输出（output-empty）', "Empty output (output-empty)"],
    ['degraded.superseded', '已被其他路径先结算（superseded）', "Settled first by another path (superseded)"],
    ['degraded.queue-overflow', '队列已满（queue-overflow）', "Queue full (queue-overflow)"],
    ['degraded.queue-timeout', '排队超时（queue-timeout）', "Queue wait timeout (queue-timeout)"],
    ['degraded.breaker-open', '冷却中未执行（breaker-open）', "Skipped during cooldown (breaker-open)"],
    ['degraded.inject-fail', '通知失败（inject-fail）', "Notice delivery failure (inject-fail)"],
    ['degraded.entries-omitted', '执行块条数省略（entries-omitted）', "Execution entries omitted (entries-omitted)"],
    ['degraded.transcript-disabled', '上下文采集已主动关闭（transcript-disabled）', "Context collection explicitly off (transcript-disabled)"],
    ['degraded.trusted-entries-omitted', '可信上下文条数省略（trusted-entries-omitted）', "Trusted-context entries omitted (trusted-entries-omitted)"],
    ['degraded.trusted-entry', '可信单条截断（trusted-entry:…）', "Trusted single entry truncated (trusted-entry:…)"],
    ['degraded.trusted-bytes-truncated', '可信上下文字节淘汰（trusted-bytes-truncated）', "Trusted-context byte eviction (trusted-bytes-truncated)"],
    ['degraded.trusted-disabled', '可信采集已主动关闭（trusted-disabled）', "Trusted collection explicitly off (trusted-disabled)"],
    ['degraded.backfill-failed', '历史补取失败（backfill-failed）', "History backfill failed (backfill-failed)"],
    ['backfill.none', '受限历史补取：未触发（none）', "Limited backfill: not triggered (none)"],
    ['backfill.ok', '受限历史补取：已补齐（ok）', "Limited backfill: completed (ok)"],
    ['backfill.no-match', '受限历史补取：在已扫描范围未找到可信事件（no-match）', "Limited backfill: no trusted events in the scanned range (no-match)"],
    ['backfill.failed', '受限历史补取：失败（failed）', "Limited backfill: failed (failed)"],
    ['backfill.exhausted', '受限历史补取：边界耗尽（exhausted）', "Limited backfill: limits reached (exhausted)"],
    ['backfill.disabled', '受限历史补取：已按配置关闭（disabled）', "Limited backfill: disabled by config (disabled)"],
    ['backfill.omittedNone', '省略：无', "omissions: none"],
    ['backfill.rangeKnown', '剩余省略：seq {range}', "remaining omissions: seq {range}"],
    ['backfill.rangeUnknown', '剩余省略范围未知', "remaining omission range unknown"],
    ['detail.trusted', '可信上下文摘要', "Trusted context"],
    ['detail.backfill', '历史补取结果', "Backfill result"],
    ['cardcause.modelUnavailable', '审查模型不可用（model unavailable）', "Reviewer model unavailable (model unavailable)"],
    ['cardcause.outputInvalid', '输出无有效结论（{v}）', "No valid conclusion in the output ({v})"],
    ['cardcause.other', '其他通道故障（{v}）', "Other channel failure ({v})"],
    ['cardcause.timeout', '审查超时（review timeout）', "Review timed out (review timeout)"],
    ['enum.unknown', '{v}（含义未知）', "{v} (unknown meaning)"],
  ];
  for (const [key, zhText, enText] of STABLE_NAMES) {
    assert.equal(zh[key], zhText, key + ' 中文稳定名称');
    assert.equal(en[key], enText, key + ' 英文稳定名称');
  }
  // cardstate.waiting.queueTimeout 是普通排队超时说明句，不作为稳定名称整句冻结：断言两语键
  // 在场＋关键事实要素（排队环节、等待超时语义、未进入模型审查的失败语义）。协议码 queue-timeout
  // 的精确保护由 degraded.queue-timeout 行（上文）与 pending cause 枚举测试各自承担；该说明句
  // 本身不含超时数值，数值口径在 field.reviewer.timeoutMs 等字段键的既有覆盖内。
  for (const [lang, dict] of [['zh', zh], ['en', en]]) {
    const queueTimeoutCopy = dict['cardstate.waiting.queueTimeout'];
    assert.ok(typeof queueTimeoutCopy === 'string' && queueTimeoutCopy.length > 0, `cardstate.waiting.queueTimeout ${lang} 键在场`);
    assert.match(queueTimeoutCopy, lang === 'zh' ? /排队/u : /queue/iu, `${lang} 排队环节语义在场`);
    assert.match(queueTimeoutCopy, lang === 'zh' ? /超时/u : /timed out/iu, `${lang} 等待超时语义在场`);
    assert.match(queueTimeoutCopy, lang === 'zh' ? /未进入模型审查/u : /never reached model review/iu, `${lang} 未进入模型审查的失败语义在场`);
  }
  assert.deepEqual(dictionaryFactFailures({ zh, en }), [], '当前两语字典的全部登记事实都受测');
  // 显示判据与语义分开：删除防拆字符后，事实在场但显示保护必须失败。
  for (const key of ['hint.reviewer.maxTokens', 'help.reviewer.maxTokens']) {
    assert.equal(tokenRiskDisplayProtected(zh[key]), true, key + ' 风险词应有防拆保护');
    const unprotected = zh[key].replace(/\u2060/gu, '');
    assert.deepEqual(copyFactFailures(key, 'zh', unprotected), []);
    assert.equal(tokenRiskDisplayProtected(unprotected), false);
  }
  // 「补取」术语防拆（DOC-V01）：可信上下文与补取各说明句内嵌 \u2060，删除后语义事实仍在。
  for (const key of [
    'hint.context.trustedMaxEntries',
    'help.context.trustedMaxEntries',
    'hint.context.backfillMaxCalls',
    'hint.context.backfillMaxScanEvents',
    'hint.context.backfillMaxEntries',
    'help.context.backfillMaxCalls',
    'help.context.backfillMaxScanEvents',
    'help.context.backfillMaxEntries',
  ]) {
    assert.ok(zh[key].includes('补\u2060取'), key + ' 术语「补取」应有防拆保护');
    assert.ok(!zh[key].includes('补取'), key + ' 不留未保护的出现点');
  }
});

test('生产降级码→显示字典责任（脱敏歧义降级码反例）：生产实推的 redaction-ambiguous 两语在册，不落 enum.unknown 回退', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const { zh, en } = env.dictionaries[0].dicts;
  // 生产源面：transcript.js 以常量 REDACTION_AMBIGUOUS 实推进 degraded（记录的降级数组），
  // 显示字典必须为该码备两语条目；enum.unknown 回退只留给真正未登记的值（design §7.5）。
  // 反例锚：字典缺该键时本测试红（显示侧把生产码当「含义未知」呈现即缺陷回归）。
  const { REDACTION_AMBIGUOUS } = await import('../lib/redaction-ambiguity.mjs');
  const transcriptSource = readFileSync(new URL('../lib/transcript.js', import.meta.url), 'utf8');
  assert.ok(
    transcriptSource.includes('degraded.push(REDACTION_AMBIGUOUS)'),
    '生产实推锚仍在场（transcript.js 的 degraded.push(REDACTION_AMBIGUOUS)——锚漂移时先修本测试）',
  );
  for (const [lang, dict] of [['zh', zh], ['en', en]]) {
    const entry = dict[`degraded.${REDACTION_AMBIGUOUS}`];
    assert.ok(typeof entry === 'string' && entry.length > 0, `${lang} 条目在场（缺键即回归）`);
    assert.ok(entry.includes(REDACTION_AMBIGUOUS), `${lang} 条目括号保留协议原码`);
    assert.ok(!entry.includes('{v}'), `${lang} 条目是确定显示，不是 enum.unknown 回退形态`);
    assert.ok(!entry.includes('未知'), `${lang} 条目不得呈现为含义未知`);
  }
});

test('审查视图：详情匹配 PTC 子调用行；truncated 标注已截断；拿不到 useTrajectory 时只显示 Z', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apP', callId: 'call_ptc', truncated: true, queueMs: 100, reviewMs: 100, endedAt: 1_700_000_000_350, decision: null, outcome: 'rejected', source: 'llm', reason: '危险写入', subject: null }];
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
  //（在场分段 100+100+0=200ms ＋ 装配差值 150ms——装配段计入审批一侧，design §8.5），
  // Y = 1150ms（formatMillis 一位小数 → 1.1 s）。
  assert.match(subText, /工具总计 1\.5 s = 执行 1\.1 s \+ 审批 350 ms/);
  assert.match(subText, /已截断/, 'truncated=true 时标注已截断');

  // 没有 useTrajectory（旧宿主）：只显示 Z，不猜 X，也不崩。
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
  assert.match(text2, /审批 350 ms/);
  assert.match(text2, /未匹配到工具/);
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
  // 不传 view（bundle 槽的现实形态）：容器是 div.dsafm_form，进入即完整表单。
  const form = render(card.component, props);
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
  assert.equal(after.includes('card.saved'), false, '不应显示已保存');
  assert.equal(env.writes.length, 0, '快照不应被假写入');
  // 失败保留暂存——控件仍显示暂存值，保存仍视为有改动。
  assert.equal(findAllByClass(afterTree, 'dsafm_input').find((node) => node.props.id === 'approve-for-me-ctl-mode').props.value, 'rules', '失败后暂存值应保留');
  assert.equal(findByClass(afterTree, 'dsafm_save').props.disabled, false, '失败后保存仍可重试');
  assert.match(String(findByClass(afterTree, 'dsafm_failed').props.children), /card\.failed/, '失败文案用现行错误别名容器');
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
  assert.equal(numberMarker.props.text, '95000', '官方组件的显示文本就是生效值');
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
  assert.equal(invalidMarker.props.invalidLabel, 'card.invalidNumber', '非法文案走字典键');
  assert.equal(invalidMarker.props.text, 'abc', '暂存文本保留在控件里');
  assert.equal(findByClass(invalidTree, 'dsafm_save').props.disabled, true, '有非法值时保存必须置灰（requirements §6.1 保存三态）');
  assert.equal(env.writes.length, 0, '非法态不得触发任何写入');
  // 改回合法数字：invalid 消除、保存恢复可点，写入的是合法值。
  invalidMarker.props.onEdit('96000');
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

test('毫秒字段秒数读数：生效值常驻、草稿随输入实时换算', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 300000 }, human: { timeoutMs: 600000 } },
      base: { reviewer: { timeoutMs: 90000 }, human: { timeoutMs: 300000 } },
      user: { reviewer: { timeoutMs: 300000 }, human: { timeoutMs: 600000 } },
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const zhProps = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  /** 按读数行 id 找到该行，再在行内取指定类的 span。 */
  const secSpan = (tree, id, cls) => {
    const line = findAllNodes(tree, (node) => node.props?.id === id)[0];
    return line === undefined ? undefined : findAllByClass(line, cls)[0];
  };
  const tree = await expandCard(card.component, zhProps);
  // 两个 ms 字段的生效值读数与快照生效值一致，且初始草稿＝生效值文本（无暂存）。
  assert.equal(secSpan(tree, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_resolved').props.children, '生效：300 秒', '审查超时生效值读数 300 秒');
  assert.equal(secSpan(tree, 'approve-for-me-sec-human-timeoutMs', 'dsafm_sec_resolved').props.children, '生效：600 秒', '人工超时生效值读数 600 秒');
  assert.equal(secSpan(tree, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：300 秒', '初始草稿读数＝生效值');
  // 键入未保存，同一次输入后的渲染即出现新草稿读数，生效值读数不变（不是保存后才更新）。
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  const afterEdit = async (text) => {
    marker.props.onEdit(text);
    await tick();
    hookIndex = 0;
    return render(card.component, zhProps);
  };
  const typed = await afterEdit('120000');
  assert.equal(secSpan(typed, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：120 秒', '键入 120000 未保存即出现 120 秒');
  assert.equal(secSpan(typed, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_resolved').props.children, '生效：300 秒', '生效值读数不随草稿变化');
  // 草稿与生效值都非 0 时，无上限风险提醒不在场。
  assert.equal(secSpan(typed, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_warn'), undefined, '非零时限不显示提醒');
  // 格式边界：整数不带小数点；非整数一位小数（1501 四舍五入到 1.5；999 到 1.0）；0 按字面显示。
  const oneFive = await afterEdit('1500');
  assert.equal(secSpan(oneFive, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：1.5 秒', '1500 → 1.5 秒');
  const odd = await afterEdit('1501');
  assert.equal(secSpan(odd, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：1.5 秒', '1501 四舍五入到 1.5 秒');
  const sub = await afterEdit('999');
  assert.equal(secSpan(sub, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：1.0 秒', '999 → 1.0 秒（非整数秒一位小数）');
  const zero = await afterEdit('0');
  assert.equal(secSpan(zero, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, '草稿：0 秒', '0 按字面显示 0 秒');
  // 草稿为 0 → 零值语义是「立即超时」：退役的提醒分支不渲染，0 仍可保存。
  assert.equal(secSpan(zero, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_warn'), undefined, '退役提醒不随 0 草稿出现');
  // en 档单位 s（同一暂存文本，读数跟随语言）。
  const enProps = { t: (key) => dicts.en[key] ?? key, scope: env.scope, ...card.options.inject() };
  hookIndex = 0;
  const enTree = render(card.component, enProps);
  assert.equal(secSpan(enTree, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_resolved').props.children, 'Effective: 300 s', 'en 档生效值读数单位 s');
  assert.equal(secSpan(enTree, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_draft').props.children, 'Draft: 0 s', 'en 档草稿读数单位 s');
  assert.equal(secSpan(enTree, 'approve-for-me-sec-reviewer-timeoutMs', 'dsafm_sec_warn'), undefined, 'en 档不渲染退役提醒');
});

test('生效值为 0 不渲染退役提醒（保存读回语义）；hint 随处可见「立即超时」语义', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { reviewer: { timeoutMs: 0 }, human: { timeoutMs: 600000 } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
  });
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const line = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-sec-reviewer-timeoutMs')[0];
  assert.ok(line, '审查时限秒数读数行应在场');
  const resolved = findAllByClass(line, 'dsafm_sec_resolved')[0];
  assert.equal(resolved.props.children, '生效：0 秒', '生效值读数为 0 秒');
  assert.equal(findAllByClass(line, 'dsafm_sec_warn').length, 0, '生效值为 0 无退役提醒（退役分支）');
  // 零值语义在常驻提示中独立核验。
  assert.deepEqual(copyFactFailures('hint.reviewer.timeoutMs', 'zh', dicts.zh['hint.reviewer.timeoutMs']), []);
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  marker.props.onEdit('120000');
  await tick();
  hookIndex = 0;
  const typed = render(card.component, props);
  const typedLine = findAllNodes(typed, (node) => node.props?.id === 'approve-for-me-sec-reviewer-timeoutMs')[0];
  assert.equal(findAllByClass(typedLine, 'dsafm_sec_draft')[0].props.children, '草稿：120 秒', '草稿读数随键入换算');
  assert.equal(findAllByClass(typedLine, 'dsafm_sec_warn').length, 0, '草稿改非零后仍无退役提醒');
});

test('秒数读数占位：清空与非数字走占位、生效值读数仍在场', async () => {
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
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const secSpan = (tree, cls) => {
    const line = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-sec-reviewer-timeoutMs')[0];
    return line === undefined ? undefined : findAllByClass(line, cls)[0];
  };
  const tree = await expandCard(card.component, props);
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  const afterEdit = async (text) => {
    marker.props.onEdit(text);
    await tick();
    hookIndex = 0;
    return render(card.component, props);
  };
  // 清空 → 草稿读数占位、不变色（空不是非法）、生效值读数不变。
  const cleared = await afterEdit('');
  assert.equal(secSpan(cleared, 'dsafm_sec_draft').props.children, '草稿：—', '清空后草稿读数为占位');
  assert.equal(String(secSpan(cleared, 'dsafm_sec_draft').props.className).includes('dsafm_sec_invalid'), false, '空串占位不转错误色');
  assert.equal(secSpan(cleared, 'dsafm_sec_resolved').props.children, '生效：300 秒', '清空后生效值读数不变');
  // 非数字（12x）→ 草稿占位且转错误色，生效值读数仍在场（读数自绘在官方组件之外，不随 hint 被顶掉）。
  const bad = await afterEdit('12x');
  assert.equal(secSpan(bad, 'dsafm_sec_draft').props.children, '草稿：—', '非数字草稿读数为占位');
  assert.equal(String(secSpan(bad, 'dsafm_sec_draft').props.className).includes('dsafm_sec_invalid'), true, '非数字草稿 span 转错误色');
  assert.equal(secSpan(bad, 'dsafm_sec_resolved').props.children, '生效：300 秒', '非数字期间生效值读数仍在场');
  // 同口径校验：-1 与 1.5 与 12x 一样占位（有限、≥0、整数，缺一不可）。
  const negative = await afterEdit('-1');
  assert.equal(secSpan(negative, 'dsafm_sec_draft').props.children, '草稿：—', '-1 非法（<0）→占位');
  const fraction = await afterEdit('1.5');
  assert.equal(secSpan(fraction, 'dsafm_sec_draft').props.children, '草稿：—', '1.5 非法（非整数）→占位');
});

test('秒数读数与「恢复默认」／保存：clear 后按默认值换算、保存写毫秒', async () => {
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
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const secSpan = (tree, cls) => {
    const line = findAllNodes(tree, (node) => node.props?.id === 'approve-for-me-sec-reviewer-timeoutMs')[0];
    return line === undefined ? undefined : findAllByClass(line, cls)[0];
  };
  const tree = await expandCard(card.component, props);
  const marker = findAllNodes(tree, (node) => node.type === primitivesStub.SettingsValueField)
    .find((node) => node.props.id === 'approve-for-me-ctl-reviewer-timeoutMs');
  // 恢复默认走外壳复位按钮（官方组件不收 onReset，design §7.2.1）：定位 reviewer.timeoutMs 字段壳触发
  // dsafm_reset 的 onClick（与 fallback 字段同款模式）；控件显示组合层默认值 90000，草稿读数按该文本换算，
  // 生效值读数仍是快照生效值。
  const timeoutField = findAllByClass(tree, 'dsafm_field').find((field) => JSON.stringify(field).includes('"approve-for-me-ctl-reviewer-timeoutMs"'));
  assert.ok(timeoutField, 'reviewer.timeoutMs 字段壳应在场');
  findByClass(timeoutField, 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  const reset = render(card.component, props);
  assert.equal(secSpan(reset, 'dsafm_sec_draft').props.children, '草稿：90 秒', 'clear 后草稿读数按默认值 90000 换算');
  assert.equal(secSpan(reset, 'dsafm_sec_resolved').props.children, '生效：300 秒', 'clear 后生效值读数仍是快照生效值');
  assert.equal(env.writes.length, 0, '恢复默认只暂存，不写库');
  // 改 120000 → 保存：写入的是毫秒 120000（不是秒数 120）；保存后生效值读数随新快照变 120 秒。
  marker.props.onEdit('120000');
  await tick();
  hookIndex = 0;
  const staged = render(card.component, props);
  assert.equal(secSpan(staged, 'dsafm_sec_draft').props.children, '草稿：120 秒', '保存前草稿读数已换算');
  const save = findByClass(staged, 'dsafm_save');
  assert.equal(save.props.disabled, false, '有效改动保存可点');
  save.props.onClick();
  await tick();
  await tick();
  hookIndex = 0;
  const saved = render(card.component, props);
  const setOp = env.writes.find((op) => op.op === 'set' && op.path.join('.') === 'reviewer.timeoutMs');
  assert.equal(setOp?.value, 120000, '保存必须写毫秒 120000（换算只在显示层，秒数不得回写）');
  assert.equal(secSpan(saved, 'dsafm_sec_resolved').props.children, '生效：120 秒', '保存后生效值读数随新快照变 120 秒');
  assert.equal(secSpan(saved, 'dsafm_sec_draft').props.children, '草稿：120 秒', '保存成功后草稿读数回落到新生效值文本');
});

test('秒数读数只属毫秒字段：恰好四行，字节／令牌字段无读数', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => dicts.zh[key] ?? key, scope: env.scope, ...card.options.inject() };
  const tree = await expandCard(card.component, props);
  const secLines = findAllByClass(tree, 'dsafm_f_sec');
  assert.deepEqual(
    secLines.map((line) => line.props.id).sort(),
    [
      'approve-for-me-sec-concurrency-queueTimeoutMs',
      'approve-for-me-sec-human-timeoutMs',
      'approve-for-me-sec-reviewer-timeoutMs',
      'approve-for-me-sec-reviewer-toolTimeoutMs',
    ],
    '读数行恰好四个 ms 字段各一行（maxTokens／injectMaxBytes／字节字段不做换算）',
  );
  // 快照缺值时生效值读数走占位（不报错、不隐藏）。
  const resolvedSpans = findAllByClass(tree, 'dsafm_sec_resolved');
  assert.equal(resolvedSpans.length, 4, '四个 ms 字段各有生效值 span');
  for (const span of resolvedSpans) assert.equal(span.props.children, '生效：—', '快照缺值时生效值读数为占位');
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
  for (const key of ['seconds.resolved', 'seconds.draft', 'seconds.unit']) {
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
    assert.ok(zh.includes(code), `zh.${key} 应保留原码`);
    assert.ok(en.includes(code), `en.${key} 应保留原码`);
    assert.equal(zh.includes('含义未知'), false, `zh.${key} 不得是未知回落`);
    assert.equal(en.toLowerCase().includes('unknown meaning'), false, `en.${key} 不得是未知回落`);
    assert.notEqual(zh, en, `${key} 两语应为不同文案`);
  }
  // 审批卡三态两语言（design §7.4）：四键两语在场；排队态说明材料固定时点与固定前仍会
  // 影响判断，固定态说明后发消息不改判，未审查转人工说明没有进入模型审查，停止途径含
  // 卡片拒绝、宿主实际取消与双 Esc 抑制。
  for (const key of ['dock.notice.queued', 'dock.notice.fixed', 'dock.notice.unreviewed', 'dock.notice.stop']) {
    assert.ok(typeof dicts.zh[key] === 'string' && dicts.zh[key].length > 0, `zh 应有键 ${key}`);
    assert.ok(typeof dicts.en[key] === 'string' && dicts.en[key].length > 0, `en 应有键 ${key}`);
    assert.notEqual(dicts.zh[key], dicts.en[key], `${key} 两语应为不同文案`);
  }
  // 前瞻枚举成词（design §8.2）：quote-not-in-segment 当前不落记录面，落盘时不得走未知回落。
  for (const key of ['binding.quoteCheck.ok', 'binding.quoteCheck.quote-not-in-row', 'binding.quoteCheck.quote-not-in-segment']) {
    assert.ok(typeof dicts.zh[key] === 'string' && dicts.zh[key].length > 0, `zh 应有键 ${key}`);
    assert.ok(typeof dicts.en[key] === 'string' && dicts.en[key].length > 0, `en 应有键 ${key}`);
    assert.ok(dicts.zh[key].includes(key.split('.').pop()) && dicts.en[key].includes(key.split('.').pop()), `${key} 两语应保留原码`);
    assert.notEqual(dicts.zh[key], dicts.en[key], `${key} 两语应为不同文案`);
  }
  assert.ok(dicts.zh['dock.notice.queued'].includes('开始审查时固定'), '排队态说明应写材料固定时点（取得执行位、开始审查时）');
  assert.ok(dicts.zh['dock.notice.queued'].includes('仍会影响本次判断'), '排队态应说明固定前的消息、更正或撤销仍影响判断');
  assert.ok(dicts.zh['dock.notice.queued'].includes('不是紧急停止'), '排队态应说明排队发送不是紧急停止');
  assert.ok(dicts.zh['dock.notice.fixed'].includes('不改变本次自动判断'), '固定态应说明后发消息、更正或撤销不改判');
  assert.ok(dicts.zh['dock.notice.unreviewed'].includes('未进入模型审查'), '未审查转人工应说明没有进入模型审查');
  assert.ok(dicts.zh['dock.notice.unreviewed'].includes('未固定审查材料'), '未审查转人工应说明未固定审查材料');
  assert.ok(dicts.zh['dock.notice.stop'].includes('双 Esc'), '停止途径应写双 Esc 被抑制');
  assert.ok(dicts.zh['dock.notice.stop'].includes('拒绝'), '停止途径应列卡片「拒绝」入口');
  assert.ok(dicts.en['dock.notice.queued'].includes('review starts'), 'en 排队态说明固定时点');
  assert.ok(dicts.en['dock.notice.unreviewed'].includes('model review'), 'en 未审查转人工写 model review');
  assert.ok(dicts.en['dock.notice.stop'].includes('Double-Esc'), 'en 停止途径写双 Esc 抑制');
  assert.ok(dicts.en['dock.notice.stop'].includes('Reject'), 'en 停止途径列卡片 Reject 入口');
  // D3 两层口径（design §7.4.1 转录裁剪）：单条裁剪与汇总淘汰分述——可信块不是单条裁剪的
  // 例外（可信事件逐条过 maxEntryBytes，再按 trustedMaxBytes 整条淘汰最旧），且被裁原文须
  // 读取补齐完整后才可登记为依据；「可信块例外」旧句不得回归。
  for (const [lang, clipped, dropped, readback] of [
    ['zh', '中段以省略标记替代', '从最旧整条淘汰', '继续读取补齐完整后才可登记'],
    ['en', 'omission marker', 'dropped whole', 'read the full text'],
  ]) {
    const help = dicts[lang]['help.context.maxEntryBytes'];
    assert.ok(help.includes(clipped), `${lang}：单条裁剪口径在场`);
    assert.ok(help.includes(dropped), `${lang}：汇总淘汰口径（整条淘汰最旧）在场`);
    assert.ok(help.includes(readback), `${lang}：被裁原文补齐后才可登记为依据`);
  }
  assert.ok(!dicts.zh['help.context.maxEntryBytes'].includes('可信块例外'), 'zh：旧「可信块例外」句退役');
  assert.ok(!dicts.en['help.context.maxEntryBytes'].includes('the trusted block is different'), 'en：旧例外句退役');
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
  // 官方规格落点：34px 输入、说明按钮 24×24 最小命中区（文字按钮，内容可撑大）、保存按钮实心与置灰透明度。
  assert.ok(SOURCE.includes('height:34px'), '输入应取官方 34px 规格');
  assert.ok(SOURCE.includes('min-width:24px;min-height:24px'), '说明按钮应为 24×24 最小命中区（design §7.2.1）');
  assert.ok(SOURCE.includes('.dsafm_save:disabled{opacity:.4'), '保存置灰应为官方 opacity .4');
  // 说明按钮（§10.2）：文字按钮继承字体、次级标签色，悬停/展开与聚焦可见（双主题走语义别名）。
  const helpBtnRule = /\.dsafm_helpbtn\{[^}]*\}/u.exec(SOURCE)?.[0] ?? '';
  assert.ok(helpBtnRule.length > 0, '应有 .dsafm_helpbtn 规则');
  assert.equal(/min-width:24px;min-height:24px/.test(helpBtnRule), true, '命中区 24×24');
  assert.equal(helpBtnRule.includes('color:var(--dsw-alias-label-secondary)'), true, '静息态用次级标签色');
  assert.equal(helpBtnRule.includes('font-family:inherit;font-size:12px'), true, '文字随表单字体');
  assert.ok(SOURCE.includes(".dsafm_helpbtn:hover,.dsafm_helpbtn[aria-expanded='true']{color:var(--dsw-alias-label-primary)}"), '悬停/展开转主标签色');
  assert.ok(SOURCE.includes('.dsafm_helpbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)'), '键盘聚焦轮廓用品牌色');
  // 数字字段承载规则（design §7.2.1）：归零官方根内边距＋收起空标签行两条 numhost 规则在场；
  // 旧分隔线选择器组与 .dsafm_f_help 规则零命中；字段间分隔线回归统一 .dsafm_field + .dsafm_field。
  assert.ok(SOURCE.includes('.dsafm_numhost > div{padding:0}'), 'numhost 承载规则一：官方根内边距归零');
  assert.ok(SOURCE.includes('.dsafm_numhost > div > div:first-child{display:none}'), 'numhost 承载规则二：收起官方空标签行');
  assert.equal(SOURCE.includes('.dsafm_f_sec + div:not(.dsafm_field)'), false, '旧分隔线选择器一应零命中');
  assert.equal(SOURCE.includes('.dsafm_f_help + div:not(.dsafm_field)'), false, '旧分隔线选择器二应零命中');
  assert.equal(SOURCE.includes('dsafm_f_help'), false, '退役类 dsafm_f_help 应零命中');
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

test('近似行：legacyRow 开启时等 uiConversation 并注册定义；缺字段按关处理', async () => {
  resetHooks();
  const client = loadClient();
  const registered = [];
  const events = { register: (definition) => { registered.push(definition); return () => {}; } };
  const zhMap = {
    'legacy.row': '【自动审批】{tool} · {decision} · 耗时 {duration}',
    'legacy.outcome.allowed-once': '放行',
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true, legacyRow: true } } };
      }
      return { ok: true, value: {} };
    },
  });
  env.ctx.get = (name) => (name === 'uiConversation' ? { events } : undefined);
  env.ctx.locale.bind = () => (key) => zhMap[key] ?? key;
  client.apply(env.ctx);
  await tick();
  await tick();
  assert.equal(registered.length, 1, '应注册一次定义');
  const definition = registered[0];
  assert.equal(definition.target, 'trajectory');
  assert.equal(definition.kind, 'approve-for-me-approval-row');

  // 匹配 approval/asked + approval/decided（同 id 配对），其它事件不认。
  const asked = { type: 'approval/asked', seq: 5, time: 1_000, data: { id: 'u1', toolName: 'pwsh' } };
  const decided = { type: 'approval/decided', seq: 6, time: 21_300, data: { id: 'u1', outcome: 'allowed-once' } };
  assert.deepEqual(definition.match(asked), { id: 'approval:u1', role: 'start' });
  assert.deepEqual(definition.match(decided), { id: 'approval:u1', role: 'update' });
  assert.equal(definition.match({ type: 'user/message', seq: 7, data: {} }), null);
  assert.equal(definition.match({ type: 'approval/decided', seq: 8, time: 9, data: { id: '' } }), null, '无 id 的事件不认');

  // 收尾后才成行：文案含工具名、判定与耗时；节点是 context 形状、target=trajectory。
  const midState = definition.start({}, { event: asked });
  assert.equal(definition.buildViewNode({ state: midState }), null, '只有 asked 没有 decided 时不成行');
  const state = definition.update({ state: midState }, { event: decided });
  const context = { key: 'k', kind: definition.kind, id: 'approval:u1', state, start: { event: asked, location: { kind: 'unresolved' } } };
  const node = definition.buildViewNode(context);
  assert.equal(node.target, 'trajectory');
  assert.equal(node.data.node.kind, 'context');
  assert.equal(node.anchorSeq, 5);
  assert.equal(node.data.node.source.plugin, 'dsh-approve-for-me');
  assert.equal(node.data.node.content[0].text, '【自动审批】pwsh · 放行 · 耗时 20.3 s');

  // 缺 legacyRow 字段（host 还没补上）按关处理：不注册、不轮询。
  const off = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') return { ok: true, value: { trace: { capture: 'summary', ownView: true, turnSummary: true } } };
      return { ok: true, value: {} };
    },
  });
  const offRegistered = [];
  off.ctx.get = () => ({ events: { register: (definition2) => { offRegistered.push(definition2); return () => {}; } } });
  client.apply(off.ctx);
  await tick();
  await tick();
  assert.equal(offRegistered.length, 0, 'legacyRow 非 true 时不得注册');

  // RPC 失败也只是不注册，不抛错。
  const failing = makeCtx({ probeOk: false });
  client.apply(failing.ctx);
  await tick();
  assert.equal(registered.length, 1, '失败路径不新增注册');
});

test('接管审批卡 §7.4.1：原因原文映射到显示类别，前缀不显示，deny 理由按原文', async () => {
  resetHooks();
  const client = loadClient();
  const dict = {
    'cardstate.waiting': '等待你决定',
    'cardstate.waiting.deny': '自动审查结论为拒绝：{reason}',
    'cardstate.waiting.timeout': '自动审查超时，未取得有效结论',
    'cardstate.waiting.error': '自动审查未取得有效结论：{reason}',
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
  for (const [reason, expected] of mapped) {
    const text = await renderEntry(make('error', reason));
    assert.ok(text.includes(expected), `${reason} 应显示为 ${expected}`);
    assert.ok(!text.includes('审查未执行：'), `${reason} 不应把固定前缀带进界面`);
    assert.ok(!text.includes('review not run: '), `${reason} 不应把英文前缀带进界面`);
    assert.ok(!text.includes('attempt '), `${reason} 不应把重试前缀带进界面`);
  }
  // 原值为空：省去整个括号单元，不留悬空括号。
  const emptyReason = await renderEntry(make('error', ''));
  assert.match(emptyReason, /自动审查未取得有效结论：其他通道故障/);
  assert.ok(!emptyReason.includes('其他通道故障（）'), '空原值不得渲染空括号');
  // 英文界面：同一类别用英文键值（design §7.4.1 组成规则 5）。
  resetHooks();
  const enEnv = makeCtx({ currentSession: 's1', call: async () => ({ ok: true, value: { entries: [make('error', 'model unavailable')] } }) });
  client.apply(enEnv.ctx);
  const enDock = enEnv.registrations.find((item) => item.options.name === 'conversation.input.dock');
  const enDict = enEnv.dictionaries[0].dicts.en;
  const enText = JSON.stringify(await renderDock(enDock, { sessionId: 's1', t: (key) => enDict[key] ?? key, ...enDock.options.inject() }));
  assert.match(enText, /Reviewer model unavailable \(model unavailable\)/, '英文界面显示英文类别单元');
  assert.ok(!enText.includes('审查模型不可用'), '英文界面不得混入中文类别名');
  // deny 的模型理由按原文显示，不套类别。
  const denyReason = await renderEntry(make('deny', 'boom'));
  assert.match(denyReason, /自动审查结论为拒绝：boom/);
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
  assert.match(text, /Waiting for your decision/, '强制英文档时卡片状态句为英文');
  assert.match(text, /Reviewer model unavailable \(model unavailable\)/, '强制英文档时类别为英文');
  assert.ok(!text.includes('等待你决定'), '强制英文档不得混入中文卡片文案');
});

test('审查视图 §7.4.1：记录理由先排除再归类，排除项按原文显示', async () => {
  resetHooks();
  const client = loadClient();
  const base = {
    approvalId: 'apX', callId: 'call_X', toolName: 'pwsh', origin: 'main', escalation: null,
    startedAt: 1_700_000_030_000, endedAt: 1_700_000_030_500, queueMs: 0, reviewMs: 500, humanWaitMs: null,
    model: 'zai/glm-5.3', effort: 'low', risk: 'high', auth: 'low', subject: 'npm run build', truncated: false,
  };
  const renderRow = async (row, detailExtra = {}) => {
    resetHooks();
    const detail = { ...row, ...detailExtra };
    const env = makeCtx({
      currentSession: 's1',
      call: async (endpoint) => {
        if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: [row], readFailed: false } };
        if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: detail } };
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
    const listTree = render(view.component, props);
    const head = findAllByClass(listTree, 'dsafm_review_head')[0];
    head.props.onClick();
    hookIndex = 0;
    render(view.component, props);
    await tick();
    await tick();
    hookIndex = 0;
    return JSON.stringify(render(view.component, props));
  };
  // 通道故障行：按显示类别呈现，前缀不显示。
  const channel = await renderRow(
    { ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'model unavailable' },
    { degraded: 'all' },
  );
  assert.match(channel, /审查模型不可用（model unavailable）/);
  // 结算记录 source='error' 且原文为异常文本：未命中也套「其他通道故障」。
  const other = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'error', reason: 'boom' });
  assert.match(other, /其他通道故障（boom）/);
  // task-error 一类同前缀原因：剥前缀后未命中，同样套「其他通道故障」。
  const taskError = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'llm', reason: '审查未执行：task-error: exploded' });
  assert.match(taskError, /其他通道故障（task-error: exploded）/);
  assert.ok(!taskError.includes('审查未执行：'));
  // 排除项：deny 理由按原文。
  const deny = await renderRow({ ...base, decision: 'deny', outcome: 'rejected', source: 'llm', reason: 'boom' });
  assert.match(deny, /理由[\s\S]*boom/);
  assert.ok(!deny.includes('其他通道故障'), 'deny 理由不得被归类');
  // 排除项：superseded 的审查记录按原文。
  const superseded = await renderRow(
    { ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'boom' },
    { degraded: 'superseded' },
  );
  assert.ok(!superseded.includes('其他通道故障'), 'superseded 记录不得被归类');
  // 排除项：规则与硬性拦截的说明按原文。
  const rule = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'rule', reason: '命中规则：rm -rf' });
  assert.ok(!rule.includes('其他通道故障'), '规则理由不得被归类');
  const hard = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'hard', reason: '硬性危险指令' });
  assert.ok(!hard.includes('其他通道故障'), '硬性拦截理由不得被归类');
  // 排除项：装配环节超时按原文。
  const assembly = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'timeout', stage: 'assembly', reason: '装配超时：配置读取未完成' });
  assert.ok(!assembly.includes('其他通道故障'), '装配超时理由不得被归类');
  // 审查超时（review timeout）按类别显示。
  const reviewTimeout = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'timeout', stage: 'review', reason: 'review timeout' });
  assert.match(reviewTimeout, /审查超时（review timeout）/);
  // 其余通道故障类别逐项（design §7.4.1 类别清单）。
  const queueOverflow = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'llm', reason: '审查未执行：queue-overflow' }, { degraded: 'queue-overflow' });
  assert.match(queueOverflow, /队列已满（queue-overflow）/);
  assert.ok(!queueOverflow.includes('审查未执行：'), '队列已满行不得显示固定前缀');
  const queueTimeout = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'timeout', stage: 'queue', reason: '审查未执行：queue-timeout' });
  assert.match(queueTimeout, /排队超时（queue-timeout）/);
  const breaker = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: '审查未执行：breaker-open（冷却中，拒绝密集或故障密集）' }, { degraded: 'breaker-open' });
  assert.match(breaker, /冷却中未执行（breaker-open）/);
  assert.ok(!breaker.includes('breaker-open（冷却中'), '冷却行不得原样显示英文标记前后缀');
  const emptyOutput = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'empty payload' }, { degraded: 'output-empty' });
  assert.match(emptyOutput, /空输出（output-empty）/);
  const truncated = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'output truncated' }, { degraded: 'output-truncated' });
  assert.match(truncated, /输出截断（output-truncated）/);
  const notJson = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'not valid JSON' });
  assert.match(notJson, /输出无有效结论（not valid JSON）/);
  const invalidOutcome = await renderRow({ ...base, decision: 'error', outcome: 'rejected', source: 'llm', reason: 'invalid outcome: deny' });
  assert.match(invalidOutcome, /输出无有效结论（invalid outcome: deny）/);
  // 装配环节另两样本：装配超时与装配环节计时回调抛错均按原文。
  const assemblyZero = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'timeout', stage: 'assembly', reason: '审查时限为零，立即超时（不开始尝试）' });
  assert.match(assemblyZero, /审查时限为零，立即超时（不开始尝试）/);
  assert.ok(!assemblyZero.includes('其他通道故障'), '零时限装配理由不得被归类');
  const assemblyTimer = await renderRow({ ...base, decision: null, outcome: 'rejected', source: 'timeout', stage: 'assembly', reason: '计时回调抛错（assembly）：boom' });
  assert.match(assemblyTimer, /计时回调抛错（assembly）：boom/);
  assert.ok(!assemblyTimer.includes('其他通道故障'), '装配计时回调抛错不得被归类');
  // 排除项优先于固定标记匹配：拒绝理由即使恰为固定标记也按原文。
  const denyMarker = await renderRow({ ...base, decision: 'deny', outcome: 'rejected', source: 'llm', reason: 'model unavailable' });
  assert.match(denyMarker, /model unavailable/);
  assert.ok(!denyMarker.includes('审查模型不可用'), 'deny 理由恰为固定标记时也不得套类别');
  // 协议回落值：显示中文改写，不出现英文句。
  const defaulted = await renderRow({ ...base, decision: 'deny', outcome: 'rejected', source: 'llm', reason: DEFAULT_RATIONALE });
  assert.match(defaulted, /审查器未提供理由/);
  assert.ok(!defaulted.includes('No rationale provided by the reviewer.'));
});

test('触发器样式 §7.3.2：两段规则在场、固定宽度上限与旧类名零残留', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('.dsafm_seat_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '缺模型段规则');
  assert.ok(source.includes('.dsafm_seat_effort{flex:none;white-space:nowrap}'), '缺档位段规则');
  assert.ok(source.includes('.dsafm_seat_pending{flex:0 1 auto;min-width:0;font-size:11px;color:#92400e;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '待生效提示段缺收缩规则或既有属性');
  assert.ok(source.includes('.dsafm_badge{flex:none;font-size:11px;color:#92400e;margin-left:6px}'), '失败徽标缺 flex:none、字号或间距');
  assert.ok(source.includes('.dsafm_seatwrap>*{min-width:0;max-width:100%}'), '分置提示包裹层的直接子元素缺收缩规则');
  const WARNLINE_AVOID_RULE = '.dsafm_seatwrap .dsafm_warnline{margin-left:78px}';
  assert.ok(source.includes('"' + WARNLINE_AVOID_RULE + '"'), '避让规则缺定稿形态（design §7.3.2 避让条，全视口恒定——不设窄幅媒体门槛）');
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
  // 误伤，登记为边界）；③包裹层 padding/宽度改动不在本断言职责内（如 N8 形态）。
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
  assert.ok(source.includes('.dsafm_seatwrap{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0}'), '分置提示包裹层缺定稿规则（纵向排列与可收缩）');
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

test('冷却徽标：接管会话输入区挂载；轮询 open 显示剩余秒数、未冷却与读不到都不显示', async () => {
  resetHooks();
  const client = loadClient();
  let breakerOpen = true;
  const clearCalls = [];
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
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/breakerState') {
        return { ok: true, value: { open: breakerOpen, openedAt: breakerOpen ? 1 : null, cooldownMs: 600000, remainingMs: breakerOpen ? 23400 : 0 } };
      }
      if (endpoint === 'approveForMe/clearBreaker') {
        clearCalls.push(endpoint);
        return { ok: true };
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
  // 挂点在位：模型控件与徽标同一渲染树（dsafm_breakrow 包裹；徽标自身未冷却时渲染 null）。
  const breakrow = findByClass(tree, 'dsafm_breakrow');
  assert.ok(breakrow, '输入区座位旁应有徽标挂点行');
  const badge = badgeElementOf(tree);
  assert.ok(typeof badge?.type === 'function', '徽标组件元素应在挂点行第二位');
  // 直调徽标组件（stub 不自动执行函数组件）：轮询一轮后显示。
  hookIndex = 0;
  badge.type(badge.props);
  await tick();
  hookIndex = 0;
  let chip = badge.type(badge.props);
  assert.equal(chip?.props.className, 'dsafm_breaker', '冷却在场显示徽标胶囊');
  assert.equal(chip?.props.role, 'status');
  const clearButton = chip.props.children.find((child) => child?.props?.className === 'dsafm_breaker_clear');
  assert.ok(clearButton, '徽标内应有「立即解除」按钮');
  // 剩余秒数按服务端 remainingMs 换算（ceil）；秒数段独立成层（flex:none）——en 文案秒数在
  // 句尾，若与首段同层省略会在窄挂点被截掉（需求 H5「显示剩余自动解除时间」）。
  const labelSpan = chip.props.children.find((child) => child?.props?.className === 'dsafm_breaker_label');
  const secsSpan = chip.props.children.find((child) => child?.props?.className === 'dsafm_breaker_secs');
  assert.equal(`${labelSpan.props.children} ${secsSpan.props.children}`, '审查冷却中，约 24 秒后自动恢复', '剩余秒数＝ceil(23400/1000)，不用本地毫秒倒数');
  // 解除直调不二次确认；成功后徽标随下一次状态刷新隐藏（先让轮询决议，再读渲染）。
  clearButton.props.onClick();
  await tick();
  assert.deepEqual(clearCalls, ['approveForMe/clearBreaker'], '点击即调 clearBreaker RPC');
  breakerOpen = false;
  hookIndex = 0;
  badge.type(badge.props);
  await tick();
  hookIndex = 0;
  assert.equal(badge.type(badge.props), null, '解除后（状态翻转）徽标不显示');
});

test('冷却徽标：RPC 失败与未冷却形状一律不显示；解除失败亮提示、冷却显示不变', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '',
            globalDefault: 'zai/glm-5.3', globalEffort: '', modelIssues: [], effective: 'zai/glm-5.3',
            effectiveEffort: '', layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/breakerState') {
        // 旧宿主无此端点／读取失败形状：ok:false——按「读不到不显示」处理。
        return { ok: false };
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
  const breakrow = findByClass(tree, 'dsafm_breakrow');
  assert.ok(breakrow, '挂点行恒在（读不到时徽标自身渲染 null）');
  const badge = badgeElementOf(tree);
  hookIndex = 0;
  badge.type(badge.props);
  await tick();
  hookIndex = 0;
  assert.equal(badge.type(badge.props), null, 'breakerState 失败（ok:false）不显示徽标');

  // 解除失败形态：冷却在场 + clearBreaker 报失败 → 失败提示在场、胶囊照常显示（冷却状态显示不变）。
  resetHooks();
  const env2 = makeCtx({
    currentSession: 's1',
    call: async (endpoint) => {
      if (endpoint === 'approveForMe/getState') {
        return {
          ok: true,
          value: {
            found: true, active: true, preset: 'auto-approve', sessionModel: null, sessionEffort: '',
            globalDefault: 'zai/glm-5.3', globalEffort: '', modelIssues: [], effective: 'zai/glm-5.3',
            effectiveEffort: '', layer: 'global',
          },
        };
      }
      if (endpoint === 'approveForMe/modelCatalog') {
        return { ok: true, value: { providers: [{ id: 'zai', models: [{ id: 'glm-5.3' }] }] } };
      }
      if (endpoint === 'approveForMe/breakerState') {
        return { ok: true, value: { open: true, openedAt: 1, cooldownMs: 600000, remainingMs: 590000 } };
      }
      if (endpoint === 'approveForMe/clearBreaker') {
        return { ok: false };
      }
      return { ok: true, value: { efforts: [{ id: 'low' }] } };
    },
  });
  client.apply(env2.ctx);
  const dropdown2 = env2.registrations.find((entry) => entry.options.name === 'conversation.input.left');
  const props2 = { t: (key) => key, ...dropdown2.options.inject() };
  render(dropdown2.component, props2);
  await tick();
  await tick();
  hookIndex = 0;
  const tree2 = render(dropdown2.component, props2);
  const badge2 = badgeElementOf(tree2);
  hookIndex = 0;
  badge2.type(badge2.props);
  await tick();
  hookIndex = 0;
  const chip = badge2.type(badge2.props);
  assert.ok(chip, '前置：冷却在场徽标显示');
  chip.props.children.find((child) => child?.props?.className === 'dsafm_breaker_clear').props.onClick();
  await tick();
  hookIndex = 0;
  const afterClear = badge2.type(badge2.props);
  assert.equal(afterClear?.props.className, 'dsafm_breaker', '解除失败徽标仍显示（冷却状态不变）');
  assert.ok(
    afterClear.props.children.some((child) => child?.props?.className === 'dsafm_breaker_err' && child.props.children === 'breaker.clearFailed'),
    '解除失败应有失败提示',
  );
});

// ── 并发与排队设置（需求增补 H6／design §12.4） ───────────────────────────────

/** 展开设置卡后取并发区字段行索引（按字段壳内包含的键名定位）。 */
function fieldIndexOf(tree, marker) {
  return findAllByClass(tree, 'dsafm_field').findIndex((field) => JSON.stringify(field).includes(marker));
}

/** 模型并发映射表的字段壳（行编辑全部限定在其内，避免误中父模型映射的同名按钮）。 */
function concFieldOf(node) {
  return findAllByClass(node, 'dsafm_field').find((field) => JSON.stringify(field).includes('card.field.concurrencyModels'));
}

test('并发设置：五项控件在场且位于父模型映射之后、可信上下文五键与高级字段之前（design §7.2 字段顺序）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx();
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 五项控件 id 与控件形态：四数字走官方 SettingsValueField、开关走下拉（首屏测试已对 26/8 计数，
  // 此处核对 id 与顺序）。
  for (const path of ['concurrency-max', 'concurrency-perSession', 'concurrency-queueMax', 'concurrency-queueTimeoutMs', 'concurrency-queueCountsTowardReview']) {
    assert.ok(JSON.stringify(tree).includes(`approve-for-me-ctl-${path}`), `控件 id approve-for-me-ctl-${path} 应在场`);
  }
  const mapIndex = fieldIndexOf(tree, 'card.field.parentModelRules');
  const concurrencyIndex = fieldIndexOf(tree, 'card.field.concurrencyModels');
  const firstAdvanced = fieldIndexOf(tree, 'field.language.ui');
  assert.ok(mapIndex >= 0 && concurrencyIndex >= 0 && firstAdvanced >= 0, '三处定位标记都应在场');
  assert.ok(mapIndex < concurrencyIndex, '模型并发映射表应排在父模型映射之后');
  assert.ok(concurrencyIndex < firstAdvanced, '并发区应排在高级字段之前');
  // 简单字段紧随映射表：concurrency.max 的字段壳在映射表之后、在下一个高级字段之前。
  const simpleMax = fieldIndexOf(tree, 'field.concurrency.max');
  assert.ok(concurrencyIndex < simpleMax && simpleMax < firstAdvanced, '并发五项简单字段随映射表之后成区');
});

test('模型并发映射表：行编辑与保存计划（set 全量／无改动置灰／未选模型行不入计划）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { concurrency: { models: [{ model: 'zai/glm-5.3', max: 2 }] } },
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
  const maxInput = row.props.children[1];
  assert.equal(maxInput.props.value, '2', '上限以文本承载种子值');

  // 加一行：从目录选模型 + 填上限 → 保存落 set 全量（两行）。
  findByClass(concFieldOf(tree), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let rows = findAllByClass(current, 'dsafm_cmap_row');
  assert.equal(rows.length, 2, '加行后两行');
  const modelSelect = rows[1].props.children[0];
  assert.equal(modelSelect.type, 'select', '未进自定义形态时模型列是目录下拉');
  modelSelect.props.onChange({ target: { value: 'zai/glm-5.3-air' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  rows = findAllByClass(current, 'dsafm_cmap_row');
  rows[1].props.children[1].props.onChange({ target: { value: '3' } });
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
      { model: 'zai/glm-5.3', max: 2 },
      { model: 'zai/glm-5.3-air', max: 3 },
    ],
    'set 写入全量行（修剪后的持久化形状）',
  );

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

test('模型并发映射表：行级校验阻止保存——路由不可解析、上限非法、路由判重', async () => {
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
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  // 行一：目录选 zai/glm-5.3、上限留空 → badMax。
  findByClass(concFieldOf(tree), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  let rows = findAllByClass(current, 'dsafm_cmap_row');
  rows[0].props.children[0].props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.cmap.badMax'), '已选模型上限留空应提示非法');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '非法草稿禁止保存');
  // 补上限 → 合法；再加行二选同一模型 → 判重提示、保存置灰。
  hookIndex = 0;
  current = render(card.component, props);
  findAllByClass(current, 'dsafm_cmap_row')[0].props.children[1].props.onChange({ target: { value: '1' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(concFieldOf(current), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0].props.onChange({ target: { value: 'zai/glm-5.3' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.cmap.duplicate'), '同路由两行应提示判重');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '判重草稿禁止保存');
  // 行二切自定义输入并键入无斜杠路由 → badRoute；改成内斜杠完整路由 → 合法、可保存。
  hookIndex = 0;
  const withDup = render(card.component, props);
  const customSwitch = findAllByClass(withDup, 'dsafm_cmap_row')[1].props.children[0];
  customSwitch.props.onChange({ target: { value: '__custom__' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const customCell = findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0];
  assert.equal(customCell.type, 'div', '自定义形态单元格是堆叠容器（文本框＋返回按钮）');
  const textInput = customCell.props.children.find((child) => child?.type === 'input');
  assert.ok(textInput, '自定义形态内应有文本输入');
  textInput.props.onChange({ target: { value: 'no-slash' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.cmap.badRoute'), '无斜杠路由应提示不可解析');
  hookIndex = 0;
  current = render(card.component, props);
  const customCellNow = findAllByClass(current, 'dsafm_cmap_row')[1].props.children[0];
  customCellNow.props.children.find((child) => child?.type === 'input').props.onChange({ target: { value: 'openrouter/a/b' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findAllByClass(current, 'dsafm_cmap_row')[1].props.children[1].props.onChange({ target: { value: '5' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.doesNotMatch(JSON.stringify(current), /card\.cmap\.(badRoute|badMax|duplicate)/u, '修正后行级错误清空');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '合法草稿恢复保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 1);
  assert.deepEqual(
    ops[0].value,
    [
      { model: 'zai/glm-5.3', max: 1 },
      { model: 'openrouter/a/b', max: 5 },
    ],
    '内斜杠路由整段保留（模型 id 含斜杠）',
  );
});

test('模型并发映射表：恢复默认暂存整表 clear、工作副本回种子；删除行同样走保存计划', async () => {
  resetHooks();
  const client = loadClient();
  const makeEnv = () =>
    makeCtx({
      snapshot: {
        status: 'ready',
        value: { concurrency: { models: [{ model: 'zai/glm-5.3', max: 4 }] } },
        base: { concurrency: { models: [{ model: 'zai/glm-5.3', max: 2 }] } },
        user: { concurrency: { models: [{ model: 'zai/glm-5.3', max: 4 }] } },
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
  assert.equal(findAllByClass(tree, 'dsafm_cmap_row')[0].props.children[1].props.value, '4', '显示组合层种子（用户层覆盖）');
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
  assert.equal(findAllByClass(after, 'dsafm_cmap_row')[0].props.children[1].props.value, '2', 'clear 后回落组合层默认行');
  assert.equal(findByClass(after, 'dsafm_save').props.disabled, false, 'clear 是有效改动');
  findByClass(after, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'concurrency.models');
  assert.equal(ops.length, 1, '保存恰一条写入');
  assert.equal(ops[0].op, 'unset', 'clear 暂存保存落 unset（回到跟随默认）');
});

test('取证与授权新键：跨轮授权开启常驻风险提示、旧补取零值常驻覆盖提示（design §7.2.1/§6.1）', async () => {
  resetHooks();
  const client = loadClient();
  // 快照生效值开启跨轮授权 → 常驻醒目行；用户层写有旧补取零值 → 历史工具字段常驻覆盖提示。
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { authorization: { allowCrossTurn: true } },
      base: {},
      user: { authorization: { allowCrossTurn: true }, context: { backfillMaxCalls: 0 } },
      revision: 1,
      writable: true,
    },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const serialized = JSON.stringify(tree);
  assert.ok(serialized.includes('auth.warnOn'), '跨轮授权生效值为开时应常驻醒目风险提示');
  assert.ok(serialized.includes('evidence.history.legacyBlocked'), '用户层旧补取零值应在历史工具字段常驻提示');
  assert.ok(findAllByClass(tree, 'dsafm_f_warn').length >= 2, '两条常驻醒目行经 dsafm_f_warn 渲染');
  // 控件形态：两个布尔走下拉（未设置/开/关），保存才写库。
  const historyField = findAllByClass(tree, 'dsafm_field').find((field) => JSON.stringify(field).includes('field.evidence.history.enabled'));
  const historyControl = findAllByClass(historyField, 'dsafm_input').find((node) => node.type === 'select');
  assert.equal(historyControl?.type, 'select', '历史工具开关是下拉');

  // 关闭态（未设置）不渲染两条常驻行。
  resetHooks();
  const envOff = makeCtx({
    snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(envOff.ctx);
  const cardOff = envOff.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const propsOff = { t: (key) => key, scope: envOff.scope, rpcCall: envOff.rpcCall };
  const treeOff = await expandCard(cardOff.component, propsOff);
  assert.equal(findAllByClass(treeOff, 'dsafm_f_warn').length, 0, '默认态无常驻醒目行');
});

test('历史关闭常驻提示分键：上下文条数旧零值提示 contextBlocked，旧补取零值仍提示 legacyBlocked（design §7.2.1）', async () => {
  resetHooks();
  const client = loadClient();
  // 上下文条数旧零值（trustedMaxEntries／maxEntries）与旧补取旧零值是两类关闭来源：
  // 提示文案分键，不得把上下文条数零值误报成「旧补取配置」覆盖。
  const treeOf = async (userContext) => {
    // 逐场景重置钩子存储：替身的钩子槽跨挂载存活，上一场景的快照槽会串味到下一场景。
    resetHooks();
    const env = makeCtx({
      snapshot: { status: 'ready', value: {}, base: {}, user: { context: userContext }, revision: 1, writable: true },
      call: async () => ({ ok: true, value: {} }),
    });
    client.apply(env.ctx);
    const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
    const tree = await expandCard(card.component, { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall });
    return JSON.stringify(tree);
  };
  const trusted = await treeOf({ trustedMaxEntries: 0 });
  assert.ok(trusted.includes('evidence.history.contextBlocked'), '可信条数旧零值提示 contextBlocked');
  assert.ok(!trusted.includes('evidence.history.legacyBlocked'), '可信条数旧零值不得误报为旧补取覆盖');
  const entries = await treeOf({ maxEntries: 0 });
  assert.ok(entries.includes('evidence.history.contextBlocked'), '执行条数旧零值同样提示 contextBlocked');
  assert.ok(!entries.includes('evidence.history.legacyBlocked'), '执行条数旧零值不得误报为旧补取覆盖');
  const backfill = await treeOf({ backfillMaxScanEvents: 0 });
  assert.ok(backfill.includes('evidence.history.legacyBlocked'), '旧补取零值仍提示 legacyBlocked');
  assert.ok(!backfill.includes('evidence.history.contextBlocked'), '旧补取零值不提示 contextBlocked');
});

test('额外取证目录行表：一目录一控件编辑与行级校验（design §7.2/§6.1）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: { status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  findByClass(edirFieldOf(tree), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  const rowsNow = () => findAllByClass(current, 'dsafm_edir_row');
  // 行结构（一目录一控件）：工作区输入 → 目录子控件列（每目录一个输入＋删除键＋行尾「添加目录」）→ 删行。
  const partsOf = (row) => ({
    workspaceInput: row.props.children[0],
    dirsColumn: row.props.children[1],
    removeRow: row.props.children[2],
  });
  const dirInputsOf = (row) => findAllByClass(partsOf(row).dirsColumn, 'dsafm_edir_dir').map((entry) => findByClass(entry, 'dsafm_input'));
  const dirRemovesOf = (row) => findAllByClass(partsOf(row).dirsColumn, 'dsafm_edir_dir').map((entry) => findByClass(entry, 'dsafm_map_del'));
  const addDirOf = (row) => findByClass(partsOf(row).dirsColumn, 'dsafm_edir_adddir');
  assert.equal(rowsNow().length, 1, '加行后一行');
  assert.equal(dirInputsOf(rowsNow()[0]).length, 0, '新行目录列为空（无子控件）');
  assert.equal(addDirOf(rowsNow()[0]).props.children, 'card.edir.addDirectory', '行尾提供「添加目录」');
  assert.ok(JSON.stringify(current).includes('card.edir.incomplete'), '空工作区行有「保存时不保留」说明');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '空行不构成新改动');
  // 工作区在场、目录列空 → badDirectories。
  partsOf(rowsNow()[0]).workspaceInput.props.onChange({ target: { value: 'D:\\ws' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.edir.badDirectories'), '已填工作区目录缺失应提示非法');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '目录缺失禁止保存');
  // 「添加目录」追加空白子控件：空白子控件不入保存计划，目录列全空白仍判非法。
  addDirOf(rowsNow()[0]).props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(dirInputsOf(rowsNow()[0]).length, 1, '添加目录后一个空白子控件');
  assert.equal(dirInputsOf(rowsNow()[0])[0].props.value, '', '空白子控件文本为空');
  assert.equal(dirInputsOf(rowsNow()[0])[0].props['aria-label'], 'card.edir.directoryAria', '目录子控件专用无障碍名');
  assert.ok(JSON.stringify(current).includes('card.edir.badDirectories'), '目录列全空白仍提示非法（工作区已填须至少一条非空目录）');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '全空白目录仍禁保存');
  // 相对路径目录 → badDirectories。
  dirInputsOf(rowsNow()[0])[0].props.onChange({ target: { value: 'relative/dir' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.edir.badDirectories'), '相对路径应提示非法');
  // 两条合法目录 → 合法、可保存。
  dirInputsOf(rowsNow()[0])[0].props.onChange({ target: { value: 'D:\\取证' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  addDirOf(rowsNow()[0]).props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  dirInputsOf(rowsNow()[0])[1].props.onChange({ target: { value: '/srv/evidence' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.doesNotMatch(JSON.stringify(current), /card\.edir\.(workspaceNotAbsolute|badDirectories|dupWorkspace)/u, '合法行无行级错误');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '合法行是有效改动');
  // 相对工作区 → workspaceNotAbsolute 禁保存；恢复绝对形态后错误清空。
  partsOf(rowsNow()[0]).workspaceInput.props.onChange({ target: { value: 'relative-ws' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.edir.workspaceNotAbsolute'), '相对工作区应提示非绝对');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '相对工作区禁止保存');
  partsOf(rowsNow()[0]).workspaceInput.props.onChange({ target: { value: 'D:\\ws' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(JSON.stringify(current).includes('card.edir.workspaceNotAbsolute'), false, '恢复绝对工作区后错误清空');
  // 同一工作区不同拼写（大小写、分隔符、尾分隔符）→ 规范身份键判重。
  findByClass(edirFieldOf(current), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  partsOf(rowsNow()[1]).workspaceInput.props.onChange({ target: { value: 'd:/WS/' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  addDirOf(rowsNow()[1]).props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  dirInputsOf(rowsNow()[1])[0].props.onChange({ target: { value: 'E:\\other' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.ok(JSON.stringify(current).includes('card.edir.dupWorkspace'), '同工作区不同拼写两行应提示判重');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '判重禁止保存');
  // 删除判重行后：删除一个目录子控件、再留一个空白子控件——保存只写剩余非空目录。
  partsOf(rowsNow()[1]).removeRow.props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '删行后恢复可保存');
  dirRemovesOf(rowsNow()[0])[1].props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.deepEqual(
    dirInputsOf(rowsNow()[0]).map((input) => input.props.value),
    ['D:\\取证'],
    '删除子控件后剩余目录仍在原控件',
  );
  addDirOf(rowsNow()[0]).props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(dirInputsOf(rowsNow()[0]).length, 2, '一条非空＋一条空白子控件');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, '空白子控件不阻断保存');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'evidence.local.extraDirectoriesByWorkspace');
  assert.equal(ops.length, 1, '保存恰一条额外目录写入');
  assert.equal(ops[0].op, 'set');
  assert.deepEqual(
    ops[0].value,
    [{ workspace: 'D:\\ws', directories: ['D:\\取证'] }],
    '数组逐条写入（空白子控件不入计划，删除的目录不在）',
  );
  // 保存后重渲染：行由快照种子重建（工作副本已清），控件文本逐字回读。
  hookIndex = 0;
  current = render(card.component, props);
  assert.deepEqual(
    dirInputsOf(rowsNow()[0]).map((input) => input.props.value),
    ['D:\\取证'],
    '保存后从快照种子逐字回读',
  );
});

test('额外取证目录行表：合法分号目录逐控件无损回显，仅改无关字段可保存（design §7.2）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'C:/Project', directories: ['D:/Shared;Archive'] }] } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const current = await expandCard(card.component, props);
  const row = findAllByClass(current, 'dsafm_edir_row')[0];
  const dirInputs = findAllByClass(row.props.children[1], 'dsafm_edir_dir').map((entry) => findByClass(entry, 'dsafm_input'));
  // 含分号的目录名是一整个目录：恰一个子控件、逐字回显、不拆不改写。
  assert.equal(dirInputs.length, 1, '含分号目录恰一个子控件');
  assert.equal(dirInputs[0].props.value, 'D:/Shared;Archive', '子控件文本与配置数组元素逐字一致');
  assert.equal(JSON.stringify(current).includes('card.edir.badDirectories'), false, '合法分号目录无错误提示');
  // 只改无关字段（mode=off）：目录行不阻断保存，也不产生目录写入。
  const modeSelect = findAllByClass(current, 'dsafm_input').find(
    (node) => node.type === 'select' && node.props.id === 'approve-for-me-ctl-mode',
  );
  assert.ok(modeSelect, 'mode 下拉应在场');
  modeSelect.props.onChange({ target: { value: 'off' } });
  await tick();
  hookIndex = 0;
  const edited = render(card.component, props);
  assert.equal(findByClass(edited, 'dsafm_save').props.disabled, false, '仅改无关字段可保存（目录行合法不阻断）');
  findByClass(edited, 'dsafm_save').props.onClick();
  await tick();
  const modeOps = env.writes.filter((op) => op.path.join('.') === 'mode');
  assert.equal(modeOps[modeOps.length - 1].op, 'set', 'mode 写入落库');
  assert.equal(modeOps[modeOps.length - 1].value, 'off');
  const edirOps = env.writes.filter((op) => op.path.join('.') === 'evidence.local.extraDirectoriesByWorkspace');
  assert.equal(edirOps.length, 0, '目录行未编辑不产生写入');
});

test('额外目录行表：保存成功清工作副本，外部新快照直接显示新值、后续编辑不带回旧值（design §7.2 三表同合同）', async () => {
  resetHooks();
  const client = loadClient();
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'C:/ws-a', directories: ['D:/dir-a'] }] } } },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  const dirValues = (node) => {
    const row = findAllByClass(node, 'dsafm_edir_row')[0];
    return findAllByClass(row.props.children[1], 'dsafm_edir_dir').map((entry) => findByClass(entry, 'dsafm_input').props.value);
  };
  // 编辑目录 A → B，保存成功：正例保持——显示 B、保存按钮回到置灰。
  const row = findAllByClass(tree, 'dsafm_edir_row')[0];
  findByClass(row.props.children[1], 'dsafm_input').props.onChange({ target: { value: 'D:/dir-b' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.deepEqual(dirValues(current), ['D:/dir-b'], '保存成功后显示已保存值');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '暂存清空后保存应置灰');
  // 外部新快照（配置应用／重连）：新 revision、目录 C——无草稿的行表直接显示 C。
  const snapshot = env.scope.getSnapshot();
  snapshot.value.evidence.local.extraDirectoriesByWorkspace = [{ workspace: 'C:/ws-a', directories: ['D:/dir-c'] }];
  snapshot.revision = 2;
  hookIndex = 0;
  current = render(card.component, props);
  assert.deepEqual(dirValues(current), ['D:/dir-c'], '外部新快照到达时行表显示新值，不显示已保存的旧副本');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, true, '外部更新不构成草稿差异');
  // 后续编辑同表另一行内容（追加一行）再保存：持久化以 C 为基线，不带回 B。
  findByClass(edirFieldOf(current), 'dsafm_map_add').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const rows = findAllByClass(current, 'dsafm_edir_row');
  rows[1].props.children[0].props.onChange({ target: { value: 'E:/other-ws' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(findAllByClass(current, 'dsafm_edir_row')[1].props.children[1], 'dsafm_edir_adddir').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  const newRow = findAllByClass(current, 'dsafm_edir_row')[1];
  findByClass(newRow.props.children[1], 'dsafm_input').props.onChange({ target: { value: 'E:/other-dir' } });
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'evidence.local.extraDirectoriesByWorkspace');
  assert.deepEqual(
    ops[ops.length - 1].value,
    [
      { workspace: 'C:/ws-a', directories: ['D:/dir-c'] },
      { workspace: 'E:/other-ws', directories: ['E:/other-dir'] },
    ],
    '后续编辑以外部新快照 C 为基线，不含已保存的旧值 B',
  );
});

test('额外目录行表：恢复默认丢弃工作副本并暂存整表 clear（现状行为保持）', async () => {
  resetHooks();
  const client = loadClient();
  const seedRows = [{ workspace: 'C:/ws', directories: ['D:/dir'] }];
  const env = makeCtx({
    snapshot: {
      status: 'ready',
      value: { evidence: { local: { extraDirectoriesByWorkspace: seedRows } } },
      base: {},
      user: { evidence: { local: { extraDirectoriesByWorkspace: seedRows } } },
      revision: 1,
      writable: true,
    },
    call: async () => ({ ok: true, value: {} }),
  });
  client.apply(env.ctx);
  const card = env.registrations.find((entry) => entry.options.name === 'plugins.bundle.config');
  const props = { t: (key) => key, scope: env.scope, rpcCall: env.rpcCall };
  const tree = await expandCard(card.component, props);
  assert.ok(findByClass(edirFieldOf(tree), 'dsafm_reset'), '用户层带键时字段应带恢复默认按钮');
  // 先编辑目录：草稿进工作副本。
  const row = findAllByClass(tree, 'dsafm_edir_row')[0];
  findByClass(row.props.children[1], 'dsafm_input').props.onChange({ target: { value: 'D:/draft' } });
  await tick();
  hookIndex = 0;
  let current = render(card.component, props);
  assert.deepEqual(
    findAllByClass(findAllByClass(current, 'dsafm_edir_row')[0].props.children[1], 'dsafm_input').map((node) => node.props.value),
    ['D:/draft'],
    '草稿进工作副本',
  );
  // 恢复默认：副本清空回组合层默认（空表）＋暂存整表 clear；保存落 unset。
  findByClass(edirFieldOf(current), 'dsafm_reset').props.onClick();
  await tick();
  hookIndex = 0;
  current = render(card.component, props);
  assert.equal(findAllByClass(current, 'dsafm_edir_row').length, 0, '恢复默认后工作副本回到空表');
  assert.equal(findByClass(current, 'dsafm_save').props.disabled, false, 'clear 是有效改动');
  findByClass(current, 'dsafm_save').props.onClick();
  await tick();
  const ops = env.writes.filter((op) => op.path.join('.') === 'evidence.local.extraDirectoriesByWorkspace');
  assert.equal(ops[ops.length - 1].op, 'unset', '保存落 unset（整表 clear）');
});

test('额外目录规范身份键：客户端词法复刻与宿主读取归一层同键（design §7.2/§6.1）', () => {
  // 从 client.js 源内提取真实实现的 edirWorkspaceKey（大括号配对切片后求值），
  // 与 lib/config-migration.mjs 的 extraWorkspaceKey（＝运行匹配 containmentKey 语义）
  // 对同一输入集断言产出相同键——两侧任一改动漂移即红。
  const clientKey = extractClientFunction('edirWorkspaceKey');
  const inputs = [
    'C:/Project',
    'c:\\project\\',
    'C:\\Project',
    'c:/project',
    'C:\\',
    'c:/',
    'D:\\a\\..\\b',
    'D:\\a\\.\\b',
    'E:\\x\\\\y',
    'F:/取证 目录',
    '\\\\server\\share',
    '//server/share/',
    '\\\\Server\\Share\\dir\\',
    '\\\\server\\share\\..\\other',
  ];
  for (const input of inputs) {
    assert.equal(clientKey(input), extraWorkspaceKey(input), `两侧键应一致：${input}`);
  }
  // 同一工作区的 Windows 拼写变体折叠为同键；不同工作区不折叠。
  assert.equal(clientKey('C:/Project'), clientKey('c:\\project\\'), '大小写/分隔符/尾分隔符变体同键');
  assert.notEqual(clientKey('C:/Project'), clientKey('C:/Project2'), '不同工作区不同键');
});

test('审查视图 §8.5.1：历史工具状态词按专属键成词、budget-exhausted 前缀族保留项名', async () => {
  resetHooks();
  const client = loadClient();
  const rows = [{ ...TRACE_ROWS[0], approvalId: 'apH', decision: 'deny', outcome: 'rejected' }];
  const details = {
    apH: {
      ...rows[0],
      humanWaitMs: 0,
      degraded: 'legacy-history-disabled,history-unavailable,history-exhausted,budget-exhausted:modelOutputBytes,ref-bindings-omitted,evidence-queries-omitted',
      evidence: 'EV',
    },
  };
  const env = makeCtx({
    currentSession: 's1',
    call: async (endpoint, args) => {
      if (endpoint === 'approveForMe/traceRecords') return { ok: true, value: { records: rows, readFailed: false } };
      if (endpoint === 'approveForMe/traceRecord') return { ok: true, value: { record: details[args?.approvalId] ?? null } };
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
  assert.match(text, /旧补取配置关闭历史工具（legacy-history-disabled）/, '专属键成词');
  assert.match(text, /无法读取获准会话的历史（history-unavailable）/, '专属键成词');
  assert.match(text, /已达到本次历史返回数量上限（history-exhausted）/, '专属键成词');
  assert.match(text, /资源预算到界：modelOutputBytes/, '前缀族按项名成词（§3.6 各资源耗尽项）');
  // 投影省略标记按固定词汇表两语成词，不落「含义未知」分支。
  assert.match(text, /引用绑定超防御上限省略（ref-bindings-omitted）/, 'ref-bindings-omitted 专属键成词');
  assert.match(text, /取证查询超防御上限省略（evidence-queries-omitted）/, 'evidence-queries-omitted 专属键成词');
  assert.ok(!text.includes('含义未知'), '本串全部 marker 均有专属键，不得落含义未知分支');
  // 双语源文案：en 侧省略标记的值须保留稳定码（用户可对照记录原码）；普通措辞不整串固定。
  const enDegraded = new Map([...SOURCE.matchAll(/"degraded\.([a-z-]+)":\s*"([^"]*)"/gu)].map((hit) => [hit[1], hit[2]]));
  assert.ok(String(enDegraded.get('ref-bindings-omitted')).includes('ref-bindings-omitted'), 'en 值保留稳定码 ref-bindings-omitted');
  assert.ok(String(enDegraded.get('evidence-queries-omitted')).includes('evidence-queries-omitted'), 'en 值保留稳定码 evidence-queries-omitted');
});

/** 额外取证目录行表的字段壳（行编辑全部限定在其内）。 */
function edirFieldOf(node) {
  return findAllByClass(node, 'dsafm_field').find((field) => JSON.stringify(field).includes('card.field.extraDirectories'));
}

/**
 * 从 client.js 源文本提取一个工厂作用域的纯函数实现（大括号配对切片后求值），
 * 用于断言客户端词法实现与宿主 lib 层的判定语义一致。
 * @param {string} name - 函数名。
 * @returns {Function} 提取出的函数。
 */
function extractClientFunction(name) {
  const start = SOURCE.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `client.js 应含函数 ${name}`);
  const bodyStart = SOURCE.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let position = bodyStart; position < SOURCE.length; position += 1) {
    if (SOURCE[position] === '{') depth += 1;
    else if (SOURCE[position] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = position;
        break;
      }
    }
  }
  assert.ok(end > 0, `函数 ${name} 切片应闭合`);
  return new Function(`return ${SOURCE.slice(start, end + 1)};`)();
}

test('edir 说明不得提供分号分隔目录的输入形态（design §7.2 一目录一控件）', () => {
  // 精确断言失败事实：目录改一目录一控件后，edir 相关键值（提示、帮助、列头、占位符、错误句、
  // 无障碍名）不得再呈现「分号分隔目录」的输入形态——**分号两侧皆为路径样例**（如
  // D:\dir;D:\dir2），或明示用分号分隔目录的指引。只有一侧贴着路径样例的分号是合法句读
  // （「路径示例；接着核对」这类续句），不属于本事实、不受影响（文末等义改写与缺失反例
  // 钉住）；判据自身有效性与正反例对照也在文末钉住（含全角分号与反转形态）。
  const EDIR_KEY = /^(?:card\.edir\..+|hint\.evidence\.local\.extraDirectories|help\.evidence\.local\.extraDirectories)$/u;
  // 路径样例形态：盘符绝对路径或含分隔符的路径段。
  const DIRLIKE_BEFORE = /(?:[A-Za-z]:[\\/][\w.\\/-]*|[\w.-]+[\\/][\w.\\/-]*)$/u;
  const DIRLIKE_AFTER = /^(?:[A-Za-z]:[\\/][\w.\\/-]*|[\w.-]+[\\/][\w.\\/-]*)/u;
  const semicolonSplitDirs = (value) => {
    for (const hit of value.matchAll(/[;；]/gu)) {
      const before = DIRLIKE_BEFORE.test(value.slice(Math.max(0, hit.index - 80), hit.index));
      const after = DIRLIKE_AFTER.test(value.slice(hit.index + 1, hit.index + 81).trimStart());
      if (before && after) return true;
    }
    return false;
  };
  const SEMICOLON_SPLIT_HINT = /分号(?:分隔|隔开|区分)|以分号|semicolon[- ]sep|separat\w*[^.;\n]{0,40}semicolon/u;
  const env = makeCtx();
  const client = loadClient();
  client.apply(env.ctx);
  const dicts = env.dictionaries[0].dicts;
  for (const [lang, dict] of [['zh', dicts.zh], ['en', dicts.en]]) {
    const entries = Object.entries(dict).filter(([key]) => EDIR_KEY.test(key));
    assert.ok(entries.length >= 12, `${lang} 侧 edir 键应在场（实得 ${entries.length}）`);
    for (const [key, value] of entries) {
      assert.equal(semicolonSplitDirs(value), false, `${lang}.${key} 不得出现分号连接的目录样例（一目录一控件）`);
      assert.equal(SEMICOLON_SPLIT_HINT.test(value), false, `${lang}.${key} 不得指引用分号分隔目录`);
    }
  }
  // 反例（等义改写与缺失）：路径样例后接句读分号续句（半角/全角）、句间分号、非目录从句
  // 分号均不触发——分号只贴着一侧路径样例时是句读，不构成「分号连接目录」的输入形态。
  assert.equal(semicolonSplitDirs('路径示例 D:\\work\\root；接着核对权限。'), false, '路径样例后接全角分号续句不触发');
  assert.equal(semicolonSplitDirs('Example: D:\\work\\root; then verify access.'), false, '路径样例后接半角分号续句不触发');
  assert.equal(semicolonSplitDirs('每行先填工作区；目录逐条填写。'), false, '句间分号不触发');
  assert.equal(semicolonSplitDirs('Check the workspace first; every directory is absolute.'), false, '非目录从句分号不触发');
  // 判据有效性（正对照与反转）：分号连接目录样例（半角/全角、两侧皆为路径）必须触发，
  // 防判据恒假。
  assert.equal(semicolonSplitDirs('D:\\dir;D:\\dir2'), true, '半角分号连接目录样例必须触发');
  assert.equal(semicolonSplitDirs('D:\\dir；D:\\dir2'), true, '全角分号连接目录样例必须触发');
  assert.equal(SEMICOLON_SPLIT_HINT.test('用分号分隔多个目录'), true, '分号分隔指引必须触发');
});
