/**
 * 补入缺失预设的真正读路径：用真实宿主 app-boot 组合、临时 profile 和替身服务，
 * 核对只读缺席、预览、确认写入、写后读回，以及本机入口/一次性标识/会话核对拒绝。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createPresetRepair, readPermissionComposition, REPAIR_STATUS } from '../lib/runtime/preset-repair.js';

const REPO = process.cwd();
// 测试装配直接用宿主解析到的 app-boot 入口作为安装锚点，不依赖额外环境变量。
const APP_BOOT_PATH = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-app-boot'));

const host = await Promise.all([
  import('@deepseek-ai/dsh-app-boot'),
  import('@deepseek-ai/dsh-official-bundles'),
]).then(([appBoot, official]) => ({ appBoot, official }));

const PAGE = 'page-0123456789abcdef';
const OWN_PATCH = join(REPO, 'cordis.patch.yml');
const OFFICIAL = '@deepseek-ai/dsh-permission-presets';

/** 只复制补丁所需的包清单和 cordis.patch.yml，不把插件运行代码放进 profile。 */
function makeProfile() {
  const root = mkdtempSync(join(tmpdir(), 'dafm-preset-'));
  const dir = join(root, 'profile');
  const home = join(root, 'home');
  const packageDir = join(dir, 'node_modules', 'dsh-approve-for-me');
  const baseDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-base');
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  copyFileSync(join(REPO, 'package.json'), join(packageDir, 'package.json'));
  copyFileSync(OWN_PATCH, join(packageDir, 'cordis.patch.yml'));
  writeFileSync(join(baseDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-base',
    version: '0.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2));
  writeFileSync(join(baseDir, 'cordis.patch.yml'), JSON.stringify([{
    id: 'permission',
    name: OFFICIAL,
    config: {
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
    },
  }], null, 2));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'preset-repair-test-profile',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-approve-for-me'] } },
  }, null, 2));
  writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify([{
    id: 'permission',
    name: OFFICIAL,
    config: {
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
      defaultPreset: 'read-only',
    },
  }], null, 2));
  const profileContext = {
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    home,
    installAnchor: APP_BOOT_PATH,
    overlayPaths: [],
  };
  return { root, profileContext };
}

/** 替身官方目录服务：字段和顺序按宿主 PermissionPresetService 的口径。 */
class PermissionPresetService {
  constructor(config) {
    this.config = structuredClone(config);
    this.extraNames = [];
  }

  get presets() { return this.config.presets; }

  get names() { return [...Object.keys(this.config.presets), ...this.extraNames]; }

  get defaultPreset() { return this.config.defaultPreset; }

  optionOf(name) {
    const spec = this.resolve(name);
    const option = { value: name, name: typeof spec?.name === 'string' ? spec.name : name };
    if (spec?.description !== undefined) option.description = spec.description;
    return option;
  }

  catalog() {
    return {
      options: this.names.map(name => this.optionOf(name)),
      defaultOptions: Object.keys(this.config.presets).map(name => this.optionOf(name)),
      defaultPreset: this.defaultPreset,
    };
  }

  resolve(name) { return this.config.presets[name]; }

  current(session) {
    const state = session?.readonlyView?.().getState?.('permissions')?.value;
    if (state === undefined) return undefined;
    return derivePreset(state, this.config.presets, this.defaults);
  }

  get defaults() { return { sandbox: 'workspace-write', approval: 'ask' }; }
}

function derivePreset(state, table, defaults) {
  const sandbox = state.sandbox ?? defaults.sandbox;
  const approval = state.approval ?? defaults.approval;
  const matches = spec => spec?.sandbox === sandbox && spec?.approval === approval;
  if (state.preset !== null) {
    const spec = table[state.preset];
    if (spec !== undefined && matches(spec)) return state.preset;
    if (state.preset === 'auto' && spec?.sandbox === sandbox && approval === 'never') return 'auto';
  }
  for (const key of Object.keys(table)) if (matches(table[key])) return key;
  return 'custom';
}

/** 配置编辑器替身：只调用 change 后把当前 profile 补丁替换成新配置（JSON 也是合法 YAML）。 */
class ConfigEditor {
  constructor({ entry, inherited, patchPath, setService }) {
    this.entry = entry;
    this.inherited = inherited;
    this.patchPath = patchPath;
    this.setService = setService;
    this.edits = 0;
  }

  entries() { return [this.entry]; }

  edit(entry, change) {
    if (entry !== this.entry) throw new Error('entry replaced');
    const next = change(this.entry.options.config, this.inherited);
    this.edits += 1;
    writeFileSync(this.patchPath, JSON.stringify([{ id: 'permission', name: OFFICIAL, config: next }], null, 2));
    this.entry.options.config = next;
    this.setService(new PermissionPresetService(next));
    return next;
  }
}

