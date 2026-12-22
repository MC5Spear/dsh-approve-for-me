/**
 * dsh-approve-for-me — 真实浏览器截图/交互探针（Edge headless + CDP）。
 *
 * 为什么需要它：设置卡片、composer 下拉、审批卡片的实际渲染（宽度、换行、遮挡、折叠形态）
 * 靠读代码看不出来，必须看真实页面。本工具用系统自带 Edge 的 DevTools 协议驱动，
 * 不下载浏览器、不装依赖（Node 24 自带全局 WebSocket 与 fetch）。
 *
 * 用法（都在仓库根目录跑；--url/--token-file/--out 省略时取本机配置，见 tools/local-config.example.mjs）：
 *   node tools/browser-shot.mjs --dump                     # 只导出现有页面的文本与可点击元素
 *   node tools/browser-shot.mjs ... --script steps.json        # 按脚本执行点击与截图
 *
 * 目标解析（安全操作约定，见 tools/local-config.mjs 头注）：省略 --url/--token-file 时
 * 取本机配置的具名默认实例；具名默认不存在才用匿名环境变量回退——只设
 * `DSAFM_INSTANCE_URL`/`DSAFM_TOKEN_FILE` **不会**覆盖已配置的具名默认。连接前会在
 * stderr 打一行非敏感目标标识，核对不是预期实例就停止。
 *
 * 步骤脚本是一组动作（与下方分派实现逐项对应；**`click` 传纯字符串**——
 * 它被原样交给 `clickText(text)` 做文本比较，写成 `{"click":{"text":"…"}}` 对象形式
 * 会永远匹配失败返回 not found）：
 * `{"click":"插件"}`（严格匹配：仅当某元素**可见**——`checkVisibility` 通过，旧浏览器按
 *   client rects＋`visibility`/`display` 判定——且修剪后的 `textContent` 与给定文本
 *   **精确相等**时才选中；隐藏的同文元素与「仅包含」该文本的元素都不选，无子串回退。
 *   取最近的 button/a/li/[role] 祖先点击；结果里 `match` 记录实际匹配方式、`tag`/`cls`/
 *   `text` 记录实际选中的可点击对象；未命中时带 `exact`/`visible` 计数便于分辨「没有
 *   该文本」与「有但不可见」）、
 * `{"clickSelector":".dsafm_helpbtn"}`、`{"send":"文本"}`（写入 composer）、
 * `{"enter":true}`（composer 派发回车）、`{"clickSend":true}`（点发送按钮）、
 * `{"scroll":".dialog-scroll"}`（选择器最内层可滚动祖先滚到底）、
 * `{"shot":"card-collapsed"}`、`{"shotClip":"选择器"}`（元素级裁切截图；也接受
 * `{"selector":"…","name":"…"}` 对象形式）、`{"html":"name"}`（存 HTML 不截图）、
 * `{"wait":800}`、`{"dump":true}`、`{"eval":"document.title"}`。
 * 每步失败只记录不中断，最后打印一份结果表（每步 OK／FAIL 与原因）。
 *
 * 目标页没有到达时不执行步骤（DEV-4）：导航报错、落在连接错误页、origin 与目标不符、页面在预算内
 * 未就绪、应用界面未出现，或页面停在登录／开始使用提示，都按“未验证”交回——结果表只有一行
 * `navigate`（`index: -1`、`verified: false`），不执行任何步骤。退出码：0＝全部步骤成功；
 * 1＝目标页未到达或未能验证；2＝有步骤失败。
 * `--result <path>` 落盘的仍是步骤结果数组（`tools/build-dom-dump.mjs` 按它取值），未验证时同样落盘。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserPath, instance, missingNotice, outputDir, targetLine } from './local-config.mjs';

/**
 * CDP 端口：spawn 模式下随机取（固定端口会被上一次没杀干净的 headless Edge 占住，
 * 于是 CDP 连到旧浏览器、`Page.navigate` 挂死）；--cdp 附加模式下改写为指定端口。
 */
let PORT = 9333 + Math.floor(Math.random() * 200);
/** 浏览器清理入口：run() 启动后由其清理闭包赋值，看门狗强制退出时先调用；默认空操作。 */
let cleanupBrowser = async () => {};

/**
 * 解析命令行参数（默认值经本机配置加载器取：显式传参 > 配置 > 文档化跳过）。
 * @returns {Promise<object>} 选项。
 */
