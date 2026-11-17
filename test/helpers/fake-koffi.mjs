/**
 * 假 koffi 与虚拟文件系统样本——受限读取层的共用测试假件。
 *
 * 全部用注入的假 koffi：结构体声明按 64 位对齐规则算尺寸（与真 koffi 的 C ABI 布局一致，
 * 模块的布局自检在假件上同样生效）；句柄表按可编程虚拟文件系统仿真 NT 语义（相对打开、
 * reparse 打开、目录枚举记录链、EOF 读取）。真机行为（真实 koffi＋真实文件系统）明确不在
 * 本假件范围，属 design §3.4／§11.3 的真机核验清单。
 *
 * 假件把两条安全不变量做成断言而非仅作观察：相对打开的段名绝不含分隔符／点段（不可
 * 跟随性的可测形态）、一切打开必带 FILE_OPEN_REPARSE_POINT。取消后非 NtClose 的新调用
 * 直接失败，取消纪律因此也是被断言的。原生内存按 alloc/free 记账并入 assertNoLeaks：
 * 授予数必须等于释放数加活块数，悬空视图由释放时擦除暴露；decode 按分配块断言读址
 * 范围（offset＋类型尺寸不得超过块容量），越界解码直接红。
 */
import assert from 'node:assert/strict';
import { createRestrictedReader, RestrictedReadError } from '../../lib/restricted-read.js';

export const ROOT_PATH = 'C:\\work\\root';
export const ROOT_NT_NAME = '\\??\\C:\\work\\root';
export const ROOT_DEVICE_PATH = '\\Device\\FakeVolume\\root';
export const IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003;
export const IO_REPARSE_TAG_SYMLINK = 0xA000000C;
export const FILE_OPEN_REPARSE_POINT = 0x00200000;

// ---- 假 koffi ----

const POINTER_SIZE = 8;
const PRIMITIVES = new Map([
  ['uint8', { size: 1, alignment: 1 }],
  ['char16', { size: 2, alignment: 2 }],
  ['uint16', { size: 2, alignment: 2 }],
  ['uint32', { size: 4, alignment: 4 }],
  ['int32', { size: 4, alignment: 4 }],
  ['int64', { size: 8, alignment: 8 }],
  ['uint64', { size: 8, alignment: 8 }],
]);

class FakeType {
  constructor(kind, name, size, alignment, extra = {}) {
    Object.assign(this, { kind, name, size, alignment }, extra);
  }
}

/**
 * 假 koffi：声明接口与真件同构（load/func/struct/pointer/opaque/array/alloc/free/encode/
 * decode/view），结构尺寸按 C ABI 对齐规则计算；函数只经 async 回调调用。与真件一致的
 * 两条注册纪律：具名类型（struct/pointer 传名）占实例名表、重名即抛；alloc/free 成对
 * 记账且释放后擦除内容（悬空视图、释放后解码都会以脏数据形态暴露）。
 */
export class FakeKoffi {
  constructor() {
    this.libs = new Map();
    this.calls = [];
    /** 打开中句柄：BigInt → { node }（NtClose 删除）。 */
    this.handles = new Map();
    /** 历史句柄→节点名（中间句柄关闭后断言仍可追溯其节点名）。 */
    this.handleToName = new Map();
    this.nextHandle = 0x1000n;
    this.delayMs = new Map();
    this.aborted = false;
    this.dirCursors = new Map();
    this.rootsByNtName = new Map();
    this.violations = [];
    this.forceStatus = null;
    this.grantCount = 0;
    /** 具名类型注册表（真 koffi 实例级名表的同构形态）。 */
    this.typeNames = new Set();
    /** 声明层故障注入：load 抛错／导出缺失。 */
    this.loadError = null;
    this.missingFuncs = new Set();
    /** 一次性故障注入：下一次该 API 的 async 发起同步抛错。 */
    this.throwSyncOnce = new Set();
    /** 一次性竞态注入：NtCreateFile 在内核写入句柄后以 FFI 错误结算（可选连带句柄解码损坏）。 */
    this.faultAfterGrant = null;
    this.breakNextHandleDecode = false;
    /** 原生内存记账：alloc 入册、free 出册并擦除。 */
    this.liveAllocations = new Set();
    this.allocCount = 0;
    this.freeCount = 0;
    /** 文件 id 分配计数（design §3.4 对象绑定：每文件节点惰性分配稳定 128 位 id）。 */
    this.nextFileId = 0x210000;
    /** 故障旋钮：FileIdInformation（类 59）／FileInternalInformation（类 4）按 STATUS_NOT_SUPPORTED
     *  回退（个别远程文件系统形态），供「文件 id 查询不可得→不签发 localRef」降级路径测试。 */
    this.fileIdInfoUnsupported = false;
    this.internalInfoUnsupported = false;
    /** 故障旋钮：GetFinalPathNameByHandleW 一律按失败结算（返回 0），驱动
     *  「终句柄观测失败→path-observation-unavailable 保守拒止」路径。 */
    this.finalPathFail = false;
    /** 盘符→NT 目标名（QueryDosDeviceW 名映射注入表；键为 'c:' 小写形态）。 */
    this.dosDevices = new Map();
  }