async function makeWorld(profileContext, { sessions = [], agents = [], stored = [], localWeb = false } = {}) {
  let composition;
  let service;
  let editor;
  let localListener;
  const holder = {};
  const get = (name) => holder[name];
  const ctx = {
    get,
    on: (event, handler) => {
      if (event === 'connection/request') localListener = handler;
      return () => {
        if (localListener === handler) localListener = undefined;
      };
    },
  };
  const sessionServices = {
    list: () => sessions,
    readonlyView: undefined,
  };
  const persistence = {
    list: async () => stored,
    stat: async (id) => stored.find((item) => item?.header?.id === id),
  };
  const data = {
    getStatesFromCache: () => undefined,
    open: async () => { throw new Error('unexpected read open'); },
  };
  holder.profileContext = profileContext;
  holder.settings = { writable: true };
  holder.webServer = { host: '127.0.0.1' };
  holder.connection = { allowsRemoteAuthorities: false };
  holder.launchEnvironment = { getFrom: () => undefined };
  holder.sessions = sessionServices;
  holder.agents = { list: () => agents };
  holder.sessionPersistence = persistence;
  holder.sessionData = data;
  holder.shell = { sandboxMode: 'workspace-write' };
  holder.approval = { config: { policy: 'ask' } };
  const ready = async () => {
    composition = await readPermissionComposition(profileContext, { hostModules: host, ownPatchPath: OWN_PATCH });
    service = new PermissionPresetService(composition.current);
    const entry = {
      options: { id: 'permission', name: OFFICIAL, config: structuredClone(composition.current) },
      fiber: { state: 2 },
    };
    holder.permissionPresets = service;
    editor = new ConfigEditor({
      entry,
      inherited: composition.inherited,
      patchPath: profileContext.patchPath,
      setService: (nextService) => { holder.permissionPresets = nextService; },
    });
    holder.configEditor = editor;
  };
  await ready();
  const repair = (extra = {}) => {
    const instance = createPresetRepair(ctx, {
      services: get,
      hostModules: host,
      ownPatchPath: OWN_PATCH,
      verifyService: true,
      testOwner: !localWeb,
      localAccess: localWeb ? undefined : true,
      random: () => Buffer.alloc(32, 7),
      operationTtlMs: 60_000,
      log: () => {},
      ...extra,
    });
    if (localWeb) instance.start();
    return instance;
  };
  /** 走一遍真实的 connection/request waterfall：用同一 req 标记，再在标记内执行 RPC。 */
  const localRequest = (method, call) => {
    assert.equal(typeof localListener, 'function', 'connection/request 监听应已登记');
    const req = {
      method: 'POST',
      url: `/api/approveForMe/${method}`,
      headers: { host: '127.0.0.1:9' },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    };
    return localListener(req, {}, call);
  };
  const invocation = (method) => ({
    ctx: {
      invocation: {
        service: 'approveForMe',
        request: { namespace: 'approveForMe', method },
        peer: { id: 'peer-local', principal: { kind: 'owner' } },
        signal: new AbortController().signal,
      },
    },
  });
  return {
    holder,
    ready,
    repair,
    localRequest,
    invocation,
    composition: () => composition,
    editor: () => editor,
    async dispose() { rmSync(profileContext.dir, { recursive: true, force: true }); },
  };
}

