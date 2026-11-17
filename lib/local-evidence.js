/**
 * 本地取证读取会话——design §3.4「范围」的请求装配层。
 *
 * 按请求把「宿主确认的工作区根」与 `evidence.local.extraDirectoriesByWorkspace`
 * 匹配行的额外目录注册成受限读取绑定的根（lib/restricted-read-binding.js）；此后四个
 * 审查取证工具（lib/readonly-tools.js）的一切读取／枚举都映射为「绑定根内相对打开」，
 * 字符串路径不再参与授权判定：
 *  - 工作区根的确认来源是宿主事实。宿主 sandboxPolicy 服务在场时以其
 *    `resolve({session})` 的 workspaceRoot 为准（该服务把 session.header.cwd 作为工作区，
 *    见 dsh-sandbox-policy 0.2.1 的 resolve 实现）；插件上下文没有该服务时以会话头
 *    `session.header.cwd` 为准——宿主会话头即宿主事实。没有会话 cwd 时不把服务端的
 *    进程级 fallback 冒充已确认工作区：会话状态 workspace-unavailable（design §3.4）。
 *  - 额外目录只选「工作区规范路径与本次一致」的第一行（按平台分隔符／大小写规则整段
 *    比较，不按最长前缀猜工作区）；一个工作区的目录不传给另一个工作区。注册失败的
 *    额外目录记为 root-changed——目录身份不可核验或句柄不可持有，不把同名替换目录
 *    当作新授权。
 *  - 绑定不可用（非 Windows／koffi 不可解析）时会话状态 path-binding-unavailable：
 *    没有经证明的等价适配器就不返回内容或枚举结果，不退回 node:fs 路径 API，也不能
 *    把该降级当本地目录功能已交付（design §3.4「平台」表）。
 *
 * 根句柄的取得是惰性的：装配期只解析工作区根（同步、零句柄），首次本地取证时才
 * registerRoot（打开根句柄）；会话随请求快照冻结，请求结束 dispose 关闭全部句柄。
 * realpath／stat 不参与本层授权（design §3.4：仅展示诊断）——别名与链接的拒止由
 * 绑定层的逐段相对打开结构性承担。非磁盘证据（会话历史工具）不经本层。
 */
import { resolve } from 'node:path';
import { createDirectoryBinding } from './restricted-read-binding.js';
import { createDosDeviceQuerier, RestrictedReadError } from './restricted-read.js';

/** 会话终态（ensure 的 status 取值；cancelled 与绑定层取消同码，其余三码为会话级新增）。 */
export const LOCAL_EVIDENCE_STATUS = Object.freeze([
  'ready',
  'workspace-unavailable',
  'path-binding-unavailable',
  'root-changed',
  'cancelled',
]);

/**
 * 规范绝对路径（win32 盘符形态）：词法归一（`..`／`.` 折叠、正斜杠归一），保留原拼写
 * 大小写——授权比较一律经 containmentKey，段链切片保留展示拼写。
 * @param {string} pathText - 输入路径（调用方保证绝对形态；相对输入会被 node:path 按
 *   进程 cwd 折算，折算结果多半不在任何根内、按 path-escape 拒绝，不构成授权）。
 * @returns {string} 规范路径。
 */
function resolvedOf(pathText) {
  return resolve(String(pathText)).replaceAll('/', '\\');
}

/**
 * 包含判定键：小写归一＋尾分隔符剥除（盘根保留单分隔符）。比较按整段（键相等或
 * 「键＋段分隔符」前缀命中），不用简单字符串前缀。
 * @param {string} pathText - 输入路径。
 * @returns {string} 判定键。
 */
function containmentKey(pathText) {
  const normalized = resolvedOf(pathText).toLowerCase();
  if (/^[a-z]:\\?$/u.test(normalized)) return normalized.endsWith('\\') ? normalized : `${normalized}\\`;
  return normalized.replace(/\\+$/u, '');
}