async function options() {
  const argv = process.argv.slice(2);
  const read = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
  };
  const flags = new Set(argv.filter((value) => value.startsWith('--') && !value.includes('=')));
  const target = await instance();
  return {
    url: read('--url', target?.url ?? ''),
    tokenFile: read('--token-file', target?.tokenFile ?? ''),
    out: read('--out', (await outputDir()) ?? 'shots'),
    script: read('--script', ''),
    width: Number(read('--width', '1280')),
    height: Number(read('--height', '1600')),
    budget: Number(read('--budget', '150000')),
    dump: flags.has('--dump'),
    keep: flags.has('--keep'),
    result: read('--result', ''),
    cdp: read('--cdp', ''),
  };
}

/** 读启动 token；没有 token 文件时返回空串（实例已在 cookie 里时不需要）。 */
function launchToken(file) {
  if (!existsSync(file)) return '';
  const match = /token=([A-Za-z0-9_-]+)/u.exec(readFileSync(file, 'utf8'));
  return match === null ? '' : match[1];
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 页面到达探针：除地址与就绪状态外，只取“应用是否真的出现、是否停在登录／开始使用提示”所需的事实（DEV-4）。
 * DSH 在未登录／新 HOME 首开会把“开始使用”（登录 DeepSeek 账号或添加 API Key）浮层盖在应用上，
 * 同时把 `#root` 设为 inert、透明度 0；只核 origin 与 readyState 会把这张提示当成目标页。
 * 登录浮层的三种形态：模板里的 onboardingOverlay 全屏层、带登录说明的对话框，或预览版的
 * “探索未至之境”欢迎层（`#root` 为 inert，提示层里只有一个“继续”按钮，既没有登录字样）。
 * 应用界面按 `#root` 有子节点、未被 inert、未被隐藏判断；探针只读这些状态、标记与按钮文字，
 * 不读命令或页面正文。
 * @param {Document} document - 页面文档；导出为纯函数便于用最小替身测试，浏览器内由 `ARRIVAL_PROBE` 调用。
 */
export function arrivalStateOf(document) {
  const root = document.getElementById('root');
  const overlay = document.querySelector('[class*="onboardingOverlay"]:not([data-exiting])');
  const loginDialog = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].some((node) => {
    const text = (node.innerText || '').replace(/\s+/gu, ' ');
    return /开始使用|Get started/u.test(text) && /登录 DeepSeek 账号|Sign in to your DeepSeek account/u.test(text);
  });
  const welcomeNotice = root !== null && root.getAttribute('inert') !== null
    && [...document.querySelectorAll('button')].some((node) => String(node.textContent ?? '').trim() === '继续');
  const appReady = root !== null && root.childElementCount > 0 && root.getAttribute('inert') === null && root.style.opacity !== '0';
  return {
    href: document.location.href,
    origin: document.location.origin,
    protocol: document.location.protocol,
    readyState: document.readyState,
    title: document.title,
    loginPrompt: overlay !== null || loginDialog || welcomeNotice,
    welcomeNotice,
    appReady,
  };
}

const ARRIVAL_PROBE = `(${arrivalStateOf.toString()})(document)`;

/**
 * 判断目标页是否真的到达（DEV-4）。`Page.navigate` 对连接失败也会正常返回，页面内容是浏览器的
 * 连接错误页（`chrome-error://chromewebdata/`，标题如“127.0.0.1 拒绝了我们的连接请求”），
 * 不核对就继续执行会把错误页上的“步骤”当成通过。
 * @param {object | undefined} navigateResult - `Page.navigate` 的返回（可带 `errorText`）；省略表示只看页面状态。
 * @param {object | undefined} pageState - `ARRIVAL_PROBE` 的结果。
 * @param {string} targetUrl - 期望到达的地址。
 * @returns {{ok: boolean, pending?: boolean, reason?: string}} `pending` 为真表示页面仍在加载，可在预算内再等。
 */
export function pageArrival(navigateResult, pageState, targetUrl) {
  const errorText = navigateResult?.errorText;
  if (typeof errorText === 'string' && errorText.length > 0) return { ok: false, reason: `Page.navigate 报错：${errorText}` };
  if (pageState === undefined) return { ok: false, pending: true, reason: '页面状态未知' };
  const href = String(pageState.href ?? '');
  const title = String(pageState.title ?? '');
  if (pageState.protocol === 'chrome-error:' || href.startsWith('chrome-error://')) {
    return { ok: false, reason: `落在连接错误页：${title.length > 0 ? title : href}` };
  }
  // 浏览器连接错误页的标题与地址特征（中英文）；真实页面不会以这些为题。
  if (/无法访问此网站|拒绝了我们的连接请求|未能找到该服务器|响应时间过长|can't be reached|refused to connect|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED/iu.test(`${title} ${href}`)) {
    return { ok: false, reason: `落在连接错误页：${title.length > 0 ? title : href}` };
  }
  let expected;
  try {
    expected = new URL(targetUrl).origin;
  } catch {
    return { ok: false, reason: `目标地址无法解析：${targetUrl}` };
  }
  if (pageState.origin !== expected) return { ok: false, reason: `页面 origin 与目标不符：${pageState.origin ?? '(空)'}，预期 ${expected}` };
  if (pageState.readyState === 'loading') return { ok: false, pending: true, reason: '页面仍在加载' };
  // 登录／开始使用提示盖住应用：同 origin、文档已就绪，但不是目标页面，等待与截图步骤都不能算通过（DEV-4）。
  if (pageState.loginPrompt === true) return { ok: false, reason: '页面停在登录／开始使用提示，未进入应用；请先完成登录或跳过提示，再重试' };
  // 探针能判断应用界面但还没出现（脚本尚未挂载）：可在预算内继续等；旧探针不带该字段时不据此判失败。
  if (pageState.appReady === false) return { ok: false, pending: true, reason: '应用界面尚未出现' };
  return { ok: true };
}