test('只读状态、预览、确认：真实 app-boot 组合补入 auto-approve 且保留原顺序/默认值/接管名单', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.OLD_TABLE);
    assert.equal(state.canAdd, true);
    assert.equal(state.profile, 'profile');

    const preview = await repair.preview({}, PAGE, {});
    assert.equal(preview.status, REPAIR_STATUS.PREVIEW);
    assert.equal(preview.operationId.length, 64);
    assert.ok(!('reason' in preview), '预览不泄漏技术原因/路径');

    // 页面标识和一次操作标识都必须匹配；一次性认领后再次确认返回 stale，不重复写。
    assert.equal((await repair.confirm({}, PAGE, preview.operationId)).status, REPAIR_STATUS.ADDED);
    const second = await repair.confirm({}, PAGE, preview.operationId);
    assert.equal(second.status, REPAIR_STATUS.STALE);
    assert.equal(world.editor().edits, 1, '只写入一次');

    const after = await readPermissionComposition(profile.profileContext, { hostModules: host, ownPatchPath: OWN_PATCH });
    assert.deepEqual(Object.keys(after.current.presets), ['read-only', 'workspace-write', 'danger-full-access', 'auto-approve']);
    assert.equal(after.current.defaultPreset, 'read-only');
    assert.deepEqual(after.current.presets['auto-approve'], after.expectedSpec);
    assert.deepEqual(after.current.presets['read-only'], { sandbox: 'read-only', approval: 'ask' });
    assert.equal(after.current.presets['workspace-write'].sandbox, 'workspace-write');
    assert.equal(after.current.presets['danger-full-access'].approval, 'never');
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('取消预览后确认返回 stale，不再写入', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const repair = world.repair();
    const preview = await repair.preview({}, PAGE, {});
    assert.equal(preview.status, REPAIR_STATUS.PREVIEW);
    assert.equal((await repair.cancel({}, PAGE, preview.operationId)).status, REPAIR_STATUS.CANCELLED);
    const after = await repair.confirm({}, PAGE, preview.operationId);
    assert.equal(after.status, REPAIR_STATUS.STALE);
    assert.equal(world.editor().edits, 0);
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('确认前依次进入空闲 Agent 维护，维护期间仍能完成写入并退出', async () => {
  const profile = makeProfile();
  const session = {
    id: 's1',
    seq: 1,
    readonlyView: () => ({
      getState: () => ({
        value: { preset: null, sandbox: 'read-only', approval: 'ask', seeded: true },
        meta: { seq: 0, stateVersion: 2, registered: true },
      }),
    }),
  };
  const agent = {
    id: 'a1',
    session,
    status: 'idle',
    phase: { kind: 'idle' },
    inbox: { hasPending: false },
    entered: 0,
    async runMaintenance(job) {
      this.entered += 1;
      this.phase = { kind: 'maintenance' };
      try { return await job(new AbortController().signal); } finally { this.phase = { kind: 'idle' }; }
    },
  };
  const world = await makeWorld(profile.profileContext, { sessions: [session], agents: [agent] });
  try {
    const repair = world.repair();
    const preview = await repair.preview({}, PAGE, {});
    assert.equal(preview.status, REPAIR_STATUS.PREVIEW);
    const result = await repair.confirm({}, PAGE, preview.operationId);
    assert.equal(result.status, REPAIR_STATUS.ADDED);
    assert.equal(agent.entered, 1);
    assert.equal(agent.phase.kind, 'idle');
    assert.equal(world.editor().edits, 1);
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('本机 Web 入口：connection/request 标记与 RPC 方法名同源，state/preview/confirm/cancel 都不再因短名被拒', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext, { localWeb: true });
  try {
    const repair = world.repair();
    const state = await world.localRequest('presetRepairState', () => repair.state(world.invocation('presetRepairState'), {}));
    assert.equal(state.status, REPAIR_STATUS.OLD_TABLE, `真实 POST 路由与同名 Remote 方法应通过本机入口检查（${state.reason ?? ''}）`);
    assert.equal(state.canAdd, true);

    // 反例：同一路径的标记是 presetRepairState，但调用声明成短名 state 时必须被拒。
    const mismatched = await world.localRequest('presetRepairState', () => repair.state(world.invocation('state'), {}));
    assert.equal(mismatched.status, REPAIR_STATUS.NOT_WRITABLE);
    assert.equal(mismatched.reason, 'wrong-method');

    const preview = await world.localRequest('presetRepairPreview', () => repair.preview(world.invocation('presetRepairPreview'), PAGE, {}));
    assert.equal(preview.status, REPAIR_STATUS.PREVIEW);
    const cancelled = await world.localRequest('presetRepairCancel', () => repair.cancel(world.invocation('presetRepairCancel'), PAGE, preview.operationId));
    assert.equal(cancelled.status, REPAIR_STATUS.CANCELLED);
    const confirmed = await world.localRequest('presetRepairConfirm', () => repair.confirm(world.invocation('presetRepairConfirm'), PAGE, preview.operationId));
    assert.equal(confirmed.status, REPAIR_STATUS.STALE, '取消后不写入');
    assert.equal(world.editor().edits, 0);
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('宿主官方 auto 存活时按 resolve 的实时声明核对目录，不因配置表没有 auto 而拒绝补项', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const base = world.holder.permissionPresets;
    const live = new PermissionPresetService(world.composition().current);
    live.extraNames = ['auto'];
    const resolveConfigured = base.resolve.bind(base);
    live.resolve = (name) => (name === 'auto'
      ? { sandbox: 'danger-full-access', approval: 'never', name: '自动审查', description: '官方自动审查' }
      : resolveConfigured(name));
    world.holder.permissionPresets = live;
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.OLD_TABLE, '官方 auto 的实时名称不应被当成配置表里的匿名项');
    assert.equal(state.canAdd, true);
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('预览核对当前会话权限：缺 auto-approve 时补入会改变已有会话，拒绝写入', async () => {
  const profile = makeProfile();
  const session = {
    id: 's1',
    seq: 1,
    readonlyView: () => ({
      getState: () => ({
        value: { preset: 'auto-approve', sandbox: 'workspace-write', approval: 'ask', seeded: true },
        meta: { seq: 0, stateVersion: 2, registered: true },
      }),
    }),
  };
  const agent = { id: 'a1', session, status: 'idle', phase: { kind: 'idle' }, inbox: { hasPending: false } };
  const world = await makeWorld(profile.profileContext, { sessions: [session], agents: [agent] });
  try {
    // 让 current(session) 与模块的 derive 一致：session 替身没有真实服务，只验证会话核对到 would-change。
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.OLD_TABLE);
    const preview = await repair.preview({}, PAGE, {});
    assert.equal(preview.status, REPAIR_STATUS.WOULD_CHANGE);
    assert.ok(!('operationId' in preview));
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('ISS-702：运行中才启用需重启时状态先报 not-ready/restart-required，不误报权限服务缺失', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const repair = world.repair({ installStatus: () => ({ status: 'restart-required', reason: 'enabled-after-host-start' }) });
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.NOT_READY);
    assert.equal(state.reason, 'restart-required');
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('not-ready 必带原因：服务缺失透传具体原因，未知异常带截断消息', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const missing = world.holder.settings;
    delete world.holder.settings;
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.NOT_READY);
    assert.equal(state.reason, 'settings-missing');
    world.holder.settings = missing;

    const broken = world.repair();
    broken.settingsWritable = () => { throw new Error('boom settings'); };
    const failed = await broken.state({}, {});
    assert.equal(failed.status, REPAIR_STATUS.NOT_READY);
    assert.equal(failed.reason, 'boom settings');
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('already-present 先于 inspectCatalog：目录含有效 auto-approve 即判在场，组合不可读仍判在场并记 reason', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const service = world.holder.permissionPresets;
    service.config.presets['auto-approve'] = structuredClone(world.composition().expectedSpec);
    // 让旧路径的写前核对必定失败（entry.fiber 缺失会抛 not-ready）：在场判定不得依赖它。
    world.editor().entry.fiber = undefined;
    const repair = world.repair();
    const present = await repair.state({}, {});
    assert.equal(present.status, REPAIR_STATUS.ALREADY_PRESENT, `已装好 auto-approve 不应报无法确认（${JSON.stringify(present)}）`);
    assert.ok(!('reason' in present));

    // 配置文件不可读：仍按目录只读判定在场，只跳过 expectedSpec 比较，并给出 reason。
    writeFileSync(join(profile.profileContext.dir, 'package.json'), '{ broken json', 'utf8');
    const unreadable = await repair.state({}, {});
    assert.equal(unreadable.status, REPAIR_STATUS.ALREADY_PRESENT);
    assert.equal(unreadable.reason, 'composition-unreadable');
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('目录含同名 auto-approve 但设置不同 → same-name，不覆盖', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    const service = world.holder.permissionPresets;
    service.config.presets['auto-approve'] = { ...structuredClone(world.composition().expectedSpec), name: '其他设置' };
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.SAME_NAME);
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('写前核对只在确认时执行：缺项状态/预览照常给出，确认阶段核出条目未活动并带原因', async () => {
  const profile = makeProfile();
  const world = await makeWorld(profile.profileContext);
  try {
    world.editor().entry.fiber = { state: 0 };
    const repair = world.repair();
    const state = await repair.state({}, {});
    assert.equal(state.status, REPAIR_STATUS.OLD_TABLE);
    assert.equal(state.canAdd, true);
    const preview = await repair.preview({}, PAGE, {});
    assert.equal(preview.status, REPAIR_STATUS.PREVIEW);
    const confirmed = await repair.confirm({}, PAGE, preview.operationId);
    assert.equal(confirmed.status, REPAIR_STATUS.NOT_READY);
    assert.equal(confirmed.reason, 'permission-entry-not-active');
    assert.equal(world.editor().edits, 0, '核对失败不写入');
  } finally {
    await world.dispose();
    rmSync(profile.root, { recursive: true, force: true });
  }
});

test('V1：确认阶段把调用方 { ctx } 包装交给 resolveCtx，不直接读取宿主 ctx 的 ctx 属性', () => {
  const hostCtx = new Proxy({}, {
    get(_target, key) {
      if (key === 'ctx') throw new Error('cannot get property "ctx" without inject');
      return undefined;
    },
  });
  const repair = createPresetRepair(hostCtx, {});
  // 旧实现把 options.access.ctx 先解包成宿主 ctx，再交给 resolveCtx，后者读 ctx.ctx 会在 Cordis
  // 代理上抛错；正确的 access 包装应只解一层 { ctx: hostCtx }。
  assert.equal(repair.resolveCtx({ ctx: hostCtx }), hostCtx);
  assert.equal(repair.resolveCtx(undefined), hostCtx);
});
