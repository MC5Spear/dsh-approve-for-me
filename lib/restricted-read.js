/**
 * 受限本地读取适配器——目录对象绑定的句柄制受限读取层（design §3.4「读取对象的保证」）。
 *
 * 边界模型：授权目录按绝对路径打开一次根句柄；此后一切对象都从根句柄出发逐段相对打开
 * （NtCreateFile 的 RootDirectory 相对命名），段名先做结构核验，打开后核句柄类型与
 * reparse 属性，文件字节（NtReadFile）与目录枚举（NtQueryDirectoryFile）都发生在同一
 * 句柄上。字符串路径不参与授权判定，对象身份＝根目录设备路径＋逐段相对链，与字符串路径
 * 解耦；文件对象另有**文件 id 身份**（FileIdInformation 优先、FileInternalInformation
 * 回退，均在已持有句柄上问询，design §3.4「对象绑定」）——上层缓存代次与 localRef 以
 * 「文件 id 身份＋整读内容哈希」绑定，身份变化＝同名替换、哈希变化＝同尺寸改写。
 * 终句柄另按每句柄一次观测 NT 规范终路径（observeDevicePath→identity.finalDevicePath，
 * design §3.4「路径」段目标级敏感围栏比对）：观测失败为 null，上层绑定面保守拒止，
 * 不以根注册观测值或字面比对顶替（createDosDeviceQuerier 的盘符名映射是配套的围栏
 * 换算通道，纯名字服务、无句柄）。
 *
 * 不可跟随性按 NT 语义如实施记：FILE_OPEN_REPARSE_POINT 只作用于当次打开的最后一段。
 * 根以下的逐段相对打开让每个段都成为自己那次调用的末段，重解析点按「打开自身后凭属性
 * 拒绝」拦截；根句柄例外——按完整 NT 名一次打开，名内中间段（如授权路径的某个父目录是
 * 联结点）会被内核跟随，该标志保护不到。该形态由上层承接：根注册后的 computeRootFence
 * 按根的物理路径（realpath 与设备路径）过围栏与敏感名称清单（root-rejected／root-changed），
 * 目标读取与再核面另按每句柄终路径观测比对终对象落位（design §3.4「路径」段）——观测命中
 * 敏感名或围栏即拒止、观测失败保守拒止，不依赖根注册时的字面形态（design §3.4「平台」表
 * 对根句柄例外的保留与该承接关系一致）。
 *
 * FFI 全部经注入：本模块不加载 koffi，koffi 对象由 createRestrictedReader 的 deps 传入
 * （宿主内置同版本或插件自带依赖均可，包装层择一）；未注入时模块加载不受影响，创建读取器
 * 返回 channel-failed。结构体布局按 64 位指针模型自检（与 dsh-win32-process 对 STARTUPINFOW
 * 的启动自检同法），不匹配按 channel-failed 拒绝，不带着可疑布局发起调用。
 *
 * ntdll 接口按 WDK 文档层的用户态形态（Nt 前缀）使用。核心路径已真机核验（2026-11-08，
 * koffi 3.1.1 真件＋本机 NTFS：registerRoot→逐段打开→读取/枚举全链、NUL 截断、
 * STATUS_NO_MORE_FILES 耗尽态与零装填重试）。公开侧的复现依据：test/restricted-read.test.mjs
 * 用假 koffi 与虚拟文件系统覆盖同一调用链的行为形状；真机行为按 design §3.4 的正反例清单在
 * 真实 koffi＋目标文件系统上执行同一调用链重新核对，核验记录属过程材料，不随源码分发。
 * 仍属真机核验清单的：共享模式与杀软、父目录改名后子句柄的枚举语义、SMB/ReFS/第三方
 * 挂载上的行为、read() 64KiB 分段正反例与超长名边界，见 design §3.4／§11.3；接入生产
 * 入口的正反例按 §11.1 收尾前不宣称本地目录功能交付。清单内两句先记：
 * STATUS_OBJECT_NAME_INVALID 一类名字形态错误的真机分布明确后可并入 invalid-segment（现走
 * channel-failed）；名窗 512 码元按 NTFS 分量上限设定，ReFS 等长名文件系统的更长分量名按
 * FileNameLength 截断呈现，完整解码形态待真机核验。
 */

/**
 * 错误码闭集：异常只携带稳定错误码与调用方自带的路径回显，不附其他信息。
 * 前八个码由 NT 操作层产生；末三个是取证读取会话层（lib/local-evidence.js）的装配
 * 失败码——没有会话 cwd（workspace-unavailable，进程级 fallback 不冒充已确认工作区）、
 * 无经证明的等价适配器（path-binding-unavailable，非 Windows／koffi 不可解析）、授权根
 * 对象身份不可核验或句柄不可持有（root-changed，同名替换目录不是新授权）。同一闭集供
 * 工具层把全部失败面映射为稳定文案。
 */
export const RESTRICTED_READ_ERROR_CODES = Object.freeze(new Set([
  'path-escape',
  'reparse-refused',
  'invalid-segment',
  'not-a-directory',
  'file-not-found',
  'handle-exhausted',
  'cancelled',
  'channel-failed',
  'workspace-unavailable',
  'path-binding-unavailable',
  'root-changed',
]));

/**
 * 受限读取错误。message 只含错误码与调用方提供的路径形态（design §3.4「名称与元数据」：
 * 拒止回显不携带范围外信息）；NTSTATUS 原始值、原生错误文本、设备路径等一律不进入。
 */
export class RestrictedReadError extends Error {
  /**
   * @param {string} code - RESTRICTED_READ_ERROR_CODES 之一。
   * @param {string} [path] - 调用方自带的路径／段链回显（可选）。
   */
  constructor(code, path = '') {
    super(path === '' ? `restricted-read: ${code}` : `restricted-read: ${code}: ${path}`);
    this.name = 'RestrictedReadError';
    this.code = code;
    this.path = path;
  }
}

/** 以稳定错误码抛出（闭集之外的原始异常由 FFI 通道层统一转为 channel-failed）。 */
function fail(code, path = '') {
  throw new RestrictedReadError(code, path);
}

// ---- NT 常量（WDK ntifs.h / ntdef.h 层；用户态经 ntdll 以 Nt 前缀调用）----

const STATUS_SUCCESS = 0x00000000;
const STATUS_END_OF_FILE = 0xC0000011;
/** 目录枚举的耗尽态（真机核验 2026-11-08：NTFS 全部耗尽点均返回此值；
 * 0x8000001A 是 NO_MORE_ENTRIES——链接枚举等另一族接口的耗尽值，不是本接口的）。 */