  setDelay(apiName, ms) {
    this.delayMs.set(apiName, ms);
  }

  /** 注入「下一次该函数返回此 NTSTATUS」（未映射状态→channel-failed 等路径测试用）。 */
  setStatusOnce(apiName, status) {
    this.forceStatus = { apiName, status };
  }

  /** 注入「下一次 NtCreateFile 在句柄已写入后以 FFI 错误结算」。 */
  faultNextCreateAfterGrant(decodeBreaks = false) {
    this.faultAfterGrant = { apiName: 'NtCreateFile' };
    this.breakNextHandleDecode = decodeBreaks;
  }

  attachSignal(signal) {
    signal.addEventListener('abort', () => {
      this.aborted = true;
    }, { once: true });
  }

  registerTypeName(name) {
    if (this.typeNames.has(name)) throw new Error(`fake-koffi: Duplicate type name '${name}'`);
    this.typeNames.add(name);
  }

  opaque() {
    return new FakeType('opaque', null, 0, 1);
  }

  pointer(nameOrRef, maybeRef) {
    // 与真件按参数个数区分：pointer(ref) 是匿名指针（字符串 ref 是类型名，不注册），
    // pointer(name, ref) 才是具名注册。
    if (maybeRef !== undefined) {
      this.registerTypeName(nameOrRef);
      return new FakeType('pointer', nameOrRef, POINTER_SIZE, POINTER_SIZE, { ref: maybeRef });
    }
    return new FakeType('pointer', null, POINTER_SIZE, POINTER_SIZE, { ref: nameOrRef });
  }

  array(ref, len) {
    const resolved = this.resolve(ref);
    return new FakeType('array', null, resolved.size * len, resolved.alignment, { ref: resolved, len });
  }

  struct(name, def) {
    if (name !== null && name !== undefined) this.registerTypeName(name);
    let offset = 0;
    let alignment = 1;
    const members = {};
    for (const [memberName, spec] of Object.entries(def)) {
      const type = this.resolve(spec);
      alignment = Math.max(alignment, type.alignment);
      offset = Math.ceil(offset / type.alignment) * type.alignment;
      members[memberName] = { type, offset };
      offset += type.size;
    }
    const size = Math.ceil(offset / alignment) * alignment;
    return new FakeType('struct', name, size, alignment, { members });
  }

  resolve(spec) {
    if (spec instanceof FakeType) return spec;
    const primitive = PRIMITIVES.get(spec);
    if (primitive === undefined) throw new Error(`fake-koffi: 未支持的类型 ${spec}`);
    return new FakeType('primitive', spec, primitive.size, primitive.alignment);
  }

  alloc(type, count) {
    const resolved = this.resolve(type);
    const slot = {
      __fakeSlot: true, type: resolved, count, value: null, fields: null,
      bytes: null, str: null, records: null, str16value: null,
      /** 分配块容量（字节）：decode 的读址范围断言依据。 */
      capacity: resolved.size * count,
    };
    if (resolved.kind === 'primitive' && ['uint8', 'uint16'].includes(resolved.name)) {
      slot.bytes = Buffer.alloc(resolved.size * count);
    }
    this.liveAllocations.add(slot);
    this.allocCount += 1;
    return slot;
  }