/**
 * 认证并打开目标页，直到页面真的到达。
 * @param {{send: Function, evaluate: Function}} session - CDP 会话。
 * @param {object} options
 * @param {string} options.url - 实例根地址。
 * @param {string} [options.token] - 启动 token；空串表示不需要认证。
 * @param {number} [options.authMs] - 带 token 访问后的等待毫秒数。
 * @param {number} [options.loadMs] - 页面就绪的等待预算毫秒数。
 * @param {Function} [options.pause] - 等待函数（测试注入）。
 * @returns {Promise<{ok: boolean, reason?: string, state?: object, navigations: object[]}>}
 */
export async function navigateToPage(session, { url, token = '', authMs = 2500, loadMs = 4000, pause = sleep }) {
  const navigations = [];
  // `Page.navigate` 返回后页面状态还看不到：这里只看导航本身有没有报错（pending 表示继续看页面）。
  const navigate = async (target) => {
    let reply;
    try {
      reply = await session.send('Page.navigate', { url: target });
    } catch (error) {
      navigations.push({ url: target, errorText: String(error?.message ?? error) });
      return { ok: false, reason: `Page.navigate 失败：${String(error?.message ?? error)}` };
    }
    navigations.push({ url: target, errorText: reply?.errorText ?? '' });
    return pageArrival(reply, undefined, target);
  };
  if (token.length > 0) {
    const auth = await navigate(`${url}/?token=${token}`);
    if (!auth.ok && auth.pending !== true) return { ...auth, navigations };
    await pause(authMs);
  }
  const opened = await navigate(`${url}/`);
  if (!opened.ok && opened.pending !== true) return { ...opened, navigations };
  return { ...(await settlePage(session, `${url}/`, { loadMs, pause })), navigations };
}

/**
 * 等页面稳定到“应用已出现且没有登录提示”。导航后与执行步骤前各用一次：账户状态是异步载入的，
 * 首屏通过后仍可能补出登录／开始使用提示；进入步骤前再看一次，避免在提示上执行步骤并报成功（DEV-4）。
 * @param {{evaluate: Function}} session - CDP 会话。
 * @param {string} targetUrl - 期望到达的地址。
 * @param {{loadMs?: number, pause?: Function}} [options] - 等待预算与等待函数（测试注入）。
 * @returns {Promise<{ok: boolean, reason?: string, state?: object}>}
 */
export async function settlePage(session, targetUrl, { loadMs = 4000, pause = sleep } = {}) {
  const deadline = Date.now() + loadMs;
  let state;
  let verdict;
  do {
    state = await session.evaluate(ARRIVAL_PROBE);
    verdict = pageArrival(undefined, state, targetUrl);
    if (verdict.ok) return { ok: true, state };
    if (verdict.pending !== true) return { ok: false, reason: verdict.reason, state };
    await pause(500);
  } while (Date.now() <= deadline);
  return { ok: false, reason: `页面在 ${loadMs} ms 内未就绪（readyState=${state?.readyState ?? '未知'}${state?.appReady === false ? '，应用界面未出现' : ''}）`, state };
}

/** 未到达目标页时的结果表：只有一行导航结果，`--result` 落盘与控制台都用它。 */
export const unverifiedResult = (arrival) => ({
  index: -1,
  step: 'navigate',
  ok: false,
  verified: false,
  reason: arrival?.reason ?? '目标页未能验证',
  ...(arrival?.state === undefined ? {} : { state: { origin: arrival.state.origin, href: arrival.state.href, readyState: arrival.state.readyState, title: arrival.state.title } }),
});

/**
 * 结果表的结论与退出码：`pass`＝全部步骤成功（0）；`unverified`＝目标页未到达或未能验证（1）；
 * `partial`＝有步骤失败（2）。没有可核对的步骤时不能算通过。
 * @param {object[]} results - 步骤结果。
 * @returns {{status: 'pass'|'partial'|'unverified', failed: number, line: string, exitCode: number}}
 */
