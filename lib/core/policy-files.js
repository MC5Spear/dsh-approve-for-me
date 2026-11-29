/**
 * 随包策略文件加载（design §5.2）。
 *
 * `policy/zh.md` 与 `policy/en.md` 是固定内容，只在启动、语言保存或插件重载时读盘；日常审查只用
 * 内存结果，不在每次审批重新读文件。文件缺失、读取失败、为空或结构不完整时明确降级为“仅按基础
 * 风险分级执行”：返回的状态供审查记录与页面说明使用，不阻断接管，也不改用另一语言的策略。
 *
 * 完整性判断只认六类规则标题都在场：文件存在不等于内容完整；缺任何一类都按不完整处理，不截断后
 * 冒充已应用完整策略。
 *
 * @module dsh-approve-for-me/core/policy-files
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** 六类随包规则在两语文件中的标题标记；标题集合是完整性判据。 */
export const POLICY_MARKERS = Object.freeze({
  zh: Object.freeze(['## 敏感外发', '## 凭据探测', '## 持久削弱安全', '## 破坏性操作', '## 特定本地目标', '## 触网打开']),
  en: Object.freeze([
    '## Sensitive external transmission',
    '## Credential probing',
    '## Lasting weakening of security',
    '## Destructive operations',
    '## Specific local targets',
    '## Opening URLs through system entries',
  ]),
});

/** 默认文件位置：相对本模块解析到包根的 `policy/`。 */
const POLICY_URLS = Object.freeze({
  zh: new URL('../../policy/zh.md', import.meta.url),
  en: new URL('../../policy/en.md', import.meta.url),
});

const languageOf = (language) => (language === 'zh' ? 'zh' : 'en');

/**
 * 读取默认随包策略文件内容（同步，只在加载/重载时调用）。
 * @param {'zh' | 'en'} language
 * @returns {string}
 */
function readDefaultPolicy(language) {
  return readFileSync(POLICY_URLS[languageOf(language)], 'utf8');
}

/**
 * 建立策略加载器。每个语言只缓存在最近一次成功/失败的读取结果；`reload()` 清空后下一次读取重试。
 * @param {object} [deps]
 * @param {(language: 'zh' | 'en') => string} [deps.readFile] - 读取入口，默认读随包文件。
 * @param {{warn: Function}} [deps.log] - 降级记录出口；同一语言同一状态只记录一次，重载后可再记录。
 * @param {() => number} [deps.now]
 * @returns {{load: (language: 'zh' | 'en') => object, reload: () => void, status: () => object}}
 */
export function createPolicyStore(deps = {}) {
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : readDefaultPolicy;
  const log = deps.log ?? { warn: () => {} };
  const now = deps.now ?? Date.now;
  /** @type {Map<'zh' | 'en', object>} */
  const cache = new Map();
  /** @type {Map<'zh' | 'en', string>} 最近一次已记录的降级状态，避免每次审查重复刷日志。 */
  const logged = new Map();

  const record = (language, result) => {
    if (result.status === 'applied') return;
    const signature = `${result.status}:${(result.missing ?? []).join(',')}`;
    if (logged.get(language) === signature) return;
    logged.set(language, signature);
    const detail = result.status === 'incomplete' ? `缺少：${(result.missing ?? []).join('、')}` : (result.reason ?? '');
    log.warn(`随包策略 ${language} 未应用（${result.status}${detail.length > 0 ? `；${detail}` : ''}），仅按基础风险分级执行`);
  };

  /**
   * 取指定语言的策略结果。
   * @param {'zh' | 'en'} language
   * @returns {{status: 'applied', language: 'zh' | 'en', text: string, digest: string, loadedAt: number}
   *   | {status: 'missing' | 'empty' | 'incomplete' | 'read-failed', language: 'zh' | 'en', reason?: string,
   *      missing?: string[], observedAt: number}}
   */
  function load(language) {
    const lang = languageOf(language);
    const cached = cache.get(lang);
    if (cached !== undefined) return cached;
    let text;
    try {
      text = readFile(lang);
    } catch (error) {
      const result = { status: error?.code === 'ENOENT' ? 'missing' : 'read-failed', language: lang, reason: String(error?.message ?? error), observedAt: now() };
      cache.set(lang, result);
      record(lang, result);
      return result;
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      const result = { status: 'empty', language: lang, observedAt: now() };
      cache.set(lang, result);
      record(lang, result);
      return result;
    }
    const missing = POLICY_MARKERS[lang].filter((marker) => !text.includes(marker));
    if (missing.length > 0) {
      const result = { status: 'incomplete', language: lang, missing, observedAt: now() };
      cache.set(lang, result);
      record(lang, result);
      return result;
    }
    const result = {
      status: 'applied',
      language: lang,
      text,
      digest: createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12),
      loadedAt: now(),
    };
    cache.set(lang, result);
    return result;
  }

  /** 清空缓存：插件重载或保存语言设置后调用，下一次审查重新读盘。 */
  function reload() {
    cache.clear();
    logged.clear();
  }

  /** 只读诊断：不清空缓存，返回已加载状态。 */
  function status() {
    return {
      languages: [...cache.entries()].map(([language, value]) => ({
        language,
        status: value.status,
        ...(value.missing === undefined ? {} : { missing: value.missing }),
        ...(value.reason === undefined ? {} : { reason: value.reason }),
      })),
    };
  }

  return { load, reload, status };
}

/** 默认策略加载器（进程内共享）：W5/W6 直接使用；W9 在启动、保存语言或重载时调用 `reload()`。 */
export const policyStore = createPolicyStore();