  /** free 后擦除内容：释放后的读取（悬空视图／残留解码）以脏数据形态暴露。 */
  free(slot) {
    if (!this.liveAllocations.has(slot)) {
      throw new Error('fake-invariant: 释放未在册的原生内存（未分配或重复释放）');
    }
    this.liveAllocations.delete(slot);
    this.freeCount += 1;
    if (slot.bytes !== null) slot.bytes.fill(0xff);
    slot.fields = null;
    slot.records = null;
    slot.str = null;
    slot.str16value = null;
    slot.value = undefined;
  }

  encode(ptr, type, value) {
    const resolved = this.resolve(type);
    if (resolved.kind === 'struct') {
      ptr.fields = { ...(ptr.fields ?? {}), ...value };
    } else if (resolved.kind === 'array' && resolved.ref.name === 'uint16') {
      // 名字块写入（与真 koffi 的 array('uint16', n) 编组同构）：逐码元写 bytes，NUL 结尾入串。
      if (ptr.bytes === null || resolved.ref.size * value.length > ptr.capacity) {
        throw new Error('fake-invariant: 名字块容量不足或非字节缓冲');
      }
      for (let i = 0; i < value.length; i += 1) ptr.bytes.writeUInt16LE(value[i], i * 2);
      ptr.str = String.fromCharCode(...value.filter((unit) => unit !== 0));
    } else {
      ptr.value = value;
    }
  }

  /**
   * 支持 decode(ptr, type) 与记录级 decode(ptr, offset, type)；string16 读终路径缓冲。
   * 真件 decode 无边界检查（koffi values.md 证实），假件按分配块断言读址范围——
   * offset＋类型尺寸超出块容量即抛，越界解码直接红。
   */
  decode = Object.assign(
    (ptr, offsetOrType, maybeType) => {
      if (ptr?.__breakDecode === true) {
        ptr.__breakDecode = false;
        throw new Error('fake-koffi: 句柄槽解码失败（通道损坏形态）');
      }
      const [offset, type] = maybeType === undefined ? [0, offsetOrType] : [offsetOrType, maybeType];
      const resolved = this.resolve(type);
      if (offset + resolved.size > ptr.capacity) {
        throw new Error(
          `fake-invariant: 解码越界（偏移 ${offset}＋尺寸 ${resolved.size} 超出分配块 ${ptr.capacity}）`,
        );
      }
      if (resolved.kind === 'struct') {
        // 枚举记录结构按匿名注册（随模块）：按成员形状识别——唯一带 FileName 定宽名窗的记录。
        if (resolved.members?.FileName !== undefined) {
          const record = ptr.records?.get(offset);
          if (record === undefined) throw new Error(`fake-koffi: 记录偏移 ${offset} 无记录`);
          return record;
        }
        return ptr.fields;
      }
      return ptr.value;
    },
    {
      string16: (ptr, length) => (ptr.str16value ?? '').slice(0, length),
    },
  );

  view(ptr, length) {
    return ptr.bytes === null ? new Uint8Array(0) : ptr.bytes.subarray(0, length);
  }

  load(name) {
    if (this.loadError !== null) throw this.loadError;
    const existing = this.libs.get(name);
    if (existing !== undefined) return existing;
    const lib = {
      func: (convention, fnName) => {
        if (this.missingFuncs.has(fnName)) throw new Error(`fake-koffi: 找不到导出 ${fnName}`);
        return this.makeFunction(fnName);
      },
    };
    this.libs.set(name, lib);
    return lib;
  }

  makeFunction(apiName) {
    const impl = this.dispatch.bind(this, apiName);
    const fn = () => {
      throw new Error('fake-koffi: 同步调用未约定（模块应全走 async）');
    };
    fn.async = (...argsWithCb) => {
      const callback = argsWithCb[argsWithCb.length - 1];
      const args = argsWithCb.slice(0, -1);
      if (this.throwSyncOnce.delete(apiName)) {
        throw new Error('fake-koffi: 参数编组同步抛错');
      }
      // 取消纪律：中止后仅允许 NtClose（收尾）；其他新调用记为违规并失败。
      if (this.aborted && apiName !== 'NtClose') {
        this.violations.push(`取消后新调用 ${apiName}`);
        callback(new Error(`fake-invariant: 取消后仍发起 ${apiName}`));
        return;
      }
      const delay = this.delayMs.get(apiName) ?? 0;
      setTimeout(() => {
        try {
          impl(...args, callback);
        } catch (error) {
          callback(error);
        }
      }, delay);
    };
    return fn;
  }

