/**
 * 目录对象绑定语义层——把 design §3.4「范围／路径／读取对象的保证」铺在受限读取器上。
 *
 * 职责对应 §3.4 的三段语义：
 *  - 授权目录集合→根句柄注册：每个授权目录打开一次根句柄（同一路径重复注册返回同一
 *    绑定，不另开句柄）；根身份＝设备路径＋空段链，同名字符串替换不产生新授权。
 *  - 候选文件路径→逐段相对打开→读：相对路径先做结构核验（逃逸形态按 path-escape 拒绝），
 *    再经受限读取器从根句柄逐段打开，读取与枚举都发生在同一句柄上（不可跟随性由
 *    restricted-read.js 的打开协议承担）。
 *  - 目录遍历走同句柄：listMore 凭同一绑定 id 续读句柄上的枚举游标，不凭路径重开。
 *
 * 敏感名称有限识别（按 design §11.3 的原边界如实标注）：拒止判定复用
 * readonly-tools 的 isDeniedPath（单一语义源，含凭据基名／扩展名／目录、浏览器与
 * PowerShell 历史的上下文段规则），在打开之前执行——命中即不取得句柄。这是纯名称型
 * 识别：改名副本、清单外的硬链接不在识别范围内；列目录可见敏感基名不算读取正文。
 * 这些限制与既有清单的边界一致，不据此宣称对改名副本的防护。
 *
 * FFI 依赖同样全经注入（koffi 由调用方传入，宿主内置同版本或插件自带均可）；
 * 本层不做路径拒止以外的策略决策，scope／累计预算／脱敏由上层工具承担。
 */
import { isDeniedPath } from './readonly-tools.js';
import { createRestrictedReader, RestrictedReadError } from './restricted-read.js';

/**
 * 相对路径→段链。结构规则：只接受根内相对形态——绝对路径、盘符、UNC、设备命名空间、
 * `.`/`..` 点段、NUL 一律 path-escape；冗余分隔符（`a//b`）按空段归一，不构成逃逸。
 * 段内分隔符等结构问题由受限读取器逐段复检。
 * @param {string} relativePath - 相对根的路径（正反斜杠均可）。
 * @returns {string[]} 段链（空数组表示根自身）。
 */
function splitRelativePath(relativePath) {
  const escape = () => {
    throw new RestrictedReadError('path-escape', relativePath);
  };
  if (typeof relativePath !== 'string') escape();
  if (relativePath.includes('\0')) escape();
  const normalized = relativePath.replaceAll('\\', '/');
  if (normalized.startsWith('/')) escape();
  if (/^[A-Za-z]:/u.test(normalized)) escape();
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) escape();
  return segments;
}

/**
 * 创建目录绑定管理器。
 * @param {object} [options]
 * @param {object} [options.koffi] - 注入的 koffi（透传给受限读取器；包装层择一来源）。
 * @param {AbortSignal} [options.signal] - 取消信号（透传：丢弃迟到结果并关闭全部句柄）。
 * @param {(absoluteLiteralPath: string) => boolean} [options.isDenied]
 *     敏感名称谓词注入点；默认复用 readonly-tools 的 isDeniedPath（单一语义源）。
 * @returns {object} 绑定管理器（见各方法注释）。
 */