/**
 * 目标在根内的相对段链（保留原拼写）：按等长前缀切片；大小写归一改变长度的罕见
 * locale 形态（如 İ 的小写化分解扩长）在此分支会产生错位段链——实际打开按
 * file-not-found 失败关闭，不越权（成功打开按构造仍经根句柄相对）。第二分支的
 * 键级切片只服务「根以非典型拼写注册」的形态，对上述长度分歧方向不可达。
 * @param {string} resolvedTarget - 目标规范路径（原拼写）。
 * @param {{key: string, resolved: string}} root - 已注册根。
 * @returns {string} 相对段链（反斜杠分隔；空串＝根自身）。
 */
function relativeWithin(resolvedTarget, root) {
  const rootText = root.resolved;
  if (resolvedTarget.length >= rootText.length
    && resolvedTarget.toLowerCase().startsWith(rootText.toLowerCase())) {
    return resolvedTarget.slice(rootText.length).replace(/^\\+/u, '');
  }
  const rootKey = root.key.endsWith('\\') ? root.key : `${root.key}\\`;
  return containmentKey(resolvedTarget).slice(rootKey.length);
}

/**
 * 配置行持值拷贝快照：仅保留形完整的行（workspace 非空字符串＋directories 非空字符串
 * 数组）；行内归一在配置迁移层（保存防线）已完成，此处只防穿透——宿主原地改数组不得
 * 改写已冻结的请求快照。
 * @param {unknown} raw - `evidence.local.extraDirectoriesByWorkspace` 原值。
 * @returns {{workspace: string, directories: string[]}[]} 行快照。
 */
function snapshotRows(raw) {
  if (Array.isArray(raw) !== true) return [];
  const rows = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const workspace = typeof entry.workspace === 'string' && entry.workspace.trim().length > 0
      ? entry.workspace
      : null;
    const directories = Array.isArray(entry.directories)
      ? entry.directories.filter((dir) => typeof dir === 'string' && dir.trim().length > 0)
      : [];
    if (workspace === null || directories.length === 0) continue;
    rows.push({ workspace, directories: [...directories] });
  }
  return rows;
}

/** 插件自带 koffi 的解析缓存（undefined＝未解析，null＝不可用）。 */
let pluginKoffi;

/**
 * 惰性解析插件自带 koffi（package.json dependencies；dsh 0.2.1 无公开的宿主注入通道，
 * 各宿主包内置的 koffi 不经服务暴露，插件自带依赖是唯一现实来源）。装载失败按不可用
 * 降级——受限读绑定随之 path-binding-unavailable，不回退普通文件读取。模块顶层零
 * koffi 直载（与 restricted-read 的注入纪律一致），装载只发生在首次取证装配。
 * @returns {Promise<object | null>} koffi 实例；不可用返回 null。
 */
export async function resolvePluginKoffi() {
  if (pluginKoffi === undefined) {
    try {
      const mod = await import('koffi');
      const value = mod?.default ?? mod;
      pluginKoffi = value !== null && typeof value === 'object' ? value : null;
    } catch {
      pluginKoffi = null;
    }
  }
  return pluginKoffi;
}

/**
 * 创建本地取证读取会话。
 * @param {object} [options]
 * @param {object} [options.session] - 发起会话；`session.header.cwd` 是宿主事实
 *   （dsh-session 建会话时校验过的绝对路径）。
 * @param {() => object} [options.sandboxPolicyOf] - 宿主 sandboxPolicy 服务取法
 *   （缺省无服务）：在场时以 `resolve({session}).workspaceRoot` 为宿主确认口径。
 * @param {unknown} [options.extraDirectories] - `evidence.local.extraDirectoriesByWorkspace`
 *   本次请求快照。
 * @param {object} [options.koffi] - 直接注入的 koffi（测试）；缺省经 resolveKoffi 解析。
 * @param {() => Promise<object | null>} [options.resolveKoffi] - koffi 解析器注入点。
 * @param {string} [options.platform] - 平台（缺省 process.platform；非 win32 直接
 *   path-binding-unavailable）。
 * @param {AbortSignal} [options.signal] - 请求取消信号（透传绑定层：中止即关全部句柄）。
 * @returns {object} 会话（见各方法注释）。
 */