  dispatch(apiName, ...rest) {
    const callback = rest.pop();
    if (this.forceStatus !== null && this.forceStatus.apiName === apiName) {
      const status = this.forceStatus.status;
      this.forceStatus = null;
      return callback(null, status);
    }
    const handler = {
      NtCreateFile: this.ntCreateFile,
      NtClose: this.ntClose,
      NtQueryInformationFile: this.ntQueryInformationFile,
      NtQueryDirectoryFile: this.ntQueryDirectoryFile,
      NtReadFile: this.ntReadFile,
      GetFinalPathNameByHandleW: this.getFinalPathNameByHandleW,
      QueryDosDeviceW: this.queryDosDeviceW,
    }[apiName];
    if (handler === undefined) throw new Error(`fake-koffi: 未实现 ${apiName}`);
    handler.call(this, ...rest, callback);
  }

  ntCreateFile(handleSlot, desired, attributesSlot, iosb, allocationSize, fileAttributes, share, disposition, createOptions, eaBuffer, eaLength, callback) {
    const fields = attributesSlot.fields ?? {};
    const parentHandle = fields.RootDirectory ?? null;
    const nameSlot = fields.ObjectName;
    const name = nameSlot === null || nameSlot === undefined ? null : nameSlot.fields.Buffer.str;
    // 不变量一：一切打开必带 FILE_OPEN_REPARSE_POINT（可跟随打开直接红）。
    if ((createOptions & FILE_OPEN_REPARSE_POINT) === 0) {
      throw new Error('fake-invariant: 打开未带 FILE_OPEN_REPARSE_POINT');
    }
    this.calls.push({ api: 'NtCreateFile', parentHandle, name, createOptions, desired, share, disposition });
    if (parentHandle === null) {
      const node = this.rootsByNtName.get(name.toLowerCase());
      if (node === undefined) return callback(null, 0xC0000034);
      if (node.kind !== 'dir') return callback(null, 0xC0000103);
      return this.grant(handleSlot, iosb, node, { chain: [], rootDevicePath: node.devicePath ?? null, rootNtName: name }, callback);
    }
    // 不变量二：相对段名绝不含分隔符、非点段、非空——不可跟随性的可测形态。
    if (name.length === 0 || name.includes('\\') || name.includes('/') || name === '.' || name === '..') {
      throw new Error(`fake-invariant: 段名形态逃逸（${JSON.stringify(name)}）`);
    }
    const parent = this.handles.get(parentHandle);
    if (parent === undefined) return callback(null, 0xC0000008);
    const child = parent.node.children.get(name.toLowerCase());
    if (child === undefined) return callback(null, 0xC0000034);
    if (child.kind === 'file' && (createOptions & 0x1) !== 0) return callback(null, 0xC0000103);
    if (child.kind === 'dir' && (createOptions & 0x40) !== 0) return callback(null, 0xC00000BA);
    return this.grant(handleSlot, iosb, child, {
      chain: [...parent.chain, name],
      rootDevicePath: parent.rootDevicePath,
      rootNtName: parent.rootNtName,
    }, callback);
  }

  grant(handleSlot, iosb, node, trail, callback) {
    const handle = this.nextHandle += 1n;
    this.handles.set(handle, {
      node,
      chain: trail.chain,
      rootDevicePath: trail.rootDevicePath,
      rootNtName: trail.rootNtName,
    });
    this.handleToName.set(handle, node.name);
    this.grantCount += 1;
    handleSlot.value = handle;
    iosb.fields = { status: 0, statusPointerPadding: 0, information: 1 };
    // 竞态形态：内核已把句柄写进槽，FFI 层随后报编组错误（可选连带句柄解码损坏）。
    if (this.faultAfterGrant !== null && this.faultAfterGrant.apiName === 'NtCreateFile') {
      this.faultAfterGrant = null;
      if (this.breakNextHandleDecode) {
        this.breakNextHandleDecode = false;
        handleSlot.__breakDecode = true;
      }
      callback(new Error('fake-koffi: 返回值编组失败'), undefined);
      return;
    }
    callback(null, 0);
  }

