// core-ctx.mjs — 新审批核心测试用的 cordis 上下文替身（design §2.10 生命周期顺序）。
//
// 复刻 cordis 4.0.x 中与插件接线相关的三点行为：
// 1. `ctx.effect(fn)`：函数体立即执行；返回生成器时逐个 `yield` 收集处置器（按产出顺序保存），
//    卸载时逆序执行；返回函数时该函数即处置器。
// 2. `ctx.on(event, handler, options)`：`options.prepend`（或旧式 `true`）把监听器前插；
//    `dsh-tools` 的 `register` 同样是 `prepend ? "unshift" : "push"`（dsh-tools/lib/index.js:3339）。
// 3. `ctx.get(name)`：读取未 inject 的可选服务；属性直读受宿主限制，替身不模拟这部分。
import assert from 'node:assert/strict';

/**
 * 建立上下文替身。
 * @param {Record<string, unknown>} [services] - `ctx.get(name)` 返回的服务表。
 * @param {object} [ctxExtra] - 额外挂到 ctx 上的属性（如 fiber、approval）。
 * @returns {{ctx: object, listeners: Array<{event: string, handler: Function, options: unknown}>, effects: Array<{label: string, disposers: Function[]}>, warnings: string[], infos: string[], unload: () => Promise<void>, handlersOf: (event: string) => Function[], emit: (event: string, ...args: unknown[]) => Promise<unknown>}}
 */
export function makeCtx(services = {}, ctxExtra = {}) {
  const listeners = [];
  const effects = [];
  const warnings = [];
  const infos = [];
  const provided = {};
  const ctx = {
    // TypertRemoteService 基类经 cordis Service 注册服务时读取 `ctx.reflect.provide`。
    reflect: {
      provide(name, instance) {
        provided[name] = instance;
      },
    },
    effect(execute, label = 'anonymous') {
      const disposers = [];
      const run = execute();
      if (run !== null && run !== undefined && typeof run.next === 'function') {
        let step = run.next();
        while (step.done !== true) {
          disposers.push(step.value);
          step = run.next();
        }
      } else if (typeof run === 'function') {
        disposers.push(run);
      } else {
        throw new TypeError('Invalid effect');
      }
      effects.push({ label, disposers });
      return () => {};
    },
    on(event, handler, options) {
      const entry = { event, handler, options, disposed: false };
      if (options === true || options?.prepend === true) listeners.unshift(entry);
      else listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
        entry.disposed = true;
      };
    },
    get(name) {
      return services[name];
    },
    logger: {
      warn: (message) => warnings.push(String(message)),
      info: (message) => infos.push(String(message)),
    },
    ...ctxExtra,
  };
  return {
    ctx,
    listeners,
    effects,
    warnings,
    infos,
    provided,
    /** 逆序执行全部 effect 处置器（cordis 的清理方向）；可重复调用，第二次无事发生。 */
    async unload() {
      for (const effect of [...effects].reverse()) {
        for (const disposer of [...effect.disposers].reverse()) {
          const result = disposer?.();
          if (result !== null && result !== undefined && typeof result.then === 'function') await result;
        }
        effect.disposers = [];
      }
    },
    handlersOf: (event) => listeners.filter((entry) => entry.event === event && !entry.disposed).map((entry) => entry.handler),
    /** 按注册顺序逐个调用某事件的监听器（不做 waterfall 合并），返回各自结果。 */
    async emit(event, ...args) {
      const results = [];
      for (const handler of listeners.filter((entry) => entry.event === event && !entry.disposed).map((entry) => entry.handler)) {
        results.push(await handler(...args));
      }
      return results;
    },
  };
}

/**
 * 记录测试期间到达进程的未捕获异常；任何一条都让用例失败（design §2.10「无未捕获异常」）。
 * @returns {{errors: unknown[], stop: () => void}}
 */
export function trackUncaught() {
  const errors = [];
  const onUncaught = (error) => errors.push(error);
  const onUnhandled = (reason) => errors.push(reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);
  return {
    errors,
    stop() {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    },
  };
}

/**
 * 在「没有未捕获异常」的前提下运行一段异步用例体。
 * @param {() => Promise<void>} body
 */
export async function withoutUncaught(body) {
  const tracker = trackUncaught();
  try {
    await body();
    // 让微任务与已排队的 promise 拒绝先落定，再核对。
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(tracker.errors.map((error) => String(error?.message ?? error)), [], '不得有未捕获异常或未处理的拒绝');
  } finally {
    tracker.stop();
  }
}

// 宿主声明 host:'bound' 的内置工具（0.3.0-rc.1–rc.4）；本地调用时 exec.host 为 undefined。
const BOUND_TOOLS = new Set([
  'bash', 'write', 'read', 'edit', 'apply_patch', 'read_image', 'glob', 'grep', 'run_code',
]);
// 宿主声明 host:'independent' 的内置工具：不能凭 exec.host 为空认定本机。
const INDEPENDENT_TOOLS = new Set(['list_host', 'web_fetch', 'web_search', 'ask_user', 'todo_write', 'plan_mode']);

/** 模拟宿主为本地调用解析出的工具定义（与真实工具定义声明的 host 模式一致）。 */
export function localToolDefinition(name) {
  if (BOUND_TOOLS.has(name)) return { name, host: 'bound' };
  if (INDEPENDENT_TOOLS.has(name)) return { name, host: 'independent' };
  return { name };
}

/**
 * 补上本地执行证据的缓存记录，模拟经 tools/pre-execute 写入的本地动作。仅用于测试中直接预置缓存；
 * 需要未知位置、旧缓存形态或 explicit/independent 的用例不要经过本函数。
 */
export function localActionRecord(record) {
  if (record === null || record === undefined || typeof record !== 'object') return record;
  return {
    hostCaptured: true,
    definitionName: record.name,
    definitionHost: 'omitted',
    executionToken: undefined,
    parentPresent: false,
    parentToken: undefined,
    host: undefined,
    parentHost: undefined,
    ...record,
  };
}

/** 以本地执行证据写入动作缓存；返回值与 cache.put 相同。 */
export function putLocal(cache, sessionId, callId, record) {
  return cache.put(sessionId, callId, localActionRecord(record));
}

/** 内存文件系统：覆盖 config-migration 用到的 node:fs 子集。 */
export function memFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const dirs = new Set();
  const pathOf = (p) => String(p).replace(/\\/g, '/');
  return {
    files,
    dirs,
    existsSync: (p) => {
      const key = pathOf(p);
      if (files.has(key)) return true;
      for (const name of files.keys()) if (name.startsWith(`${key}/`)) return true;
      return dirs.has(key);
    },
    readFileSync: (p, encoding) => {
      const key = pathOf(p);
      if (!files.has(key)) {
        const error = new Error(`ENOENT: ${key}`);
        error.code = 'ENOENT';
        throw error;
      }
      const value = files.get(key);
      return encoding === 'utf8' || encoding === 'utf-8' ? String(value) : value;
    },
    mkdirSync: (p) => {
      dirs.add(pathOf(p));
    },
    writeFileSync: (p, value) => {
      files.set(pathOf(p), String(value));
    },
    renameSync: (from, to) => {
      files.set(pathOf(to), files.get(pathOf(from)));
      files.delete(pathOf(from));
    },
    readdirSync: (p) => {
      const prefix = `${pathOf(p)}/`;
      const names = new Set();
      for (const name of files.keys()) {
        if (name.startsWith(prefix)) {
          const rest = name.slice(prefix.length);
          if (rest.length > 0 && !rest.includes('/')) names.add(rest);
        }
      }
      return [...names];
    },
  };
}
