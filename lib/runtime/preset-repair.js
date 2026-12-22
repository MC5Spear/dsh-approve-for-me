/**
 * dsh-approve-for-me — 用户确认后补入缺失的 `auto-approve` 预设（design §11.3）。
 *
 * 本模块只通过宿主配置服务读写：读取用 `@deepseek-ai/dsh-app-boot` 的只读组合助手，
 * 写入只用 `configEditor.edit(entry, change)`。不解析、不改写用户 YAML，不由插件保存备份。
 * 核对、预览、确认和取消的状态放在插件作用域，不随 `permissionPresets` 重挂销毁。
 *
 * 这个模块是独立的：桥只把当前调用上下文传进来，模块自己核对发起页、本机 Web 入口和
 * 已加载官方服务。测试可注入下面的 services/appBoot 依赖，生产装配不注入替身。
 * @module dsh-approve-for-me/runtime/preset-repair
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync, realpathSync, statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const OFFICIAL_PERMISSION_NAME = '@deepseek-ai/dsh-permission-presets';
const PERMISSION_ID = 'permission';
const AUTO_ID = 'auto-approve';
/** 宿主官方自动审查的固定预设名；只在 registerAuto 存活时出现在目录里。 */
const OFFICIAL_AUTO_ID = 'auto';
const AUTO_LABEL = '自动审批';
const PROFILE_PATCH = 'cordis.patch.yml';
const CUA_RETIRED = '@deepseek-ai/dsh-cua-bundle';
const OWN_PATCH_PATH = fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url));
// 键必须是同名 Remote 方法：`connection/request` 的标记与 `ctx.invocation.request.method`
// 都按这同一个 RPC 方法名核对。键写成 state/preview 等短名会让本机入口检查永远不匹配。
const ENDPOINTS = Object.freeze({
  presetRepairState: '/api/approveForMe/presetRepairState',
  presetRepairPreview: '/api/approveForMe/presetRepairPreview',
  presetRepairConfirm: '/api/approveForMe/presetRepairConfirm',
  presetRepairCancel: '/api/approveForMe/presetRepairCancel',
});
const METHOD_FOR_PATH = new Map(Object.entries(ENDPOINTS).map(([method, path]) => [path, method]));
const FORWARDING_HEADERS = Object.freeze([
  'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port',
  'x-real-ip', 'via', 'proxy-connection', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip',
]);
const PERMISSION_STATE_KEYS = Object.freeze(['preset', 'sandbox', 'approval', 'seeded']);
const OP_TTL_MS = 5 * 60_000;

/** 可上报给页面的状态；页面据此选需求 §6.4.8 原文，不拼接技术错误。 */
export const REPAIR_STATUS = Object.freeze({
  MISSING: 'missing', OLD_TABLE: 'old-table', CATALOG_UNREADABLE: 'catalog-unreadable',
  ALREADY_PRESENT: 'already-present', SAME_NAME: 'same-name', NOT_WRITABLE: 'not-writable',
  NOT_READY: 'not-ready', CANNOT_CONFIRM: 'cannot-confirm', SHARED_CONTROL: 'shared-control',
  WOULD_CHANGE: 'would-change', UNSAFE_NOW: 'unsafe-now', RESTART_NEEDED: 'restart-needed',
  STALE: 'stale', PREVIEW: 'preview', ADDED: 'added', WRITTEN_NOT_EFFECTIVE: 'written-not-effective',
  NOT_ADDED: 'not-added', UNKNOWN: 'unknown', RECOVERY_FAILED: 'recovery-failed',
  CANCELLED: 'cancelled',
});

/** 内部停机原因，带状态与可选日志说明；`detail` 不发给页面。 */
export class RepairStop extends Error {
  constructor(status, detail = undefined) {
    super(detail === undefined ? status : String(detail));
    this.name = 'RepairStop';
    this.status = status;
    this.detail = detail;
  }
}

const stop = (status, detail) => new RepairStop(status, detail);
const safeGet = (fn) => {
  try { return fn(); } catch { return undefined; }
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const plain = (value) => isObject(value) && Object.getPrototypeOf(value) === Object.prototype;
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const deep = (a, b) => isDeepStrictEqual(a, b);
const clone = (value) => structuredClone(value);
const entriesOf = (value) => (plain(value) ? Object.entries(value) : []);
const keysOf = (value) => (plain(value) ? Object.keys(value) : []);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** 得到的条目列表按宿主 `flatten` 的方式展开（组配置里的条目也是条目）。 */
function flattenRows(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => [
    row,
    ...(row?.group && Array.isArray(row.config) ? flattenRows(row.config) : []),
  ]);
}

/** 递归找插入声明里的某个 id；用于确认权限行不是由共享/启动层新插入的。 */
function insertedHasId(list, id) {
  for (const row of Array.isArray(list) ? list : []) {
    if (row?.id === id) return true;
    if (row?.group && Array.isArray(row.config) && insertedHasId(row.config, id)) return true;
  }
  return false;
}

/** 一个补丁是否按 id/名字作用于某行（与配置编辑器 matchesOverride 的语义一致）。 */
function patchTargetsRow(patch, id, name) {
  return patch?.id === id && patch.insert === undefined && (!patch.name || patch.name === name);
}

/** 补丁是否实际覆盖该行的 config；不传 name 时按任意同名行算。 */
function patchOverridesConfig(patch, id, name) {
  return patchTargetsRow(patch, id, name) && hasOwn(patch, 'config');
}

/** 只保留 PresetSpec 的四个已知字段，用于和运行时目录比较；额外字段说明语义未知。 */
function presetSpecShape(spec) {
  const out = {};
  for (const key of ['sandbox', 'approval', 'name', 'description']) {
    if (hasOwn(spec, key)) out[key] = spec[key];
  }
  return out;
}

function validPresetSpec(spec, { full = false } = {}) {
  if (!plain(spec)) return false;
  if (typeof spec.sandbox !== 'string' || typeof spec.approval !== 'string') return false;
  if (full && typeof spec.name !== 'string') return false;
  if (full && typeof spec.description !== 'string') return false;
  for (const key of keysOf(spec)) {
    if (!['sandbox', 'approval', 'name', 'description'].includes(key)) return false;
  }
  return true;
}

/** 插件当前接管名单；配置读取失败时返回空，不猜默认值。 */
function triggerPresetsOf(config) {
  const cfg = config?.trigger?.presets;
  return Array.isArray(cfg) ? cfg.filter(item => typeof item === 'string') : [];
}

/**
 * 生成不可预测的一次性操作标识。只在插件内存里保留；不写 URL、日志或共享缓存。
 * @param {() => Buffer} random - 测试注入的随机源。
 * @returns {string}
 */
function operationId(random = () => randomBytes(32)) {
  const bytes = random();
  return Buffer.from(bytes).toString('hex');
}

/** 页面自己生成的随机关联值；服务端只校验形状，不信任内容。 */
function validPageId(value) {
  if (typeof value !== 'string' || value.length < 16 || value.length > 160) return false;
  if (!/^[A-Za-z0-9._~-]+$/.test(value)) return false;
  return true;
}

/** 只比较同一次操作中可比较的修订值；文件缺席也保留父目录身份。 */
function identityOf(path) {
  try {
    const st = statSync(path, { bigint: true });
    return {
      exists: true,
      dev: String(st.dev),
      ino: String(st.ino),
      mode: Number(st.mode),
      nlink: String(st.nlink),
      size: String(st.size),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false };
    return undefined;
  }
}

/** 文件内容摘要；读取失败返回 undefined，不把不可读当作未变。 */
function fileRevision(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false };
    return undefined;
  }
  let hash;
  try { hash = createHash('sha256').update(text).digest('hex'); } catch { return undefined; }
  return { exists: true, size: Buffer.byteLength(text), hash, identity: identityOf(path) };
}

/** 目录不存在时用最近存在父级加末段核身份；目标缺席也要拒绝父级被替换或链接。 */
function realPathOf(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') return undefined;
    let parent = dirname(path);
    const parts = [basename(path)];
    while (true) {
      try {
        return join(realpathSync.native(parent), ...parts);
      } catch (parentError) {
        if (parentError?.code !== 'ENOENT') return undefined;
        const next = dirname(parent);
        if (next === parent) return undefined;
        parts.unshift(basename(parent));
        parent = next;
      }
    }
  }
}

function canonicalPath(path) {
  try { return realpathSync.native(path) === path; } catch { return false; }
}

/** 真实路径相同或（在文件存在时）同一设备文件。 */
function sameFile(a, b) {
  if (a === undefined || b === undefined) return false;
  if (a === b) return true;
  const ida = identityOf(a);
  const idb = identityOf(b);
  return ida?.exists === true && idb?.exists === true && ida.dev === idb.dev && ida.ino === idb.ino;
}

/**
 * 核对目标文件在其 profile 内且不是共享/链接/重解析/硬链接别名。
 * 只做只读 stat/realpath/access；不试写。
 * @param {{dir: string, patchPath: string, home: string, overlayPaths: string[]}} profile
 * @param {{bundlePatchPaths: string[], ownPatchPath: string, sharedPaths: string[]}} source
 * @returns {{target: object, parentIdentity: object}}
 * @throws {RepairStop}
 */
function verifyTargetPath(profile, source) {
  if (!isNonEmptyString(profile?.dir) || !isNonEmptyString(profile?.patchPath) || !isNonEmptyString(profile?.home)) {
    throw stop(REPAIR_STATUS.NOT_READY, 'profile-context-incomplete');
  }
  if (!isAbsolute(profile.dir) || !isAbsolute(profile.patchPath) || !isAbsolute(profile.home)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-path-not-absolute');
  }
  const expected = join(profile.dir, PROFILE_PATCH);
  if (resolve(profile.patchPath) !== resolve(expected)) {
    throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-not-in-profile');
  }
  const realDir = realPathOf(profile.dir);
  const realTarget = realPathOf(expected);
  if (realDir === undefined || realTarget === undefined || dirname(realTarget) !== realDir) {
    throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-parent-identity-mismatch');
  }
  // 配置目录和它的每一级父目录不能是链接、联接或重解析别名；正常 profile 位于普通目录中。
  let cursor = profile.dir;
  while (true) {
    let st;
    try { st = lstatSync(cursor); } catch (error) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `profile-dir-unreadable:${error?.code ?? 'unknown'}`);
    }
    if (st.isSymbolicLink()) throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-dir-is-link');
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  let targetStat;
  try { targetStat = lstatSync(profile.patchPath); } catch (error) {
    if (error?.code !== 'ENOENT') throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `profile-patch-unreadable:${error?.code ?? 'unknown'}`);
  }
  if (targetStat?.isSymbolicLink()) throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-is-link');
  if (targetStat && !targetStat.isFile()) throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-not-file');
  if (targetStat && Number(targetStat.nlink) > 1) throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-hardlinked');
  const shared = [
    ...(Array.isArray(source?.bundlePatchPaths) ? source.bundlePatchPaths : []),
    ...(Array.isArray(source?.sharedPaths) ? source.sharedPaths : []),
    source?.ownPatchPath,
    join(profile.home, PROFILE_PATCH),
  ].filter(isNonEmptyString);
  for (const candidate of shared) {
    if (sameFile(profile.patchPath, candidate) || (realPathOf(profile.patchPath) === realPathOf(candidate))) {
      throw stop(REPAIR_STATUS.SHARED_CONTROL, 'profile-patch-aliases-shared-file');
    }
  }
  const parentIdentity = identityOf(profile.dir);
  if (parentIdentity?.exists !== true) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-dir-identity-unreadable');
  // 只读权限检查：能读并不代表能写；反过来，无法访问也不能声称可写。
  let writable = false;
  try {
    accessSync(profile.patchPath, fsConstants.W_OK);
    writable = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw stop(REPAIR_STATUS.NOT_WRITABLE, `profile-patch-not-writable:${error?.code ?? 'unknown'}`);
  }
  if (targetStat === undefined) {
    try {
      accessSync(profile.dir, fsConstants.W_OK);
      writable = true;
    } catch (error) {
      throw stop(REPAIR_STATUS.NOT_WRITABLE, `profile-dir-not-writable:${error?.code ?? 'unknown'}`);
    }
  }
  if (!writable) throw stop(REPAIR_STATUS.NOT_WRITABLE, 'profile-patch-not-writable');
  return {
    target: {
      path: profile.patchPath,
      expectedPath: expected,
      identity: targetStat === undefined ? { exists: false } : identityOf(profile.patchPath),
    },
    parentIdentity,
  };
}

