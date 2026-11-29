/**
 * 为生产接线测试解析宿主发行树安装锚（design C §2：探测器只认
 * profileContext.installAnchor——rc.1–rc.5 均为 DSH 包 manifest 文件路径）。
 *
 * 优先读本机配置的 `hostReleaseRoot`（tools/local-config.mjs；指向真实发行树，
 * 探测器经执行前核验加载同树 koffi）；缺省时按解析钩子实际命中的宿主树推导——
 * 解析宿主包入口后向上取包根即得 manifest 文件路径。两条路径都按探测器同形判据
 * 浅核（manifest 包名闭集与发行树平铺的消费包／koffi 在场）；不可核实时返回
 * null，由调用方按离线环境跳过——不做任何回退猜测。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostNativeProbe } from '../../lib/host-native.js';
import { loadLocalConfig } from '../../tools/local-config.mjs';

/** 结果缓存（Promise，含「不可用」结果；重复调用合并同一次推导）。 */
let cachedPromise;

/** koffi 预检缓存（同进程一次真实装载探测；含「不可用」结果）。 */
let cachedKoffiPromise;

/**
 * 就一棵候选发行树浅核并取锚。
 * @param {string} root - 发行树根（其 node_modules 内应有 dsh／dsh-fs-local／koffi）。
 * @returns {string | null} DSH 包 manifest 文件路径；不通过为 null。
 */
function anchorOfTree(root) {
  const manifest = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  if (!existsSync(manifest)) return null;
  if (JSON.parse(readFileSync(manifest, 'utf8'))?.name !== '@deepseek-ai/dsh') return null;
  if (!existsSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-fs-local', 'package.json'))) return null;
  if (!existsSync(join(root, 'node_modules', 'koffi', 'package.json'))) return null;
  return manifest;
}

/**
 * 解析宿主 DSH 包 manifest 文件路径（本机配置优先，解析钩子命中树回退）。
 * @returns {Promise<string | null>} 安装锚绝对路径；不可核实时为 null。
 */
export function resolveInstallAnchor() {
  if (cachedPromise === undefined) {
    cachedPromise = (async () => {
      try {
        // 1) 本机配置的发行树根（确定性优先）。
        const { hostReleaseRoot } = await loadLocalConfig();
        if (typeof hostReleaseRoot === 'string' && hostReleaseRoot.length > 0) {
          const anchor = anchorOfTree(hostReleaseRoot);
          if (anchor !== null) return anchor;
        }
        // 2) 解析钩子实际命中的宿主树（配置缺省时的推导路径）。
        let dir = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh')));
        for (let hops = 0; hops < 4 && !existsSync(join(dir, 'package.json')); hops += 1) dir = dirname(dir);
        return anchorOfTree(dirname(dirname(dirname(dir)))); // dsh → @deepseek-ai → node_modules → 发行根
      } catch {
        // 解析不到宿主包＝离线环境：null，不猜。
        return null;
      }
    })();
  }
  return cachedPromise;
}

/**
 * 生产同形 koffi 预检：经 lib/host-native.js 的执行前核验协议真实装载并声明绑定
 * （initCheck 默认即生产 declareBindings——真装 ntdll/kernel32）。锚可解析但本
 * 环境装不上原生件（杀软／受限沙箱）时返回不可用；依赖受限读取绑定的用例按此
 * 诚实跳过，不级联成与装置无关的产品断言失败（如 localRef 缺席→invalid-arguments）。
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export function resolveKoffiReady() {
  if (cachedKoffiPromise === undefined) {
    cachedKoffiPromise = (async () => {
      const anchor = await resolveInstallAnchor();
      if (anchor === null) return { ok: false, reason: 'install-anchor-missing' };
      try {
        const probe = createHostNativeProbe({
          profileContextOf: () => ({ installAnchor: anchor }),
          log: () => {},
        });
        const result = await probe.ensureOnce();
        if (result?.state === 'ready') return { ok: true };
        return { ok: false, reason: `${result?.state ?? 'unknown'}${result?.code ? `/${result.code}` : ''}` };
      } catch (error) {
        return { ok: false, reason: `probe-threw/${error?.code ?? error?.name ?? 'error'}` };
      }
    })();
  }
  return cachedKoffiPromise;
}