export function createDirectoryBinding(options = {}) {
  const { koffi = null, signal = null } = options;
  const isDenied = typeof options.isDenied === 'function'
    ? options.isDenied
    : (absoluteLiteralPath) => isDeniedPath(absoluteLiteralPath).denied === true;
  /** 注册路径键（小写归一）→ 绑定信息；bindingId → 绑定信息；对象 id → 持有它的读取器。 */
  const byPath = new Map();
  const byId = new Map();
  const objects = new Map();
  let disposed = false;

  const ensureNotDisposed = () => {
    if (disposed) throw new RestrictedReadError('cancelled');
  };

  const lookupRoot = (bindingId) => {
    const binding = byId.get(bindingId);
    if (binding === undefined) throw new RestrictedReadError('file-not-found', String(bindingId ?? ''));
    return binding;
  };

  const readerFor = (id) => {
    const reader = objects.get(id);
    if (reader === undefined) throw new RestrictedReadError('file-not-found', String(id ?? ''));
    return reader;
  };

  /** 字面绝对路径（拒止判定用；与打开协议的对象身份互不混用）。 */
  const literalOf = (binding, relativePath) => `${binding.rootPath}\\${relativePath}`;

  return {
    /**
     * 注册授权目录：打开一次根句柄并记录身份。同一路径（大小写、尾分隔符归一后）重复
     * 注册返回原绑定，不另开句柄；重复注册不产生新授权（design §3.4「范围」）。并发
     * 同路径双开根仅在装配层并行注册时可达——生产装配串行，此处按登记边界处理不另加锁。
     * @param {object} spec
     * @param {string} spec.rootPath - 授权目录的盘符绝对路径。
     * @returns {Promise<{bindingId: string, rootIdentity: object}>}
     */
    async registerRoot({ rootPath }) {
      ensureNotDisposed();
      const key = String(rootPath ?? '').replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
      const existing = byPath.get(key);
      if (existing !== undefined) {
        return { bindingId: existing.bindingId, rootIdentity: existing.reader.rootIdentity };
      }
      const reader = await createRestrictedReader({ koffi, rootPath, signal });
      const binding = { bindingId: reader.bindingId, rootPath, reader };
      byPath.set(key, binding);
      byId.set(reader.bindingId, binding);
      return { bindingId: reader.bindingId, rootIdentity: reader.rootIdentity };
    },

    /**
     * 候选文件→逐段相对打开。拒止判定先行（命中即不取得句柄）；打开成功返回绑定 id、
     * 打开时大小、对象身份与文件 id 身份（design §3.4：文件 id 在已持有句柄上取，
     * 查询不可得为 null——该面不签发 localRef，缓存键退化为路径身份＋内容哈希）。
     * @param {object} spec
     * @param {string} spec.root - registerRoot 返回的绑定 id。
     * @param {string} spec.relativePath - 相对根的路径。
     * @returns {Promise<{status: 'denied'}|{status: 'bound', id: string, sizeBytes: number, identity: object, fileIdentity: object|null}>}
     */
    async openFile({ root, relativePath }) {
      ensureNotDisposed();
      const binding = lookupRoot(root);
      const segments = splitRelativePath(relativePath);
      if (isDenied(literalOf(binding, relativePath))) return { status: 'denied' };
      const opened = await binding.reader.openFile(segments);
      objects.set(opened.id, binding.reader);
      return {
        status: 'bound',
        id: opened.id,
        sizeBytes: opened.sizeBytes,
        identity: opened.identity,
        fileIdentity: opened.fileIdentity ?? null,
      };
    },

    /**
     * 候选目录→逐段相对打开（空相对路径＝根自身）。列目录可见敏感基名不算读取正文，
     * 目录打开不做基名拒止；进入其下读取正文时仍按 openFile 的先行拒止执行。
     * @returns {Promise<{status: 'bound', id: string, identity: object}>}
     */
    async openDir({ root, relativePath }) {
      ensureNotDisposed();
      const binding = lookupRoot(root);
      const segments = splitRelativePath(relativePath);
      const opened = await binding.reader.openDir(segments);
      objects.set(opened.id, binding.reader);
      return { status: 'bound', id: opened.id, identity: opened.identity };
    },

    /** 同句柄读取（语义与受限读取器一致：64 KiB 封顶、nextOffset/eof 续读）。 */
    async read({ id, offsetBytes = 0, lengthBytes }) {
      ensureNotDisposed();
      return readerFor(id).read(id, offsetBytes, lengthBytes);
    },

    /** 同句柄目录枚举续读（游标即句柄上的枚举位置；不凭路径重开）。 */
    async listMore({ id, limit }) {
      ensureNotDisposed();
      return readerFor(id).list(id, limit);
    },

    /** 对象身份描述（stale／root-changed 判据；未知 id 返回 null）。 */
    describe(id) {
      ensureNotDisposed();
      const reader = objects.get(id);
      return reader === undefined ? null : reader.describe(id);
    },

    /**
     * 关闭单个绑定对象（尽力关闭；关闭失败后的残余句柄不可追踪）。底层 close 先出自己
     * 的句柄表、再走关闭通道，通道故障被收尾通道吞掉不外抛；本包装在底层返回后出册。
     * 因此若关闭通道真失败，该句柄此刻已不在底层表、也不在本册——dispose 的收尾只遍历
     * 仍登记的读取器与句柄，追不到它，调用方也不可凭 id 重试关闭或读取；残余是否被回
     * 收没有可观测读数（不报告、不计数），实际回收只依赖读取器自身的 abort 通道与进程
     * 退出。这是本包装残余句柄的诚实边界，不承诺 dispose 二次扫尾。
     */
    async close(id) {
      const reader = objects.get(id);
      if (reader === undefined) return;
      await reader.close(id);
      objects.delete(id);
    },

    /** 关闭全部根句柄并失效（abort 信号已由各读取器自行响应）。 */
    async dispose() {
      disposed = true;
      for (const binding of byId.values()) await binding.reader.dispose();
      byPath.clear();
      byId.clear();
      objects.clear();
    },
  };
}