/** 从宿主程模块动态载入只读组合助手；失败按服务未就绪。 */
async function loadHostModules(injected) {
  if (injected !== undefined) return injected;
  try {
    const [appBoot, official] = await Promise.all([
      import('@deepseek-ai/dsh-app-boot'),
      import('@deepseek-ai/dsh-official-bundles'),
    ]);
    return { appBoot, official };
  } catch (error) {
    throw stop(REPAIR_STATUS.NOT_READY, `host-modules-unavailable:${String(error?.message ?? error)}`);
  }
}

/**
 * 只读地重做 `profile-context.ts` / `loadProfileDirectory` 的组合，不调用会迁移的入口。
 * 先核对清单的退役/CUA 条件，再逐包按同版平台/兼容/补丁路径读取；用户和 home/启动层
 * 由宿主解析，插件只接收解析结果。
 * @returns {Promise<object>}
 */
export async function readPermissionComposition(profileContext, options = {}) {
  const host = await loadHostModules(options.hostModules);
  const appBoot = host.appBoot;
  const official = host.official;
  const profile = profileContext;
  if (!isNonEmptyString(profile?.dir) || !isNonEmptyString(profile?.installAnchor) || !isNonEmptyString(profile?.home)) {
    throw stop(REPAIR_STATUS.NOT_READY, 'profile-context-incomplete');
  }
  const dir = profile.dir;
  let manifest;
  try { manifest = appBoot.readProfileManifest('dsh', dir); } catch (error) {
    throw stop(REPAIR_STATUS.NOT_READY, `profile-manifest-unreadable:${String(error?.message ?? error)}`);
  }
  const bundles = manifest?.dsh?.profile?.bundles ?? [];
  if (!Array.isArray(bundles) || !bundles.every(isNonEmptyString)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-bundles-invalid');
  }
  const retired = official?.RETIRED_BUNDLES;
  const migrationRisk = bundles.some(name => retired?.has?.(name) === true || name === CUA_RETIRED)
    || hasOwn(manifest?.dependencies ?? {}, CUA_RETIRED);
  if (migrationRisk) throw stop(REPAIR_STATUS.WOULD_CHANGE, 'profile-migration-condition-present');

  const exemptions = bundles.length === 0 ? {} : safeGet(() => appBoot.readProfileVersionExemptions(dir));
  if (exemptions === undefined) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-exemptions-unreadable');
  const layers = [];
  const skipped = [];
  for (const packageName of bundles) {
    try {
      const packageDir = appBoot.resolveBundleDir('dsh', packageName, profile.installAnchor, dir);
      const bundleManifest = appBoot.readProfileManifest('dsh', packageDir);
      const bundle = bundleManifest?.dsh?.bundle;
      if (bundle === undefined) throw new Error('bundle-declaration-missing');
      appBoot.assertBundlePlatform(bundle.platforms, process.platform);
      const issue = appBoot.evaluatePluginCompatibility(bundleManifest, exemptions);
      if (issue !== undefined && !issue.exempted) throw new Error('bundle-incompatible');
      const patchPaths = appBoot.bundlePatchPaths(packageDir, bundle);
      const patches = patchPaths.flatMap(patchPath => appBoot.loadOverlayPatches('dsh', patchPath));
      layers.push({ packageName, packageDir, patchPaths, patches });
    } catch (error) {
      skipped.push({ packageName, reason: String(error?.message ?? error) });
    }
  }
  const patchPath = join(dir, PROFILE_PATCH);
  let profilePatches;
  try {
    profilePatches = existsSync(patchPath) ? appBoot.loadOverlayPatches('dsh', patchPath) : [];
  } catch (error) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `profile-patches-unreadable:${String(error?.message ?? error)}`);
  }
  const homePatchPath = join(profile.home, PROFILE_PATCH);
  let homePatches;
  try { homePatches = appBoot.loadOptionalPatches('dsh', homePatchPath) ?? []; } catch (error) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `home-patches-unreadable:${String(error?.message ?? error)}`);
  }
  const overlayPaths = Array.isArray(profile.overlayPaths) ? profile.overlayPaths : [];
  if (!overlayPaths.every(isNonEmptyString)) throw stop(REPAIR_STATUS.NOT_READY, 'overlay-paths-invalid');
  const overlayPatches = [];
  for (const overlayPath of overlayPaths) {
    try { overlayPatches.push(...appBoot.loadOverlayPatches('dsh', overlayPath)); } catch (error) {
      throw stop(REPAIR_STATUS.SHARED_CONTROL, `overlay-unreadable:${String(error?.message ?? error)}`);
    }
  }
  const bundlePatches = layers.flatMap(layer => layer.patches);
  const basePatches = [...bundlePatches, ...profilePatches, ...homePatches, ...overlayPatches];
  const effective = flattenRows(safeGet(() => appBoot.composeEntries([basePatches])) ?? []);
  const permissionRows = effective.filter(row => row?.id === PERMISSION_ID);
  if (permissionRows.length !== 1) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-row-not-unique');
  const permissionRow = permissionRows[0];
  if (permissionRow.name !== OFFICIAL_PERMISSION_NAME || permissionRow.disabled === true || permissionRow.group === true) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-row-not-official');
  }
  if (!plain(permissionRow.config)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-config-not-object');
  const current = clone(permissionRow.config);

  // 主写入层必须是 profile patch 对包表的单次直接覆盖；共享/启动层不能先改这一行。
  const profileConfigPatches = profilePatches.filter(patch => patchOverridesConfig(patch, PERMISSION_ID, permissionRow.name));
  if (profileConfigPatches.length !== 1) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-override-not-unique');
  if (profilePatches.some(patch => patch?.insert !== undefined && insertedHasId(patch.insert, PERMISSION_ID))) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'profile-inserts-permission-row');
  }
  if (homePatches.some(patch => patch?.id === PERMISSION_ID || (patch?.insert !== undefined && insertedHasId(patch.insert, PERMISSION_ID)))) {
    throw stop(REPAIR_STATUS.SHARED_CONTROL, 'home-patch-controls-permission');
  }
  if (overlayPatches.some(patch => patch?.id === PERMISSION_ID || (patch?.insert !== undefined && insertedHasId(patch.insert, PERMISSION_ID)))) {
    throw stop(REPAIR_STATUS.SHARED_CONTROL, 'overlay-controls-permission');
  }
  // 从组合中去掉 profile 的所有 permission.config 覆盖，得到宿主会传给 change() 的 inherited。
  const strippedProfile = profilePatches.map((patch) => {
    if (!patchOverridesConfig(patch, PERMISSION_ID, permissionRow.name)) return patch;
    const rest = { ...patch };
    Reflect.deleteProperty(rest, 'config');
    return rest;
  });
  // 配置编辑器在无 home 覆盖时的 inherited = 包层 + 去掉本行 config 的 profile 层；
  // home/启动层不应参与这个比较，若它们实际改了本行，前面已按共享控制拒绝。
  const inheritedRows = flattenRows(safeGet(() => appBoot.composeEntries([[...bundlePatches, ...strippedProfile]])) ?? []);
  const inheritedRow = inheritedRows.find(row => row?.id === PERMISSION_ID);
  if (inheritedRow === undefined) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'inherited-permission-row-missing');
  if (!plain(inheritedRow.config)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'inherited-config-not-object');
  const inherited = clone(inheritedRow.config);

  // 本包的完整声明（名、说明、sandbox、approval）只能来自随包分发的补丁。
  let ownPatches;
  try { ownPatches = appBoot.loadOverlayPatches('dsh', options.ownPatchPath ?? OWN_PATCH_PATH); } catch (error) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `own-patch-unreadable:${String(error?.message ?? error)}`);
  }
  const ownPermission = ownPatches.find(patch => patch?.id === PERMISSION_ID && patch?.insert === undefined);
  const expectedSpec = ownPermission?.config?.presets?.[AUTO_ID];
  if (!validPresetSpec(expectedSpec, { full: true })
    || expectedSpec.sandbox !== 'workspace-write' || expectedSpec.approval !== 'ask') {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'own-auto-declaration-invalid');
  }
  if (!plain(inherited.presets) || !plain(inherited.presets[AUTO_ID])) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'package-layer-auto-missing');
  }
  if (!deep(presetSpecShape(inherited.presets[AUTO_ID]), presetSpecShape(expectedSpec)) || keysOf(inherited.presets[AUTO_ID]).some(key => !['sandbox', 'approval', 'name', 'description'].includes(key))) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'package-layer-auto-differs');
  }
  const inheritedKeys = keysOf(inherited.presets);
  const firstWorkspace = inheritedKeys.findIndex(key => inherited.presets[key]?.sandbox === 'workspace-write' && inherited.presets[key]?.approval === 'ask');
  if (firstWorkspace < 0 || firstWorkspace >= inheritedKeys.indexOf(AUTO_ID)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'package-layer-no-earlier-workspace-match');
  }
  if (!plain(current.presets)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'current-presets-not-object');
  for (const key of keysOf(current.presets)) {
    if (!validPresetSpec(current.presets[key])) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'current-preset-spec-invalid');
  }
  const currentKeys = keysOf(current.presets);
  if (hasOwn(current, 'defaultPreset') && typeof current.defaultPreset !== 'string') {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'current-default-preset-invalid');
  }
  const targetPath = verifyTargetPath(profile, {
    bundlePatchPaths: layers.flatMap(layer => layer.patchPaths),
    ownPatchPath: options.ownPatchPath ?? OWN_PATCH_PATH,
    sharedPaths: [homePatchPath, ...overlayPaths],
  });

  const fileRevision = (path) => fileRevisionOf(path);
  const revision = {
    manifest: fileRevision(join(dir, 'package.json')),
    profilePatch: fileRevision(patchPath),
    homePatch: fileRevision(homePatchPath),
    overlays: overlayPaths.map(path => ({ path, revision: fileRevision(path) })),
    bundlePatches: layers.flatMap(layer => layer.patchPaths.map(path => ({ path, revision: fileRevision(path) }))),
    compatibility: fileRevision(join(dir, 'compatibility.json')),
    ownPatch: fileRevision(options.ownPatchPath ?? OWN_PATCH_PATH),
    targetIdentity: targetPath.target.identity,
    parentIdentity: targetPath.parentIdentity,
    skipped: skipped.map(item => item.packageName),
  };
  return {
    profile: { dir, patchPath, home: profile.home, installAnchor: profile.installAnchor, name: basename(dir) },
    manifest,
    bundles,
    layers,
    skipped,
    profilePatches,
    homePatches,
    overlayPatches,
    permissionRow,
    current,
    inherited,
    expectedSpec,
    targetPath,
    targetFile: patchPath,
    revision,
    currentKeys,
  };
}