export function summarize(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return { status: 'unverified', failed: 0, exitCode: 1, line: 'RESULT: UNVERIFIED — 没有任何步骤结果，不能认定通过' };
  }
  if (results.some((entry) => entry?.verified === false)) {
    const reason = results.find((entry) => entry?.verified === false)?.reason ?? '目标页未能验证';
    return { status: 'unverified', failed: 0, exitCode: 1, line: `RESULT: UNVERIFIED — 目标页未能验证，步骤未执行：${reason}` };
  }
  const failed = results.filter((entry) => entry?.ok !== true).length;
  if (failed > 0) return { status: 'partial', failed, exitCode: 2, line: `RESULT: PARTIAL — ${failed} 步失败` };
  return { status: 'pass', failed: 0, exitCode: 0, line: 'RESULT: PASS — 全部步骤成功' };
}

/** 控制台结果表：每步一行（OK／FAIL、步骤、原因）。 */
export function renderTable(results) {
  return results.map((entry) => `  #${entry.index}  ${entry.ok === true ? 'OK  ' : 'FAIL'}  ${entry.step}${entry.ok === true || entry.reason === undefined ? '' : `  — ${entry.reason}`}`);
}

/** 轮询 `GET /json/version` 直到 CDP 端口可用。 */
async function waitForCdp(budgetMs) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return await response.json();
    } catch {}
    await sleep(200);
  }
  throw new Error('CDP 端口未在预算内就绪');
}

/**
 * 极简 CDP 会话：Node 自带 WebSocket，不需要 puppeteer。
 */