  ntClose(handle, callback) {
    if (!this.handles.has(handle)) {
      throw new Error('fake-invariant: NtClose 未知句柄（重复关闭或未打开句柄）');
    }
    this.handles.delete(handle);
    this.calls.push({ api: 'NtClose', handle });
    callback(null, 0);
  }

  ntQueryInformationFile(handle, iosb, infoSlot, length, fileClass, callback) {
    const entry = this.handles.get(handle);
    if (entry === undefined) return callback(null, 0xC0000008);
    this.calls.push({ api: 'NtQueryInformationFile', handle, fileClass });
    const node = entry.node;
    if (fileClass === 35) {
      const attributes = (node.kind === 'dir' ? 0x10 : 0) | ((node.tag ?? 0) !== 0 ? 0x400 : 0);
      infoSlot.fields = { FileAttributes: attributes, ReparseTag: node.tag ?? 0 };
      return callback(null, 0);
    }
    if (fileClass === 5) {
      const size = node.content?.length ?? 0;
      infoSlot.fields = {
        AllocationSize: size, EndOfFile: size, NumberOfLinks: 1,
        DeletePending: 0, Directory: node.kind === 'dir' ? 1 : 0,
      };
      return callback(null, 0);
    }
    if (fileClass === 59) {
      // 文件对象身份（design §3.4）：每文件节点惰性分配稳定 128 位 id（同名替换＝新节点＝
      // 新 id，与真实文件系统语义同构）；卷号固定。旋钮可模拟个别远程文件系统的不可得。
      if (this.fileIdInfoUnsupported) return callback(null, 0xC00000BB);
      if (node.fileId128 === undefined) {
        const seed = this.nextFileId += 7;
        node.fileId128 = Array.from({ length: 16 }, (_, index) => (seed + index * 31) & 0xff);
      }
      infoSlot.fields = { VolumeSerialNumber: 0x00d4c3b2, FileId: [...node.fileId128] };
      return callback(null, 0);
    }
    if (fileClass === 4) {
      if (this.internalInfoUnsupported) return callback(null, 0xC00000BB);
      if (node.fileId64 === undefined) node.fileId64 = BigInt((this.nextFileId += 13) & 0xffffffff);
      infoSlot.fields = { Index: node.fileId64 };
      return callback(null, 0);
    }
    throw new Error(`fake-koffi: 未实现的信息类 ${fileClass}`);
  }