function fileRevisionOf(path) { return fileRevision(path); }

/** 读实际已加载的官方服务与活动条目；同时核目录形状。 */
function inspectRuntimeServices(ctx, options = {}) {
  const services = options.services ?? {};
  const get = (name) => (typeof services === 'function' ? services(name) : services[name])
    ?? safeGet(() => ctx?.get?.(name)) ?? safeGet(() => ctx?.[name]);
  const permissionPresets = get('permissionPresets');
  const configEditor = get('configEditor');
  const profileContext = get('profileContext');
  const settings = get('settings');
  const connection = get('connection');
  const webServer = get('webServer');
  const launchEnvironment = get('launchEnvironment');
  if (permissionPresets === undefined || permissionPresets === null || typeof permissionPresets.catalog !== 'function'
    || typeof permissionPresets.resolve !== 'function' || typeof permissionPresets.current !== 'function') {
    return { status: REPAIR_STATUS.NOT_READY, detail: 'permission-service-missing' };
  }
  if (configEditor === undefined || configEditor === null || typeof configEditor.edit !== 'function' || typeof configEditor.entries !== 'function') {
    return { status: REPAIR_STATUS.NOT_READY, detail: 'config-editor-missing' };
  }
  if (profileContext === undefined || profileContext === null) return { status: REPAIR_STATUS.NOT_READY, detail: 'profile-context-missing' };
  if (settings === undefined || settings === null) return { status: REPAIR_STATUS.NOT_READY, detail: 'settings-missing' };
  if (settings.writable !== true) return { status: REPAIR_STATUS.NOT_WRITABLE, detail: 'settings-not-writable' };
  return { permissionPresets, configEditor, profileContext, settings, connection, webServer, launchEnvironment };
}

/**
 * 核对实际目录与原始有序表是否一致，并找唯一活动 permission 条目。
 * @returns {{entry: object, service: object, catalog: object, table: object, keys: string[], defaultPreset: string}}
 * @throws {RepairStop}
 */
function inspectCatalog(permissionPresets, configEditor, profile, composition, options = {}) {
  let catalog;
  try { catalog = permissionPresets.catalog(); } catch (error) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, `catalog-unreadable:${String(error?.message ?? error)}`);
  }
  if (!isObject(catalog) || !Array.isArray(catalog.options) || !Array.isArray(catalog.defaultOptions)) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, 'catalog-shape-invalid');
  }
  const table = safeGet(() => permissionPresets.presets);
  if (!plain(table)) throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, 'catalog-table-unreadable');
  const keys = keysOf(table);
  if (!keys.every(key => deep(presetSpecShape(table[key]), table[key]) && validPresetSpec(table[key]))) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-table-spec-invalid');
  }
  if (!deep(keys, composition.currentKeys)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-order-differs-from-config');
  for (const key of keys) {
    if (!deep(presetSpecShape(table[key]), presetSpecShape(composition.current.presets[key]))) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-values-differ-from-config');
    }
  }
  const namesRaw = safeGet(() => [...permissionPresets.names]);
  if (!Array.isArray(namesRaw)) throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, 'catalog-names-unreadable');
  const names = namesRaw.filter(item => typeof item === 'string');
  if (names.length !== keys.length + (names.includes(OFFICIAL_AUTO_ID) ? 1 : 0)
    || names.slice(0, keys.length).some((name, index) => name !== keys[index])
    || names.slice(keys.length).some(name => name !== OFFICIAL_AUTO_ID)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-names-differ-from-config');
  }
  // 与宿主 PermissionPresetService.optionOf 的字段选择一致：name 缺失回退到键，
  // description 只要不是 undefined 就随目录下发（空串也保留）。官方 auto 不在配置表里，
  // 与宿主同源用 resolve('auto') 取它当前的实时声明，不凭配置表猜名字。
  const expectedOption = (name) => {
    const spec = hasOwn(table, name)
      ? table[name]
      : name === OFFICIAL_AUTO_ID ? safeGet(() => permissionPresets.resolve(name)) : undefined;
    const option = { value: name, name: typeof spec?.name === 'string' ? spec.name : name };
    if (spec?.description !== undefined) option.description = spec.description;
    return option;
  };
  const expectedOptions = names.map(expectedOption);
  if (!deep(catalog.options.map(row => ({ ...row })), expectedOptions)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-options-differ-from-config');
  }
  const expectedDefaults = keys.map(expectedOption);
  if (!deep(catalog.defaultOptions.map(row => ({ ...row })), expectedDefaults)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-defaults-differ-from-config');
  }
  let entry;
  try {
    const rows = configEditor.entries();
    entry = rows.filter(candidate => candidate?.options?.id === PERMISSION_ID)[0];
    if (rows.filter(candidate => candidate?.options?.id === PERMISSION_ID).length !== 1) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'active-entry-not-unique');
    }
  } catch (error) {
    if (error instanceof RepairStop) throw error;
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `config-entry-unreadable:${String(error?.message ?? error)}`);
  }
  if (entry === undefined || entry.options?.name !== OFFICIAL_PERMISSION_NAME) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'active-entry-not-official');
  }
  if (typeof entry.options.config !== 'object' || entry.options.config === null) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'entry-config-missing');
  }
  if (!deep(entry.options.config, composition.current)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'entry-config-differs-from-composition');
  // cordis FiberState.ACTIVE = 2；未活动就不提供写入许可。Cordis 代理对未声明属性可能抛错，
  // 读不到按待确认（不能当作未活动，也不能抛出无原因的 not-ready）。
  const fiberState = safeGet(() => entry.fiber?.state);
  if (fiberState === undefined) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-entry-fiber-unreadable');
  if (fiberState !== 2) throw stop(REPAIR_STATUS.NOT_READY, 'permission-entry-not-active');
  if (options.verifyService === true) {
    const ctorName = safeGet(() => permissionPresets.constructor?.name);
    if (typeof ctorName !== 'string' || ctorName.length === 0) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-service-constructor-unreadable');
    }
    if (ctorName !== 'PermissionPresetService') {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'permission-service-not-official');
    }
  }
  let defaultPreset;
  try { defaultPreset = permissionPresets.defaultPreset; } catch (error) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, `default-preset-unreadable:${String(error?.message ?? error)}`);
  }
  if (!isNonEmptyString(defaultPreset) || !hasOwn(table, defaultPreset)) {
    throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'default-preset-invalid');
  }
  if (catalog.defaultPreset !== defaultPreset) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-default-differs-from-service');
  return { entry, service: permissionPresets, catalog, table, keys, defaultPreset };
}

/**
 * 只读目录快照（不执行写前核对）：页面状态/预览只用它判定在场与生成预览指纹；
 * catalog() 读不到或形状不符按 catalog-unreadable，presets 读不到按 catalog-table-unreadable。
 */
function readCatalogSnapshot(permissionPresets) {
  let catalog;
  try {
    catalog = permissionPresets.catalog();
  } catch (error) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, `catalog-unreadable:${String(error?.message ?? error)}`);
  }
  if (!isObject(catalog) || !Array.isArray(catalog.options) || !Array.isArray(catalog.defaultOptions)) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, 'catalog-shape-invalid');
  }
  const table = safeGet(() => permissionPresets.presets);
  if (!plain(table)) throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, 'catalog-table-unreadable');
  let defaultPreset;
  try { defaultPreset = permissionPresets.defaultPreset; } catch (error) {
    throw stop(REPAIR_STATUS.CATALOG_UNREADABLE, `default-preset-unreadable:${String(error?.message ?? error)}`);
  }
  return { service: permissionPresets, catalog, table, keys: keysOf(table), defaultPreset };
}

/**
 * 把当前组合和实际目录合成一个安全核对结果；不写任何东西（design §9.2）。
 *
 * - 先看安装态（ISS-702）：运行中才启用、需重启时立即给 not-ready/restart-required；
 * - 再只读判定 `auto-approve` 是否已在目录且声明完整有效（不依赖配置文件可读）：已在场直接
 *   already-present；组合可读时再比较 `expectedSpec`（不符 → same-name），不可读时跳过该比较并记
 *   `composition-unreadable`。此路径不执行 inspectCatalog，避免 Cordis 代理读取未声明属性导致 V1 误报；
 * - 写前核对 inspectCatalog 只在确认写入（`verifyWrite`）或写入后只读核对（`allowAuto`）时执行；
 *   页面状态与预览只取目录快照，不因写前核对项提前判为无法确认。
 */
