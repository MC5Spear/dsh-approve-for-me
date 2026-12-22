/**
 * 界面语言解析（需求 §5.4、design §10.3）。
 *
 * `language.ui` 决定插件自产文案的语言：审批卡片、H1–H3 规则理由、超时与故障说明、通知与记录文本，
 * 以及要求审查模型输出 `rationale` 的语言。显式 `zh`／`en` 直接生效；`auto`（默认）跟随 DSH 界面语言——
 * 后端无法直接读取宿主界面语言，由插件客户端在加载与语言变化时经 `approveForMe/setUiLanguage` 上报已解析的
 * `zh`／`en`；未上报时回退 `zh`，上报后立即生效。系统审查提示词的语言另由 `language.prompt` 决定，不在这里解析。
 *
 * 请求进入时解析一次并随 `job` 快照固定：一次申请中途切换语言不改变本条请求的任何文案。
 * 本模块不接触宿主。
 * @module dsh-approve-for-me/core/ui-language
 */

/** 可解析出的界面语言闭集。 */
export const UI_LANGUAGES = Object.freeze(['zh', 'en']);

/** 未收到客户端上报时的回退语言。 */
export const UI_LANGUAGE_FALLBACK = 'zh';

/** 未显式配置提示词语言时的默认值（需求 §5.3：系统审查提示词默认英文）。 */
export const PROMPT_LANGUAGE_FALLBACK = 'en';

/**
 * 提示词语言（`language.prompt`，旧 `language.agent` 仅作读取回退）：只决定系统提示词、工具说明与压缩指导等
 * 模型输入文本。原始配置（未归一）也能用：`prompt ?? agent(zh/en) ?? 'en'`。
 * @param {object} [cfg]
 * @returns {'zh' | 'en'}
 */
export function promptLanguageOf(cfg) {
  const raw = cfg?.language;
  const value = raw?.prompt ?? raw?.agent;
  return value === 'zh' ? 'zh' : PROMPT_LANGUAGE_FALLBACK;
}

/**
 * 解析界面/用户可见文案语言（需求 §5.4、design §10.3）：显式 `language.ui` 直接生效；`auto` 或缺失时用
 * 注入的界面语言解析器（含客户端最近上报值），无解析器时按未上报回退 `zh`。
 * @param {object} [cfg] - 请求进入时的配置快照。
 * @param {{resolve?: (cfg?: object) => 'zh' | 'en'}} [resolver] - `createUiLanguage()` 返回的解析器。
 * @returns {'zh' | 'en'}
 */
export function resolveUiLanguage(cfg, resolver) {
  const explicit = uiLanguageValueOf(cfg?.language?.ui);
  if (explicit !== undefined) return explicit;
  if (resolver !== null && resolver !== undefined && typeof resolver.resolve === 'function') {
    return resolver.resolve(cfg);
  }
  return UI_LANGUAGE_FALLBACK;
}

/**
 * 把任意值归一为界面语言：`zh`／`en` 原样返回，其余 `undefined`。
 * @param {unknown} value
 * @returns {'zh' | 'en' | undefined}
 */
export function uiLanguageValueOf(value) {
  return value === 'zh' || value === 'en' ? value : undefined;
}

/**
 * 建立界面语言解析器。
 * @param {object} [options]
 * @param {() => object} [options.getConfig] - 读取当前生效配置（缺省返回空对象，按 `auto` 处理）。
 * @returns {{report: (language: unknown) => boolean, reported: () => ('zh'|'en'|undefined), resolve: (cfg?: object) => ('zh'|'en')}}
 *   `report` 记录客户端上报的语言（只接受 `zh`／`en`，返回是否发生变化）；`resolve` 给出当前应使用的界面语言。
 */
export function createUiLanguage({ getConfig = () => ({}) } = {}) {
  /** @type {'zh' | 'en' | undefined} */
  let lastReported;
  return {
    report(language) {
      const value = uiLanguageValueOf(language);
      if (value === undefined) return false;
      const changed = value !== lastReported;
      lastReported = value;
      return changed;
    },
    reported() {
      return lastReported;
    },
    /**
     * 当前应使用的界面语言：显式 `language.ui` 优先，否则客户端最近上报值，否则回退 `zh`。
     * @param {object} [cfg] - 请求进入时的配置快照；缺省现读。
     * @returns {'zh' | 'en'}
     */
    resolve(cfg) {
      const source = cfg ?? safeConfig(getConfig);
      const explicit = uiLanguageValueOf(source?.language?.ui);
      if (explicit !== undefined) return explicit;
      return lastReported ?? UI_LANGUAGE_FALLBACK;
    },
  };
}

/** 配置读取失败按 `auto` 处理，不抛错。 */
function safeConfig(getConfig) {
  try {
    const value = getConfig();
    return value !== null && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}