  ntQueryDirectoryFile(handle, event, apcRoutine, apcContext, iosb, buffer, length, fileClass, returnSingleEntry, fileNameSlot, restartScan, callback) {
    const entry = this.handles.get(handle);
    if (entry === undefined) return callback(null, 0xC0000008);
    if (entry.node.kind !== 'dir') return callback(null, 0xC0000103);
    if (fileClass !== 1) throw new Error(`fake-koffi: 未实现的枚举信息类 ${fileClass}`);
    this.calls.push({ api: 'NtQueryDirectoryFile', handle, restartScan, length });
    if (restartScan === 1) this.dirCursors.delete(handle);
    let remaining = this.dirCursors.get(handle);
    if (remaining === undefined) {
      // NTFS 层枚举确实返回 `.` 与 `..` 合成段（cmd dir 可见），模块必须过滤。
      remaining = ['.', '..', ...[...entry.node.children.values()].map((child) => child.name)];
    }
    const records = [];
    let used = 0;
    while (remaining.length > 0) {
      const name = remaining[0];
      const recordBytes = 64 + Math.ceil((name.length * 2) / 8) * 8;
      if (used + recordBytes > length) break;
      remaining = remaining.slice(1);
      const child = name === '.' || name === '..' ? null : entry.node.children.get(name.toLowerCase());
      records.push({ name, child, recordBytes });
      used += recordBytes;
    }
    this.dirCursors.set(handle, remaining);
    if (records.length === 0) {
      iosb.fields = { status: 0x80000006, statusPointerPadding: 0, information: 0 };
      return callback(null, 0x80000006);
    }
    const recordMap = new Map();
    let offset = 0;
    for (const record of records) {
      const child = record.child;
      recordMap.set(offset, {
        NextEntryOffset: 0,
        FileIndex: 0,
        CreationTime: 0n, LastAccessTime: 0n, LastWriteTime: 0n, ChangeTime: 0n,
        EndOfFile: BigInt(child === null ? 0 : (child.content?.length ?? 0)),
        AllocationSize: BigInt(child === null ? 0 : (child.content?.length ?? 0)),
        FileAttributes: child === null ? 0x10 : ((child.kind === 'dir' ? 0x10 : 0) | ((child.tag ?? 0) !== 0 ? 0x400 : 0)),
        FileNameLength: record.name.length * 2,
        FileName: record.name + '\0'.repeat(512 - record.name.length),
      });
      offset += record.recordBytes;
    }
    let cursor = 0;
    for (let index = 0; index < records.length; index += 1) {
      const record = recordMap.get(cursor);
      record.NextEntryOffset = index === records.length - 1 ? 0 : records[index].recordBytes;
      cursor += records[index].recordBytes;
    }
    buffer.records = recordMap;
    iosb.fields = { status: 0, statusPointerPadding: 0, information: offset };
    return callback(null, 0);
  }

  ntReadFile(handle, event, apcRoutine, apcContext, iosb, buffer, length, byteOffsetSlot, key, callback) {
    const entry = this.handles.get(handle);
    if (entry === undefined) return callback(null, 0xC0000008);
    const offset = Number(byteOffsetSlot?.value ?? 0);
    this.calls.push({ api: 'NtReadFile', handle, offset, length });
    const node = entry.node;
    if (node.kind !== 'file' || node.content === undefined) return callback(null, 0xC0000002);
    if (offset >= node.content.length) {
      iosb.fields = { status: 0xC0000011, statusPointerPadding: 0, information: 0 };
      return callback(null, 0xC0000011);
    }
    const slice = node.content.subarray(offset, Math.min(offset + length, node.content.length));
    buffer.bytes = Buffer.from(slice);
    iosb.fields = { status: 0, statusPointerPadding: 0, information: slice.length };
    return callback(null, 0);
  }

  getFinalPathNameByHandleW(handle, buffer, cch, flags, callback) {
    const entry = this.handles.get(handle);
    if (entry === undefined) return callback(null, 0);
    this.calls.push({ api: 'GetFinalPathNameByHandleW', handle, flags });
    if (this.finalPathFail) return callback(null, 0); // 注入观测失败（返回 0＝查询失败）。
    if (entry.node.finalPathUnavailable === true) return callback(null, 0); // 节点级观测失败注入。
    // 观测值来源（与真机同构：真实文件总有终路径）：节点显式 devicePath 优先；未设时按
    // 「根注册观测值＋根内段链」合成；根注册观测值也缺席的装置（树未配 devicePath）回退
    // 根 NT 注册名合成——观测成功、形态为 `\??\` 前缀（与 \Device\ NT 围栏不命中，放行面）。
    let path = entry.node.devicePath ?? null;
    if (path === null || path === undefined) {
      const rootBase = typeof entry.rootDevicePath === 'string' && entry.rootDevicePath.length > 0
        ? entry.rootDevicePath
        : (typeof entry.rootNtName === 'string' && entry.rootNtName.length > 0 ? entry.rootNtName : null);
      path = rootBase === null ? null : (entry.chain.length === 0 ? rootBase : `${rootBase}\\${entry.chain.join('\\')}`);
    }
    if (path === null || path.length >= cch) return callback(null, 0);
    buffer.str16value = path;
    return callback(null, path.length);
  }

