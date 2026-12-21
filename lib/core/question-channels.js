/**
 * 问答来源的渠道与主体核实（design §3.2、§3.6）。
 *
 * 只有标准 Web 入口且当前装配中只有已核实的宿主认证提供者与标准转发器时，才把渠道记作已核实的
 * Web 渠道。`owner` 只表示该会话的运行主体，不指向自然人；共享查看器、未知认证扩展、非 HTTP
 * 入口、异步关联丢失或服务生命周期不可核实时都不给出已核实渠道。
 * @module dsh-approve-for-me/core/question-channels
 */

/** 前台工具结果（标准 Web 网关转发）渠道类别。 */
export const FOREGROUND_CHANNEL = 'web-owner-gateway';
/** 迟答 HTTP 入口渠道类别。 */
export const LATE_REPLY_CHANNEL = 'web-owner-http';
export const OWNER_PRINCIPAL = 'owner';

const PACKAGE = Object.freeze({
  connection: '@deepseek-ai/dsh-client-connection',
  tokenAuth: '@deepseek-ai/dsh-host-authentication-token',
  remoteAuth: '@deepseek-ai/dsh-client-remote-connection',
  apiRemotes: '@deepseek-ai/dsh-api-remotes',
  apiGateway: '@deepseek-ai/dsh-api-gateway',
  cua: '@deepseek-ai/dsh-cua-mcp',
  sdk: '@deepseek-ai/dsh-sdk-jsonrpc-server',
});

const ALLOWED_AUTH_PROVIDERS = new Set([PACKAGE.tokenAuth, PACKAGE.remoteAuth]);
const LOCAL_ANSWERERS = new Set([PACKAGE.cua, PACKAGE.sdk]);

const OFFICIAL_SCOPE = '@deepseek-ai/';
const OFFICIAL_PACKAGE = /(?:^|\/)@deepseek-ai\/([A-Za-z0-9._-]+)$/u;

/**
 * 从装载条目配置的模块说明符取完整官方包名。只接受 `@deepseek-ai/<包名>`，或 file://／本地路径
 * 的最后两级正好是 `@deepseek-ai/<包名>`；其他作用域、`node_modules` 中间段之外的重名目录、
 * 相对模块或仅末段同名的路径一律视为无法核实。不能只比较末段，否则 `@evil/dsh-client-connection`
 * 或末段同名的本地模块可以冒充标准认证组件（需求 3.1.1、3.2.1）。
 * @param {unknown} name 模块说明符
 * @returns {string | undefined} `@deepseek-ai/<包名>`，无法核实为 undefined
 */
