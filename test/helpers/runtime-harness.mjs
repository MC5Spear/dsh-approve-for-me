// runtime-harness.mjs — W6/W7 运行时测试的共用装置：可控时钟、配置门、服务替身与运行时工厂。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLifecycle } from '../../lib/core/lifecycle.js';
import { isDelegatedSessionHeader } from '../../lib/core/session-kind.js';
import { normalizeConfig, Config } from '../../lib/config.js';
import { createConfigGate } from '../../lib/index.js';
import { createRuntime } from '../../lib/runtime/runtime.js';
import { registryScope, resetRegistryScope, setRegistryScope } from '../../lib/runtime/registry-scope.js';
import { localToolDefinition } from './core-ctx.mjs';

/** 宿主审批请求替身：升权 reason 按 dsh-sandbox 的固定句式。 */
export const escalationReq = (session, callId, toolName = 'pwsh', extra = {}) => ({
  agent: { session },
  toolName,
  callId,
  reason: 'escalate sandbox to workspace-write: 写入构建产物',
  signal: new AbortController().signal,
  ...extra,
});
export const session = (id, header = {}) => ({ id, header: { id, ...header } });

/**
 * 可控时钟：单调毫秒与墙钟同步推进，计时器按到点顺序执行。
 * @param {number} [start]
 */
export function fakeClock(start = 1_000_000) {
  let mono = start;
  let wall = 1_700_000_000_000 + start;
  /** @type {Map<object, {at: number, fn: Function}>} */
  const timers = new Map();
  const api = {
    mono: () => mono,
    now: () => wall,
    setTimeout: (fn, ms) => {
      const handle = { at: mono + Math.max(0, ms), fn, unref() {} };
      timers.set(handle, handle);
      return handle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle);
    },
    /** 推进毫秒并执行到点的计时器（执行中新增的计时器按新到点处理）。 */
    advance(ms) {
      const target = mono + ms;
      for (;;) {
        const due = [...timers.values()].filter((item) => item.at <= target).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        timers.delete(due);
        mono = due.at;
        wall = 1_700_000_000_000 + mono;
        due.fn();
      }
      mono = target;
      wall = 1_700_000_000_000 + mono;
    },
    /** 让微任务跑完。 */
    async tick() {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    },
    pending: () => timers.size,
  };
  return api;
}

/**
 * 建立运行时环境：配置门、生命周期、服务替身、通知与审查收集器。
 * @param {object} [options]
 * @param {object} [options.config] - 原始配置输入（经 normalizeConfig）。
 * @param {Map<string, object>} [options.headers] - 会话头。
 * @param {Map<string, string>} [options.presets] - 会话 → 预设名。
 * @param {string[]} [options.sessions] - 仍存活会话 id。
 * @param {Function} [options.review] - W5 替身。
 * @param {Function} [options.assemble]
 * @param {Function} [options.resolveRoute]
 * @param {boolean} [options.records] - 建立记录存储（临时目录）。
 * @param {object} [options.clock] - fakeClock；缺省真实时钟。
 * @param {object} [options.services] - 额外服务替身。
 * @param {string} [options.reason] - 升权 reason。
 * @param {Function} [options.kill] - 未知残留存活探测的 `kill(pid, 0)` 替身（design §7.4）。
 */