  /** 名映射查询（QueryDosDeviceW）：按注入表回 NT 目标名；未登记盘符返回 0＝失败。 */
  queryDosDeviceW(deviceName, buffer, cch, callback) {
    this.calls.push({ api: 'QueryDosDeviceW', deviceName: String(deviceName ?? '') });
    const targets = this.dosDevices.get(String(deviceName ?? '').toLowerCase());
    if (targets === undefined || !Array.isArray(targets) || targets.length === 0) {
      return callback(null, 0);
    }
    const joined = targets.join('\0');
    buffer.str16value = joined;
    return callback(null, joined.length + 1);
  }

  callsOf(apiName) {
    return this.calls.filter((call) => call.api === apiName);
  }

  opens() {
    return this.callsOf('NtCreateFile');
  }

  /** 当前打开且名为指定值的句柄（中间句柄已关闭，终态句柄唯一可寻）。 */
  liveHandleFor(name) {
    for (const [handle, entry] of this.handles.entries()) {
      if (entry.node.name === name) return handle;
    }
    return null;
  }

  assertNoLeaks() {
    if (this.handles.size > 0) {
      const names = [...this.handles.values()].map((entry) => entry.node.name).join(', ');
      assert.fail(`泄漏句柄 ${this.handles.size} 个：${names}`);
    }
    assert.equal(this.violations.length, 0, `取消纪律违规：${this.violations.join('；')}`);
    // 原生内存记账：koffi.alloc 的每块内存在数据取出（真拷贝）后必须 koffi.free；
    // 悬空视图与释放后读取由 free 的擦除以脏数据形态另行暴露。
    assert.equal(this.liveAllocations.size, 0, `未释放的原生内存 ${this.liveAllocations.size} 块`);
    assert.equal(
      this.freeCount, this.allocCount,
      `alloc/free 不平衡：分配 ${this.allocCount} 块、释放 ${this.freeCount} 块`,
    );
  }

  assertClosedCount() {
    const opened = this.grantCount;
    const closed = this.callsOf('NtClose').length;
    assert.equal(closed, opened, `NtClose 次数（${closed}）应等于句柄授予数（${opened}）`);
  }
}

// ---- 虚拟文件系统样本 ----

export function dirNode(name, children = []) {
  const node = { kind: 'dir', name, tag: 0, children: new Map() };
  for (const child of children) node.children.set(child.name.toLowerCase(), child);
  return node;
}

export function fileNode(name, content) {
  return { kind: 'file', name, tag: 0, content };
}

export function reparseDir(name, tag) {
  return { kind: 'dir', name, tag, children: new Map() };
}

export function reparseFile(name, tag) {
  return { kind: 'file', name, tag, content: Buffer.alloc(0) };
}

function bigFile() {
  const content = Buffer.alloc(100000, 0x41);
  content.fill(0x42, 65536);
  return content;
}

export function buildTree() {
  return dirNode('root', [
    fileNode('a.txt', bigFile()),
    fileNode('note.md', Buffer.from('hello local read\n')),
    dirNode('docs', [
      fileNode('a.txt', Buffer.from('docs-alpha\n')),
      dirNode('deep', [fileNode('x.txt', Buffer.from('deep-x\n'))]),
    ]),
    reparseDir('link', IO_REPARSE_TAG_MOUNT_POINT),
    reparseFile('sym', IO_REPARSE_TAG_SYMLINK),
    dirNode('bigdir', [
      fileNode('f1.txt', Buffer.from('1\n')),
      fileNode('f2.txt', Buffer.from('2\n')),
      fileNode('f3.txt', Buffer.from('3\n')),
      fileNode('f4.txt', Buffer.from('4\n')),
      fileNode('f5.txt', Buffer.from('5\n')),
    ]),
  ]);
}

export function makeFake(tree = buildTree()) {
  const fake = new FakeKoffi();
  fake.rootsByNtName.set(ROOT_NT_NAME.toLowerCase(), tree);
  tree.devicePath = ROOT_DEVICE_PATH;
  return fake;
}

export async function makeReader(fake, options = {}) {
  const reader = await createRestrictedReader({ koffi: fake, rootPath: ROOT_PATH, ...options });
  return reader;
}

/** 捕获 RestrictedReadError 的错误码；非该类型错误原样抛出（测试失败）。 */
export async function codeOf(promise) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RestrictedReadError) return error.code;
    throw error;
  }
  assert.fail('预期按 RestrictedReadError 拒绝，却成功返回');
}