function officialPackageOf(name) {
  if (typeof name !== 'string' || name.length === 0) return undefined;
  if (name.startsWith(OFFICIAL_SCOPE)) return name;
  const clean = name.replace(/^file:\/\//u, '').replace(/\\/g, '/');
  const match = OFFICIAL_PACKAGE.exec(clean);
  return match === null ? undefined : `${OFFICIAL_SCOPE}${match[1]}`;
}

/**
 * 一个装载条目的包身份只取 `options.name`（design §3.2.1）。它是宿主装载配置里的模块说明符，
 * 四版 `cordis.patch.yml` 对认证组件等写成完整 `@deepseek-ai/<包名>`。
 * `fiber.runtime.name` 是插件自己声明的显示名（如 `host-authentication-token`），任何插件都能自称，
 * 不作身份；`entry.name` 与 `entry.id` 是配置内的编号或旧形状，同样不参与身份比较。
 *
 * @param {object} entry 装载器条目
 * @returns {string[]} 完整官方包名（缺失、非官方作用域或本地同名路径时为空）
 */
function packageNamesOf(entry) {
  const pkg = officialPackageOf(entry?.options?.name);
  return pkg === undefined ? [] : [pkg];
}

function isActive(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return false;
  const fiber = entry.fiber;
  if (fiber === undefined) return entry.active === true || entry.disposed !== true;
  if (fiber.disposed === true) return false;
  const state = fiber.state;
  if (state === undefined) return entry.active !== false;
  return state === 2 || state === 'ACTIVE';
}

/** 从宿主装载器取当前活动条目；只使用条目名称与活动状态，不读取配置值。 */
export function activeLoaderEntries(loader) {
  if (loader === null || loader === undefined || typeof loader !== 'object') return undefined;
  try {
    if (typeof loader.entries !== 'function') return undefined;
    const iterable = loader.entries();
    const list = [];
    for (const entry of iterable ?? []) {
      if (isActive(entry)) list.push(entry);
    }
    return list;
  } catch {
    return undefined;
  }
}

function entryInjects(entry, name) {
  const inject = entry?.fiber?.inject ?? entry?.inject ?? entry?.options?.inject;
  if (Array.isArray(inject)) return inject.includes(name);
  if (inject !== null && typeof inject === 'object') return Object.hasOwn(inject, name);
  return false;
}

/**
 * 汇总当前认证与 Web 入口装配。任何装配无法核实都返回 undefined，调用方按未核实渠道处理。
 * @param {{loader?: object, services?: Record<string, unknown>}} facts
 */
function assemblyOf(facts) {
  const entries = activeLoaderEntries(facts?.loader);
  if (entries === undefined) return undefined;
  const names = entries.flatMap(packageNamesOf);
  const active = (pkg) => names.includes(pkg);
  const authProviders = entries.filter((entry) => entryInjects(entry, 'connection.authentication'));
  if (authProviders.length === 0) return undefined;
  for (const entry of authProviders) {
    const packages = packageNamesOf(entry);
    if (!packages.some((pkg) => ALLOWED_AUTH_PROVIDERS.has(pkg))) return undefined;
  }
  const services = facts?.services ?? {};
  const hasConnectionService = (serviceName, method) => {
    const value = typeof services === 'function' ? services(serviceName) : services[serviceName];
    if (value === null || value === undefined || typeof value !== 'object') return false;
    return method === undefined || typeof value[method] === 'function';
  };
  const connectionReady = active(PACKAGE.connection) && hasConnectionService('connection', 'createSharedFetchHandler')
    && hasConnectionService('connection.authentication', 'authenticate');
  if (!connectionReady) return undefined;
  return { active, services, hasConnectionService, names };
}

function ownerChannel(facts, { requireGateway }) {
  try {
    const assembly = assemblyOf(facts);
    if (assembly === undefined) return undefined;
    if (requireGateway) {
      if (!assembly.active(PACKAGE.apiRemotes) || !assembly.active(PACKAGE.apiGateway)) return undefined;
      if (!assembly.hasConnectionService('typertGateway')) return undefined;
      if (!assembly.hasConnectionService('userQuestions')) return undefined;
      for (const packageName of LOCAL_ANSWERERS) if (assembly.active(packageName)) return undefined;
    } else {
      // HTTP 入口只认标准连接插件的 /api 路由；Liveshare 直接调用共享 Fetch 处理器，不经过本入口。
      if (!assembly.active(PACKAGE.connection)) return undefined;
    }
    return { channel: requireGateway ? FOREGROUND_CHANNEL : LATE_REPLY_CHANNEL, principal: OWNER_PRINCIPAL };
  } catch {
    return undefined;
  }
}

/**
 * 核实前台工具请求是否由标准 Web 所有者网关应答。
 * @param {{loader?: object, services?: Record<string, unknown> | Function}} facts
 * @returns {{channel: string, principal: string} | undefined}
 */
export function foregroundChannelOf(facts) {
  return ownerChannel(facts, { requireGateway: true });
}

/**
 * 核实迟答请求是否由标准 Web HTTP 入口接收并带有已核实的所有者身份。
 * @param {{loader?: object, services?: Record<string, unknown> | Function}} facts
 * @returns {{channel: string, principal: string} | undefined}
 */
export function lateReplyChannelOf(facts) {
  return ownerChannel(facts, { requireGateway: false });
}

/** 已知的已核实渠道类别集合。 */
export const VERIFIED_CHANNELS = Object.freeze([FOREGROUND_CHANNEL, LATE_REPLY_CHANNEL]);

/**
 * 给定来源记录里的渠道类别，核对当前装配是否仍能证明该渠道。
 * @param {object} record
 * @param {{loader?: object, services?: Record<string, unknown> | Function}} facts
 * @returns {boolean}
 */
export function channelStillValid(record, facts) {
  if (record?.channelVerified !== true) return false;
  if (record.channel === FOREGROUND_CHANNEL) return foregroundChannelOf(facts)?.channel === FOREGROUND_CHANNEL;
  if (record.channel === LATE_REPLY_CHANNEL) return lateReplyChannelOf(facts)?.channel === LATE_REPLY_CHANNEL;
  // 非本生产者书写的渠道类别不在恢复时擅自补证或撤销。
  return true;
}