export function createLocalEvidenceSession(options = {}) {
  const {
    session,
    sandboxPolicyOf,
    koffi = undefined,
    resolveKoffi = resolvePluginKoffi,
    platform = process.platform,
    signal = null,
  } = options;
  const rows = snapshotRows(options.extraDirectories);

  /** 宿主确认的工作区根（装配期一次解析；undefined＝无会话 cwd）。 */
  const confirmedRoot = (() => {
    const headerCwd = typeof session?.header?.cwd === 'string' && session.header.cwd.trim().length > 0
      ? session.header.cwd
      : undefined;
    if (headerCwd === undefined) return undefined;
    let service;
    try {
      service = typeof sandboxPolicyOf === 'function' ? sandboxPolicyOf() : undefined;
    } catch {
      service = undefined;
    }
    if (service !== null && service !== undefined && typeof service.resolve === 'function') {
      try {
        const resolved = service.resolve({ session });
        // 服务值仅在盘符绝对形态时采信；服务故障或返回非法值回落会话头（宿主事实）。
        if (typeof resolved?.workspaceRoot === 'string' && /^[A-Za-z]:[\\/]/u.test(resolved.workspaceRoot)) {
          return resolved.workspaceRoot;
        }
      } catch { /* 服务解析失败：会话头仍是宿主事实 */ }
    }
    return headerCwd;
  })();

  /** key → 根信息；key 长度降序排列（最特异根优先匹配）。 */
  const roots = new Map();
  /** 注册失败（root-changed）的额外目录键——映射到其下的读取按 root-changed 结算。 */
  const changedRoots = [];
  let rootsSorted = [];
  let binding = null;
  let disposed = false;
  let ensurePromise;
  let disposePromise = null;
  /** 盘符→NT 目标名查询器（QueryDosDeviceW 名映射）：koffi 可用时随绑定一并构造。 */
  let dosDeviceQuery = null;

  /**
   * 注册一个授权根：经绑定层打开根句柄并记录对象身份（设备路径＋段链）。
   * @param {string} pathText - 授权目录的盘符绝对路径。
   * @returns {Promise<{key: string, resolved: string, bindingId: string, identity: object}>}
   *   根信息。
   */
  async function registerRoot(pathText) {
    const resolved = resolvedOf(pathText);
    const registered = await binding.registerRoot({ rootPath: resolved });
    const key = containmentKey(pathText);
    const info = { key, resolved, bindingId: registered.bindingId, identity: registered.rootIdentity };
    roots.set(key, info);
    rootsSorted = [...roots.values()].sort((a, b) => b.key.length - a.key.length);
    return info;
  }

  /**
   * 装配根集合（首次本地取证时执行一次）：
   * 1) 无会话 cwd → workspace-unavailable（进程级 fallback 不冒充已确认工作区）；
   * 2) 非 Windows／koffi 不可解析 → path-binding-unavailable；
   * 3) 工作区根注册失败按形态分流——path-escape＝根形态无已证明适配器（非盘符绝对，
   *    如 UNC 工作区），其余（file-not-found 等）＝对应真实目录无法核验 → root-changed；
   * 4) 选中工作区规范路径一致的第一行，逐个注册其目录：失败目录记 root-changed
   *    （其前缀下的读取按 root-changed 结算，不静默收窄成 path-escape）。
   * @returns {Promise<{status: string, roots?: object[], changed?: string[]}>} 会话终态。
   */
  async function ensureOnce() {
    if (disposed) return { status: 'cancelled' };
    if (confirmedRoot === undefined) return { status: 'workspace-unavailable' };
    if (platform !== 'win32') return { status: 'path-binding-unavailable' };
    let ffi = koffi;
    if (ffi === undefined || ffi === null) {
      ffi = await resolveKoffi();
      if (ffi !== null && typeof ffi !== 'object') ffi = null;
    }
    if (ffi === null || typeof ffi !== 'object') return { status: 'path-binding-unavailable' };
    binding = createDirectoryBinding({ koffi: ffi, signal });
    dosDeviceQuery = createDosDeviceQuerier(ffi);
    try {
      await registerRoot(confirmedRoot);
    } catch (error) {
      return {
        status: error instanceof RestrictedReadError && error.code === 'path-escape'
          ? 'path-binding-unavailable'
          : 'root-changed',
      };
    }
    const workspaceKey = containmentKey(confirmedRoot);
    const selected = rows.find((row) => containmentKey(row.workspace) === workspaceKey);
    if (selected !== undefined) {
      for (const directory of selected.directories) {
        const key = containmentKey(directory);
        if (key === workspaceKey || roots.has(key)) continue; // 工作区自身／重复目录不另开句柄。
        try {
          await registerRoot(directory);
        } catch {
          changedRoots.push(key); // 目录身份不可核验：其下读取按 root-changed 结算。
        }
      }
    }
    return { status: 'ready', roots: rootsSnapshot(), changed: [...changedRoots] };
  }

  /** 单例装配（失败也不缓存异常之外的半成品：异常统一折为 path-binding-unavailable）。 */
  const ensure = () => {
    if (ensurePromise === undefined) {
      ensurePromise = ensureOnce().catch(() => ({ status: 'path-binding-unavailable' }));
    }
    return ensurePromise;
  };

  /** 就绪断言：非 ready 抛闭集错误码（工具层映射为稳定文案）。 */
  const assertReady = async () => {
    if (disposed) throw new RestrictedReadError('cancelled');
    const state = await ensure();
    if (state.status !== 'ready') throw new RestrictedReadError(state.status, confirmedRoot ?? '');
  };

  /**
   * 把目标的字面绝对路径映射到授权根：跨根（不在任何根内）→ path-escape；落在注册
   * 失败的额外目录下 → root-changed。须在 assertReady 之后调用（根集合已装配）。
   * @param {string} absoluteLiteralPath - 目标绝对路径。
   * @returns {{ok: true, bindingId: string, relativePath: string, rootPath: string}
   *   | {ok: false, code: string}} 映射结果。
   */
  function mapPath(absoluteLiteralPath) {
    const key = containmentKey(absoluteLiteralPath);
    for (const root of rootsSorted) {
      const prefix = root.key.endsWith('\\') ? root.key : `${root.key}\\`;
      if (key === root.key || key.startsWith(prefix)) {
        return {
          ok: true,
          bindingId: root.bindingId,
          relativePath: relativeWithin(resolvedOf(absoluteLiteralPath), root),
          rootPath: root.resolved,
        };
      }
    }
    for (const changed of changedRoots) {
      const prefix = changed.endsWith('\\') ? changed : `${changed}\\`;
      if (key === changed || key.startsWith(prefix)) return { ok: false, code: 'root-changed' };
    }
    return { ok: false, code: 'path-escape' };
  }

  /**
   * 目标→绑定内相对打开（file／dir 分向）。会话级失败与跨根失败按闭集错误码抛出；
   * 敏感名称拒止由绑定层在取得句柄前执行（openFile 返回 `{status:'denied'}`）。
   * @param {'file' | 'dir'} kind - 终段形态。
   * @param {string} absoluteLiteralPath - 目标绝对路径。
   * @returns {Promise<object>} 绑定层打开结果。
   */
  async function openBound(kind, absoluteLiteralPath) {
    await assertReady();
    const mapped = mapPath(absoluteLiteralPath);
    if (mapped.ok !== true) throw new RestrictedReadError(mapped.code, String(absoluteLiteralPath ?? ''));
    return kind === 'file'
      ? binding.openFile({ root: mapped.bindingId, relativePath: mapped.relativePath })
      : binding.openDir({ root: mapped.bindingId, relativePath: mapped.relativePath });
  }

  /** 根集合快照（诊断／测试：rootPath＋绑定 id＋对象身份）。 */
  function rootsSnapshot() {
    return rootsSorted.map((root) => ({ rootPath: root.resolved, bindingId: root.bindingId, identity: root.identity }));
  }

  async function disposeInternal() {
    disposed = true;
    if (binding !== null) {
      try {
        await binding.dispose();
      } catch { /* 收尾失败不外抛（幂等收尾由请求租约与 finally 两处触发） */ }
    }
  }

  return {
    /** 宿主确认的工作区根（无会话 cwd 时 undefined）。 */
    get workspaceRoot() {
      return confirmedRoot;
    },

    /**
     * 会话终态（惰性装配根集合）。status ∈ LOCAL_EVIDENCE_STATUS；ready 附根快照。
     * @returns {Promise<{status: string, roots?: object[], changed?: string[]}>} 终态。
     */
    ensure,

    /** 就绪断言（非 ready 抛 RESTRICTED_READ_ERROR_CODES 闭集错误）。 */
    assertReady,

    /** 目标→授权根映射（assertReady 后调用）；失败形态 `{ok:false, code}`。 */
    mapPath,

    /**
     * 候选文件→绑定内相对打开（敏感名称拒止先行）。返回含文件 id 身份（design §3.4：
     * 在已持有句柄上取，查询不可得为 null——上层该面不签发 localRef）与终句柄终路径观测
     * （identity.finalDevicePath，design §3.4「路径」段目标级敏感围栏比对的输入；观测
     * 失败为 null，上层按 path-observation-unavailable 保守拒止）。
     * @returns {Promise<{status: 'denied'} | {status: 'bound', id: string, sizeBytes: number, identity: object, fileIdentity: object|null}>}
     */
    async openFile(absoluteLiteralPath) {
      return openBound('file', absoluteLiteralPath);
    },

    /**
     * 候选目录→绑定内相对打开（目录打开不做基名拒止——列名可见不算读正文）。identity
     * 含终句柄终路径观测（finalDevicePath；空段链根枚举为该次枚举的重观测值）。
     * @returns {Promise<{status: 'bound', id: string, identity: object}>}
     */
    async openDir(absoluteLiteralPath) {
      return openBound('dir', absoluteLiteralPath);
    },

    /**
     * 盘符→NT 目标名查询（QueryDosDeviceW 名映射，design §3.4「路径」段围栏换算通道）：
     * 纯名字服务、不触碰文件对象。koffi 未装配（会话未就绪）或查询失败返回 null，
     * 由根围栏计算回退既有推导；不参与打开／读取路径。
     * @param {string} driveLetter - 单字母盘符（如 'x'）。
     * @returns {Promise<string[] | null>} NT 目标名列表；不可得为 null。
     */
    async dosDeviceTargets(driveLetter) {
      if (dosDeviceQuery === null) return null;
      return dosDeviceQuery(driveLetter);
    },

    /** 同句柄读取（64 KiB 封顶、nextOffset／eof 续读语义与绑定层一致）。 */
    async read(id, offsetBytes, lengthBytes) {
      await assertReady();
      return binding.read({ id, offsetBytes, lengthBytes });
    },

    /** 同句柄目录枚举续读（limit 0＝只探测余量不消费；每次上限 200）。 */
    async listMore(id, limit) {
      await assertReady();
      return binding.listMore({ id, limit });
    },

    /** 关闭单个绑定对象（收尾路径，已 dispose／未知 id 均静默）。 */
    async close(id) {
      if (binding === null) return;
      await binding.close(id);
    },

    /** 对象身份描述（诊断；未知 id 返回 null）。 */
    describe(id) {
      return binding === null ? null : binding.describe(id);
    },

    /** 根集合快照（诊断／测试）。 */
    rootsSnapshot,

    /** 关闭全部根句柄并失效（幂等、不外抛；abort 信号已由绑定层各自响应）。 */
    dispose() {
      if (disposePromise === null) disposePromise = disposeInternal();
      return disposePromise;
    },
  };
}