async function inspectState(ctx, options = {}, { allowAuto = false, verifyWrite = false } = {}) {
  if (typeof options.installStatus === 'function') {
    const install = safeGet(() => options.installStatus(), undefined);
    if (install?.status === 'restart-required') throw stop(REPAIR_STATUS.NOT_READY, 'restart-required');
  }
  const runtime = inspectRuntimeServices(ctx, options);
  if (!isObject(runtime) || runtime.status !== undefined) {
    throw stop(runtime.status ?? REPAIR_STATUS.NOT_READY, runtime.detail);
  }
  const snapshot = readCatalogSnapshot(runtime.permissionPresets);
  if (!allowAuto && snapshot.catalog.options.some(row => row?.value === AUTO_ID)
    && validPresetSpec(snapshot.table[AUTO_ID], { full: true })) {
    let composition;
    try {
      composition = await readPermissionComposition(runtime.profileContext, options);
    } catch {
      throw stop(REPAIR_STATUS.ALREADY_PRESENT, 'composition-unreadable');
    }
    if (!deep(snapshot.table[AUTO_ID], composition.expectedSpec)) {
      throw stop(REPAIR_STATUS.SAME_NAME, 'same-name-different-settings');
    }
    throw stop(REPAIR_STATUS.ALREADY_PRESENT, 'auto-already-selectable');
  }
  const composition = await readPermissionComposition(runtime.profileContext, options);
  if (!verifyWrite && !allowAuto) return { runtime, composition, catalog: snapshot };
  const catalog = inspectCatalog(runtime.permissionPresets, runtime.configEditor, runtime.profileContext, composition, options);
  if (!allowAuto) {
    if (hasOwn(catalog.table, AUTO_ID)) {
      // 写前核对时目录已有该项：有效且与 expectedSpec 相同 → already-present；不符不覆盖。
      const spec = catalog.table[AUTO_ID];
      if (!validPresetSpec(spec, { full: true }) || !deep(spec, composition.expectedSpec)) {
        throw stop(REPAIR_STATUS.SAME_NAME, 'same-name-different-settings');
      }
      throw stop(REPAIR_STATUS.ALREADY_PRESENT, 'auto-already-selectable');
    }
    if (hasOwn(composition.current.presets, AUTO_ID)) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'raw-table-has-auto-not-in-catalog');
    }
    // 确认缺项来自 profile 的直接覆盖，而不是包层本身缺项或其他层的组合效果。
    if (composition.skipped.length > 0) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'some-bundles-skipped');
    if (!isNonEmptyString(catalog.defaultPreset)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'default-preset-missing');
  } else if (hasOwn(catalog.table, AUTO_ID)) {
    const expectedCatalogKeys = composition.currentKeys.includes(AUTO_ID)
      ? composition.currentKeys
      : [...composition.currentKeys, AUTO_ID];
    if (!deep(keysOf(catalog.table), expectedCatalogKeys)) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'catalog-auto-order-unexpected');
    }
  }
  return { runtime, composition, catalog };
}

/** 检查本机部署与请求来源；标记由 connection/request 观察建立，不信任转发头。 */
function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  const normalized = address.trim().toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackAddress(normalized.slice(7));
  const parts = normalized.split('.');
  return parts.length === 4 && parts.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
    && Number(parts[0]) === 127;
}

function isLoopbackHost(host) {
  if (typeof host !== 'string' || host.length === 0) return false;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === 'localhost' || bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  return isLoopbackAddress(bare);
}

function hostnameOf(hostHeader) {
  if (typeof hostHeader !== 'string') return undefined;
  try {
    const value = new URL(`http://${hostHeader}`).hostname;
    return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  } catch {
    return undefined;
  }
}

function deploymentLocalOnly(runtime, ctx, options = {}) {
  if (options.localDeployment === false) return { ok: false, reason: 'test-disabled' };
  if (options.localDeployment === true) return { ok: true };
  const webServer = runtime?.webServer;
  const connection = runtime?.connection;
  if (webServer === undefined || webServer === null || typeof webServer.host !== 'string' || connection === undefined || connection === null) {
    return { ok: false, reason: 'web-entry-missing' };
  }
  if (!isLoopbackHost(webServer.host)) return { ok: false, reason: 'non-loopback-listener' };
  if (connection.allowsRemoteAuthorities !== false) return { ok: false, reason: 'remote-authorities' };
  const launch = runtime.launchEnvironment;
  if (launch !== undefined && launch !== null && typeof launch.getFrom === 'function') {
    const ssh = launch.getFrom('SSH_CONNECTION', ['process']) ?? launch.getFrom('SSH_TTY', ['process']);
    if (ssh !== undefined && isNonEmptyString(ssh.value)) return { ok: false, reason: 'ssh-launch' };
  } else if (isNonEmptyString(process.env.SSH_CONNECTION) || isNonEmptyString(process.env.SSH_TTY)) {
    return { ok: false, reason: 'ssh-launch' };
  }
  return { ok: true };
}

function deploymentServicesOf(ctx, options = {}) {
  const services = options.services ?? {};
  const get = (name) => (typeof services === 'function' ? services(name) : services[name])
    ?? safeGet(() => ctx?.get?.(name)) ?? safeGet(() => ctx?.[name]);
  return {
    webServer: get('webServer'),
    connection: get('connection'),
    launchEnvironment: get('launchEnvironment'),
  };
}

function inspectLocalRequest(req, ctx, options = {}) {
  if (!req || req.method !== 'POST' || typeof req.url !== 'string') return undefined;
  let pathname;
  try { pathname = new URL(req.url, 'http://local.invalid').pathname; } catch { return undefined; }
  const method = METHOD_FOR_PATH.get(pathname);
  if (method === undefined || req.method !== 'POST') return undefined;
  const headers = req.headers ?? {};
  if (FORWARDING_HEADERS.some(name => isNonEmptyString(headers[name]))) return { method, ok: false, reason: 'forwarding-headers' };
  if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackAddress(req.socket?.localAddress)) {
    return { method, ok: false, reason: 'socket-not-loopback' };
  }
  if (!isLoopbackHost(hostnameOf(headers.host))) return { method, ok: false, reason: 'host-not-loopback' };
  const deployment = deploymentLocalOnly(deploymentServicesOf(ctx, options), undefined, options);
  if (!deployment.ok) return { method, ok: false, reason: deployment.reason };
  return { method, ok: true, path: pathname };
}

/** 由网关注入的调用事实；只接受 owner、本次方法、本次 Peer 和未中止的信号。 */
function invocationOf(ctx) {
  return ctx?.invocation;
}

function ownerInvocationCheck(ctx, method, options = {}) {
  if (options.testOwner === true) return { ok: true, peer: { id: 'test-peer', principal: { kind: 'owner' } }, signal: undefined };
  const invocation = invocationOf(ctx);
  if (invocation === undefined || invocation === null) return { ok: false, reason: 'no-remote-invocation' };
  if (invocation.service !== 'approveForMe') return { ok: false, reason: 'wrong-service' };
  if (invocation.request?.namespace !== 'approveForMe' || invocation.request?.method !== method) {
    return { ok: false, reason: 'wrong-method' };
  }
  if (invocation.peer?.principal?.kind !== 'owner') return { ok: false, reason: 'not-owner' };
  if (invocation.signal?.aborted === true) return { ok: false, reason: 'caller-aborted' };
  return { ok: true, invocation, peer: invocation.peer, signal: invocation.signal };
}

function samePeer(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id;
  return false;
}

/**
 * 核对一次页面操作的全部宿主端口；返回一次性操作对象或抛出可上报状态。
 * 本机状态请求也标记 connection/request，但只有 preview/confirm 能把标记用于写入。
 */