const STATUS_NO_MORE_FILES = 0x80000006;
/** 警告级「缓冲不够」：部分文件系统以此形态告知单条记录装不下，与错误级同等触发放大重试。 */
const STATUS_BUFFER_OVERFLOW_WARN = 0x80000005;
const STATUS_BUFFER_TOO_SMALL = 0xC0000023;
/** 零装填 too-small 形态（真机核验 2026-11-08：极小缓冲返回此值而非 0x23）——并入放大重试。 */
const STATUS_INFO_LENGTH_MISMATCH = 0xC0000004;
const STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;
const STATUS_OBJECT_PATH_NOT_FOUND = 0xC000003A;
/**
 * SMB 等重定向文件系统对空目录首查常报此态（而非 NO_MORE_FILES），并入 file-not-found
 * 语义；真实文件系统上的分布属真机待复验项，未列举状态仍按 channel-failed 处理。
 */
const STATUS_NO_SUCH_FILE = 0xC000000F;
const STATUS_NOT_A_DIRECTORY = 0xC0000103;
const STATUS_FILE_IS_A_DIRECTORY = 0xC00000BA;
const STATUS_INSUFFICIENT_RESOURCES = 0xC000009A;

const FILE_DIRECTORY_FILE = 0x00000001;
const FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;
const FILE_NON_DIRECTORY_FILE = 0x00000040;
const FILE_OPEN_REPARSE_POINT = 0x00200000;

/** 只读语义：读数据／列目录（同一访问位）＋读属性＋同步等待。 */
const DESIRED_READ = 0x0001 | 0x0080 | 0x00100000;
/** 只读句柄允许他人继续读写删除，避免取证干扰宿主与用户进程。 */
const SHARE_ALL = 0x1 | 0x2 | 0x4;
const FILE_OPEN = 1;
/** NT 名称查找按平台大小写规则（不敏感），与拒止清单的小写匹配同一语义。 */
const OBJ_CASE_INSENSITIVE = 0x00000040;

const FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;

/** 信息类：FileDirectoryInformation／FileStandardInformation／FileAttributeTagInformation。 */
const FILE_DIRECTORY_INFORMATION_CLASS = 1;
const FILE_STANDARD_INFORMATION_CLASS = 5;
const FILE_ATTRIBUTE_TAG_INFORMATION_CLASS = 35;
/**
 * 文件对象身份信息类（design §3.4「对象绑定」）：FileIdInformation（类 59）优先——卷序列号
 * ＋128 位文件 id；查询不可得时回退 FileInternalInformation（类 4）的 64 位 FileId。两者都
 * 在**已持有句柄**上问询，身份不取自路径。
 */
const FILE_INTERNAL_INFORMATION_CLASS = 4;
const FILE_ID_INFORMATION_CLASS = 59;

/**
 * 结构体布局自检的期望尺寸（64 位指针模型）。x86 布局在此被拒绝（channel-failed）；
 * win32-arm64 与 x64 同为 8 字节指针、布局一致，但其真机行为未核验，接入前仍按待验证处理。
 */
const EXPECTED_SIZES = Object.freeze({
  AFM_UNICODE_STRING: 16,
  AFM_OBJECT_ATTRIBUTES: 48,
  AFM_IO_STATUS_BLOCK: 16,
  AFM_FILE_ATTRIBUTE_TAG_INFORMATION: 8,
  AFM_FILE_STANDARD_INFORMATION: 24,
  AFM_FILE_DIRECTORY_INFORMATION: 1088,
  AFM_FILE_INTERNAL_INFORMATION: 16,
  AFM_FILE_ID_INFORMATION: 24,
});

/** 单次读取上限（design §3.4 read_file：64 KiB，分段续读）。 */
const MAX_READ_BYTES = 65536;
/** 单次列目上限（design §3.4 list_dir：最多 200 条）。 */
const MAX_LIST_ENTRIES = 200;
/** 枚举缓冲默认尺寸（传给内核的 Length）；装不下单条记录时放大一次再试。 */
const ENUM_BUFFER_BYTES = 4096;
const ENUM_RETRY_BUFFER_BYTES = 65536;
/** 每读取器同时打开对象上限（不含瞬态中间句柄），把泄漏转成可见的 handle-exhausted。 */
const DEFAULT_MAX_OPEN_OBJECTS = 64;
/** 目录枚举记录中文件名解码窗口（UTF-16 码元）。NTFS 分量名上限 255，窗口取双倍余量。 */
const NAME_WINDOW_CHARS = 512;
/** 目录枚举记录的标量前缀字节数（NextEntryOffset 起至 FileNameLength 止，64 位布局）。 */
const DIR_INFO_PREFIX_BYTES = 64;

/**
 * NTSTATUS → 错误码闭集映射。未列举的状态一律 channel-failed（含 ACCESS_DENIED——闭集
 * 没有「无权限」码，真实文件系统上的语义细分列入真机核验项，不提前编造）。
 */
function mapStatus(status, path) {
  const value = status >>> 0;
  if (value === STATUS_SUCCESS) return;
  if (value === STATUS_OBJECT_NAME_NOT_FOUND || value === STATUS_OBJECT_PATH_NOT_FOUND
    || value === STATUS_NO_SUCH_FILE) fail('file-not-found', path);
  if (value === STATUS_NOT_A_DIRECTORY || value === STATUS_FILE_IS_A_DIRECTORY) fail('not-a-directory', path);
  if (value === STATUS_INSUFFICIENT_RESOURCES) fail('handle-exhausted', path);
  fail('channel-failed', path);
}

/**
 * 段名结构核验：非空、无分隔符（正斜杠与反斜杠）、非 `.`/`..`、无 NUL、无流冒号
 * （打开流不在本适配器协议内，流后缀拒止由上层路径规则承担）、无 NT 命名空间前缀。
 * 核验在构造 OBJECT_ATTRIBUTES 之前完成，恶意形态不触碰 FFI。
 */
function assertSegmentName(name, path) {
  if (typeof name !== 'string' || name.length === 0) fail('invalid-segment', path);
  if (name === '.' || name === '..') fail('invalid-segment', path);
  if (name.includes('\\') || name.includes('/') || name.includes('\0')) fail('invalid-segment', path);
  if (name.includes(':')) fail('invalid-segment', path);
  if (name.startsWith('??\\') || name.startsWith('\\')) fail('invalid-segment', path);
}

/**
 * 根路径→NT 对象名：仅接受盘符绝对路径（`C:\dir\…`），UNC、设备命名空间、相对路径、
 * 含流冒号的形态一律 path-escape；尾部反斜杠归一，盘根保留单个反斜杠。段内 `.`/`..`
 * 与空段（连续分隔符）同样拒绝——本层只接受可证明受约束的形态，不做路径语义归一，
 * 点段归一由调用方在上游完成。
 */
function toRootNtPath(rootPath) {
  const normalized = rootPath.replaceAll('/', '\\');
  const match = /^([A-Za-z]):\\(.*)$/u.exec(normalized);
  if (match === null) fail('path-escape', rootPath);
  const rest = match[2].replace(/\\+$/u, '');
  if (rest.includes('\0') || rest.includes(':')) fail('path-escape', rootPath);
  if (rest === '') return `\\??\\${match[1]}:\\`;
  const segments = rest.split('\\');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('path-escape', rootPath);
  }
  return `\\??\\${match[1]}:\\${rest}`;
}