export function harness(options = {}) {
  // ISS-710：进程级登记表（文件写队列、记录暂存、未确认模型流残留）按装置作用域隔离，生产默认仍为 globalThis。
  // 同一测试里先后建立的多个装置共用最近安装的作用域，由其 dispose 统一清除，不影响生产默认。
  const scope = options.registryScope ?? {};
  setRegistryScope(scope);
  const clock = options.clock;
  const lifecycle = createLifecycle({ stopWaitMs: 500, now: clock?.now });
  const live = (options.sessions ?? ['s1']).map((item) => session(item, options.headers?.get(item) ?? {}));
  // 与真实宿主一致：子会话有自有事件、序号边界与追加面；初始委派带 sandbox/mode 与 approval/policy 控制事件。
  const installSession = (target) => {
    const delegated = isDelegatedSessionHeader(target.header);
    target.inheritedEventCount = 0;
    target.events = delegated
      ? [
        { type: 'sandbox/mode', seq: 0, data: { mode: 'workspace-write', source: 'delegation' } },
        { type: 'approval/policy', seq: 1, data: { policy: 'never', source: 'delegation' } },
      ]
      : [];
    target.append = (type, data = {}) => {
      const event = { type, seq: target.events.length, data };
      target.events.push(event);
      return event;
    };
    target.isOwnSeq = (seq) => typeof seq !== 'number' || seq >= target.inheritedEventCount;
    return target;
  };
  live.forEach(installSession);
  const presets = options.presets ?? new Map([['s1', 'auto-approve']]);
  const table = { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' } };
  const folded = (s) => {
    let sandbox = 'workspace-write';
    let approval = isDelegatedSessionHeader(s?.header) ? 'never' : 'ask';
    for (const event of s?.events ?? []) {
      if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string') sandbox = event.data.mode;
      if (event?.type === 'approval/policy' && (event.data?.policy === 'ask' || event.data?.policy === 'never')) approval = event.data.policy;
    }
    return { sandbox, approval };
  };
  const derived = (s) => {
    const state = folded(s);
    for (const [name, spec] of Object.entries(table)) {
      if (spec?.sandbox === state.sandbox && spec?.approval === state.approval && name !== 'auto') return name;
    }
    return 'custom';
  };
  const permissionPresets = {
    permissionState(s) {
      const name = presets.get(s?.id);
      if (name !== undefined && name !== 'custom' && Object.hasOwn(table, name)) return { ...table[name] };
      return folded(s);
    },
    current: (s) => presets.get(s?.id) ?? (isDelegatedSessionHeader(s?.header) ? derived(s) : undefined),
    resolve: (name) => (name in table ? table[name] : undefined),
    set: (s, name) => { presets.set(s.id, name); },
    catalog: () => Object.keys(table),
  };
  // 观察替身返回当前活会话头、真实自有事件与位置；实例校验与初始 delegation 来源核实读取同一份记录。
  const observationFor = (id) => {
    const target = live.find((item) => item.id === id);
    const header = target?.header ?? options.headers?.get(id) ?? { id };
    const list = target?.events ?? [];
    const inherited = Number.isSafeInteger(target?.inheritedEventCount) ? target.inheritedEventCount : 0;
    const observation = {
      header,
      revision: 1,
      inheritedEventCount: inherited,
      cursor: list.length - 1,
      persistedEventCount: list.length,
      events: list.slice(),
      data: {
        readEvents: async (from, toExclusive) => list.filter((event) => typeof event.seq !== 'number' || (event.seq >= from && event.seq < toExclusive)),
      },
    };
    observation[Symbol.dispose] = () => {};
    return observation;
  };
  const sessionQuery = { observeSession: async (id) => observationFor(id) };
  const workingDirectory = { get: () => 'W:/', ensure: async () => 'W:/' };
  const base = {
    sessionQuery: () => sessionQuery,
    workingDirectory: () => workingDirectory,
    permissionPresets: () => permissionPresets,
    approval: () => ({ setPolicy() {} }),
    sessions: () => ({ list: () => live, get: (id) => live.find((item) => item.id === id) }),
    shell: () => ({ sandboxMode: 'workspace-write' }),
    ...options.services,
  };
  // 配置门的输入对象：测试可直接改它的字段模拟宿主对 volatile 引用的原地更新（设置页保存不重启插件），门每次读取现算。
  const configInput = normalizeConfig(Config(options.config ?? {}));
  const config = createConfigGate(configInput);
  /** @type {Array<{agent: object, text: string, at: number}>} */
  const sent = [];
  const auditLines = [];
  const tempRecordsDir = options.records ? mkdtempSync(join(tmpdir(), 'afm-rt-')) : undefined;
  const recordsDir = options.recordsDir ?? tempRecordsDir;
  const runtime = createRuntime({
    config,
    services: base,
    lifecycle,
    review: options.review,
    assemble: options.assemble,
    resolveRoute: options.resolveRoute,
    registerIdentity: options.registerIdentity,
    ...(options.createGate === undefined ? {} : { createGate: options.createGate }),
    ...(options.readConfigLayers === undefined ? {} : { readConfigLayers: options.readConfigLayers }),
    deliver: options.deliver ?? ((agent, text) => { sent.push({ agent, text, at: clock?.mono() ?? Date.now() }); }),
    redact: options.redact,
    recordsDir,
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.auditPath === undefined ? {} : { auditLogPath: options.auditPath, auditFs: options.auditFs ?? options.fs }),
    writeAudit: options.writeAudit ?? ((line) => auditLines.push(line)),
    now: clock?.now,
    monotonicNow: clock?.mono,
    setTimeout: clock?.setTimeout,
    clearTimeout: clock?.clearTimeout,
    log: { warn: () => {} },
    ...(options.kill === undefined ? {} : { kill: options.kill }),
  });
  /** 先经 pre-execute 写旁路缓存，再发起审批。 */
  const request = async (sessionId, callId, { command = 'Get-ChildItem', toolName = 'pwsh', extra = {} } = {}) => {
    const requestSession = session(sessionId, options.headers?.get(sessionId) ?? {});
    await runtime.onPreExecute({ name: toolName, definition: localToolDefinition(toolName), arguments: { command }, callId, agent: { session: requestSession } }, async () => 'next');
    return runtime.onApprovalRequest(escalationReq(requestSession, callId, toolName, extra), async () => 'passthrough');
  };
  return {
    runtime,
    lifecycle,
    config,
    configInput,
    sent,
    auditLines,
    recordsDir,
    request,
    /** 同步清理临时记录目录并归还登记表作用域；已安装的作用域回到 globalThis 并清空登记表。 */
    cleanup() {
      if (tempRecordsDir !== undefined) rmSync(tempRecordsDir, { recursive: true, force: true });
      if (registryScope() === scope) {
        resetRegistryScope();
      } else {
        // 另一装置已切换作用域：只清自己的登记表，不触碰当前作用域。
        for (const key of Reflect.ownKeys(scope)) {
          try { delete scope[key]; } catch { /* 只读属性不处理 */ }
        }
      }
    },
    /**
     * 测试收尾（ISS-710/711）：停运行时（停排队队列、等记录写入与残留结算的有界收尾）并清理登记表与临时目录。
     * 每个装置只应调用一次；重复调用安全。
     */
    async dispose() {
      try {
        await runtime.stop();
      } finally {
        cleanup();
      }
    },
    /** 本装置使用的登记表作用域。 */
    registryScope: scope,
  };
}

/**
 * 测试文件/用例级作用域保护（ISS-710–712）：在独立作用域内执行回调，结束后清理作用域并复位 globalThis。
 * 供不使用 harness（如直接创建 trace-store、runtime 或审计出口）的测试收尾复用。
 * @template T
 * @param {object} fn - 在独立作用域内执行的回调。
 * @param {object} [scope] - 可选外部作用域对象。
 * @returns {Promise<T>}
 */
export async function withRegistryScope(fn, scope = {}) {
  const previous = registryScope();
  setRegistryScope(scope);
  try {
    return await fn(scope);
  } finally {
    if (previous === globalThis) {
      if (registryScope() === scope) resetRegistryScope();
      else {
        for (const key of Reflect.ownKeys(scope)) {
          try { delete scope[key]; } catch { /* 只读属性不处理 */ }
        }
        setRegistryScope(previous);
      }
    } else {
      for (const key of Reflect.ownKeys(scope)) {
        try { delete scope[key]; } catch { /* 只读属性不处理 */ }
      }
      setRegistryScope(previous);
    }
  }
}

/** 等待真实计时器推进若干毫秒。 */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