class Session {
  /** @param {string} url - 页面 target 的 webSocketDebuggerUrl。 */
  constructor(url) {
    this.nextId = 1;
    this.pending = new Map();
    /**
     * 页面控制台与未捕获异常（`Runtime.consoleAPICalled` / `Runtime.exceptionThrown`）。
     * 存在理由：客户端插件装载失败时页面静默，只有控制台里有原因。
     */
    this.logs = [];
    this.socket = new WebSocket(url);
    this.ready = new Promise((done, fail) => {
      this.socket.addEventListener('open', () => done());
      this.socket.addEventListener('error', (event) => fail(new Error(`CDP 连接失败：${event?.message ?? 'error'}`)));
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id === undefined) {
        if (message.method === 'Runtime.consoleAPICalled') {
          const text = (message.params?.args ?? [])
            .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? '')
            .join(' ')
            // 插件聚合 URL（/plugins/??a,b,c…）动辄上千字符，会把后面的调用栈帧挤出版面——折叠成标记。
            .replace(/https?:\/\/[^)\s]+\/plugins\/\?\?[^)\s]+/gu, '<plugins-bundle>');
          this.logs.push({ kind: message.params?.type ?? 'log', text: String(text) });
        } else if (message.method === 'Runtime.exceptionThrown') {
          const details = message.params?.exceptionDetails;
          const text = details?.exception?.description ?? details?.text ?? 'unknown exception';
          this.logs.push({ kind: 'exception', text: String(text) });
        }
        return;
      }
      const entry = this.pending.get(message.id);
      if (entry === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) entry.fail(new Error(`${entry.method}: ${message.error.message}`));
      else entry.done(message.result);
    });
  }

  /**
   * 调一个 CDP 方法。
   * @param {string} method - 方法名。
   * @param {object} [params] - 参数。
   * @param {number} [timeoutMs] - 超时；默认 30 s，避免某一步挂死整个探针。
   * @returns {Promise<object>} 结果。
   */
  async send(method, params = {}, timeoutMs = 30000) {
    await this.ready;
    const id = this.nextId;
    this.nextId += 1;
    const promise = new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(`${method} 超时（${timeoutMs} ms）`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        done: (value) => {
          clearTimeout(timer);
          done(value);
        },
        fail: (error) => {
          clearTimeout(timer);
          fail(error);
        },
      });
    });
    this.socket.send(JSON.stringify({ id, method, params }));
    return await promise;
  }

  /**
   * 在页面里求值。
   * @param {string} expression - 表达式（可含 await 需自己包 async IIFE）。
   * @returns {Promise<unknown>} 值。
   */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (result.exceptionDetails !== undefined) {
      throw new Error(`页面求值异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }

  /** 关闭连接；异常吞掉——主流程已结束，关闭失败无处理价值。 */
  close() {
    try {
      this.socket.close();
    } catch { /* 关闭失败无处理价值：取证数据已在手，残留连接随进程退出回收 */ }
  }
}

/** 页面里执行的辅助函数：可见性判定的文本精确匹配点击、元素清单（导出供测试直测）。 */
export const HELPERS = `
globalThis.__dsafm = {
  visible(node) {
    if (typeof node.checkVisibility === "function") {
      return node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    if (node.getClientRects().length === 0) return false;
    const style = getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none";
  },
  byText(text, tag) {
    const nodes = [...document.querySelectorAll(tag || "*")];
    return nodes.filter((node) => (node.textContent || "").trim() === text);
  },
  clickText(text) {
    const exact = this.byText(text);
    const visible = exact.filter((node) => this.visible(node));
    // 严格语义：只取可见的精确匹配（叶子优先），不做「仅包含」的子串回退——隐藏同名
    // 元素与包含文本都不选；选不中就如实 not found 并留下精确/可见计数供分辨原因。
    const target = visible.find((node) => node.children.length === 0) || visible[0];
    if (!target) {
      return { ok: false, reason: "not found", match: "exact-visible", exact: exact.length, visible: visible.length };
    }
    const clickable = target.closest("button,a,li,[role=menuitem],[role=button]") || target;
    clickable.click();
    return {
      ok: true, match: "exact-visible", exact: exact.length, visible: visible.length,
      tag: clickable.tagName, cls: clickable.className || "", text: (clickable.textContent || "").slice(0, 60),
    };
  },
  outline() {
    const rows = [];
    for (const node of document.querySelectorAll("button,a,li,[role=menuitem],[role=button],summary")) {
      const text = (node.textContent || "").replace(/\\s+/g, " ").trim();
      if (text.length === 0) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      rows.push({ tag: node.tagName, cls: String(node.className || "").slice(0, 40), text: text.slice(0, 60) });
    }
    return rows.slice(0, 200);
  },
};
"ok";
`;

/** 主流程：拉起或附加无头浏览器 → 认证 → 逐步执行取景脚本 → 清理。 */
async function run() {
  const opts = await options();
  // --cdp <port>：附加模式——沙箱会拦 node 直接 spawn Edge，
  // 由 pwsh 侧先把 headless Edge 拉起来，本工具只连接现成 CDP 端口（不建 profile）。
  let child = null;
  let profile = '';
  const edge = await browserPath();
  if (opts.url === '') {
    process.stdout.write(missingNotice('instance', '真实页面探针需要一个可访问的实例') + '\n');
    return;
  }
  // 连接前核对非敏感目标标识：目标不是预期的自建实例就立即停止。
  process.stderr.write(targetLine({ url: opts.url, tokenFile: opts.tokenFile }) + '\n');
  if (opts.cdp !== '') {
    PORT = Number(opts.cdp);
  } else {
    if (edge === undefined) {
      process.stdout.write(missingNotice('browserPath', 'spawn 模式需要真实浏览器可执行文件（--cdp 附加模式不需要）') + '\n');
      return;
    }
    profile = join(tmpdir(), `dsafm-edge-${Date.now()}`);
    mkdirSync(profile, { recursive: true });
    if (!existsSync(edge)) throw new Error(`找不到浏览器：${edge}`);

    child = spawn(
      edge,
      [
        '--headless=new',
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-features=msEdgeSidebarV2',
        `--window-size=${opts.width},${opts.height}`,
        'about:blank',
      ],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
  }

  let session;
  // 浏览器清理闭包：正常收尾（下方 finally）与看门狗（main 的强制退出）共用——spawn 模式先请
  // 浏览器自己退出（CDP Browser.close 带走整棵进程树），再回退清理：只 kill 根进程在 Windows 上
  // 会留下一堆 renderer/gpu 孤儿（实测）；最后清临时资料目录（keep 模式保留）。
  // 附加模式（--cdp）只断开本工具的连接，不得关闭别人的共享浏览器。
  const cleanup = async () => {
    if (opts.cdp === '') {
      try {
        await session?.send('Browser.close', {}, 5000);
      } catch {
        // 连接可能已断；继续回退清理。
      }
    }
    session?.close();
    await sleep(1200);
    if (child !== null) {
      try {
        process.kill(-child.pid);
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能已随 Browser.close 退出；无进一步手段，下方仍尝试资料目录清理。
        }
      }
    }
    if (profile !== '' && !opts.keep) {
      await sleep(500);
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        // Edge 可能还占着文件；留着无害。
      }
    }
  };
  cleanupBrowser = cleanup;
  try {
    const version = await waitForCdp(20000);
    process.stdout.write(`[browser] Edge ${version.Browser} 已就绪（CDP ${PORT}）\n`);

    const targetResponse = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
    const target = await targetResponse.json();
    session = new Session(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 2,
      mobile: false,
    });

    // 认证：带 token 访问一次换 cookie，再回到根路径；页面真的到达后才执行步骤（DEV-4）。
    const token = launchToken(opts.tokenFile);
    const arrival = await navigateToPage(session, { url: opts.url, token });

    const outDir = resolve(opts.out);
    mkdirSync(outDir, { recursive: true });
    process.stdout.write(`[browser] 输出目录 ${outDir}\n`);
    const steps = opts.script.length > 0 ? JSON.parse(readFileSync(opts.script, 'utf8').replace(/^\uFEFF/u, '')) : [];
    if (opts.dump) steps.unshift({ dump: true });

    let results;
    if (arrival.ok !== true) {
      // 目标页未到达：不执行任何步骤，结果表只有导航一行，结论按未验证交回。
      process.stdout.write(`[browser] 目标页未能验证：${arrival.reason}\n`);
      results = [unverifiedResult(arrival)];
    } else {
      // 账户状态异步载入：首屏之后仍可能补出登录提示。给应用 600 ms 稳定，再核一次，仍未通过就不执行步骤。
      await sleep(600);
      const rechecked = await settlePage(session, `${opts.url}/`, { loadMs: 2000 });
      if (rechecked.ok !== true) {
        process.stdout.write(`[browser] 目标页未能验证：${rechecked.reason}\n`);
        results = [unverifiedResult(rechecked)];
      } else {
        await session.evaluate(HELPERS);
        results = await executeSteps(session, steps, { shotDir: outDir });
      }
    }

    process.stdout.write(`[browser] 结果：${JSON.stringify(results, null, 1)}\n`);
    process.stdout.write(`[browser] 结果表：\n${renderTable(results).join('\n')}\n`);
    const interesting = (session?.logs ?? []).filter((entry) => entry.kind === 'exception' || entry.kind === 'error' || entry.kind === 'warning');
    if (interesting.length > 0) {
      process.stdout.write(`[browser] 控制台异常/警告 ${interesting.length} 条：\n`);
      for (const entry of interesting.slice(0, 20)) {
        process.stdout.write(`  [${entry.kind}] ${entry.text.replace(/\s+/gu, ' ').slice(0, 600)}\n`);
      }
    } else {
      process.stdout.write('[browser] 控制台异常/警告：0 条\n');
    }
    // --result <path>：把步骤结果 JSON 落盘，供 tools/build-dom-dump.mjs 生成证据档。
    if (opts.result !== '') writeFileSync(opts.result, JSON.stringify(results, null, 2), 'utf8');
    const summary = summarize(results);
    process.stdout.write(`${summary.line}\n`);
    return summary;
  } finally {
    await cleanup();
  }
}

/**
 * 按脚本逐步执行；每步失败只记录不中断。
 * @param {{send: Function, evaluate: Function}} session - CDP 会话。
 * @param {object[]} steps - 步骤。
 * @param {object} deps
 * @param {string} deps.shotDir - 截图输出目录。
 * @returns {Promise<object[]>} 步骤结果。
 */
async function executeSteps(session, steps, { shotDir }) {
  const outDir = shotDir;
  const results = [];
    for (const [index, step] of steps.entries()) {
      process.stdout.write(`[browser] 步骤 ${index}：${JSON.stringify(step).slice(0, 80)}\n`);
      try {
        if (step.wait !== undefined) {
          await sleep(step.wait);
          results.push({ index, step: 'wait', ok: true });
          continue;
        }
        if (step.eval !== undefined) {
          // 直接求值表达式本身；不要 JSON.stringify（那会把源码变成一个字符串字面量）。
          const value = await session.evaluate(`${HELPERS}\n${step.eval}`);
          results.push({ index, step: 'eval', ok: true, value });
          continue;
        }
        if (step.click !== undefined) {
          const value = await session.evaluate(HELPERS + `\nglobalThis.__dsafm.clickText(${JSON.stringify(step.click)})`);
          results.push({ index, step: `click ${step.click}`, ok: value?.ok === true, value });
          continue;
        }
        if (step.clickSelector !== undefined) {
          const value = await session.evaluate(
            `(() => { const node = document.querySelector(${JSON.stringify(step.clickSelector)}); if (!node) return { ok: false }; node.click(); return { ok: true }; })()`,
          );
          results.push({ index, step: `clickSelector ${step.clickSelector}`, ok: value?.ok === true });
          continue;
        }
        if (step.scroll !== undefined) {
          // 把最内层可滚动祖先滚到底（设置对话框自己带滚动容器，滚 window 无效）。
          const value = await session.evaluate(`(() => {
            const start = document.querySelector(${JSON.stringify(step.scroll)}) || document.body;
            let node = start;
            while (node && node !== document.body) {
              if (node.scrollHeight > node.clientHeight + 8) {
                node.scrollTop = node.scrollHeight;
                return { ok: true, tag: node.tagName, cls: String(node.className || "").slice(0, 60), top: node.scrollTop };
              }
              node = node.parentElement;
            }
            return { ok: false, reason: "no scrollable ancestor" };
          })()`);
          results.push({ index, step: `scroll ${step.scroll}`, ok: value?.ok === true, value });
          continue;
        }
        if (step.dump !== undefined) {
          const outline = await session.evaluate(HELPERS + '\nglobalThis.__dsafm.outline()');
          const text = await session.evaluate('document.body.innerText.slice(0, 3000)');
          process.stdout.write(`[browser] 可点击元素：\n${JSON.stringify(outline, null, 1)}\n`);
          process.stdout.write(`[browser] 页面文本：\n${text}\n`);
          results.push({ index, step: 'dump', ok: true });
          continue;
        }
        if (step.html !== undefined) {
          const html = await session.evaluate('document.body.innerHTML');
          const file = join(outDir, `${step.html}.html`);
          writeFileSync(file, String(html));
          const text = await session.evaluate('document.body.innerText');
          writeFileSync(join(outDir, `${step.html}.txt`), String(text));
          process.stdout.write(`[browser] DOM ${file}（${String(html).length} 字符）／文本 ${join(outDir, `${step.html}.txt`)}\n`);
          results.push({ index, step: `html ${step.html}`, ok: true, file });
          continue;
        }
        if (step.send !== undefined) {
          // 往 composer 里发一条消息：优先 contenteditable（React 受控输入要用原生 setter 触发 input 事件）。
          const value = await session.evaluate(`(() => {
            const text = ${JSON.stringify(step.send)};
            const editor = document.querySelector('[contenteditable="true"]')
              || document.querySelector('textarea');
            if (!editor) return { ok: false, reason: 'no composer' };
            editor.focus();
            if (editor.tagName === 'TEXTAREA') {
              const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
              setter.call(editor, text);
              editor.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
              editor.textContent = '';
              const range = document.createRange();
              range.selectNodeContents(editor);
              range.collapse(false);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              const ok = document.execCommand('insertText', false, text);
              if (!ok) {
                editor.textContent = text;
                editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
              }
            }
            return { ok: true, tag: editor.tagName, text: (editor.textContent || editor.value || '').slice(0, 80) };
          })()`);
          results.push({ index, step: `send ${String(step.send).slice(0, 30)}`, ok: value?.ok === true, value });
          continue;
        }
        if (step.enter !== undefined) {
          const value = await session.evaluate(`(() => {
            const editor = document.querySelector('[contenteditable="true"]') || document.querySelector('textarea');
            if (!editor) return { ok: false, reason: 'no composer' };
            const options = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
            editor.dispatchEvent(new KeyboardEvent('keydown', options));
            editor.dispatchEvent(new KeyboardEvent('keypress', options));
            editor.dispatchEvent(new KeyboardEvent('keyup', options));
            return { ok: true };
          })()`);
          results.push({ index, step: 'enter', ok: value?.ok === true, value });
          continue;
        }
        if (step.clickSend !== undefined) {
          const value = await session.evaluate(`(() => {
            const buttons = [...document.querySelectorAll('button')];
            const hit = buttons.reverse().find((b) => (b.getAttribute('aria-label') || '').includes('发送')
              || (b.getAttribute('title') || '').includes('发送')
              || (b.className || '').toLowerCase().includes('send'));
            if (!hit) return { ok: false, reason: 'no send button' };
            hit.click();
            return { ok: true, cls: String(hit.className).slice(0, 40) };
          })()`);
          results.push({ index, step: 'clickSend', ok: value?.ok === true, value });
          continue;
        }
        if (step.shot !== undefined) {
          const shot = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
          const file = join(outDir, `${step.shot}.png`);
          writeFileSync(file, Buffer.from(shot.data, 'base64'));
          process.stdout.write(`[browser] 截图 ${file}\n`);
          results.push({ index, step: `shot ${step.shot}`, ok: true, file });
          continue;
        }
        if (step.key !== undefined) {
          // 真实按键（CDP Input.dispatchKeyEvent，可信事件）：button 的 Enter/Space 激活与 Tab 焦点移动
          // 只对可信事件生效，页面内合成的 KeyboardEvent 不触发默认行为，所以键盘可达性取证必须走这里。
          // 支持的键：Enter、Space、Tab（含 Shift 修饰）。每键发 keyDown（带 text 的另发 char）＋ keyUp。
          const KEYS = {
            Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
            Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
            Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
          };
          const shift = step.shift === true;
          const spec = typeof step.key === 'string' ? { ...KEYS[step.key], shift } : { ...KEYS[step.key.key], shift: step.key.shift === true };
          if (!spec || spec.key === undefined) throw new Error(`key 步骤不支持的键：${JSON.stringify(step.key)}`);
          const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.windowsVirtualKeyCode, modifiers: shift ? 8 : 0 };
          await session.send('Input.dispatchKeyEvent', { type: spec.text === undefined ? 'rawKeyDown' : 'keyDown', ...base, ...(spec.text === undefined ? {} : { text: spec.text, unmodifiedText: spec.text }) });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
          await sleep(120);
          const value = await session.evaluate('(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id ?? null, text: (a?.textContent || "").trim().slice(0, 60), cls: typeof a?.className === "string" ? a.className.slice(0, 60) : null, ariaControls: a?.getAttribute?.("aria-controls") ?? null }; })()');
          results.push({ index, step: `key ${step.key}${shift ? '+Shift' : ''}`, ok: true, value });
          continue;
        }
        if (step.shotClip !== undefined) {
          /**
           * 元素级裁切截图 + 可见性探针。
           * 存在理由：`Page.captureScreenshot` 带 `captureBeyondViewport` 时**不绘制固定定位覆盖层**
           * （实测：审批卡在 DOM 里、读数正常，全页截图却拍不到卡片），
           * 因此判"卡片是否真的渲染"必须同时量 rect / 计算样式，并按 rect 裁切抓图。
           */
          const spec = typeof step.shotClip === 'string'
            ? { selector: step.shotClip, name: step.shotClip }
            : step.shotClip;
          const info = await session.evaluate(`(() => {
            const node = document.querySelector(${JSON.stringify(spec.selector)});
            if (!node) return null;
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            const cx = Math.min(Math.max(rect.x + rect.width / 2, 1), window.innerWidth - 1);
            const cy = Math.min(Math.max(rect.y + rect.height / 2, 1), window.innerHeight - 1);
            const at = document.elementFromPoint(cx, cy);
            return {
              x: rect.x, y: rect.y, width: rect.width, height: rect.height,
              offsetParent: Boolean(node.offsetParent),
              clientRects: node.getClientRects().length,
              display: style.display, visibility: style.visibility, opacity: style.opacity,
              position: style.position,
              inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth,
              atCenter: at ? String(at.className || at.tagName).slice(0, 70) : 'none',
              selfAtCenter: at === node || (at !== null && node.contains(at)),
              text: (node.innerText || '').trim().split('\\n').join(' ').slice(0, 160),
            };
          })()`);
          if (info === null) {
            results.push({ index, step: `shotClip ${spec.name}`, ok: false, reason: 'selector not found' });
            continue;
          }
          process.stdout.write(`[browser] 可见性探针 ${spec.name}：${JSON.stringify(info)}\n`);
          const clip = {
            x: Math.max(info.x, 0),
            y: Math.max(info.y, 0),
            width: Math.max(info.width, 1),
            height: Math.max(info.height, 1),
            scale: 1,
          };
          const clipped = await session.send('Page.captureScreenshot', { format: 'png', clip });
          const clipFile = join(outDir, `${spec.name}.png`);
          writeFileSync(clipFile, Buffer.from(clipped.data, 'base64'));
          process.stdout.write(`[browser] 裁切截图 ${clipFile}\n`);
          results.push({ index, step: `shotClip ${spec.name}`, ok: true, file: clipFile, info });
          continue;
        }
        results.push({ index, step: JSON.stringify(step).slice(0, 60), ok: false, reason: '未知动作' });
      } catch (error) {
        results.push({ index, step: JSON.stringify(step).slice(0, 60), ok: false, reason: String(error.message ?? error) });
      }
    }
  return results;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

/**
 * 主流程加看护计时：CDP 或页面任何一步挂死都必须退出。看门狗先执行与正常收尾相同的
 * 浏览器清理（Browser.close 带走进程树、kill 进程组的回退清理、临时资料目录清理），再以非零
 * 码退出；清理自身失败时进程仍退出，headless Edge 可能残留，由操作者按 CDP 端口与
 * 进程名回收，不承诺绝不残留。
 * @returns {Promise<void>} 无返回。
 */
async function main() {
  const budget = Number((await options()).budget);
  const watchdog = setTimeout(async () => {
    process.stderr.write(`[browser] 看门狗触发（${budget} ms），强制退出\n`);
    try {
      await cleanupBrowser();
    } catch {
      // 清理尽力而为，失败不阻断退出。
    }
    process.exit(1);
  }, budget);
  watchdog.unref?.();
  let summary;
  try {
    summary = await run();
  } finally {
    clearTimeout(watchdog);
  }
  // 退出码随结论：0＝全部步骤成功，1＝目标页未到达或未能验证，2＝有步骤失败；
  // 没有结论（实例地址或浏览器缺失而未能开始）同样不能算通过，按未验证退出。
  process.exit(summary?.exitCode ?? 1);
}