/** 按 koffi 实例缓存声明：同一实例上重复创建读取器不重复声明、不重复 koffi.load。 */
const declarationCache = new WeakMap();

/**
 * 声明 ntdll／kernel32 绑定与 NT 结构体。类型一律匿名注册（koffi.struct(null, …)／
 * koffi.pointer(ref)）：实名注册会在共享同一 koffi 实例的第二个模块副本（双实例化）或
 * 声明中途失败后的重试上命中「Duplicate type name」；匿名类型不占实例名表，重试安全。
 * 只声明实际用到的信息类：FileBasicInformation 的属性位与 FileAttributeTagInformation
 * 重复（后者另给 reparse tag，一问两得）；FileReparsePointInformation 是目录枚举过滤器，
 * 本层一律拒绝 reparse，用不到。
 * @param {object} koffi - 注入的 koffi 实例。
 * @returns {object} 声明结果（结构体类型与函数绑定）。声明层异常不在本函数转码——由
 *   createRestrictedReader 统一转为 channel-failed，不携带原生文本。
 */
function declareBindings(koffi) {
  const cached = declarationCache.get(koffi);
  if (cached !== undefined) return cached;

  const PVOID = koffi.pointer(koffi.opaque());
  const HANDLE = koffi.pointer(koffi.opaque());
  const PHANDLE = koffi.pointer(HANDLE);
  const UNICODE_STRING = koffi.struct(null, {
    Length: 'uint16',
    MaximumLength: 'uint16',
    Buffer: koffi.pointer('uint16'),
  });
  const OBJECT_ATTRIBUTES = koffi.struct(null, {
    Length: 'uint32',
    RootDirectory: HANDLE,
    ObjectName: koffi.pointer(UNICODE_STRING),
    Attributes: 'uint32',
    SecurityDescriptor: PVOID,
    SecurityQualityOfService: PVOID,
  });
  const IO_STATUS_BLOCK = koffi.struct(null, {
    // 联合体 { NTSTATUS Status; PVOID Pointer; } 占一个指针槽：状态在低 32 位。
    status: 'int32',
    statusPointerPadding: 'uint32',
    information: 'uint64',
  });
  const FILE_ATTRIBUTE_TAG_INFORMATION = koffi.struct(null, {
    FileAttributes: 'uint32',
    ReparseTag: 'uint32',
  });
  const FILE_STANDARD_INFORMATION = koffi.struct(null, {
    AllocationSize: 'int64',
    EndOfFile: 'int64',
    NumberOfLinks: 'uint32',
    DeletePending: 'uint8',
    Directory: 'uint8',
  });
  // 文件对象身份（design §3.4）：FileIdInformation＝卷序列号＋FILE_ID_128（16 字节数组），
  // 布局自检期望 24 字节。FileInternalInformation 经典布局是 64 位 Index（8 字节），但
  // Win10 1709 起 WDK／内核把该结构加宽为 FILE_ID_128（16 字节）——按 8 字节传长在现代
  // 内核上得 STATUS_INFO_LENGTH_MISMATCH（实测）；声明按 16 字节（Index＋8 字节续位），
  // 身份键仍取经典 64 位 Index（设计口径），续位只为满足内核长度、不参与键。
  const FILE_INTERNAL_INFORMATION = koffi.struct(null, {
    Index: 'int64',
    Continuation: koffi.array('uint8', 8),
  });
  const FILE_ID_INFORMATION = koffi.struct(null, {
    VolumeSerialNumber: 'int64',
    FileId: koffi.array('uint8', 16),
  });
  // 枚举记录选 FileDirectoryInformation（类 1）而非 FileBothDirectoryInformation：本层
  // 不需要 8.3 短名与 EaSize，记录更短、单批装填更多；属性位仍带 reparse 标记。
  const FILE_DIRECTORY_INFORMATION = koffi.struct(null, {
    NextEntryOffset: 'uint32',
    FileIndex: 'uint32',
    CreationTime: 'int64',
    LastAccessTime: 'int64',
    LastWriteTime: 'int64',
    ChangeTime: 'int64',
    EndOfFile: 'int64',
    AllocationSize: 'int64',
    FileAttributes: 'uint32',
    FileNameLength: 'uint32',
    // 变长记录以固定宽度名窗解码，再按 FileNameLength 截取；koffi 对定宽 char16 数组的
    // 解码形态（是否遇 NUL 截断）属真机核验项，截取逻辑对两种形态都收敛。
    FileName: koffi.array('char16', NAME_WINDOW_CHARS),
  });

  const declaredTypes = {
    AFM_UNICODE_STRING: UNICODE_STRING,
    AFM_OBJECT_ATTRIBUTES: OBJECT_ATTRIBUTES,
    AFM_IO_STATUS_BLOCK: IO_STATUS_BLOCK,
    AFM_FILE_ATTRIBUTE_TAG_INFORMATION: FILE_ATTRIBUTE_TAG_INFORMATION,
    AFM_FILE_STANDARD_INFORMATION: FILE_STANDARD_INFORMATION,
    AFM_FILE_DIRECTORY_INFORMATION: FILE_DIRECTORY_INFORMATION,
    AFM_FILE_INTERNAL_INFORMATION: FILE_INTERNAL_INFORMATION,
    AFM_FILE_ID_INFORMATION: FILE_ID_INFORMATION,
  };
  for (const [name, size] of Object.entries(EXPECTED_SIZES)) {
    if (declaredTypes[name].size !== size) fail('channel-failed');
  }

  const ntdll = koffi.load('ntdll.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const bind = (lib, name, result, args) => lib.func('__stdcall', name, result, args);

  const declared = {
    types: {
      PVOID, HANDLE, PHANDLE, UNICODE_STRING, OBJECT_ATTRIBUTES,
      IO_STATUS_BLOCK, FILE_ATTRIBUTE_TAG_INFORMATION, FILE_STANDARD_INFORMATION,
      FILE_DIRECTORY_INFORMATION, FILE_INTERNAL_INFORMATION, FILE_ID_INFORMATION,
    },
    ntCreateFile: bind(ntdll, 'NtCreateFile', 'int32', [
      PHANDLE, 'uint32', koffi.pointer(OBJECT_ATTRIBUTES), koffi.pointer(IO_STATUS_BLOCK),
      PVOID, 'uint32', 'uint32', 'uint32', 'uint32', PVOID, 'uint32',
    ]),
    ntClose: bind(ntdll, 'NtClose', 'int32', [HANDLE]),
    ntQueryInformationFile: bind(ntdll, 'NtQueryInformationFile', 'int32', [
      HANDLE, koffi.pointer(IO_STATUS_BLOCK), PVOID, 'uint32', 'uint32',
    ]),
    ntQueryDirectoryFile: bind(ntdll, 'NtQueryDirectoryFile', 'int32', [
      HANDLE, HANDLE, PVOID, PVOID, koffi.pointer(IO_STATUS_BLOCK), PVOID,
      'uint32', 'uint32', 'int8', koffi.pointer(UNICODE_STRING), 'int8',
    ]),
    ntReadFile: bind(ntdll, 'NtReadFile', 'int32', [
      HANDLE, HANDLE, PVOID, PVOID, koffi.pointer(IO_STATUS_BLOCK), PVOID,
      'uint32', koffi.pointer('int64'), koffi.pointer('uint32'),
    ]),
    // kernel32 辅助：终路径观测（GetFinalPathNameByHandleW）承担两用——根注册时记录根
    // 设备路径供对象身份与根级围栏，终句柄上逐次观测供目标级敏感围栏比对（design §3.4
    // 「路径」段）。SMB／第三方挂载上可能失败：根注册观测失败仍 null（根级 Win32 围栏
    // 不受影响）；终句柄观测失败由上层保守处置（path-observation-unavailable），本层
    // 不擅自放行。QueryDosDeviceW 是纯名字服务（盘符→NT 目标名），不触碰任何对象。
    getFinalPathNameByHandleW: bind(kernel32, 'GetFinalPathNameByHandleW', 'uint32', [HANDLE, PVOID, 'uint32', 'uint32']),
    queryDosDeviceW: bind(kernel32, 'QueryDosDeviceW', 'uint32', ['str16', PVOID, 'uint32']),
  };
  declarationCache.set(koffi, declared);
  return declared;
}

/**
 * 创建盘符→NT 目标名查询器（QueryDosDeviceW，design §3.4「路径」段围栏换算的名映射
 * 通道）：纯名字服务——只查对象管理器的符号链接目标，不打开、不触碰任何文件对象，
 * 与句柄观测原语（GetFinalPathNameByHandleW）互不替代。供根围栏把敏感根盘符换算为
 * NT 卷前缀（同卷多盘符形态的闭合），失败返回 null 由调用方回退既有推导。
 * @param {object} koffi - 注入的 koffi（与受限读取器同源）。
 * @returns {(driveLetter: string) => Promise<string[] | null>} 查询函数：单字母盘符
 *   （如 'x'）→该盘符的全部 NT 目标名（如 ['\\Device\\HarddiskVolume3']，subst 形态为
 *   ['\\??\\C:\\sub']）；查询失败或 koffi 不可用为 null。
 */
export function createDosDeviceQuerier(koffi) {
  if (typeof koffi?.load !== 'function') return () => Promise.resolve(null);
  return async (driveLetter) => {
    try {
      if (typeof driveLetter !== 'string' || /^[a-z]$/iu.test(driveLetter) !== true) return null;
      const ffi = declareBindings(koffi);
      const buffer = koffi.alloc('char16', 1024);
      try {
        const length = await new Promise((resolve, reject) => {
          try {
            ffi.queryDosDeviceW.async(`${driveLetter.toUpperCase()}:`, buffer, 1024, (error, value) => {
              if (error) reject(error);
              else resolve(value);
            });
          } catch (cause) {
            reject(cause);
          }
        });
        // 返回 0＝失败（GetLastError）；多目标以 NUL 分隔、双 NUL 结尾。
        if (typeof length !== 'number' || length <= 0 || length >= 1024) return null;
        const raw = koffi.decode.string16(buffer, length);
        const targets = raw.split('\0').map((item) => item.trim()).filter((item) => item.length > 0);
        return targets.length > 0 ? targets : null;
      } finally {
        koffi.free(buffer);
      }
    } catch {
      return null;
    }
  };
}

/** 模块级自增编号：读取器 bindingId 与句柄表条目 id 进程内唯一。 */
let nextReaderSeq = 0;
let nextHandleSeq = 0;

/**
 * 创建受限读取器。根句柄在创建时打开一次；此后所有对象都经根句柄逐段相对打开。
 * @param {object} options
 * @param {object} options.koffi - 注入的 koffi（宿主内置或插件自带，包装层择一）。
 * @param {string} options.rootPath - 已授权目录的盘符绝对路径。
 * @param {AbortSignal} [options.signal] - 取消信号：丢弃迟到结果、不再发起新调用并关闭句柄。
 * @param {number} [options.maxOpenObjects] - 同时打开对象上限（默认 64）。
 * @returns {Promise<object>} 读取器（方法见各注释）。
 * @throws {RestrictedReadError} 闭集错误码。
 */
export async function createRestrictedReader(options = {}) {
  const { rootPath, signal = null, maxOpenObjects = DEFAULT_MAX_OPEN_OBJECTS } = options;
  if (typeof options.koffi !== 'object' || options.koffi === null) fail('channel-failed', String(rootPath ?? ''));
  if (typeof rootPath !== 'string' || rootPath.length === 0) fail('path-escape', String(rootPath ?? ''));
  if (signal !== null && signal?.aborted === true) fail('cancelled', rootPath);
  let ffi;
  try {
    ffi = declareBindings(options.koffi);
  } catch {
    // 声明层（struct/pointer/load/func）的任何原生异常不裸抛：统一闭集 channel-failed。
    fail('channel-failed', rootPath);
  }
  const { types } = ffi;
  const koffi = options.koffi;
  const ntName = toRootNtPath(rootPath);

  const bindingId = `bind-${nextReaderSeq += 1}`;
  /** id → 条目（kind: 'dir'|'file'；根条目 isRoot，随读取器生命周期关闭）。 */
  const table = new Map();
  /** 打开过、尚未关闭的原生句柄（泄漏防线：dispose 强制清空）。 */
  const tracked = new Set();
  let cancelled = false;
  let disposed = false;

  const alloc = (type, count) => koffi.alloc(type, count);
  const encode = (ptr, type, value) => koffi.encode(ptr, type, value);
  /** 全形态透传 decode（含「指针＋字节偏移＋类型」的记录级解码）。 */
  const decode = (...args) => koffi.decode(...args);

  const isAborted = () => cancelled || signal?.aborted === true;
  const ensureActive = () => {
    if (isAborted()) fail('cancelled');
  };

  /**
   * FFI 异步调用：发起前查取消，结算时丢弃迟到结果；发起阶段的同步异常（参数编组等）
   * 与回调异常一律转为 channel-failed，原始异常文本不进入错误对象。
   */
  const call = (fn, ...args) => {
    ensureActive();
    return new Promise((resolve, reject) => {
      const settle = (err, value) => {
        if (isAborted()) reject(new RestrictedReadError('cancelled'));
        else if (err) reject(new RestrictedReadError('channel-failed'));
        else resolve(value);
      };
      try {
        fn.async(...args, settle);
      } catch {
        reject(new RestrictedReadError('channel-failed'));
      }
    });
  };
  /**
   * 收尾专用通道：取消后仍允许 NtClose（design §3.4「取消／收尾」）。通道自身故障
   * （发起同步抛错等）不向外传播——收尾失败不得顶替原始闭集错误，也不得中断其余
   * 句柄的回收。注意出表与走通道的顺序：close 先出 table、forceClose 在走本通道前
   * 已把句柄移出 tracked——通道真失败时该句柄已不在任何登记中，取消（abort→dispose）
   * 与显式 dispose 的全量循环只遍历仍登记的 table 与 tracked，追不到它，调用方也
   * 不能凭 id 重试关闭或读取。残余句柄没有可观测读数（不报告、不计数），实际回收
   * 只依赖进程退出；这是收尾路径的诚实边界，不承诺二次扫尾。
   */
  const callForClose = (handle) => new Promise((resolve) => {
    try {
      ffi.ntClose.async(handle, () => resolve());
    } catch {
      resolve();
    }
  });

  const forceClose = async (handle) => {
    if (handle === null || handle === undefined || handle === 0n) return;
    if (!tracked.delete(handle)) return; // 已关闭或非本读取器打开
    await callForClose(handle);
  };

  /**
   * 打开成功必须落进 tracked；句柄到手后的任何核验失败都在本函数内回收，不留泄漏窗口。
   * parentHandle 为 null 表示按完整 NT 名打开根；否则按 RootDirectory 相对名单段打开。
   * NtCreateFile 存在取消／FFI 异常竞态：回调结算失败时内核可能已把句柄写入 handleSlot
   * （根打开同走本函数）——catch 中尽力解码并经收尾通道关闭，解码自身抛错不吞原始异常，
   * 再按原错误重抛；全部槽内存（名字缓冲、OBJECT_ATTRIBUTES、句柄槽等）在 finally 释放。
   */
  const openByAttributes = async (parentHandle, name, kind, pathEcho) => {
    if (parentHandle !== null) assertSegmentName(name, pathEcho);
    let nameBuf = null;
    let nameSlot = null;
    let attributesSlot = null;
    let handleSlot = null;
    let iosb = null;
    try {
      // 名字块按码元数组写入：真 koffi 的 'str16' 是指针类型（const char16_t*），encode
      // 写入的是内部串副本的指针而非码元，内核会读到垃圾名——故按 'uint16' 数组直写码元
      // （真机核验 2026-11-08，koffi 3.1.1）。
      const nameUnits = new Array(name.length + 1);
      for (let i = 0; i < name.length; i += 1) nameUnits[i] = name.charCodeAt(i);
      nameUnits[name.length] = 0;
      nameBuf = alloc('uint16', nameUnits.length);
      encode(nameBuf, koffi.array('uint16', nameUnits.length), nameUnits);
      nameSlot = alloc(types.UNICODE_STRING, 1);
      encode(nameSlot, types.UNICODE_STRING, {
        Length: name.length * 2,
        MaximumLength: (name.length + 1) * 2,
        Buffer: nameBuf,
      });
      attributesSlot = alloc(types.OBJECT_ATTRIBUTES, 1);
      encode(attributesSlot, types.OBJECT_ATTRIBUTES, {
        Length: types.OBJECT_ATTRIBUTES.size,
        RootDirectory: parentHandle,
        ObjectName: nameSlot,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: null,
        SecurityQualityOfService: null,
      });
      handleSlot = alloc(types.HANDLE, 1);
      iosb = alloc(types.IO_STATUS_BLOCK, 1);
      const createOptions = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT
        | (kind === 'dir' ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
      let status;
      try {
        status = await call(
          ffi.ntCreateFile, handleSlot, DESIRED_READ, attributesSlot, iosb, null,
          0, SHARE_ALL, FILE_OPEN, createOptions, null, 0,
        );
      } catch (error) {
        let granted = null;
        try {
          granted = decode(handleSlot, types.HANDLE);
        } catch {
          granted = null;
        }
        if (granted !== null && granted !== undefined && granted !== 0n) {
          await callForClose(granted);
        }
        throw error;
      }
      mapStatus(status, pathEcho);
      const handle = decode(handleSlot, types.HANDLE);
      if (handle === null || handle === undefined || handle === 0n) fail('channel-failed', pathEcho);
      tracked.add(handle);
      try {
        await verifyHandle(handle, kind, pathEcho);
        return handle;
      } catch (error) {
        try {
          await forceClose(handle);
        } catch {
          // 关闭通道故障不顶替原始闭集错误（通道免疫见 callForClose，此处为防线冗余）。
        }
        throw error;
      }
    } finally {
      for (const slot of [nameBuf, nameSlot, attributesSlot, handleSlot, iosb]) {
        if (slot !== null) koffi.free(slot);
      }
    }
  };

  /**
   * 打开后核验：问 FileAttributeTagInformation——属性位给出目录形态，reparse tag 给出
   * 重解析身份。符号链接与挂载点 tag 命中即拒绝；设计对「不支持的重解析类型」同样返回
   * 不可核实，故属性位带 REPARSE_POINT 或 tag 非零一律 reparse-refused（拒绝范围内
   * OneDrive 占位符一类重解析文件是 design §3.4 已声明的取舍）。类型不符按
   * not-a-directory 拒绝（形态约束另由 CreateOptions 标志经内核强制，此处按返回属性复核）。
   */
  const verifyHandle = async (handle, kind, pathEcho) => {
    const infoSlot = alloc(types.FILE_ATTRIBUTE_TAG_INFORMATION, 1);
    const iosb = alloc(types.IO_STATUS_BLOCK, 1);
    try {
      const status = await call(
        ffi.ntQueryInformationFile, handle, iosb, infoSlot,
        types.FILE_ATTRIBUTE_TAG_INFORMATION.size, FILE_ATTRIBUTE_TAG_INFORMATION_CLASS,
      );
      mapStatus(status, pathEcho);
      const info = decode(infoSlot, types.FILE_ATTRIBUTE_TAG_INFORMATION);
      const attributes = info.FileAttributes >>> 0;
      const tag = info.ReparseTag >>> 0;
      if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 || tag !== 0) fail('reparse-refused', pathEcho);
      const isDirectory = (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0;
      if (kind === 'dir' && !isDirectory) fail('not-a-directory', pathEcho);
      if (kind === 'file' && isDirectory) fail('not-a-directory', pathEcho);
      return { attributes };
    } finally {
      koffi.free(infoSlot);
      koffi.free(iosb);
    }
  };

  /**
   * 终路径观测（VOLUME_NAME_NT＋FILE_NAME_NORMALIZED，design §3.4「路径」段）：定长
   * 1024 char16 缓冲，返回值 0 或贴上界（≥1024）都按观测失败返回 null。两个消费面：
   * 根注册时记入根身份（失败仍 null——根级还有 Win32 字面围栏承接，注册不受影响）；
   * 终句柄上逐次观测（失败为 null，上层按 path-observation-unavailable 保守拒止——
   * 超长终路径按观测失败保守处置，不放大缓冲、不重试循环）。
   */
  const observeDevicePath = async (handle) => {
    const buffer = alloc('char16', 1024);
    try {
      const length = await call(ffi.getFinalPathNameByHandleW, handle, buffer, 1024, 0x2);
      if (length === 0 || length >= 1024) return null;
      return koffi.decode.string16(buffer, length);
    } catch {
      return null;
    } finally {
      koffi.free(buffer);
    }
  };

  /**
   * 在已持有句柄上取文件对象身份（design §3.4「对象绑定」）：FileIdInformation（卷序列号
   * ＋128 位文件 id）优先，查询不可得（个别远程文件系统）回退 FileInternalInformation 的
   * 64 位 FileId；两者都不可得返回 null——该面不签发 localRef、缓存键退化为路径身份＋
   * 内容哈希（正文正确性由哈希承接），读取本身不受影响。身份键供上层比对：同名替换＝
   * 新文件 id＝身份变化，立即失效。
   * @param {object} handle - 已打开的文件句柄。
   * @returns {Promise<{scheme: 'file-id', key: string} | {scheme: 'internal', key: string} | null>}
   *   身份描述；查询不可得为 null。
   */
  const queryFileIdentity = async (handle) => {
    /** koffi 定长数组解码两形归一：真 koffi 解码为数字键对象、测试假件为 JS 数组。 */
    const bytesOf = (value, length) => {
      if (Array.isArray(value)) return value;
      if (value !== null && typeof value === 'object') {
        const bytes = [];
        for (let index = 0; index < length; index += 1) bytes.push(Number(value[index] ?? 0));
        return bytes;
      }
      return null;
    };
    const tryClass = async (infoClass, type) => {
      const slot = alloc(type, 1);
      const iosb = alloc(types.IO_STATUS_BLOCK, 1);
      try {
        const status = await call(ffi.ntQueryInformationFile, handle, iosb, slot, type.size, infoClass);
        if ((status >>> 0) !== STATUS_SUCCESS) return null;
        return decode(slot, type);
      } catch {
        return null;
      } finally {
        koffi.free(slot);
        koffi.free(iosb);
      }
    };
    const asHex = (value, width) => {
      const text = (typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)))).toString(16);
      return text.padStart(width, '0');
    };
    const idInfo = await tryClass(FILE_ID_INFORMATION_CLASS, types.FILE_ID_INFORMATION);
    if (idInfo !== null) {
      const fileId = bytesOf(idInfo.FileId, 16);
      if (fileId !== null) {
        const volume = asHex(idInfo.VolumeSerialNumber, 16);
        const idHex = fileId.map((byte) => asHex(byte, 2)).join('');
        return { scheme: 'file-id', key: `fid:${volume}:${idHex}` };
      }
    }
    const internalInfo = await tryClass(FILE_INTERNAL_INFORMATION_CLASS, types.FILE_INTERNAL_INFORMATION);
    if (internalInfo !== null) {
      return { scheme: 'internal', key: `fint:${asHex(internalInfo.Index, 16)}` };
    }
    return null;
  };

  /**
   * 对象身份描述。devicePath／segments／identityKey 语义不变（根观测值＋段链）；新增
   * finalDevicePath＝本次打开的终句柄上观测到的 NT 规范终路径（design §3.4「路径」段的
   * 目标级比对输入，每终句柄一次）：终段对象取终句柄观测值，根枚举条目取该次枚举前的
   * 根句柄重观测值，注册根条目取注册时观测值（与 devicePath 同值）。观测失败为 null——
   * 上层绑定面按 path-observation-unavailable 保守拒止；identityKey 不掺入该值（stale
   * 判据、缓存键、localRef 绑定不动）。
   */
  const makeIdentity = (devicePath, segments, finalDevicePath = null) => ({
    devicePath,
    segments: Object.freeze([...segments]),
    finalDevicePath,
    /**
     * 身份比较键：设备路径＋小写段链（按平台大小写规则比较，与字符串路径解耦）。
     * 设备路径观测失败（SMB 等）时退化为「//＋段链」，不同根可能同键——只影响上层
     * stale 判据（对象 id 进程内唯一，不产生越权读取）；是否掺入每绑定判别项与上层
     * 协议同定，属接线期决策。
     */
    identityKey: `${devicePath ?? ''}//${segments.map((segment) => segment.toLowerCase()).join('/')}`,
  });

  // —— 根句柄：按完整 NT 名打开一次，此后相对打开不再拼接完整路径 ——
  let rootHandle = null;
  try {
    rootHandle = await openByAttributes(null, ntName, 'dir', rootPath);
  } catch (error) {
    fail(error instanceof RestrictedReadError ? error.code : 'channel-failed', rootPath);
  }
  const devicePath = await observeDevicePath(rootHandle);
  const rootId = `h${nextHandleSeq += 1}`;
  table.set(rootId, {
    id: rootId, kind: 'dir', isRoot: true, handle: rootHandle,
    identity: makeIdentity(devicePath, [], devicePath),
    segments: [], sizeBytes: null, scanStarted: false, scanExhausted: false, pending: [], chain: null,
  });

  /** 关闭全部句柄并使读取器失效；abort 与显式 dispose 共用同一次收尾（可重复 await）。 */
  let disposePromise = null;
  const disposeInternal = async () => {
    disposed = true;
    cancelled = true;
    if (signal !== null && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
    const entries = [...table.values()];
    table.clear();
    const closedHandles = new Set();
    for (const entry of entries) {
      // 根枚举条目与注册条目共用根句柄：同一句柄只关一次（重复 NtClose 虽被吞错，
      // 但会打破「关闭数＝授予数」的收尾纪律）。
      if (closedHandles.has(entry.handle)) continue;
      closedHandles.add(entry.handle);
      try {
        await forceClose(entry.handle);
      } catch {
        // 单点失败不中断其余句柄回收（收尾通道免疫见 callForClose）。
      }
    }
    for (const handle of [...tracked]) {
      try {
        await forceClose(handle);
      } catch {
        // 同上。
      }
    }
  };
  const dispose = () => {
    if (disposePromise === null) disposePromise = disposeInternal();
    return disposePromise;
  };
  const onAbort = () => {
    if (cancelled) return;
    void dispose().catch(() => {});
  };
  if (signal !== null && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onAbort, { once: true });
    // 注册前已中止（创建窗口内）：监听器不会再触发，这里补收尾，避免根句柄泄漏。
    if (signal.aborted === true) onAbort();
  }

  const requireEntry = (id, kind) => {
    const entry = table.get(id);
    if (entry === undefined) fail('file-not-found', String(id));
    if (kind !== undefined && entry.kind !== kind) fail('not-a-directory', String(id));
    return entry;
  };

  /**
   * 逐段相对打开。中间段全部按目录打开（打开后即核验、用毕即关，链上的句柄只活到
   * 下一段打开成功）；终段按 file/dir 形态要求打开并常驻句柄表。
   */
  const openObject = async (segments, terminalKind) => {
    ensureActive();
    const pathEcho = segments.join('/');
    if (segments.length === 0) {
      if (terminalKind === 'file') fail('not-a-directory', pathEcho);
      // 根目录的每次枚举用独立条目：扫描状态（scanStarted／scanExhausted／待发队列）各自
      // 从零开始——复用根条目会把首次枚举的已耗尽状态带给后续每次枚举，第二次起永远空
      // 枚举（真实 NT 语义同：枚举位置在句柄上，重开枚举靠 RestartScan）。句柄复用注册
      // 时钉住的根句柄（同名替换不重新授予）；条目首扫 RestartScan=1 重置内核游标。
      // 该次枚举重新观测根句柄终路径写入条目（design §3.4「路径」段：根自身作为枚举
      // 目标不复用注册时的观测值——根被移动后注册观测已陈旧）；观测失败为 null，上层
      // list_dir 按 path-observation-unavailable 保守拒止。已知边界：两路并发根枚举共享
      // 同一句柄游标，各自的 RestartScan 会重置对方进度——上层工具面按请求顺序调用，
      // 并发根枚举不在本层协议内（真机核验清单项）。
      if (table.size >= maxOpenObjects + 1) fail('handle-exhausted', pathEcho);
      const root = table.get(rootId);
      const rootFinal = await observeDevicePath(root.handle);
      const rootEnumIdentity = makeIdentity(devicePath, [], rootFinal);
      const rootEnumId = `h${nextHandleSeq += 1}`;
      table.set(rootEnumId, {
        id: rootEnumId, kind: 'dir', isRoot: true, handle: root.handle,
        identity: rootEnumIdentity, segments: [], sizeBytes: null,
        scanStarted: false, scanExhausted: false, pending: [], chain: null,
      });
      return { id: rootEnumId, kind: 'dir', isRoot: true, sizeBytes: null, identity: rootEnumIdentity };
    }
    // 句柄上限检查先于异步打开，并发下可短暂超限：该上限是把泄漏转成可见失败的防线
    // 而非硬性边界——逐句柄表仍全量跟踪，dispose 全量回收。
    if (table.size >= maxOpenObjects + 1) fail('handle-exhausted', pathEcho);
    const intermediates = [];
    let terminalHandle = null;
    try {
      let parentHandle = rootHandle;
      for (let index = 0; index < segments.length; index += 1) {
        const isTerminal = index === segments.length - 1;
        const kind = isTerminal ? terminalKind : 'dir';
        const handle = await openByAttributes(parentHandle, segments[index], kind, pathEcho);
        if (isTerminal) {
          terminalHandle = handle;
          break;
        }
        intermediates.push(handle);
        parentHandle = handle;
      }
      let sizeBytes = null;
      if (terminalKind === 'file') {
        const infoSlot = alloc(types.FILE_STANDARD_INFORMATION, 1);
        const iosb = alloc(types.IO_STATUS_BLOCK, 1);
        try {
          const status = await call(
            ffi.ntQueryInformationFile, terminalHandle, iosb, infoSlot,
            types.FILE_STANDARD_INFORMATION.size, FILE_STANDARD_INFORMATION_CLASS,
          );
          mapStatus(status, pathEcho);
          sizeBytes = Number(decode(infoSlot, types.FILE_STANDARD_INFORMATION).EndOfFile);
        } finally {
          koffi.free(infoSlot);
          koffi.free(iosb);
        }
      }
      // 文件对象身份在已持有句柄上取文件 id（design §3.4）：FileIdInformation 优先、
      // FileInternalInformation 回退；查询不可得为 null（读取不受影响，上层按降级处理）。
      // 终句柄终路径观测与 queryFileIdentity 同点、每终句柄一次（design §3.4「路径」段
      // 目标级比对输入）：观测失败为 null，由上层绑定面保守处置；中间目录句柄不观测。
      const finalDevicePath = await observeDevicePath(terminalHandle);
      const fileIdentity = terminalKind === 'file' ? await queryFileIdentity(terminalHandle) : null;
      const id = `h${nextHandleSeq += 1}`;
      const entry = {
        id, kind: terminalKind, isRoot: false, handle: terminalHandle,
        identity: makeIdentity(devicePath, segments, finalDevicePath), fileIdentity,
        segments: [...segments], sizeBytes, scanStarted: false, scanExhausted: false, pending: [], chain: null,
      };
      table.set(id, entry);
      return { id, kind: terminalKind, isRoot: false, sizeBytes, identity: entry.identity, fileIdentity };
    } catch (error) {
      try {
        if (terminalHandle !== null) await forceClose(terminalHandle);
      } catch {
        // 关闭失败不顶替原始错误。
      }
      throw error;
    } finally {
      for (const handle of intermediates) {
        try {
          await forceClose(handle);
        } catch {
          // 单个中间句柄回收失败不中断其余回收。
        }
      }
    }
  };

  /**
   * 从仍存活的枚举缓冲解析 FileDirectoryInformation 记录链——解码必须在释放缓冲前完成，
   * 结果是纯 JS 值，不再引用原生内存。
   */
  const decodeDirectoryRecords = (buffer, bytes) => {
    const records = [];
    let offset = 0;
    while (offset + DIR_INFO_PREFIX_BYTES <= bytes) {
      const record = decode(buffer, offset, types.FILE_DIRECTORY_INFORMATION);
      const attributes = record.FileAttributes >>> 0;
      const nameLength = record.FileNameLength >>> 0;
      records.push({
        name: String(record.FileName ?? '').slice(0, Math.floor(nameLength / 2)),
        isDirectory: (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0,
        isReparsePoint: (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0,
        sizeBytes: Number(record.EndOfFile),
      });
      const next = record.NextEntryOffset >>> 0;
      if (next === 0) break;
      offset += next;
    }
    return records;
  };

  /**
   * 单批枚举：填一次变长缓冲，按 NextEntryOffset 链走记录。缓冲装不下单条记录时放大
   * 一次重试；仍装不下按 channel-failed（超长名的真实行为属真机核验项）。RestartScan
   * 标志发起前置位（并发调用只有一次首扫；条目内另由 list 串行化），首扫失败回滚该标志。
   *
   * 解码余量：内核只保证每条记录完整落在传给它的 Length 内，而记录按 1088 字节定宽
   * 结构体解码、koffi decode 无边界检查——末条贴尾时起点＋定宽尺寸必然超出 Length。
   * 分配块在 Length 之外多留一个定宽结构的尺寸：贪心装填下末条起点 ≥ Length−最小记录，
   * 起点＋1088 ≤ Length＋1088＝分配长，按结构体解码永不越出分配块；步进仍由
   * NextEntryOffset=0 终止，超出名窗的尾余量内容不参与任何取值。
   */
  const enumerateBatch = async (entry) => {
    const attempt = async (bufferBytes) => {
      ensureActive();
      const slack = types.FILE_DIRECTORY_INFORMATION.size;
      const buffer = alloc('uint8', bufferBytes + slack);
      const iosb = alloc(types.IO_STATUS_BLOCK, 1);
      const restart = entry.scanStarted ? 0 : 1;
      entry.scanStarted = true;
      try {
        const status = await call(
          ffi.ntQueryDirectoryFile, entry.handle, null, null, null, iosb, buffer,
          bufferBytes, FILE_DIRECTORY_INFORMATION_CLASS, 0, null, restart,
        );
        const value = status >>> 0;
        if (value === STATUS_NO_MORE_FILES) return { records: [] };
        if (value === STATUS_BUFFER_TOO_SMALL || value === STATUS_BUFFER_OVERFLOW_WARN || value === STATUS_INFO_LENGTH_MISMATCH) {
          return { tooSmall: true, records: [] };
        }
        mapStatus(status, `${entry.id}`);
        // 内核契约保证 information ≤ 传入 Length；钳制后即使真机违约越报，记录游走也
        // 不越出缓冲（贪心装填下解码始终落在分配块内，见上）。
        const bytes = Math.min(Number(decode(iosb, types.IO_STATUS_BLOCK).information), bufferBytes);
        return { tooSmall: false, records: decodeDirectoryRecords(buffer, bytes) };
      } catch (error) {
        if (restart === 1) entry.scanStarted = false;
        throw error;
      } finally {
        koffi.free(buffer);
        koffi.free(iosb);
      }
    };
    let result = await attempt(ENUM_BUFFER_BYTES);
    if (result.tooSmall === true) {
      result = await attempt(ENUM_RETRY_BUFFER_BYTES);
      if (result.tooSmall === true) fail('channel-failed', `${entry.id}`);
    }
    return result.records;
  };

  const reader = {
    bindingId,

    /** 根身份（设备路径＋空段链）。 */
    get rootIdentity() {
      return table.get(rootId)?.identity ?? null;
    },

    /**
     * 打开文件（终段 FILE_NON_DIRECTORY_FILE），返回绑定 id、打开时大小、对象身份与
     * 文件 id 身份（design §3.4：文件 id 在已持有句柄上取，查询不可得为 null）。
     * @param {string[]} segments - 相对根的段链（每段在此复检结构规则）。
     */
    async openFile(segments) {
      return openObject(Array.from(segments ?? []), 'file');
    },

    /** 打开目录（终段 FILE_DIRECTORY_FILE）；空段链返回根自身（列根目录用）。 */
    async openDir(segments) {
      return openObject(Array.from(segments ?? []), 'dir');
    },

    /**
     * 从同一句柄读取字节。请求长度按 64 KiB 封顶（分段续读协议由上层游标承担）；
     * nextOffset/eof 支持续读；越过 EOF 返回空字节并标 eof。
     */
    async read(id, offsetBytes = 0, lengthBytes) {
      ensureActive();
      const entry = requireEntry(id, 'file');
      const offset = Number(offsetBytes);
      const requested = lengthBytes === undefined ? MAX_READ_BYTES : Number(lengthBytes);
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(requested) || requested < 0) {
        fail('channel-failed', `${id}`);
      }
      const want = Math.min(requested, MAX_READ_BYTES);
      if (want === 0) {
        return { bytes: Buffer.alloc(0), nextOffset: offset, eof: offset >= (entry.sizeBytes ?? 0) };
      }
      const buffer = alloc('uint8', want);
      const offsetSlot = alloc('int64', 1);
      const iosb = alloc(types.IO_STATUS_BLOCK, 1);
      try {
        encode(offsetSlot, 'int64', offset);
        const status = await call(
          ffi.ntReadFile, entry.handle, null, null, null, iosb, buffer, want, offsetSlot, null,
        );
        if ((status >>> 0) === STATUS_END_OF_FILE) {
          return { bytes: Buffer.alloc(0), nextOffset: offset, eof: true };
        }
        mapStatus(status, `${id}`);
        const got = Number(decode(iosb, types.IO_STATUS_BLOCK).information);
        // 先真拷贝脱离原生内存再释放：Buffer.from(ArrayBuffer) 只建视图不复制，会随
        // koffi.free 悬空；经 TypedArray 构造是复制语义。
        const bytes = Buffer.from(new Uint8Array(koffi.view(buffer, got), 0, got));
        return { bytes, nextOffset: offset + got, eof: got < want };
      } finally {
        koffi.free(buffer);
        koffi.free(offsetSlot);
        koffi.free(iosb);
      }
    },

    /**
     * 同句柄目录枚举（续读游标即句柄上的枚举位置，不凭路径重开）。一次缓冲装填可能带回
     * 超过 limit 的记录，而内核游标已整批前移——超出部分存入条目内待发队列，下一次调用
     * 先服务队列再继续装填，避免分页丢条目。条目含名称、目录形态、reparse 标记与大小；
     * `.`/`..` 两个合成段过滤掉。limit 按 200 封顶；done=false 表示可能还有余量，
     * 凭同一 id 继续。同一条目的调用按到达顺序整体串行（条目内 promise 链）：pending
     * 的取用与枚举推进不与并发调用交叉，两路并发首查不会各自 RestartScan 或在装填前
     * 先取空 pending（重复／丢条目）。
     */
    async list(id, limit) {
      ensureActive();
      const entry = requireEntry(id, 'dir');
      const want = Math.min(Number.isInteger(limit) ? limit : MAX_LIST_ENTRIES, MAX_LIST_ENTRIES);
      if (want <= 0) {
        // 零限不装填：按现有余量收尾——未枚举完不谎报 done，已耗尽则如实收尾。
        return { entries: [], done: entry.pending.length === 0 && entry.scanExhausted };
      }
      const run = async () => {
        const collected = entry.pending.splice(0, want);
        while (collected.length < want && !entry.scanExhausted) {
          const batch = await enumerateBatch(entry);
          if (batch.length === 0) {
            entry.scanExhausted = true;
            break;
          }
          const usable = batch.filter((item) => item.name !== '.' && item.name !== '..');
          const room = want - collected.length;
          collected.push(...usable.slice(0, room));
          entry.pending.push(...usable.slice(room));
        }
        const done = entry.pending.length === 0 && entry.scanExhausted;
        return { entries: collected, done };
      };
      const own = (entry.chain ?? Promise.resolve()).catch(() => {}).then(run);
      entry.chain = own;
      return own;
    },

    /** 对象身份描述（stale／root-changed 判据；与字符串路径解耦）。 */
    describe(id) {
      const entry = table.get(id);
      if (entry === undefined) return null;
      return {
        id, kind: entry.kind, isRoot: entry.isRoot, identity: entry.identity,
        ...(entry.fileIdentity !== null && entry.fileIdentity !== undefined ? { fileIdentity: entry.fileIdentity } : {}),
      };
    },

    /**
     * 关闭单个绑定。根句柄（注册条目与根枚举条目共用）随读取器生命周期，不随单次枚举
     * 关闭——根枚举条目 close 只出表（腾出句柄表上限的防御位），注册条目永不出表。
     */
    async close(id) {
      const entry = table.get(id);
      if (entry === undefined || id === rootId) return;
      table.delete(id);
      if (entry.isRoot) return;
      await forceClose(entry.handle);
    },

    /** 关闭全部句柄并使读取器失效；取消路径（abort）自动走到这里。 */
    dispose,
  };

  return reader;
}