export class PresetRepair {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.options = options;
    this.localStorage = new AsyncLocalStorage();
    this.operations = new Map();
    this.writeTail = Promise.resolve();
    this.timers = new Set();
    this.localDisposer = undefined;
    this.stopped = false;
    this.log = typeof options.log === 'function' ? options.log : () => {};
  }

  /** 注册已认证的本机 Web 请求观察；只标记四条固定 POST 路由。 */
  start() {
    if (this.localDisposer !== undefined || this.ctx === undefined || this.ctx === null || typeof this.ctx.on !== 'function') return;
    const listener = (req, res, next) => {
      const info = inspectLocalRequest(req, this.ctx, this.options);
      if (info === undefined) return next();
      return this.localStorage.run(info, () => next());
    };
    const disposer = this.ctx.on('connection/request', listener);
    if (typeof disposer === 'function') this.localDisposer = disposer;
  }

  stop() {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const op of this.operations.values()) op.aborted = true;
    this.operations.clear();
    if (typeof this.localDisposer === 'function') {
      try { this.localDisposer(); } catch { /* 已由作用域清理 */ }
    }
    this.localDisposer = undefined;
  }

  /** 当前请求是否是受核实的本机入口；只读请求也要排除转发和非回环监听。 */
  localAccess(method) {
    if (this.options.localAccess === false) return { ok: false, reason: 'test-disabled' };
    if (typeof this.options.localAccess === 'function') return this.options.localAccess(method);
    if (this.options.localAccess === true) return { ok: true };
    const marker = this.localStorage.getStore();
    if (marker === undefined || marker.method !== method || marker.ok !== true) {
      return { ok: false, reason: marker?.reason ?? 'not-local-web' };
    }
    const deployment = deploymentLocalOnly(deploymentServicesOf(this.ctx, this.options), undefined, this.options);
    if (!deployment.ok) return { ok: false, reason: deployment.reason };
    return { ok: true };
  }

  /** 只读状态：先取已加载目录和实际服务，再按安全范围决定是否提供添加入口。 */
  async state(access = {}, options = {}) {
    const ctx = this.resolveCtx(access);
    const method = 'presetRepairState';
    const owner = ownerInvocationCheck(ctx, method, this.options);
    if (!owner.ok) return this.notWritable(owner.reason);
    const local = this.localAccess(method);
    if (!local.ok) return this.notWritable(local.reason);
    try {
      const inspected = await inspectState(ctx, this.options);
      if (!this.settingsWritable(inspected.runtime)) return this.notWritable('settings-not-writable');
      const safety = this.safetyState(inspected, options);
      if (safety !== undefined) return safety;
      return {
        status: REPAIR_STATUS.OLD_TABLE,
        canAdd: true,
        profile: inspected.composition.profile.name,
        oldTableOverride: true,
      };
    } catch (error) {
      return this.errorResult(error);
    }
  }

  /**
   * 用户主动要求添加后执行一次核对并生成预览；不写配置。
   * 页面提供随机关联值，服务端返回短期一次性标识。
   */
  async preview(access = {}, pageId, options = {}) {
    const ctx = this.resolveCtx(access);
    const method = 'presetRepairPreview';
    const owner = ownerInvocationCheck(ctx, method, this.options);
    if (!owner.ok) return this.notWritable(owner.reason);
    const local = this.localAccess(method);
    if (!local.ok) return this.notWritable(local.reason);
    if (!validPageId(pageId)) return { status: REPAIR_STATUS.STALE };
    if (this.stopped) return { status: REPAIR_STATUS.STALE };
    try {
      const inspected = await inspectState(ctx, this.options);
      if (!this.settingsWritable(inspected.runtime)) return this.notWritable('settings-not-writable');
      const safety = this.safetyState(inspected, options);
      if (safety !== undefined) return safety;
      // 只主动核对；核对本身不构成写入同意。
      const sessions = await this.inspectSessions(inspected, options);
      if (sessions.status !== undefined) return sessions;
      const revision = this.revisionFingerprint(inspected, sessions);
      this.invalidatePage(pageId);
      const id = operationId(this.options.random);
      const op = {
        id,
        pageId,
        peer: owner.peer,
        principalKind: 'owner',
        createdAt: Date.now(),
        expiresAt: Date.now() + (Number.isFinite(this.options.operationTtlMs) ? this.options.operationTtlMs : OP_TTL_MS),
        claimed: false,
        aborted: false,
        revision,
        inspected,
        sessions,
      };
      this.operations.set(id, op);
      this.armExpiry(op);
      return { status: REPAIR_STATUS.PREVIEW, operationId: id, profile: inspected.composition.profile.name };
    } catch (error) {
      return this.errorResult(error);
    }
  }

  /** 明确确认时同步认领一次性标识，按 profile 串行；不排队重放旧确认。 */
  async confirm(access = {}, pageId, operationIdValue, options = {}) {
    const ctx = this.resolveCtx(access);
    const method = 'presetRepairConfirm';
    const owner = ownerInvocationCheck(ctx, method, this.options);
    if (!owner.ok) return this.notWritable(owner.reason);
    const local = this.localAccess(method);
    if (!local.ok) return this.notWritable(local.reason);
    if (!validPageId(pageId) || typeof operationIdValue !== 'string' || operationIdValue.length === 0) {
      return { status: REPAIR_STATUS.STALE };
    }
    const op = this.operations.get(operationIdValue);
    if (op === undefined || op.pageId !== pageId || op.claimed === true || op.aborted === true || op.expiresAt <= Date.now()
      || !samePeer(op.peer, owner.peer)) {
      return { status: REPAIR_STATUS.STALE };
    }
    // 先同步认领；之后任何失败都不再允许第二次提交，也不自动重试。
    op.claimed = true;
    op.claimedAt = Date.now();
    // 同一插件实例内按 profile 串行，不让两个已认领的确认同时进入宿主写入口。
    const run = () => this.runConfirm(ctx, owner, op, options);
    const queued = this.writeTail.then(run, run);
    this.writeTail = queued.then(() => undefined, () => undefined);
    return queued;
  }

  /** 取消页面暂存；只注销同一 Peer/同一页面的操作，不写配置。 */
  async cancel(access = {}, pageId, operationIdValue = undefined, options = {}) {
    const ctx = this.resolveCtx(access);
    const method = 'presetRepairCancel';
    const owner = ownerInvocationCheck(ctx, method, this.options);
    if (!owner.ok) return this.notWritable(owner.reason);
    const local = this.localAccess(method);
    if (!local.ok) return this.notWritable(local.reason);
    if (!validPageId(pageId)) return { status: REPAIR_STATUS.STALE };
    const matches = [...this.operations.values()].filter(op => op.pageId === pageId
      && samePeer(op.peer, owner.peer)
      && (typeof operationIdValue !== 'string' || op.id === operationIdValue));
    for (const op of matches) {
      op.aborted = true;
      this.deleteOperation(op);
    }
    return { status: REPAIR_STATUS.CANCELLED };
  }

  resolveCtx(access) { return access?.ctx ?? this.ctx; }

  notWritable(reason) {
    this.log('preset-repair-not-writable', { reason });
    return { status: REPAIR_STATUS.NOT_WRITABLE, reason };
  }

  settingsWritable(runtime) {
    return runtime?.settings?.writable === true;
  }

  /** 共享/启动层、迁移条件或本机入口检查给出的不可添加状态。 */
  safetyState(inspected, options) {
    const local = deploymentLocalOnly(inspected.runtime, this.ctx, options);
    if (!local.ok) return { status: REPAIR_STATUS.NOT_WRITABLE, reason: local.reason };
    return undefined;
  }

  /** 把内部异常归一为页面状态；技术细节只记日志。 `not-ready` 必带原因（design §9.2）。 */
  errorResult(error) {
    if (error instanceof RepairStop) {
      this.log('preset-repair-stop', { status: error.status, detail: error.detail });
      if ([REPAIR_STATUS.MISSING, REPAIR_STATUS.OLD_TABLE].includes(error.status)) {
        return { status: REPAIR_STATUS.MISSING, canAdd: false, missingReason: error.detail ?? 'plain' };
      }
      if (error.status === REPAIR_STATUS.CATALOG_UNREADABLE) {
        return { status: REPAIR_STATUS.MISSING, canAdd: false, missingReason: 'catalog' };
      }
      if (error.status === REPAIR_STATUS.ALREADY_PRESENT) {
        return { status: REPAIR_STATUS.ALREADY_PRESENT, ...(error.detail === 'composition-unreadable' ? { reason: 'composition-unreadable' } : {}) };
      }
      if (error.status === REPAIR_STATUS.NOT_READY) {
        return { status: REPAIR_STATUS.NOT_READY, reason: isNonEmptyString(error.detail) ? error.detail : 'not-ready' };
      }
      if (error.status === REPAIR_STATUS.NOT_WRITABLE && isNonEmptyString(error.detail)) {
        return { status: REPAIR_STATUS.NOT_WRITABLE, reason: error.detail };
      }
      return { status: error.status };
    }
    this.log('preset-repair-failed', { reason: String(error?.message ?? error) });
    const reason = String(error?.message ?? error).trim().slice(0, 200);
    return { status: REPAIR_STATUS.NOT_READY, reason: reason.length > 0 ? reason : 'preset-repair-failed' };
  }

  invalidatePage(pageId) {
    for (const op of [...this.operations.values()]) if (op.pageId === pageId) this.deleteOperation(op);
  }

  armExpiry(op) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      op.aborted = true;
      if (this.operations.get(op.id) === op) this.deleteOperation(op);
    }, Math.max(1, op.expiresAt - Date.now()));
    timer.unref?.();
    this.timers.add(timer);
  }

  deleteOperation(op) {
    if (this.operations.get(op.id) === op) this.operations.delete(op.id);
  }

  /** 组合两个核对结果的修订指纹；不把路径或原文交给页面。 */
  revisionFingerprint(inspected, sessions) {
    const catalog = inspected?.catalog;
    const composition = inspected?.composition;
    return {
      composition: composition?.revision,
      profilePatch: composition?.targetPath?.target?.identity,
      tableKeys: composition?.currentKeys,
      inheritedKeys: keysOf(composition?.inherited?.presets),
      defaultPreset: catalog?.defaultPreset,
      catalog: catalog?.catalog,
      table: catalog?.table,
      sessions: sessions?.revision,
      agents: sessions?.agentIds,
      defaults: sessions?.defaults,
      live: sessions?.liveRevision,
      cold: sessions?.coldRevision,
    };
  }

  /**
   * 会话核对：存活会话只读投影，冷会话先只读缓存，必要时在可确认的后端只读打开。
   * 不读事件正文、不查全文、不唤醒代理，不输出标题/清单。
   */
  async inspectSessions(inspected, options = {}) {
    const ctx = this.resolveCtx(options.access?.ctx);
    const services = options.services ?? this.options.services ?? {};
    const get = (name) => (typeof services === 'function' ? services(name) : services[name])
      ?? safeGet(() => ctx?.get?.(name)) ?? safeGet(() => ctx?.[name]);
    const sessions = get('sessions');
    const agents = get('agents');
    const persistence = get('sessionPersistence');
    const data = get('sessionData');
    if (typeof agents?.list !== 'function' || typeof sessions?.list !== 'function' || persistence === undefined || data === undefined) {
      throw stop(REPAIR_STATUS.NOT_READY, 'session-services-missing');
    }
    const signal = options.signal;
    const stopSignal = () => {
      if (signal?.aborted) throw stop(REPAIR_STATUS.CANCELLED, 'caller-aborted');
      if (this.stopped) throw stop(REPAIR_STATUS.CANCELLED, 'plugin-stopping');
    };
    stopSignal();
    const changeEpoch = this.startChangeTracking(ctx, options);
    try {
      const agentList = [...agents.list()].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
      for (const agent of agentList) {
        if (agent?.status === 'running') throw stop(REPAIR_STATUS.UNSAFE_NOW, 'agent-running');
        if (agent?.phase?.kind === 'maintenance') throw stop(REPAIR_STATUS.UNSAFE_NOW, 'agent-maintenance');
        if (agent?.inbox?.hasPending === true) throw stop(REPAIR_STATUS.UNSAFE_NOW, 'agent-inbox-pending');
      }
      const liveSessions = [...sessions.list()];
      const liveIds = new Set(liveSessions.map(session => session?.id).filter(isNonEmptyString));
      if (liveIds.size !== liveSessions.length) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'live-session-ids-not-unique');
      for (const agent of agentList) {
        if (!liveIds.has(agent?.session?.id)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'agent-without-live-session');
      }
      const shell = get('shell') ?? safeGet(() => ctx?.shell);
      const approval = get('approval') ?? safeGet(() => ctx?.approval);
      const defaults = {
        sandbox: safeGet(() => shell?.sandboxMode),
        approval: safeGet(() => approval?.config?.policy ?? 'ask'),
      };
      if (!isNonEmptyString(defaults.sandbox) || !isNonEmptyString(defaults.approval)) {
        throw stop(REPAIR_STATUS.NOT_READY, 'permission-defaults-unreadable');
      }
      const live = [];
      for (const session of liveSessions) {
        stopSignal();
        const entry = this.readLivePermission(session, inspected.catalog.service);
        const state = this.permissionStateValue(entry, session.seq, REPAIR_STATUS.WOULD_CHANGE, 'live-permission-state-incomplete');
        const before = this.derivePreset(state, inspected.catalog.table, defaults, inspected.catalog.service);
        const after = this.derivePreset(state, this.nextTable(inspected).presets, defaults, inspected.catalog.service);
        const officialCurrent = safeGet(() => inspected.catalog.service.current(session));
        if (typeof officialCurrent !== 'string' || officialCurrent !== before) {
          throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'live-current-differs-from-derived');
        }
        if (before !== after) throw stop(REPAIR_STATUS.WOULD_CHANGE, `session-preset-would-change:${session.id}`);
        if (state.preset === AUTO_ID) throw stop(REPAIR_STATUS.WOULD_CHANGE, 'session-records-missing-auto');
        live.push({
          id: session.id,
          seq: session.seq,
          state: clone(state),
          before,
          after,
          officialAuto: state.preset === 'auto',
        });
      }
      const liveRevision = live.map(item => ({ id: item.id, seq: item.seq, state: item.state, before: item.before }));
      let stored;
      try { stored = await persistence.list({ signal }); } catch (error) {
        throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `session-list-unreadable:${String(error?.message ?? error)}`);
      }
      if (!Array.isArray(stored)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'session-list-shape-invalid');
      const cold = [];
      for (const snapshot of stored) {
        stopSignal();
        const id = snapshot?.header?.id;
        if (!isNonEmptyString(id)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'stored-session-id-missing');
        if (liveIds.has(id)) continue; // 存活日志本身已核对，跳过可能滞后的持久化副本。
        const header = snapshot.header;
        if (header.version !== 4) throw stop(REPAIR_STATUS.WOULD_CHANGE, `old-session-format:${id}`);
        if (snapshot.formatStatus === 'migration-required') throw stop(REPAIR_STATUS.WOULD_CHANGE, `session-migration-required:${id}`);
        let cached;
        try { cached = data.getStatesFromCache(header, ['permissions']); } catch { cached = undefined; }
        let state = this.validCachedPermission(cached, snapshot);
        let revisionVerified = false;
        if (state !== undefined) {
          const stat = await safeGetAsync(() => persistence.stat(id, { signal }));
          if (stat !== undefined && sameRevision(snapshot, stat) && typeof snapshot.eventCount === 'number'
            && snapshot.eventCount >= 0 && cached.meta.permissions.seq === snapshot.eventCount - 1) {
            revisionVerified = true;
          }
        }
        if (state === undefined || !revisionVerified) {
          if (!this.safeReadBackend(persistence, data, options)) throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'session-storage-not-read-safe');
          let opened;
          try { opened = await data.open(id, { mode: 'read', signal }); } catch (error) {
            throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `session-read-open-failed:${String(error?.message ?? error)}`);
          }
          try {
            const entry = opened.getState('permissions');
            state = this.permissionStateValue(entry, opened.seq, REPAIR_STATUS.CANNOT_CONFIRM, 'cold-permission-state-incomplete');
          } finally {
            if (typeof opened.close === 'function') await opened.close().catch(() => {});
          }
        }
        const before = this.derivePreset(state, inspected.catalog.table, defaults, inspected.catalog.service);
        const after = this.derivePreset(state, this.nextTable(inspected).presets, defaults, inspected.catalog.service);
        if (before !== after) throw stop(REPAIR_STATUS.WOULD_CHANGE, `stored-session-preset-would-change:${id}`);
        if (state.preset === AUTO_ID) throw stop(REPAIR_STATUS.WOULD_CHANGE, 'stored-session-records-missing-auto');
        cold.push({ id, revision: snapshot.revision, eventCount: snapshot.eventCount, state: clone(state), before, after });
      }
      const coldRevision = cold.map(item => ({ id: item.id, revision: item.revision, eventCount: item.eventCount, state: item.state, before: item.before }));
      // 核对期间出现权限、会话、代理或目录变化就结束；不取消用户工作。
      if (changeEpoch.changed()) return { status: REPAIR_STATUS.STALE };
      // 冷存储可能被别的进程改写；结束前再比一次修订。
      const afterList = await safeGetAsync(() => persistence.list({ signal }));
      if (!Array.isArray(afterList) || !sameColdSet(stored, afterList, liveIds)) return { status: REPAIR_STATUS.STALE };
      // 仍有存活官方 auto 时，权限服务重挂可能无法初始化；仅此临时条件可由安全重启消除。
      if (live.some(item => item.officialAuto)) return { status: REPAIR_STATUS.RESTART_NEEDED };
      return {
        status: undefined,
        live,
        cold,
        liveRevision,
        coldRevision,
        agentIds: agentList.map(agent => String(agent?.id ?? '')),
        defaults,
        revision: { live: liveRevision, cold: coldRevision },
      };
    } finally {
      changeEpoch.dispose();
    }
  }

  readLivePermission(session, service) {
    let view;
    try { view = session.readonlyView(); } catch (error) {
      throw stop(REPAIR_STATUS.CANNOT_CONFIRM, `live-view-unavailable:${String(error?.message ?? error)}`);
    }
    if (view === undefined || typeof view.getState !== 'function') throw stop(REPAIR_STATUS.CANNOT_CONFIRM, 'live-view-missing');
    let entry;
    try { entry = view.getState('permissions'); } catch (error) {
      throw stop(REPAIR_STATUS.WOULD_CHANGE, `live-permission-unreadable:${String(error?.message ?? error)}`);
    }
    return entry;
  }

  permissionStateValue(entry, endSeq, status, detail) {
    if (!isObject(entry) || !isObject(entry.value) || !isObject(entry.meta)) throw stop(status, detail);
    const meta = entry.meta;
    if (meta.registered !== true || meta.stateVersion !== 2 || meta.error === true || meta.seq !== endSeq - 1) {
      throw stop(status, `${detail}:meta`);
    }
    const value = entry.value;
    if (!PERMISSION_STATE_KEYS.every(key => hasOwn(value, key)) || keysOf(value).length !== PERMISSION_STATE_KEYS.length) {
      throw stop(status, `${detail}:shape`);
    }
    if (value.preset !== null && typeof value.preset !== 'string') throw stop(status, `${detail}:preset`);
    if (value.sandbox !== null && !['read-only', 'workspace-write', 'danger-full-access'].includes(value.sandbox)) throw stop(status, `${detail}:sandbox`);
    if (value.approval !== null && !['ask', 'never'].includes(value.approval)) throw stop(status, `${detail}:approval`);
    if (typeof value.seeded !== 'boolean') throw stop(status, `${detail}:seeded`);
    return value;
  }

  validCachedPermission(cached, snapshot) {
    if (!isObject(cached) || !isObject(cached.states) || !isObject(cached.meta)) return undefined;
    if (keysOf(cached.states).length !== 1 || keysOf(cached.meta).length !== 1) return undefined;
    if (hasOwn(cached.states, 'permissions') === false || hasOwn(cached.meta, 'permissions') === false) return undefined;
    const value = cached.states.permissions;
    const meta = cached.meta.permissions;
    if (!isObject(value) || !isObject(meta)) return undefined;
    if (meta.registered !== true || meta.stateVersion !== 2 || meta.error === true) return undefined;
    if (!Number.isInteger(meta.seq) || !Number.isInteger(snapshot.eventCount) || snapshot.eventCount < 0) return undefined;
    if (meta.seq !== snapshot.eventCount - 1) return undefined;
    return this.permissionStateValue({ value, meta }, snapshot.eventCount, REPAIR_STATUS.CANNOT_CONFIRM, 'cached-permission-state-incomplete');
  }

  safeReadBackend(persistence, data, options = {}) {
    if (options.safeReadBackend === true) return true;
    const persistenceName = String(persistence?.constructor?.name ?? '');
    const dataName = String(data?.constructor?.name ?? '');
    return persistenceName.includes('JsonlSessionPersistence') && dataName.includes('PersistedSessionDataService');
  }

  startChangeTracking(ctx, options = {}) {
    let changed = false;
    const handlers = [];
    const on = (event, handler) => {
      if (typeof ctx?.on !== 'function') return;
      const disposer = ctx.on(event, handler);
      if (typeof disposer === 'function') handlers.push(disposer);
    };
    const bump = () => { changed = true; };
    on('session/event', (session, event) => {
      if (typeof event?.type === 'string' && (event.type.startsWith('permission/') || event.type === 'session/end-seed')) bump();
    });
    on('session/created', bump);
    on('session/disposed', bump);
    on('agent/created', bump);
    on('agent/disposed', bump);
    on('agent/status', bump);
    on('agent/inbox/spliced', bump);
    on('permission-presets/catalog-changed', bump);
    on('app-boot/config-reload', bump);
    on('settings/document-updated', bump);
    return {
      changed: () => changed,
      dispose: () => { for (const disposer of handlers) safeGet(disposer); },
    };
  }

  /** 按宿主 derive 的规则算实际预设；不把 null 当成某个标准档。 */
  derivePreset(state, table, defaults, service) {
    const sandbox = state.sandbox ?? defaults.sandbox;
    const approval = state.approval ?? defaults.approval;
    const matches = spec => spec?.sandbox === sandbox && spec?.approval === approval;
    if (state.preset !== null) {
      const spec = hasOwn(table, state.preset)
        ? table[state.preset]
        : (state.preset === 'auto' ? safeGet(() => service?.resolve?.('auto')) : undefined);
      if (spec !== undefined && matches(spec)) return state.preset;
      if (state.preset === 'auto' && spec?.sandbox === sandbox && approval === 'never') return 'auto';
    }
    for (const key of keysOf(table)) if (matches(table[key])) return key;
    return 'custom';
  }

  nextTable(inspected) {
    const current = inspected.composition.current;
    const next = clone(current);
    next.presets = { ...current.presets, [AUTO_ID]: clone(inspected.composition.expectedSpec) };
    return next;
  }

  async runConfirm(ctx, owner, op, options = {}) {
    const inspected = op.inspected;
    const composition = inspected.composition;
    const signal = owner.signal;
    const abortIfNeeded = () => {
      if (op.aborted || op.expiresAt <= Date.now() || signal?.aborted) throw stop(REPAIR_STATUS.STALE, 'caller-aborted');
      if (this.stopped) throw stop(REPAIR_STATUS.STALE, 'plugin-stopping');
    };
    try {
      // 确认开始时再核一次：授权、候选配置、目录、会话集合与修订都必须与预览一致。
      abortIfNeeded();
      const now = await inspectState(ctx, this.options, { verifyWrite: true });
      abortIfNeeded();
      const beforeSafety = this.safetyState(now, options);
      if (beforeSafety !== undefined) return beforeSafety;
      if (!this.settingsWritable(now.runtime)) return this.notWritable('settings-not-writable');
      const previewRevision = op.revision;
      if (!deep(previewRevision.composition, now.composition.revision)
        || !deep(previewRevision.tableKeys, now.composition.currentKeys)
        || !deep(previewRevision.inheritedKeys, keysOf(now.composition.inherited.presets))
        || !deep(previewRevision.defaultPreset, now.catalog.defaultPreset)
        || !deep(previewRevision.catalog, now.catalog.catalog)
        || !deep(previewRevision.table, now.catalog.table)
        || !samePeer(op.peer, owner.peer)) {
        return { status: REPAIR_STATUS.STALE };
      }
      const sessions = await this.inspectSessions(now, { ...options, signal, access: { ctx } });
      abortIfNeeded();
      if (sessions.status !== undefined) return sessions;
      if (!deep(previewRevision.sessions, sessions.revision)
        || !deep(previewRevision.agents, sessions.agentIds)
        || !deep(previewRevision.defaults, sessions.defaults)) return { status: REPAIR_STATUS.STALE };
      abortIfNeeded();

      const agentList = this.idleAgents(ctx, sessions, options);
      const commit = async (maintenanceSignal) => {
        abortIfNeeded();
        if (maintenanceSignal?.aborted) throw stop(REPAIR_STATUS.STALE, 'maintenance-aborted');
        // 所有异步准备完成、紧邻 edit 前再次只读核对清单与目录。
        const latest = await inspectState(ctx, this.options, { verifyWrite: true });
        if (!deep(now.composition.revision, latest.composition.revision)
          || !deep(now.composition.currentKeys, latest.composition.currentKeys)
          || !deep(now.catalog.defaultPreset, latest.catalog.defaultPreset)
          || !deep(now.catalog.table, latest.catalog.table)
          || !deep(now.catalog.catalog, latest.catalog.catalog)
          || !deep(now.composition.targetPath.target.identity, latest.composition.targetPath.target.identity)) {
          throw stop(REPAIR_STATUS.STALE, 'configuration-changed');
        }
        const liveAfter = this.verifyLiveSetSync(ctx, op.sessions, agentList);
        if (!liveAfter.ok) throw stop(REPAIR_STATUS.STALE, liveAfter.reason);
        const coldAfter = await this.verifyColdRevision(ctx, op.sessions, signal);
        if (!coldAfter) throw stop(REPAIR_STATUS.STALE, 'cold-session-revision-changed');
        abortIfNeeded();
        return this.editOne(now, latest, op, signal, maintenanceSignal, ctx, agentList);
      };
      const result = await this.withMaintenance(agentList, commit);
      this.deleteOperation(op);
      return result;
    } catch (error) {
      this.deleteOperation(op);
      if (error instanceof RepairStop) {
        if (error.status === REPAIR_STATUS.STALE || error.status === REPAIR_STATUS.CANCELLED) return { status: error.status };
        return this.errorResult(error);
      }
      return this.errorResult(error);
    }
  }

  idleAgents(ctx, sessions, options = {}) {
    const services = options.services ?? this.options.services ?? {};
    const get = (name) => (typeof services === 'function' ? services(name) : services[name])
      ?? safeGet(() => ctx?.get?.(name)) ?? safeGet(() => ctx?.[name]);
    const agents = get('agents');
    if (agents === undefined || typeof agents.list !== 'function') throw stop(REPAIR_STATUS.NOT_READY, 'agents-missing');
    const list = [...agents.list()].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
    if (list.map(agent => String(agent?.id ?? '')).join('\u0000') !== sessions.agentIds.join('\u0000')) {
      throw stop(REPAIR_STATUS.STALE, 'agent-set-changed');
    }
    for (const agent of list) {
      if (agent?.status !== 'idle' || agent?.phase?.kind === 'maintenance' || agent?.inbox?.hasPending === true) {
        throw stop(REPAIR_STATUS.UNSAFE_NOW, 'agent-busy-before-maintenance');
      }
      if (typeof agent.runMaintenance !== 'function') throw stop(REPAIR_STATUS.NOT_READY, 'agent-maintenance-missing');
    }
    return list;
  }

  async withMaintenance(agents, job) {
    const acquired = [];
    const enter = async (index) => {
      if (index >= agents.length) return job(undefined);
      const agent = agents[index];
      if (typeof agent?.runMaintenance !== 'function') throw stop(REPAIR_STATUS.NOT_READY, 'agent-maintenance-missing');
      let result;
      try {
        result = await agent.runMaintenance(async (signal) => {
          acquired.push(agent);
          try { return await enter(index + 1); } finally { acquired.pop(); }
        });
      } catch (error) {
        // 任何一层进入失败，外层 job 返回即释放已取得的维护状态；不等待 busy agent 空闲。
        throw error;
      }
      return result;
    };
    return enter(0);
  }

  verifyLiveSetSync(ctx, sessions, maintenanceAgents = []) {
    const maintenanceIds = new Set(maintenanceAgents.map(agent => String(agent?.id ?? '')).filter(Boolean));
    const runtime = inspectRuntimeServices(ctx, this.options);
    if (!isObject(runtime) || runtime.status !== undefined) return { ok: false, reason: 'services-changed' };
    const sessionsService = safeGet(() => ctx?.get?.('sessions')) ?? safeGet(() => ctx?.sessions)
      ?? (typeof this.options.services === 'function' ? this.options.services('sessions') : this.options.services?.sessions);
    const agentsService = safeGet(() => ctx?.get?.('agents')) ?? safeGet(() => ctx?.agents)
      ?? (typeof this.options.services === 'function' ? this.options.services('agents') : this.options.services?.agents);
    if (typeof sessionsService?.list !== 'function' || typeof agentsService?.list !== 'function') return { ok: false, reason: 'session-services-changed' };
    const live = [...sessionsService.list()];
    const agents = [...agentsService.list()];
    const liveIds = new Set(live.map(session => session?.id));
    if (liveIds.size !== sessions.liveRevision.length) return { ok: false, reason: 'live-set-changed' };
    for (const expected of sessions.liveRevision) {
      if (!liveIds.has(expected.id)) return { ok: false, reason: 'live-session-removed' };
      const session = live.find(item => item?.id === expected.id);
      if (!session || session.seq !== expected.seq) return { ok: false, reason: 'live-session-changed' };
      let entry;
      try { entry = session.readonlyView?.().getState?.('permissions'); } catch { return { ok: false, reason: 'live-permission-unreadable' }; }
      if (!isObject(entry?.value) || !deep(entry.value, expected.state)) return { ok: false, reason: 'live-permission-changed' };
      const agent = agents.find(item => item?.session?.id === expected.id);
      if (agent !== undefined) {
        const inExpectedMaintenance = maintenanceIds.has(String(agent.id)) && agent.phase?.kind === 'maintenance';
        if (!inExpectedMaintenance && (agent.status !== 'idle' || agent?.phase?.kind === 'maintenance' || agent?.inbox?.hasPending === true)) {
          return { ok: false, reason: 'live-agent-busy' };
        }
        if (maintenanceIds.has(String(agent.id)) && !inExpectedMaintenance) return { ok: false, reason: 'agent-maintenance-not-entered' };
      }
    }
    const agentIds = agents.map(agent => String(agent?.id ?? '')).sort();
    if (agentIds.join('\u0000') !== [...sessions.agentIds].sort().join('\u0000')) return { ok: false, reason: 'agent-set-changed' };
    return { ok: true };
  }

  async verifyColdRevision(ctx, sessions, signal) {
    const runtime = inspectRuntimeServices(ctx, this.options);
    if (!isObject(runtime) || runtime.status !== undefined) return false;
    const persistence = (typeof this.options.services === 'function' ? this.options.services('sessionPersistence') : this.options.services?.sessionPersistence)
      ?? safeGet(() => ctx?.get?.('sessionPersistence')) ?? safeGet(() => ctx?.sessionPersistence);
    if (typeof persistence?.list !== 'function') return sessions.coldRevision.length === 0;
    let stored;
    try { stored = await persistence.list({ signal }); } catch { return false; }
    const liveIds = new Set(sessions.liveRevision.map(item => item.id));
    for (const expected of sessions.coldRevision) {
      const now = stored.find(item => item?.header?.id === expected.id);
      if (now === undefined || !deep(now.revision, expected.revision) || now.eventCount !== expected.eventCount) return false;
    }
    const extra = stored.filter(item => !liveIds.has(item?.header?.id));
    return extra.length === sessions.coldRevision.length;
  }

  /**
   * 唯一写入口：先同步复核，再在 current 副本末尾补入包声明的一项。
   * 回调不等待文件、会话或网络；所有异步核对都在调用前完成。
   */
  async editOne(now, latest, op, signal, maintenanceSignal, ctx, maintenanceAgents = []) {
    const composition = latest.composition;
    const entry = latest.catalog.entry;
    const expectedCurrent = composition.current;
    const expectedInherited = composition.inherited;
    const expectedSpec = composition.expectedSpec;
    const expectedKeys = keysOf(expectedCurrent.presets);
    let changeStarted = false;
    let nextConfig;
    const change = (current, inherited) => {
      changeStarted = true;
      if (op.aborted || this.stopped || signal?.aborted || maintenanceSignal?.aborted) throw stop(REPAIR_STATUS.STALE, 'caller-aborted');
      if (!this.localAccess('presetRepairConfirm').ok) throw stop(REPAIR_STATUS.STALE, 'local-entry-changed');
      if (!deep(current, expectedCurrent) || !deep(inherited, expectedInherited)) {
        throw stop(REPAIR_STATUS.STALE, 'configuration-or-inherited-changed');
      }
      if (!deep(keysOf(current.presets), expectedKeys)) throw stop(REPAIR_STATUS.STALE, 'preset-order-changed');
      if (!deep(keysOf(inherited.presets), keysOf(expectedInherited.presets))) throw stop(REPAIR_STATUS.STALE, 'inherited-order-changed');
      if (hasOwn(current.presets, AUTO_ID) || hasOwn(current, AUTO_ID)) throw stop(REPAIR_STATUS.STALE, 'auto-already-present');
      const revisionNow = this.syncConfigIdentity(composition, now);
      if (!revisionNow.ok) throw stop(REPAIR_STATUS.STALE, revisionNow.reason);
      const liveNow = this.verifyLiveSetSync(ctx, op.sessions, maintenanceAgents);
      if (!liveNow.ok) throw stop(REPAIR_STATUS.STALE, liveNow.reason);
      // 实际目录和条目也要保持同一活动对象；host 的热更新若已换掉就退出。
      let rows;
      try { rows = this.resolveRuntime(ctx)?.configEditor?.entries?.(); } catch { rows = undefined; }
      if (!Array.isArray(rows) || rows.filter(row => row?.options?.id === PERMISSION_ID).length !== 1
        || rows.find(row => row?.options?.id === PERMISSION_ID) !== entry) {
        throw stop(REPAIR_STATUS.STALE, 'active-entry-replaced');
      }
      const next = clone(current);
      next.presets = { ...current.presets };
      next.presets[AUTO_ID] = clone(expectedSpec);
      if (!deep(keysOf(next.presets), [...expectedKeys, AUTO_ID])) throw stop(REPAIR_STATUS.STALE, 'next-preset-order');
      for (const key of expectedKeys) {
        if (!deep(next.presets[key], current.presets[key])) throw stop(REPAIR_STATUS.STALE, 'next-preset-value-changed');
      }
      if (!deep(next.presets[AUTO_ID], expectedSpec)) throw stop(REPAIR_STATUS.STALE, 'next-auto-declaration');
      for (const key of keysOf(current)) {
        if (key !== 'presets' && !deep(next[key], current[key])) throw stop(REPAIR_STATUS.STALE, 'next-top-level-changed');
      }
      if (keysOf(next).some(key => !hasOwn(current, key)) || keysOf(current).some(key => !hasOwn(next, key)) || keysOf(next).length !== keysOf(current).length) {
        throw stop(REPAIR_STATUS.STALE, 'next-top-level-added');
      }
      // replaceConfig 会在新值与 inherited 深相等时删掉本层覆盖；即使键顺序不同也按同一判据。
      if (deep(next, inherited)) throw stop(REPAIR_STATUS.WOULD_CHANGE, 'would-remove-profile-override');
      const derived = this.validateDerivation(op.sessions, expectedCurrent, next, latest.catalog.service);
      if (!derived.ok) throw stop(REPAIR_STATUS.STALE, derived.reason);
      nextConfig = next;
      return next;
    };
    let editResult;
    let editError;
    try {
      editResult = await this.resolveRuntime(ctx)?.configEditor?.edit(entry, change);
    } catch (error) {
      editError = error;
      if (error instanceof RepairStop) editError = error;
      else editError = error;
    }
    if (nextConfig !== undefined || editResult !== undefined) {
      return this.verifyAfterWrite(latest, op, nextConfig, signal, editError, maintenanceAgents);
    }
    mark: {
      // 回调未执行或 host 未写入：读回文件、服务和会话，区分原状与不明结果。
      if (editError !== undefined) {
        if (editError instanceof RepairStop && editError.status === REPAIR_STATUS.STALE) return { status: REPAIR_STATUS.STALE };
        return await this.classifyNoWrite(latest, op, editError, changeStarted, maintenanceAgents);
      }
      return this.verifyAfterWrite(latest, op, nextConfig, signal, undefined, maintenanceAgents);
    }
  }

  syncConfigIdentity(composition, now) {
    try {
      const runtime = inspectRuntimeServices(this.resolveCtx({}), this.options);
      if (!isObject(runtime) || runtime.status !== undefined) return { ok: false, reason: 'services-changed' };
      const target = verifyTargetPath(runtime.profileContext, {
        bundlePatchPaths: [], ownPatchPath: this.options.ownPatchPath, sharedPaths: [],
      });
      if (!deep(target.target.identity, composition.targetPath.target.identity)) return { ok: false, reason: 'target-identity-changed' };
      for (const [key, expected] of [
        ['manifest', composition.revision.manifest],
        ['profilePatch', composition.revision.profilePatch],
        ['homePatch', composition.revision.homePatch],
        ['compatibility', composition.revision.compatibility],
      ]) {
        const current = fileRevisionOf(key === 'manifest' ? join(composition.profile.dir, 'package.json')
          : key === 'profilePatch' ? composition.targetFile
            : key === 'homePatch' ? join(composition.profile.home, PROFILE_PATCH)
              : join(composition.profile.dir, 'compatibility.json'));
        if (!deep(current, expected)) return { ok: false, reason: `file-revision-changed:${key}` };
      }
      for (const item of composition.revision.overlays) if (!deep(fileRevisionOf(item.path), item.revision)) return { ok: false, reason: 'overlay-revision-changed' };
      for (const item of composition.revision.bundlePatches) if (!deep(fileRevisionOf(item.path), item.revision)) return { ok: false, reason: 'bundle-revision-changed' };
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  validateDerivation(sessions, current, next, service) {
    for (const item of sessions.live) {
      const before = this.derivePreset(item.state, current.presets, sessions.defaults, service);
      const after = this.derivePreset(item.state, next.presets, sessions.defaults, service);
      if (before !== item.before || after !== item.after || before !== after) return { ok: false, reason: 'derivation-changed' };
    }
    for (const item of sessions.cold) {
      const before = this.derivePreset(item.state, current.presets, sessions.defaults, service);
      const after = this.derivePreset(item.state, next.presets, sessions.defaults, service);
      if (before !== item.before || after !== item.after || before !== after) return { ok: false, reason: 'cold-derivation-changed' };
    }
    return { ok: true };
  }

  /** 写后只读读回：实际文件、新的活动服务、配置层和会话语义。 */
  async verifyAfterWrite(latest, op, nextConfig, signal, editError, maintenanceAgents = []) {
    try {
      let read;
      let composition;
      try {
        read = await inspectState(this.resolveCtx({}), this.options, { allowAuto: true });
        composition = read.composition;
      } catch (error) {
        // 文件已写入但新服务还没给出这个选项，或条目/目录尚不一致：读文件本身后
        // 才能区分「写入未生效」与「无法确认」，不能把空成功当结果。
        let file;
        try {
          const runtime = inspectRuntimeServices(this.resolveCtx({}), this.options);
          file = await readPermissionComposition(runtime?.profileContext, this.options);
        } catch { file = undefined; }
        if (file !== undefined && plain(file.current.presets) && hasOwn(file.current.presets, AUTO_ID)
          && !deep(file.revision.profilePatch, latest.composition.revision.profilePatch)) {
          return { status: REPAIR_STATUS.WRITTEN_NOT_EFFECTIVE };
        }
        this.log('preset-repair-readback-failed', { reason: String(error?.message ?? error) });
        return { status: REPAIR_STATUS.UNKNOWN };
      }
      const tableHas = hasOwn(read.catalog.table, AUTO_ID);
      const currentHas = plain(composition.current.presets) && hasOwn(composition.current.presets, AUTO_ID);
      const targetRevisionChanged = !deep(composition.revision.profilePatch, latest.composition.revision.profilePatch);
      const otherLayersUnchanged = this.otherLayersUnchanged(latest, read);
      if (!tableHas && !currentHas) {
        // 没写进去且实际仍是预览时的配置，才可报原状；文件、服务、会话三者都要核。
        if (deep(composition.current, latest.composition.current)
          && deep(composition.revision, latest.composition.revision)
          && deep(read.catalog.catalog, latest.catalog.catalog)
          && deep(read.catalog.table, latest.catalog.table)
          && this.liveSetUnchanged(op.sessions, maintenanceAgents)
          && this.coldSetUnchangedAsync(op.sessions, signal)) {
          return { status: REPAIR_STATUS.NOT_ADDED };
        }
        return { status: REPAIR_STATUS.UNKNOWN };
      }
      if (!targetRevisionChanged || !otherLayersUnchanged) return { status: REPAIR_STATUS.UNKNOWN };
      if (!currentHas) return { status: REPAIR_STATUS.WRITTEN_NOT_EFFECTIVE };
      if (!tableHas || !validPresetSpec(read.catalog.table[AUTO_ID], { full: true })) {
        return { status: REPAIR_STATUS.WRITTEN_NOT_EFFECTIVE };
      }
      if (!deep(read.catalog.table[AUTO_ID], latest.composition.expectedSpec)) return { status: REPAIR_STATUS.WRITTEN_NOT_EFFECTIVE };
      if (!deep(composition.current, nextConfig) || !belowPreserved(composition.current, nextConfig)) {
        return { status: REPAIR_STATUS.UNKNOWN };
      }
      if (!deep(keysOf(composition.current.presets), [...keysOf(latest.composition.current.presets), AUTO_ID])) {
        return { status: REPAIR_STATUS.UNKNOWN };
      }
      if (!deep(composition.inherited, latest.composition.inherited)) return { status: REPAIR_STATUS.UNKNOWN };
      if (!this.tableBelowPreserved(latest.composition.current, read.catalog.table)) return { status: REPAIR_STATUS.UNKNOWN };
      if (!this.deriveAfterForSessions(op.sessions, composition.current, read.catalog.table)) {
        return { status: REPAIR_STATUS.UNKNOWN };
      }
      if (!this.liveSetUnchanged(op.sessions, maintenanceAgents)) return { status: REPAIR_STATUS.UNKNOWN };
      if (!await this.coldSetUnchangedAsync(op.sessions, signal)) return { status: REPAIR_STATUS.UNKNOWN };
      if (!deep(read.catalog.defaultPreset, latest.catalog.defaultPreset)) return { status: REPAIR_STATUS.UNKNOWN };
      if (editError instanceof RepairStop && editError.status === REPAIR_STATUS.CANCELLED) return { status: REPAIR_STATUS.UNKNOWN };
      return { status: REPAIR_STATUS.ADDED, profile: composition.profile.name };
    } catch (error) {
      this.log('preset-repair-readback-failed', { reason: String(error?.message ?? error) });
      return { status: REPAIR_STATUS.UNKNOWN };
    }
  }

  otherLayersUnchanged(latest, read) {
    const a = latest.composition.revision;
    const b = read.composition.revision;
    // 只允许 profile patch 目标和它自己的内容变化；其余层、清单、身份必须保持。
    for (const key of ['manifest', 'homePatch', 'overlays', 'bundlePatches', 'compatibility', 'ownPatch', 'parentIdentity']) {
      if (!deep(a[key], b[key])) return false;
    }
    // 目标文件自身的 inode/大小允许因原子替换变化；内容变化由上方的 profilePatch 修订核。
    return true;
  }

  tableBelowPreserved(before, afterTable) {
    const beforeTable = before.presets;
    for (const key of keysOf(beforeTable)) {
      if (!deep(afterTable[key], beforeTable[key])) return false;
    }
    return keysOf(afterTable).length === keysOf(beforeTable).length + 1;
  }

  async coldSetUnchangedAsync(sessions, signal) {
    try { return await this.verifyColdRevision(this.resolveCtx({}), sessions, signal); } catch { return false; }
  }

  async classifyNoWrite(latest, op, error, changeStarted, maintenanceAgents = []) {
    if (error instanceof RepairStop && error.status !== REPAIR_STATUS.STALE && error.status !== REPAIR_STATUS.CANCELLED) {
      return { status: error.status };
    }
    if (changeStarted && error instanceof RepairStop && error.status === REPAIR_STATUS.STALE) return { status: REPAIR_STATUS.STALE };
    let read;
    try { read = await inspectState(this.resolveCtx({}), this.options, { allowAuto: true }); } catch { return { status: REPAIR_STATUS.UNKNOWN }; }
    const composition = read.composition;
    const sameConfig = deep(composition.current, latest.composition.current) && deep(composition.revision, latest.composition.revision);
    const sameCatalog = deep(read.catalog.catalog, latest.catalog.catalog) && deep(read.catalog.table, latest.catalog.table);
    if (sameConfig && sameCatalog && this.liveSetUnchanged(op.sessions, maintenanceAgents)) return { status: REPAIR_STATUS.NOT_ADDED };
    if (hasOwn(read.catalog.table, AUTO_ID)) return { status: REPAIR_STATUS.ALREADY_PRESENT };
    if (hasOwn(composition.current.presets ?? {}, AUTO_ID)) return { status: REPAIR_STATUS.WRITTEN_NOT_EFFECTIVE };
    if (changeStarted && error !== undefined) return { status: REPAIR_STATUS.RECOVERY_FAILED };
    return { status: REPAIR_STATUS.UNKNOWN };
  }

  liveSetUnchanged(sessions, maintenanceAgents = []) {
    return this.verifyLiveSetSync(this.resolveCtx({}), sessions, maintenanceAgents).ok;
  }

  deriveAfterForSessions(sessions, nextConfig, table) {
    for (const item of sessions.live) {
      if (this.derivePreset(item.state, nextConfig.presets, sessions.defaults, undefined) !== item.after) return false;
    }
    for (const item of sessions.cold) {
      if (this.derivePreset(item.state, nextConfig.presets, sessions.defaults, undefined) !== item.after) return false;
    }
    return true;
  }

  resolveRuntime(ctx) {
    const runtime = inspectRuntimeServices(ctx, this.options);
    return isObject(runtime) && runtime.status === undefined ? runtime : undefined;
  }
}

function belowPreserved(next, expected) {
  for (const key of keysOf(expected)) {
    if (key !== 'presets' && !deep(next[key], expected[key])) return false;
  }
  for (const key of keysOf(expected.presets)) if (!deep(next.presets[key], expected.presets[key])) return false;
  return true;
}

function sameRevision(a, b) {
  if (a === undefined || b === undefined) return false;
  return deep(a.revision, b.revision) && a.eventCount === b.eventCount;
}

function sameColdSet(before, after, liveIds) {
  if (!Array.isArray(after)) return false;
  const beforeCold = before.filter(item => !liveIds.has(item?.header?.id));
  const afterCold = after.filter(item => !liveIds.has(item?.header?.id));
  if (beforeCold.length !== afterCold.length) return false;
  for (const item of beforeCold) {
    const now = afterCold.find(candidate => candidate?.header?.id === item?.header?.id);
    if (now === undefined) return false;
    if (!deep(now.revision, item.revision) || now.eventCount !== item.eventCount) return false;
  }
  return true;
}

async function safeGetAsync(fn) {
  try { return await fn(); } catch { return undefined; }
}

/** 工厂：入口只建一个实例，桥只调用方法；测试可注入替身服务。 */
export function createPresetRepair(ctx, options = {}) {
  return new PresetRepair(ctx, options);
}
